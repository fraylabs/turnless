import { describe, expect, it } from "vite-plus/test";

import {
  agentLine,
  agentStatus,
  characterSections,
  listedCharacters,
  openTodos,
  relativeAge,
  runningAgentLines,
  todoChoices,
  type HumanAgent,
  type HumanInboxItem,
  type HumanTaskRef,
  type ReadySnapshot,
} from "./model";

const task = (title: string, extra: Partial<HumanTaskRef> = {}): HumanTaskRef => ({
  projectId: "p",
  taskId: title,
  revision: "1",
  fingerprint: "f",
  title,
  state: "in-progress",
  waitingOn: null,
  ...extra,
});

const agent = (threadId: string, extra: Partial<HumanAgent> = {}): HumanAgent => ({
  projectId: "p",
  threadId,
  name: threadId,
  role: "Agent",
  lifecycle: "active",
  execution: "idle",
  current: null,
  next: null,
  queuedCount: 0,
  lastActiveAt: null,
  humanWait: null,
  problem: null,
  ...extra,
});

describe("agentStatus", () => {
  it("matches the desktop's order of checks", () => {
    expect(agentStatus(agent("a", { execution: "running", humanWait: wait() }))).toBe("Working");
    expect(agentStatus(agent("a", { execution: "unknown" }))).toBe("Unknown");
    expect(agentStatus(agent("a", { lifecycle: "off", humanWait: wait() }))).toBe("Off");
    expect(agentStatus(agent("a", { humanWait: wait(), problem: problem() }))).toBe(
      "Waiting on you",
    );
    expect(agentStatus(agent("a", { problem: problem() }))).toBe("Stuck");
    expect(agentStatus(agent("a"))).toBe("Ready");
  });
});

describe("agentLine", () => {
  it("shows Now and Next with the rest of the queue", () => {
    expect(
      agentLine(
        agent("a", {
          execution: "running",
          current: task("Build"),
          next: task("Ship", { state: "to-do" }),
          queuedCount: 3,
        }),
      ),
    ).toEqual({ tone: "default", now: "Build", next: "Next: Ship (+2 more)" });
  });

  it("says what a waiting task waits on", () => {
    expect(
      agentLine(agent("a", { current: task("Build", { state: "waiting", waitingOn: "the user" }) }))
        .now,
    ).toBe("Build · waiting on the user");
  });

  it("is quiet when nothing is queued", () => {
    expect(agentLine(agent("a"))).toEqual({ tone: "muted", now: "Nothing queued", next: null });
  });
});

describe("characterSections", () => {
  const NOW = Date.parse("2026-11-13T12:00:00.000Z");
  const recent = "2026-11-13T11:00:00.000Z";
  const old = "2026-11-10T11:00:00.000Z";
  const seat = (threadId: string, extra: Partial<HumanAgent> = {}) =>
    agent(threadId, { lastActiveAt: recent, openTasks: 0, lastTurnAt: recent, ...extra });

  it("lists characters by roster group, folds asleep and stopped, and leaves out ephemeral hires", () => {
    const agents = [
      seat("social", { group: "Audience" }),
      seat("film", { group: "Audience", lastTurnAt: old }),
      seat("retired", { group: "Audience", lifecycle: "off" }),
      seat("one-shot", { group: "Audience", ephemeral: true, execution: "running" }),
      seat("lead", { group: "Direction", problem: problem() }),
      seat("ops", { group: "Direction", execution: "running" }),
      seat("loose", { lastTurnAt: old }),
      seat("queued", { lastTurnAt: old, openTasks: 2 }),
    ];
    const sections = characterSections(agents, NOW);
    expect(
      sections.map((section) => [
        section.label,
        section.awake.map((a) => a.threadId),
        section.folded.map((a) => a.threadId),
        section.foldedLabel,
      ]),
    ).toEqual([
      ["Audience", ["social"], ["film", "retired"], "1 asleep · 1 stopped"],
      ["Direction", ["lead", "ops"], [], ""],
      ["Other", ["queued"], ["loose"], "1 asleep"],
    ]);
    expect(listedCharacters(agents).map((a) => a.threadId)).not.toContain("one-shot");
  });

  it("shows a running sub-agent as one line under its character, gone when it ends", () => {
    const running = seat("video", {
      lastTurnAt: old,
      runningAgents: [{ id: "task-1", name: "Film cutter" }],
    });
    const [section] = characterSections([running], NOW);
    expect(section!.awake.map((a) => a.threadId)).toEqual(["video"]);
    expect(runningAgentLines(running)).toEqual([{ id: "task-1", text: "Film cutter running" }]);
    expect(runningAgentLines(seat("video"))).toEqual([]);
  });
});

describe("todoChoices", () => {
  const todo = (kind: "action" | "decision", recommendation: string | null) => ({
    kind,
    recommendation,
    why: null,
    where: null,
    userOnly: true,
    blocked: false,
    unblocks: 0,
    fromDelegates: false,
  });

  it("offers the desktop's Done and Can't-do answers for actions", () => {
    expect(todoChoices(todo("action", null))).toEqual([
      { label: "Done", answer: "Done: I did this.", recommended: true },
      { label: "Can’t do this", answer: "I can't do this. Find another way or drop it." },
    ]);
  });

  it("sends fixed phrases for decisions, never the masked recommendation", () => {
    const choices = todoChoices(todo("decision", "Publish know••••.md to the site"));
    expect(choices).toEqual([
      { label: "Approve", answer: "Approved as recommended.", recommended: true },
      { label: "Decline", answer: "Declined." },
    ]);
    expect(choices.some((choice) => choice.answer.includes("••"))).toBe(false);
  });

  it("leaves a decision without a recommendation to a reply", () => {
    expect(todoChoices(todo("decision", null))).toEqual([]);
  });
});

it("relativeAge", () => {
  const now = Date.parse("2026-10-04T12:00:00Z");
  expect(relativeAge("2026-10-04T11:59:50Z", now)).toBe("just now");
  expect(relativeAge("2026-10-04T11:15:00Z", now)).toBe("45m ago");
  expect(relativeAge("2026-10-03T12:00:00Z", now)).toBe("1d ago");
});

function wait() {
  return { reason: "Approve?", inboxItemId: "question:t:1", projectId: "p" };
}
function problem() {
  return { reason: "Delivery failed", incidentId: "delivery:1", projectId: "p" };
}

describe("openTodos", () => {
  const item = (id: string, extra: Record<string, unknown>) =>
    ({ projectId: "p", id, taskId: id, title: id, ...extra }) as unknown as HumanInboxItem;
  const todo = (userOnly: boolean) => ({ kind: "action", recommendation: null, why: null, where: null,
    userOnly, blocked: false, unblocks: 0, fromDelegates: false });

  it("lists the Inbox items: every question waiting on the user, once each", () => {
    const inbox = [
      item("mine", { kind: "question", todo: todo(true) }),
      item("agent", { kind: "question", todo: todo(false) }),
      item("bare", { kind: "question" }),
      item("stuck", { kind: "problem" }),
      item("mine", { kind: "question", todo: todo(true) }),
    ];
    expect(openTodos({ inbox } as unknown as ReadySnapshot).map((entry) => entry.id)).toEqual(["mine", "agent", "bare"]);
  });
});
