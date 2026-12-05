/**
 * The seat list shows characters only: long-lived roster seats, grouped by
 * their roster `group`. One-shot sub-agents never get a row of their own; while
 * one runs it is a single "running" line under the character that started it.
 * Ephemeral hires are left out. The desktop sidebar is one flat list without
 * stopped characters (listedCharacters). The phone Team screen still groups:
 * asleep and stopped characters fold into one collapsed row per group.
 *
 * @module characterList
 */

/** The fields the list needs; both the web HumanAgent and the wire agent have them. */
export interface CharacterListAgent {
  readonly lifecycle: "active" | "off";
  readonly execution: "running" | "idle" | "unknown";
  readonly current: unknown;
  readonly next?: unknown;
  readonly queuedCount?: number;
  readonly humanWait: unknown;
  readonly problem: unknown;
  readonly lastActiveAt: string | null;
  readonly group?: string | undefined;
  readonly ephemeral?: true | undefined;
  readonly openTasks?: number | undefined;
  readonly lastTurnAt?: string | null | undefined;
  readonly runningAgents?:
    | ReadonlyArray<{ readonly id: string; readonly name: string }>
    | undefined;
}

export interface CharacterGroup<A> {
  /** The roster group, or null for the final group of ungrouped characters. */
  readonly group: string | null;
  readonly label: string;
  /** Shown as rows, in the order given. */
  readonly awake: ReadonlyArray<A>;
  /** Asleep and stopped characters behind the group's one collapsed row. */
  readonly folded: ReadonlyArray<A>;
  readonly asleep: number;
  readonly stopped: number;
}

/** Label of the final group of characters without a roster group. */
export const UNGROUPED_LABEL = "Other";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Ephemeral hires are one-shot work, not characters: never in the seat list. */
export const isListedCharacter = (agent: CharacterListAgent): boolean => agent.ephemeral !== true;

/** Its thread can't take turns: retired from the roster or its chat archived. */
export const isStopped = (agent: CharacterListAgent): boolean => agent.lifecycle === "off";

/**
 * The desktop sidebar's characters: one flat list in the order given. Ephemeral
 * hires and stopped characters are left out; an asleep character keeps its row.
 */
export function listedCharacters<A extends CharacterListAgent>(
  agents: ReadonlyArray<A>,
): ReadonlyArray<A> {
  return agents.filter((agent) => isListedCharacter(agent) && !isStopped(agent));
}

const hasOpenWork = (agent: CharacterListAgent): boolean =>
  agent.openTasks !== undefined
    ? agent.openTasks > 0
    : agent.current != null ||
      agent.next != null ||
      (agent.queuedCount ?? 0) > 0 ||
      agent.humanWait != null;

/**
 * No open task and no turn in the last 24 hours. A character that is running,
 * running sub-agents, stuck or waiting on you is never asleep.
 */
export function isAsleep(agent: CharacterListAgent, nowMs: number): boolean {
  if (isStopped(agent)) return false;
  if (agent.execution === "running" || (agent.runningAgents?.length ?? 0) > 0) return false;
  if (agent.problem != null || agent.humanWait != null) return false;
  if (hasOpenWork(agent)) return false;
  const last = agent.lastTurnAt !== undefined ? agent.lastTurnAt : agent.lastActiveAt;
  const at = last ? Date.parse(last) : Number.NaN;
  return !Number.isFinite(at) || nowMs - at >= DAY_MS;
}

const groupOf = (agent: CharacterListAgent): string | null => {
  const group = agent.group?.trim();
  return group ? group : null;
};

/**
 * Characters by roster group, groups alphabetical and ungrouped last. Each
 * group keeps the given order; asleep and stopped characters go behind its
 * folded row. Ephemeral hires are dropped.
 */
export function characterGroups<A extends CharacterListAgent>(
  agents: ReadonlyArray<A>,
  nowMs: number,
): ReadonlyArray<CharacterGroup<A>> {
  const byGroup = new Map<string | null, A[]>();
  for (const agent of agents) {
    if (!isListedCharacter(agent)) continue;
    const group = groupOf(agent);
    const members = byGroup.get(group);
    if (members) members.push(agent);
    else byGroup.set(group, [agent]);
  }
  const named = [...byGroup.keys()]
    .filter((group): group is string => group !== null)
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  const order: Array<string | null> = byGroup.has(null) ? [...named, null] : named;
  return order.map((group) => {
    const members = byGroup.get(group) ?? [];
    const awake: A[] = [];
    const folded: A[] = [];
    let asleep = 0;
    let stopped = 0;
    for (const agent of members) {
      if (isStopped(agent)) {
        stopped += 1;
        folded.push(agent);
      } else if (isAsleep(agent, nowMs)) {
        asleep += 1;
        folded.push(agent);
      } else awake.push(agent);
    }
    return { group, label: group ?? UNGROUPED_LABEL, awake, folded, asleep, stopped };
  });
}

/** The collapsed row's text, e.g. "3 asleep · 1 stopped"; empty when nothing folded. */
export function foldedLabel(group: Pick<CharacterGroup<unknown>, "asleep" | "stopped">): string {
  return [
    ...(group.asleep > 0 ? [`${group.asleep} asleep`] : []),
    ...(group.stopped > 0 ? [`${group.stopped} stopped`] : []),
  ].join(" · ");
}

/**
 * One line per running sub-agent under its character: its name or role, then
 * "running". An agent.run run is one of these, named by its skill, and its line
 * goes when the run ends.
 */
export function runningAgentLines(
  agent: Pick<CharacterListAgent, "runningAgents">,
): ReadonlyArray<{ readonly id: string; readonly text: string }> {
  return (agent.runningAgents ?? []).map((run) => ({
    id: run.id,
    text: `${run.name.trim() || "Agent"} running`,
  }));
}

/** Every conversation is one of three kinds; see the server's conversationKind. */
export type ListedConversationKind = "chat" | "agent" | "character";

/**
 * How the list names a conversation's kind, so a person sees the three apart:
 * "Chat", "Agent" or "Character". Null when the server sent no kind (an older
 * server), so nothing is labelled wrong.
 */
export function conversationKindLabel(
  kind: ListedConversationKind | undefined,
): "Chat" | "Agent" | "Character" | null {
  switch (kind) {
    case "chat":
      return "Chat";
    case "agent":
      return "Agent";
    case "character":
      return "Character";
    default:
      return null;
  }
}
