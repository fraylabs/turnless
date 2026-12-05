// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// 0491-D: receipts before a retry. A step that sends, pays, posts or deploys is
// looked up under its key first and recorded after; the receipt sits on the run
// and its work item and outlives a relaunch.
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { BoardStore } from "@turnless/board-engine";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { installWorkSchema } from "../modules/coordination/work-schema.mjs";
import { bindTaskMembers } from "../modules/coordination/tasks.mjs";
import { executeCommand } from "../modules/coordination/commands.mjs";
import { linkWork, readIssue } from "../modules/coordination/issues.mjs";
import { recordAgentRun } from "../modules/coordination/ephemeral-workers.mjs";
import {
  itemReceipts,
  reconcileStepReceipt,
  runReceipts,
} from "../modules/coordination/step-receipts.mjs";

function fixture(t) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-receipts-"));
  const path = NodePath.join(dir, "board.sqlite");
  let store = new BoardStore({ path });
  let tick = 0;
  const clock = () => new Date(Date.UTC(2026, 10, 19) + tick++ * 1000).toISOString();
  store.now = clock;
  t.after(() => {
    store.close();
    NodeFS.rmSync(dir, { recursive: true, force: true });
  });
  const names = ["lead", "poster", "other"];
  store.register(names.map((id) => ({ id, title: id })));
  installWorkSchema(store);
  const threads = names.map((name) => ({ id: `native-${name}`, projectId: "p", title: name }));
  for (const thread of threads) {
    bindTaskMembers(store, "p", [{ actor: thread.title, nativeThreadId: thread.id }]);
    store.db
      .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
      .run("p", thread.id);
  }
  const as = (name, extra = {}) => ({
    actor: name,
    projectId: "p",
    nativeThreadId: `native-${name}`,
    rosterThreads: threads,
    attachedProjectIds: new Set(["p"]),
    issueLead: "native-lead",
    ...extra,
  });
  return {
    get store() {
      return store;
    },
    as,
    run: (name, input) => executeCommand(store, as(name), input),
    relaunch: () => {
      store.close();
      store = new BoardStore({ path });
      store.now = clock;
    },
  };
}

NodeTest.test("0491-D: a run looks its key up, records once, and a retry finds the receipt", (t) => {
  const f = fixture(t);
  f.run("poster", { command: "issue.open", key: "o1", title: "Launch post", body: "Post the film" });
  recordAgentRun(f.store, {
    runId: "agent-run-1",
    projectId: "p",
    owner: "native-poster",
    skillId: "post",
    skillName: "post",
    startedAt: "2026-11-19T00:00:00.000Z",
    deadlineAt: "2026-11-19T01:00:00.000Z",
    issue: 1,
  });
  linkWork(f.store, f.as("poster"), { issue: 1, via: "explicit" }, "run", "agent-run-1");
  const run = f.as("poster", { agentRunId: "agent-run-1" });

  // Before the step: nothing done under this key.
  NodeAssert.deepEqual(reconcileStepReceipt(f.store, run, { key: "x-post:launch" }), {
    key: "x-post:launch",
    found: false,
  });
  // After it: the receipt, on the run and its item.
  const recorded = reconcileStepReceipt(f.store, run, { key: "x-post:launch", done: "https://x.com/i/1" });
  NodeAssert.equal(recorded.recorded, true);
  NodeAssert.deepEqual(recorded.receipt, {
    key: "x-post:launch",
    done: "https://x.com/i/1",
    recordedAt: recorded.receipt.recordedAt,
    run: "agent-run-1",
    issue: 1,
  });
  NodeAssert.deepEqual(runReceipts(f.store, "agent-run-1"), [recorded.receipt]);
  NodeAssert.deepEqual(itemReceipts(f.store, 1), [recorded.receipt]);

  // A second record keeps the first: the step is not done twice.
  const again = reconcileStepReceipt(f.store, run, { key: "x-post:launch", done: "https://x.com/i/2" });
  NodeAssert.equal(again.recorded, false);
  NodeAssert.equal(again.receipt.done, "https://x.com/i/1");

  // After a relaunch, a fresh run of the same seat (and the seat itself) finds it.
  f.relaunch();
  const retry = reconcileStepReceipt(f.store, f.as("poster", { agentRunId: "agent-run-2" }), {
    key: "x-post:launch",
  });
  NodeAssert.equal(retry.found, true);
  NodeAssert.equal(retry.receipt.done, "https://x.com/i/1");
  NodeAssert.equal(reconcileStepReceipt(f.store, f.as("poster"), { key: "x-post:launch" }).found, true);
  // Another seat's key space is its own.
  NodeAssert.equal(reconcileStepReceipt(f.store, f.as("other"), { key: "x-post:launch" }).found, false);

  // The item shows its receipts, and its run shows the run's.
  const item = readIssue(f.store, f.as("poster"), 1);
  NodeAssert.deepEqual(
    item.receipts.map((receipt) => receipt.done),
    ["https://x.com/i/1"],
  );
  const runWork = item.work.find((work) => work.kind === "run");
  NodeAssert.deepEqual(
    runWork.receipts.map((receipt) => receipt.key),
    ["x-post:launch"],
  );
});

NodeTest.test("0491-D: a seat's receipt joins the item it names; bad keys and empty receipts are refused", (t) => {
  const f = fixture(t);
  f.run("poster", { command: "issue.open", key: "o1", title: "Pay the invoice", body: "Once" });
  const seat = f.as("poster");
  const paid = reconcileStepReceipt(f.store, seat, { key: "pay:inv-7", done: "pi_123", issue: 1 });
  NodeAssert.equal(paid.receipt.issue, 1);
  NodeAssert.equal(paid.receipt.run, undefined);
  NodeAssert.deepEqual(
    itemReceipts(f.store, 1).map((receipt) => receipt.key),
    ["pay:inv-7"],
  );
  NodeAssert.throws(() => reconcileStepReceipt(f.store, seat, { key: "" }), /receipt key/);
  NodeAssert.throws(() => reconcileStepReceipt(f.store, seat, { key: "a b" }), /receipt key/);
  NodeAssert.throws(() => reconcileStepReceipt(f.store, seat, { key: "k", done: "  " }), /done says/);
});
