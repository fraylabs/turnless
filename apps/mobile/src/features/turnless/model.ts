import {
  characterGroups,
  foldedLabel,
  isListedCharacter,
  runningAgentLines,
} from "@t3tools/client-runtime/character-list";
import { isNeedsYouItem, type TurnlessHumanSnapshot } from "@t3tools/contracts";

/**
 * Phone view of `turnless.human.snapshot`: the same statuses, ordering and one-tap
 * answers as the desktop Team and To-do (apps/web/src/turnless/human), so an answer
 * from the phone reads exactly like one from the Mac.
 */
export type ReadySnapshot = Extract<TurnlessHumanSnapshot, { status: "ready" }>;
export type HumanAgent = ReadySnapshot["agents"][number];
export type HumanInboxItem = ReadySnapshot["inbox"][number];
export type HumanTaskRef = NonNullable<HumanAgent["current"]>;
type HumanTodo = Extract<HumanInboxItem, { kind: "question" }>["todo"];

export type AgentStatus = "Working" | "Waiting on you" | "Stuck" | "Ready" | "Off" | "Unknown";

export function agentStatus(agent: HumanAgent): AgentStatus {
  if (agent.execution === "running") return "Working";
  if (agent.execution !== "idle") return "Unknown";
  if (agent.lifecycle === "off") return "Off";
  if (agent.humanWait) return "Waiting on you";
  if (agent.problem) return "Stuck";
  return "Ready";
}

const statusOrder: Record<AgentStatus, number> = {
  Stuck: 0,
  "Waiting on you": 1,
  Working: 2,
  Ready: 3,
  Unknown: 4,
  Off: 5,
};

const byStatusThenName = (a: HumanAgent, b: HumanAgent) =>
  statusOrder[agentStatus(a)] - statusOrder[agentStatus(b)] ||
  a.name.localeCompare(b.name) ||
  a.threadId.localeCompare(b.threadId);

const taskText = (task: HumanTaskRef): string =>
  task.state === "waiting" && task.waitingOn
    ? `${task.title} · waiting on ${task.waitingOn}`
    : task.title;

export interface AgentLine {
  readonly tone: "default" | "waiting" | "stuck" | "muted";
  readonly now: string;
  /** "Next: …" when there is something after Now. */
  readonly next: string | null;
}

/** The Now/Next lines under an agent's name. */
export function agentLine(agent: HumanAgent): AgentLine {
  const status = agentStatus(agent);
  const next = agent.next
    ? agent.current && agent.queuedCount > 1
      ? `Next: ${agent.next.title} (+${agent.queuedCount - 1} more)`
      : `Next: ${agent.next.title}`
    : null;
  switch (status) {
    case "Stuck":
      return { tone: "stuck", now: agent.problem?.reason ?? "Stopped", next };
    case "Waiting on you":
      return { tone: "waiting", now: agent.humanWait?.reason ?? "Waiting on you", next };
    case "Off":
      return { tone: "muted", now: "Off", next: null };
    case "Working":
      return { tone: "default", now: agent.current ? taskText(agent.current) : "Working", next };
    case "Ready":
    case "Unknown":
      return agent.current
        ? { tone: "default", now: taskText(agent.current), next }
        : next
          ? { tone: "default", now: "Nothing in progress", next }
          : { tone: "muted", now: "Nothing queued", next: null };
  }
}

export interface CharacterSection {
  readonly key: string;
  readonly label: string;
  /** Characters shown as rows: stuck, waiting on you and working first. */
  readonly awake: ReadonlyArray<HumanAgent>;
  /** Asleep and stopped characters behind the section's one collapsed row. */
  readonly folded: ReadonlyArray<HumanAgent>;
  /** The collapsed row's text, e.g. "2 asleep · 1 stopped"; empty when nothing is folded. */
  readonly foldedLabel: string;
}

/**
 * The phone's seat list, same as the desktop sidebar: characters by roster group
 * (alphabetical, ungrouped last), ephemeral hires left out, asleep and stopped
 * characters folded one tap away.
 */
export function characterSections(
  agents: ReadonlyArray<HumanAgent>,
  nowMs: number,
): CharacterSection[] {
  const unique = new Map<string, HumanAgent>();
  for (const agent of agents) if (!unique.has(agent.threadId)) unique.set(agent.threadId, agent);
  // Plain sort on a fresh array: the phone's Hermes lacks the ES2023 copy methods.
  const ordered = [...unique.values()].sort(byStatusThenName);
  return characterGroups(ordered, nowMs).map((group) => ({
    key: group.group === null ? "ungrouped" : `group:${group.group}`,
    label: group.label,
    awake: group.awake,
    folded: group.folded,
    foldedLabel: foldedLabel(group),
  }));
}

/** Characters on the seat list: every roster seat except ephemeral hires. */
export const listedCharacters = (agents: ReadonlyArray<HumanAgent>): HumanAgent[] =>
  agents.filter(isListedCharacter);

export { runningAgentLines };

export interface TodoChoice {
  readonly label: string;
  readonly answer: string;
  readonly recommended?: boolean;
}

/**
 * One-tap answers: the desktop's labels and fixed phrases (apps/web snapshotAdapter
 * todoChoices). The Mac's server expands "Approved as recommended." from the question's
 * stored, unmasked recommendation, so the masked text this phone shows is never sent
 * back as the answer. With no recommendation there is nothing to approve: reply instead.
 */
export function todoChoices(todo: HumanTodo): TodoChoice[] {
  if (todo?.choices)
    return todo.choices.map((answer, index) => ({
      label: answer,
      answer,
      recommended: index === 0,
    }));
  if (todo?.kind === "action")
    return [
      { label: "Done", answer: "Done: I did this.", recommended: true },
      { label: "Can’t do this", answer: "I can't do this. Find another way or drop it." },
    ];
  if (!todo?.recommendation) return [];
  return [
    { label: "Approve", answer: "Approved as recommended.", recommended: true },
    { label: "Decline", answer: "Declined." },
  ];
}

/** One inbox item across the environment's projects: item ids are only unique per project. */
export const inboxItemKey = (item: HumanInboxItem): string => `${item.projectId}\u0000${item.id}`;

/** The Inbox's items (every question waiting on the user), in the server's order. */
export function openTodos(snapshot: ReadySnapshot): ReadonlyArray<HumanInboxItem> {
  const seen = new Set<string>();
  return snapshot.inbox.filter((item) => {
    if (!isNeedsYouItem(item)) return false;
    const key = inboxItemKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function todoCount(snapshot: TurnlessHumanSnapshot | null): number | null {
  return snapshot?.status === "ready" ? openTodos(snapshot).length : null;
}

/** "5m ago" style age for card footers. */
export function relativeAge(iso: string, nowMs: number): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const minutes = Math.max(0, Math.round((nowMs - at) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}
