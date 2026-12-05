import { useEffect } from "react";
import { Skeleton } from "../../components/ui/skeleton";
import { DeliveredSecrets } from "./DeliveredSecrets";
import { useHumanFeed } from "./HumanFeed";
import { feedAnchor, feedInboxItems, feedKey, feedSnapshot } from "./Inbox.logic";
import { NeedsYouCard } from "./NeedsYouCard";
import { needYou } from "./Outcomes";
import { PendingTeamNudge } from "./PendingTeamNudge";
import { PageEmpty, PageNotice, StaleLine } from "./TurnlessPage";

/** A short list of decisions and actions that only the person can complete. */
export function InboxPage({ now }: { readonly now: number }) {
  const { read, actions, refresh, connected } = useHumanFeed();
  const snapshot = connected ? feedSnapshot(read) : undefined;
  const live = snapshot ? feedInboxItems(snapshot) : [];
  const current = read.status === "ready" && read.snapshot.freshness === "current";
  const anchors = JSON.stringify(live.map((item) => feedAnchor(item.target)));
  useEffect(() => {
    const focus = () => {
      const id = window.location.hash.slice(1);
      if (!id || !(JSON.parse(anchors) as string[]).includes(id)) return;
      const element = document.getElementById(id);
      element?.focus({ preventScroll: true });
      element?.scrollIntoView({ block: "nearest" });
    };
    focus();
    window.addEventListener("hashchange", focus);
    return () => window.removeEventListener("hashchange", focus);
  }, [anchors]);

  const stale = connected && (read.status !== "ready" || read.snapshot.freshness !== "current");
  return (
    <section aria-label="Inbox" className="flex flex-col gap-3">
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        {needYou(live.length)}
      </span>
      <DeliveredSecrets />
      <PendingTeamNudge />
      {stale ? (
        <StaleLine onRefresh={refresh} updatedAt={snapshot?.capturedAt ?? null} now={now}>
          Inbox may be out of date
        </StaleLine>
      ) : null}
      {read.status === "loading" ? (
        <Skeleton className="h-14 w-full rounded-lg" aria-label="Loading Inbox" />
      ) : null}
      {connected && read.status === "unavailable" && !read.previous ? (
        <PageNotice onRefresh={refresh}>Couldn’t load Inbox.</PageNotice>
      ) : null}
      {live.map((item) => (
        <NeedsYouCard
          key={feedKey(item)}
          item={item}
          current={current}
          offeredAt={snapshot?.capturedAt ?? ""}
          actions={actions}
          onRefresh={refresh}
        />
      ))}
      {snapshot && live.length === 0 ? <PageEmpty title="Nothing needs you." /> : null}
      {!connected && read.status !== "loading" ? (
        <PageNotice>Inbox isn’t connected yet.</PageNotice>
      ) : null}
    </section>
  );
}
