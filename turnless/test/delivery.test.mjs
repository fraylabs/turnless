// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { installRosterSchema } from "../modules/coordination/roster.mjs";
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { installCoordinationSource } from "../modules/coordination/source-schema.mjs";
import {
  installTaskSchema,
  bindTaskMembers,
  setTaskProjectEnabled,
  assignTask,
  disposeTask,
  answerTask,
  answerHumanTask,
  readTask,
  reassignTask,
  cancelTask,
  releaseReadyJobWaits,
} from "../modules/coordination/tasks.mjs";
import {
  beginMessageDelivery,
  demoteUrgentDelivery,
  bounceMessage,
  failMessageDelivery,
  nextMessageDeliveries,
  pendingMessageDeliveries,
  urgentMessageRecipients,
  settleMessageDelivery,
  CONTINUE_NOTE,
  MAX_RETRIES,
  beginDelivery,
  bindDeliveryTurn,
  endDelivery,
  nextDeliveries,
  recoverDeliveries,
  refuseDelivery,
  startedDeliveries,
  QUESTION_REMIND_MS,
  QUESTION_REMINDERS,
  FINISHED_RESULT,
  deliveryPrompt,
} from "../modules/coordination/delivery.mjs";
import * as messageDelivery from "../modules/coordination/messages.mjs";
const { linkBounceCause, queueMessage, relayLinkBounce, sendLinkedMessage } = messageDelivery;
import { executeCommand } from "../modules/coordination/commands.mjs";
const { test } = NodeTest;
const assert = NodeAssert;

function fixture(t) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-delivery-"));
  let time = Date.parse("2026-10-03T00:00:00.000Z");
  const open = () => new BoardStore({ path: NodePath.join(dir, "board.sqlite"), clock: () => time });
  let store = open();
  store.register(["author", "owner", "other"].map((id) => ({ id, title: id })));
  installCoordinationSource(store);
  installTaskSchema(store);
  setTaskProjectEnabled(store, "p", true);
  bindTaskMembers(store, "p", [
    { actor: "author", nativeThreadId: "thread-author" },
    { actor: "owner", nativeThreadId: "thread-owner" },
    { actor: "other", nativeThreadId: "thread-other" },
  ]);
  installRosterSchema(store);
  t.after(() => {
    store.close();
    NodeFS.rmSync(dir, { recursive: true });
  });
  const principal = (actor) => ({
    actor,
    projectId: "p",
    memberIds: ["author", "owner", "other"],
  });
  const assign = (id = "task", owner = "owner", author = "author") =>
    assignTask(store, principal(author), { key: id, id, owner, title: id, body: "Do it" });
  const advance = (ms) => {
    time += ms;
  };
  // Deliver the next item for an actor and bind its native turn, as the loop does.
  const deliver = (actor, turnId) => {
    const next = nextDeliveries(store, "p").find((delivery) => delivery.owner === actor);
    assert.ok(next, `delivery for ${actor}`);
    assert.ok(beginDelivery(store, next.eventId));
    bindDeliveryTurn(store, next.eventId, turnId);
    return next;
  };
  const restart = () => {
    store.close();
    store = open();
    installTaskSchema(store);
    return store;
  };
  return { store, principal, assign, advance, deliver, restart };
}

test("an idle agent gets its oldest task, one at a time, and done closes it", (t) => {
  const { store, principal, assign, deliver } = fixture(t);
  assign("first");
  assign("second");
  const next = deliver("owner", "turn-1");
  assert.equal(next.taskId, "first");
  assert.equal(next.threadId, "thread-owner");
  assert.deepEqual(
    nextDeliveries(store, "p").map((delivery) => delivery.taskId),
    [],
    "no second delivery while one is in progress",
  );
  const working = readTask(store, principal("owner"), "first");
  assert.equal(working.state, "working");
  assert.equal(working.turnId, "turn-1");
  disposeTask(
    store,
    { ...principal("owner"), nativeTurnId: "turn-1" },
    {
      id: "first",
      key: "done",
      expectedVersion: 1,
      disposition: "done",
      result: "Verified",
    },
  );
  assert.equal(readTask(store, principal("owner"), "first").state, "done");
  assert.deepEqual(startedDeliveries(store, "p"), []);
  assert.equal(nextDeliveries(store, "p")[0].taskId, "second");
});

