// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { installCoordinationSource } from "../modules/coordination/source-schema.mjs";
import {
  installTaskSchema,
  setTaskProjectEnabled,
  assignTask,
  disposeTask,
  taskEventEligibility,
} from "../modules/coordination/tasks.mjs";
import { beginDelivery, bindDeliveryTurn } from "../modules/coordination/delivery.mjs";
const claimEvent = (store, eventId) => beginDelivery(store, eventId) !== null;
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "lifecycle-ordering-qa-"));
  const s = new BoardStore({ path: join(dir, "board.sqlite") });
  s.register(["author", "alice", "bob"].map((id) => ({ id, title: id })));
  installCoordinationSource(s);
  installTaskSchema(s);
  for (const p of ["p", "q"]) setTaskProjectEnabled(s, p, true);
  t.after(() => {
    s.close();
    rmSync(dir, { recursive: true });
  });
  const who = (actor = "alice", projectId = "p") => ({
    actor,
    projectId,
    memberIds: ["author", "alice", "bob"],
  });
  const add = (id, owner = "alice", p = "p") =>
    assignTask(s, who("author", p), { id, key: id, owner, title: id, body: "Verify artifact" });
  const start = (id, v = 1) => {
    const e = `task:${id}:${v}`;
    assert.ok(beginDelivery(s, e));
    bindDeliveryTurn(s, e, e);
  };
  const eligibility = (id, v = 1) => taskEventEligibility(s.db, `task:${id}:${v}`);
  return { s, who, add, start, eligibility };
}
test("same owner across project cannot bypass current work; blocker identity does not leak", (t) => {
  const f = setup(t);
  f.add("active");
  f.start("active");
  f.add("other", "alice", "q");
  const e = f.eligibility("other");
  assert.equal(e.eligible, false);
  assert.equal("taskId" in e, false);
  f.add("independent", "bob", "q");
  assert.equal(claimEvent(f.s, "task:independent:1"), true);
});
test("a self-directed wait nothing will deliver releases the assignment, as a genuine external wait does", (t) => {
  const f = setup(t);
  f.add("active");
  f.start("active");
  f.add("next");
  // Persisted terminal-recovery shape: unlike an explicit dependency there is no usable
  // answerer wake. Holding the assignment would hold every later task and message too.
  f.s.db
    .prepare("UPDATE turnless_tasks SET state='waiting',question=? WHERE id='active'")
    .run(JSON.stringify({ answerer: "alice", text: "Which effects completed?" }));
  assert.equal(f.eligibility("next").eligible, true);
  f.s.db
    .prepare("UPDATE turnless_tasks SET question=? WHERE id='active'")
    .run(JSON.stringify({ answerer: "bob", text: "Return exact signing result" }));
  assert.equal(f.eligibility("next").eligible, true);
});
test("cross-owner dependency questions can be claimed while answerer owns unfinished work", (t) => {
  const f = setup(t);
  f.add("a");
  f.start("a");
  f.add("b", "bob");
  f.start("b");
  disposeTask(f.s, f.who(), {
    id: "a",
    key: "wait-a",
    expectedVersion: 1,
    disposition: "waiting",
    question: "Need bounded technical answer",
    answerer: "bob",
  });
  assert.equal(claimEvent(f.s, "task:a:2"), true);
  assert.equal(
    f.s.db.prepare("SELECT state FROM turnless_tasks WHERE id='b'").get().state,
    "working",
  );
});
test("new task cannot claim between current continuation and next native admission", (t) => {
  const f = setup(t);
  f.add("a");
  f.start("a");
  f.add("b");
  disposeTask(f.s, f.who(), {
    id: "a",
    key: "continue-a",
    expectedVersion: 1,
    disposition: "continuing",
    nextAction: "Verify exact output",
  });
  assert.equal(claimEvent(f.s, "task:b:1"), false);
  assert.equal(claimEvent(f.s, "task:a:2"), true);
  assert.equal(f.eligibility("b").eligible, false);
});
test("never-admitted excluded queue head cannot starve eligible pickup, but claimed attempt owns next slot", (t) => {
  const f = setup(t);
  f.add("unrouted", "alice", "q");
  f.add("eligible");
  assert.equal(f.eligibility("eligible").eligible, true);
  assert.equal(claimEvent(f.s, "task:eligible:1"), true);
  assert.equal(f.eligibility("unrouted").eligible, false);
  assert.equal(claimEvent(f.s, "task:unrouted:1"), false);
  assert.equal(
    f.s.db.prepare("SELECT state FROM turnless_task_events WHERE id='task:unrouted:1'").get().state,
    "queued",
  );
});
test("earlier unstarted queue entry does not preempt admitted continuation", (t) => {
  const f = setup(t);
  f.add("unrouted", "alice", "q");
  f.add("current");
  f.start("current");
  disposeTask(f.s, f.who(), {
    id: "current",
    key: "continue-current",
    expectedVersion: 1,
    disposition: "continuing",
    nextAction: "Finish required verification",
  });
  assert.equal(f.eligibility("unrouted").eligible, false);
  assert.equal(claimEvent(f.s, "task:current:2"), true);
});
