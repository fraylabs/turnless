import { Work } from "./Work";
import { Outcomes } from "./Outcomes";
import { useActivityFeed } from "./ActivityFeed";
import { agentState } from "./model";
import { useInboxCount } from "./InboxCount";
import { TurnlessPage } from "./TurnlessPage";
import { InboxPage } from "./InboxPage";
import { useTurnlessServiceAvailability } from "../../state/useTurnlessServiceAvailability";
import { useHumanFeed } from "./HumanFeed";
import { useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { AddSecretButton } from "./AddSecretPage";
import { INTERNAL_TOOLS_INCLUDED, REMOTE_ACCOUNT_REQUIRED } from "@t3tools/contracts";

function InboxRoute({ openSecret, now }: { readonly openSecret: boolean; readonly now: number }) {
  const { data: availability } = useTurnlessServiceAvailability();
  return (
    <TurnlessPage
      title="Inbox"
      header={
        <div className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1">
          {INTERNAL_TOOLS_INCLUDED ? (
            <AddSecretButton
              initiallyOpen={openSecret}
              vaultAvailable={availability?.vaultAvailable}
            />
          ) : null}
          {INTERNAL_TOOLS_INCLUDED && availability?.remoteAvailable === false ? (
            <span className="text-xs text-muted-foreground">{REMOTE_ACCOUNT_REQUIRED}</span>
          ) : null}
        </div>
      }
    >
      <InboxPage now={now} />
    </TurnlessPage>
  );
}

/** Inbox, Work and Outcomes pages. The team itself is T3's thread sidebar. */
export function HumanRouteView({ view }: { readonly view: "inbox" | "work" | "outcomes" }) {
  const { read, actions, refresh } = useHumanFeed();
  const activity = useActivityFeed();
  const humanSnapshot =
    read.status === "ready"
      ? read.snapshot
      : read.status === "unavailable"
        ? read.previous
        : undefined;
  const count = useInboxCount();
  // /secret redirects to the Inbox with the Add secret form open.
  const openSecret = useSearch({ strict: false }).secret === true;
  const [timeZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  if (view === "inbox") return <InboxRoute openSecret={openSecret} now={now} />;
  return (
    <TurnlessPage title={view === "work" ? "Work" : "Outcomes"} wide={view === "work"}>
      {view === "work" ? (
        <Work
          read={activity.work}
          now={now}
          onRefresh={activity.refreshWork}
          {...(actions ? { actions } : {})}
        />
      ) : (
        <Outcomes
          read={activity.outcomes}
          now={now}
          timeZone={timeZone}
          onRefresh={() => {
            activity.refreshOutcomes();
            refresh();
          }}
          attention={{
            stuck: humanSnapshot
              ? humanSnapshot.agents.filter((agent) => agentState(agent) === "Stuck").length
              : null,
            needsYou: count.count,
            stale: count.stale,
          }}
        />
      )}
    </TurnlessPage>
  );
}
