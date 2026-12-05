// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// agent.budget at the module: who may change a staying run's limits, what is refused,
// and what a change writes. Made-up Board, seats and runs only.
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { BoardStore } from "@turnless/board-engine";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { installWorkSchema } from "../modules/coordination/work-schema.mjs";
import { bindTaskMembers, setTaskProjectEnabled } from "../modules/coordination/tasks.mjs";
import { isConfiguredLead } from "../modules/coordination/issues.mjs";
import {
  agentRunEvents,
  openAgentRuns,
  recordAgentRun,
  recordAgentRunTokens,
  setAgentRunBudget,
} from "../modules/coordination/ephemeral-workers.mjs";

function fixture(t, run = {}) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-budget-"));
  const store = new BoardStore({ path: NodePath.join(dir, "board.sqlite") });
  t.after(() => {
    store.close();
    NodeFS.rmSync(dir, { recursive: true, force: true });
  });
  store.register([
    { id: "starter", title: "Starter" },
    { id: "lead", title: "Lead" },
  ]);
  installWorkSchema(store);
  setTaskProjectEnabled(store, "p", true);
  for (const name of ["starter", "lead"]) bindTaskMembers(store, "p", [{ actor: name, nativeThreadId: `native-${name}` }]);
  store.db
    .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
    .run("p", "native-starter");
  recordAgentRun(store, {
    runId: "run-1",
    projectId: "p",
    owner: "native-starter",
    skillId: "cut",
    skillName: "Cut",
    startedAt: "2026-11-19T00:00:00.000Z",
    deadlineAt: "never",
    stays: true,
    budget: { tokens: 8_000_000, turns: 40 },
    ...run,
  });
  const change = (input) =>
    setAgentRunBudget(store, {
      runId: "run-1",
      caller: "native-starter",
      actor: "starter",
      at: "2026-11-19T01:00:00.000Z",
      ...input,
    });
  const budget = () => openAgentRuns(store).find((r) => r.runId === "run-1")?.budget;
  const messages = () =>
    store.db.prepare("SELECT message_id, recipient FROM turnless_message_deliveries ORDER BY rowid").all();
  return { store, change, budget, messages };
}

NodeTest.test("86-M: one limit changes without touching the other, and each change is one line", (t) => {
  const { store, change, budget } = fixture(t);
  const raised = change({ tokens: 20_000_000 });
  NodeAssert.deepEqual(raised.budget, { tokens: 20_000_000, turns: 40 });
  NodeAssert.deepEqual(budget(), { tokens: 20_000_000, turns: 40 });
  NodeAssert.equal(raised.changed, true);
  change({ turns: 10 });
  NodeAssert.deepEqual(budget(), { tokens: 20_000_000, turns: 10 });
  change({ tokens: 9_000_000, turns: 12 });
  NodeAssert.deepEqual(agentRunEvents(store, "run-1").filter((e) => e.kind === "budget").map((e) => e.text), [
    "Starter raised the token budget 8,000,000 -> 20,000,000",
    "Starter lowered the turn budget 40 -> 10",
    "Starter lowered the token budget 20,000,000 -> 9,000,000 and raised the turn budget 10 -> 12",
  ]);
});

NodeTest.test("86-M: clear removes both limits, and clearing again or asking for what is set writes nothing", (t) => {
  const { store, change, budget } = fixture(t);
  const events = () => agentRunEvents(store, "run-1").filter((e) => e.kind === "budget").length;
  NodeAssert.equal(change({ tokens: 8_000_000 }).changed, false);
  NodeAssert.equal(events(), 0);
  const cleared = change({ clear: true });
  NodeAssert.equal(cleared.budget, null);
  NodeAssert.equal(budget(), null);
  NodeAssert.equal(events(), 1);
  NodeAssert.equal(agentRunEvents(store, "run-1").at(-1).text, "Starter cleared the budget (was 8,000,000 tokens, 40 turns)");
  NodeAssert.equal(change({ clear: true }).changed, false);
  NodeAssert.equal(events(), 1);
  // From no budget, a limit is set rather than raised.
  change({ tokens: 5_000 });
  NodeAssert.deepEqual(budget(), { tokens: 5_000 });
  NodeAssert.equal(agentRunEvents(store, "run-1").at(-1).text, "Starter set the token budget to 5,000");
});

NodeTest.test("86-M: refuses a limit at or below what the run has used, and says how much it used", (t) => {
  const { change, store, budget } = fixture(t);
  recordAgentRunTokens(store, "run-1", 900_000);
  store.db.prepare("UPDATE turnless_agent_runs SET turns=? WHERE run_id=?").run(7, "run-1");
  NodeAssert.throws(
    () => change({ tokens: 900_000 }),
    /it has already used 900,000 tokens; set a limit above that, or clear it\./,
  );
  NodeAssert.throws(() => change({ tokens: 10 }), /it has already used 900,000 tokens/);
  NodeAssert.throws(
    () => change({ turns: 7 }),
    /it has already used 7 turns; set a limit above that, or clear it\./,
  );
  NodeAssert.deepEqual(budget(), { tokens: 8_000_000, turns: 40 });
  const ok = change({ tokens: 900_001, turns: 8 });
  NodeAssert.deepEqual(ok, { runId: "run-1", budget: { tokens: 900_001, turns: 8 }, tokens: 900_000, turns: 7, changed: true });
  // Clearing is always allowed.
  NodeAssert.equal(change({ clear: true }).budget, null);
});

