import type { ScopedThreadRef } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { listedCharacters } from "@t3tools/client-runtime/character-list";
import { feedAnchor, nativeAnchor } from "./Inbox.logic";
import { agentState, type AgentState } from "./model";
import type { HumanAgent, HumanReadState, HumanSnapshot, HumanTaskRef, SafeFix } from "./ports";

/**
 * Team state for T3's own sidebar rows. An agent IS a T3 thread: the row joins the
 * feed by the scoped thread key, so a thread without a roster entry stays a plain
 * T3 thread and an agent the feed can't classify keeps T3's own session status.
 */
export interface SidebarTeamRow {
  readonly agent: HumanAgent;
  readonly state: AgentState;
  /** Line 3 of the row: what the agent is on, or why it needs attention. */
  readonly detail: {
    readonly tone: "default" | "waiting" | "stuck" | "muted";
    readonly text: string;
    /** The recorded code and text behind a stuck reason, for Details. */
    readonly raw?: string;
    /** An idle character: the row adds when it last moved. */
    readonly idle?: true;
  };
  /** Tasks after the current one, shown as "+N next". */
  readonly queuedAfterNow: number;
  readonly nextTitle: string | null;
  /** Only offered from a current snapshot; a stale read never runs a fix. */
  readonly fix: SafeFix | null;
  /** What the person does when there's no automatic Fix (or it didn't take). */
  readonly instruction: string | null;
  /** The snapshot that offered the fix; a refused fix is retried only on a fresh offer. */
  readonly offeredAt: string;
  /** Element id of this wait on the Inbox page. */
  readonly inboxAnchor: string | null;
  /** Position of this agent's wait in the Inbox, so the Inbox uses the same order. */
  readonly inboxRank: number;
  readonly stale: boolean;
  /** The feed couldn't classify this agent (e.g. execution unknown): a neutral row. */
  readonly unknown: boolean;
}

export const teamThreadKey = (environmentId: string, threadId: string): string =>
  // Same key the sidebar uses for its rows; the feed carries plain strings.
  scopedThreadKey({ environmentId, threadId } as ScopedThreadRef);

const taskText = (task: HumanTaskRef): string =>
  task.state === "waiting" && task.waitingOn
    ? `${task.title} · waiting on ${task.waitingOn}`
    : task.title;

export function sidebarTeamRow(
  agent: HumanAgent,
  stale: boolean,
  offeredAt = "",
  inboxRank = Number.MAX_SAFE_INTEGER,
): SidebarTeamRow | null {
  const known = agentState(agent);
  // Roster membership decides Team; an agent in an unknown state keeps a neutral row.
  const state = known ?? "Ready";
  const nextTitle = agent.next?.title ?? null;
  const base = {
    agent,
    state,
    nextTitle,
    stale,
    offeredAt,
    fix: null,
    instruction: null,
    inboxAnchor: null,
    inboxRank,
    unknown: known === null,
    queuedAfterNow: agent.current ? agent.queuedCount : 0,
  };
  switch (state) {
    case "Stuck":
      return {
        ...base,
        detail: {
          tone: "stuck",
          text: agent.problem?.reason ?? "Stopped",
          ...(agent.problem?.raw ? { raw: agent.problem.raw } : {}),
        },
        fix: stale ? null : (agent.problem?.fix ?? null),
        instruction: agent.problem?.instruction ?? null,
      };
    case "Waiting on you":
      return {
        ...base,
        detail: { tone: "waiting", text: agent.humanWait?.reason ?? "Waiting on you" },
        inboxAnchor: agent.humanWait ? feedAnchor(agent.humanWait.inboxTarget) : null,
      };
    case "Off":
      return { ...base, detail: { tone: "muted", text: "Off" } };
    case "Working":
      // The current task, else what it last finished, ticked so it doesn't read as current.
      return {
        ...base,
        detail: agent.current
          ? { tone: "default", text: taskText(agent.current) }
          : { tone: "muted", text: agent.lastResult ? `✓ ${agent.lastResult.title}` : "" },
      };
    case "Ready":
      if (known === null) return { ...base, detail: { tone: "muted", text: "" } };
      return {
        ...base,
        detail: agent.current
          ? { tone: "default", text: taskText(agent.current) }
          : agent.waitReason
            ? { tone: "muted", text: agent.waitReason }
            : nextTitle
              ? { tone: "default", text: `Next: ${nextTitle}` }
              : agent.lastResult
                ? { tone: "muted", text: `✓ ${agent.lastResult.title}` }
                : { tone: "muted", text: "Idle", idle: true },
      };
  }
}

/**
 * A tool approval or question pending in the agent's own thread pauses it on you,
 * even while its turn is technically running. Stuck stays Stuck: its fix comes first.
 */