test("on an issues-only Board a completed turn finishes its task and the next one starts", (t) => {
  const { store, principal, assign, deliver } = fixture(t);
  assign("first");
  assign("second");
  const next = deliver("owner", "turn-1");
  const prompt = deliveryPrompt(store, next.eventId, { finishes: true });
  assert.ok(!prompt.includes("task.dispose"), prompt);
  assert.match(prompt, /When your turn ends, this work is finished\./);
  assert.match(deliveryPrompt(store, next.eventId), /End with task\.dispose/);
  const result = endDelivery(store, next.eventId, {
    cause: "The turn ended without done",
    completed: true,
    finishes: true,
  });
  assert.deepEqual(result, { state: "done", taskId: "first" });
  const done = readTask(store, principal("owner"), "first");
  assert.equal(done.state, "done");
  assert.equal(done.result, FINISHED_RESULT);
  assert.equal(
    store.db.prepare("SELECT request_status FROM messages WHERE id='first'").get().request_status,
    "done",
  );
  assert.deepEqual(startedDeliveries(store, "p"), []);
  assert.equal(nextDeliveries(store, "p")[0].taskId, "second");
});

test("on an issues-only Board a turn that fails still retries", (t) => {
  const { store, principal, assign, deliver } = fixture(t);
  assign();
  const next = deliver("owner", "turn-1");
  const result = endDelivery(store, next.eventId, {
    cause: "The turn failed",
    completed: false,
    finishes: true,
  });
  assert.deepEqual(result, { state: "queued", taskId: "task", retries: 1 });
  assert.equal(readTask(store, principal("owner"), "task").state, "queued");
});

test("a turn that ends without done is requeued with the continue note, then blocked to the assigner", (t) => {
  const { store, principal, assign, advance, deliver } = fixture(t);
  assign();
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const next = deliver("owner", `turn-${attempt}`);
    const result = endDelivery(store, next.eventId, { cause: "The turn ended without done" });
    assert.deepEqual(result, { state: "queued", taskId: "task", retries: attempt });
    const task = readTask(store, principal("owner"), "task");
    assert.equal(task.state, "queued");
    assert.equal(
      task.nextAction,
      `${CONTINUE_NOTE} Your last attempt ended: The turn ended without done.`,
    );
    assert.deepEqual(nextDeliveries(store, "p"), [], "retry waits for its gap");
    advance(10 * 60_000);
  }
  const last = deliver("owner", "turn-last");
  const blocked = endDelivery(store, last.eventId, { cause: "The turn failed: provider error" });
  assert.equal(blocked.state, "blocked");
  assert.equal(blocked.answerer, "author");
  const task = readTask(store, principal("owner"), "task");
  assert.equal(task.state, "waiting");
  assert.equal(task.question.answerer, "author");
  assert.match(task.question.text, /provider error/);
  // The assigner is woken with the question and its Retry resumes the owner with a fresh budget.
  const question = deliver("author", "turn-author");
  assert.equal(question.reason, "question");
  answerTask(store, principal("author"), {
    id: "task",
    key: "retry",
    expectedVersion: task.version,
    questionId: task.question.id,
    answer: "Retry",
  });
  const retried = deliver("owner", "turn-retry");
  assert.equal(retried.taskId, "task");
  const result = endDelivery(store, retried.eventId, { cause: "ended" });
  assert.equal(result.retries, 1, "Retry resets the budget");
});

test("a self-assigned or human-assigned task blocks to the user's Inbox", (t) => {
  const { store, principal, assign, advance, deliver } = fixture(t);
  assign("self", "owner", "owner");
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const next = deliver("owner", `turn-${attempt}`);
    endDelivery(store, next.eventId, { cause: "Tool unavailable" });
    advance(10 * 60_000);
  }
  const task = readTask(store, principal("owner"), "self");
  assert.equal(task.state, "waiting");
  assert.equal(task.question.answerer, "human");
  assert.deepEqual(nextDeliveries(store, "p"), []);
  answerHumanTask(store, "p", {
    id: "self",
    key: "human-retry",
    expectedVersion: task.version,
    questionId: task.question.id,
    answer: "Retry",
  });
  assert.equal(nextDeliveries(store, "p")[0].taskId, "self");
});

test("an app restart requeues every unfinished delivery without using a retry", (t) => {
  const { store, principal, assign, deliver } = fixture(t);
  assign();
  deliver("owner", "turn-1");
  const recovered = recoverDeliveries(store, "p");
  assert.deepEqual(recovered, [{ state: "queued", taskId: "task", retries: 0 }]);
  const task = readTask(store, principal("owner"), "task");
  assert.equal(task.nextAction, CONTINUE_NOTE);
  assert.equal(nextDeliveries(store, "p")[0].taskId, "task", "no retry gap after a restart");
});

