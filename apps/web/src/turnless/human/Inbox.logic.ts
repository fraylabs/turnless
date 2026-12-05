import { activeInbox } from "./model";
import type { HumanInboxItem, HumanReadState, HumanSnapshot } from "./ports";

export const feedAnchor = (target: { environmentId: string; projectId: string; id: string }) =>
  `inbox-${encodeURIComponent(JSON.stringify([target.environmentId, target.projectId, target.id]))}`;
export const nativeAnchor = (environmentId: string, threadId: string) =>
  `inbox-thread-${encodeURIComponent(JSON.stringify([environmentId, threadId]))}`;

export const hasNativeWait = (thread: {
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
}) => thread.hasPendingApprovals || thread.hasPendingUserInput;

/** Every open question waiting on the user belongs in the Inbox; userOnly only changes who may answer. */
export function feedInboxItems(
  snapshot: HumanSnapshot,
): ReadonlyArray<Extract<HumanInboxItem, { kind: "question" }>> {
  return activeInbox(snapshot).filter(
    (item): item is Extract<HumanInboxItem, { kind: "question" }> => item.kind === "question",
  );
}

export function feedSnapshot(read: HumanReadState): HumanSnapshot | undefined {
  return read.status === "ready"
    ? read.snapshot
    : read.status === "unavailable"
      ? read.previous
      : undefined;
}

/**
 * One count for the Inbox, the sidebar entry and the Dock badge. A failed feed keeps
 * its last known items and marks the count out of date.
 */
export function inboxCount(input: {
  readonly feed: HumanReadState;
  readonly feedConnected: boolean;
}): { readonly count: number; readonly stale: boolean } {
  if (!input.feedConnected) return { count: 0, stale: false };
  const snapshot = feedSnapshot(input.feed);
  return {
    count: snapshot ? feedInboxItems(snapshot).length : 0,
    stale: input.feed.status !== "ready" || input.feed.snapshot.freshness !== "current",
  };
}

/** The shared count for the Dock; the desktop shows anything above 999 as "999+". */
export const dockBadgeCount = (count: number): number =>
  Number.isSafeInteger(count) && count > 0 ? Math.min(count, 1000) : 0;

/** A feed item's identity across snapshots. */
export const feedKey = (item: HumanInboxItem): string =>
  `${item.target.environmentId}:${item.target.projectId}:${item.target.id}`;
