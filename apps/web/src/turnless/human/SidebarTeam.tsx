import { Link } from "@tanstack/react-router";
import { useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import { Button } from "../../components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { useHumanFeed } from "./HumanFeed";
import { formatWhen } from "./time";
import type { HumanActions } from "./actions";
import type { HumanMutation } from "./ports";
import {
  groupTeamThreadsByProject,
  sidebarTeamIndex,
  teamThreadKey,
  withNativeWait,
  type SidebarTeamRow,
} from "./SidebarTeam.logic";

export function useSidebarTeamIndex(): ReadonlyMap<string, SidebarTeamRow> {
  return sidebarTeamIndex(useHumanFeed().read);
}

/** The agent row for a sidebar thread, including any approval or question pending in it. */
export function useSidebarTeamRow(thread: {
  readonly environmentId: string;
  readonly id: string;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
}): SidebarTeamRow | undefined {
  return withNativeWait(
    useSidebarTeamIndex().get(teamThreadKey(thread.environmentId, thread.id)),
    thread,
  );
}

/**
 * Replaces T3's thread pill for agent rows. Same hues as the thread pills
 * (sky working, amber needs-you, red failure) so a row reads the same color
 * everywhere it surfaces.
 */
export function sidebarTeamTopStatus(
  row: SidebarTeamRow,
  isActive: boolean,
): {
  label: string;
  icon: "working" | "stuck" | "waiting" | null;
  className: string;
} {
  switch (row.state) {
    case "Working":
      return {
        label: "Working",
        icon: "working",
        className: cn("text-sky-600 dark:text-sky-400", !isActive && "opacity-75"),
      };
    case "Stuck":
      return { label: "Stuck", icon: "stuck", className: "text-red-700 dark:text-red-300" };
    case "Waiting on you":
      return {
        label: "Waiting on you",
        icon: "waiting",
        className: "text-amber-700 dark:text-amber-300",
      };
    case "Ready":
      return { label: "Ready", icon: null, className: "text-secondary-label" };
    case "Off":
      return { label: "Off", icon: null, className: "text-muted-foreground/60" };
  }
}

const stopRow = (event: MouseEvent) => event.stopPropagation();

/** Line 3 of an agent row: Now / Next, or the plain reason and the one action that resolves it. */
export function SidebarTeamDetail({
  row,
  waitingOpensInbox = false,
}: {
  row: SidebarTeamRow;
  /** Open on a waiting row goes to its card in the Inbox instead of the character's chat. */
  waitingOpensInbox?: boolean;
}) {
  const { actions, refresh } = useHumanFeed();
  let action: ReactNode = null;
  if (row.state === "Waiting on you" && row.inboxAnchor) {
    const className =
      "shrink-0 rounded-sm font-medium text-amber-700 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring dark:text-amber-300";
    action = waitingOpensInbox ? (
      <Link to="/inbox" hash={row.inboxAnchor} onClick={stopRow} className={className}>
        Open
      </Link>
    ) : (
      <Link
        to="/$environmentId/$threadId"
        params={{ environmentId: row.agent.environmentId, threadId: row.agent.id }}
        onClick={stopRow}
        className={className}
      >
        Open
      </Link>
    );
  } else if (row.state === "Stuck" && row.fix && actions) {
    action = (
      <SidebarFixButton
        actions={actions}
        onRefresh={refresh}
        label={row.fix.label}
        offeredAt={row.offeredAt}
        input={{ kind: "fix", target: row.fix.target, actionId: row.fix.actionId }}
        nextStep={row.instruction ?? `Open the chat and tell ${row.agent.name} what you see.`}
      />
    );
  } else if (row.state === "Stuck" && row.instruction) {
    // No automatic Fix: the plain instruction, a hover or focus away.
    action = (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              onClick={stopRow}
              className="shrink-0 rounded-sm font-medium text-red-700 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring dark:text-red-300"
            />
          }
        >
          How to fix
        </TooltipTrigger>
        <TooltipPopup side="top" className="max-w-64">
          {row.instruction}
        </TooltipPopup>
      </Tooltip>
    );
  } else if (row.queuedAfterNow > 0) {
    const count = (
      <span className="shrink-0 tabular-nums text-muted-foreground/60">
        +{row.queuedAfterNow} next
      </span>
    );
    action = row.nextTitle ? (
      <Tooltip>
        <TooltipTrigger render={count} />
        <TooltipPopup side="top">Next: {row.nextTitle}</TooltipPopup>
      </Tooltip>
    ) : (
      count
    );
  }
  if (!row.detail.text && !action) return null;
  const text = (
    <span
      className={cn(
        "min-w-0 flex-1 truncate",
        row.detail.tone === "stuck" && "text-red-700/90 dark:text-red-300/90",
        row.detail.tone === "muted" && "text-muted-foreground/80",
      )}
    >
      {row.detail.idle && row.agent.lastActiveAt
        ? `Idle · ${formatWhen(row.agent.lastActiveAt, Date.parse(row.offeredAt) || 0)}`
        : row.detail.text}
    </span>
  );
  return (
    <div
      data-testid="sidebar-team-detail"
      className="flex min-w-0 items-center gap-1.5 pl-7 text-muted-foreground text-xs leading-4"
    >
      {row.detail.raw ? (
        // The whole reason and the recorded text behind it, a hover or focus away.
        <Tooltip>
          <TooltipTrigger render={text} />
          <TooltipPopup side="top" className="max-w-80">
            <p>{row.detail.text}</p>
            <p className="mt-1 text-muted-foreground">Details</p>
            <pre className="line-clamp-6 whitespace-pre-wrap break-words font-mono text-[11px]">
              {row.detail.raw}
            </pre>
          </TooltipPopup>
        </Tooltip>
      ) : (
        text
      )}
      {action}
    </div>
  );
}