export function withNativeWait(
  row: SidebarTeamRow | undefined,
  thread: {
    readonly environmentId: string;
    readonly id: string;
    readonly hasPendingApprovals: boolean;
    readonly hasPendingUserInput: boolean;
  },
): SidebarTeamRow | undefined {
  if (!row || row.state === "Stuck" || row.state === "Off") return row;
  if (!thread.hasPendingApprovals && !thread.hasPendingUserInput) return row;
  return {
    ...row,
    state: "Waiting on you",
    detail: {
      tone: "waiting",
      text: thread.hasPendingApprovals ? "Waiting for your approval" : "Has a question for you",
    },
    inboxAnchor: nativeAnchor(thread.environmentId, thread.id),
  };
}

export const needsYou = (row: SidebarTeamRow | undefined): boolean =>
  row?.state === "Stuck" || row?.state === "Waiting on you";

const indexCache = new WeakMap<HumanSnapshot, Map<string, SidebarTeamRow>>();
const staleIndexCache = new WeakMap<HumanSnapshot, Map<string, SidebarTeamRow>>();

/**
 * Rows by scoped thread key, cached per snapshot so every sidebar row can read it
 * cheaply. Loading or never-loaded reads have no team rows: the sidebar stays T3's.
 */
export function sidebarTeamIndex(read: HumanReadState): ReadonlyMap<string, SidebarTeamRow> {
  const snapshot =
    read.status === "ready" ? read.snapshot : read.status === "unavailable" ? read.previous : null;
  if (!snapshot) return EMPTY;
  const stale = read.status !== "ready" || snapshot.freshness !== "current";
  const cache = stale ? staleIndexCache : indexCache;
  const cached = cache.get(snapshot);
  if (cached) return cached;
  const index = new Map<string, SidebarTeamRow>();
  const inboxOrder = new Map(snapshot.inbox.map((item, rank) => [feedAnchor(item.target), rank]));
  for (const agent of snapshot.agents) {
    const anchor = agent.humanWait ? feedAnchor(agent.humanWait.inboxTarget) : null;
    const row = sidebarTeamRow(
      agent,
      stale,
      snapshot.capturedAt,
      anchor === null ? undefined : inboxOrder.get(anchor),
    );
    if (row) index.set(teamThreadKey(agent.environmentId, agent.id), row);
  }
  cache.set(snapshot, index);
  return index;
}
const EMPTY: ReadonlyMap<string, SidebarTeamRow> = new Map();

/** Stuck first, then the Inbox's own order; anything else keeps the sidebar's order. */
export function sortNeedsYou<T>(
  threads: ReadonlyArray<T>,
  rowOf: (thread: T) => SidebarTeamRow | undefined,
): T[] {
  const rank = (thread: T) => (rowOf(thread)?.state === "Stuck" ? 0 : 1);
  const inbox = (thread: T) => rowOf(thread)?.inboxRank ?? Number.MAX_SAFE_INTEGER;
  return threads
    .map((thread, index) => ({ thread, index }))
    .sort(
      (a, b) =>
        rank(a.thread) - rank(b.thread) || inbox(a.thread) - inbox(b.thread) || a.index - b.index,
    )
    .map((entry) => entry.thread);
}

export interface TeamProjectGroup<T> {
  readonly key: string;
  readonly label: string;
  readonly threads: ReadonlyArray<T>;
}

/**
 * Team rows bucketed by the sidebar's logical project, so worktrees of one
 * repository share a group and each group key occurs once. Groups sort by
 * label, then key; rows keep their incoming order.
 */
export function groupTeamThreadsByProject<T>(
  threads: ReadonlyArray<T>,
  groupOf: (thread: T) => { readonly key: string; readonly label: string },
): TeamProjectGroup<T>[] {
  const groups = new Map<string, { key: string; label: string; threads: T[] }>();
  for (const thread of threads) {
    const { key, label } = groupOf(thread);
    const group = groups.get(key);
    if (group) group.threads.push(thread);
    else groups.set(key, { key, label, threads: [thread] });
  }
  return [...groups.values()].toSorted(
    (a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key),
  );
}

/**
 * The sidebar's characters as one flat list, in the sidebar's order: ephemeral
 * hires and stopped characters left out, no headings and nothing folded.
 */
export function sidebarCharacters<T>(
  threads: ReadonlyArray<T>,
  rowOf: (thread: T) => SidebarTeamRow | undefined,
): T[] {
  const entries = threads.flatMap((thread) => {
    const row = rowOf(thread);
    return row ? [{ ...row.agent, thread }] : [];
  });
  return listedCharacters(entries).map((entry) => entry.thread);
}
