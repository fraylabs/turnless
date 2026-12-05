import { TurnlessHumanSnapshot } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { serverSnapshot } from "./snapshot.test-fixtures";
import { describe, expect, it } from "vite-plus/test";
import { activeInbox, validateHumanSnapshot } from "./model";
import { validateOutcomeSnapshot } from "./outcome-model";
import { HumanSnapshotUnavailable, toHumanScreens } from "./snapshotAdapter";
import { validateWorkSnapshot } from "./work-model";

describe("toHumanScreens", () => {
  it("preserves delegate attribution for Inbox, Work and Outcomes", () => {
    if (serverSnapshot.status !== "ready") throw new Error("expected a ready snapshot");
    const answerSummary = "Operator 2 answered for you: Use the existing adapter";
    const snapshot = {
      ...serverSnapshot,
      inbox: serverSnapshot.inbox.map((item) => ({ ...item, answerSummary })),
      work: {
        ...serverSnapshot.work,
        tasks: serverSnapshot.work.tasks.map((task) => ({ ...task, answerSummary })),
      },
      outcomes: serverSnapshot.outcomes.map((outcome) => ({ ...outcome, answerSummary })),
    };
    const screens = toHumanScreens(snapshot, "env-1");
    expect(screens.human.inbox[0]?.answerSummary).toBe(answerSummary);
    expect(screens.work.tasks[0]?.answerSummary).toBe(answerSummary);
    expect(screens.outcomes.outcomes[0]?.answerSummary).toBe(answerSummary);
  });
  it("keeps each Inbox item's side, and adds none when the server sends none", () => {
    if (serverSnapshot.status !== "ready") throw new Error("expected a ready snapshot");
    const sided = toHumanScreens(
      { ...serverSnapshot, inbox: serverSnapshot.inbox.map((item) => ({ ...item, side: "Northwind" })) },
      "env-1",
    );
    expect(sided.human.inbox.every((item) => item.side === "Northwind")).toBe(true);
    const plain = toHumanScreens(serverSnapshot, "env-1");
    expect(plain.human.inbox.some((item) => "side" in item)).toBe(false);
  });

  it("passes task summaries, wait timestamps, and project summaries to the screens", () => {
    const screens = toHumanScreens(serverSnapshot, "env-1");
    expect(screens.work.tasks[0]).toMatchObject({
      summary: "Continue: build.",
      updatedAt: "2026-10-01T01:30:00.000Z",
    });
    expect(screens.work.projects[0]?.latestSummary).toEqual({
      taskId: "build",
      text: "The first screen is ready for review.",
      updatedAt: "2026-10-01T01:30:00.000Z",
    });
  });
  it("produces screens that pass the screens' own strict validation", () => {
    const screens = toHumanScreens(serverSnapshot, "env-1");
    expect(validateHumanSnapshot(screens.human)).toBe(screens.human);
    expect(validateWorkSnapshot(screens.work)).toBe(screens.work);
    expect(validateOutcomeSnapshot(screens.outcomes)).toBe(true);
  });

  it("scopes every identity by environment, so equal IDs in two environments never collide", () => {
    const one = toHumanScreens(serverSnapshot, "env-1").human;
    const two = toHumanScreens(serverSnapshot, "env-2").human;
    expect(one.inbox[0]!.target).toMatchObject({ environmentId: "env-1", projectId: "p" });
    expect(two.inbox[0]!.target.environmentId).toBe("env-2");
    expect(one.agents.map((agent) => agent.environmentId)).toEqual(["env-1", "env-1", "env-1"]);
  });

  it("links the waiting agent and the stuck agent to their exact Inbox items", () => {
    const human = toHumanScreens(serverSnapshot, "env-1").human;
    const question = human.inbox.find((item) => item.kind === "question")!;
    const lead = human.agents.find((agent) => agent.id === "t-lead")!;
    expect(lead.humanWait?.inboxTarget).toEqual({
      environmentId: "env-1",
      projectId: question.target.projectId,
      id: question.target.id,
    });
    const problem = human.inbox.find((item) => item.kind === "problem")!;
    const retired = human.agents.find((agent) => agent.id === "t-retired")!;
    expect(retired.problem).toMatchObject({ reason: "No active chat.", fix: null });
    expect(retired.problem?.incidentId).toBeTruthy();
    expect(problem).toMatchObject({ kind: "problem", fix: null });
    expect(activeInbox(human).map((item) => item.sourceId)).toEqual([
      "question:ask:2",
      "delivery:task:orphan:1",
    ]);
  });

  it("never offers reordering or verification the engine doesn't record", () => {
    const { work, outcomes } = toHumanScreens(serverSnapshot, "env-1");
    expect(work.queues.every((queue) => queue.canReorder === false)).toBe(true);
    expect(outcomes.outcomes[0]).toMatchObject({ verification: null, evidence: [], state: "done" });
  });

  it("shows partial coverage as out of date, never as a complete team", () => {
    const partial = {
      ...serverSnapshot,
      projects: [
        ...(serverSnapshot.status === "ready" ? serverSnapshot.projects : []),
        { projectId: "q", name: "Site", unavailable: "Couldn't be read." },
      ],
    } as typeof serverSnapshot;
    const screens = toHumanScreens(partial, "env-1");
    expect(screens.human.freshness).toBe("stale");
    expect(screens.work.coverage).toBe("partial");
    expect(screens.outcomes.coverage.complete).toBe(false);
  });

  it("refuses an unavailable snapshot instead of returning empty screens", () => {
    expect(() =>
      toHumanScreens(
        { status: "unavailable", context: { epoch: "e1" }, reason: "Not set up." },
        "env-1",
      ),
    ).toThrow(HumanSnapshotUnavailable);
  });

  it("rejects malformed server data at the contract boundary", () => {
    const decode = Schema.decodeUnknownSync(TurnlessHumanSnapshot);
    const ready = serverSnapshot as unknown as { agents: Array<Record<string, unknown>> };
    expect(() =>
      decode({ ...serverSnapshot, agents: [{ ...ready.agents[0], execution: "invalid" }] }),
    ).toThrow();
    expect(() => decode({ ...serverSnapshot, inbox: [{ kind: "approval" }] })).toThrow();
  });
});

