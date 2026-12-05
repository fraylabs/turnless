// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { TurnlessHumanSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { diffNotifications, diffMeetingNotifications, meetingNotificationCheckpoint, meetingPushAttempt, sameNotifierState, MAX_AWAITING, needsYouCount, type NotifierState } from "./pushNotifications.ts";

const ENV = "env-1";

const question = (taskId: string, askedBy = "Operator", title = `Decide ${taskId}`, userOnly = true) => ({
  kind: "question" as const,
  id: `question:${taskId}:1`,
  projectId: "p",
  taskId,
  revision: "1",
  fingerprint: "f",
  title,
  context: "Long private context that must never reach a push.",
  askedBy,
  threadId: null,
  createdAt: "2026-10-07T00:00:00Z",
  todo: { kind: "decision" as const, recommendation: null, why: null, where: null, userOnly,
    blocked: false, unblocks: 0, fromDelegates: false },
});

const outcome = (taskId: string, title = `Task ${taskId}`) => ({
  projectId: "p",
  taskId,
  title,
  result: "Shipped the secret plan.",
  owner: "Operator",
  completedAt: "2026-10-07T01:00:00Z",
  state: "done" as const,
});

const snapshot = (
  inbox: ReadonlyArray<ReturnType<typeof question>>,
  outcomes: ReadonlyArray<ReturnType<typeof outcome>> = [],
) =>
  ({
    status: "ready",
    context: { epoch: "e" },
    revision: "r",
    capturedAt: "2026-10-07T00:00:00Z",
    projects: [],
    agents: [],
    inbox,
    health: { summary: "", problem: false, known: true, fix: null },
    work: { tasks: [], queues: [] },
    outcomes,
    unsupported: [],
  }) as unknown as TurnlessHumanSnapshot;

const run = (previous: NotifierState | null, next: TurnlessHumanSnapshot) =>
  diffNotifications(previous, next, ENV)!;

