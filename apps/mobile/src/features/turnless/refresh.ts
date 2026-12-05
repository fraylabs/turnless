import type { TurnlessHumanSnapshot } from "@t3tools/contracts";

/** Change-driven reads of the (large) human snapshot are at most this often. */
export const REFRESH_INTERVAL_MS = 3_000;
/** A read this recent is reused when a screen mounts. */
export const FRESH_FOR_MS = 5_000;

/** How long to wait before the next change-driven read; 0 means read now. */
export function refreshDelay(lastReadAt: number | null, now: number): number {
  if (lastReadAt === null) return 0;
  return Math.max(0, REFRESH_INTERVAL_MS - (now - lastReadAt));
}

export function isFresh(lastReadAt: number | null, now: number): boolean {
  return lastReadAt !== null && now - lastReadAt < FRESH_FOR_MS;
}

// Fields that move with every agent turn but that To-do and Team never show.
const UNSHOWN_FIELDS = new Set(["revision", "capturedAt", "lastActiveAt"]);
const shownContent = (snapshot: TurnlessHumanSnapshot) =>
  JSON.stringify(snapshot, (key, value) => (UNSHOWN_FIELDS.has(key) ? undefined : value));

/**
 * Same session and nothing the screens show has changed: keep the previous object so
 * To-do and Team don't re-render (or re-measure their lists) for it. The summary revision
 * still moves whenever any agent's lastActiveAt does, which the phone doesn't display.
 */
export function sameSnapshot(
  previous: TurnlessHumanSnapshot | null,
  next: TurnlessHumanSnapshot,
): boolean {
  if (previous === null || previous.status !== "ready" || next.status !== "ready") return false;
  if (previous.context.epoch !== next.context.epoch) return false;
  return previous.revision === next.revision || shownContent(previous) === shownContent(next);
}
