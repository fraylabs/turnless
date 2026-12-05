// @effect-diagnostics nodeBuiltinImport:off
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Optional, per-seat pilot configuration. Missing or malformed files leave
 * provider defaults untouched. Values are bounded and never change models.
 */
export function seatCompactionLimit(
  root: string | undefined,
  seat: string,
  provider: "claude" | "codex",
): number | undefined {
  if (!root || !seat) return undefined;
  try {
    const file = path.join(root, "seat-compaction.json");
    const fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0),
    );
    let contents: string;
    try {
      const stat = fs.fstatSync(fd);
      if (
        !stat.isFile() ||
        (stat.mode & 0o077) !== 0 ||
        stat.size > 64 * 1024 ||
        (typeof process.getuid === "function" && stat.uid !== process.getuid())
      )
        return undefined;
      const bytes = Buffer.alloc(64 * 1024 + 1);
      let used = 0;
      while (used < bytes.length) {
        const read = fs.readSync(fd, bytes, used, bytes.length - used, null);
        if (read === 0) break;
        used += read;
      }
      const after = fs.fstatSync(fd);
      if (
        used !== stat.size ||
        used > 64 * 1024 ||
        after.size !== stat.size ||
        after.mtimeMs !== stat.mtimeMs ||
        after.ctimeMs !== stat.ctimeMs
      )
        return undefined;
      contents = bytes.subarray(0, used).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
    const parsed: unknown = JSON.parse(contents);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const seats = (parsed as Record<string, unknown>).seats;
    if (!seats || typeof seats !== "object" || Array.isArray(seats)) return undefined;
    const entry = (seats as Record<string, unknown>)[seat];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const value = (entry as Record<string, unknown>)[provider];
    const minimum = provider === "claude" ? 100_000 : 50_000;
    return typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= minimum &&
      value <= 1_000_000
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}
