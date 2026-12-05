// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { executeCommand } from "../modules/coordination/commands.mjs";
import { taskView } from "../modules/board/task-view.mjs";
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
const { test } = NodeTest;
const assert = NodeAssert;
const { mkdtempSync, rmSync } = NodeFS;
const { tmpdir } = NodeOS;
const { join } = NodePath;
import { BoardStore, openExistingBoardStore } from "@turnless/board-engine";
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
  cancelTask,
  taskEventEligibility,
  createTodo,
  transferSeatTasks,
  releaseArchivedMessageWaits,
  releaseStaleTaskWaits,
} from "../modules/coordination/tasks.mjs";
import { installWorkSchema } from "../modules/coordination/work-schema.mjs";
import { sendMessage } from "../modules/coordination/messages.mjs";
import { installRosterSchema } from "../modules/coordination/roster.mjs";
import { boardDecisions, installDecisionSchema } from "../modules/coordination/records.mjs";
import {
  beginDelivery,
  bindDeliveryTurn,
  deliveryPrompt,
} from "../modules/coordination/delivery.mjs";
const claimEvent = (store, eventId) => beginDelivery(store, eventId) !== null;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "turnless-tasks-")),
    database = join(dir, "board.sqlite");
  const store = new BoardStore({ path: database });
  store.register(["author", "owner", "outsider"].map((id) => ({ id, title: id })));
  installCoordinationSource(store);
  installTaskSchema(store);
  setTaskProjectEnabled(store, "p", true);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true });
  });
  const principal = (actor) => ({ actor, projectId: "p", memberIds: ["author", "owner"] });
  const assign = () =>
    assignTask(store, principal("author"), {
      key: "assign",
      id: "task",
      owner: "owner",
      title: "Inspect artifact",
      body: "Return the verified result",
    });
  const start = (version) => {
    const eventId = `task:task:${version}`,
      nativeTurnId = `native-${version}`;
    assert.equal(claimEvent(store, eventId), true);
    assert.equal(claimEvent(store, eventId), false);
    assert.equal(bindDeliveryTurn(store, eventId, nativeTurnId), true);
    assert.equal(bindDeliveryTurn(store, eventId, nativeTurnId), false);
  };
  return { store, database, principal, assign, start };
}

test("explicit child wait releases same parent once after all results, including restart and completion-before-wait", (t) => {
  const { store, principal, assign, start, database } = fixture(t);
  assign();
  start(1);
  const pickup = (id) => {
    const eventId = `task:${id}:1`;
    assert.equal(claimEvent(store, eventId), true);
    bindDeliveryTurn(store, eventId, id);
  };
  for (const id of ["child1", "child2"]) {
    assignTask(store, principal("owner"), {
      id,
      key: id,
      owner: "author",
      parentId: "task",
      title: id,
      body: "Bounded work",
    });
    if (id === "child1") pickup(id);
    else assert.equal(claimEvent(store, `task:${id}:1`), false);
  }
  const wait = {
    id: "task",
    key: "wait-children",
    expectedVersion: 1,
    disposition: "waiting",
    waitForChildren: true,
    nextAction: "Verify both child results",
  };
  assert.equal(disposeTask(store, principal("owner"), wait).state, "waiting");
  assert.equal(
    store.db.prepare("SELECT count(*) n FROM turnless_task_events WHERE task_id='task'").get().n,
    1,
  );
  const finish = (id) => ({
    id,
    key: `done-${id}`,
    expectedVersion: 1,
    disposition: "done",
    result: `${id} verified`,
  });
  disposeTask(store, principal("author"), finish("child1"));
  pickup("child2");
  assert.equal(readTask(store, principal("owner"), "task").state, "waiting");
  // Fresh connection uses only persisted state, not an in-memory callback.
  const reopened = openExistingBoardStore({ path: database, readOnly: false });
  try {
    disposeTask(reopened, principal("author"), finish("child2"));
    disposeTask(reopened, principal("author"), finish("child2"));
  } finally {
    reopened.close();
  }
  const parent = readTask(store, principal("owner"), "task");
  assert.equal(parent.state, "queued");
  assert.equal(parent.version, 3);
  assert.equal(parent.result, null);
  assert.equal(
    store.db
      .prepare(
        "SELECT count(*) n FROM turnless_task_events WHERE task_id='task' AND reason='children-ready'",
      )
      .get().n,
    1,
  );
  start(3);
  // All children already complete: an explicit wait immediately queues verification.
  assert.equal(
    disposeTask(store, principal("owner"), { ...wait, key: "already-done", expectedVersion: 3 })
      .state,
    "queued",
  );
  assert.equal(readTask(store, principal("owner"), "task").version, 5);
  assert.equal(store.db.prepare("SELECT count(*) n FROM turnless_task_child_waits").get().n, 0);
});

test("a task can wait without a question for a named seat message", (t) => {
  const { store, principal, assign, start } = fixture(t);
  bindTaskMembers(store, "p", [
    { actor: "author", nativeThreadId: "author" },
    { actor: "owner", nativeThreadId: "owner" },
  ]);
  installRosterSchema(store);
  store.db
    .prepare("INSERT OR IGNORE INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',1)")
    .run("p", "author");
  store.db
    .prepare("INSERT OR IGNORE INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',1)")
    .run("p", "owner");
  assign();
  start(1);
  const waiting = disposeTask(store, principal("owner"), {
    id: "task",
    key: "wait-message",
    expectedVersion: 1,
    disposition: "waiting",
    waitForMessageFrom: "author",
    nextAction: "Review the release update.",
  });
  assert.equal(waiting.question, null);
  assert.deepEqual(waiting.waitingOn, {
    kind: "seat", id: "author", label: "author", since: waiting.updatedAt, stale: false,
  });
  assert.equal(readTask(store, principal("owner"), "task").waitForMessageFrom, "author");
  sendMessage(store, principal("author"), { to: "owner", body: "The build is live." });
  const resumed = readTask(store, principal("owner"), "task");
  assert.equal(resumed.state, "queued");
  assert.equal(resumed.waitForMessageFrom, null);
  assert.match(resumed.nextAction, /Received a message from author/);
  assert.equal(
    store.db
      .prepare(
        "SELECT count(*) AS n FROM turnless_task_events WHERE task_id='task' AND reason='message-ready'",
      )
      .get().n,
    1,
  );
});

