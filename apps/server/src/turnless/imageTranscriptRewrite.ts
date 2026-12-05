// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics preferSchemaOverJson:off - transcript lines are opaque provider JSON.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";

import { containsImage, redactToolResultImages } from "./imageRedaction.ts";

export type WriterStatus = "active" | "inactive" | "unknown";

/** A file modified this recently may have a writer the session records do not show. */
const TRANSCRIPT_QUIET_MS = 10_000;

/**
 * Counts only: no path, line or image content is ever reported. `matchingFiles` are
 * distinct real files (symlinks resolved and deduplicated) proven to hold an image result
 * for one of the tool calls. Each is rewritten, eligible (dry run), or refused for one
 * reason. A file that cannot be read or parsed also counts as `unreadable`, never as clean.
 */
export interface TranscriptRewriteCounts {
  readonly filesScanned: number;
  readonly matchingFiles: number;
  readonly rewrittenFiles: number;
  /** Dry run only: matching files that passed every check and would be rewritten now. */
  readonly eligibleFiles: number;
  readonly imagesRemoved: number;
  /** Refused: a known session may append to the file (or it was modified a moment ago). */
  readonly activeWriters: number;
  /** Refused: nothing could attribute the file to a session, so a writer cannot be ruled out. */
  readonly writerUnknown: number;
  /** Refused: the file or its session changed between the rewrite and the rename. */
  readonly changedDuringRewrite: number;
  /** Refused: a file that could not be read, parsed, or safely replaced. */
  readonly unreadable: number;
  readonly refusedFiles: number;
}

export interface TranscriptRewriteOptions {
  readonly dryRun: boolean;
  /** Classifies a real path; called again just before each rename, so it must read live state. */
  readonly writerOf: (realPath: string) => WriterStatus | Promise<WriterStatus>;
  readonly quietMs?: number;
  readonly now?: () => number;
  /** Test seam: runs after the temp file is written and before the final checks. */
  readonly beforeRename?: ((realPath: string) => void | Promise<void>) | undefined;
}

interface Redaction {
  readonly images: number;
  /** An image sits where it cannot be tied to a matching result alone. */
  readonly ambiguous: boolean;
}

/** Replace image blocks in each matching tool_result of one parsed transcript line, in place. */
const redactEntry = (entry: unknown, ids: ReadonlySet<string>): Redaction => {
  let images = 0;
  let matched = 0;
  let results = 0;
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (!node || typeof node !== "object") return;
    const item = node as Record<string, unknown>;
    if (item.type === "tool_result") {
      results++;
      if (typeof item.tool_use_id === "string" && ids.has(item.tool_use_id)) {
        matched++;
        const redacted = redactToolResultImages(item.content);
        images += redacted.images;
        item.content = redacted.value;
        return;
      }
    }
    for (const child of Object.values(item)) visit(child);
  };
  visit(entry);
  if (matched === 0) return { images: 0, ambiguous: false };
  // Claude also stores the same result beside the message as `toolUseResult`. It belongs to the
  // matching result only when that is the line's only result; otherwise refuse the file.
  const record = entry as Record<string, unknown>;
  if (containsImage(record.toolUseResult)) {
    if (results !== matched) return { images, ambiguous: true };
    const redacted = redactToolResultImages(record.toolUseResult);
    images += redacted.images;
    record.toolUseResult = redacted.value;
  }
  return { images, ambiguous: false };
};

type Planned =
  | { readonly kind: "none" }
  | { readonly kind: "unreadable" }
  | { readonly kind: "rewrite"; readonly output: Buffer; readonly images: number };

const NEWLINE = 0x0a;

/**
 * Build the rewritten file: only lines holding a matching image result change; every
 * other byte, including line endings and a missing final newline, is copied as is.
 * Nothing is written. Verifies that the result holds no matching image and that every
 * rewritten line parses.
 */
const planRewrite = (original: Buffer, ids: ReadonlySet<string>): Planned => {
  const idList = [...ids].map((id) => Buffer.from(id, "utf8"));
  const parts: Buffer[] = [];
  let images = 0;
  let start = 0;
  while (start <= original.length) {
    const found = original.indexOf(NEWLINE, start);
    const end = found === -1 ? original.length : found;
    const line = original.subarray(start, end);
    const next = found === -1 ? original.length + 1 : found + 1;
    const terminator = found === -1 ? Buffer.alloc(0) : original.subarray(found, found + 1);
    if (line.length > 0 && idList.some((id) => line.includes(id))) {
      let entry: unknown;
      try {
        entry = JSON.parse(line.toString("utf8"));
      } catch {
        return { kind: "unreadable" };
      }
      const redaction = redactEntry(entry, ids);
      if (redaction.ambiguous) return { kind: "unreadable" };
      if (redaction.images > 0) {
        images += redaction.images;
        const carriageReturn = line[line.length - 1] === 0x0d ? Buffer.from("\r") : Buffer.alloc(0);
        parts.push(Buffer.from(JSON.stringify(entry), "utf8"), carriageReturn, terminator);
        start = next;
        continue;
      }
    }
    parts.push(line, terminator);
    start = next;
  }
  if (images === 0) return { kind: "none" };
  const output = Buffer.concat(parts);
  // The new file must still hold no matching image, and every line the rewrite touched parses.
  const verified = planRewriteCheck(output, ids, idList);
  return verified ? { kind: "rewrite", output, images } : { kind: "unreadable" };
};

