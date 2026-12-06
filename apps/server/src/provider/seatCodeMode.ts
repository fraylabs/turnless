// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * One seat's entry in an optional per-seat pilot file under the app's root:
 * `{ "seats": { "<seat>": { ... } } }`. The file must be a plain file owned by
 * this user and closed to everyone else; anything else reads as no entry.
 */
export function readSeatPilotEntry(
  root: string | undefined,
  fileName: string,
  seat: string,
): Record<string, unknown> | undefined {
  if (!root || !seat) return undefined;
  try {
    const file = NodePath.join(root, fileName);
    const fd = NodeFS.openSync(
      file,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | (NodeFS.constants.O_NONBLOCK ?? 0),
    );
    let contents: string;
    try {
      const stat = NodeFS.fstatSync(fd);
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
        const read = NodeFS.readSync(fd, bytes, used, bytes.length - used, null);
        if (read === 0) break;
        used += read;
      }
      const after = NodeFS.fstatSync(fd);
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
      NodeFS.closeSync(fd);
    }
    const parsed: unknown = JSON.parse(contents);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const seats = (parsed as Record<string, unknown>).seats;
    if (!seats || typeof seats !== "object" || Array.isArray(seats)) return undefined;
    const entry = (seats as Record<string, unknown>)[seat];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    return entry as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Per-seat pilot of Claude Code's experimental Code Mode (the model writes one
 * script that calls its tools instead of calling them one at a time). On only
 * for a seat whose entry in `seat-code-mode.json` says `"claude": true`.
 */
export function seatCodeMode(root: string | undefined, seat: string): boolean {
  return readSeatPilotEntry(root, "seat-code-mode.json", seat)?.claude === true;
}