test("a person wait that names a message wakes only on a reply to it", (t) => {
  const { store, principal, assign, start } = fixture(t);
  bindTaskMembers(store, "p", [
    { actor: "author", nativeThreadId: "author" },
    { actor: "owner", nativeThreadId: "owner" },
  ]);
  installRosterSchema(store);
  for (const id of ["author", "owner"])
    store.db
      .prepare("INSERT OR IGNORE INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',1)")
      .run("p", id);
  assign();
  start(1);
  const asked = sendMessage(store, principal("owner"), { to: "author", body: "Which build?" });
  assert.throws(
    () =>
      disposeTask(store, principal("owner"), {
        id: "task",
        key: "bad-id",
        expectedVersion: 1,
        outcome: "waiting",
        waitingOn: { person: "author", message: "turnless-message:missing" },
        then: "Use their build.",
      }),
    /must be a message on this Board/,
  );
  assert.throws(
    () =>
      disposeTask(store, principal("owner"), {
        id: "task",
        key: "both",
        expectedVersion: 1,
        outcome: "waiting",
        waitingOn: { person: "author", message: asked.id, question: "Which?" },
        then: "Use their build.",
      }),
    /a question or a message, not both/,
  );
  disposeTask(store, principal("owner"), {
    id: "task",
    key: "wait-reply",
    expectedVersion: 1,
    outcome: "waiting",
    waitingOn: { person: "author", message: asked.id },
    then: "Use their build.",
  });
  sendMessage(store, principal("author"), { to: "owner", body: "Unrelated news." });
  const other = sendMessage(store, principal("author"), { to: "owner", body: "Other thread." });
  sendMessage(store, principal("author"), { parentId: other.id, to: "owner", body: "More." });
  assert.equal(readTask(store, principal("owner"), "task").state, "waiting");
  // The wake names the sender by title.
  store.db.prepare("UPDATE recipients SET title='Release Author' WHERE id='author'").run();
  sendMessage(store, principal("author"), { parentId: asked.id, body: "Build 16." });
  const resumed = readTask(store, principal("owner"), "task");
  assert.equal(resumed.state, "queued");
  assert.match(resumed.nextAction, /Received a message from Release Author \(turnless-message:/);
});

test("archiving a named message dependency wakes the waiter with a stale-wait note", (t) => {
  const f = fixture(t);
  const { store, principal, assign, start } = f;
  bindTaskMembers(store, "p", [
    { actor: "author", nativeThreadId: "author" },
    { actor: "owner", nativeThreadId: "owner" },
  ]);
  installRosterSchema(store);
  for (const id of ["author", "owner"])
    store.db
      .prepare("INSERT OR IGNORE INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',1)")
      .run("p", id);
  assign();
  start(1);
  const waiting = disposeTask(store, principal("owner"), {
    key: "wait-for-archived-seat",
    id: "task",
    expectedVersion: 1,
    disposition: "waiting",
    waitForMessageFrom: "author",
    nextAction: "Review the requested update.",
  });
  assert.equal(waiting.waitingOn.stale, false);
  store.db.prepare("UPDATE turnless_agent_roster SET lifecycle='archived' WHERE project_id='p' AND native_thread_id='author'").run();
  assert.equal(readTask(store, principal("owner"), "task").waitingOn.stale, true);
  assert.equal(releaseArchivedMessageWaits(store, "p", ["author"]), 1);
  const resumed = readTask(store, principal("owner"), "task");
  assert.equal(resumed.state, "queued");
  assert.match(resumed.nextAction, /seat you were waiting on .* was archived/);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM turnless_task_events WHERE task_id='task' AND reason='wait-stale'").get().n, 1);
});

test("cancelling a waited-on task wakes its owner with a clear stale-wait note", (t) => {
  const { store, principal, assign, start } = fixture(t);
  assign();
  start(1);
  assignTask(store, principal("author"), {
    key: "assign-cancel-target",
    id: "cancel-target",
    owner: "owner",
    title: "Cancelled dependency",
    body: "Work that may be cancelled",
  });
  const waiting = disposeTask(store, principal("owner"), {
    key: "wait-cancel-target",
    id: "task",
    expectedVersion: 1,
    disposition: "waiting",
    waitForTask: "cancel-target",
    nextAction: "Review the dependency outcome.",
  });
  assert.equal(waiting.waitingOn.stale, false);
  cancelTask(store, principal("author"), {
    key: "cancel-target-now",
    id: "cancel-target",
    expectedVersion: 1,
    reason: "No longer needed",
  });
  const resumed = readTask(store, principal("owner"), "task");
  assert.equal(resumed.state, "queued");
  assert.equal(resumed.waitingOn, null);
  assert.match(resumed.nextAction, /The task you were waiting on .* was cancelled/);
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM turnless_task_events WHERE task_id='task' AND reason='wait-stale'").get().n,
    1,
  );
});

test("a cancelled child wakes a parent once, then waiting resumes until the remaining children finish", (t) => {
  const { store, principal, assign, start } = fixture(t);
  assign();
  start(1);
  for (const id of ["cancelled-child", "still-running-child"])
    assignTask(store, principal("owner"), {
      key: `assign-${id}`, id, owner: "author", parentId: "task",
      title: id, body: "Complete the delegated step.",
    });
  const waiting = disposeTask(store, principal("owner"), {
    key: "wait-for-children", id: "task", expectedVersion: 1,
    disposition: "waiting", waitForChildren: true,
    nextAction: "Review delegated results.",
  });
  assert.equal(waiting.waitingOn.kind, "children");
  cancelTask(store, principal("owner"), {
    key: "cancel-child", id: "cancelled-child", expectedVersion: 1,
    reason: "The step is no longer required.",
  });
  const resumed = readTask(store, principal("owner"), "task");
  assert.equal(resumed.state, "queued");
  assert.match(resumed.nextAction, /A task you were waiting on .* was cancelled/);

  start(resumed.version);
  const waitingAgain = disposeTask(store, principal("owner"), {
    key: "wait-for-remaining-child",
    id: "task",
    expectedVersion: resumed.version,
    disposition: "waiting",
    waitForChildren: true,
    nextAction: "Review the remaining child result.",
  });
  assert.equal(waitingAgain.state, "waiting");
  assert.equal(waitingAgain.version, resumed.version + 1);
  assert.equal(waitingAgain.nextAction, "Review the remaining child result.");
  // The cancel already woke the parent; the open child keeps the wait live.
  assert.equal(waitingAgain.waitingOn.stale, false);
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM turnless_task_events WHERE task_id='task' AND reason='children-ready'").get().n,
    1,
  );

  const childEvent = "task:still-running-child:1";
  assert.equal(claimEvent(store, childEvent), true);
  bindDeliveryTurn(store, childEvent, "still-running-child-turn");
  disposeTask(store, principal("author"), {
    key: "finish-remaining-child",
    id: "still-running-child",
    expectedVersion: 1,
    disposition: "done",
    result: "Remaining work completed.",
  });
  const finalWake = readTask(store, principal("owner"), "task");
  assert.equal(finalWake.state, "queued");
  assert.match(finalWake.nextAction, /All delegated task results are ready/);
  assert.doesNotMatch(finalWake.nextAction, /was cancelled/);
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM turnless_task_events WHERE task_id='task' AND reason='children-ready'").get().n,
    2,
  );
});

test("a task can wait without a question for a named task to finish", (t) => {
  const { store, principal, assign, start } = fixture(t);
  assign();
  start(1);
  assignTask(store, principal("author"), {
    key: "assign-target",
    id: "target-task",
    owner: "author",
    title: "Waited task",
    body: "Finish this work",
  });
  assert.equal(claimEvent(store, "task:target-task:1"), true);
  bindDeliveryTurn(store, "task:target-task:1", "target-turn");
  const waiting = disposeTask(store, principal("owner"), {
    id: "task",
    key: "wait-task",
    expectedVersion: 1,
    disposition: "waiting",
    waitForTask: "target-task",
    nextAction: "Review the completed task.",
  });
  assert.equal(waiting.question, null);
  assert.deepEqual(waiting.waitingOn, {
    kind: "task", id: "target-task", label: "Waited task", since: waiting.updatedAt, stale: false,
  });
  assert.deepEqual(readTask(store, principal("owner"), "task").waitingOn, waiting.waitingOn);
  disposeTask(store, principal("author"), {
    id: "target-task",
    key: "finish-target",
    expectedVersion: 1,
    disposition: "done",
    result: "Build passed.",
  });
  const resumed = readTask(store, principal("owner"), "task");
  assert.equal(resumed.state, "queued");
  assert.equal(resumed.waitForTask, null);
  assert.match(resumed.nextAction, /Task target-task finished/);
  assert.equal(
    store.db
      .prepare(
        "SELECT count(*) AS n FROM turnless_task_events WHERE task_id='task' AND reason='task-ready'",
      )
      .get().n,
    1,
  );
});

