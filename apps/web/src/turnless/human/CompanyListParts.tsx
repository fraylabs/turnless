import { Link } from "@tanstack/react-router";
import { DiamondIcon, MessagesSquareIcon } from "lucide-react";
import { cn } from "../../lib/utils";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { seatFirstSite } from "./Browser.logic";
import { useSidebarBrowser } from "./BrowserFeed";
import { GlobeLink } from "./GlobeLink";
import { LIST_TABS, type AgentListRow, type ListTab } from "./CompanyList.logic";
import type { SidebarTeamRow } from "./SidebarTeam.logic";
import { TeamCharacter } from "./TeamCharacter";

/** The three tabs of the one list; the amber number counts characters that need you. */
export function ListTabs({
  tab,
  onTab,
  attention,
}: {
  tab: ListTab;
  onTab: (tab: ListTab) => void;
  attention: number;
}) {
  return (
    <div role="tablist" aria-label="List" className="mx-2 mb-1 flex shrink-0 gap-0.5">
      {LIST_TABS.map((entry) => (
        <button
          key={entry.id}
          type="button"
          role="tab"
          aria-selected={tab === entry.id}
          onClick={() => onTab(entry.id)}
          className={cn(
            "flex min-w-0 items-center justify-center gap-1 rounded-md px-1.5 py-1 text-[12px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring",
            // Characters carries the amber count, so it gets the room for its whole name.
            entry.id === "characters" ? "flex-[1.7]" : "flex-1",
            tab === entry.id
              ? "bg-sidebar-accent text-foreground"
              : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
          )}
        >
          <span className="truncate">{entry.label}</span>
          {entry.id === "characters" && attention > 0 ? (
            <span
              aria-label={`${attention} need you`}
              className="rounded-full bg-amber-500/15 px-1.5 text-[10px] font-semibold tabular-nums text-amber-700 dark:text-amber-400"
            >
              {attention}
            </span>
          ) : null}
        </button>
      ))}
    </div>
  );
}

/** One running agent: a diamond, what it runs, and the character it works for. */
export function AgentListItem({ agent }: { agent: AgentListRow }) {
  const browser = useSidebarBrowser();
  const environmentId = usePrimaryEnvironmentId();
  const site = seatFirstSite(browser, agent.characterId);
  return (
    <li className="group relative flex min-w-0 list-none items-center rounded-lg hover:bg-sidebar-accent/60">
      {environmentId ? (
        <Link
          to="/$environmentId/$threadId"
          params={{ environmentId, threadId: agent.characterId }}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg py-2 pl-1.5 pr-1 outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <DiamondIcon className="size-4 shrink-0 text-violet-600 dark:text-violet-400" />
          <span className="flex min-w-0 flex-1 flex-col items-start">
            <span className="w-full truncate text-[13px] font-medium">{agent.name}</span>
            <span className="flex max-w-full items-center gap-1 text-[11px] leading-4 text-muted-foreground">
              <TeamCharacter
                id={agent.characterId}
                size={16}
                fallback={<span className="size-4 rounded-full bg-muted" />}
              />
              <span className="truncate">{agent.characterName} · running</span>
            </span>
          </span>
        </Link>
      ) : null}
      {site ? <GlobeLink seat={agent.characterId} site={site} /> : null}
    </li>
  );
}

/** A running meeting, as a row of the Chats tab; it opens the meeting. */
export function MeetingRow({ room }: { room: { id: string; title: string; unread?: boolean } }) {
  return (
    <li className="list-none">
      <Link
        to="/meetings/$id"
        params={{ id: room.id }}
        className="flex min-w-0 items-center gap-1.5 rounded-lg py-2 pl-1.5 pr-1 outline-none hover:bg-sidebar-accent/60 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <MessagesSquareIcon className="size-4 shrink-0 text-muted-foreground" />
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-[13px]",
            room.unread ? "font-semibold" : "font-medium",
          )}
        >
          {room.title}
        </span>
        {room.unread ? (
          <span
            aria-label="Unread"
            className="size-1.5 shrink-0 rounded-full bg-muted-foreground/70"
          />
        ) : null}
      </Link>
    </li>
  );
}

/** Working is sky blue, waiting on you amber, stuck red; Ready and Off have no dot. */
export function StateDot({ state }: { state: SidebarTeamRow["state"] }) {
  const tone =
    state === "Working"
      ? "bg-sky-500"
      : state === "Waiting on you"
        ? "bg-amber-500"
        : state === "Stuck"
          ? "bg-red-500"
          : null;
  if (!tone) return null;
  return (
    <span role="img" aria-label={state} className={cn("size-1.5 shrink-0 rounded-full", tone)} />
  );
}
