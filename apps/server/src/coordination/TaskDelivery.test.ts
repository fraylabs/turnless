import * as Effect from "effect/Effect";
import { ProviderUnsupportedError } from "../provider/Errors.ts";
import type { ProviderService } from "../provider/Services/ProviderService.ts";
import type { OrchestrationShellSnapshot } from "@t3tools/contracts";
import { installRosterSchema } from "../../../../turnless/modules/coordination/roster.mjs";
// @effect-diagnostics nodeBuiltinImport:off - real local SQLite fixture.
// @effect-diagnostics globalDate:off - the fake clock is wall-clock ISO time.
import type { OrchestrationThreadShell } from "@t3tools/contracts";
import { BoardStore } from "@turnless/board-engine";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { DeliveryProblemMap } from "./DeliveryProblems.ts";

import {
  installIssueSchema,
  linkWork,
  openIssue,
} from "../../../../turnless/modules/coordination/issues.mjs";
import { recordStep } from "../../../../turnless/modules/coordination/workflow-steps.mjs";
import { sendMessage } from "../../../../turnless/modules/coordination/messages.mjs";
import { installCoordinationSource } from "../../../../turnless/modules/coordination/source-schema.mjs";
import {
  assignTask,
  bindTaskMembers,
  installTaskSchema,
  setTaskProjectEnabled,
} from "../../../../turnless/modules/coordination/tasks.mjs";
import {
  beginMessageDelivery,
  nextMessageDeliveries,
  pendingMessageDeliveries,
  failMessageDelivery,
  CONTINUE_NOTE,
  MAX_RETRIES,
  beginDelivery,
  bindDeliveryTurn,
  nextDeliveries,
  startedDeliveries,
} from "../../../../turnless/modules/coordination/delivery.mjs";
import {
  bounceUnavailableMessages,
  toolChangeNote,
  stageDeliveryNotes,
  finishDeliveryNotes,
  reconcileRestartedDeliveryNotes,
  reconcileMessageDelivery,
  pendingStartProblem,
  accountStopNotice,
  accountSignOuts,
  accountSignedOutNotice,
  busyRecipientProblem,
  stopHungTurns,
  reportUnownedRunningTurn,
  reportWorkflowHolds,
  restartFailedStartSession,
  inspectDeliveryReadiness,
  readinessProblemFix,
  readinessRestartEligible,
  restartForReadinessOnce,
  overdueScheduledRuns,
  reconcileScheduledRunProblems,
  seatRanks,
  type DeliveryProblem,
  type HungTurns,
  HUNG_TOOL_MINUTES,
  HUNG_TURN_MINUTES,
  failedStartAction,
  failedStartRetryAt,
  latestMessageUnread,
  readinessCause,
  refusalCause,
  undeliveredProblem,
  hungToolMs,
  hungTurnFor,
  drainInterruptTargets,
  hungTurnMs,
  isShutdownError,
  startFailureReason,
  sessionFailureProblem,
  watchRunningTurn,
} from "./TaskDelivery.ts";

describe("install drain", () => {
  it("never interrupts a person's chat, such as another company's running turn", () => {
    const thread = (id: string, activeTurnId: string | null) =>
      ({ id, session: { activeTurnId } }) as unknown as OrchestrationThreadShell;
    const threads = [
      thread("board-seat", "turn-delivered"),
      thread("northwind-chief-of-staff", "turn-by-a-person"),
      thread("idle-seat", null),
    ];
    expect(drainInterruptTargets(threads, new Set(["turn-delivered"]))).toEqual([
      { threadId: "board-seat", turnId: "turn-delivered" },
    ]);
    expect(drainInterruptTargets(threads, new Set())).toEqual([]);
  });
});

describe("failed session starts in task delivery", () => {
  it("names the provider's cause without the error class or thread prefix", () => {
    expect(
      startFailureReason({
        detail:
          "ProviderAdapterProcessError: Provider adapter process error (claudeAgent) for thread t-1: Claude account directory requires an expected account email.\n    at startSession (native)",
      }),
    ).toBe("Claude account directory requires an expected account email.");
    expect(startFailureReason({ toolReadiness: 1, detail: "anything" })).toBe(
      "tool list unavailable",
    );
    expect(startFailureReason({ detail: null })).toBe("the provider refused to start");
    expect(startFailureReason({ detail: "x".repeat(500) })).toHaveLength(200);
  });

  it("supersedes only pre-send failures the engine accepts; anything else uses up a retry", () => {
    expect(
      failedStartAction({
        commandId: "turnless-delivery:messages:m:2",
        safe: 1,
        toolReadiness: null,
      }),
    ).toBe("supersede");
    const delivery = "turnless-delivery:task:t:1:1";
    expect(
      failedStartAction({ commandId: delivery, safe: null, toolReadiness: null }, "stopped"),
    ).toBe("supersede");
    expect(
      failedStartAction({ commandId: "human-message", safe: null, toolReadiness: null }, "stopped"),
    ).toBe("count");
    expect(failedStartAction({ commandId: delivery, safe: 1, toolReadiness: null })).toBe(
      "supersede",
    );
    expect(failedStartAction({ commandId: "human-message", safe: 1, toolReadiness: 1 })).toBe(
      "supersede",
    );
    expect(failedStartAction({ commandId: "human-message", safe: 1, toolReadiness: null }, "stopped"))
      .toBe("supersede");
    expect(failedStartAction({ commandId: "human-message", safe: 1, toolReadiness: null })).toBe(
      "count",
    );
    expect(failedStartAction({ commandId: delivery, safe: null, toolReadiness: null })).toBe(
      "count",
    );
  });
});