test("restart preserves a durable held task while requeueing other unfinished deliveries", (t) => {
  const { store, principal, assign, deliver } = fixture(t);
  assign();
  deliver("owner", "turn-1");
  const held = startedDeliveries(store, "p")[0];
  assert.deepEqual(recoverDeliveries(store, "p", { preserveEventIds: [held.eventId] }), []);
  assert.equal(startedDeliveries(store, "p")[0].eventId, held.eventId);
  assert.deepEqual(recoverDeliveries(store, "p"), [
    { state: "queued", taskId: "task", retries: 0 },
  ]);
  assert.equal(readTask(store, principal("owner"), "task").nextAction, CONTINUE_NOTE);
});

test("a turn revived after a restart may still finish its requeued task before redelivery", (t) => {
  const { store, principal, assign, deliver } = fixture(t);
  assign();
  deliver("owner", "turn-1");
  recoverDeliveries(store, "p");
  assert.equal(readTask(store, principal("owner"), "task").state, "queued");
  // Another agent, or the owner for an unrelated task, is still refused.
  assign("unrelated", "other");
  assert.throws(
    () =>
      disposeTask(
        store,
        { ...principal("other"), nativeTurnId: "turn-x" },
        {
          id: "task",
          key: "steal",
          expectedVersion: 2,
          disposition: "done",
          result: "Mine",
        },
      ),
    /Only the assigned owner/,
  );
  // Its owner may close work never delivered to it that it did in another turn.
  disposeTask(
    store,
    { ...principal("other"), nativeTurnId: "turn-x" },
    {
      id: "unrelated",
      key: "early",
      expectedVersion: 1,
      disposition: "done",
      result: "Did it elsewhere",
    },
  );
  assert.equal(readTask(store, principal("other"), "unrelated").state, "done");
  assert.throws(
    () =>
      disposeTask(
        store,
        { ...principal("owner"), nativeTurnId: "unrelated-turn" },
        {
          id: "task",
          key: "unrelated-continuing",
          expectedVersion: 2,
          disposition: "continuing",
          nextAction: "Retry immediately",
        },
      ),
    /exact executing task turn/,
  );
  // The revived turn reports with the version it was delivered (1); the task is now 2.
  const done = disposeTask(
    store,
    { ...principal("owner"), nativeTurnId: "turn-1" },
    {
      id: "task",
      key: "done",
      expectedVersion: 1,
      disposition: "done",
      result: "Finished by the revived turn",
    },
  );
  assert.equal(done.state, "done");
  assert.equal(done.result, "Finished by the revived turn");
  assert.deepEqual(
    nextDeliveries(store, "p").map((delivery) => delivery.taskId),
    [],
    "the pending redelivery is cancelled",
  );
});

test("once the requeued task is redelivered, the old turn can no longer dispose it", (t) => {
  const { store, principal, assign, deliver } = fixture(t);
  assign();
  deliver("owner", "turn-1");
  recoverDeliveries(store, "p");
  deliver("owner", "turn-2");
  assert.throws(
    () =>
      disposeTask(
        store,
        { ...principal("owner"), nativeTurnId: "turn-1" },
        {
          id: "task",
          key: "late",
          expectedVersion: 2,
          disposition: "done",
          result: "Late",
        },
      ),
    /exact executing task turn/,
  );
  // An ordinary requeue (turn ended without done) is not revivable.
  const { store: other, principal: who, assign: assignOther, deliver: deliverOther } = fixture(t);
  assignOther();
  const next = deliverOther("owner", "turn-1");
  endDelivery(other, next.eventId, { cause: "The turn ended without done" });
  assert.throws(
    () =>
      disposeTask(
        other,
        { ...who("owner"), nativeTurnId: "turn-1" },
        {
          id: "task",
          key: "ended",
          expectedVersion: 2,
          disposition: "done",
          result: "Ended",
        },
      ),
    /exact executing task turn/,
  );
});

test("a revived delivery without a bound turn cannot use the late-dispose exception", (t) => {
  const { store, principal, assign } = fixture(t);
  assign();
  const next = nextDeliveries(store, "p")[0];
  assert.ok(beginDelivery(store, next.eventId));
  // Simulate the host restarting after claim but before bindDeliveryTurn.
  assert.deepEqual(
    endDelivery(store, next.eventId, {
      cause: "restart before turn binding",
      counts: false,
      revivable: true,
    }),
    { state: "queued", taskId: "task", retries: 0 },
  );
  const before = readTask(store, principal("owner"), "task");
  assert.equal(before.state, "queued");
  assert.throws(
    () =>
      disposeTask(
        store,
        { ...principal("owner"), nativeTurnId: null },
        {
          id: "task",
          key: "stale-continuing",
          expectedVersion: 2,
          disposition: "continuing",
          nextAction: "Retry immediately",
        },
      ),
    /exact executing task turn/,
  );
  assert.equal(readTask(store, principal("owner"), "task").version, before.version);
  assert.equal(nextDeliveries(store, "p").length, 1, "the original retry remains queued");
});

