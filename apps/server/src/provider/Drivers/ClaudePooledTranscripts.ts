// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { expandHomePath } from "../../pathExpansion.ts";
import { SESSION_BACKUP_SUFFIX } from "./ClaudeSessionArtifacts.ts";
import { claudeProjectKey } from "./ClaudeShadowHome.ts";

/**
 * Lets a pooled Claude account continue a conversation another account started.
 *
 * Claude resumes a session from <CLAUDE_CONFIG_DIR>/projects/<key>/<session>.jsonl,
 * so a thread that moves accounts would find no conversation. Before resuming, the
 * session's transcript and file-history are linked from the account that holds
 * them. Its artifact folder is a real directory in the new account: the old
 * account keeps its own tool results and subagent transcripts. Both accounts
 * append to one transcript. Only this session is linked, never
 * memory (see ClaudeSharedMemory), session-env, settings, credentials or caches.
 *
 * Returns where the transcript was found: already here, linked from another
 * account, or nowhere (the caller treats that as it always has).
 */
export async function bridgeClaudeTranscript(input: {
  readonly configDir: string;
  readonly configDirs: ReadonlyArray<string>;
  readonly cwd: string;
  readonly sessionId: string;
}): Promise<"own" | "linked" | "missing"> {
  if (!/^[a-zA-Z0-9-]+$/.test(input.sessionId)) return "missing";
  const key = claudeProjectKey(NodePath.resolve(input.cwd));
  const own = resolveDir(input.configDir);
  const transcript = (dir: string) =>
    NodePath.join(dir, "projects", key, `${input.sessionId}.jsonl`);
  await assertClaudeSessionRepairNotInterrupted({ configDir: own, cwd: input.cwd, sessionId: input.sessionId });
  if (await isFile(transcript(own))) return "own";
  const ownReal = await NodeFSP.realpath(own).catch(() => own);
  for (const candidate of input.configDirs.map(resolveDir)) {
    if ((await NodeFSP.realpath(candidate).catch(() => candidate)) === ownReal) continue;
    if (!(await isFile(transcript(candidate)))) continue;
    const folder = NodePath.join(own, "projects", key, input.sessionId);
    // Never replace an existing folder or link here: existing links are handled
    // only by the separately guarded startup repair.
    await NodeFSP.mkdir(NodePath.dirname(folder), { recursive: true, mode: 0o700 });
    await NodeFSP.mkdir(folder, { mode: 0o700 }).catch(async (cause: NodeJS.ErrnoException) => {
      if (cause.code !== "EEXIST") throw cause;
      const existing = await NodeFSP.lstat(folder);
      if (!existing.isDirectory() && !existing.isSymbolicLink())
        throw new Error("Claude session artifact path is not a directory.");
    });
    await link(
      await NodeFSP.realpath(transcript(candidate)),
      transcript(own),
      // A link left behind by a removed account points nowhere: replace it.
      true,
    );
    const from = NodePath.join(candidate, "file-history", input.sessionId);
    const to = NodePath.join(own, "file-history", input.sessionId);
    const real = await NodeFSP.realpath(from).catch(() => undefined);
    if (real && (await NodeFSP.stat(real)).isDirectory()) await link(real, to, false);
    return "linked";
  }
  return "missing";
}

/** A missing destination with a backup must be recovered before starting Claude. */
export async function assertClaudeSessionRepairNotInterrupted(input: {
  readonly configDir: string;
  readonly cwd: string;
  readonly sessionId: string;
}): Promise<void> {
  if (!/^[a-zA-Z0-9-]+$/.test(input.sessionId)) throw new Error("Invalid Claude session ID.");
  const own = resolveDir(input.configDir);
  const key = claudeProjectKey(NodePath.resolve(input.cwd));
  const sessionDir = NodePath.join(own, "projects", key, input.sessionId);
  const backup = `${sessionDir}${SESSION_BACKUP_SUFFIX}`;
  const saved = await NodeFSP.lstat(backup).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (saved) {
    const current = await NodeFSP.lstat(sessionDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!current) throw new Error("Claude session directory repair requires recovery.");
  }
}

async function link(target: string, path: string, replaceDangling: boolean): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true, mode: 0o700 });
  const existing = await NodeFSP.lstat(path).catch(() => undefined);
  if (existing) {
    // Never overwrite this account's own files or folders.
    if (!existing.isSymbolicLink()) return;
    const resolved = await NodeFSP.realpath(path).catch(() => undefined);
    if (resolved !== undefined || !replaceDangling) return;
    await NodeFSP.unlink(path);
  }
  try {
    await NodeFSP.symlink(target, path);
  } catch (cause) {
    // Another start linked it first.
    if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
  }
}

async function isFile(path: string): Promise<boolean> {
  return (await NodeFSP.stat(path).catch(() => undefined))?.isFile() ?? false;
}

function resolveDir(dir: string): string {
  return NodePath.resolve(expandHomePath(dir));
}