describe("hung delivered turns", () => {
  const MINUTE = 60_000;
  const T0 = Date.parse("2026-10-03T16:28:38.000Z");
  const iso = (ms: number) => new Date(ms).toISOString();
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  const fixture = () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-hung-"));
    let time = T0;
    const store = new BoardStore({ path: NodePath.join(dir, "board.sqlite"), clock: () => time });
    cleanups.push(() => {
      store.close();
      NodeFS.rmSync(dir, { recursive: true });
    });
    store.register(["author", "owner"].map((id) => ({ id, title: id })));
    installCoordinationSource(store);
    installTaskSchema(store);
    setTaskProjectEnabled(store, "p", true);
    bindTaskMembers(store, "p", [
      { actor: "author", nativeThreadId: "thread-author" },
      { actor: "owner", nativeThreadId: "thread-owner" },
    ]);
    const principal = (actor: string) => ({
      actor,
      projectId: "p",
      memberIds: ["author", "owner"],
    });
    assignTask(store, principal("author"), {
      key: "task",
      id: "task",
      owner: "owner",
      title: "task",
      body: "Do it",
    });
    const readTask = (id: string) => {
      const row = store.db
        .prepare("SELECT state,next_action,question FROM turnless_tasks WHERE id=?")
        .get(id) as { state: string; next_action: string | null; question: string | null };
      return {
        state: row.state,
        nextAction: row.next_action,
        question: row.question
          ? (JSON.parse(row.question) as { answerer: string; blocked: { cause: string } })
          : null,
      };
    };
    const problems = new Map<string, DeliveryProblem>();
    const hungTurns: HungTurns = new Map();
    const interrupted: Array<[string, string]> = [];
    const thread = (waiting = false, activeTurnId?: string) =>
      ({
        id: "thread-owner",
        projectId: "p",
        title: "Builder",
        ...(activeTurnId ? { session: { activeTurnId } } : {}),
        hasPendingApprovals: waiting,
        hasPendingUserInput: false,
        backgroundLiveness: null,
      }) as unknown as OrchestrationThreadShell;
    // Deliver and bind a turn, as the loop does, starting at the current fake time.
    const deliver = (turnId: string) => {
      const next = nextDeliveries(store, "p").find((delivery) => delivery.owner === "owner");
      expect(next).toBeDefined();
      expect(beginDelivery(store, next!.eventId)).not.toBeNull();
      bindDeliveryTurn(store, next!.eventId, turnId);
      return { turnId, since: iso(time) };
    };
    const check = (
      turn: { turnId: string; since: string },
      activity: {
        activity: string | null;
        message: string | null;
        openToolSince?: string | null;
      } = {
        activity: null,
        message: null,
      },
      waiting = false,
      activeTurnId?: string,
    ) => {
      const delivery = startedDeliveries(store, "p")[0]!;
      return watchRunningTurn({
        store,
        projectId: "p",
        delivery: { ...delivery, threadId: delivery.threadId! },
        turn,
        thread: thread(waiting, activeTurnId),
        activity,
        now: time,
        thresholdMs: hungTurnMs(undefined),
        toolThresholdMs: hungToolMs(undefined),
        problems,
        hungTurns,
        interrupt: async (threadId, turnId) => {
          interrupted.push([threadId, turnId]);
        },
      });
    };
    return {
      store,
      principal,
      readTask,
      problems,
      thread,
      hungTurns,
      interrupted,
      deliver,
      check,
      advance: (ms: number) => {
        time += ms;
      },
      now: () => time,
    };
  };

  it("0315 R4: reports an informational workflow hold for a queued linked task", () => {
    const { store, problems, thread } = fixture();
    const principal = { actor: "author", projectId: "p" };
    installIssueSchema(store);
    installRosterSchema(store);
    const { number } = openIssue(store, principal, {
      key: "sample",
      owner: "thread-author",
      title: "Sample",
      body: "A sample item.",
    });
    linkWork(store, principal, { issue: number, via: "explicit" }, "task", "task");
    const state = {
      workflow: { steps: [{ kind: "work" }, { kind: "ownerYes", waitsOn: "you" }] },
      index: 2,
      phase: "waiting",
      round: 0,
    };
    recordStep(store, number, principal.actor, "step.started", "Waiting", state, "sample");
    reportWorkflowHolds(store, "p", [thread()], problems);
    expect(problems.get("workflow:thread-owner")).toEqual({
      cause: "held at step 2: waits on the company owner",
      fix: null,
      informational: true,
    });
    expect(nextDeliveries(store, "p")).toEqual([]);
    recordStep(
      store,
      number,
      principal.actor,
      "step.yes",
      "Approved",
      { ...state, phase: "complete" },
      "approved",
    );
    reportWorkflowHolds(store, "p", [thread()], problems);
    expect(problems.has("workflow:thread-owner")).toBe(false);
    expect(nextDeliveries(store, "p")).toEqual([expect.objectContaining({ taskId: "task" })]);
  });

  it("does not offer a hung Fix or interrupt an old delivery when a newer native turn is alive", async () => {
    const f = fixture();
    const turn = f.deliver("old");
    f.advance(11 * MINUTE);
    expect(await f.check(turn, { activity: null, message: null }, false, "new")).toBe("progress");
    expect(f.problems.size).toBe(0);
    expect(f.interrupted).toEqual([]);
    expect(startedDeliveries(f.store, "p")).toHaveLength(1);
  });

  it("defaults to 10 minutes and reads the env override", () => {
    expect(HUNG_TURN_MINUTES).toBe(10);
    expect(hungTurnMs(undefined)).toBe(10 * MINUTE);
    expect(hungTurnMs("")).toBe(10 * MINUTE);
    expect(hungTurnMs("nonsense")).toBe(10 * MINUTE);
    expect(hungTurnMs("0.5")).toBe(30_000);
    expect(HUNG_TOOL_MINUTES).toBe(60);
    expect(hungToolMs(undefined)).toBe(60 * MINUTE);
    expect(hungToolMs("90")).toBe(90 * MINUTE);
  });

  it("measures quiet time from the latest of turn start, activity and messages", () => {
    const base = { startedAt: iso(T0), thresholdMs: 10 * MINUTE, waitingOnHuman: false };
    expect(hungTurnFor({ ...base, now: T0 + 9 * MINUTE, activityAt: [] })).toBeNull();
    expect(hungTurnFor({ ...base, now: T0 + 10 * MINUTE, activityAt: [] })).toBe(10 * MINUTE);
    expect(
      hungTurnFor({ ...base, now: T0 + 15 * MINUTE, activityAt: [iso(T0 + 8 * MINUTE), null] }),
    ).toBeNull();
    expect(
      hungTurnFor({ ...base, now: T0 + 15 * MINUTE, activityAt: [null, iso(T0 + 2 * MINUTE)] }),
    ).toBe(13 * MINUTE);
    expect(
      hungTurnFor({ ...base, now: T0 + 3 * 60 * MINUTE, activityAt: [], waitingOnHuman: true }),
    ).toBeNull();
  });

  it("doesn't count time the Mac slept or the app froze as quiet time", () => {
    const base = { startedAt: iso(T0), thresholdMs: 10 * MINUTE, waitingOnHuman: false };
    const slept = [{ from: T0 + MINUTE, to: T0 + 16 * MINUTE }];
    expect(hungTurnFor({ ...base, now: T0 + 16 * MINUTE, activityAt: [], gaps: slept })).toBeNull();
    expect(hungTurnFor({ ...base, now: T0 + 25 * MINUTE, activityAt: [], gaps: slept })).toBe(
      10 * MINUTE,
    );
    // A sleep before the latest progress doesn't shorten the quiet time after it.
    expect(
      hungTurnFor({
        ...base,
        now: T0 + 30 * MINUTE,
        activityAt: [iso(T0 + 20 * MINUTE)],
        gaps: slept,
      }),
    ).toBe(10 * MINUTE);
    // An open tool call's running time skips the sleep too.
    expect(
      hungTurnFor({
        ...base,
        now: T0 + 70 * MINUTE,
        activityAt: [],
        openToolSince: iso(T0),
        toolThresholdMs: 60 * MINUTE,
        gaps: slept,
      }),
    ).toBeNull();
  });

  it("leaves a quiet-but-recent or active turn alone, and one waiting on a human", async () => {
    const { deliver, check, advance, interrupted, now, problems, store, readTask } = fixture();
    const turn = deliver("turn-1");
    advance(9 * MINUTE);
    expect(await check(turn)).toBe("progress");
    advance(60 * MINUTE);
    expect(await check(turn, { activity: iso(now() - 5 * MINUTE), message: null })).toBe(
      "progress",
    );
    expect(await check(turn, { activity: null, message: null }, true)).toBe("progress");
    expect(interrupted).toEqual([]);
    expect(problems.size).toBe(0);
    expect(readTask("task").state).toBe("working");
  });

  it("interrupts a silent turn, requeues it with the continue note and says so on the health line", async () => {
    const { deliver, check, advance, interrupted, problems, store, hungTurns, readTask } =
      fixture();
    const turn = deliver("turn-1");
    advance(10 * MINUTE);
    expect(await check(turn)).toBe("hung");
    expect(interrupted).toEqual([["thread-owner", "turn-1"]]);
    const task = readTask("task");
    expect(task.state).toBe("queued");
    expect(task.nextAction).toContain(CONTINUE_NOTE);
    expect(task.nextAction).toContain("Your last attempt ended:");
    expect(startedDeliveries(store, "p")).toEqual([]);
    expect([...problems.values()]).toEqual([
      {
        targetTurnId: "turn-1",
        cause: "Builder made no progress for 10 minutes",
        fix: { id: "session:thread-owner", label: "Restart agent" },
      },
    ]);
    // Counted as a failed attempt: it waits for the retry gap.
    expect(nextDeliveries(store, "p")).toEqual([]);
    advance(MINUTE);
    // The retried turn makes progress: the problem clears.
    const retried = deliver("turn-2");
    advance(MINUTE);
    expect(
      await check(retried, { activity: null, message: iso(Date.parse(retried.since) + 1) }),
    ).toBe("progress");
    expect(problems.size).toBe(0);
    expect(hungTurns.size).toBe(0);
  });

  it("a long-running tool call isn't hung until the tool limit; no tool and 11 quiet minutes is", async () => {
    // An open tool at 30 minutes, nothing else since it started: not hung.
    const open = fixture();
    const first = open.deliver("turn-1");
    const toolStart = iso(Date.parse(first.since) + 1_000);
    open.advance(30 * MINUTE);
    expect(
      await open.check(first, { activity: toolStart, message: null, openToolSince: toolStart }),
    ).toBe("progress");
    expect(open.interrupted).toEqual([]);
    expect(open.readTask("task").state).toBe("working");
    // The same open tool at 61 minutes: hung.
    open.advance(31 * MINUTE);
    expect(
      await open.check(first, { activity: toolStart, message: null, openToolSince: toolStart }),
    ).toBe("hung");
    expect(open.interrupted).toEqual([["thread-owner", "turn-1"]]);
    expect(open.problems.get("hung:thread-owner")?.cause).toBe(
      "Builder made no progress for 60 minutes",
    );
    // No tool in progress and 11 quiet minutes: hung.
    const quiet = fixture();
    const turn = quiet.deliver("turn-1");
    quiet.advance(11 * MINUTE);
    expect(await quiet.check(turn, { activity: null, message: null, openToolSince: null })).toBe(
      "hung",
    );
    expect(quiet.readTask("task").state).toBe("queued");
  });

  it("blocks to the assigner with the cause after the retry limit", async () => {
    const { deliver, check, advance, interrupted, problems, store, readTask } = fixture();
    for (let attempt = 1; attempt <= MAX_RETRIES + 1; attempt++) {
      const turn = deliver(`turn-${attempt}`);
      advance(12 * MINUTE);
      expect(await check(turn)).toBe("hung");
      advance(10 * MINUTE);
    }
    expect(interrupted).toHaveLength(MAX_RETRIES + 1);
    const task = readTask("task");
    expect(task.state).toBe("waiting");
    expect(task.question?.answerer).toBe("author");
    expect(task.question?.blocked.cause).toBe("Builder made no progress for 12 minutes");
    expect(problems.has("hung:thread-owner")).toBe(false);
  });
});