test("the owner parks its own queued task from a message turn; others and running work are refused", (t) => {
  const { store, principal, assign, deliver } = fixture(t);
  assign();
  const park = { outcome: "waiting", waitingOn: { job: "rj-park-1" }, then: "Check the job" };
  // A message turn on the owner's own thread, started before the task last changed.
  const messageTurn = {
    ...principal("owner"),
    nativeThreadId: "thread-owner",
    nativeTurnId: "message-turn",
    nativeTurnStartedAt: "2026-10-02T00:00:00.000Z",
  };
  // Another seat may not park it.
  assert.throws(
    () =>
      disposeTask(
        store,
        { ...principal("other"), nativeThreadId: "thread-other", nativeTurnId: "other-turn" },
        { id: "task", ...park },
      ),
    /unless you own the task/,
  );
  assert.equal(readTask(store, principal("owner"), "task").state, "queued");
  const parked = disposeTask(store, messageTurn, { id: "task", ...park });
  assert.equal(parked.state, "waiting");
  assert.ok(
    !nextDeliveries(store, "p").some((delivery) => delivery.taskId === "task"),
    "the queued delivery is withdrawn",
  );
  assert.equal(releaseReadyJobWaits(store, "p", () => ({ state: "done", exitCode: 0 })), 1);
  assert.equal(readTask(store, principal("owner"), "task").state, "queued");
  assert.equal(
    nextDeliveries(store, "p").find((delivery) => delivery.taskId === "task")?.reason,
    "job-ready",
  );
  // Work running in another turn cannot be parked from outside it.
  deliver("owner", "turn-1");
  const running = readTask(store, principal("owner"), "task");
  assert.equal(running.state, "working");
  assert.throws(
    () =>
      disposeTask(
        store,
        {
          ...principal("owner"),
          nativeThreadId: "elsewhere",
          nativeTurnId: "later-message-turn",
          nativeTurnStartedAt: "2026-10-04T00:00:00.000Z",
        },
        { id: "task", ...park },
      ),
    /exact executing task turn/,
  );
  assert.equal(readTask(store, principal("owner"), "task").version, running.version);
});

test("a refused start returns the item unchanged; real failures count toward Blocked", (t) => {
  const { store, principal, assign, advance } = fixture(t);
  assign();
  const next = nextDeliveries(store, "p")[0];
  beginDelivery(store, next.eventId);
  assert.equal(refuseDelivery(store, next.eventId, { cause: "busy", counts: false }).retries, 0);
  assert.equal(readTask(store, principal("owner"), "task").version, 1);
  assert.equal(nextDeliveries(store, "p")[0].eventId, next.eventId);
  for (let attempt = 1; attempt <= MAX_RETRIES + 1; attempt++) {
    beginDelivery(store, next.eventId);
    refuseDelivery(store, next.eventId, { cause: "The agent's Turnless tool is unavailable" });
    advance(10 * 60_000);
  }
  const task = readTask(store, principal("owner"), "task");
  assert.equal(task.state, "waiting");
  assert.match(task.question.text, /Turnless tool is unavailable/);
});

test("an agent answerer that ends its turn unanswered is asked again; a blocked question escalates to the user", (t) => {
  const { store, principal, assign, advance, deliver } = fixture(t);
  assign();
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const next = deliver("owner", `turn-${attempt}`);
    endDelivery(store, next.eventId, { cause: "failed" });
    advance(10 * 60_000);
  }
  const question = deliver("author", "turn-author");
  const escalated = endDelivery(store, question.eventId, { cause: "ended without an answer" });
  assert.equal(escalated.state, "escalated");
  assert.equal(readTask(store, principal("owner"), "task").question.answerer, "human");
});

test("reassign and cancel are for the assigner only", (t) => {
  const { store, principal, assign } = fixture(t);
  assign();
  assert.throws(
    () =>
      cancelTask(store, principal("other"), {
        id: "task",
        key: "c",
        expectedVersion: 1,
        reason: "x",
      }),
    /Only the assigner/,
  );
  const moved = reassignTask(store, principal("author"), {
    id: "task",
    key: "r",
    expectedVersion: 1,
    owner: "other",
  });
  assert.equal(moved.owner, "other");
  assert.equal(nextDeliveries(store, "p")[0].owner, "other");
  const cancelled = cancelTask(store, principal("author"), {
    id: "task",
    key: "c2",
    expectedVersion: moved.version,
    reason: "No longer needed",
  });
  assert.equal(cancelled.state, "done");
  assert.equal(cancelled.result, "Cancelled: No longer needed");
  assert.deepEqual(nextDeliveries(store, "p"), []);
});

