import { useEffect, useState } from "react";
import { useHumanFeed } from "./HumanFeed";
import { feedSnapshot } from "./Inbox.logic";
import type { HumanSnapshot } from "./ports";
import { FIRST_OWNER_ID } from "./snapshotAdapter";

const QUIET_MS = 10 * 60_000;
/** Holds the completedAt of the first pick whose Done card was let go. */
const DONE_DISMISSED_KEY = "turnless:first-pick-done-dismissed-at";

/**
 * Quiet while a new team gets going: before the team exists, then
 * for ten minutes from the team's creation until the first pick's Done card has
 * been seen and let go. Teams without a first-run lead are never held back.
 */
export function isFirstRunQuiet(
  snapshot: HumanSnapshot | undefined,
  now: number,
  doneDismissedAt: string | null = null,
): boolean {
  if (!snapshot || snapshot.agents.length === 0) return true;
  if (!snapshot.agents.some((agent) => agent.id === FIRST_OWNER_ID)) return false;
  const created = Date.parse(snapshot.firstRun?.createdAt ?? "");
  if (!Number.isFinite(created) || now - created >= QUIET_MS) return false;
  const pick = snapshot.firstRun?.pick;
  return pick?.state !== "done" || doneDismissedAt !== pick.completedAt;
}

function readDismissed(): string | null {
  try {
    return localStorage.getItem(DONE_DISMISSED_KEY);
  } catch {
    return null;
  }
}

/** Opening Outcomes after the first pick finished lets its Done card go. */
export function dismissFirstPickDone(completedAt: string): void {
  try {
    localStorage.setItem(DONE_DISMISSED_KEY, completedAt);
  } catch {
    // Without storage the quiet window still ends on its timer.
  }
}

export function useFirstRunQuiet(): boolean {
  const { read } = useHumanFeed();
  const snapshot = feedSnapshot(read);
  const [now, setNow] = useState(Date.now);
  const quiet = isFirstRunQuiet(snapshot, now, readDismissed());
  useEffect(() => {
    if (!quiet) return;
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [quiet]);
  return quiet;
}
