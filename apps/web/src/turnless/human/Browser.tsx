import type { TurnlessBrowserFeed, TurnlessBrowserTab } from "@t3tools/contracts";
import { Link, useCanGoBack, useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { Button } from "../../components/ui/button";
import { Skeleton } from "../../components/ui/skeleton";
import { cn } from "../../lib/utils";
import {
  browserLanding,
  closedTodayLine,
  eventLabel,
  groupBySeat,
  pictureNote,
  tabWhere,
  type BrowserSeat,
} from "./Browser.logic";
import { browserFeedOf, useBrowserTabs, useCloseBrowserTab } from "./BrowserFeed";
import { UseThisPage } from "./BrowserOwnerControls";
import { useHumanFeed } from "./HumanFeed";
import { feedSnapshot } from "./Inbox.logic";
import { formatWhen } from "./time";
import { PageEmpty, PageHint, TurnlessPage } from "./TurnlessPage";

function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function useSeats(): ReadonlyArray<BrowserSeat> {
  const { read } = useHumanFeed();
  return feedSnapshot(read)?.agents ?? [];
}

function StateDot({ state }: { readonly state: TurnlessBrowserTab["state"] }) {
  return (
    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
      <span
        aria-hidden
        className={cn(
          "size-1.5 rounded-full",
          state === "working" ? "bg-emerald-500" : "bg-muted-foreground/40",
        )}
      />
      {state === "working" ? "Working" : "Idle"}
    </span>
  );
}

/** The masked picture, or a grey box saying why there's none. Never an unmasked page. */
export function TabPicture({
  tab,
  large = false,
}: {
  readonly tab: Pick<TurnlessBrowserTab, "thumbnail" | "view" | "site">;
  readonly large?: boolean;
}) {
  const note = pictureNote(tab);
  return (
    <div
      className={cn(
        "relative overflow-hidden rounded-md border border-border bg-muted",
        large ? "aspect-[16/10] w-full" : "aspect-[16/10] w-40 shrink-0",
      )}
    >
      {tab.thumbnail && tab.view !== "unavailable" ? (
        <img
          src={tab.thumbnail.data}
          alt={`${tab.site}, with private text blacked out`}
          className="size-full object-cover object-top"
        />
      ) : (
        <span className="absolute inset-0 flex items-center justify-center p-2 text-center text-[11px] text-muted-foreground">
          {note}
        </span>
      )}
    </div>
  );
}

/** One tab: a larger live view, who has it, where it may go, its history, and Close tab. */
export function BrowserTabDetail({
  tab,
  seat,
  now,
  onClose,
  closing,
  failed,
}: {
  readonly tab: TurnlessBrowserTab;
  readonly seat: BrowserSeat | undefined;
  readonly now: number;
  readonly onClose: () => void;
  readonly closing: boolean;
  readonly failed: boolean;
}) {
  return (
    <div className="flex flex-col gap-5">
      <TabPicture tab={tab} large />
      <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 text-sm">
        <dt className="text-muted-foreground">Seat</dt>
        <dd>{seat?.name || "Former seat"}</dd>
        <dt className="text-muted-foreground">Task</dt>
        <dd>{seat?.current?.title || "No task"}</dd>
        <dt className="text-muted-foreground">Site</dt>
        <dd>
          {tab.site} · {tabWhere(tab)}
        </dd>
        <dt className="text-muted-foreground">Allowed</dt>
        <dd className="flex flex-col">
          {tab.allowedOrigins.length > 0
            ? tab.allowedOrigins.map((origin) => <span key={origin}>{origin}</span>)
            : "None"}
        </dd>
        <dt className="text-muted-foreground">State</dt>
        <dd>
          <StateDot state={tab.state} />
          {tab.lastStepAt ? (
            <PageHint> · last step {formatWhen(tab.lastStepAt, now)}</PageHint>
          ) : null}
        </dd>
      </dl>
      <section aria-label="History" className="flex flex-col gap-1">
        <h2 className="text-sm font-medium">History</h2>
        {tab.events.length === 0 ? (
          <PageHint>Nothing yet.</PageHint>
        ) : (
          <ol className="flex flex-col gap-1 text-sm">
            {tab.events.toReversed().map((event, index) => (
              <li key={`${event.at}-${index}`} className="flex gap-3">
                <span className="w-24 shrink-0 text-xs text-muted-foreground">
                  {formatWhen(event.at, now)}
                </span>
                <span className="min-w-0 break-words">{eventLabel(event)}</span>
              </li>
            ))}
          </ol>
        )}
      </section>
      <div className="flex items-center gap-3">
        <Button variant="outline" size="sm" disabled={closing} onClick={onClose}>
          Close tab
        </Button>
        {failed ? (
          <PageHint className="text-destructive">The tab couldn't be closed.</PageHint>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Every open page of every seat, each with its live view and Close. This is how a seat's
 * second and later sites, and pages held by a seat with no row, stay reachable.
 */
export function OpenPagesList({
  tabs,
  seats,
  current,
  closing,
  onClose,
}: {
  readonly tabs: ReadonlyArray<TurnlessBrowserTab>;
  readonly seats: ReadonlyArray<BrowserSeat>;
  readonly current: { readonly seat: string; readonly site: string };
  readonly closing: string | null;
  readonly onClose: (seat: string, site: string) => void;
}) {
  const groups = groupBySeat(tabs, seats);
  return (
    <section aria-label="All open pages" className="flex flex-col gap-3">
      <h2 className="text-sm font-medium">All open pages</h2>
      {groups.map((group) => (
        <div key={group.seat} aria-label={group.name} className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">{group.name}</span>
          <ul className="flex flex-col gap-1">
            {group.tabs.map((tab) => {
              const here = tab.seat === current.seat && tab.site === current.site;
              return (
                <li
                  key={tab.site}
                  className="flex items-center gap-2 rounded-lg border border-border px-2 py-1.5"
                >
                  <Link
                    to="/browser/$seat/$site"
                    params={{ seat: tab.seat, site: tab.site }}
                    aria-current={here ? "page" : undefined}
                    className={cn(
                      "flex min-w-0 flex-1 flex-col text-sm hover:underline",
                      here && "font-medium",
                    )}
                  >
                    <span>{tab.site}</span>
                    <span className="truncate text-xs text-muted-foreground">{tabWhere(tab)}</span>
                  </Link>
                  <StateDot state={tab.state} />
                  <Button
                    variant="outline"
                    size="compact"
                    disabled={closing === `${tab.seat}/${tab.site}`}
                    aria-label={`Close ${tab.site}`}
                    onClick={() => onClose(tab.seat, tab.site)}
                  >
                    Close
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </section>
  );
}

/**
 * The old Browser page's address. The page is gone: a globe on the row of whoever has a
 * page open leads to its live view. This goes to the first open page, or the Inbox.
 */
export function BrowserRedirect() {
  const { read } = useBrowserTabs({ thumbnails: "none" }, 3_000);
  const navigate = useNavigate();
  const landing = browserLanding(browserFeedOf(read));
  const settled = read.status !== "loading";
  const target = landing.to === "/inbox" ? "" : `${landing.seat}/${landing.site}`;
  useEffect(() => {
    if (!settled) return;
    if (landing.to === "/inbox") void navigate({ to: "/inbox", replace: true });
    else
      void navigate({
        to: landing.to,
        params: { seat: landing.seat, site: landing.site },
        replace: true,
      });
    // The target string stands for the landing.
  }, [settled, target, navigate]);
  return (
    <TurnlessPage title="Open page">
      <Skeleton className="aspect-[16/10] w-full rounded-xl" />
    </TurnlessPage>
  );
}

export function BrowserTabRouteView({
  seat,
  site,
}: {
  readonly seat: string;
  readonly site: string;
}) {
  const { read, refresh } = useBrowserTabs({ thumbnails: "large", focus: { seat, site } }, 2_000);
  const seats = useSeats();
  const now = useNow();
  const close = useCloseBrowserTab();
  const navigate = useNavigate();
  const router = useRouter();
  const canGoBack = useCanGoBack();
  const [closing, setClosing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [closingOther, setClosingOther] = useState<string | null>(null);
  const feed: TurnlessBrowserFeed | undefined = browserFeedOf(read);
  const tab = feed?.tabs.find((entry) => entry.seat === seat && entry.site === site);
  const closeCurrent = () => {
    setClosing(true);
    setFailed(false);
    void close(seat, site).then((closed) => {
      setClosing(false);
      if (!closed) return setFailed(true);
      refresh();
      // Back to the row whose globe opened this page, or the Inbox.
      if (canGoBack) router.history.back();
      else void navigate({ to: "/inbox" });
    });
  };
  return (
    <TurnlessPage title={tab ? `Open page · ${tab.site}` : "Open page"}>
      {tab ? (
        <>
          {feed?.owner?.available && <UseThisPage seat={seat} site={site} onChanged={refresh} />}
          <BrowserTabDetail
            tab={tab}
            seat={seats.find((entry) => entry.id === seat)}
            now={now}
            closing={closing}
            failed={failed}
            onClose={closeCurrent}
          />
          {feed && feed.tabs.length > 1 ? (
            <OpenPagesList
              tabs={feed.tabs}
              seats={seats}
              current={{ seat, site }}
              closing={closingOther}
              onClose={(otherSeat, otherSite) => {
                if (otherSeat === seat && otherSite === site) return closeCurrent();
                setClosingOther(`${otherSeat}/${otherSite}`);
                void close(otherSeat, otherSite).then(() => {
                  setClosingOther(null);
                  refresh();
                });
              }}
            />
          ) : null}
          {feed ? <PageHint>{closedTodayLine(feed.closedToday)}</PageHint> : null}
        </>
      ) : read.status === "loading" ? (
        <Skeleton className="aspect-[16/10] w-full rounded-xl" />
      ) : (
        <PageEmpty
          title="This tab is closed"
          description={<Link to="/inbox">Back to the Inbox</Link>}
        />
      )}
    </TurnlessPage>
  );
}
