// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore, openExistingBoardStore } from "@turnless/board-engine";
import { installCoordinationSource } from "../modules/coordination/source-schema.mjs";
import {
  installTaskSchema, setTaskProjectEnabled, bindTaskMembers, assignTask,
  readTask, disposeTask, answerTask, cancelTask, reassignTask, releaseReadyMessageWaits,
  releaseReadyJobWaits,
} from "../modules/coordination/tasks.mjs";
import { taskLawTransition } from "../modules/coordination/task-law-policy.mjs";
import { beginDelivery, bindDeliveryTurn } from "../modules/coordination/delivery.mjs";

// Emitted by the compiled Bend model. check.py verifies the compiler verdict
// and byte-for-byte regeneration; this suite drives the actual SQLite code.
const rows = readFileSync(new URL("../laws/conformance.csv", import.meta.url), "utf8")
  .trim().split("\n").slice(1).map(line => {
    const [state, role, command, allowed, next, delta, wake] = line.split(",");
    return { state, role, command, allowed: allowed === "true", next, delta: +delta, wake: wake === "true" };
  });
const members = ["owner", "assigner", "answerer", "admin", "outsider"];
function fixture(state) {
  const dir = mkdtempSync(join(tmpdir(), "turnless-laws-"));
  const store = new BoardStore({ path: join(dir, "board.sqlite") });
  store.register(members.map(id => ({ id, title: id })));
  installCoordinationSource(store);
  installTaskSchema(store);
  setTaskProjectEnabled(store, "p", true);
  bindTaskMembers(store, "p", members.map(actor => ({ actor, nativeThreadId: actor })));
  const principal = role => role === "OwnerThread"
    ? { actor: "owner", projectId: "p", memberIds: members, nativeThreadId: "owner", nativeTurnId: null }
    : role === "Human"
    ? { actor: "human:desktop", kind: "human", projectId: "p", memberIds: members }
    : { actor: role.toLowerCase(), projectId: "p", memberIds: members,
        nativeThreadId: role.toLowerCase(), nativeTurnId: state === "Outside" ? "later-turn" : "turn-1",
        rosterAdministrators: ["admin"] };
  if (state !== "Absent") assignTask(store, principal("Assigner"), {
    id: "task", key: "assign", owner: "owner", title: "Inspect the artifact", body: "Verify the result.",
  });
  // A second task the owner can wait on.
  assignTask(store, principal("Assigner"), {
    id: "other", key: "assign-other", owner: "answerer", title: "Build the artifact", body: "Build it.",
  });
  const start = () => {
    const version = readTask(store, principal("Owner"), "task").version;
    const eventId = `task:task:${version}`;
    assert.ok(beginDelivery(store, eventId));
    assert.equal(beginDelivery(store, eventId), null);
    bindDeliveryTurn(store, eventId, "turn-1");
  };
  if (!["Absent", "Queued"].includes(state)) start();
  const owner = { ...principal("Owner"), nativeTurnId: "turn-1" };
  const setup = { id: "task", key: "setup", expectedVersion: 1 };
  const wait = (waitingOn, then = "Inspect the artifact when it wakes.") =>
    disposeTask(store, owner, { ...setup, outcome: "waiting", waitingOn, then });
  if (state === "Asking") wait({ person: "answerer", question: "Which artifact?" });
  if (state === "OnPerson") wait({ person: "answerer" });
  if (state === "OnJob") wait({ job: "rj-test-1" });
  if (state === "OnTasks") wait({ tasks: "other" });
  if (state === "Outside") wait({ outside: "The artifact arrives from outside." }, "Inspect the artifact when the outside event arrives.");
  if (state === "Done") disposeTask(store, owner, { ...setup, outcome: "done", result: "Verified." });
  if (state === "Cancelled") cancelTask(store, principal("Assigner"), { ...setup, reason: "This artifact is obsolete." });
  const task = () => store.db.prepare("SELECT 1 FROM turnless_tasks WHERE id='task'").get()
    ? readTask(store, principal("Owner"), "task") : { state: "absent", version: 0, question: null };
  const classify = () => {
    const t = task();
    if (t.state === "waiting") return t.question ? "Asking"
      : { event: "Outside", job: "OnJob", task: "OnTasks", children: "OnTasks" }[t.waitingOn?.kind] ?? "OnPerson";
    if (t.state === "done" && t.result?.startsWith("Cancelled:")) return "Cancelled";
    return t.state[0].toUpperCase() + t.state.slice(1);
  };
  const countEvents = () => store.db.prepare("SELECT count(*) n FROM turnless_task_events WHERE task_id='task'").get().n;
  const invoke = (role, command, key = "command") => {
    const t = task(), p = principal(role);
    const input = { id: "task", key, expectedVersion: t.version };
    if (["Deliver", "Wake"].includes(command)) {
      // These are private delivery-loop calls, never Board command inputs.
      if (role !== "System") throw Error("Delivery-loop authority required");
      if (command === "Deliver") {
        if (!beginDelivery(store, `task:task:${t.version}`)) throw Error("No deliverable event");
      } else {
        releaseReadyMessageWaits(store, "p", "answerer", "owner", "incoming-message");
        releaseReadyJobWaits(store, "p", () => ({ state: "done", exitCode: 0 }));
        if (readTask(store, principal("Assigner"), "other").state !== "done")
          disposeTask(store, principal("Assigner"), {
            id: "other", key: "finish-other", expectedVersion: 1, disposition: "done", result: "Built.",
          });
        if (task().version === t.version) throw Error("No matching dependency");
      }
      return task();
    }
    if (role === "System") throw Error("Delivery loop has no Board principal");
    if (command === "Assign") return assignTask(store, p, {
      id: "task", key, owner: "owner", title: "Inspect the artifact", body: "Verify the result.",
    });
    const waiting = (waitingOn) => disposeTask(store, p, { ...input, outcome: "waiting", waitingOn, then: "Inspect the artifact." });
    if (command === "Finish") return disposeTask(store, p, { ...input, outcome: "done", result: "Verified." });
    if (command === "Continue") return disposeTask(store, p, { ...input, outcome: "working", then: "Inspect the next artifact." });
    if (command === "WaitOutside") return waiting({ outside: "The artifact arrives from outside." });
    if (command === "Ask") return waiting({ person: "answerer", question: "Which artifact?" });
    if (command === "WaitPerson") return waiting({ person: "answerer" });
    if (command === "WaitJob") return waiting({ job: "rj-test-1" });
    if (command === "WaitTasks") return waiting({ tasks: "other" });
    if (command === "Answer") return answerTask(store, p, { ...input, questionId: t.question?.id, answer: "Use the supplied artifact." });
    if (command === "Cancel") return cancelTask(store, p, { ...input, reason: "This artifact is obsolete." });
    if (command === "Reassign") return reassignTask(store, p, { ...input, owner: "answerer" });
    throw Error(`Unknown command ${command}`);
  };
  return { store, database: join(dir, "board.sqlite"), principal, task, classify, countEvents, invoke, start,
    close() { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("every Bend state/role/command row conforms to the real task implementation", () => {
  assert.equal(rows.length, 1040);
  assert.equal(new Set(rows.map(r => `${r.state}/${r.role}/${r.command}`)).size, 1040);
  for (const row of rows) {
    assert.deepEqual(taskLawTransition(row.state, [row.role], row.command), {
      allowed: row.allowed, next: row.next, delta: row.delta, wake: row.wake,
    }, `production policy: ${row.state}/${row.role}/${row.command}`);
    const f = fixture(row.state);
    try {
      const before = f.task(), events = f.countEvents();
      let error;
      try { f.invoke(row.role, row.command); } catch (e) { error = e; }
      const label = `${row.state}/${row.role}/${row.command}`;
      assert.equal(!error, row.allowed, `${label}: ${error?.message ?? "unexpectedly accepted"}`);
      assert.equal(f.classify(), row.next, label);
      assert.equal(f.task().version, before.version + row.delta, label);
      assert.equal(f.countEvents() - events, +row.wake, `${label}: new event count`);
      if (row.allowed && row.command === "Finish") {
        const history = f.store.db.prepare("SELECT payload FROM history WHERE id=?")
          .get(`task:task:${f.task().version}:disposition`);
        assert.equal(JSON.parse(history.payload).actor, f.principal(row.role).actor, `${label}: closer attribution`);
        assert.equal(f.task().owner, "owner", `${label}: preserve task owner`);
        assert.equal(f.store.get("task").requestStatus, "done", `${label}: close message status`);
      }
      if (row.allowed && row.command === "Deliver")
        assert.equal(beginDelivery(f.store, `task:task:${before.version}`), null, `${label}: duplicate claim`);
      assert.equal(f.store.db.prepare(`SELECT count(*) n FROM (
        SELECT task_id,version FROM turnless_task_events GROUP BY task_id,version HAVING count(*)>1
      )`).get().n, 0, label);
    } finally { f.close(); }
  }
});

test("quiet parks survive restart, reject stale versions and resume only for the owner", () => {
  const f = fixture("Outside");
  try {
    assert.equal(f.task().question, null);
    assert.deepEqual(f.task().waitingOn, {
      kind: "event", id: "task", label: "The artifact arrives from outside.", since: f.task().updatedAt, stale: false,
    });
    const { version } = f.task();
    const reopened = openExistingBoardStore({ path: f.database, readOnly: true });
    try {
      assert.equal(readTask(reopened, f.principal("Owner"), "task").waitingOn.kind, "event");
    } finally { reopened.close(); }
    assert.throws(() => disposeTask(f.store, f.principal("Owner"), {
      id: "task", key: "stale", expectedVersion: version - 1, disposition: "done", result: "Verified.",
    }), /version conflict/);
    const result = f.invoke("Owner", "Continue");
    assert.equal(result.version, version + 1);
    assert.equal(result.waitingOn, null);
    // Back in the queue, only the owner may park it again before delivery.
    assert.throws(() => f.invoke("Outsider", "WaitOutside", "outsider-park"), /Only the assigned owner|unless you own/);
    assert.equal(f.invoke("Owner", "WaitOutside", "undelivered").waitingOn.kind, "event");
  } finally { f.close(); }
});

test("three unchanged answered question cycles block the fourth question; owner can instead park quietly", () => {
  for (const lastCommand of ["Ask", "WaitOutside"]) {
    const f = fixture("Working");
    try {
      for (let i = 0; i < 3; i++) {
        f.invoke("Owner", "Ask", `ask-${i}`);
        f.invoke("Answerer", "Answer", `answer-${i}`);
        f.start();
      }
      const before = f.task().version, events = f.countEvents();
      f.invoke("Owner", lastCommand, "fourth");
      assert.equal(f.task().version, before + 1);
      if (lastCommand === "Ask") {
        assert.match(f.task().question.blocked.cause, /loop:task-question-answer/);
      } else {
        assert.equal(f.task().question, null);
        assert.equal(f.task().waitingOn.kind, "event");
        assert.equal(f.countEvents(), events);
      }
    } finally { f.close(); }
  }
});

test("quiet park requires an action and an orphaned wait cannot acquire owner resume authority", () => {
  const f = fixture("Working");
  try {
    for (const nextAction of [undefined, "", "   "]) {
      assert.throws(() => disposeTask(f.store, f.principal("Owner"), {
        id: "task", key: `invalid-${String(nextAction)}`, expectedVersion: 1,
        disposition: "waiting", nextAction,
      }), /Outside-event resume action is required/);
    }
    assert.equal(f.task().version, 1);
    f.store.db.prepare("UPDATE turnless_tasks SET state='waiting',turn_id=NULL,next_action='Legacy orphan' WHERE id='task'").run();
    assert.equal(f.task().waitingOn.kind, "unknown");
    assert.equal(f.task().waitingOn.stale, true);
    assert.throws(() => f.invoke("Owner", "Continue"), /executing task turn|not working/);
  } finally { f.close(); }
});

test("owner thread recovery keeps version and persisted thread guards", () => {
  for (const nativeTurnId of [null, "different-turn"]) {
    const f = fixture("Working");
    try {
      const owner = { ...f.principal("Owner"), nativeTurnId };
      const done = { id: "task", key: "recover", expectedVersion: 1, disposition: "done", result: "Already verified." };
      assert.throws(() => disposeTask(f.store, { ...owner, nativeThreadId: "outsider" }, done), /exact executing task turn/);
      assert.throws(() => disposeTask(f.store, owner, { ...done, expectedVersion: 0 }), /version conflict/);
      assert.equal(disposeTask(f.store, owner, done).version, 2);
      assert.equal(f.task().state, "done");
    } finally { f.close(); }
  }
});

test("verified admin close requires a result and cannot bypass unfinished children", () => {
  const f = fixture("Working");
  try {
    const input = { id: "task", key: "admin-close", expectedVersion: 1, disposition: "done", result: "" };
    assert.throws(() => disposeTask(f.store, f.principal("Admin"), input), /Completion result is required/);
    assignTask(f.store, f.principal("Owner"), {
      id: "child", key: "child", parentId: "task", owner: "answerer", title: "Check the artifact", body: "Verify it.",
    });
    assert.throws(() => disposeTask(f.store, f.principal("Admin"), { ...input, result: "Verified." }), /Delegated work is unfinished/);
    assert.equal(f.task().version, 1);
    assert.equal(f.task().state, "working");
  } finally { f.close(); }
});
