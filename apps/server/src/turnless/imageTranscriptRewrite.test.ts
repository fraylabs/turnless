// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics preferSchemaOverJson:off - transcript lines are opaque provider JSON.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";

import { rewriteImageTranscripts, type WriterStatus } from "./imageTranscriptRewrite.ts";

const SECRET = "synthetic-screenshot-bytes";
const image = [{ type: "image", source: { type: "base64", data: SECRET } }];
const result = (id: string, content: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
    ...extra,
  });
const sha = (bytes: Buffer | string) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const old = (path: string) => NodeFSP.utimes(path, 1_000, 1_000);
const inactive = (): WriterStatus => "inactive";

async function workdir() {
  return NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "image-rewrite-")));
}

describe("transcript image rewrite", () => {
  it("89-A removes only the matching image blocks and keeps every other byte", async () => {
    const root = await workdir();
    try {
      const file = NodePath.join(root, "s.jsonl");
      const keep1 = `{"type":"summary",  "note":"spacing  and \\u00e9 kept"}`;
      const keep2 = result("call-other", image); // another call's image is not ours to remove
      const keep3 = result("call-1", [{ type: "text", text: "text result, no image" }]);
      const hit = result("call-1", [{ type: "text", text: "title" }, ...image], {
        toolUseResult: image,
      });
      // CRLF on a rewritten line, no newline at the end of the file.
      const text = `${keep1}\n${hit}\r\n${keep2}\n${keep3}\n${hit}`;
      await NodeFSP.writeFile(file, text);
      await NodeFSP.chmod(file, 0o640);
      await old(file);
      const counts = await rewriteImageTranscripts([file], ["call-1"], {
        dryRun: false,
        writerOf: inactive,
      });
      expect(counts).toMatchObject({
        filesScanned: 1,
        matchingFiles: 1,
        rewrittenFiles: 1,
        imagesRemoved: 4,
        refusedFiles: 0,
      });
      const after = await NodeFSP.readFile(file, "utf8");
      const lines = after.split("\n");
      const before = text.split("\n");
      // Lines 0, 2 and 3 are byte-identical; the two hits changed.
      expect(lines).toHaveLength(before.length);
      for (const index of [0, 2, 3]) expect(lines[index]).toBe(before[index]);
      expect(lines[1]!.endsWith("\r")).toBe(true);
      // Only call-other's image remains in the file.
      expect(after.split(SECRET).length - 1).toBe(1);
      expect(after).toContain("[Image removed]");
      expect(after).toContain("title");
      for (const line of lines) JSON.parse(line.replace(/\r$/, ""));
      expect((await NodeFSP.stat(file)).mode & 0o777).toBe(0o640);
      expect((await NodeFSP.readdir(root)).filter((n) => n !== "s.jsonl")).toEqual([]);
      // Counts only: no image text, path or line in the report.
      expect(JSON.stringify(counts)).not.toContain(SECRET);
      expect(JSON.stringify(counts)).not.toContain(root);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("89-F verifies a large rewrite without decoding the whole transcript", async () => {
    const root = await workdir();
    try {
      const file = NodePath.join(root, "s.jsonl");
      const summary = JSON.stringify({ type: "summary", note: "x".repeat(4_096) });
      const padding = `${summary}\n`.repeat(2_048);
      await NodeFSP.writeFile(file, padding + result("call-1", image));
      await old(file);

      // Simulate the string-size limit for this fixture while allowing individual lines.
      const bufferPrototype: Buffer = Buffer.prototype;
      const toString = bufferPrototype.toString;
      const decode = vi.spyOn(bufferPrototype, "toString").mockImplementation(function (
        this: Buffer,
        ...args: Parameters<Buffer["toString"]>
      ) {
        if (this.length >= padding.length) throw new RangeError("Synthetic string-size limit");
        return toString.apply(this, args);
      });
      const counts = await rewriteImageTranscripts([file], ["call-1"], {
        dryRun: false,
        writerOf: inactive,
      }).finally(() => decode.mockRestore());

      expect(counts).toMatchObject({
        matchingFiles: 1,
        rewrittenFiles: 1,
        imagesRemoved: 1,
        unreadable: 0,
        refusedFiles: 0,
      });
      const redacted = result("call-1", [{ type: "text", text: "[Image removed]" }]);
      expect(sha(await NodeFSP.readFile(file))).toBe(sha(padding + redacted));
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("89-B refuses a file appended to between the temp write and the rename", async () => {
    const root = await workdir();
    try {
      const file = NodePath.join(root, "s.jsonl");
      await NodeFSP.writeFile(file, `${result("call-1", image)}\n`);
      await old(file);
      const appended = `${result("call-9", [{ type: "text", text: "late line" }])}\n`;
      const counts = await rewriteImageTranscripts([file], ["call-1"], {
        dryRun: false,
        writerOf: inactive,
        beforeRename: async (real) => {
          await NodeFSP.appendFile(real, appended);
        },
      });
      expect(counts).toMatchObject({
        matchingFiles: 1,
        rewrittenFiles: 0,
        changedDuringRewrite: 1,
        refusedFiles: 1,
      });
      // The original is unchanged: the writer's line is intact, nothing was replaced.
      const original = `${result("call-1", image)}\n`;
      expect(sha(await NodeFSP.readFile(file))).toBe(sha(original + appended));
      expect((await NodeFSP.readdir(root)).sort()).toEqual(["s.jsonl"]);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("89-B refuses a file whose mtime changed with the same size before the rename", async () => {
    const root = await workdir();
    try {
      const file = NodePath.join(root, "s.jsonl");
      const original = `${result("call-1", image)}\n`;
      await NodeFSP.writeFile(file, original);
      await old(file);
      const counts = await rewriteImageTranscripts([file], ["call-1"], {
        dryRun: false,
        writerOf: inactive,
        beforeRename: (real) => NodeFSP.utimes(real, 2_000, 2_000),
      });
      expect(counts).toMatchObject({ changedDuringRewrite: 1, rewrittenFiles: 0 });
      expect(sha(await NodeFSP.readFile(file))).toBe(sha(original));
      expect((await NodeFSP.readdir(root)).sort()).toEqual(["s.jsonl"]);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("89-B refuses a file replaced by a new inode with the same size and mtime before the rename", async () => {
    const root = await workdir();
    try {
      const file = NodePath.join(root, "s.jsonl");
      const original = `${result("call-1", image)}\n`;
      await NodeFSP.writeFile(file, original);
      await old(file);
      const before = await NodeFSP.stat(file);
      const counts = await rewriteImageTranscripts([file], ["call-1"], {
        dryRun: false,
        writerOf: inactive,
        beforeRename: async (real) => {
          // Another process swaps in a copy: same bytes, same size, same mtime, new inode.
          const swap = NodePath.join(root, "swap.tmp");
          await NodeFSP.writeFile(swap, original);
          await NodeFSP.utimes(swap, 1_000, 1_000);
          await NodeFSP.rename(swap, real);
          const now = await NodeFSP.stat(real);
          expect(now.size).toBe(before.size);
          expect(now.mtimeMs).toBe(before.mtimeMs);
          expect(now.ino).not.toBe(before.ino);
        },
      });
      expect(counts).toMatchObject({
        matchingFiles: 1,
        rewrittenFiles: 0,
        changedDuringRewrite: 1,
        refusedFiles: 1,
      });
      expect(sha(await NodeFSP.readFile(file))).toBe(sha(original));
      expect((await NodeFSP.readdir(root)).sort()).toEqual(["s.jsonl"]);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("89-B refuses a file whose session starts running before the rename", async () => {
    const root = await workdir();
    try {
      const file = NodePath.join(root, "s.jsonl");
      const original = `${result("call-1", image)}\n`;
      await NodeFSP.writeFile(file, original);
      await old(file);
      let calls = 0;
      const counts = await rewriteImageTranscripts([file], ["call-1"], {
        dryRun: false,
        // Stopped when first asked, running when asked again just before the rename.
        writerOf: () => (++calls === 1 ? "inactive" : "active"),
      });
      expect(calls).toBe(2);
      expect(counts).toMatchObject({ activeWriters: 1, rewrittenFiles: 0, refusedFiles: 1 });
      expect(sha(await NodeFSP.readFile(file))).toBe(sha(original));
      expect((await NodeFSP.readdir(root)).sort()).toEqual(["s.jsonl"]);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("89-B refuses an active, an unattributed and a just-modified file; none is written", async () => {
    const root = await workdir();
    try {
      const original = `${result("call-1", image)}\n`;
      const make = async (name: string, aged: boolean) => {
        const file = NodePath.join(root, name);
        await NodeFSP.writeFile(file, original);
        if (aged) await old(file);
        return file;
      };
      const active = await make("active.jsonl", true);
      const unknown = await make("unknown.jsonl", true);
      const fresh = await make("fresh.jsonl", false);
      const counts = await rewriteImageTranscripts([active, unknown, fresh], ["call-1"], {
        dryRun: false,
        writerOf: (real) =>
          real === active ? "active" : real === unknown ? "unknown" : "inactive",
      });
      expect(counts).toMatchObject({
        matchingFiles: 3,
        rewrittenFiles: 0,
        activeWriters: 2, // the running session, and the file modified a moment ago
        writerUnknown: 1,
        refusedFiles: 3,
      });
      for (const file of [active, unknown, fresh])
        expect(sha(await NodeFSP.readFile(file))).toBe(sha(original));
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("89-C rewrites a pooled transcript once by its real path and keeps the symlink", async () => {
    const root = await workdir();
    try {
      const pool = NodePath.join(root, "pool");
      const accountA = NodePath.join(root, "a");
      const accountB = NodePath.join(root, "b");
      for (const dir of [pool, accountA, accountB]) await NodeFSP.mkdir(dir);
      const real = NodePath.join(pool, "shared.jsonl");
      await NodeFSP.writeFile(real, `${result("call-1", image)}\n${result("call-1", image)}\n`);
      await old(real);
      const links = [
        NodePath.join(accountA, "shared.jsonl"),
        NodePath.join(accountB, "shared.jsonl"),
      ];
      for (const link of links) await NodeFSP.symlink(real, link);
      const seen: string[] = [];
      const counts = await rewriteImageTranscripts([...links, real], ["call-1"], {
        dryRun: false,
        writerOf: (path) => {
          seen.push(path);
          return "inactive";
        },
      });
      expect(counts).toMatchObject({
        filesScanned: 1,
        matchingFiles: 1,
        rewrittenFiles: 1,
        imagesRemoved: 2,
      });
      // Asked about the real path only, twice (before writing and before the rename).
      expect(seen).toEqual([real, real]);
      for (const link of links) {
        expect((await NodeFSP.lstat(link)).isSymbolicLink()).toBe(true);
        expect(await NodeFSP.readlink(link)).toBe(real);
        expect(await NodeFSP.readFile(link, "utf8")).not.toContain(SECRET);
      }
      expect((await NodeFSP.lstat(real)).isSymbolicLink()).toBe(false);
      expect((await NodeFSP.readdir(pool)).sort()).toEqual(["shared.jsonl"]);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("89-D dry run changes nothing and says what would be rewritten", async () => {
    const root = await workdir();
    try {
      const file = NodePath.join(root, "s.jsonl");
      const original = `${result("call-1", image)}\n`;
      await NodeFSP.writeFile(file, original);
      await old(file);
      const before = await NodeFSP.stat(file);
      const counts = await rewriteImageTranscripts([file], ["call-1"], {
        dryRun: true,
        writerOf: inactive,
      });
      expect(counts).toMatchObject({ matchingFiles: 1, eligibleFiles: 1, rewrittenFiles: 0 });
      expect(sha(await NodeFSP.readFile(file))).toBe(sha(original));
      expect((await NodeFSP.stat(file)).mtimeMs).toBe(before.mtimeMs);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("89-D an unparsable line naming the call, a result for several calls and a hard link are refused untouched", async () => {
    const root = await workdir();
    try {
      const broken = NodePath.join(root, "broken.jsonl");
      const brokenText = `${result("call-1", image)}\nnot json mentions call-1\n`;
      const multi = NodePath.join(root, "multi.jsonl");
      const multiText = `${JSON.stringify({
        message: {
          content: [
            { type: "tool_result", tool_use_id: "call-1", content: image },
            { type: "tool_result", tool_use_id: "call-2", content: image },
          ],
        },
        toolUseResult: image,
      })}\n`;
      const linked = NodePath.join(root, "linked.jsonl");
      const linkedText = `${result("call-1", image)}\n`;
      await NodeFSP.writeFile(broken, brokenText);
      await NodeFSP.writeFile(multi, multiText);
      await NodeFSP.writeFile(linked, linkedText);
      await NodeFSP.link(linked, NodePath.join(root, "linked-twin.jsonl"));
      for (const file of [broken, multi, linked]) await old(file);
      const counts = await rewriteImageTranscripts(
        [broken, multi, linked, NodePath.join(root, "missing.jsonl")],
        ["call-1"],
        { dryRun: false, writerOf: inactive },
      );
      expect(counts).toMatchObject({ rewrittenFiles: 0, matchingFiles: 0, unreadable: 4 });
      expect(sha(await NodeFSP.readFile(broken))).toBe(sha(brokenText));
      expect(sha(await NodeFSP.readFile(multi))).toBe(sha(multiText));
      expect(sha(await NodeFSP.readFile(linked))).toBe(sha(linkedText));
      await expect(
        rewriteImageTranscripts([broken], [], { dryRun: false, writerOf: inactive }),
      ).rejects.toThrow();
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});
