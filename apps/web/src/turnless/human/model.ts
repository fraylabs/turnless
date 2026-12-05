import type {
  HumanAgent,
  HumanInboxItem,
  HumanReadState,
  HumanScope,
  HumanSnapshot,
} from "./ports";

export type AgentState = "Working" | "Ready" | "Waiting on you" | "Stuck" | "Off";
/**
 * Off, waiting on you and stuck come first, whatever the session is doing: they
 * are what the Inbox shows. Only Working and Ready depend on execution; an unknown
 * execution leaves those unclassified.
 */
export function agentState(agent: HumanAgent): AgentState | null {
  if (agent.lifecycle === "off") return "Off";
  if (agent.lifecycle !== "active") return null;
  if (agent.humanWait) return "Waiting on you";
  if (agent.problem) return "Stuck";
  if (agent.execution === "running") return "Working";
  if (agent.execution === "idle") return "Ready";
  return null;
}
export const scopeKey = (scope: HumanScope): string =>
  JSON.stringify([scope.environmentId, scope.projectId]);
const agentKey = (agent: HumanAgent): string =>
  JSON.stringify([agent.environmentId, agent.projectId, agent.id]);
export function activeInbox(snapshot: HumanSnapshot): ReadonlyArray<HumanInboxItem> {
  const seen = new Set<string>();
  return snapshot.inbox.filter((item) => {
    if (item.state !== "open" || (item.kind === "notice" && !item.actionRequired)) return false;
    const key = JSON.stringify([item.target.environmentId, item.target.projectId, item.sourceId]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
/** Shared count for sidebar and native Dock. Accepted submission does not resolve an item. */
export function actionableCount(state: HumanReadState): {
  readonly count: number | null;
  readonly stale: boolean;
} {
  const snapshot =
    state.status === "ready"
      ? state.snapshot
      : state.status === "unavailable"
        ? state.previous
        : undefined;
  return {
    count: snapshot ? activeInbox(snapshot).length : null,
    stale: state.status !== "ready" || state.snapshot.freshness !== "current",
  };
}
const stateOrder: Record<AgentState, number> = {
  Stuck: 0,
  "Waiting on you": 1,
  Working: 2,
  Ready: 3,
  Off: 4,
};
export function sortAgents(agents: ReadonlyArray<HumanAgent>): HumanAgent[] {
  return [...agents].sort((a, b) => {
    const left = agentState(a);
    const right = agentState(b);
    return (
      (left === null ? 5 : stateOrder[left]) - (right === null ? 5 : stateOrder[right]) ||
      a.name.localeCompare(b.name) ||
      agentKey(a).localeCompare(agentKey(b))
    );
  });
}
/** Reject an invalid boundary as a whole: a client filter is not authorization. */
export function validateHumanSnapshot(snapshot: HumanSnapshot): HumanSnapshot {
  const requireEnum = (value: string, allowed: ReadonlyArray<string>) => {
    if (!allowed.includes(value)) throw new Error("The team update contains an unsupported state.");
  };
  requireEnum(snapshot.freshness, ["current", "stale"]);
  if (!Number.isFinite(Date.parse(snapshot.capturedAt)))
    throw new Error("Couldn’t read the team update time.");
  const projects = new Set(snapshot.projects.map(scopeKey));
  const agentIds = new Set<string>();
  const inboxIds = new Set<string>();
  const requireScope = (scope: HumanScope) => {
    if (!scope.environmentId || !scope.projectId || !projects.has(scopeKey(scope)))
      throw new Error("The team update includes an unavailable project.");
  };
  const requireTarget = (
    target: { id: string; revision: string; fingerprint: string } & HumanScope,
  ) => {
    requireScope(target);
    if (!target.id || !target.revision || !target.fingerprint)
      throw new Error("This action is missing its current details.");
  };
  const requireTask = (task: NonNullable<HumanAgent["current"]>) => {
    requireScope(task);
    requireEnum(task.state, ["to-do", "in-progress", "waiting", "done", "failed", "cancelled"]);
    if (!task.id || !task.title) throw new Error("A task is missing its details.");
  };
  for (const agent of snapshot.agents) {
    requireScope(agent);
    requireEnum(agent.execution, ["running", "idle", "unknown"]);
    requireEnum(agent.lifecycle, ["active", "off"]);
    if (!agent.id || agentIds.has(agentKey(agent)))
      throw new Error("The team update repeats an agent.");
    agentIds.add(agentKey(agent));
    if (!Number.isSafeInteger(agent.queuedCount) || agent.queuedCount < 0)
      throw new Error("Couldn’t read the agent’s queue.");
    if (agent.current) requireTask(agent.current);
    if (agent.next) requireTask(agent.next);
    if (agent.problem && !agent.problem.reason.trim())
      throw new Error("A stopped agent is missing its reason.");
    if (agent.problem?.fix) requireTarget(agent.problem.fix.target);
  }
  for (const item of snapshot.inbox) {
    requireTarget(item.target);
    requireEnum(item.kind, ["question", "approval", "plan-question", "problem", "notice"]);
    requireEnum(item.state, ["open", "resolved", "withdrawn"]);
    const itemKey = JSON.stringify([scopeKey(item.target), item.target.id]);
    if (inboxIds.has(itemKey)) throw new Error("The Inbox update repeats an item.");
    inboxIds.add(itemKey);
    if (item.kind === "approval") {
      if (!item.threadId || !item.requestId)
        throw new Error("An approval is missing its exact request.");
      for (const choice of item.choices)
        requireEnum(choice.decision, [
          "accept",
          "acceptForSession",
          "acceptAlways",
          "decline",
          "cancel",
        ]);
    }
    if (item.kind === "plan-question" && (!item.threadId || !item.requestId))
      throw new Error("A question is missing its exact request.");
    if (!item.sourceId || !Number.isFinite(Date.parse(item.createdAt)))
      throw new Error("Couldn’t read an Inbox item.");
    if (item.blocks) requireTask(item.blocks);
    if (item.kind === "problem" && item.fix) requireTarget(item.fix.target);
  }
  for (const agent of snapshot.agents) {
    if (agent.humanWait) {
      const target = agent.humanWait.inboxTarget;
      requireScope(target);
      const item = snapshot.inbox.find(
        (entry) =>
          scopeKey(entry.target) === scopeKey(target) &&
          entry.target.id === target.id &&
          entry.state === "open",
      );
      if (!item || !agent.humanWait.reason.trim())
        throw new Error("An agent’s question is no longer available in Inbox.");
    }
  }
  if (snapshot.health.fix) requireTarget(snapshot.health.fix.target);
  return snapshot;
}