describe("failed-start backoff and undelivered work", () => {
  const T = Date.parse("2026-10-09T09:00:00.000Z");
  const at = (ms: number) => new Date(ms).toISOString();
  it("waits 15 s, 1 minute, 5 minutes, then 15 minutes after each failed attempt", () => {
    const waits = [1, 2, 3, 4, 5, 9].map(
      (attempts) => failedStartRetryAt({ attempts, firstAt: at(T - 60_000), lastAt: at(T) }) - T,
    );
    expect(waits).toEqual([15_000, 60_000, 300_000, 900_000, 900_000, 900_000]);
  });

  const thread = { id: "t", title: "Example Owner" };
  const delivery = {
    commandId: "turnless-delivery:messages:m:1",
    createdAt: at(T),
    safe: 1,
    toolReadiness: 1,
    code: "turnless-server-connecting",
    detail: "turnless-server-connecting",
  };
  const streak = (attempts: number, firstAt = T) => ({
    attempts,
    firstAt: at(firstAt),
    lastAt: at(T),
  });

  it("notes a first safe failure, then reports a second attempt or five minutes as an incident", () => {
    const first = undeliveredProblem(thread, delivery, streak(1), T + 30_000, true);
    // A noted problem offers no action: Restart agent acts only on incidents.
    expect(first).toMatchObject({
      causeKey: "undelivered",
      informational: true,
      code: "turnless-server-connecting",
      detail: "turnless-server-connecting",
      fix: null,
      instruction: "Turnless retries it automatically.",
    });
    expect(first.cause).toMatch(
      /^Example Owner hasn't received a message since \d\d:\d\d \(1 attempt\)\.$/,
    );
    expect(undeliveredProblem(thread, delivery, streak(2), T + 30_000, true)).toMatchObject({
      informational: false,
      cause: expect.stringMatching(/\(2 attempts\)\.$/),
      fix: { id: "session:t", label: "Restart agent" },
    });
    expect(
      undeliveredProblem(thread, delivery, streak(1), T + 5 * 60_000, true).informational,
    ).toBe(false);
    // A failure that wasn't safely before sending is an incident at once.
    expect(
      undeliveredProblem(thread, { ...delivery, safe: null }, streak(1), T, true).informational,
    ).toBe(false);
    // Tasks are named as tasks; a day-old start names its date.
    expect(
      undeliveredProblem(
        thread,
        { ...delivery, commandId: "turnless-delivery:task:t1:2:1" },
        streak(3, T - 26 * 60 * 60_000),
        T,
        true,
      ).cause,
    ).toMatch(/hasn't received a task since \d{1,2} \w{3}, \d\d:\d\d \(3 attempts\)\.$/);
  });

  it("reports a failed message nothing resends after 2 minutes, with the way to resend it", () => {
    const message = {
      commandId: "client:message-1",
      createdAt: at(T),
      safe: null,
      toolReadiness: null,
      detail: "ProviderAdapterProcessError: Claude process exited\n    at start (native)",
    };
    expect(undeliveredProblem(thread, message, streak(1), T + 60_000, true).informational).toBe(
      true,
    );
    expect(undeliveredProblem(thread, message, streak(1), T + 2 * 60_000, true)).toMatchObject({
      informational: false,
      fix: null,
      instruction: "Open this agent’s chat and send the message again.",
      detail: message.detail,
    });
    expect(undeliveredProblem(thread, message, streak(1), T, true).code).toBeUndefined();
  });

  it("offers no restart for Board work that bounced, blocked or was cancelled", () => {
    // A restart would retry nothing: the Board has no work left for the agent.
    expect(undeliveredProblem(thread, delivery, streak(1), T + 60_000, false)).toMatchObject({
      informational: true,
      fix: null,
    });
    expect(
      undeliveredProblem(thread, { ...delivery, safe: null }, streak(3), T + 2 * 60_000, false),
    ).toMatchObject({
      informational: false,
      fix: null,
      instruction:
        "Turnless has stopped retrying it. Open this agent’s chat to check what it missed.",
    });
  });

  it("keeps work undelivered until a turn takes the message in or the chat is archived", () => {
    const shell = {
      archivedAt: null,
      latestUserMessageAt: at(T),
      latestTurn: { requestedAt: at(T - 60_000) },
      session: { status: "ready", activeTurnId: null },
    } as unknown as OrchestrationThreadShell;
    expect(latestMessageUnread(shell)).toBe(true);
    expect(latestMessageUnread({ ...shell, latestTurn: { requestedAt: at(T) } } as never)).toBe(
      false,
    );
    expect(
      latestMessageUnread({ ...shell, session: { status: "running", activeTurnId: "x" } } as never),
    ).toBe(false);
    expect(latestMessageUnread({ ...shell, archivedAt: at(T) })).toBe(false);
  });
});

describe("message delivery", () => {
  it("wakes with queued messages, requeues provider failures and bounces missing threads without treating busy as a problem", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-message-loop-"));
    let time = Date.parse("2026-10-25T18:00:00.000Z");
    const store = new BoardStore({ path: NodePath.join(dir, "board.sqlite"), clock: () => time });
    try {
      store.register(["sender", "recipient"].map((id) => ({ id, title: id })));
      installCoordinationSource(store);
      installTaskSchema(store);
      bindTaskMembers(store, "p", [
        { actor: "sender", nativeThreadId: "sender" },
        { actor: "recipient", nativeThreadId: "recipient" },
      ]);
      installRosterSchema(store);
      const sent = sendMessage(
        store,
        { actor: "sender", projectId: "p", memberIds: ["sender", "recipient"] },
        { to: "recipient", body: "A useful update" },
      );
      const recipient = {
        id: "recipient",
        projectId: "p",
        archivedAt: null,
        session: { status: "running" },
      } as unknown as OrchestrationThreadShell;
      bounceUnavailableMessages(store, "p", [recipient]);
      expect(nextMessageDeliveries(store, "p")).toHaveLength(1);
      const begun = beginMessageDelivery(store, "p", "recipient")!;
      expect(pendingMessageDeliveries(store, "p")).toHaveLength(1);
      reconcileMessageDelivery({
        store,
        commandId: begun.commandId,
        accepted: false,
        failure: null,
        timedOut: false,
        bundled: false,
      });
      expect(pendingMessageDeliveries(store, "p")).toHaveLength(1);
      reconcileMessageDelivery({
        store,
        commandId: begun.commandId,
        accepted: false,
        failure: "unavailable",
        timedOut: false,
        bundled: false,
      });
      expect(
        store.db
          .prepare("SELECT state,attempts FROM turnless_message_deliveries WHERE message_id=?")
          .get(sent.id),
      ).toMatchObject({ state: "queued", attempts: 1 });
      time += 15_000;
      const retry = beginMessageDelivery(store, "p", "recipient")!;
      expect(retry.text).toContain("A useful update");
      reconcileMessageDelivery({
        store,
        commandId: retry.commandId,
        accepted: false,
        failure: "bundled task failed",
        timedOut: false,
        bundled: true,
      });
      expect(
        store.db
          .prepare("SELECT state,attempts FROM turnless_message_deliveries WHERE message_id=?")
          .get(sent.id),
      ).toMatchObject({ state: "queued", attempts: 1 });
      // A turn/steer adopted by the provider settles once; later errors don't resend it.
      const adopted = beginMessageDelivery(store, "p", "recipient")!;
      reconcileMessageDelivery({
        store,
        commandId: adopted.commandId,
        accepted: true,
        failure: null,
        timedOut: false,
        bundled: false,
      });
      expect(pendingMessageDeliveries(store, "p")).toHaveLength(0);
      reconcileMessageDelivery({
        store,
        commandId: adopted.commandId,
        accepted: false,
        failure: "later error",
        timedOut: false,
        bundled: false,
      });
      expect(
        store.db
          .prepare("SELECT state FROM turnless_message_deliveries WHERE message_id=?")
          .get(sent.id),
      ).toMatchObject({ state: "delivered" });
      // Exercise the separate unavailable-recipient path with another message.
      const missing = sendMessage(
        store,
        { actor: "sender", projectId: "p", memberIds: ["sender", "recipient"] },
        { to: "recipient", body: "Another update" },
      );
      bounceUnavailableMessages(store, "p", []);
      expect(
        store.db
          .prepare("SELECT state,cause FROM turnless_message_deliveries WHERE message_id=?")
          .get(missing.id),
      ).toMatchObject({ state: "bounced", cause: "the recipient's thread is gone or archived" });
      expect(store.get(`turnless-message-bounce:${missing.id}`).body).toContain(
        "Your message 'Another update' to recipient couldn't be delivered",
      );
    } finally {
      store.close();
      NodeFS.rmSync(dir, { recursive: true });
    }
  });

  it("lets a message wake an idle owner while their task is in retry backoff", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-message-backoff-"));
    const store = new BoardStore({ path: NodePath.join(dir, "board.sqlite") });
    try {
      store.register(["sender", "recipient"].map((id) => ({ id, title: id })));
      installCoordinationSource(store);
      installTaskSchema(store);
      setTaskProjectEnabled(store, "p", true);
      bindTaskMembers(store, "p", [
        { actor: "sender", nativeThreadId: "sender" },
        { actor: "recipient", nativeThreadId: "recipient" },
      ]);
      installRosterSchema(store);
      const principal = {
        actor: "sender",
        projectId: "p",
        memberIds: ["sender", "recipient"],
      };
      assignTask(store, principal, {
        key: "first-task",
        id: "first-task",
        owner: "recipient",
        title: "First task",
        body: "This task is already in progress",
      });
      assignTask(store, principal, {
        key: "retrying-task",
        id: "retrying-task",
        owner: "recipient",
        title: "Retrying task",
        body: "This task is waiting for its retry window",
      });
      store.db
        .prepare("UPDATE turnless_tasks SET state='working' WHERE id='first-task'")
        .run();
      store.db
        .prepare("UPDATE turnless_task_events SET state='started' WHERE task_id='first-task'")
        .run();
      store.db
        .prepare("UPDATE turnless_tasks SET retry_at=? WHERE id='retrying-task'")
        .run(new Date(Date.now() + 60 * 60_000).toISOString());

      const sent = sendMessage(store, principal, { to: "recipient", body: "Please check this" });
      expect(nextDeliveries(store, "p")).toEqual([]);
      expect(nextMessageDeliveries(store, "p")).toEqual([
        { owner: "recipient", threadId: "recipient" },
      ]);

      // Once the message dispatch is in progress, it still prevents a duplicate wake.
      expect(beginMessageDelivery(store, "p", "recipient")).not.toBeNull();
      expect(nextMessageDeliveries(store, "p")).toEqual([]);
      expect(
        pendingMessageDeliveries(store, "p").some((message) =>
          message.commandId.includes(sent.id),
        ),
      ).toBe(true);
    } finally {
      store.close();
      NodeFS.rmSync(dir, { recursive: true });
    }
  });
});