NodeTest.test("86-M: refuses a call that gives no field, clear with a number, or a number below 1", (t) => {
  const { change, budget } = fixture(t);
  NodeAssert.throws(() => change({}), /Pass tokens and\/or turns to set, or clear: true/);
  NodeAssert.throws(() => change({ clear: true, tokens: 5 }), /Pass clear alone/);
  NodeAssert.throws(() => change({ clear: true, turns: 5 }), /Pass clear alone/);
  for (const bad of [0, -3])
    for (const name of ["tokens", "turns"])
      NodeAssert.throws(() => change({ [name]: bad }), new RegExp(`${name} must be at least 1`));
  NodeAssert.throws(() => change({ tokens: 1.5 }), /tokens must be a whole number/);
  NodeAssert.deepEqual(budget(), { tokens: 8_000_000, turns: 40 });
});

NodeTest.test("86-M: only the starter or the lead of the run's project, and only a staying, open run", (t) => {
  const { change, store, budget } = fixture(t);
  const refusal = /Only the seat that started this run, or the issue lead of its Board, can change its budget\./;
  NodeAssert.throws(() => change({ tokens: 9_000_000, caller: "native-lead", actor: "lead" }), refusal);
  NodeAssert.throws(
    () => change({ tokens: 9_000_000, caller: "native-lead", actor: "lead", isLeadOfRunProject: () => false }),
    refusal,
  );
  // The lead test is asked with the run's own project, and not at all for the starter.
  const asked = [];
  change({ tokens: 9_000_000, caller: "native-lead", actor: "lead", isLeadOfRunProject: (project) => (asked.push(project), true) });
  NodeAssert.deepEqual(asked, ["p"]);
  change({ tokens: 9_500_000, isLeadOfRunProject: () => NodeAssert.fail("the starter needs no lead") });
  NodeAssert.throws(() => change({ runId: "missing", tokens: 5 }), /No such agent run\./);
  // Not staying: no budget to change. Ended: takes no more work.
  store.db.prepare("UPDATE turnless_agent_runs SET stays=0 WHERE run_id=?").run("run-1");
  NodeAssert.throws(() => change({ tokens: 99_000_000 }), /doesn't stay with its work/);
  store.db.prepare("UPDATE turnless_agent_runs SET stays=1, ended_at=? WHERE run_id=?").run("2026-11-19T02:00:00.000Z", "run-1");
  NodeAssert.throws(() => change({ tokens: 99_000_000 }), /archived; it takes no more work\./);
  NodeAssert.deepEqual(budget(), undefined); // an ended run is no longer an open run
});

NodeTest.test("86-M: a lead's change messages the starter once; the starter's own change sends none", (t) => {
  const { change, messages, store } = fixture(t);
  change({ tokens: 9_000_000 });
  NodeAssert.deepEqual(messages(), []);
  change({ tokens: 12_000_000, caller: "native-lead", actor: "lead", isLeadOfRunProject: () => true });
  const sent = messages();
  NodeAssert.equal(sent.length, 1);
  NodeAssert.equal(sent[0].recipient, "starter");
  const body = store.db.prepare("SELECT body FROM revisions WHERE message_id=?").get(sent[0].message_id).body;
  NodeAssert.equal(body, "Lead raised the token budget 9,000,000 -> 12,000,000 for your agent run Cut.");
  // A lead's call that changes nothing sends nothing.
  change({ tokens: 12_000_000, caller: "native-lead", actor: "lead", isLeadOfRunProject: () => true });
  NodeAssert.equal(messages().length, 1);
});

NodeTest.test("86-M: isConfiguredLead compares the seat with the configured lead, the default when none, and never throws", () => {
  const seat = (actor, nativeThreadId) => ({ actor, nativeThreadId });
  NodeAssert.equal(isConfiguredLead(seat("a", "native-a"), "a"), true);
  NodeAssert.equal(isConfiguredLead(seat("a", "native-a"), "native-a"), true);
  NodeAssert.equal(isConfiguredLead(seat("a", "native-a"), "b"), false);
  NodeAssert.equal(isConfiguredLead(seat("a", "native-a"), undefined), false);
  NodeAssert.equal(isConfiguredLead(seat("x", "unconfigured"), undefined), false);
  NodeAssert.equal(isConfiguredLead({}, "a"), false);
  NodeAssert.equal(isConfiguredLead({}, undefined), false);
});
