// @effect-diagnostics nodeBuiltinImport:off - seat configuration is local server state.
// @effect-diagnostics globalConsole:off - this synchronous reader also runs outside Effect.
import * as fs from "node:fs";
import * as path from "node:path";

const SEATS_FILE = "history-tree-seats.json";

/**
 * A regular file's UTF-8 text, opened without following a link or blocking on a
 * FIFO; null when it is not a regular file or holds more than `max` bytes. Open
 * failures (ENOENT included) are thrown for the caller to read.
 */
function readSmallFile(file: string, max: number): string | null {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > max) return null;
    const buffer = Buffer.alloc(max + 1);
    let length = 0;
    while (length < buffer.length) {
      const n = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (n === 0) break;
      length += n;
    }
    return length > max ? null : buffer.subarray(0, length).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

const warnedRoots = new Set<string>();
function unavailable(root: string): ReadonlySet<string> {
  if (!warnedRoots.has(root)) {
    warnedRoots.add(root);
    console.warn(
      `History tree seat configuration is unreadable or invalid: ${path.join(root, SEATS_FILE)}`,
    );
  }
  return new Set();
}

/** Seats enabled for the history tree, supplied as local company configuration. */
export function historyTreeSeats(
  root: string | undefined,
): ReadonlySet<string> {
  if (!root) return new Set();
  try {
    const text = readSmallFile(path.join(root, SEATS_FILE), 16_384);
    if (text === null) return unavailable(root);
    const values: unknown = JSON.parse(text);
    if (
      !Array.isArray(values) ||
      !values.every(
        (value) =>
          typeof value === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value),
      )
    )
      return unavailable(root);
    return new Set(values.map((value) => (value as string).toLowerCase()));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    return unavailable(root);
  }
}

/** Number of newest UTC calendar days required before a partial tree is exposed. */
export function historyTreeNewestDays(root: string | undefined): number | undefined {
  if (!root) return undefined;
  try {
    const text = readSmallFile(path.join(root, "history-tree-config.json"), 4096);
    if (text === null) return undefined;
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const days = (value as Record<string, unknown>).newestDays;
    if (days === undefined) return 2;
    return typeof days === "number" && Number.isSafeInteger(days) && days >= 1 && days <= 365 ? days : undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? 2 : undefined;
  }
}

/**
 * UniiChat's two seat rules (github.com/VictorTaelin/uniichat, prompt.txt), for the
 * history-tree seats' system prompt.
 */
export const HISTORY_TREE_SEAT_RULES = `## Your long memory

When history.view is available, it shows a tree of covered recent conversation summaries, oldest first; reset or compaction can include that view. It can be unavailable while the newest days are being summarised. Older history and newer messages beyond a gap may still be summarised; use history.search for missing or unavailable history. Each line is id+n|date text and covers messages id to id+n-1; history.zoom {id, n} opens its aligned subranges, and n=1 gives a message whole.

The view covers only the stated range, and its latest word within that range is the truth. When you need information covered by the view, find its latest mention there and zoom until you have it whole. Use history.search for information outside the covered range before you act, guess or ask. Summaries keep little of tool output, so say in your reply what you learned that will matter later.`;
