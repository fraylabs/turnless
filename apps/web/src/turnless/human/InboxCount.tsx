import { isDeliveredSecretNotice } from "@t3tools/contracts";
import { useEffect, useRef } from "react";
import { useHumanFeed } from "./HumanFeed";
import { dockBadgeCount, feedInboxItems, feedSnapshot, inboxCount } from "./Inbox.logic";

/** The one Inbox count: sidebar, page, and Dock badge all read it. */
export function useInboxCount(): { readonly count: number; readonly stale: boolean } {
  const { read, connected } = useHumanFeed();
  return inboxCount({ feed: read, feedConnected: connected });
}

/** Mirrors the Inbox count on the Turnless Dock badge. Renders nothing. */
export function InboxDockBadge() {
  const { count } = useInboxCount();
  const badge = dockBadgeCount(count);
  useEffect(() => {
    window.desktopBridge?.turnlessInbox?.setCount(badge);
  }, [badge]);
  return null;
}

/**
 * One macOS notification per new To-do item in the user's list. Items already there when
 * the app opens don't notify; the desktop also drops repeats of the same item.
 */
export function InboxNotifier() {
  const { read, connected } = useHumanFeed();
  const seen = useRef<Set<string> | null>(null);
  const snapshot = connected && read.status === "ready" ? feedSnapshot(read) : undefined;
  useEffect(() => {
    if (!snapshot) return;
    const items = feedInboxItems(snapshot);
    const key = (item: (typeof items)[number]) =>
      JSON.stringify([item.target.environmentId, item.target.projectId, item.sourceId]);
    if (seen.current === null) {
      seen.current = new Set(items.map(key));
      return;
    }
    for (const item of items) {
      const id = key(item);
      if (seen.current.has(id)) continue;
      seen.current.add(id);
      const todo = item.kind === "question" ? item.todo : undefined;
      const secret =
        item.kind === "question" &&
        item.taskId !== undefined &&
        isDeliveredSecretNotice(item.taskId);
      window.desktopBridge?.turnlessInbox?.notify?.({
        id,
        title: secret ? "A secret is waiting" : `${item.askedBy}: ${item.title}`.slice(0, 120),
        body: secret
          ? ""
          : (todo?.recommendation
              ? `${item.context}\nRecommended: ${todo.recommendation}`
              : item.context
            ).slice(0, 240),
      });
    }
  }, [snapshot]);
  return null;
}