test("owner different from author: assignment, actual pickup, question, answer, same-task resume and atomic completion", (t) => {
  const f = fixture(t),
    { store, principal } = f;
  assert.equal(f.assign().state, "queued");
  assert.equal(store.db.prepare("SELECT count(*) n FROM jobs").get().n, 0);
  f.start(1);
  assert.equal(readTask(store, principal("owner"), "task").state, "working");
  const waiting = disposeTask(store, principal("owner"), {
    key: "block",
    id: "task",
    expectedVersion: 1,
    disposition: "waiting",
    question: "Which artifact is current?",
    answerer: "author",
  });
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.turnId, null);
  assert.equal(
    store.db.prepare("SELECT count(*) n FROM turnless_task_scratch_manifests").get().n,
    0,
  );
  const answer = {
    key: "answer",
    id: "task",
    expectedVersion: 2,
    questionId: waiting.question.id,
    answer: "Artifact v2",
  };
  const queued = answerTask(store, principal("author"), answer);
  assert.equal(queued.id, "task");
  assert.equal(queued.state, "queued");
  assert.deepEqual(answerTask(store, principal("author"), answer), queued);
  assert.throws(
    () => answerTask(store, principal("author"), { ...answer, key: "duplicate-new-key" }),
    /version conflict/,
  );
  assert.throws(
    () => answerTask(store, principal("author"), { ...answer, answer: "Changed answer" }),
    /conflicts/,
  );
  assert.equal(store.db.prepare("SELECT count(*) n FROM turnless_task_events").get().n, 3);
  f.start(3);
  const done = {
    key: "finish",
    id: "task",
    expectedVersion: 3,
    disposition: "done",
    result: "Verified artifact v2; checksum attached in existing conversation.",
  };
  assert.equal(disposeTask(store, principal("owner"), done).state, "done");
  const manifestMarker = store.db
    .prepare(
      "SELECT final_state,written_at FROM turnless_task_scratch_manifests WHERE task_id='task'",
    )
    .get();
  assert.equal(manifestMarker.final_state, "done");
  assert.equal(manifestMarker.written_at, null);
  assert.equal(store.get("task").requestStatus, "done");
  assert.equal(store.get("task").author, "author");
  assert.equal(store.get("task").revision, 1);
  assert.equal(
    store.db
      .prepare(
        "SELECT count(*) n FROM history WHERE kind='task-disposition' AND json_extract(payload,'$.disposition')='done'",
      )
      .get().n,
    1,
  );
  assert.equal(disposeTask(store, principal("owner"), done).state, "done");
  assert.equal(store.db.prepare("SELECT count(*) n FROM messages").get().n, 1);
  assert.equal(store.db.prepare("SELECT count(*) n FROM jobs").get().n, 0);
});

test("repeated answered questions without task progress block the bouncing task", (t) => {
  const f = fixture(t);
  f.store.register([{ id: "admin", title: "Roster Admin" }]);
  bindTaskMembers(f.store, "p", [
    { actor: "author", nativeThreadId: "author" },
    { actor: "owner", nativeThreadId: "owner" },
    { actor: "admin", nativeThreadId: "admin" },
  ]);
  installRosterSchema(f.store);
  for (const id of ["author", "owner", "admin"])
    f.store.db
      .prepare("INSERT OR IGNORE INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',1)")
      .run("p", id);
  f.assign();
  const ownerPrincipal = { ...f.principal("owner"), rosterAdministrators: ["admin"] };
  let version = 1;
  let waiting;
  for (let cycle = 1; cycle <= 4; cycle++) {
    f.start(version);
    waiting = disposeTask(f.store, ownerPrincipal, {
      key: `ask-without-progress-${cycle}`,
      id: "task",
      expectedVersion: version,
      disposition: "waiting",
      question: `Please clarify the same unchanged task (round ${cycle}).`,
      answerer: "author",
    });
    if (cycle < 4) {
      assert.equal(waiting.state, "waiting");
      const queued = answerTask(f.store, f.principal("author"), {
        key: `answer-without-progress-${cycle}`,
        id: "task",
        expectedVersion: waiting.version,
        questionId: waiting.question.id,
        answer: `Answer ${cycle}; no task artifact or decision changed.`,
      });
      version = queued.version;
    }
  }
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.question.blocked.category, "loop");
  assert.match(waiting.question.blocked.cause, /^loop:task-question-answer:4/);
  assert.match(waiting.question.text, /4 answered questions/);
  assert.equal(f.store.get("task").requestStatus, "blocked");

  const retry = answerTask(f.store, f.principal("author"), {
    key: "retry-question-loop",
    id: "task",
    expectedVersion: waiting.version,
    questionId: waiting.question.id,
    answer: "Retry; continue with a fresh allowance.",
  });
  f.start(retry.version);
  const nextQuestion = disposeTask(f.store, f.principal("owner"), {
    key: "ask-after-retry",
    id: "task",
    expectedVersion: retry.version,
    disposition: "waiting",
    question: "A new question after an explicit retry.",
    answerer: "author",
  });
  assert.equal(nextQuestion.state, "waiting");
  assert.equal(nextQuestion.question.blocked, undefined);
});

test("cancellation records a forward-only manifest marker", (t) => {
  const { store, principal, assign } = fixture(t);
  assign();
  const cancelled = cancelTask(store, principal("author"), {
    key: "cancel",
    id: "task",
    expectedVersion: 1,
    reason: "No longer needed",
  });
  assert.equal(cancelled.state, "done");
  const manifestMarker = store.db
    .prepare(
      "SELECT final_state,written_at FROM turnless_task_scratch_manifests WHERE task_id='task'",
    )
    .get();
  assert.equal(manifestMarker.final_state, "cancelled");
  assert.equal(manifestMarker.written_at, null);
});

test("a loop block with no distinct assigner routes to the owner’s manager, not a human", (t) => {
  const f = fixture(t);
  f.store.register([{ id: "manager", title: "Turnless Owner" }]);
  bindTaskMembers(f.store, "p", [
    { actor: "author", nativeThreadId: "author" },
    { actor: "owner", nativeThreadId: "owner" },
    { actor: "manager", nativeThreadId: "manager" },
  ]);
  installRosterSchema(f.store);
  f.store.db.prepare("UPDATE turnless_agent_roster SET reports_to='manager' WHERE project_id='p' AND native_thread_id='owner'").run();
  f.assign();
  f.store.db.prepare("UPDATE messages SET author='owner' WHERE id='task'").run();
  let result;
  for (let version = 1; version <= 9; version++) {
    f.start(version);
    result = disposeTask(f.store, f.principal("owner"), {
      key: `continue-${version}`, id: "task", expectedVersion: version,
      disposition: "continuing", nextAction: "Continue the assigned work",
    });
    if (version < 9) assert.equal(result.state, "queued");
  }
  assert.equal(result.state, "waiting");
  assert.equal(result.question.blocked.category, "loop");
  assert.match(result.question.blocked.cause, /^loop:task:/);
  assert.match(result.question.blocked.cause, /identical continuing parks without progress/);
  assert.equal(result.question.answerer, "manager");
  assert.equal(f.store.get("task").requestStatus, "blocked");
  assert.equal(f.store.db.prepare("SELECT owner FROM turnless_task_events WHERE task_id='task' AND reason='question'").get().owner, "manager");
});