test("a roster administrator may reassign or cancel a task it didn't assign", (t) => {
  const { store, principal, assign } = fixture(t);
  assign();
  const admin = { ...principal("other"), nativeThreadId: "other", rosterAdministrators: ["other"] };
  const moved = reassignTask(store, admin, {
    id: "task",
    key: "admin-r",
    expectedVersion: 1,
    owner: "other",
  });
  assert.equal(moved.owner, "other");
  const cancelled = cancelTask(store, admin, {
    id: "task",
    key: "admin-c",
    expectedVersion: moved.version,
    reason: "Seat retired",
  });
  assert.equal(cancelled.state, "done");
});

test("a reassigned owner can finish the task", (t) => {
  const { store, principal, assign, deliver } = fixture(t);
  assign();
  reassignTask(store, principal("author"), {
    id: "task",
    key: "r",
    expectedVersion: 1,
    owner: "other",
  });
  deliver("other", "turn-other");
  const done = disposeTask(
    store,
    { ...principal("other"), nativeTurnId: "turn-other" },
    {
      id: "task",
      key: "d",
      expectedVersion: readTask(store, principal("other"), "task").version,
      disposition: "done",
      result: "Finished by the new owner",
    },
  );
  assert.equal(done.state, "done");
});

test("a restart during the assigner's Blocked question asks it again instead of escalating", (t) => {
  const { store, principal, assign, advance, deliver } = fixture(t);
  assign();
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const next = deliver("owner", `turn-${attempt}`);
    endDelivery(store, next.eventId, { cause: "failed" });
    advance(10 * 60_000);
  }
  deliver("author", "turn-author");
  assert.deepEqual(recoverDeliveries(store, "p"), [
    { state: "queued", taskId: "task", retries: 0 },
  ]);
  const task = readTask(store, principal("owner"), "task");
  assert.equal(task.question.answerer, "author");
  assert.equal(nextDeliveries(store, "p")[0].owner, "author");
});

test("real refusals of a question escalate it after the retry cap; busy refusals don't count", (t) => {
  const { store, principal, assign, deliver } = fixture(t);
  assign();
  const first = deliver("owner", "turn-1");
  disposeTask(
    store,
    { ...principal("owner"), nativeTurnId: "turn-1" },
    {
      id: "task",
      key: "ask",
      expectedVersion: 1,
      disposition: "waiting",
      question: "Which format?",
      answerer: "author",
    },
  );
  assert.ok(first);
  const question = nextDeliveries(store, "p")[0];
  beginDelivery(store, question.eventId);
  refuseDelivery(store, question.eventId, { cause: "busy", counts: false });
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    beginDelivery(store, question.eventId);
    assert.equal(
      refuseDelivery(store, question.eventId, { cause: "tool unavailable" }).state,
      "queued",
    );
  }
  beginDelivery(store, question.eventId);
  assert.equal(
    refuseDelivery(store, question.eventId, { cause: "tool unavailable" }).state,
    "escalated",
  );
  assert.equal(readTask(store, principal("owner"), "task").question.answerer, "human");
});

test("a question is delivered once, reminded after hours, then goes to the user", (t) => {
  const { store, principal, assign, advance, deliver } = fixture(t);
  assign();
  deliver("owner", "turn-1");
  disposeTask(
    store,
    { ...principal("owner"), nativeTurnId: "turn-1" },
    {
      id: "task",
      key: "ask",
      expectedVersion: 1,
      disposition: "waiting",
      question: "Which format?",
      answerer: "author",
    },
  );
  const ask = () => {
    const question = deliver("author", `turn-q-${Date.now()}`);
    return endDelivery(store, question.eventId, {
      cause: "The turn ended without done or blocked",
      completed: true,
    });
  };
  for (let reminder = 1; reminder <= QUESTION_REMINDERS; reminder++) {
    assert.equal(ask().state, "queued");
    advance(QUESTION_REMIND_MS - 60_000);
    assert.deepEqual(nextDeliveries(store, "p"), [], "no re-wake while the answerer relays");
    advance(60_000);
  }
  assert.equal(ask().state, "escalated");
  assert.equal(readTask(store, principal("owner"), "task").question.answerer, "human");
});