it("preserves automatic Fix targets and manual account instructions", () => {
  if (serverSnapshot.status !== "ready") throw new Error("not ready");
  const withFix = {
    ...serverSnapshot,
    inbox: serverSnapshot.inbox.map((item) =>
      item.kind === "problem"
        ? {
            ...item,
            fix: null,
            recovery: {
              kind: "action" as const,
              id: "session:t-retired",
              label: "Restart session",
            },
          }
        : item,
    ),
  };
  const screens = toHumanScreens(withFix, "env");
  const item = screens.human.inbox.find((i) => i.kind === "problem");
  expect(item?.kind === "problem" && item.fix).toMatchObject({
    actionId: "session:t-retired",
    target: { environmentId: "env", fingerprint: expect.any(String) },
  });
  expect(screens.human.agents.find((a) => a.id === "t-retired")?.problem?.fix).toEqual(
    item?.kind === "problem" ? item.fix : null,
  );
  const manual = toHumanScreens(
    {
      ...serverSnapshot,
      inbox: serverSnapshot.inbox.map((item) =>
        item.kind === "problem"
          ? {
              ...item,
              fix: null,
              recovery: {
                kind: "instruction" as const,
                text: "Sign in to Codex in Settings > Accounts.",
              },
            }
          : item,
      ),
    },
    "env",
  );
  expect(manual.human.inbox.find((i) => i.kind === "problem")).toMatchObject({
    fix: null,
    instruction: "Sign in to Codex in Settings > Accounts.",
  });
});

it("says a stuck agent's problem plainly and keeps its code and detail behind it", () => {
  if (serverSnapshot.status !== "ready") throw new Error("not ready");
  const raw = { code: "turnless-server-connecting", detail: "turnless-server-connecting" };
  const cause = "Retired hasn't received a message since 09:00 (2 attempts).";
  const coded = toHumanScreens(
    {
      ...serverSnapshot,
      agents: serverSnapshot.agents.map((agent) =>
        agent.problem ? { ...agent, problem: { ...agent.problem, reason: cause, ...raw } } : agent,
      ),
      inbox: serverSnapshot.inbox.map((item) =>
        item.kind === "problem" ? { ...item, context: cause, ...raw } : item,
      ),
    },
    "env",
  ).human;
  expect(coded.agents.find((a) => a.id === "t-retired")?.problem).toMatchObject({
    reason: cause,
    raw: "turnless-server-connecting",
  });
  expect(coded.inbox.find((i) => i.kind === "problem")).toMatchObject({
    context: cause,
    raw: "turnless-server-connecting",
  });
  // An older build put the raw reason in the cause itself.
  const legacy = toHumanScreens(
    {
      ...serverSnapshot,
      agents: serverSnapshot.agents.map((agent) =>
        agent.problem
          ? {
              ...agent,
              problem: { ...agent.problem, reason: "The app refused the turn: unknown" },
            }
          : agent,
      ),
    },
    "env",
  ).human;
  const problem = legacy.agents.find((a) => a.id === "t-retired")?.problem;
  expect(problem?.reason).not.toContain("refused the turn");
  expect(problem?.raw).toBe("The app refused the turn: unknown");
});

it("says when a stuck agent's quota resets, in the reader's local time", () => {
  if (serverSnapshot.status !== "ready") throw new Error("not ready");
  const resetAt = "2026-10-09T15:30:00.000Z";
  const local = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(Date.parse(resetAt));
  const cause = "Retired: Waiting for subscription quota";
  const human = toHumanScreens(
    {
      ...serverSnapshot,
      agents: serverSnapshot.agents.map((agent) =>
        agent.problem ? { ...agent, problem: { ...agent.problem, reason: cause, resetAt } } : agent,
      ),
      inbox: serverSnapshot.inbox.map((item) =>
        item.kind === "problem" ? { ...item, context: cause, resetAt } : item,
      ),
    },
    "env",
  ).human;
  const sentence = `${cause} — resets at ${local}.`;
  expect(human.agents.find((a) => a.id === "t-retired")?.problem?.reason).toBe(sentence);
  expect(human.inbox.find((i) => i.kind === "problem")?.context).toBe(sentence);
});

it("keeps the Outcomes page readable when a finished task recorded no result", () => {
  if (serverSnapshot.status !== "ready") throw new Error("fixture must be ready");
  const snapshot = {
    ...serverSnapshot,
    outcomes: [{ ...serverSnapshot.outcomes[0]!, result: null }],
  };
  const { outcomes } = toHumanScreens(snapshot, "env-1");
  expect(outcomes.outcomes[0]!.result).toBeNull();
  expect(validateOutcomeSnapshot(outcomes)).toBe(true);
});