/** True if no line of the output holds a matching image result and the matching lines parse. */
const planRewriteCheck = (
  output: Buffer,
  ids: ReadonlySet<string>,
  idList: readonly Buffer[],
): boolean => {
  // A transcript can exceed V8's string limit even when its individual lines fit.
  let start = 0;
  while (start < output.length) {
    const found = output.indexOf(NEWLINE, start);
    const end = found === -1 ? output.length : found;
    const line = output.subarray(start, end);
    start = end + 1;
    if (!idList.some((id) => line.includes(id))) continue;
    try {
      const entry = JSON.parse(line.toString("utf8")) as unknown;
      if (redactEntry(structuredClone(entry), ids).images > 0) return false;
    } catch {
      return false;
    }
  }
  return true;
};

const sameFile = (a: NodeFS.Stats, b: NodeFS.Stats) =>
  a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino && a.dev === b.dev;

/**
 * Remove matching image blocks from the model transcripts that still hold them.
 *
 * Writer coordination: a transcript is rewritten only when no running session is known to
 * append to it (an unattributed file counts as a possible writer), it was not modified in
 * the last TRANSCRIPT_QUIET_MS, and, after the new copy is written beside it, the session
 * check passes again and the original's size, mtime and inode are unchanged immediately
 * before the atomic rename. Otherwise the file is left exactly as it was and counted as
 * refused. No session is stopped. A pooled transcript is reached by its real path, so a
 * symlink to it stays and the file is rewritten once. Read-only with `dryRun`.
 */
export async function rewriteImageTranscripts(
  paths: readonly string[],
  toolCallIds: readonly string[],
  options: TranscriptRewriteOptions,
): Promise<TranscriptRewriteCounts> {
  if (!toolCallIds.length || toolCallIds.some((id) => !id))
    throw new Error("Missing tool call IDs");
  const ids = new Set(toolCallIds);
  const quietMs = options.quietMs ?? TRANSCRIPT_QUIET_MS;
  const now = options.now ?? Date.now;
  const counts = {
    matchingFiles: 0,
    rewrittenFiles: 0,
    eligibleFiles: 0,
    imagesRemoved: 0,
    activeWriters: 0,
    writerUnknown: 0,
    changedDuringRewrite: 0,
    unreadable: 0,
  };
  const realPaths = new Set<string>();
  for (const path of paths) {
    try {
      realPaths.add(await NodeFSP.realpath(path));
    } catch {
      counts.unreadable++;
    }
  }
  for (const realPath of realPaths) {
    let temp: string | undefined;
    try {
      const handle = await NodeFSP.open(realPath, "r");
      let before: NodeFS.Stats;
      let original: Buffer;
      try {
        before = await handle.stat();
        original = await handle.readFile();
      } finally {
        await handle.close();
      }
      if (!before.isFile() || before.nlink > 1 || original.length !== before.size) {
        // A hard link would be split by a rename; a size mismatch means it is being written.
        if (before.isFile() && before.nlink <= 1) counts.changedDuringRewrite++;
        else counts.unreadable++;
        continue;
      }
      const planned = planRewrite(original, ids);
      if (planned.kind === "none") continue;
      if (planned.kind === "unreadable") {
        counts.unreadable++;
        continue;
      }
      counts.matchingFiles++;
      const refuseWriter = (writer: WriterStatus): boolean => {
        if (writer === "active") counts.activeWriters++;
        else if (writer === "unknown") counts.writerUnknown++;
        else return false;
        return true;
      };
      if (refuseWriter(await options.writerOf(realPath))) continue;
      if (now() - before.mtimeMs < quietMs) {
        counts.activeWriters++;
        continue;
      }
      if (options.dryRun) {
        counts.eligibleFiles++;
        continue;
      }
      temp = NodePath.join(
        NodePath.dirname(realPath),
        `.${NodePath.basename(realPath)}.rewrite-${NodeCrypto.randomBytes(6).toString("hex")}.tmp`,
      );
      const out = await NodeFSP.open(temp, "wx", before.mode & 0o7777);
      try {
        await out.writeFile(planned.output);
        await out.sync();
      } finally {
        await out.close();
      }
      await options.beforeRename?.(realPath);
      // Final checks. The session check is asynchronous, so the size/mtime/inode comparison and
      // the rename follow it with nothing awaited in between.
      const writerNow = await options.writerOf(realPath);
      if (writerNow !== "inactive") {
        refuseWriter(writerNow);
        continue;
      }
      let changed = false;
      try {
        changed =
          !sameFile(before, NodeFS.statSync(realPath)) ||
          NodeFS.statSync(temp).size !== planned.output.length;
      } catch {
        changed = true;
      }
      if (changed) {
        counts.changedDuringRewrite++;
        continue;
      }
      NodeFS.renameSync(temp, realPath);
      temp = undefined;
      counts.rewrittenFiles++;
      counts.imagesRemoved += planned.images;
    } catch {
      counts.unreadable++;
    } finally {
      if (temp !== undefined) await NodeFSP.rm(temp, { force: true }).catch(() => undefined);
    }
  }
  const refusedFiles =
    counts.activeWriters + counts.writerUnknown + counts.changedDuringRewrite + counts.unreadable;
  return { ...counts, filesScanned: realPaths.size, refusedFiles };
}