test("messages ride ahead of tasks and no-write refusals requeue only that batch", (t) => {
  const { store, principal, assign } = fixture(t);
  const sent = executeCommand(store, principal("author"), {
    command: "message",
    to: "thread-owner",
    body: "For your next task",
  });
  assign();
  // A queued task doesn't hide the message: the loop offers the task first, and the
  // server only wakes an idle thread.
  assert.deepEqual(
    nextMessageDeliveries(store, "p").map((row) => row.owner),
    ["owner"],
  );
  const task = nextDeliveries(store, "p")[0];
  const begun = beginDelivery(store, task.eventId);
  const batch = beginMessageDelivery(store, "p", "owner", begun.commandId);
  // Once the task carries the message, no second wake is offered.
  assert.deepEqual(nextMessageDeliveries(store, "p"), []);
  assert.match(batch.text, /^Turnless messages/);
  assert.ok(batch.text.includes(sent.id));
  assert.equal(messageState(store, sent.id).state, "delivered");
  refuseDelivery(store, task.eventId, { cause: "busy", counts: false });
  assert.equal(messageState(store, sent.id).state, "queued");
  assert.equal(messageState(store, sent.id).attempts, 0);
  const retry = beginDelivery(store, task.eventId);
  assert.notEqual(retry.commandId, begun.commandId);
  assert.match(beginMessageDelivery(store, "p", "owner", retry.commandId).text, /For your next task/);
  settleMessageDelivery(store, retry.commandId);
  endDelivery(store, task.eventId, { cause: "no disposition" });
  assert.equal(messageState(store, sent.id).state, "delivered");
});

test("an idle message turn includes sender, ID and quoted body, and three failed starts bounce once", (t) => {
  const { store, principal, advance } = fixture(t);
  const sent = executeCommand(store, principal("author"), {
    command: "message",
    to: "owner",
    body: "Hello\nUseful detail",
  });
  assert.deepEqual(
    nextMessageDeliveries(store, "p").map((row) => ({ ...row })),
    [{ owner: "owner", threadId: "thread-owner" }],
  );
  const first = beginMessageDelivery(store, "p", "owner", null, { messageOnly: true });
  const prompt = first.text;
  assert.match(prompt, /From author \(thread-author\)/);
  assert.ok(prompt.includes(sent.id));
  assert.match(prompt, /> Hello\n> Useful detail/);
  assert.match(prompt, /No task.dispose is needed/);
  assert.deepEqual(nextMessageDeliveries(store, "p"), []);
  failMessageDelivery(store, first.commandId, { cause: "busy", counts: false });
  const second = beginMessageDelivery(store, "p", "owner");
  assert.notEqual(second.commandId, first.commandId);
  failMessageDelivery(store, second.commandId, { cause: "provider refused" });
  for (let n = 1; n < 3; n++) {
    advance(300_000);
    const begun = beginMessageDelivery(store, "p", "owner");
    failMessageDelivery(store, begun.commandId, { cause: "provider refused" });
  }
  assert.equal(messageState(store, sent.id).state, "bounced");
  const bounce = `turnless-message-bounce:${sent.id}`;
  assert.equal(store.get(bounce).author, "turnless:messages");
  assert.match(
    store.get(bounce).body,
    /Your message 'Hello' to owner couldn't be delivered: provider refused/,
  );
  bounceMessage(store, sent.id, "again");
  bounceMessage(store, bounce, "sender gone");
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM turnless_message_deliveries").get().n,
    2,
  );
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM jobs").get().n, 0);
});

test("0349: a body too large for its own turn can still be read in full", (t) => {
  const { store } = fixture(t);
  const body = "Large body\n" + "x".repeat(120_000) + "\nEnd of original";
  queueMessage(store, {
    id: "oversized", title: "Full report", body, author: "author", recipient: "owner",
    projectId: "p", senderProjectId: "p",
  });
  const begun = beginMessageDelivery(store, "p", "owner");
  const prompt = begun.text;
  assert.ok(prompt.length <= 120_000, "one oversized message still has to fit");
  assert.match(prompt, /Message shortened.*read \{id: "oversized"\}/);
  settleMessageDelivery(store, begun.commandId);
  assert.ok(store.get("oversized").body.endsWith("End of original"));
});