describe("toolChangeNote", () => {
  it("cleans crashed task-only attempts and acknowledges only adopted notes", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-note-restart-"));
    const store = new BoardStore({ path: NodePath.join(dir, "board.sqlite") });
    try {
      installCoordinationSource(store);
      installTaskSchema(store);
      const adopted = toolChangeNote(store, "adopted")!;
      const interrupted = toolChangeNote(store, "interrupted")!;
      stageDeliveryNotes(store, "task-adopted", [adopted]);
      stageDeliveryNotes(store, "task-interrupted", [interrupted]);
      await reconcileRestartedDeliveryNotes(store, async (id) => id === "task-adopted");
      expect(toolChangeNote(store, "adopted")).toBeNull();
      expect(toolChangeNote(store, "interrupted")).toEqual(interrupted);
      expect(
        store.db
          .prepare("SELECT key FROM turnless_delivery_meta WHERE key LIKE 'delivery-notes:%'")
          .all(),
      ).toEqual([]);
      await reconcileRestartedDeliveryNotes(store, async () => {
        throw new Error("already cleaned");
      });
    } finally {
      store.close();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tells a thread once per tool set that its loaded definition may be stale", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-tool-note-"));
    const store = new BoardStore({ path: NodePath.join(dir, "board.sqlite") });
    try {
      installCoordinationSource(store);
      installTaskSchema(store);
      toolChangeNote(store, "thread-a");
      expect(
        store.db
          .prepare("SELECT value FROM turnless_delivery_meta WHERE key='tool-hash:thread-a'")
          .get(),
      ).toBeUndefined();
      expect(toolChangeNote(store, "thread-a")?.text).toContain('{command:"help"}');
      const note = toolChangeNote(store, "thread-a");
      expect(note).not.toBeNull();
      stageDeliveryNotes(store, "failed", [note]);
      finishDeliveryNotes(store, "failed", false);
      expect(toolChangeNote(store, "thread-a")).toEqual(note);
      stageDeliveryNotes(store, "accepted", [note]);
      finishDeliveryNotes(store, "accepted", true);
      expect(toolChangeNote(store, "thread-a")).toBeNull();
      expect(toolChangeNote(store, "thread-b")).not.toBeNull();
      store.db
        .prepare("UPDATE turnless_delivery_meta SET value='older' WHERE key='tool-hash:thread-a'")
        .run();
      expect(toolChangeNote(store, "thread-a")).not.toBeNull();
    } finally {
      store.close();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("seat order", () => {
  it("ranks the top seat first, then those reporting to it, then workers", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-seat-ranks-"));
    const store = new BoardStore({ path: NodePath.join(dir, "board.sqlite") });
    try {
      installCoordinationSource(store);
      installTaskSchema(store);
      installRosterSchema(store);
      const seat = store.db.prepare("INSERT INTO turnless_agent_roster VALUES('p',?,NULL,?,?,1)");
      seat.run("operator", "owner", "active");
      seat.run("product-owner", "operator", "active");
      seat.run("worker", "product-owner", "active");
      seat.run("sub-worker", "worker", "active");
      seat.run("gone", "operator", "archived");
      const ranks = seatRanks(store);
      expect(Object.fromEntries(ranks)).toEqual({
        operator: 0,
        "product-owner": 1,
        worker: 2,
        "sub-worker": 2,
      });
    } finally {
      store.close();
      NodeFS.rmSync(dir, { recursive: true });
    }
  });
});

describe("errors left by the previous app quitting", () => {
  const start = Date.parse("2026-10-05T18:19:00.000Z");
  const session = (status: string, updatedAt: string, activeTurnId: string | null = null) => ({
    status,
    activeTurnId,
    updatedAt,
  });
  it("clears an idle session's error from just before this start, nothing else", () => {
    expect(isShutdownError(session("error", "2026-10-05T18:18:43.206Z"), start)).toBe(true);
    // Older errors, live turns, other states and errors after this start are real.
    expect(isShutdownError(session("error", "2026-10-05T18:10:00.000Z"), start)).toBe(false);
    expect(isShutdownError(session("error", "2026-10-05T18:18:43.206Z", "turn-1"), start)).toBe(
      false,
    );
    expect(isShutdownError(session("stopped", "2026-10-05T18:18:43.206Z"), start)).toBe(false);
    expect(isShutdownError(session("error", "2026-10-05T18:19:30.000Z"), start)).toBe(false);
  });
});

describe("health for held and unowned turns", () => {
  it("names what blocks a capacity wait, and asks to sign in only when signed out", () => {
    const wait = (kind: string, detail?: string) =>
      pendingStartProblem("t", "Builder", 180_000, {
        reason: "capacity-unknown",
        summary: "waiting",
        blocker: { kind, ...(detail ? { detail } : {}) },
      })!;
    expect(wait("signed-out")).toMatchObject({
      cause: "Builder can't start: its account is signed out.",
      instruction: expect.stringContaining("Sign in"),
      code: "capacity-unknown",
    });
    expect(wait("probe-failed", "workspace routing discovery failed")).toMatchObject({
      cause: "Builder can't start: Turnless couldn't verify provider usage.",
      code: "capacity-unknown",
      detail: "workspace routing discovery failed",
    });
    expect(wait("probe-failed").instruction).toContain("internet connection");
    expect(wait("probe-failed").instruction).not.toContain("Settings > Accounts");
    expect(wait("model-not-offered").cause).toBe(
      "Builder can't start: no signed-in account offers its model.",
    );
    for (const problem of [wait("probe-failed"), wait("model-not-offered")])
      expect(problem.instruction).not.toContain("Sign in");
    // Waits recorded before blockers existed no longer guess at a sign-in.
    expect(
      pendingStartProblem("t", "Builder", 180_000, {
        reason: "no-compatible-account",
        summary: "waiting",
      })?.instruction,
    ).not.toContain("Sign in");
  });
  it("names account holds and stalled starts after a bounded wait", () => {
    expect(pendingStartProblem("t", "Builder", 60_000, null)).toBeNull();
    expect(
      pendingStartProblem("t", "Builder", 180_000, {
        reason: "no-compatible-account",
        summary: "waiting",
      })?.cause,
    ).toContain("signed-in account");
    expect(
      pendingStartProblem("t", "Builder", 180_000, {
        reason: "capacity-unknown",
        summary: "waiting",
      })?.cause,
    ).toContain("couldn't verify provider usage");
    expect(
      pendingStartProblem("t", "Builder", 180_000, {
        reason: "quota-exhausted",
        summary: "Waiting until tomorrow",
      })?.cause,
    ).toContain("tomorrow");
    expect(pendingStartProblem("t", "Builder", 180_000, null)?.fix).toBeNull();
    expect(
      pendingStartProblem("t", "Builder", 180_000, { reason: "quota", summary: "Waiting" })
        ?.informational,
    ).toBe(true);
  });
  it("carries a quota wait's reset for clients to say in local time", () => {
    const resetAt = "2026-10-09T15:30:00.000Z";
    const wait = (nextCheckAt: number | null) =>
      pendingStartProblem("t", "Builder", 180_000, {
        reason: "waiting-for-subscription-quota",
        summary: "Waiting for subscription quota",
        nextCheckAt,
      });
    expect(wait(Date.parse(resetAt))).toMatchObject({
      causeKey: "quota",
      cause: "Builder: Waiting for subscription quota",
      resetAt,
    });
    expect(wait(null)).not.toHaveProperty("resetAt");
  });
  it("shows subscription quota waits on the seat immediately", () => {
    expect(
      pendingStartProblem("t", "Builder", 1_000, {
        reason: "waiting-for-subscription-quota",
        summary: "Waiting for subscription quota",
      }),
    ).toMatchObject({
      causeKey: "quota",
      informational: true,
      instruction: expect.stringContaining("quota to reset"),
    });
    expect(
      pendingStartProblem("t", "Builder", 1_000, {
        reason: "capacity-unknown",
        summary: "Checking account capacity",
      }),
    ).toBeNull();
  });
  it("surfaces message-only recipients without blaming an open question on an unfinished turn", () => {
    const thread = {
      id: "t",
      title: "Builder",
      session: { activeTurnId: null },
      hasPendingApprovals: false,
      hasPendingUserInput: false,
    } as unknown as OrchestrationThreadShell;
    expect(busyRecipientProblem(thread, 60_000)).toBeNull();
    expect(busyRecipientProblem(thread, 16 * 60_000)).toMatchObject({ fix: null });
    expect(busyRecipientProblem(thread, 16 * 60_000, true)?.fix?.id).toBe("session:t");
    expect(
      busyRecipientProblem({ ...thread, backgroundLiveness: "working" }, 16 * 60_000, true),
    ).toBeNull();
    expect(
      busyRecipientProblem({ ...thread, hasPendingUserInput: true }, 16 * 60_000, true),
    ).toMatchObject({
      fix: null,
      cause: expect.stringContaining("waiting on your answer"),
      instruction: "Answer this agent’s question in its chat.",
    });
  });
  it.each([
    [
      "start-uncertain",
      "Team lead's turn may have started before the app quit, but its receipt was not saved.",
    ],
    ["no-compatible-account", "Team lead can't start: no compatible signed-in account."],
    ["capacity-unknown", "Team lead can't start: Turnless couldn't verify provider usage."],
  ])("keeps the %s cause separate from its recovery", (reason, cause) => {
    const problem = pendingStartProblem("t", "Team lead", 180_000, { reason, summary: "waiting" })!;
    expect(problem.cause).toBe(cause);
    expect(problem.fix?.label ?? problem.instruction).toEqual(expect.any(String));
    if (reason === "start-uncertain")
      expect(problem.fix).toEqual({ id: "session:t", label: "Check chat, then restart agent" });
    else if (reason === "capacity-unknown")
      expect(problem.instruction).toContain("changing accounts will not resolve");
    else expect(problem.instruction).toContain("Settings > Accounts");
  });
  it("keeps a session failure's cause and interrupted-message recovery separate", () => {
    expect(sessionFailureProblem("t", "Team lead", "Its provider process exited.")).toEqual({
      cause: "Its provider process exited.",
      informational: false,
      fix: { id: "session:t", label: "Restart agent" },
    });
    expect(sessionFailureProblem("t", "Team lead", "ignored old detail", true)).toEqual({
      cause: "Team lead's message was interrupted before it finished.",
      informational: true,
      fix: null,
      instruction: "Resend the interrupted message in this agent’s chat.",
    });
  });
  it("reports stalled restart continuations, clears on progress, and leaves interruption to the person", () => {
    const problems = new Map<string, DeliveryProblem>();
    const since = "2026-10-07T12:00:00Z";
    const thread = {
      id: "t",
      title: "Builder",
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      backgroundLiveness: null,
    } as unknown as OrchestrationThreadShell;
    const input = {
      thread,
      since,
      now: Date.parse(since) + 11 * 60_000,
      thresholdMs: 10 * 60_000,
      toolThresholdMs: 60 * 60_000,
      problems,
    };
    reportUnownedRunningTurn({ ...input, activity: { activity: null, message: null } });
    expect(problems.get("hung:t")).toMatchObject({
      fix: { id: "session:t" },
      cause: "Builder made no progress for 11 minutes",
    });
    reportUnownedRunningTurn({
      ...input,
      activity: { activity: new Date(input.now).toISOString(), message: null },
    });
    expect(problems.size).toBe(0);
    reportUnownedRunningTurn({
      ...input,
      thread: { ...thread, hasPendingApprovals: true },
      activity: { activity: null, message: null },
    });
    expect(problems.size).toBe(0);
  });
});

describe("per-agent tool recovery", () => {
  it("stops a live adapter even when its projected session is error, and reports failed stops", async () => {
    const attempts = new Map<string, number>();
    const problems: string[] = [];
    let stops = 0;
    const input = {
      threadId: "t",
      title: "Builder",
      status: "error",
      activityId: "failure",
      attempts,
      now: 0,
      live: async () => true,
      problem: (cause: string, detail?: string) =>
        problems.push(detail ? `${cause} (${detail})` : cause),
      stop: async () => {
        stops++;
      },
    };
    expect(await restartFailedStartSession(input)).toBe(true);
    expect(stops).toBe(1);
    expect(await restartFailedStartSession({ ...input, now: 180_000 })).toBe(true);
    expect(stops).toBe(1);
    expect(problems[0]).toBe("Builder is still restarting after its turn couldn't start.");
    expect(await restartFailedStartSession({ ...input, status: "stopped" })).toBe(false);
    const failed = {
      ...input,
      activityId: "failed-stop",
      stop: async () => {
        throw new Error("refused");
      },
    };
    expect(await restartFailedStartSession(failed)).toBe(true);
    expect(attempts.has("failed-stop")).toBe(false);
    expect(problems.at(-1)).toBe(
      "Builder couldn't be restarted after its turn couldn't start. (refused)",
    );
    problems.length = 0;
    await restartFailedStartSession({
      ...input,
      activityId: "changed-stop",
      stop: async () => {
        throw { _tag: "OrchestrationThreadNotIdleError", reason: "snapshot-changed" };
      },
    });
    expect(problems).toEqual([]);
    expect(attempts.has("changed-stop")).toBe(false);
  });
  it("warns without a destructive Fix for old uncertain busy work and protects monitoring", () => {
    const thread = {
      id: "t",
      title: "Builder",
      session: { status: "ready", activeTurnId: null },
      backgroundLiveness: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
    } as unknown as OrchestrationThreadShell;
    expect(busyRecipientProblem(thread, 16 * 60_000, false)).toMatchObject({ fix: null });
    expect(
      busyRecipientProblem({ ...thread, backgroundLiveness: "monitoring" }, 16 * 60_000, true),
    ).toBeNull();
  });
  it("isolates a removed provider account so the next agent can deliver", async () => {
    const thread = {
      id: "t",
      projectId: "p",
      modelSelection: { instanceId: "codex", model: "m" },
      session: null,
    } as unknown as OrchestrationThreadShell;
    const current = {
      projects: [{ id: "p", allowedProviderInstanceIds: null }],
    } as unknown as OrchestrationShellSnapshot;
    const provider = {
      getInstanceInfo: () => Effect.fail(new ProviderUnsupportedError({ provider: "deleted" })),
      getTurnlessToolReadiness: () => Effect.succeed({ state: "verified" as const }),
    } as unknown as ProviderService["Service"];
    expect(
      await Effect.runPromise(inspectDeliveryReadiness(provider, thread, current)),
    ).toMatchObject({ state: "unavailable", reason: "its provider account no longer exists" });
    const ready = {
      ...provider,
      getInstanceInfo: () => Effect.succeed({ enabled: true }),
    } as unknown as ProviderService["Service"];
    expect(await Effect.runPromise(inspectDeliveryReadiness(ready, thread, current))).toMatchObject(
      { state: "verified" },
    );
  });
});

it("offers account instructions and reserves session restart for tool readiness failures", () => {
  expect(readinessProblemFix({ state: "unavailable", recovery: "account" }, "t")).toMatchObject({
    fix: null,
    instruction: expect.stringContaining("Settings > Accounts"),
  });
  expect(readinessProblemFix({ state: "unavailable" }, "t")).toMatchObject({
    fix: { id: "session:t", label: "Restart agent" },
  });
});

it("restarts once for a Turnless-tool readiness failure, then leaves it for an alert", async () => {
  const toolFailure = { state: "unavailable", reason: "turnless-server-connecting" };
  expect(readinessRestartEligible(toolFailure, undefined, "running")).toBe(true);
  expect(readinessRestartEligible(toolFailure, toolFailure.reason, "running")).toBe(false);
  expect(readinessRestartEligible(toolFailure, undefined, "stopped")).toBe(false);
  const restarted = new Map<string, string>();
  let attempts = 0;
  const restart = () => {
    attempts++;
    return Promise.resolve();
  };
  const input = {
    threadId: "builder",
    readiness: toolFailure,
    sessionStatus: "running",
    restarted,
    restart,
  };
  expect(await restartForReadinessOnce(input)).toBe(true);
  expect(await restartForReadinessOnce(input)).toBe(false);
  expect(attempts).toBe(1);
  expect(
    await restartForReadinessOnce({
      ...input,
      threadId: "account-off",
      readiness: { state: "unavailable", reason: "account-off", recovery: "account" },
    }),
  ).toBe(false);
  expect(attempts).toBe(1);
});

it("alerts for a scheduled occurrence only after it stays queued for five minutes", () => {
  const now = Date.parse("2026-10-22T10:10:00.000Z");
  const rows = [
    { threadId: "builder", title: "Daily check", queuedAt: "2026-10-22T10:05:00.000Z" },
    { threadId: "fresh", title: "Fresh run", queuedAt: "2026-10-22T10:05:01.000Z" },
    { threadId: "invalid", title: "Bad timestamp", queuedAt: "not-a-date" },
  ];
  const overdue = overdueScheduledRuns(rows, now);
  expect(overdue).toEqual([rows[0]]);

  const problems = new DeliveryProblemMap(() => new Date(now).toISOString());
  const projectThreads = new Set(["builder", "fresh"]);
  reconcileScheduledRunProblems(problems, projectThreads, overdue);
  expect(problems.get("schedule:builder")).toMatchObject({
    code: "scheduled-run-queued",
    cause: "Scheduled run “Daily check” has been queued for over 5 minutes.",
    fix: null,
    incident: { threadId: "builder", since: new Date(now).toISOString() },
  });
  expect(problems.has("schedule:fresh")).toBe(false);
  reconcileScheduledRunProblems(problems, projectThreads, []);
  expect(problems.has("schedule:builder")).toBe(false);
});

it("says why a turn was refused in plain words, keeping codes out of the cause", () => {
  for (const reason of [
    "busy",
    "unknown",
    "archived",
    "project-changed",
    "snapshot-changed",
    "inbox-source-changed",
    "inbox-executor-unavailable",
    "provider-not-allowed",
    "a-future-reason",
  ]) {
    const cause = refusalCause({ _tag: "OrchestrationThreadNotIdleError", reason });
    expect(cause).toMatch(/^The app didn't start the turn: /);
    expect(cause).not.toMatch(/[a-z]+-[a-z]+/);
  }
  expect(refusalCause({ _tag: "OrchestrationAdmissionsPausedError" })).toBe(
    "The app didn't start the turn: Turnless is paused for maintenance",
  );
  expect(readinessCause("Builder", { reason: "turnless-server-connecting" })).toBe(
    "Builder's Turnless tool isn't ready",
  );
  expect(
    readinessCause("Builder", {
      reason: "its provider account is off",
      recovery: "account",
    }),
  ).toBe("Builder can't receive work: its provider account is off");
});

it("does not stop newer live work through an older projected hung turn", async () => {
  const hungTurns = new Map([
    ["t", { turnId: "old", at: 0, stopped: false, projectId: "p", taskId: "task" }],
  ]);
  const calls: string[] = [];
  await stopHungTurns({
    hungTurns,
    now: 180_000,
    current: {
      snapshotSequence: 5,
      threads: [
        {
          id: "t",
          session: { activeTurnId: "new" },
          latestTurn: { turnId: "old", state: "running" },
        },
      ],
    } as unknown as OrchestrationShellSnapshot,
    stop: async (threadId) => {
      calls.push(threadId);
      return true;
    },
  });
  expect(calls).toEqual([]);
  expect(hungTurns.get("t")?.stopped).toBe(false);
});

it("keeps a hung stop retryable after its conditional snapshot is refused", async () => {
  const hungTurns = new Map([
    ["t", { turnId: "old", at: 0, stopped: false, projectId: "p", taskId: "task" }],
  ]);
  let accepted = false;
  const sequences: number[] = [];
  const input = {
    hungTurns,
    now: 180_000,
    current: {
      snapshotSequence: 5,
      threads: [{ id: "t", session: { activeTurnId: "old" } }],
    } as unknown as OrchestrationShellSnapshot,
    stop: async (_threadId: string, sequence: number) => {
      sequences.push(sequence);
      return accepted;
    },
  };
  await stopHungTurns(input);
  expect(hungTurns.get("t")?.stopped).toBe(false);
  accepted = true;
  await stopHungTurns({ ...input, current: { ...input.current, snapshotSequence: 6 } });
  expect(sequences).toEqual([5, 6]);
  expect(hungTurns.get("t")?.stopped).toBe(true);
});

it("uses the current native turn’s start time when a resumed turn outpaces its old projection", () => {
  const problems = new Map<string, DeliveryProblem>();
  const now = Date.parse("2026-10-08T00:10:00Z");
  reportUnownedRunningTurn({
    thread: {
      id: "t",
      title: "Builder",
      session: { activeTurnId: "new", updatedAt: new Date(now).toISOString() },
      latestTurn: { turnId: "old" },
    } as unknown as OrchestrationThreadShell,
    since: "2026-10-08T00:00:00Z",
    now,
    activity: { activity: null, message: null, openToolSince: "2026-10-07T23:00:00Z" },
    thresholdMs: 60_000,
    toolThresholdMs: 60_000,
    problems,
  });
  expect(problems.size).toBe(0);
});

describe("a seat its own account stopped", () => {
  it("says the seat stopped because its account is signed out, and what clears it", () => {
    const notice = accountStopNotice("t", "Builder", {
      cause: "signed-out",
      reason: "no-compatible-account",
      summary: "Work preserved; the account is signed out",
    })!;
    expect(notice.title).toBe("Builder stopped: its account is signed out");
    expect(notice.body).toContain("signed out");
    expect(notice.body).toContain("Settings > Accounts");
    expect(notice.problem).toMatchObject({ causeKey: "signed-out" });
  });
  it("says the seat stopped because its account is out of usage, and what clears it", () => {
    const notice = accountStopNotice("t", "Builder", {
      cause: "usage-limit",
      reason: "capacity-exhausted",
      summary: "Work preserved; waiting for subscription quota",
      nextCheckAt: Date.parse("2026-11-18T15:00:00Z"),
    })!;
    expect(notice.title).toBe("Builder stopped: its account is out of usage");
    expect(notice.body).toContain("usage limit resets");
    expect(notice.problem).toMatchObject({ causeKey: "quota" });
    // The reset stays out of the text, so the stable message ID never conflicts.
    expect(notice.body).not.toContain("2026");
  });
  it("stays silent for waits no account stop caused", () => {
    expect(
      accountStopNotice("t", "Builder", { cause: null, reason: "capacity-exhausted", summary: "x" }),
    ).toBeNull();
  });
});

describe("an account that signs out", () => {
  const account = (status: "authenticated" | "unauthenticated" | "unknown", extra = {}) =>
    ({
      instanceId: "claude-work",
      driver: "claudeAgent",
      displayName: "Work",
      enabled: true,
      checkedAt: "2026-11-18T10:00:00.000Z",
      auth: { status },
      ...extra,
    }) as never;
  it("is reported once, on the change from signed in to signed out", () => {
    const seen = new Map<string, string>();
    // The first look only records the account, so a restart reports nothing old.
    expect(accountSignOuts(seen, [account("unauthenticated")])).toEqual([]);
    expect(accountSignOuts(seen, [account("authenticated")])).toEqual([]);
    expect(accountSignOuts(seen, [account("unauthenticated")])).toHaveLength(1);
    expect(accountSignOuts(seen, [account("unauthenticated")])).toEqual([]);
    expect(accountSignOuts(seen, [account("unknown")])).toEqual([]);
  });
  it("ignores a disabled account", () => {
    const seen = new Map<string, string>([["claude-work", "authenticated"]]);
    expect(accountSignOuts(seen, [account("unauthenticated", { enabled: false })])).toEqual([]);
  });
  it("tells the operator with a stable ID and never shows an address", () => {
    const first = accountSignedOutNotice(account("unauthenticated"), "project");
    expect(first).toEqual(accountSignedOutNotice(account("unauthenticated"), "project"));
    expect(first.title).toBe("Account signed out: Work");
    expect(first.body).toContain("Settings > Accounts");
    expect(first.id).not.toBe(
      accountSignedOutNotice(
        account("unauthenticated", { checkedAt: "2026-11-18T11:00:00.000Z" }),
        "project",
      ).id,
    );
    const addressed = accountSignedOutNotice(
      account("unauthenticated", { displayName: "someone@example.com", instanceId: "a@b.c" }),
      "project",
    );
    expect(`${addressed.id} ${addressed.title} ${addressed.body}`).not.toContain("@");
    expect(addressed.title).toBe("An account signed out");
  });
});