test("a loop block falls back to an active roster administrator when the owner has no manager", (t) => {
  const f = fixture(t);
  f.store.register([{ id: "admin", title: "Roster Admin" }]);
  bindTaskMembers(f.store, "p", [
    { actor: "author", nativeThreadId: "author" },
    { actor: "owner", nativeThreadId: "owner" },
    { actor: "admin", nativeThreadId: "admin" },
  ]);
  installRosterSchema(f.store);
  f.assign();
  f.store.db.prepare("UPDATE messages SET author='owner' WHERE id='task'").run();
  let result;
  for (let version = 1; version <= 9; version++) {
    f.start(version);
    result = disposeTask(f.store, { ...f.principal("owner"), rosterAdministrators: ["admin"] }, {
      key: `continue-${version}`, id: "task", expectedVersion: version,
      disposition: "continuing", nextAction: "Continue the assigned work",
    });
  }
  assert.equal(result.question.answerer, "admin");
  assert.equal(f.store.get("task").requestStatus, "blocked");
});

test("a loop block with no manager or configured administrator never asks the human", (t) => {
  const f = fixture(t);
  f.assign();
  f.store.db.prepare("UPDATE messages SET author='owner' WHERE id='task'").run();
  let result;
  for (let version = 1; version <= 9; version++) {
    f.start(version);
    result = disposeTask(f.store, f.principal("owner"), {
      key: `continue-${version}`, id: "task", expectedVersion: version,
      disposition: "continuing", nextAction: "Continue the assigned work",
    });
  }
  assert.equal(result.question.answerer, null);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM turnless_task_events WHERE task_id='task' AND reason='question'").get().n, 0);
  assert.equal(f.store.get("task").requestStatus, "blocked");
});

test("nine identical continuing parks without recorded progress block the task as a loop", (t) => {
  const f = fixture(t);
  f.assign();
  let result;
  for (let version = 1; version <= 9; version++) {
    f.start(version);
    result = disposeTask(f.store, f.principal("owner"), {
      key: `continue-identical-${version}`, id: "task", expectedVersion: version,
      disposition: "continuing", nextAction: "Continue the assigned work",
    });
  }
  assert.equal(result.state, "waiting");
  assert.equal(result.question.blocked.category, "loop");
  assert.match(result.question.blocked.cause, /identical continuing parks without progress/);
  assert.equal(f.store.get("task").requestStatus, "blocked");
});

test("unrelated owner messages between identical parks do not reset the task loop guard", (t) => {
  const f = fixture(t);
  bindTaskMembers(f.store, "p", [
    { actor: "author", nativeThreadId: "author" },
    { actor: "owner", nativeThreadId: "owner" },
  ]);
  installRosterSchema(f.store);
  f.store.db
    .prepare("INSERT OR IGNORE INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',1)")
    .run("p", "author");
  f.store.db
    .prepare("INSERT OR IGNORE INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',1)")
    .run("p", "owner");
  f.assign();
  let result;
  for (let version = 1; version <= 9; version++) {
    if (version > 1)
      sendMessage(f.store, f.principal("owner"), {
        id: `unrelated-${version}`,
        to: "author",
        body: `Unrelated project note ${version}`,
      });
    f.start(version);
    result = disposeTask(f.store, f.principal("owner"), {
      key: `continue-with-unrelated-message-${version}`,
      id: "task",
      expectedVersion: version,
      disposition: "continuing",
      nextAction: "Continue the assigned work",
    });
    if (version < 9) assert.equal(result.state, "queued");
  }
  assert.equal(result.state, "waiting");
  assert.equal(result.question.blocked.category, "loop");
  assert.match(result.question.blocked.cause, /identical continuing parks without progress/);
  assert.equal(f.store.get("task").requestStatus, "blocked");
});

test("a progressing multi-step task can continue for twelve parks", (t) => {
  const f = fixture(t);
  f.assign();
  let result;
  for (let version = 1; version <= 12; version++) {
    f.start(version);
    result = disposeTask(f.store, f.principal("owner"), {
      key: `continue-progress-${version}`, id: "task", expectedVersion: version,
      disposition: "continuing", nextAction: "Continue the assigned work",
      progressCommits: [String(version).padStart(40, "0")],
    });
    assert.equal(result.state, "queued");
  }
  assert.equal(readTask(f.store, f.principal("owner"), "task").state, "queued");
});

test("a new message or child result resets the stalled-park count", (t) => {
  const f = fixture(t);
  bindTaskMembers(f.store, "p", [
    { actor: "author", nativeThreadId: "author" },
    { actor: "owner", nativeThreadId: "owner" },
  ]);
  installRosterSchema(f.store);
  f.store.db
    .prepare("INSERT OR IGNORE INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',1)")
    .run("p", "author");
  f.store.db
    .prepare("INSERT OR IGNORE INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',1)")
    .run("p", "owner");
  f.assign();
  const park = (version) => {
    f.start(version);
    return disposeTask(f.store, f.principal("owner"), {
      key: `park-with-progress-${version}`, id: "task", expectedVersion: version,
      disposition: "continuing", nextAction: "Continue the assigned work",
    });
  };
  assert.equal(park(1).state, "queued");
  assert.equal(park(2).state, "queued");
  assert.equal(JSON.parse(f.store.db.prepare("SELECT payload FROM history WHERE message_id='task' AND kind='task-disposition' ORDER BY rowid DESC LIMIT 1").get().payload).stalledParks, 1);
  sendMessage(f.store, f.principal("author"), {
    id: "task-progress-note", parentId: "task", to: "owner",
    body: "A task-linked update arrived between parks",
  });
  assert.equal(park(3).state, "queued");
  assert.equal(JSON.parse(f.store.db.prepare("SELECT payload FROM history WHERE message_id='task' AND kind='task-disposition' ORDER BY rowid DESC LIMIT 1").get().payload).stalledParks, 0);
  assignTask(f.store, f.principal("owner"), { key: "assign-completed-child", id: "completed-child", owner: "author", parentId: "task", title: "Completed progress step", body: "Record a verified result" });
  assert.equal(disposeTask(f.store, f.principal("author"), { key: "finish-completed-child", id: "completed-child", expectedVersion: 1, disposition: "done", result: "Verified progress step" }).state, "done");
  assert.equal(park(4).state, "queued");
  assert.equal(JSON.parse(f.store.db.prepare("SELECT payload FROM history WHERE message_id='task' AND kind='task-disposition' ORDER BY rowid DESC LIMIT 1").get().payload).stalledParks, 0);
});

