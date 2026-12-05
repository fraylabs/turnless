import { expect, it } from "vite-plus/test";
import {
  activeInbox,
  actionableCount,
  agentState,
  sortAgents,
  validateHumanSnapshot,
} from "./model";
import { agent, question, snapshot, target } from "./human.test-fixtures";
import { unavailableHumanPorts, type HumanInboxItem } from "./ports";

it("derives the five states from actual execution and explicit waits/failures", () => {
  expect(snapshot.agents.map(agentState)).toEqual([
    "Working",
    "Ready",
    "Waiting on you",
    "Stuck",
    "Off",
    "Ready",
  ]);
  expect(
    agentState({
      ...agent,
      execution: "running",
      lifecycle: "off",
      humanWait: { reason: "Choose", inboxTarget: { ...target, id: "q" } },
    }),
  ).toBe("Off");
  expect(agentState({ ...agent, execution: "unknown" })).toBeNull();
});
it("does not infer failure from queued work, dependencies or quota waits", () => {
  expect(agentState({ ...agent, queuedCount: 2, waitReason: "After report" })).toBe("Ready");
  expect(agentState({ ...agent, waitReason: "Waiting for subscription quota until 18:00" })).toBe(
    "Ready",
  );
});
it("orders failures then human waits before ordinary activity", () => {
  expect(sortAgents(snapshot.agents).map(agentState)).toEqual([
    "Stuck",
    "Waiting on you",
    "Working",
    "Ready",
    "Ready",
    "Off",
  ]);
});
it("shares an actionable count without clearing it on unavailable reads", () => {
  expect(actionableCount({ status: "ready", snapshot })).toEqual({ count: 1, stale: false });
  expect(actionableCount({ status: "unavailable", reason: "Offline", previous: snapshot })).toEqual(
    { count: 1, stale: true },
  );
  expect(actionableCount({ status: "unavailable", reason: "Offline" })).toEqual({
    count: null,
    stale: true,
  });
});
it("deduplicates scoped underlying items and excludes withdrawn/resolved notices", () => {
  const notice: HumanInboxItem = { ...question, kind: "notice", actionRequired: false };
  const feed = {
    ...snapshot,
    inbox: [
      question,
      question,
      { ...question, state: "withdrawn" as const },
      { ...question, target: { ...target, projectId: "test-site" } },
      notice,
    ],
  };
  expect(activeInbox(feed)).toHaveLength(2);
});
it("includes exact native approvals and problems in the human count", () => {
  const approval: HumanInboxItem = {
    ...question,
    sourceId: "approval",
    kind: "approval",
    requestId: "native-request",
    exactAction: "Run synthetic check",
    choices: [{ label: "Allow once", decision: "accept" }],
  };
  const problem: HumanInboxItem = { ...question, sourceId: "incident", kind: "problem", fix: null };
  expect(
    actionableCount({
      status: "ready",
      snapshot: { ...snapshot, inbox: [question, approval, problem] },
    }),
  ).toEqual({ count: 3, stale: false });
});
it("rejects unauthorized scope instead of treating a client filter as authorization", () => {
  expect(() =>
    validateHumanSnapshot({ ...snapshot, agents: [{ ...agent, projectId: "private-project" }] }),
  ).toThrow("unavailable project");
  expect(() =>
    validateHumanSnapshot({
      ...snapshot,
      inbox: [{ ...question, target: { ...target, environmentId: "other-host" } }],
    }),
  ).toThrow("unavailable project");
});
it("requires a plain reason and exact action details", () => {
  expect(() =>
    validateHumanSnapshot({
      ...snapshot,
      agents: [{ ...agent, problem: { reason: "", fix: null } }],
    }),
  ).toThrow("reason");
  expect(() =>
    validateHumanSnapshot({
      ...snapshot,
      health: {
        ...snapshot.health,
        fix: { target: { ...target, revision: "" }, actionId: "fix", label: "Resume" },
      },
    }),
  ).toThrow("current details");
});
it("rejects repeated native agents and invalid snapshot time", () => {
  expect(() => validateHumanSnapshot({ ...snapshot, agents: [agent, agent] })).toThrow("repeats");
  expect(() => validateHumanSnapshot({ ...snapshot, capturedAt: "invalid" })).toThrow(
    "update time",
  );
  expect(validateHumanSnapshot(snapshot)).toBe(snapshot);
});
it("production fallback cannot return fixtures or pretend an action succeeded", async () => {
  await expect(unavailableHumanPorts.read(new AbortController().signal)).rejects.toThrow(
    "not connected",
  );
  await expect(
    unavailableHumanPorts.mutate("action-one", {
      kind: "answer-question",
      target,
      questionId: "q",
      answer: "short",
    }),
  ).rejects.toThrow("not available");
});
it("keeps the last known snapshot on invalid reads without exposing raw protocol errors", async () => {
  const { readHumanState } = await import("./read");
  const read = await readHumanState(
    {
      ...unavailableHumanPorts,
      async read() {
        return { ...snapshot, agents: [{ ...agent, projectId: "not-authorized" }] };
      },
    },
    new AbortController().signal,
    snapshot,
  );
  expect(read).toEqual({
    status: "unavailable",
    reason: "Couldn’t load Team and Inbox. Try Refresh to reconnect.",
    previous: snapshot,
  });
});
it("deduplicates the same scoped underlying source across different surfaces", () => {
  const plan: HumanInboxItem = {
    ...question,
    target: { ...target, id: "plan-surface" },
    kind: "plan-question",
    requestId: "native",
    questions: [],
  };
  expect(activeInbox({ ...snapshot, inbox: [question, plan] })).toHaveLength(1);
});
it("rejects unsupported enum values and missing, resolved or wrongly scoped human waits", () => {
  const invalid = { ...snapshot, freshness: "invented" } as unknown as typeof snapshot;
  expect(() => validateHumanSnapshot(invalid)).toThrow("unsupported state");
  expect(() =>
    validateHumanSnapshot({
      ...snapshot,
      agents: [{ ...agent, execution: "invented" } as unknown as typeof agent],
    }),
  ).toThrow("unsupported state");
  const waiting = snapshot.agents[2]!;
  expect(() => validateHumanSnapshot({ ...snapshot, inbox: [], agents: [waiting] })).toThrow(
    "no longer available",
  );
  expect(() =>
    validateHumanSnapshot({
      ...snapshot,
      inbox: [{ ...question, state: "resolved" }],
      agents: [waiting],
    }),
  ).toThrow("no longer available");
  expect(() =>
    validateHumanSnapshot({
      ...snapshot,
      agents: [
        {
          ...waiting,
          humanWait: { reason: "Choose", inboxTarget: { ...target, projectId: "test-site" } },
        },
      ],
    }),
  ).toThrow("no longer available");
});
it("rejects duplicate Inbox targets rather than choosing an action version", () => {
  expect(() =>
    validateHumanSnapshot({
      ...snapshot,
      inbox: [question, { ...question, target: { ...target, revision: "2" } }],
    }),
  ).toThrow("repeats an item");
});

it("shows a detected hang as Stuck even while the native turn is still running", () => {
  expect(
    agentState({
      ...agent,
      lifecycle: "active",
      execution: "running",
      problem: { reason: "No progress", fix: null },
    }),
  ).toBe("Stuck");
  expect(agentState({ ...agent, lifecycle: "active", execution: "running", problem: null })).toBe(
    "Working",
  );
});
