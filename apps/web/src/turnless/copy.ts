/**
 * Turnless wording for T3's own strings, in one place. T3 files keep their upstream
 * English inside `tc("…")`, so upstream merges stay readable and every rename is
 * listed here. Only words the Turnless vocabulary bans (settle, woke) are replaced.
 */
const TURNLESS_COPY: Readonly<Record<string, string>> = {
  // Sidebar rows, drag badges and menus
  Settle: "Move to history",
  "Un-settle": "Return to active",
  Settled: "History",
  "Settle thread": "Move conversation to history",
  "Un-settle thread": "Return conversation to active",
  "Failed to settle thread": "Could not move conversation to history",
  "Failed to un-settle thread": "Could not return conversation to active",
  Woke: "Snooze ended",
  "Dismiss Woke notification": "Dismiss snooze-ended notification",
  // Chat banners
  "Thread woke from snooze": "Snooze ended",
  "This thread is snoozed": "This conversation is snoozed",
  "This thread is settled": "This conversation is in history",
  "Send a message to wake": "Send a message to end the snooze",
  "Send a message to unsettle": "Send a message to return it to active",
  "Un-settling...": "Returning...",
  // Settings
  "Settle a thread when its pull request merges. Closed pull requests still settle automatically.":
    "Move a conversation to history when its pull request merges. Closed pull requests still move automatically.",
  "auto-settle on merge": "move to history on merge",
  "Auto-settle merged threads": "Move merged conversations to history",
  "Sidebar threads with no activity for this long settle automatically.":
    "Move conversations with no activity for this long to history automatically.",
  "auto-settle": "move to history",
  "Auto-settle inactive threads": "Move inactive conversations to history",
  "Any new activity un-settles a thread automatically.":
    "New activity returns a conversation to active automatically.",
  "Days of inactivity before auto-settle": "Days of inactivity before moving to history",
};

/** Turnless wording for an upstream T3 string; unknown strings pass through unchanged. */
export function tc(upstream: string): string {
  return TURNLESS_COPY[upstream] ?? upstream;
}

/** For tests: every mapped string, so none of them silently stops matching T3. */
export const turnlessCopyEntries = (): ReadonlyArray<readonly [string, string]> =>
  Object.entries(TURNLESS_COPY);