test("wrong owner/answerer, stale transitions and incomplete dispositions leave no partial state", (t) => {
  const f = fixture(t);
  f.assign();
  f.start(1);
  const done = {
    key: "finish",
    id: "task",
    expectedVersion: 1,
    disposition: "done",
    result: "Result",
  };
  assert.throws(() => disposeTask(f.store, f.principal("outsider"), done), /assigned owner/);
  assert.throws(
    () => disposeTask(f.store, f.principal("owner"), { ...done, result: "" }),
    /result/,
  );
  assert.equal(readTask(f.store, f.principal("owner"), "task").state, "working");
  assert.equal(f.store.get("task").requestStatus, "in_progress");
  const waiting = disposeTask(f.store, f.principal("owner"), {
    key: "block",
    id: "task",
    expectedVersion: 1,
    disposition: "waiting",
    question: "Which artifact?",
    answerer: "author",
  });
  assert.throws(
    () =>
      answerTask(f.store, f.principal("owner"), {
        key: "answer",
        id: "task",
        expectedVersion: 2,
        questionId: waiting.question.id,
        answer: "v1",
      }),
    /answerer/,
  );
  assert.throws(
    () => readTask(f.store, { ...f.principal("owner"), projectId: "other" }, "task"),
    /outside/,
  );
  assert.throws(
    () =>
      assignTask(f.store, f.principal("author"), {
        key: "foreign",
        id: "foreign",
        owner: "outsider",
        title: "x",
        body: "x",
      }),
    /outside/,
  );
});

test("task owner can return a dependency to the original assigner outside its membership snapshot", (t) => {
  const f = fixture(t);
  f.assign();
  f.start(1);
  setTaskProjectEnabled(f.store, "p-source", true);
  setTaskProjectEnabled(f.store, "p-owner", true);
  f.store.db.prepare("UPDATE turnless_tasks SET project_id='p-owner' WHERE id='task'").run();
  bindTaskMembers(f.store, "p-source", [{ actor: "author", nativeThreadId: "author-thread" }]);
  const ownerPrincipal = {
    actor: "owner",
    projectId: "p-owner",
    memberIds: ["owner"],
    memberProjects: [],
  };
  assert.throws(
    () =>
      disposeTask(f.store, ownerPrincipal, {
        key: "ask-outsider",
        id: "task",
        expectedVersion: 1,
        disposition: "waiting",
        question: "Send this to an unrelated seat.",
        answerer: "outsider",
      }),
    /Owner\/answerer outside current project/,
  );
  const waiting = disposeTask(f.store, ownerPrincipal, {
    key: "ask-assigner",
    id: "task",
    expectedVersion: 1,
    disposition: "waiting",
    question: "Please confirm the dependency.",
    answerer: "author",
  });
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.question.answerer, "author");
  assert.equal(waiting.question.answererProject, "p-source");
});

test("a blocker delivers to its answerer without marking the waiting owner as working", (t) => {
  const f = fixture(t);
  f.assign();
  f.start(1);
  const waiting = disposeTask(f.store, f.principal("owner"), {
    key: "ask",
    id: "task",
    expectedVersion: 1,
    disposition: "waiting",
    question: "Which artifact?",
    answerer: "author",
  });
  const begun = beginDelivery(f.store, "task:task:2");
  assert.equal(begun?.reason, "question");
  assert.match(deliveryPrompt(f.store, "task:task:2"), /Which artifact\?/);
  assert.equal(readTask(f.store, f.principal("owner"), "task").state, "waiting");
  assert.equal(beginDelivery(f.store, "task:task:2"), null);
  answerTask(f.store, f.principal("author"), {
    key: "answer",
    id: "task",
    expectedVersion: 2,
    questionId: waiting.question.id,
    answer: "The signed build",
  });
  assert.equal(readTask(f.store, f.principal("owner"), "task").state, "queued");
});

test("current assignment continuation precedes older queued unrelated work and survives reopen", (t) => {
  const f = fixture(t);
  f.assign();
  f.start(1);
  assignTask(f.store, f.principal("author"), {
    id: "other",
    key: "other",
    owner: "owner",
    title: "Other",
    body: "Later",
  });
  disposeTask(f.store, f.principal("owner"), {
    id: "task",
    key: "continue",
    expectedVersion: 1,
    disposition: "continuing",
    nextAction: "Finish verification",
  });
  const reopened = openExistingBoardStore({ path: f.database, readOnly: false });
  try {
    assert.equal(taskEventEligibility(reopened.db, "task:other:1").taskId, "task");
    assert.equal(claimEvent(reopened, "task:other:1"), false);
  } finally {
    reopened.close();
  }
  f.start(2);
  disposeTask(f.store, f.principal("owner"), {
    id: "task",
    key: "finish",
    expectedVersion: 2,
    disposition: "done",
    result: "Verified",
  });
  assert.equal(claimEvent(f.store, "task:other:1"), true);
});

test("concrete dependency yields owner, while a begun delivery retains its place", (t) => {
  const f = fixture(t);
  f.assign();
  f.start(1);
  assignTask(f.store, f.principal("author"), {
    id: "other",
    key: "other",
    owner: "owner",
    title: "Other",
    body: "Independent",
  });
  disposeTask(f.store, f.principal("owner"), {
    id: "task",
    key: "wait",
    expectedVersion: 1,
    disposition: "waiting",
    question: "Need exact artifact",
    answerer: "author",
  });
  assert.equal(claimEvent(f.store, "task:other:1"), true);
  assignTask(f.store, f.principal("author"), {
    id: "third",
    key: "third",
    owner: "owner",
    title: "Third",
    body: "Independent",
  });
  assert.equal(claimEvent(f.store, "task:third:1"), false);
  assert.equal(taskEventEligibility(f.store.db, "task:third:1").taskId, "other");
  assert.equal(claimEvent(f.store, "task:task:2"), true); // answerer remains able to help
});

test("a question the owner asked itself doesn't hold its later work back", (t) => {
  const f = fixture(t);
  f.assign();
  f.start(1);
  assignTask(f.store, f.principal("author"), {
    id: "other",
    key: "other",
    owner: "owner",
    title: "Other",
    body: "Independent",
  });
  disposeTask(f.store, f.principal("owner"), {
    id: "task",
    key: "wait-self",
    expectedVersion: 1,
    disposition: "waiting",
    question: "Did the account inventory finish?",
    answerer: "owner",
  });
  // Asking oneself queues no question event, so nothing would ever deliver it.
  assert.equal(
    f.store.db
      .prepare("SELECT count(*) n FROM turnless_task_events WHERE task_id='task' AND version=2")
      .get().n,
    0,
  );
  assert.deepEqual(taskEventEligibility(f.store.db, "task:other:1"), { eligible: true });
  assert.equal(claimEvent(f.store, "task:other:1"), true);
});

test("a question handed to its own owner keeps its place while it is on its way", (t) => {
  const f = fixture(t);
  f.assign();
  f.start(1);
  assignTask(f.store, f.principal("author"), {
    id: "other",
    key: "other",
    owner: "owner",
    title: "Other",
    body: "Independent",
  });
  disposeTask(f.store, f.principal("owner"), {
    id: "task",
    key: "wait-author",
    expectedVersion: 1,
    disposition: "waiting",
    question: "Which artifact?",
    answerer: "author",
  });
  // The author's seat retires and the owner inherits the question.
  transferSeatTasks(
    f.store,
    f.principal("author"),
    ["author"],
    { actor: "owner", projectId: "p" },
    "handoff",
  );
  assert.equal(readTask(f.store, f.principal("owner"), "task").question.answerer, "owner");
  assert.equal(taskEventEligibility(f.store.db, "task:other:1").taskId, "task");
  assert.equal(claimEvent(f.store, "task:task:3"), true);
  assert.equal(claimEvent(f.store, "task:other:1"), false);
});