test("0349: an urgent wake steps past a backlog, and a refusal preserves the queued order", (t) => {
  const { store, principal } = fixture(t);
  for (let i = 0; i < 8; i++)
    executeCommand(store, principal("author"), {
      command: "message", to: "owner", title: `Idle item ${i}`, body: `${i} ` + "x".repeat(15_000),
    });
  const urgent = executeCommand(store, principal("author"), {
    command: "message", to: "owner", urgency: "now", body: "Pause the synthetic work",
  });
  assert.equal(urgentMessageRecipients(store, "p").length, 1);
  const begun = beginMessageDelivery(store, "p", "owner", null, { midTurn: true });
  const prompt = begun.text;
  assert.ok(prompt.length <= 120_000, "urgent turn exceeds the provider input limit");
  assert.match(prompt, /Pause the synthetic work/);
  assert.match(prompt, /arrived while you were working because it's urgent/);
  demoteUrgentDelivery(store, begun.commandId, "busy");
  assert.equal(urgentMessageRecipients(store, "p").length, 0);
  assert.equal(messageState(store, urgent.id).state, "queued");
  const idle = beginMessageDelivery(store, "p", "owner");
  assert.match(idle.text, /Idle item 0[\s\S]*Idle item 1/);
});

test("0349: a new wake does not pull a failed row out of backoff", (t) => {
  const { store, principal, advance } = fixture(t);
  const send = (body) => executeCommand(store, principal("author"), {
    command: "message", to: "owner", body,
  });
  const waiting = send("Retry later");
  const first = beginMessageDelivery(store, "p", "owner");
  failMessageDelivery(store, first.commandId, { cause: "temporarily unavailable" });
  send("Deliver now");
  const next = beginMessageDelivery(store, "p", "owner");
  const prompt = next.text;
  assert.match(prompt, /Deliver now/);
  assert.doesNotMatch(prompt, /Retry later/);
  settleMessageDelivery(store, next.commandId);
  assert.equal(messageState(store, waiting.id).state, "queued");
  advance(15_000);
  const retry = beginMessageDelivery(store, "p", "owner");
  assert.match(retry.text, /Retry later/);
});

test("0349: an undelivered notice survives restart and clears only after adoption", (t) => {
  const f = fixture(t);
  let { store } = f;
  const send = (body) => executeCommand(store, f.principal("author"), {
    command: "message", to: "owner", body,
  });
  const missed = send("Synthetic missed report");
  for (let i = 0; i < 3; i++) {
    const begun = beginMessageDelivery(store, "p", "owner");
    failMessageDelivery(store, begun.commandId, { cause: "Expected a value with a length of at most 120000" });
    f.advance(300_000);
  }
  assert.equal(messageState(store, missed.id).state, "bounced");
  assert.match(store.get(`turnless-message-bounce:${missed.id}`).body, /turn was too long for the agent to accept/);
  store = f.restart();
  send("Next wake");
  const first = beginMessageDelivery(store, "p", "owner");
  assert.match(first.text, /couldn't deliver[\s\S]*Synthetic missed report/);
  store = f.restart();
  assert.ok(pendingMessageDeliveries(store, "p").some((row) => row.commandId === first.commandId));
  failMessageDelivery(store, first.commandId, { cause: "restart", counts: false });
  const retry = beginMessageDelivery(store, "p", "owner");
  assert.match(retry.text, /couldn't deliver[\s\S]*Synthetic missed report/);
  assert.match(retry.text, /Next wake/);
  settleMessageDelivery(store, retry.commandId);
  assert.deepEqual(pendingMessageDeliveries(store, "p"), [], "the adopted notice must leave no pending command");
  assert.equal(messageState(store, missed.id).state, "bounced");
  send("Later wake");
  const later = beginMessageDelivery(store, "p", "owner");
  assert.doesNotMatch(later.text, /Synthetic missed report/);
});

test("0349: a linked bounce tells the sender the plain cause", (t) => {
  const { store: local } = fixture(t);
  const { store: remote } = fixture(t);
  const { id } = sendLinkedMessage(local, remote, {
    link: "synthetic-link", to: "thread-owner",
    sender: { actor: "author", standIn: "link-author", projectId: "p", title: "Sender" },
    recipient: { actor: "owner", standIn: "link-owner", projectId: "p", title: "Recipient" },
  }, { to: "thread-owner", title: "Linked report", body: "Synthetic linked report" });
  bounceMessage(remote, id, "Expected a value with a length of at most 120000");
  assert.ok(relayLinkBounce(local, id, linkBounceCause(remote, id)));
  const bounce = local.get(`turnless-message-bounce:${id}`).body;
  assert.match(bounce, /Linked report.*the turn was too long for the agent to accept/);
  assert.doesNotMatch(bounce, /Expected a value/);
});

test("an accepted delivery with a pre-update command settles after restart", (t) => {
  const { store, principal, restart } = fixture(t);
  const sent = executeCommand(store, principal("author"), {
    command: "message", to: "owner", body: "Old command",
  });
  // A delivery written by the old app has no notice receipt or packed-prompt data.
  store.db.prepare(`UPDATE turnless_message_deliveries SET state='delivered',command_id=?,
    started_at=?,delivery_attempt=1 WHERE message_id=?`).run("old-command", store.now(), sent.id);
  const reopened = restart();
  assert.equal(pendingMessageDeliveries(reopened, "p")[0].commandId, "old-command");
  settleMessageDelivery(reopened, "old-command");
  assert.equal(pendingMessageDeliveries(reopened, "p").length, 0);
  assert.equal(reopened.db.prepare("SELECT read_revision FROM message_recipients WHERE message_id=? AND recipient_id=?")
    .get(sent.id, "owner").read_revision, 1);
});

const messageState = (store, id) =>
  store.db.prepare("SELECT * FROM turnless_message_deliveries WHERE message_id=?").get(id);

test("a seat that keeps parking one task cannot starve its other assignments", (t) => {
  const { store, principal, assign, deliver } = fixture(t);
  assign();
  for (let i = 0; i < 4; i++) {
    deliver("owner", `turn-${i}`);
    disposeTask(
      store,
      { ...principal("owner"), nativeTurnId: `turn-${i}` },
      {
        id: "task",
        key: `park-${i}`,
        expectedVersion: readTask(store, principal("owner"), "task").version,
        disposition: "continuing",
        nextAction: "Idle",
      },
    );
  }
  // The fourth quick park is spaced out, and other work goes meanwhile.
  assert.ok(store.db.prepare("SELECT retry_at FROM turnless_tasks WHERE id='task'").get().retry_at);
  assign("scheduled");
  assert.deepEqual(
    nextDeliveries(store, "p").map((delivery) => delivery.taskId),
    ["scheduled"],
  );
});

for (const named of [true, false]) {
  test(`a threaded reply ${named ? "with" : "without"} to wakes the idle parent author and is read on settle`, (t) => {
    const { store, principal } = fixture(t);
    const ask = executeCommand(store, principal("author"), {
      command: "message",
      to: "owner",
      body: "Please check the build",
    });
    const askTurn = beginMessageDelivery(store, "p", "owner");
    settleMessageDelivery(store, askTurn.commandId);
    assert.deepEqual(nextMessageDeliveries(store, "p"), [], "the author is idle");
    const reply = executeCommand(store, principal("owner"), {
      command: "message",
      ...(named ? { to: "thread-author" } : {}),
      parentId: ask.id,
      body: "Build checked",
    });
    assert.equal(reply.delivery, "queued");
    assert.deepEqual(
      nextMessageDeliveries(store, "p").map((row) => ({ ...row })),
      [{ owner: "author", threadId: "thread-author" }],
    );
    const wake = beginMessageDelivery(store, "p", "author", null, { messageOnly: true });
    const prompt = wake.text;
    assert.match(prompt, new RegExp(reply.id));
    assert.match(prompt, /send the result to its sender with message and parentId/);
    const readRevision = (id, recipient) =>
      store.db
        .prepare("SELECT read_revision FROM message_recipients WHERE message_id=? AND recipient_id=?")
        .get(id, recipient).read_revision;
    assert.equal(readRevision(reply.id, "author"), 0, "unread until the turn holds it");
    settleMessageDelivery(store, wake.commandId);
    assert.equal(readRevision(reply.id, "author"), 1);
    assert.equal(readRevision(ask.id, "owner"), 1);
  });
}


test("0349 review: a task carrying only a missed notice is pending until adoption", (t) => {
  const { store, principal, assign, restart } = fixture(t);
  const missed = executeCommand(store, principal("author"), {
    command: "message", to: "owner", body: "Earlier report",
  });
  bounceMessage(store, missed.id, "the provider could not start");
  assign();
  const task = beginDelivery(store, nextDeliveries(store, "p")[0].eventId);
  const batch = beginMessageDelivery(store, "p", "owner", task.commandId);
  assert.match(batch.text, /couldn't deliver[\s\S]*Earlier report/);
  const reopened = restart();
  assert.deepEqual(pendingMessageDeliveries(reopened, "p").map((row) => row.commandId), [task.commandId]);
  settleMessageDelivery(reopened, task.commandId);
  assert.deepEqual(pendingMessageDeliveries(reopened, "p"), []);
});

test("0349 review: notices leave room for the next wake and any excess remains pending", (t) => {
  const { store, principal } = fixture(t);
  for (let i = 0; i < 10; i++) {
    const missed = executeCommand(store, principal("author"), {
      command: "message", to: "owner", title: `Earlier report ${i}`, body: `Missed detail ${i}`,
    });
    bounceMessage(store, missed.id, "the provider could not start");
  }
  const body = "Full next wake " + "w".repeat(600) + " end of next wake";
  executeCommand(store, principal("author"), { command: "message", to: "owner", body });
  const batch = beginMessageDelivery(store, "p", "owner", null, { room: 1400 });
  assert.ok(batch.text.includes(body), "a missed notice must not shorten a wake that fits");
  assert.match(batch.text, /Earlier report 0/);
  assert.doesNotMatch(batch.text, /Earlier report 9/);
  settleMessageDelivery(store, batch.commandId);
  executeCommand(store, principal("author"), { command: "message", to: "owner", body: "Following wake" });
  const later = beginMessageDelivery(store, "p", "owner");
  assert.match(later.text, /Earlier report 9/);
  assert.doesNotMatch(later.text, /Earlier report 0/);
});