/**
 * Compact form of ActionButton for the row: the same durable mutation record,
 * so a lost response is checked, never re-sent.
 */
function SidebarFixButton({
  actions,
  input,
  label,
  offeredAt,
  onRefresh,
  nextStep,
}: {
  actions: HumanActions;
  input: HumanMutation;
  label: string;
  offeredAt: string;
  onRefresh: () => void;
  /** What to do when the Fix doesn't take. */
  nextStep: string;
}) {
  const record = useSyncExternalStore(
    actions.subscribe,
    () => actions.get(input),
    () => null,
  );
  const [failure, setFailure] = useState<string | null>(null);
  const status = record?.receipt.status;
  const pending = status === "accepted" || status === "unknown";
  const done = status === "resolved";
  // Refused on this offer: wait for a fresh snapshot instead of a dead button.
  const refused =
    status === "rejected" && (record?.offeredAt === undefined || record.offeredAt === offeredAt);
  const settle = (receipt: { status: string }) => {
    if (receipt.status === "resolved" || receipt.status === "rejected") onRefresh();
  };
  // A Fix that didn't take says why, and what to do next.
  const note =
    failure ??
    (status === "rejected"
      ? `${record?.receipt.explanation ?? "That didn’t fix it."} ${nextStep}`
      : (record?.receipt.explanation ?? null));
  const button = (
    <Button
      size="micro"
      variant="outline"
      className="shrink-0"
      disabled={done || refused}
      onClick={(event) => {
        event.stopPropagation();
        setFailure(null);
        try {
          // Uncertain work is only ever checked, never submitted again.
          const result = pending
            ? actions.reconcile(input, new AbortController().signal)
            : actions.submit(input, offeredAt);
          void result
            .then(settle)
            .catch(() =>
              setFailure(
                "Couldn’t save action progress. No new request will be sent until it can be saved.",
              ),
            );
        } catch {
          setFailure("Couldn’t save action progress. The request was not sent.");
        }
      }}
    >
      {done ? "Done" : pending ? "Checking…" : refused ? "Not accepted" : label}
    </Button>
  );
  return note ? (
    <Tooltip>
      <TooltipTrigger render={button} />
      <TooltipPopup side="top">{note}</TooltipPopup>
    </Tooltip>
  ) : (
    button
  );
}

export function SidebarTeamSectionHeader({ count }: { count: number }) {
  return (
    <li className="list-none h-7" data-testid="sidebar-team-attention-header">
      <div
        aria-label={`Attention: ${count}`}
        className="flex h-full w-full items-center gap-2 px-2 text-left text-xs font-medium text-amber-700 dark:text-amber-400"
      >
        <span className="shrink-0">Attention</span>
        <span aria-hidden className="h-px min-w-2 flex-1 bg-amber-500/25" />
      </div>
    </li>
  );
}

/** A quiet section label (Team, Chats, a project) in the same style as Attention. */
export function SidebarGroupHeader({
  label,
  nested = false,
}: {
  readonly label: string;
  readonly nested?: boolean;
}) {
  return (
    <li
      className={nested ? "list-none h-6" : "list-none mt-3 h-7"}
      data-testid="sidebar-group-header"
    >
      <div
        className={
          nested
            ? "flex h-full w-full items-center px-2 text-[11px] text-muted-foreground/80"
            : "flex h-full w-full items-center px-2 text-xs font-medium text-muted-foreground"
        }
      >
        {label}
      </div>
    </li>
  );
}

/**
 * The Team section's rows, under one nested heading per logical project when
 * the team spans more than one. A project scope narrows Team to one project,
 * so it never shows headings. Each heading's key occurs once: React leaves
 * stale rows behind for repeated keys.
 */
export function sidebarTeamProjectItems<T>(
  threads: ReadonlyArray<T>,
  groupOf: (thread: T) => { readonly key: string; readonly label: string },
  renderRow: (thread: T) => ReactNode,
): ReactNode[] {
  const groups = groupTeamThreadsByProject(threads, groupOf);
  return groups.flatMap((group) => [
    ...(groups.length > 1
      ? [<SidebarGroupHeader key={`team-project-${group.key}`} label={group.label} nested />]
      : []),
    ...group.threads.map(renderRow),
  ]);
}