test("non-admin inboxes list only questions addressed to the agent; explicit human delegation keeps attribution", (t) => {
  const { store, principal, assign, start } = fixture(t);
  assign();
  start(1);
  const wait = disposeTask(store, principal("owner"), {
    id: "task",
    key: "wait-human",
    expectedVersion: 1,
    disposition: "waiting",
    question: "Which adapter should we use?",
    answerer: "human",
  });
  // Blocked escalations use the same waiting/human representation, and one escalated
  // from an agent in another project may still carry that project.
  store.db.prepare("UPDATE turnless_tasks SET question=? WHERE id='task'").run(
    JSON.stringify({
      ...wait.question,
      blocked: { cause: "Retry limit" },
      answererProject: "elsewhere",
    }),
  );
  const delegate = {
    ...principal("author"),
    nativeThreadId: "native-author",
    inboxDelegates: ["native-author"],
  };
  const input = {
    id: "task",
    key: "answer-human",
    expectedVersion: wait.version,
    questionId: wait.question.id,
    answer: "Use the existing adapter",
  };
  assert.throws(
    () => answerTask(store, principal("outsider"), input),
    /Not the requested answerer/,
  );
  assert.throws(
    () => answerTask(store, { ...delegate, inboxDelegates: [] }, input),
    /Not the requested answerer/,
  );
  const inbox = executeCommand(store, delegate, { command: "inbox" });
  assert.deepEqual(inbox, []);
  assert.deepEqual(executeCommand(store, principal("outsider"), { command: "inbox" }), []);
  assert.deepEqual(
    executeCommand(store, { ...delegate, inboxDelegates: [] }, { command: "inbox" }),
    [],
  );
  const answered = answerTask(store, delegate, input);
  assert.throws(
    () => answerTask(store, { ...delegate, inboxDelegates: [] }, input),
    /Not the requested answerer/,
  );
  assert.equal(answered.state, "queued");
  assert.equal(answered.lastAnswer, input.answer);
  assert.deepEqual(answered.lastAnswerBy, {
    actor: "author",
    nativeThreadId: "native-author",
    title: "author",
    for: "human",
  });
  const payload = JSON.parse(
    store.db
      .prepare("SELECT payload FROM history WHERE message_id='task' AND kind='task-answer'")
      .get().payload,
  );
  assert.equal(payload.actor, "author");
  assert.deepEqual(payload.answeredBy, answered.lastAnswerBy);
  assert.deepEqual(taskView(store, "task").task.lastAnswerBy, answered.lastAnswerBy);
  assert.deepEqual(readTask(store, delegate, "task").lastAnswerBy, answered.lastAnswerBy);
  assert.deepEqual(executeCommand(store, delegate, { command: "inbox" }), []);
  start(answered.version);
  const next = disposeTask(store, principal("owner"), {
    id: "task",
    key: "wait-again",
    expectedVersion: answered.version,
    disposition: "waiting",
    question: "Another question",
    answerer: "human",
  });
  assert.throws(
    () =>
      answerTask(
        store,
        { ...delegate, inboxDelegates: [] },
        { ...input, key: "removed", expectedVersion: next.version, questionId: next.question.id },
      ),
    /Not the requested answerer/,
  );
  assert.equal(
    answerHumanTask(store, "p", {
      ...input,
      key: "userFixture",
      expectedVersion: next.version,
      questionId: next.question.id,
    }).state,
    "queued",
  );
});

test("a roster administrator records Alex's exact answer with visible attribution and resumes the owner", (t) => {
  const { store, principal, assign, start } = fixture(t);
  assign();
  start(1);
  const waiting = disposeTask(store, principal("owner"), {
    id: "task",
    key: "wait-human-admin",
    expectedVersion: 1,
    disposition: "waiting",
    question: "Approve the Expo release?",
    answerer: "human",
  });
  const answer = "  Approved as discussed.  ";
  const admin = {
    ...principal("author"),
    nativeThreadId: "native-operator",
    rosterAdministrators: ["native-operator"],
    rosterThreads: [{ id: "native-operator", title: "Operator" }],
  };
  assert.throws(
    () => answerTask(store, principal("outsider"), {
      id: "task",
      key: "non-admin-human-answer",
      expectedVersion: waiting.version,
      questionId: waiting.question.id,
      answer,
    }),
    /Not the requested answerer/,
  );
  const answered = answerTask(store, admin, {
    id: "task",
    key: "admin-human-answer",
    expectedVersion: waiting.version,
    questionId: waiting.question.id,
    answer,
  });
  assert.equal(answered.state, "queued");
  assert.equal(answered.lastAnswer, answer, "the answer text is stored verbatim");
  assert.equal(answered.lastAnswerBy.title, "Human via Operator");
  assert.equal(answered.lastAnswerBy.for, "human");
  assert.equal(taskView(store, "task").task.lastAnswerBy.title, "Human via Operator");

  const eventId = `task:task:${answered.version}`;
  assert.equal(beginDelivery(store, eventId).reason, "answered");
  const prompt = deliveryPrompt(store, eventId);
  assert.ok(prompt.includes(`Answer from Human via Operator: ${answer}`));
});

test("to-dos for the user: dispose fields, todo.create, and the user-only items skip delegates", (t) => {
  const { store, principal, assign, start } = fixture(t);
  assign();
  start(1);
  assert.throws(
    () =>
      disposeTask(store, principal("owner"), {
        id: "task",
        key: "bad-kind",
        expectedVersion: 1,
        disposition: "waiting",
        question: "Rotate the key?",
        answerer: "author",
        kind: "action",
      }),
    /answerer human/,
  );
  const wait = disposeTask(store, principal("owner"), {
    id: "task",
    key: "wait-action",
    expectedVersion: 1,
    disposition: "waiting",
    question: "Tick the CAPTCHA on the ActAs sign-in page",
    answerer: "human",
    kind: "action",
    where: "Turnless Dev → ActAs tab",
    why: "Sign-in can't finish without it",
    userOnly: true,
  });
  assert.deepEqual(
    {
      kind: wait.question.kind,
      where: wait.question.where,
      why: wait.question.why,
      userOnly: wait.question.userOnly,
    },
    {
      kind: "action",
      where: "Turnless Dev → ActAs tab",
      why: "Sign-in can't finish without it",
      userOnly: true,
    },
  );
  const delegate = {
    ...principal("author"),
    nativeThreadId: "native-author",
    inboxDelegates: ["native-author"],
  };
  // the user-only: delegates neither see nor answer it; the user can.
  assert.deepEqual(executeCommand(store, delegate, { command: "inbox" }), []);
  const answer = {
    id: "task",
    key: "delegate-answer",
    expectedVersion: wait.version,
    questionId: wait.question.id,
    answer: "Done",
  };
  assert.throws(() => answerTask(store, delegate, answer), /Only the user/);
  assert.equal(answerHumanTask(store, "p", { ...answer, key: "userFixture" }).state, "queued");

  const todo = executeCommand(store, principal("author"), {
    command: "todo.create",
    key: "todo-1",
    id: "todo-1",
    title: "Approve the Northwind price",
    ask: "Charge $12/month for Northwind?",
    recommendation: "Yes, $12/month",
    why: "Launch page needs a price by Oct 12",
  });
  assert.equal(todo.state, "waiting");
  assert.equal(todo.owner, "author");
  assert.deepEqual(todo.question, {
    id: "question:todo-1:1",
    text: "Charge $12/month for Northwind?",
    answerer: "human",
    kind: "decision",
    recommendation: "Yes, $12/month",
    why: "Launch page needs a price by Oct 12",
  });
  // An identical retry returns the same to-do.
  assert.deepEqual(
    executeCommand(store, principal("author"), {
      command: "todo.create",
      key: "todo-1",
      id: "todo-1",
      title: "Approve the Northwind price",
      ask: "Charge $12/month for Northwind?",
      recommendation: "Yes, $12/month",
      why: "Launch page needs a price by Oct 12",
    }),
    todo,
  );
  assert.deepEqual(executeCommand(store, delegate, { command: "inbox" }), []);
  const answered = answerTask(store, delegate, {
    id: "todo-1",
    key: "approve",
    expectedVersion: todo.version,
    questionId: todo.question.id,
    answer: "Approved as recommended: Yes, $12/month",
  });
  assert.equal(answered.state, "queued");
  assert.equal(answered.lastAnswerBy.for, "human");
  // the user's answer resumes it as a normal delivered task for its owner.
  assert.equal(taskEventEligibility(store.db, `task:todo-1:${answered.version}`).eligible, true);
  assert.throws(
    () =>
      createTodo(store, principal("author"), {
        key: "todo-2",
        id: "todo-2",
        title: "x",
        ask: "y",
        kind: "decision",
        where: "Settings",
      }),
    /where is for kind action/,
  );
});

