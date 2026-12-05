// @effect-diagnostics nodeBuiltinImport:off
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import { seatCompactionLimit } from "./seatCompaction.ts";

describe("seat compaction pilot", () => {
  it.skipIf(process.platform === "win32")("refuses a named pipe without blocking startup", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "seat-compact-pipe-"));
    try {
      execFileSync("mkfifo", [path.join(root, "seat-compaction.json")]);
      const moduleUrl = pathToFileURL(path.join(import.meta.dirname, "seatCompaction.ts")).href;
      const script = `import {seatCompactionLimit} from ${JSON.stringify(moduleUrl)}; if (seatCompactionLimit(process.argv[1], "one", "claude") !== undefined) process.exit(1);`;
      const child = spawnSync(
        process.execPath,
        ["--experimental-strip-types", "--input-type=module", "-e", script, root],
        { timeout: 2_000, encoding: "utf8" },
      );
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it("uses only the configured seat and provider and ignores invalid limits", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "seat-compact-"));
    try {
      const file = path.join(root, "seat-compaction.json");
      expect(seatCompactionLimit(root, "one", "claude")).toBeUndefined();
      fs.writeFileSync(
        file,
        JSON.stringify({ seats: { one: { claude: 100_000, codex: 120_000 }, two: { claude: 1 } } }),
        { mode: 0o600 },
      );
      expect(seatCompactionLimit(root, "one", "claude")).toBe(100_000);
      expect(seatCompactionLimit(root, "one", "codex")).toBe(120_000);
      expect(seatCompactionLimit(root, "two", "claude")).toBeUndefined();
      expect(seatCompactionLimit(root, "missing", "codex")).toBeUndefined();
      fs.writeFileSync(file, JSON.stringify({ seats: { one: { claude: 99_999, codex: 50_000 } } }));
      expect(seatCompactionLimit(root, "one", "claude")).toBeUndefined();
      expect(seatCompactionLimit(root, "one", "codex")).toBe(50_000);
      fs.writeFileSync(file, JSON.stringify({ seats: { one: { claude: 100_000 } } }));
      expect(seatCompactionLimit(root, "one", "claude")).toBe(100_000);
      fs.chmodSync(file, 0o644);
      expect(seatCompactionLimit(root, "one", "claude")).toBeUndefined();
      fs.chmodSync(file, 0o600);
      fs.writeFileSync(file, "{");
      expect(seatCompactionLimit(root, "one", "claude")).toBeUndefined();
      fs.writeFileSync(file, "x".repeat(64 * 1024 + 1));
      expect(seatCompactionLimit(root, "one", "claude")).toBeUndefined();
      fs.unlinkSync(file);
      const target = path.join(root, "target.json");
      fs.writeFileSync(target, JSON.stringify({ seats: { one: { claude: 100_000 } } }), {
        mode: 0o600,
      });
      fs.symlinkSync(target, file);
      expect(seatCompactionLimit(root, "one", "claude")).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