describe("diffNotifications", () => {
  it("baselines old meeting mentions and announces each new mention once", () => {
    const old = {id:"old",meetingId:"room",projectId:"p",title:"Planning",author:"Operator"};
    const next = {...old,id:"new"};
    const baseline = diffMeetingNotifications(null,[old],ENV);
    expect(baseline.notifications).toEqual([]);
    const state = {...run(null,snapshot([])).state,meetingMentions:baseline.meetingMentions};
    const result = diffMeetingNotifications(state,[next,old],ENV);
    expect(result.notifications).toEqual([{kind:"meeting-mention",trackingKey:"p\u0000new",title:"Operator mentioned you in Planning",collapseId:"meeting:new",data:{turnlessTodoEnvironmentId:ENV,turnlessMeetingId:"room",turnlessMeetingProjectId:"p"}}]);
    const failed = meetingNotificationCheckpoint(state,result,false);
    expect(diffMeetingNotifications(failed,[next,old],ENV).notifications).toEqual(result.notifications);
    const accepted = meetingNotificationCheckpoint(state,result,true);
    expect(diffMeetingNotifications(accepted,[next,old],ENV).notifications).toEqual([]);
    expect(diffMeetingNotifications({...state,meetingMentions:result.meetingMentions},[next,old],ENV).notifications).toEqual([]);
    expect(run({...state,meetingMentions:result.meetingMentions},snapshot([])).state.meetingMentions).toEqual(result.meetingMentions);
  });
  it("writes a notifier checkpoint only when its contents change", () => {
    const state = run(null,snapshot([])).state;
    expect(sameNotifierState(state, {...state})).toBe(true);
    expect(sameNotifierState(state, {...state, meetingMentions:[]})).toBe(false);
    expect(sameNotifierState(state, {...state, inbox:["new"]})).toBe(false);
  });
  it("does not retry successful phones and bounds failures", () => {
    expect(meetingPushAttempt(0, true, false).complete).toBe(true);
    expect(meetingPushAttempt(0, false, true).complete).toBe(true);
    expect(meetingPushAttempt(0, false, false)).toEqual({attempts: 1, complete: false});
    expect(meetingPushAttempt(2, false, false)).toEqual({attempts: 3, complete: true});
  });
  it("retains seen mentions when another project is temporarily unavailable", () => {
    const old = {id:"old",meetingId:"room",projectId:"p",title:"Planning",author:"Operator"};
    const other = {...old,id:"other",projectId:"q"};
    const previous = {...run(null,snapshot([])).state, meetingMentions:diffMeetingNotifications(null,[old,other],ENV).meetingMentions};
    const partial = diffMeetingNotifications(previous,[old],ENV);
    const recovered = diffMeetingNotifications({...previous,meetingMentions:partial.meetingMentions},[old,other],ENV);
    expect(recovered.notifications).toEqual([]);
  });
  it("treats the first read as a baseline", () => {
    expect(run(null, snapshot([question("a")])).notifications).toEqual([]);
  });

  it("announces a new To-do item with only a short title and IDs", () => {
    const base = run(null, snapshot([question("a")])).state;
    const next = run(base, snapshot([question("a"), question("b", "ActAs Owner")]));
    expect(next.notifications).toEqual([
      {
        kind: "needs-you",
        title: "ActAs Owner needs you",
        collapseId: "todo:question:b:1",
        data: { turnlessTodoEnvironmentId: ENV, turnlessItemId: "question:b:1" },
      },
    ]);
    expect(JSON.stringify(next.notifications)).not.toContain("private context");
  });

  it("announces and counts every question the desktop's Needs you shows, user-only or not", () => {
    const base = run(null, snapshot([])).state;
    const plain = question("c", "Shop Owner", "Post the launch", false);
    const next = snapshot([plain, question("d")]);
    expect(run(base, next).notifications.map((item) => item.collapseId)).toEqual(["todo:question:c:1", "todo:question:d:1"]);
    expect(needsYouCount(next as Extract<TurnlessHumanSnapshot, { status: "ready" }>)).toBe(2);
  });

  it("says done once when a task you were asked about finishes", () => {
    const base = run(null, snapshot([question("a")])).state;
    const answered = run(base, snapshot([]));
    expect(answered.notifications).toEqual([]);
    const finished = run(answered.state, snapshot([], [outcome("a", "Ship the nightly build")]));
    expect(finished.notifications).toEqual([
      {
        kind: "done",
        title: "Done: Ship the nightly build",
        collapseId: "done:a",
        data: { turnlessTodoEnvironmentId: ENV, turnlessDoneTaskId: "a" },
      },
    ]);
    expect(JSON.stringify(finished.notifications)).not.toContain("secret plan");
    expect(run(finished.state, snapshot([], [outcome("a")])).notifications).toEqual([]);
  });

  it("ignores tasks that finish without having asked you", () => {
    const base = run(null, snapshot([]));
    expect(run(base.state, snapshot([], [outcome("z")])).notifications).toEqual([]);
  });

  it("shortens long titles and bounds what it remembers", () => {
    const base = run(null, snapshot([])).state;
    const long = run(base, snapshot([question("a", "x".repeat(200))]));
    expect(long.notifications[0]!.title.length).toBeLessThanOrEqual(80);
    const many = Array.from({ length: MAX_AWAITING + 20 }, (_, index) => question(`t${index}`));
    expect(Object.keys(run(base, snapshot(many)).state.awaiting)).toHaveLength(MAX_AWAITING);
  });

  it("skips snapshots that aren't ready", () => {
    expect(
      diffNotifications(null, { status: "unavailable", context: { epoch: "e" }, reason: "x" }, ENV),
    ).toBeNull();
  });
});

it("uses a generic push for secret notices and never puts their labels in a Done push", () => {
  const id = "secret-sec_" + "1".repeat(24);
  const title = "A secret is waiting: Sample integration key";
  const previous = run(null, snapshot([])).state;
  const next = run(previous, snapshot([question(id, "Operator", title)]));
  expect(next.notifications[0]?.title).toBe("A secret is waiting");
  expect(JSON.stringify(next)).not.toContain(title);
  expect(run(next.state, snapshot([], [outcome(id, title)])).notifications).toEqual([]);
});