test("userOnly preserves human-only custody", (t) => {
  const { store, principal } = fixture(t);
  const input = {
    id: "neutral-todo",
    key: "neutral-todo",
    title: "Approve a purchase",
    ask: "May we buy this?",
    kind: "decision",
    userOnly: true,
  };
  const todo = createTodo(store, principal("owner"), input);
  assert.equal(todo.question.userOnly, true);
  assert.throws(
    () =>
      answerTask(
        store,
        {
          ...principal("author"),
          nativeThreadId: "native-author",
          inboxDelegates: ["native-author"],
        },
        {
          id: todo.id,
          key: "delegate",
          expectedVersion: todo.version,
          questionId: todo.question.id,
          answer: "Approved",
        },
      ),
    /Only the user/,
  );
  answerHumanTask(store, "p", {
    id: todo.id,
    key: "human",
    expectedVersion: todo.version,
    questionId: todo.question.id,
    answer: "Declined",
  });
});

test("the new dispose form waits on a person, a job, tasks or outside and maps onto the old fields", (t) => {
  const { store, principal, assign, start } = fixture(t);
  assign();
  start(1);
  const owner = { ...principal("owner"), nativeTurnId: "native-1" };
  for (const [waitingOn, error] of [
    [undefined, /waitingOn is required/],
    [{ job: "rj-a", tasks: "children" }, /exactly one of/],
    [{ person: "human" }, /needs a question/],
    [{ job: "rj-a", question: "Why?" }, /takes no other fields/],
    [{ tasks: [] }, /a list of task IDs/],
  ])
    assert.throws(() => disposeTask(store, owner, { id: "task", outcome: "waiting", waitingOn, then: "Go on." }), error);
  assert.throws(() => disposeTask(store, owner, { id: "task", outcome: "waiting", waitingOn: { job: "rj-a" } }), /then/);
  assert.throws(() => disposeTask(store, owner, {
    id: "task", outcome: "waiting", waitingOn: { job: "rj-a" }, then: "Go on.", waitForJob: "rj-b",
  }), /without the older disposition fields/);
  assert.throws(() => disposeTask(store, owner, { id: "task", outcome: "finished", result: "x" }), /outcome must be/);
  const waiting = disposeTask(store, owner, {
    id: "task", outcome: "waiting", waitingOn: { job: "rj-test-1" }, then: "Read the job log.",
  });
  assert.equal(waiting.waitForJob, "rj-test-1");
  assert.equal(waiting.nextAction, "Read the job log.");
  assert.deepEqual(waiting.waitingOn, {
    kind: "job", id: "rj-test-1", label: "Boat job rj-test-1", since: waiting.updatedAt, stale: false,
  });
});

test("a task can wait on several tasks and wakes once when all are done", (t) => {
  const { store, principal, assign, start } = fixture(t);
  assign();
  start(1);
  for (const id of ["build", "lint"])
    assignTask(store, principal("author"), { key: `assign-${id}`, id, owner: "author", title: `Run ${id}`, body: "Run it." });
  const owner = { ...principal("owner"), nativeTurnId: "native-1" };
  const waiting = disposeTask(store, owner, {
    id: "task", outcome: "waiting", waitingOn: { tasks: ["build", "lint"] }, then: "Ship when both pass.",
  });
  assert.deepEqual(waiting.waitForTasks, ["build", "lint"]);
  assert.equal(waiting.waitingOn.label, "2 tasks: Run build, Run lint");
  const finish = (id) => disposeTask(store, principal("author"), {
    id, key: `finish-${id}`, expectedVersion: 1, disposition: "done", result: "Passed.",
  });
  finish("build");
  assert.equal(readTask(store, principal("owner"), "task").state, "waiting");
  finish("lint");
  const resumed = readTask(store, principal("owner"), "task");
  assert.equal(resumed.state, "queued");
  assert.match(resumed.nextAction, /Tasks build, lint finished\. Continue: Ship when both pass\./);
  assert.equal(store.db.prepare(
    "SELECT count(*) AS n FROM turnless_task_events WHERE task_id='task' AND reason='task-ready'",
  ).get().n, 1);
});

test("an outside wait keeps its one-line description and the owner resumes it later", (t) => {
  const { store, principal, assign, start } = fixture(t);
  assign();
  start(1);
  const parked = disposeTask(store, { ...principal("owner"), nativeTurnId: "native-1" }, {
    id: "task", outcome: "waiting", waitingOn: { outside: "Apple review of build 42" }, then: "Release once approved.",
  });
  assert.equal(parked.waitingOn.kind, "event");
  assert.equal(parked.waitingOn.label, "Apple review of build 42");
  assert.equal(parked.nextAction, "Release once approved.");
  const later = { ...principal("owner"), nativeTurnId: "native-later", nativeTurnStartedAt: new Date(Date.now() + 1000).toISOString() };
  const done = disposeTask(store, later, { id: "task", outcome: "done", result: "Approved and released." });
  assert.equal(done.state, "done");
});

test("the owner changes or ends any wait it chose from a later turn; others and questions cannot", async (t) => {
  const waits = {
    children: { disposition: "waiting", waitForChildren: true, nextAction: "Review the child." },
    job: { outcome: "waiting", waitingOn: { job: "rj-build-1" }, then: "Inspect the build." },
    person: { outcome: "waiting", waitingOn: { person: "author" }, then: "Read the reply." },
    tasks: { outcome: "waiting", waitingOn: { tasks: ["other"] }, then: "Use the other result." },
    event: { outcome: "waiting", waitingOn: { outside: "Apple review" }, then: "Release." },
  };
  const rows = (store) => ["job", "message", "task"].reduce((n, kind) => n + store.db
    .prepare(`SELECT count(*) AS n FROM turnless_task_${kind}_waits WHERE task_id='task'`).get().n, 0) +
    store.db.prepare("SELECT count(*) AS n FROM turnless_task_child_waits WHERE parent_id='task'").get().n;
  for (const [kind, wait] of Object.entries(waits))
    await t.test(kind, (t) => {
      const { store, principal, assign, start } = fixture(t);
      assign();
      start(1);
      assignTask(store, principal("owner"), {
        key: "child", id: "child", owner: "author", parentId: "task", title: "Child", body: "Do it.",
      });
      assignTask(store, principal("author"), { key: "other", id: "other", owner: "author", title: "Other", body: "Do it." });
      const parked = disposeTask(store, { ...principal("owner"), nativeTurnId: "native-1" }, { id: "task", ...wait });
      assert.equal(parked.waitingOn.kind, kind === "person" ? "seat" : kind === "tasks" ? "task" : kind);
      // A message turn, not the delivered one: the reported failure.
      const later = (turn) => ({
        ...principal("owner"), nativeTurnId: turn, nativeTurnStartedAt: new Date(Date.now() + 1000).toISOString(),
      });
      assert.throws(() => disposeTask(store, principal("author"), {
        id: "task", key: "steal", expectedVersion: parked.version, outcome: "working", then: "Mine now.",
      }), /Only the assigned owner/);
      const repark = disposeTask(store, later("message-1"), {
        id: "task", key: `repark-${kind}`, expectedVersion: parked.version,
        outcome: "waiting", waitingOn: { job: "rj-build-2" }, then: "Inspect the second build.",
      });
      assert.equal(repark.state, "waiting");
      assert.equal(repark.waitingOn.kind, "job");
      assert.equal(repark.waitingOn.id, "rj-build-2");
      assert.equal(rows(store), 1);
      const resumed = disposeTask(store, later("message-2"), { id: "task", outcome: "working", then: "Pick it up." });
      assert.equal(resumed.state, "queued");
      assert.equal(rows(store), 0);
    });
  await t.test("question", (t) => {
    const { store, principal, assign, start } = fixture(t);
    assign();
    start(1);
    const asked = disposeTask(store, { ...principal("owner"), nativeTurnId: "native-1" }, {
      id: "task", outcome: "waiting", waitingOn: { person: "author", question: "Which build?" }, then: "Ship it.",
    });
    assert.throws(() => disposeTask(store, { ...principal("owner"), nativeTurnId: "message-1" }, {
      id: "task", key: "skip-answer", expectedVersion: asked.version,
      outcome: "waiting", waitingOn: { outside: "Something else" },
    }), /Only the exact executing task turn|Task is not working/);
  });
});

test("waits missed by older cancels wake exactly once on the next sweep", (t) => {
  const { store, principal, assign, start } = fixture(t);
  assign();
  start(1);
  for (const id of ["old-cancel", "open-child"])
    assignTask(store, principal("owner"), {
      key: id, id, owner: "author", parentId: "task", title: id, body: "Do it.",
    });
  assignTask(store, principal("author"), { key: "target", id: "target", owner: "author", title: "Target", body: "Do it." });
  assignTask(store, principal("author"), { key: "watcher", id: "watcher", owner: "owner", title: "Watcher", body: "Do it." });
  const parked = disposeTask(store, { ...principal("owner"), nativeTurnId: "native-1" }, {
    id: "task", disposition: "waiting", waitForChildren: true, nextAction: "Review the children.",
  });
  const watcherEvent = "task:watcher:1";
  assert.equal(claimEvent(store, watcherEvent), true);
  bindDeliveryTurn(store, watcherEvent, "watcher-turn");
  disposeTask(store, { ...principal("owner"), nativeTurnId: "watcher-turn" }, {
    id: "watcher", outcome: "waiting", waitingOn: { tasks: ["target"] }, then: "Use the target.",
  });
  // Cancels from before cancel manifests: a result line and nothing else.
  store.db.exec(`UPDATE turnless_tasks SET state='done',version=version+1,result='Cancelled: not needed'
    WHERE id IN ('old-cancel','target')`);
  assert.equal(readTask(store, principal("owner"), "task").waitingOn.stale, true);
  assert.equal(releaseStaleTaskWaits(store, "p"), 2);
  assert.equal(releaseStaleTaskWaits(store, "p"), 0);
  const woken = readTask(store, principal("owner"), "task");
  assert.equal(woken.state, "queued");
  assert.equal(woken.version, parked.version + 1);
  assert.match(woken.nextAction, /\(old-cancel\) was cancelled/);
  assert.match(readTask(store, principal("owner"), "watcher").nextAction, /\(target\) was cancelled/);
  start(woken.version);
  const again = disposeTask(store, { ...principal("owner"), nativeTurnId: `native-${woken.version}` }, {
    id: "task", disposition: "waiting", waitForChildren: true, nextAction: "Review the open child.",
  });
  assert.equal(again.waitingOn.stale, false);
  assert.equal(releaseStaleTaskWaits(store, "p"), 0);
  assert.equal(readTask(store, principal("owner"), "task").state, "waiting");
});

test("the owner may leave out key and expectedVersion; others may not; a changed task is refused", (t) => {
  const { store, principal, assign, start } = fixture(t);
  assign();
  start(1);
  assert.throws(() => disposeTask(store, principal("author"), { id: "task", outcome: "done", result: "Done." }),
    /required unless you own the task/);
  const owner = { ...principal("owner"), nativeTurnId: "native-1" };
  const working = disposeTask(store, owner, { id: "task", outcome: "working", then: "Check the second half." });
  assert.equal(working.version, 2);
  // The same call in the same turn replays its receipt instead of a second park.
  assert.deepEqual(disposeTask(store, owner, { id: "task", outcome: "working", then: "Check the second half." }), working);
  assert.equal(readTask(store, owner, "task").version, 2);
  // A later turn that started before the task changed must pass a version.
  const stale = { ...owner, nativeTurnId: "native-9", nativeTurnStartedAt: "2000-01-01T00:00:00.000Z" };
  assert.throws(() => disposeTask(store, stale, { id: "task", outcome: "done", result: "Done." }), /changed since your turn started/);
  // Explicit key and version keep working.
  start(2);
  const closed = disposeTask(store, { ...owner, nativeTurnId: "native-2" }, {
    id: "task", key: "close", expectedVersion: 2, outcome: "done", result: "Both halves checked.",
  });
  assert.equal(closed.state, "done");
});

test("single-task waits from before multi-task waits migrate with their meaning", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "turnless-task-waits-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const store = new BoardStore({ path: join(dir, "board.sqlite") });
  try {
    store.register(["author", "owner"].map((id) => ({ id, title: id })));
    installCoordinationSource(store);
    installTaskSchema(store);
    setTaskProjectEnabled(store, "p", true);
    const principal = (actor) => ({ actor, projectId: "p", memberIds: ["author", "owner"] });
    for (const id of ["task", "target"])
      assignTask(store, principal("author"), { key: id, id, owner: id === "task" ? "owner" : "author", title: id, body: "Do it." });
    store.db.exec(`DROP TABLE turnless_task_task_waits;
      CREATE TABLE turnless_task_task_waits (
        task_id TEXT PRIMARY KEY REFERENCES turnless_tasks(id), version INTEGER NOT NULL, waited_task_id TEXT NOT NULL);
      INSERT INTO turnless_task_task_waits VALUES('task',2,'target');
      UPDATE turnless_tasks SET state='waiting',version=2,next_action='Review target.' WHERE id='task';`);
    installTaskSchema(store);
    assert.equal(store.db.prepare("PRAGMA table_info(turnless_task_task_waits)").all().filter(({ pk }) => pk > 0).length, 3);
    const task = readTask(store, principal("owner"), "task");
    assert.equal(task.waitForTask, "target");
    assert.equal(task.waitingOn.kind, "task");
    assert.equal(task.waitingOn.label, "target");
  } finally { store.close(); }
});
