// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Items (grown issues), outcomes, and the work linked under an item.
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { BoardStore } from "@turnless/board-engine";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { installWorkSchema } from "../modules/coordination/work-schema.mjs";
import {
  answerHumanTask,
  bindTaskMembers,
  setTaskProjectEnabled,
  transferSeatTasks,
} from "../modules/coordination/tasks.mjs";
import { executeCommand } from "../modules/coordination/commands.mjs";
import { linkWork, resolveWorkItem } from "../modules/coordination/issues.mjs";
import { humanIssueList, humanIssueRead } from "../modules/coordination/issue-human.mjs";
import { meetingTranscript, recordMeetingDecision } from "../modules/coordination/meetings.mjs";
import {
  beginDelivery,
  bindDeliveryTurn,
  nextDeliveries,
} from "../modules/coordination/delivery.mjs";
import {
  doneAgentRun,
  doneText,
  endAgentRun,
  openAgentRuns,
  recordAgentRun,
  recordAgentRunTokens,
} from "../modules/coordination/ephemeral-workers.mjs";

const names = ["lead", "coder", "coder2", "opener", "admin"];

function fixture(t) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-items-"));
  const store = new BoardStore({ path: NodePath.join(dir, "board.sqlite") });
  let tick = 0;
  store.now = () => new Date(Date.UTC(2026, 10, 18) + tick++ * 1000).toISOString();
  t.after(() => {
    store.close();
    NodeFS.rmSync(dir, { recursive: true, force: true });
  });
  store.register(names.map((id) => ({ id, title: id })));
  installWorkSchema(store);
  setTaskProjectEnabled(store, "p", true);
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
    memberIds: names,
    rosterAdministrators: ["native-admin"],
    issueLead: "native-lead",
    ...extra,
  });
  const run = (name, input, extra) => executeCommand(store, as(name, extra), input);
  const wakes = () =>
    store.db
      .prepare(
        `SELECT d.recipient,m.metadata FROM turnless_message_deliveries d JOIN messages m ON m.id=d.message_id
        WHERE d.message_id LIKE 'turnless-issue-wake:%' ORDER BY d.rowid`,
      )
      .all();
  const clear = () => store.db.prepare("DELETE FROM turnless_message_deliveries").run();
  const columns = () =>
    store.db
      .prepare("PRAGMA table_info(turnless_issues)")
      .all()
      .map((c) => c.name);
  const table = (name) =>
    Boolean(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
  return { dir, store, as, run, wakes, clear, columns, table, threads };
}

// The issue tables exactly as Boards before items have them.
const OLD_ISSUE_SCHEMA = `
  CREATE TABLE turnless_issues (
    number INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
    opener TEXT NOT NULL, opener_name TEXT NOT NULL, opener_project TEXT NOT NULL,
    owner TEXT, owner_seat TEXT, owner_name TEXT, owner_project TEXT,
    rank INTEGER, state TEXT NOT NULL CHECK(state IN ('open','closed')),
    duplicate_of INTEGER, opened_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    closed_at TEXT, closed_by TEXT);
  CREATE TABLE turnless_issue_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    issue INTEGER NOT NULL REFERENCES turnless_issues(number),
    kind TEXT NOT NULL CHECK(kind IN ('comment','assign','close','reopen','duplicate')),
    actor TEXT NOT NULL, actor_name TEXT NOT NULL, body TEXT NOT NULL,
    data TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE INDEX turnless_issue_events_issue ON turnless_issue_events(issue,sequence);
`;

NodeTest.test("existing issues keep their numbers, comments and history when items arrive", (t) => {
  const { store, run, columns, table } = fixture(t);
  store.db.exec(OLD_ISSUE_SCHEMA);
  const insertIssue = store.db.prepare(
    `INSERT INTO turnless_issues VALUES(?,?,'p',?,?,'opener','opener','p',?,?,?,?,NULL,?,NULL,?,?,?,?)`,
  );
  insertIssue.run(7, "old-7", "Old bug", "It broke", "coder", "native-coder", "coder", "p", "open",
    "2026-10-01T00:00:00.000Z", "2026-10-02T00:00:00.000Z", null, null);
  insertIssue.run(9, "old-9", "Old fixed", "Was broken", null, null, null, null, "closed",
    "2026-10-03T00:00:00.000Z", "2026-10-04T00:00:00.000Z", "2026-10-04T00:00:00.000Z", "coder");
  const insertEvent = store.db.prepare(
    "INSERT INTO turnless_issue_events VALUES(NULL,?,?,?,'coder','coder',?,?,?)",
  );
  insertEvent.run("old-e1", 7, "comment", "Looking now", "{}", "2026-10-01T01:00:00.000Z");
  insertEvent.run("old-e2", 7, "assign", "assigned coder", '{"owner":"native-coder"}', "2026-10-01T02:00:00.000Z");
  insertEvent.run("old-e3", 9, "close", "Fixed in 0.0.400", "{}", "2026-10-04T00:00:00.000Z");

  // The human views read an old Board without changing it.
  const list = humanIssueList(store, { state: "all" });
  NodeAssert.deepEqual(list.issues.map((i) => [i.number, i.stage, i.outcome, i.openWork]), [
    [7, "assigned", null, 0],
    [9, "closed", null, 0],
  ]);
  NodeAssert.deepEqual(list.outcomes, []);
  const old = humanIssueRead(store, "7");
  NodeAssert.deepEqual(old.events.map((e) => e.id), ["old-e1", "old-e2"]);
  NodeAssert.equal(old.wanted, null);
  NodeAssert.deepEqual(old.work, []);
  NodeAssert.deepEqual(old.timeline.map((e) => e.kind), ["opened", "comment", "assigned"]);
  NodeAssert.equal(humanIssueRead(store, 9).proof, "Fixed in 0.0.400");
  NodeAssert.ok(!columns().includes("wanted"), "reads never migrate");
  NodeAssert.ok(!table("turnless_outcomes"));

  // The first command adds the item columns and tables, and nothing else moves.
  run("opener", { command: "issue.comment", key: "c", issue: 7, body: "Still broken" });
  for (const name of ["wanted", "done_means", "outcome", "method_name", "method_version", "open_digest"])
    NodeAssert.ok(columns().includes(name), name);
  for (const name of ["turnless_outcomes", "turnless_issue_work", "turnless_item_events"])
    NodeAssert.ok(table(name), name);
  const read = run("coder", { command: "issue.read", issue: 7 });
  NodeAssert.equal(read.number, 7);
  NodeAssert.equal(read.title, "Old bug");
  NodeAssert.equal(read.owner, "native-coder");
  NodeAssert.deepEqual(read.events.map((e) => e.id).slice(0, 2), ["old-e1", "old-e2"]);
  NodeAssert.equal(read.events.length, 3);
  NodeAssert.equal(read.events[1].owner, "native-coder");
  NodeAssert.equal(run("coder", { command: "issue.read", issue: 9 }).events[0].body, "Fixed in 0.0.400");
  NodeAssert.equal(
    run("opener", { command: "issue.open", key: "n", title: "New", body: "b" }).number,
    10,
    "numbering continues",
  );
  // Running the migration again changes nothing.
  run("opener", { command: "issue.list" });
  NodeAssert.equal(store.db.prepare("SELECT count(*) AS n FROM turnless_issue_events").get().n, 4);
});

NodeTest.test("issue.open carries item fields and issue.update changes them", (t) => {
  const { run, wakes, clear } = fixture(t);
  const outcome = run("lead", {
    command: "outcome.create",
    key: "oc",
    title: "Acme alpha ships",
    measure: "10 paying users",
  });
  NodeAssert.equal(outcome.number, 1);
  NodeAssert.equal(outcome.state, "active");
  NodeAssert.equal(outcome.owner, "native-lead", "the creator's seat owns it by default");
  NodeAssert.deepEqual(
    run("lead", { command: "outcome.create", key: "oc", title: "Acme alpha ships", measure: "10 paying users" }),
    outcome,
  );
  NodeAssert.throws(
    () => run("lead", { command: "outcome.create", key: "oc", title: "Other", measure: "x" }),
    /conflicts/,
  );
  clear();
  run("lead", { command: "outcome.create", key: "oc2", title: "Card works", measure: "0 failures", owner: "coder" });
  NodeAssert.deepEqual(wakes().map((w) => [w.recipient, JSON.parse(w.metadata)]), [["coder", { outcome: 2 }]]);

  const item = {
    command: "issue.open",
    key: "o1",
    title: "Checkout",
    body: "Build checkout",
    wanted: "A user can pay",
    doneMeans: "A real card payment shows in Stripe",
    outcome: 1,
    method: { name: "ship-small", version: "2" },
  };
  const opened = run("opener", item);
  NodeAssert.equal(opened.number, 1);
  NodeAssert.equal(opened.wanted, "A user can pay");
  NodeAssert.equal(opened.doneMeans, "A real card payment shows in Stripe");
  NodeAssert.equal(opened.outcome, 1);
  NodeAssert.equal(opened.outcomeTitle, "Acme alpha ships");
  NodeAssert.deepEqual(opened.method, { name: "ship-small", version: "2" });
  NodeAssert.equal(opened.stage, "new");
  NodeAssert.deepEqual(run("opener", item), opened, "a replay answers the same item");
  NodeAssert.throws(() => run("opener", { ...item, wanted: "Other" }), /conflicts/);
  NodeAssert.throws(
    () => run("opener", { ...item, key: "o2", method: { name: "x" } }),
    /method version/,
  );

  run("lead", { command: "issue.assign", key: "a", issue: 1, owner: "coder" });
  clear();
  const update = { command: "issue.update", key: "u1", issue: 1, title: "Checkout v1", wanted: null, method: null };
  const updated = run("opener", update);
  NodeAssert.equal(updated.title, "Checkout v1");
  NodeAssert.equal(updated.wanted, null);
  NodeAssert.equal(updated.method, null);
  NodeAssert.equal(updated.doneMeans, "A real card payment shows in Stripe");
  NodeAssert.deepEqual(wakes().map((w) => w.recipient), ["coder"], "the owner hears what changed");
  NodeAssert.deepEqual(run("opener", update), updated);
  NodeAssert.throws(() => run("opener", { ...update, title: "Else" }), /conflicts/);
  NodeAssert.doesNotThrow(() => run("opener", item), "issue.open still replays after an update");
  NodeAssert.throws(
    () => run("coder2", { command: "issue.update", key: "u2", issue: 1, title: "Mine" }),
    /Only the lead, an administrator, the owner or the opener/,
  );
  NodeAssert.throws(() => run("opener", { command: "issue.update", key: "u3", issue: 1 }), /needs/);
  run("coder", { command: "issue.update", key: "u4", issue: 1, doneMeans: "Stripe shows it" });
  run("admin", { command: "issue.update", key: "u5", issue: 1, outcome: 2 });
  NodeAssert.equal(run("coder", { command: "issue.read", issue: 1 }).outcome, 2);
  run("lead", { command: "issue.update", key: "u6", issue: 1, outcome: "#1" });

  run("opener", { command: "issue.open", key: "o3", title: "Loose", body: "No outcome" });
  NodeAssert.deepEqual(run("coder", { command: "issue.list", outcome: 1 }).issues.map((i) => i.number), [1]);
  NodeAssert.deepEqual(run("coder", { command: "issue.list", outcome: "none" }).issues.map((i) => i.number), [2]);
  NodeAssert.deepEqual(run("coder", { command: "issue.list" }).outcomes.map((o) => [o.number, o.open]), [
    [1, 1],
    [2, 0],
  ]);

  NodeAssert.throws(
    () => run("coder2", { command: "outcome.update", key: "s0", outcome: 1, state: "achieved" }),
    /Only the lead, an administrator, the owner or the creator/,
  );
  const achieved = run("lead", { command: "outcome.update", key: "s1", outcome: 1, state: "achieved" });
  NodeAssert.equal(achieved.state, "achieved");
  NodeAssert.deepEqual(run("lead", { command: "outcome.update", key: "s1", outcome: 1, state: "achieved" }), achieved);
  NodeAssert.throws(
    () => run("opener", { command: "issue.open", key: "o4", title: "T", body: "B", outcome: 1 }),
    /achieved/,
  );
  NodeAssert.throws(() => run("opener", { command: "issue.update", key: "u7", issue: 2, outcome: 1 }), /achieved/);
  NodeAssert.deepEqual(run("coder", { command: "outcome.list" }).outcomes.map((o) => o.number), [2]);
  NodeAssert.deepEqual(
    run("coder", { command: "outcome.list", state: "all" }).outcomes.map((o) => [o.number, o.state]),
    [
      [2, "active"],
      [1, "achieved"],
    ],
  );
  NodeAssert.deepEqual(
    run("coder", { command: "issue.list" }).outcomes.map((o) => o.number).sort(),
    [1, 2],
    "an outcome the listed items serve stays in the groups",
  );
  const got = run("coder", { command: "outcome.get", outcome: "1" });
  NodeAssert.deepEqual(got.items.map((i) => i.number), [1]);
  NodeAssert.deepEqual(got.events.map((e) => e.body), ["marked it achieved"]);
  run("lead", { command: "outcome.update", key: "s2", outcome: 1, owner: "coder2", measure: "20 users" });
  NodeAssert.equal(run("coder", { command: "outcome.get", outcome: 1 }).ownerName, "coder2");

  const timeline = run("coder", { command: "issue.read", issue: 1 }).timeline;
  NodeAssert.deepEqual(
    timeline.map((e) => e.kind),
    ["opened", "assigned", "updated", "updated", "updated", "updated"],
  );
  NodeAssert.match(timeline[2].text, /retitled it "Checkout v1"; cleared what's wanted; cleared the method/);
});

NodeTest.test("work links to its item: named, from the parent task, and from the turn working it", (t) => {
  const { store, as, run } = fixture(t);
  run("opener", { command: "issue.open", key: "o1", title: "Card fails", body: "target_changed" });
  run("lead", { command: "issue.assign", key: "a", issue: 1, owner: "coder" });
  const assign = {
    command: "task.assign",
    key: "t1",
    id: "task-1",
    title: "Fix the card form",
    body: "Make the card form pay",
    owner: "coder",
    summary: "Fix the card form",
    issue: 1,
  };
  run("lead", assign);
  run("lead", assign);
  const links = () =>
    store.db
      .prepare("SELECT issue,kind,ref,actor,via FROM turnless_issue_work ORDER BY rowid")
      .all()
      .map((l) => ({ ...l }));
  NodeAssert.deepEqual(links(), [{ issue: 1, kind: "task", ref: "task-1", actor: "lead", via: "explicit" }]);
  let read = run("coder", { command: "issue.read", issue: 1 });
  NodeAssert.equal(read.stage, "working");
  NodeAssert.equal(read.openWork, 1);

  // A closed or missing item takes no work, and the task is not created.
  run("opener", { command: "issue.open", key: "o2", title: "Gone", body: "b" });
  run("opener", { command: "issue.close", key: "c2", issue: 2, body: "not needed" });
  NodeAssert.throws(() => run("lead", { ...assign, key: "t2", id: "task-2", issue: 2 }), /closed/);
  NodeAssert.throws(() => run("lead", { ...assign, key: "t3", id: "task-3", issue: 99 }), /not found/);
  NodeAssert.equal(store.db.prepare("SELECT count(*) AS n FROM turnless_tasks").get().n, 1);

  // coder starts task-1 in turn-1; its new work joins item #1 without naming it.
  NodeAssert.ok(beginDelivery(store, "task:task-1:1"));
  NodeAssert.equal(bindDeliveryTurn(store, "task:task-1:1", "turn-1"), true);
  const turn = { nativeTurnId: "turn-1" };
  const child = {
    command: "task.assign",
    title: "Check Stripe",
    body: "Look at the logs",
    owner: "coder2",
    summary: "Check Stripe",
  };
  run("coder", { ...child, key: "c1", id: "child-1", parentId: "task-1" }, turn);
  run("coder", { ...child, key: "c2", id: "child-2" }, turn);
  run("coder", { command: "todo.create", key: "q1", id: "todo-1", title: "Pick a card", ask: "Which card?" }, turn);
  run("coder", { command: "todo.create", key: "q2", id: "todo-2", title: "Unrelated", ask: "Lunch?" }, {
    nativeTurnId: "turn-other",
  });
  run("coder2", { ...child, owner: "coder", key: "c3", id: "child-3" }, turn);
  const item = resolveWorkItem(store, as("coder", turn), {});
  NodeAssert.deepEqual(item, { issue: 1, via: "inherited" });
  recordAgentRun(store, {
    runId: "run-1",
    projectId: "p",
    owner: "native-coder",
    skillId: "skill-research",
    skillName: "research",
    startedAt: store.now(),
    deadlineAt: "2026-11-19T00:00:00.000Z",
  });
  NodeAssert.equal(linkWork(store, as("coder"), item, "run", "run-1"), true);
  NodeAssert.equal(linkWork(store, as("coder"), item, "run", "run-1"), false);
  NodeAssert.deepEqual(
    links().map((l) => [l.kind, l.ref, l.via]),
    [
      ["task", "task-1", "explicit"],
      ["task", "child-1", "inherited"],
      ["task", "child-2", "inherited"],
      ["todo", "todo-1", "inherited"],
      ["run", "run-1", "inherited"],
    ],
    "other turns and other seats inherit nothing",
  );
  NodeAssert.equal(run("coder", { command: "issue.read", issue: 1 }).stage, "waiting");

  answerHumanTask(store, "p", {
    id: "todo-1",
    key: "ans",
    expectedVersion: 1,
    questionId: "question:todo-1:1",
    answer: "The Visa",
  });
  endAgentRun(store, { runId: "run-1", finished: true, text: "found it", silent: true });
  // endAgentRun stamps the wall clock; keep the test's clock.
  store.db.prepare("UPDATE turnless_agent_runs SET ended_at=? WHERE run_id='run-1'").run(store.now());
  run("coder", {
    command: "task.dispose",
    key: "d1",
    id: "child-1",
    expectedVersion: 1,
    disposition: "done",
    result: "Stripe logs show the card declined\nlong detail",
  });
  run("coder", { command: "task.cancel", key: "x2", id: "child-2", expectedVersion: 1, reason: "Not needed" });
  run("coder", { command: "issue.close", key: "close", issue: 1, body: "Paid with a real card, receipt r_1" });

  read = run("coder", { command: "issue.read", issue: 1 });
  NodeAssert.equal(read.stage, "closed");
  NodeAssert.equal(read.proof, "Paid with a real card, receipt r_1");
  NodeAssert.deepEqual(
    read.work.map((w) => [w.ref, w.state]),
    [
      ["task-1", "working"],
      ["child-1", "done"],
      ["child-2", "cancelled"],
      ["todo-1", "queued"],
      ["run-1", "finished"],
    ],
  );
  NodeAssert.equal(read.work[3].answer, "The Visa");
  const kinds = read.timeline.map((e) => e.kind);
  for (const kind of [
    "opened",
    "assigned",
    "task",
    "todo",
    "todo-answered",
    "run",
    "run-finished",
    "task-done",
    "task-cancelled",
    "closed",
  ])
    NodeAssert.ok(kinds.includes(kind), kind);
  NodeAssert.equal(kinds[0], "opened");
  NodeAssert.equal(kinds.at(-1), "closed");
  const text = (kind) => read.timeline.find((e) => e.kind === kind).text;
  NodeAssert.equal(text("task-done"), "finished the task: Check Stripe — Stripe logs show the card declined");
  NodeAssert.equal(text("task-cancelled"), "Task cancelled: Check Stripe — Not needed");
  NodeAssert.equal(text("todo-answered"), "answered: The Visa");
  NodeAssert.equal(read.timeline.find((e) => e.kind === "todo-answered").actorName, "Human");
  NodeAssert.equal(text("closed"), "closed with proof: Paid with a real card, receipt r_1");
  NodeAssert.equal(text("run"), "started Agent run research");
  NodeAssert.equal(text("run-finished"), "Agent run research finished");
  NodeAssert.ok(
    read.timeline.every((e, i, all) => i === 0 || all[i - 1].at <= e.at),
    "oldest first",
  );
  NodeAssert.deepEqual(humanIssueRead(store, 1).timeline, read.timeline);
  // task-1 still works, and the answered To-do went back to its owner: both open.
  const listed = humanIssueList(store, { state: "all" }).issues.find((i) => i.number === 1);
  NodeAssert.equal(listed.openWork, 2);
});

NodeTest.test("0494-63: an item's work record shows a run's tokens in three parts, and says what its driver left out", (t) => {
  const { store, as, run } = fixture(t);
  run("opener", { command: "issue.open", key: "o1", title: "Cut clips", body: "b" });
  const start = (runId) =>
    recordAgentRun(store, {
      runId,
      projectId: "p",
      owner: "native-coder",
      skillId: "skill-cut",
      skillName: "cut",
      startedAt: store.now(),
      deadlineAt: "2026-11-19T00:00:00.000Z",
    });
  for (const runId of ["claude-run", "codex-run", "no-split-run"]) {
    start(runId);
    NodeAssert.equal(linkWork(store, as("coder"), { issue: 1, via: "explicit" }, "run", runId), true);
  }
  // Claude: fresh input is input plus cache creation, and cache creation shows.
  recordAgentRunTokens(store, "claude-run", 52_000, "Total processed tokens, as its driver reported them.", {
    freshInput: 1_400,
    cacheCreation: 400,
    cachedInput: 48_000,
    output: 2_600,
  });
  // A later sample lowers nothing; the split only grows with the total.
  recordAgentRunTokens(store, "claude-run", 10, "Total processed tokens, as its driver reported them.", {
    freshInput: 5,
    cacheCreation: null,
    cachedInput: 5,
    output: 5,
  });
  // Codex: no cache creation figure.
  endAgentRun(store, {
    runId: "codex-run",
    finished: true,
    text: "done",
    silent: true,
    tokens: 9_000,
    tokensNote: "Total processed tokens, as its driver reported them.",
    tokenParts: { freshInput: 1_000, cacheCreation: null, cachedInput: 7_000, output: 1_000 },
  });
  // A driver with no split: the total stays, the parts say so.
  endAgentRun(store, {
    runId: "no-split-run",
    finished: true,
    text: "done",
    silent: true,
    tokens: 700,
    tokensNote: "Tokens of its largest turn: its driver reported no running total.",
  });
  const work = Object.fromEntries(
    run("coder", { command: "issue.read", issue: 1 }).work.map((w) => [w.ref, w]),
  );
  NodeAssert.equal(work["claude-run"].tokens, 52_000);
  NodeAssert.deepEqual(work["claude-run"].tokenParts, {
    freshInput: 1_400,
    cacheCreation: 400,
    cachedInput: 48_000,
    output: 2_600,
  });
  NodeAssert.equal(work["claude-run"].tokenPartsNote, "Cache creation is part of fresh input.");
  NodeAssert.equal(work["codex-run"].tokens, 9_000);
  NodeAssert.deepEqual(work["codex-run"].tokenParts, {
    freshInput: 1_000,
    cacheCreation: null,
    cachedInput: 7_000,
    output: 1_000,
  });
  NodeAssert.match(work["codex-run"].tokenPartsNote, /Not reported by its driver: cache creation\./);
  NodeAssert.equal(work["no-split-run"].tokens, 700);
  NodeAssert.equal(work["no-split-run"].tokenParts, null);
  NodeAssert.match(work["no-split-run"].tokenPartsNote, /no split/);
});

NodeTest.test("244 F1: issue authors use the same title as meetings", (t) => {
  const { dir, store, as, run } = fixture(t);
  const company = NodePath.join(dir, "company");
  NodeFS.mkdirSync(company);
  const setProfile = (displayName) =>
    NodeFS.writeFileSync(NodePath.join(company, "meeting-profile.json"),
      JSON.stringify({ displayName, aliases: [] }), { mode: 0o600 });
  const human = { ...as("opener"), actor: "human:desktop", nativeThreadId: undefined };
  const send = (input) => executeCommand(store, human, input);
  const start = (key) => run("lead", {
    command: "meeting.start", key, title: "Fixture meeting", members: [],
  }, { companyRoot: dir });

  const item = send({ command: "issue.open", key: "o", title: "Fixture issue", body: "b", owner: "coder" });
  send({ command: "issue.comment", key: "c", issue: item.number, body: "Earlier comment" });
  setProfile("Initial display label");
  const meeting = start("old");
  setProfile("Current display label");
  start("new");
  send({ command: "issue.comment", key: "d", issue: item.number, body: "Later comment" });
  send({ command: "issue.update", key: "u", issue: item.number, title: "Updated issue" });
  const line = send({ command: "meeting.say", meeting: meeting.id, body: "A later line" });
  recordMeetingDecision(store, human, meeting.id, line.message_id);
  send({ command: "meeting.close", meeting: meeting.id });
  run("coder", {
    command: "todo.create", key: "q", id: "fixture-todo", title: "Pick one", ask: "Which?", issue: item.number,
  });

  const read = humanIssueRead(store, item.number);
  NodeAssert.equal(read.openerName, "Current display label");
  NodeAssert.equal(humanIssueList(store, { state: "open" }).issues[0].openerName, read.openerName);
  NodeAssert.deepEqual(
    read.events.map((e) => [e.kind, e.actorName]),
    ["assign", "comment", "comment"].map((kind) => [kind, read.openerName]),
  );
  NodeAssert.deepEqual(
    read.timeline.filter((e) => e.actor === human.actor).map((e) => [e.kind, e.actorName]),
    ["opened", "assigned", "comment", "comment", "updated"].map((kind) => [kind, read.openerName]),
  );
  NodeAssert.match(read.timeline.find((e) => e.kind === "todo").text, /asked Current display label/);
  NodeAssert.equal(store.db.prepare("SELECT title FROM recipients WHERE id='human:desktop'").get().title,
    read.openerName);
});

NodeTest.test("244 F1: meeting start restores Human when the profile is removed", (t) => {
  const { dir, store, as, run } = fixture(t);
  const company = NodePath.join(dir, "company");
  const profile = NodePath.join(company, "meeting-profile.json");
  NodeFS.mkdirSync(company);
  NodeFS.writeFileSync(profile, JSON.stringify({ displayName: "Fixture label", aliases: [] }), {
    mode: 0o600,
  });
  const start = (key, extra) => {
    const { id } = run("lead", {
      command: "meeting.start", key, title: "Fixture meeting", members: [],
    }, extra);
    return meetingTranscript(store, as("lead"), id).members
      .find((member) => member.actor === "human:desktop").display_name;
  };

  NodeAssert.equal(start("configured", { companyRoot: dir }), "Fixture label");
  NodeFS.unlinkSync(profile);
  NodeAssert.equal(start("no-context", {}), "Fixture label");
  NodeAssert.equal(start("removed", { companyRoot: dir }), "Human");
});

NodeTest.test("244 F21: issue.update replays after an outcome is renamed and dropped", (t) => {
  const { run } = fixture(t);
  run("lead", { command: "outcome.create", key: "oc", title: "Original", measure: "m" });
  run("opener", { command: "issue.open", key: "o", title: "Fixture issue", body: "b" });
  const update = { command: "issue.update", key: "u", issue: 1, outcome: "#1" };
  const prior = run("opener", update);
  run("lead", { command: "outcome.update", key: "ou", outcome: 1, title: "Renamed", state: "dropped" });
  NodeAssert.deepEqual(run("opener", { ...update, outcome: 1 }), prior);
  NodeAssert.throws(() => run("opener", { ...update, outcome: null }), /conflicts/);
});

NodeTest.test("244 F21: issue.assign replays after the named seat is renamed and archived", (t) => {
  const { run, threads, wakes, clear } = fixture(t);
  run("opener", { command: "issue.open", key: "o", title: "Fixture issue", body: "b" });
  const assign = { command: "issue.assign", key: "a", issue: 1, owner: "coder", rank: 2 };
  const prior = run("lead", assign);
  clear();
  const seat = threads.find((thread) => thread.id === "native-coder");
  seat.title = "renamed";
  seat.archivedAt = "2026-11-19";
  NodeAssert.deepEqual(run("lead", assign), prior);
  NodeAssert.throws(() => run("lead", { ...assign, owner: "coder2" }), /conflicts/);
  NodeAssert.throws(() => run("lead", { ...assign, rank: 3 }), /conflicts/);
  NodeAssert.deepEqual(wakes(), []);
});

NodeTest.test("244 F21: outcome.update replays after the named seat is renamed and archived", (t) => {
  const { run, threads, clear, wakes } = fixture(t);
  run("lead", { command: "outcome.create", key: "oc", title: "Original", measure: "m" });
  const update = { command: "outcome.update", key: "ou", outcome: 1, owner: "coder" };
  const prior = run("lead", update);
  clear();
  const seat = threads.find((thread) => thread.id === "native-coder");
  seat.title = "renamed";
  seat.archivedAt = "2026-11-19";
  NodeAssert.deepEqual(run("lead", update), prior);
  NodeAssert.throws(() => run("lead", { ...update, owner: "coder2" }), /conflicts/);
  NodeAssert.deepEqual(wakes(), []);
});

NodeTest.test("244 F21: outcome.create detects a different requested owner under the same key", (t) => {
  const { run } = fixture(t);
  const create = { command: "outcome.create", key: "oc", title: "Original", measure: "m", owner: "coder" };
  run("lead", create);
  NodeAssert.throws(() => run("lead", { ...create, owner: "coder2" }), /conflicts/);
});

NodeTest.test("244 F21: outcome.create replays after the title changes", (t) => {
  const { run, threads } = fixture(t);
  const create = { command: "outcome.create", key: "oc", title: "Original", measure: "m", owner: "coder" };
  const prior = run("lead", create);
  run("lead", { command: "outcome.update", key: "ou", outcome: 1, title: "Renamed" });
  threads.find((thread) => thread.id === "native-coder").archivedAt = "2026-11-19";
  const read = run("lead", create);
  NodeAssert.equal(read.id, prior.id);
  NodeAssert.equal(read.title, "Renamed");
});

NodeTest.test("244 F23: an owner can update, close and reopen an owned issue without a lead", (t) => {
  const { run } = fixture(t);
  const send = (actor, input) => run(actor, input, { issueLead: undefined });
  send("opener", { command: "issue.open", key: "o", title: "Fixture issue", body: "b", owner: "coder" });
  const update = { command: "issue.update", key: "u", issue: 1, wanted: "m" };
  NodeAssert.throws(() => send("coder2", update), /No issue lead/);
  NodeAssert.equal(send("coder", update).wanted, "m");
  NodeAssert.equal(send("coder", { command: "issue.close", key: "c", issue: 1, body: "proof" }).state,
    "closed");
  NodeAssert.equal(send("coder", { command: "issue.reopen", key: "r", issue: 1, body: "again" }).state,
    "open");
});

NodeTest.test("244 F24: an open run from the original table can be ended", (t) => {
  const { store } = fixture(t);
  store.db.exec(`CREATE TABLE turnless_agent_runs (
    run_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, owner TEXT NOT NULL,
    skill_id TEXT NOT NULL, skill_name TEXT NOT NULL, started_at TEXT NOT NULL,
    deadline_at TEXT NOT NULL, ended_at TEXT, end_reason TEXT)`);
  store.db.prepare("INSERT INTO turnless_agent_runs VALUES(?,?,?,?,?,?,?,NULL,NULL)")
    .run("legacy-run", "p", "native-coder", "skill-fixture", "fixture", store.now(), store.now());
  NodeAssert.equal(openAgentRuns(store).length, 1);
  NodeAssert.equal(endAgentRun(store, { runId: "legacy-run", finished: true, text: "done", silent: true }), true);
  NodeAssert.deepEqual(openAgentRuns(store), []);
});

NodeTest.test("244: the opening line keeps its original title after two retitles", (t) => {
  const { run } = fixture(t);
  run("opener", { command: "issue.open", key: "o", title: "First title", body: "b" });
  run("opener", { command: "issue.update", key: "u1", issue: 1, title: "Second title" });
  run("opener", { command: "issue.update", key: "u2", issue: 1, title: "Third title" });
  const read = run("coder", { command: "issue.read", issue: 1 });
  NodeAssert.equal(read.title, "Third title");
  NodeAssert.equal(read.timeline[0].text, "opened #1: First title");
});

NodeTest.test("244: an old issue without an open digest can replay its original title after a retitle", (t) => {
  const { run, store } = fixture(t);
  const open = { command: "issue.open", key: "o", title: "First title", body: "b" };
  run("opener", open);
  store.db.prepare("UPDATE turnless_issues SET open_digest=NULL WHERE number=1").run();
  run("opener", { command: "issue.update", key: "u", issue: 1, title: "Second title" });
  NodeAssert.equal(run("opener", open).title, "Second title");
  NodeAssert.throws(() => run("opener", { ...open, title: "Second title" }), /conflicts/);
});

function linkFixtureRun(store, principal, issue, runId, options = {}) {
  recordAgentRun(store, {
    runId, projectId: "p", owner: "native-coder", skillId: "skill-fixture",
    skillName: "fixture", startedAt: store.now(), deadlineAt: "2026-11-30T00:00:00.000Z",
    ...options,
  });
  linkWork(store, principal, { issue, via: "explicit" }, "run", runId);
}

NodeTest.test("244 F22: issue.read carries each run's output and evidence once", (t) => {
  const { run, as, store } = fixture(t);
  run("opener", { command: "issue.open", key: "o", title: "Fixture issue", body: "b" });
  const reads = () => run("coder", { command: "issue.read", issue: 1 });
  const handbacks = [];
  for (const index of [1, 2, 3]) {
    const output = `Output ${index}: ${"sample ".repeat(160).trim()}`;
    const evidence = [`Evidence ${index}: ${"checked ".repeat(160).trim()}`];
    const done = { output, evidence, guessed: ["sample guess"], made: ["sample.txt"] };
    if (index === 2) Object.assign(done, { verdict: "back", reasons: ["sample reason"] });
    const runId = `fixture-run-${index}`;
    linkFixtureRun(store, as("coder"), 1, runId, {
      stays: true, issue: 1,
      ...(index === 2 ? { chain: { role: "review", maker: "fixture-run-1" } } : {}),
    });
    doneAgentRun(store, runId, done, store.now());
    NodeAssert.equal(reads().work.find((w) => w.ref === runId).output, output);
    const result = doneText(done);
    endAgentRun(store, { runId, finished: true, text: result + "\n\nExtra result detail", result });
    handbacks.push({ runId, output, evidence });
  }
  const read = reads();
  const json = JSON.stringify(read);
  if (process.env.BOARD_244_MEASURE) console.log(`244 issue.read three finished runs bytes=${Buffer.byteLength(json)}`);
  for (const { runId, output, evidence } of handbacks) {
    const work = read.work.find((w) => w.ref === runId);
    NodeAssert.equal(work.output, output);
    NodeAssert.deepEqual(work.evidence, evidence);
    NodeAssert.deepEqual(work.guesses, ["sample guess"]);
    NodeAssert.deepEqual(work.made, ["sample.txt"]);
    NodeAssert.match(work.result, /Extra result detail/);
    NodeAssert.equal(json.split(output).length - 1, 1, "output appears once");
    NodeAssert.equal(json.split(evidence[0]).length - 1, 1, "evidence appears once");
  }
  const verdict = read.timeline.find((entry) => entry.kind === "run-verdict");
  NodeAssert.deepEqual(verdict.reasons, ["sample reason"]);
  NodeAssert.doesNotMatch(verdict.text, /Evidence 2/);
});

NodeTest.test("244 review: a new verdict event keeps its reasons and stores evidence only in the hand-back", (t) => {
  const { store, as, run } = fixture(t);
  run("opener", { command: "issue.open", key: "o", title: "Fixture issue", body: "b" });
  linkFixtureRun(store, as("coder"), 1, "review", {
    stays: true, chain: { role: "review", maker: "fixture-maker" },
  });
  const reason = "Please label the section; evidence: in the report";
  const evidence = ["Fixture evidence"];
  doneAgentRun(store, "review", { verdict: "back", reasons: [reason], evidence });
  const event = store.db.prepare("SELECT text FROM turnless_agent_run_events WHERE kind='verdict'").get();
  NodeAssert.equal(event.text, `gave its verdict: back (fixture); reasons: ${reason}`);
  NodeAssert.deepEqual(humanIssueRead(store, 1).work[0].evidence, evidence);
});

NodeTest.test("244 review: a legacy truncated verdict keeps its reasons and reports long evidence once", (t) => {
  const { store, as, run } = fixture(t);
  run("opener", { command: "issue.open", key: "o", title: "Fixture issue", body: "b" });
  linkFixtureRun(store, as("coder"), 1, "review", {
    stays: true, chain: { role: "review", maker: "fixture-maker" },
  });
  const reason = "Please label the section; evidence: in the report";
  const evidence = Array.from({ length: 12 }, (_, index) =>
    `Proof ${index}: ${"sample check ".repeat(36)}`.trim());
  doneAgentRun(store, "review", { verdict: "back", reasons: [reason], evidence });
  const verdict = `gave its verdict: back (fixture); reasons: ${reason}`;
  const legacy = `${verdict}; evidence: ${evidence.join("; ")}`.slice(0, 4000);
  NodeAssert.equal(legacy.length, 4000);
  store.db.prepare("UPDATE turnless_agent_run_events SET text=? WHERE kind='verdict'").run(legacy);
  const read = humanIssueRead(store, 1);
  NodeAssert.deepEqual(read.work[0].evidence, evidence);
  NodeAssert.equal(read.work[0].events.find((event) => event.kind === "verdict").text, verdict);
  const json = JSON.stringify(read);
  for (const proof of evidence) NodeAssert.equal(json.split(proof).length - 1, 1);
});

NodeTest.test("244 review: a finished hand-back with no guesses has no result placeholder", (t) => {
  const { store, as, run } = fixture(t);
  run("opener", { command: "issue.open", key: "o", title: "Fixture issue", body: "b" });
  linkFixtureRun(store, as("coder"), 1, "maker", { stays: true });
  const done = { output: "Prepared three samples.", evidence: ["Checked output."] };
  doneAgentRun(store, "maker", done);
  endAgentRun(store, { runId: "maker", finished: true, text: doneText(done) });
  const [work] = humanIssueRead(store, 1).work;
  NodeAssert.equal(work.output, done.output);
  NodeAssert.equal(work.result, null);
});

NodeTest.test("244 F3: issue.list counts links without reading the whole work record", (t) => {
  const { run, as, store } = fixture(t);
  for (let issue = 1; issue <= 200; issue++) {
    run("opener", { command: "issue.open", key: `o${issue}`, title: `Fixture ${issue}`, body: "b", owner: "coder" });
    run("coder", { command: "todo.create", key: `q${issue}`, id: `todo-${issue}`, title: "Pick an option", ask: "Which option?", issue });
    for (const index of [1, 2, 3]) {
      const runId = `fixture-${issue}-${index}`;
      linkFixtureRun(store, as("coder"), issue, runId, { stays: true, issue });
      if (index !== 3 || issue % 2 === 0)
        endAgentRun(store, { runId, finished: true, text: "done", silent: true });
    }
  }
  const list = () => humanIssueList(store, { state: "all" });
  const expected = list();
  const readings = [];
  for (let i = 0; i < 11; i++) {
    const start = performance.now();
    const answer = list();
    readings.push(performance.now() - start);
    NodeAssert.deepEqual(answer, expected);
  }
  const prepare = store.db.prepare.bind(store.db);
  const queries = [];
  store.db.prepare = (query) => {
    queries.push(query);
    return prepare(query);
  };
  const listed = list();
  store.db.prepare = prepare;
  NodeAssert.equal(listed.issues.length, 200);
  for (const row of listed.issues) {
    const read = run("coder", { command: "issue.read", issue: row.number });
    NodeAssert.equal(row.stage, read.stage);
    NodeAssert.equal(row.openWork, read.openWork);
  }
  if (process.env.BOARD_244_MEASURE) {
    const digest = NodeCrypto.createHash("sha256").update(JSON.stringify(listed)).digest("hex");
    const median = readings.sort((a, b) => a - b)[5].toFixed(2);
    console.log(
      `244 issue.list 200 issues median_ms=${median} queries=${queries.length} sha256=${digest}`,
    );
  }
  NodeAssert.ok(
    queries.filter((query) => query.includes("turnless_item_events")).length <= 2,
    "issue.list reads workflow data in at most two queries for all 200 issues",
  );
  NodeAssert.equal(
    queries.some((query) =>
      /turnless_agent_run_events|turnless_step_receipts|task-answer/.test(query),
    ),
    false,
    "issue.list reads no run events, receipts or To-do answers",
  );
});

NodeTest.test("0315: ordinary issue commands refuse workflow publication and attachment", (t) => {
  const { run, wakes } = fixture(t);
  const workflow = { name: "Ship a change", version: 1 };
  NodeAssert.throws(
    () =>
      run("opener", {
        command: "issue.open",
        key: "bypass",
        title: "Sample",
        body: "Sample body",
        workflow,
      }),
    /workflow.*draft/i,
    "A workflow issue must enter through the private draft path",
  );
  NodeAssert.equal(wakes().length, 0);
  const ordinary = run("opener", {
    command: "issue.open",
    key: "ordinary",
    title: "Ordinary",
    body: "Sample body",
  });
  NodeAssert.throws(
    () =>
      run("opener", {
        command: "issue.update",
        key: "attach",
        issue: ordinary.number,
        workflow,
      }),
    /workflow.*draft/i,
    "An already-open issue cannot become a workflow draft",
  );
});

NodeTest.test("0315: waiting workflow holds new work through all three item links", (t) => {
  const { run, store, as } = fixture(t);
  const item = run("opener", {
    command: "issue.open",
    key: "sample",
    title: "Sample",
    body: "A small change",
    owner: "native-coder",
  });
  const task = run("opener", {
    command: "task.assign",
    id: "parent",
    key: "parent",
    issue: item.number,
    owner: "coder",
    title: "Inspect sample",
    body: "Inspect it.",
    summary: "Inspect sample.",
  });
  store.db
    .prepare("UPDATE turnless_tasks SET state='working',turn_id='turn-sample' WHERE id=?")
    .run(task.id);
  const record = (phase) =>
    store.db
      .prepare(
        "INSERT INTO turnless_item_events(id,issue,kind,actor,actor_name,body,data,created_at) VALUES(?,?,'step.asked','coder','Coder','Waiting',?,?)",
      )
      .run(
        phase,
        item.number,
        JSON.stringify({
          index: 1,
          phase,
          workflow: {
            name: "Sample workflow",
            version: 1,
            steps: [{ name: "Check", waitsOn: "you", movesWhen: "You approve" }],
          },
        }),
        store.now(),
      );
  record("waiting");
  NodeAssert.equal(
    nextDeliveries(store, "p").some((delivery) => delivery.taskId === task.id),
    false,
  );
  for (const input of [{ issue: item.number }, { parentId: task.id }, {}]) {
    NodeAssert.throws(
      () => resolveWorkItem(store, as("coder", { nativeTurnId: "turn-sample" }), input),
      /Sample waits at step 1 on the company owner/,
      "An approval holds new work even when the item is inherited",
    );
  }
  store.db
    .prepare(
      "UPDATE turnless_message_deliveries SET state='delivered',command_id='wake-sample' WHERE recipient='coder'",
    )
    .run();
  const unrelated = run(
    "coder",
    {
      command: "todo.create",
      key: "unrelated",
      id: "unrelated",
      title: "Unrelated action",
      ask: "Please inspect another sample.",
    },
    { nativeWakeId: "wake-sample", nativeTurnId: "unrelated-turn" },
  );
  NodeAssert.ok(unrelated.id, "An issue wake leaves unrelated work available");
  NodeAssert.ok(!humanIssueRead(store, item.number).work.some(({ ref }) => ref === unrelated.id));
  NodeAssert.equal(humanIssueRead(store, item.number).step.phase, "waiting");
  record("working");
  NodeAssert.equal(resolveWorkItem(store, as("coder"), { parentId: task.id }).issue, item.number);
  NodeAssert.equal(
    nextDeliveries(store, "p").find((delivery) => delivery.taskId === task.id)?.taskId,
    task.id,
  );
});

for (const actor of ["coder", "admin"]) {
  NodeTest.test(`0315 R4: ${actor} cannot reassign a workflow approval card`, async (t) => {
    const { run, store } = fixture(t);
    const { installWorkflowSchema } = await import("../modules/coordination/workflow-drafts.mjs");
    const { recordStep } = await import("../modules/coordination/workflow-steps.mjs");
    const { number } = run("opener", {
      command: "issue.open",
      key: "sample",
      title: "Sample",
      body: "A synthetic item.",
      owner: "native-coder",
    });
    installWorkflowSchema(store);
    recordStep(
      store,
      number,
      "coder",
      "step.started",
      "Sample",
      {
        workflow: {
          steps: [
            { kind: "work", name: "Prepare" },
            { kind: "ownerYes", name: "Sample", waitsOn: "you", movesWhen: "Approved" },
            { kind: "work", name: "Finish" },
          ],
        },
        phase: "working",
        index: 1,
        round: 0,
      },
      "sample",
    );
    run("coder", { command: "step.handIn", key: "prepare", issue: number, proof: "Prepared." });
    const { ref } = humanIssueRead(store, number).work.find(({ kind }) => kind === "todo");
    const before = run("coder", { command: "task.get", id: ref });
    NodeAssert.throws(
      () =>
        run(actor, {
          command: "task.reassign",
          key: "move",
          id: ref,
          expectedVersion: before.version,
          owner: "coder2",
        }),
      /Answer the workflow question on its card/,
    );
    answerHumanTask(store, "p", {
      id: ref,
      key: "accept",
      expectedVersion: before.version,
      questionId: before.question.id,
      answer: "Ok",
    });
    NodeAssert.equal(humanIssueRead(store, number).step.index, 3);
  });
}

NodeTest.test(
  "0315: draft snapshots and the named seat's publication receipt move the same workflow",
  async (t) => {
    const { run, store, as, wakes } = fixture(t);
    const answer = (id, value) => {
      const task = run("coder", { command: "task.get", id });
      return answerHumanTask(store, "p", {
        id,
        key: id + ":answer",
        expectedVersion: task.version,
        questionId: task.question.id,
        answer: value,
      });
    };
    const proposal = run("coder", {
      command: "workflow.propose",
      key: "sample",
      name: "Sample workflow",
      reason: "Ship a change.",
      change: {
        github: {
          seat: "native-coder2",
          login: "sample-executor",
          vaultPath: "/sample/github",
          techLead: "sample-lead",
          reviewer: "sample-reviewer",
          reviewBot: "sample-bot[bot]",
        },
        steps: [
          "ownerYes",
          "ownerYes",
          "outsideYes",
          "ownerYes",
          "conditions",
          "outsideYes",
          "ownerYes",
        ].map((kind, index) => ({
          kind,
          name: "Step " + (index + 1),
          waitsOn: "the reviewer",
          movesWhen: "Approved",
        })),
      },
    });
    answer(proposal.id, "Accept");
    const {
      beginWorkflowPublication,
      finishWorkflowPublication,
      workflowActionContext,
      observeWorkflowPulls,
      recordWorkflowReadFailure,
      reserveWorkflowAction,
      settleWorkflowAction,
    } = await import("../modules/coordination/workflow-actions.mjs");
    const { openIssue } = await import("../modules/coordination/issues.mjs");

    const first = run("coder", {
      command: "issue.draft",
      key: "sample",
      workflow: { name: "Sample workflow", version: 1 },
      title: "Sample A",
      body: "First sample body",
      owner: "native-coder",
      repository: { slug: "sample-org/sample-repo", id: "12345" },
      headRef: "sample-change",
    });
    NodeAssert.deepEqual(run("coder", { command: "issue.list" }).issues, []);
    NodeAssert.equal(wakes().length, 0);
    NodeAssert.throws(
      () => run("opener", { command: "issue.readDraft", draft: first.id }),
      /draft not found/i,
    );
    const github = as("coder2");
    NodeAssert.throws(
      () => beginWorkflowPublication(store, github, first.id),
      /approve this version/,
    );
    const firstQuestion = first.id + ":approval:1";
    const card = run("admin", { command: "task.get", id: firstQuestion });
    NodeAssert.doesNotMatch(card.question.text, /First sample body/);
    NodeAssert.throws(
      () =>
        run("admin", {
          command: "task.answer",
          id: firstQuestion,
          key: "relay",
          expectedVersion: card.version,
          questionId: card.question.id,
          answer: "Ok",
        }),
      /Only the company owner passes step 1/,
    );
    answer(firstQuestion, "Ok");
    NodeAssert.deepEqual(
      store.db
        .prepare("SELECT recipient FROM turnless_message_deliveries WHERE message_id=?")
        .get(`workflow-answer:${firstQuestion}`).recipient,
      "coder",
    );
    const changed = run("coder", {
      command: "issue.editDraft",
      key: "edit",
      draft: first.id,
      version: first.version,
      title: "Sample B",
    });
    NodeAssert.notEqual(changed.digest, first.digest);
    NodeAssert.throws(
      () => beginWorkflowPublication(store, github, first.id),
      /approve this version/,
    );
    answer(first.id + ":approval:2", "Ok");
    NodeAssert.throws(
      () => beginWorkflowPublication(store, as("admin"), first.id),
      /named GitHub seat/,
    );
    const operation = beginWorkflowPublication(store, github, first.id);
    NodeAssert.equal(operation.reconcile, false);
    NodeAssert.equal(beginWorkflowPublication(store, github, first.id).reconcile, true);
    const receipt = {
      repositoryId: "12345",
      number: 9,
      url: "https://github.com/sample-org/sample-repo/issues/9",
    };
    const exec = store.db.exec.bind(store.db);
    store.db.exec = (sql) => {
      if (sql === "COMMIT") throw Error("Fixture refused the outer SQLite COMMIT");
      return exec(sql);
    };
    try {
      NodeAssert.throws(
        () =>
          store.tx(() =>
            finishWorkflowPublication(store, github, first.id, receipt, openIssue, operation.at),
          ),
        /Fixture refused the outer SQLite COMMIT/,
      );
    } finally {
      store.db.exec = exec;
    }
    NodeAssert.deepEqual(run("coder", { command: "issue.list" }).issues, []);
    NodeAssert.equal(wakes().length, 0);
    NodeAssert.equal(beginWorkflowPublication(store, github, first.id).reconcile, true);
    const result = finishWorkflowPublication(
      store,
      github,
      first.id,
      receipt,
      openIssue,
      operation.at,
    );
    NodeAssert.deepEqual(beginWorkflowPublication(store, github, first.id).receipt, result);
    const issue = humanIssueRead(store, result.issue);
    NodeAssert.equal(issue.title, "Sample B");
    NodeAssert.equal(issue.step.index, 2);
    NodeAssert.equal(issue.steps[0].passed, "read");
    NodeAssert.equal(wakes().length, 1);
    const question = issue.work.find((work) => work.kind === "todo");
    for (const command of ["task.cancel", "task.dispose"]) {
      NodeAssert.throws(
        () =>
          run("coder", {
            command,
            id: question.ref,
            key: command,
            expectedVersion: 1,
            ...(command === "task.cancel"
              ? { reason: "Clear the sample card" }
              : { outcome: "done" }),
          }),
        /workflow question/i,
        `${command} must keep the workflow question open`,
      );
    }
    const sentCard = run("coder", { command: "task.get", id: question.ref });
    const sentAnswer = {
      id: question.ref,
      key: "sent",
      expectedVersion: sentCard.version,
      questionId: sentCard.question.id,
      answer: "Sent",
    };
    const sent = answerHumanTask(store, "p", sentAnswer);
    NodeAssert.deepEqual(answerHumanTask(store, "p", sentAnswer), sent);
    NodeAssert.equal(wakes().length, 2);
    NodeAssert.equal(wakes().at(-1).recipient, "coder");
    NodeAssert.equal(humanIssueRead(store, result.issue).step.index, 3);
    const action = (actor, what) => workflowActionContext(store, actor, result.issue, what);
    const pull = {
      number: 11,
      repositoryId: "12345",
      headRepositoryId: "12345",
      headRef: "sample-change",
      url: "https://github.com/sample-org/sample-repo/pull/11",
      head: "a".repeat(40),
      createdAt: store.now(),
      mergedAt: null,
      requests: [],
    };
    const early = {
      ...pull,
      number: 10,
      mergedAt: store.now(),
      requests: [{ id: "early", at: store.now() }],
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      observeWorkflowPulls(store, github, action(github, "read"), { pulls: [early] });
    }
    NodeAssert.equal(humanIssueRead(store, result.issue).step.index, 3);
    NodeAssert.equal(humanIssueRead(store, result.issue).workflowWarnings.length, 3);
    NodeAssert.equal(run("opener", { command: "issue.list" }).issues[0].workflowWarnings.length, 3);
    NodeAssert.throws(() => action(github, "open"), /Step 4/);
    NodeAssert.throws(() => action(github, "requestReviewer"), /Step 5/);
    NodeAssert.throws(() => action(github, "merge"), /Step 7/);
    run("coder", {
      command: "step.source",
      key: "source",
      issue: result.issue,
      url: "https://example.invalid/sample-approval",
    });
    const waiting = humanIssueRead(store, result.issue);
    answer(waiting.work.find((work) => work.title === "Did the tech lead say yes?").ref, "Confirm");
    const approved = humanIssueRead(store, result.issue);
    NodeAssert.equal(approved.step.index, 4);
    NodeAssert.equal(approved.step.phase, "working");
    run("coder", {
      command: "step.handIn",
      key: "draft-pr",
      issue: result.issue,
      proof: { title: "Sample PR", body: "Synthetic description", head: pull.head },
    });
    const questionOf = (title) =>
      humanIssueRead(store, result.issue).work.findLast(
        (work) => work.title === title && work.state === "waiting",
      ).ref;
    answer(questionOf("Ok this PR?"), "Ok");
    const approvedPR = humanIssueRead(store, result.issue);
    NodeAssert.equal(approvedPR.step.waitsOn, "sample-executor");
    const openTask = approvedPR.work.find(
      ({ title }) => title === "Open the approved pull request",
    );
    NodeAssert.equal(openTask.owner, "coder2");
    NodeAssert.ok(nextDeliveries(store, "p").some(({ taskId }) => taskId === openTask.ref));
    const settle = (what, receipt) => {
      const context = action(github, what);
      const operation = reserveWorkflowAction(store, github, context, what);
      return settleWorkflowAction(store, github, context, what, operation, receipt);
    };
    const openContext = action(github, "open");
    const time = store.now;
    store.now = () => new Date(Date.parse(time()) + 500).toISOString();
    const openOperation = reserveWorkflowAction(store, github, openContext, "open");
    store.now = time;
    pull.createdAt = new Date(Math.floor(Date.parse(openOperation.at) / 1000) * 1000).toISOString();
    observeWorkflowPulls(store, github, action(github, "read"), {
      pulls: [{ ...pull, matchesWorkflowOpen: true }],
    });
    NodeAssert.equal(
      humanIssueRead(store, result.issue).workflowWarnings.length,
      3,
      "an in-flight app open in the same second must not be red",
    );
    settleWorkflowAction(store, github, openContext, "open", openOperation, pull);
    const observeReadiness = (readiness) =>
      observeWorkflowPulls(store, github, action(github, "read"), { pulls: [pull], readiness });
    observeReadiness({ kind: "pending" });
    NodeAssert.equal(
      humanIssueRead(store, result.issue).work.some(
        ({ title }) => title === "Repair pull request checks",
      ),
      false,
    );
    const red = "Step 5 waits for successful checks on this revision.";
    observeReadiness({ kind: "failed", reason: red });
    observeReadiness({ kind: "failed", reason: red });
    const blocked = humanIssueRead(store, result.issue);
    NodeAssert.equal(blocked.step.reason, red);
    const repairs = blocked.work.filter(({ title }) => title === "Repair pull request checks");
    NodeAssert.equal(repairs.length, 1);
    NodeAssert.equal(repairs[0].owner, "coder");
    NodeAssert.ok(nextDeliveries(store, "p").some(({ taskId }) => taskId === repairs[0].ref));
    store.db
      .prepare("UPDATE turnless_tasks SET state='working',turn_id='repair-turn' WHERE id=?")
      .run(repairs[0].ref);
    const repairTurn = as("coder", { nativeTurnId: "repair-turn" });
    const issueRef = { issue: result.issue };
    NodeAssert.throws(() => resolveWorkItem(store, as("coder"), issueRef, true), /waits at step 5/);
    NodeAssert.throws(() => resolveWorkItem(store, repairTurn, issueRef), /waits at step 5/);
    recordWorkflowReadFailure(store, github, action(github, "read"));
    NodeAssert.ok(
      action(github, "read").state.authorization.some(({ ref }) => ref === repairs[0].ref),
    );
    observeReadiness({ kind: "failed", reason: red });
    NodeAssert.ok(
      action(github, "read").state.authorization.some(({ ref }) => ref === repairs[0].ref),
    );
    NodeAssert.ok(
      action(github, "read").state.authorization.every(
        ({ ref }) => !ref.startsWith("workflow-read-repair:"),
      ),
    );
    const repairRun = resolveWorkItem(store, repairTurn, issueRef, true);
    NodeAssert.equal(repairRun.repairFrom, repairs[0].ref);
    linkWork(store, repairTurn, repairRun, "run", "repair-run");
    const { linkedWorkflowHold } = await import("../modules/coordination/workflow-steps.mjs");
    NodeAssert.equal(linkedWorkflowHold(store.db, "run", "repair-run", "coder"), null);
    const reviewRun = resolveWorkItem(store, as("coder"), issueRef, false, "repair-run");
    NodeAssert.equal(reviewRun.repairFrom, repairs[0].ref);
    linkWork(store, as("coder"), reviewRun, "run", "repair-review-run");
    NodeAssert.equal(linkedWorkflowHold(store.db, "run", "repair-review-run", "coder"), null);
    store.db.prepare("UPDATE turnless_tasks SET state='done' WHERE id=?").run(repairs[0].ref);
    observeReadiness({ kind: "failed", reason: red });
    const retried = humanIssueRead(store, result.issue).work.filter(
      ({ title }) => title === "Repair pull request checks",
    );
    NodeAssert.equal(retried.length, 2);
    NodeAssert.ok(nextDeliveries(store, "p").some(({ taskId }) => taskId === retried.at(-1).ref));
    observeReadiness(null);
    observeReadiness(null);
    const ready = humanIssueRead(store, result.issue);
    NodeAssert.equal(ready.step.waitsOn, "sample-executor");
    NodeAssert.equal(ready.step.reason, undefined);
    NodeAssert.match(
      linkedWorkflowHold(store.db, "run", "repair-run", "coder").status,
      /held at step 5/,
    );
    const reviews = ready.work.filter(({ title }) => title === "Request the named reviewer");
    NodeAssert.equal(reviews.length, 1);
    NodeAssert.equal(reviews[0].owner, "coder2");
    NodeAssert.ok(nextDeliveries(store, "p").some(({ taskId }) => taskId === reviews[0].ref));
    const request = { id: "sample-request", at: store.now(), head: pull.head, number: pull.number };
    settle("requestReviewer", request);
    const rejection = {
      id: "sample-rework",
      state: "CHANGES_REQUESTED",
      head: pull.head,
      at: store.now(),
      brief: "",
      url: pull.url,
    };
    const warningCount = humanIssueRead(store, result.issue).workflowWarnings.length;
    for (const attempt of [1, 2]) {
      observeWorkflowPulls(store, github, action(github, "read"), {
        pulls: [{ ...pull, requests: [request] }],
        review: rejection,
      });
      const returned = humanIssueRead(store, result.issue);
      NodeAssert.equal(returned.step.index, 5, `step 6 no, attempt ${attempt}`);
      NodeAssert.equal(returned.step.backCount, 1);
      NodeAssert.equal(returned.workflowWarnings.length, warningCount);
      NodeAssert.equal(
        returned.work.filter(({ title }) => title === "Address the requested changes").length,
        1,
      );
    }
    recordWorkflowReadFailure(store, github, action(github, "read"));
    observeReadiness(null);
    NodeAssert.ok(
      action(github, "read").state.authorization.some(({ ref }) => ref.endsWith(":sample-rework")),
    );
    pull.head = "b".repeat(40);
    observeWorkflowPulls(store, github, action(github, "read"), {
      pulls: [{ ...pull, requests: [request] }],
      readiness: null,
    });
    NodeAssert.equal(action(github, "read").state.readiness, null);
    observeReadiness(null);
    const nextRequest = { ...request, id: "sample-request-next", at: store.now(), head: pull.head };
    settle("requestReviewer", nextRequest);
    observeWorkflowPulls(store, github, action(github, "read"), {
      pulls: [{ ...pull, requests: [request, nextRequest] }],
      review: {
        id: "approved",
        state: "APPROVED",
        head: pull.head,
        at: store.now(),
        brief: "",
        url: pull.url,
      },
    });
    const mergeTitle = "Merge Sample B?";
    answer(questionOf(mergeTitle), "Not yet");
    NodeAssert.throws(() => action(github, "merge"), /Step 7/);
    answer(questionOf(mergeTitle), "Merge");
    NodeAssert.throws(() => action(as("coder"), "merge"), /named GitHub seat/);
    NodeAssert.equal(humanIssueRead(store, result.issue).step.phase, "working");
    NodeAssert.equal(settle("merge", { merged: true, sha: "b".repeat(40) }).merged, true);
    NodeAssert.equal(humanIssueRead(store, result.issue).step.phase, "working");
    run("coder", {
      command: "step.handIn",
      key: "report",
      issue: result.issue,
      proof: "Recorded merge reported.",
    });
    NodeAssert.equal(humanIssueRead(store, result.issue).step.phase, "complete");
  },
);

NodeTest.test(
  "0315 R2: a three-step workflow holds only at its recorded owner approval",
  async (t) => {
    const { run, store, as, wakes } = fixture(t);
    const answer = (id, value) => {
      const task = run("coder", { command: "task.get", id });
      return answerHumanTask(store, "p", {
        id,
        key: id + ":answer",
        expectedVersion: task.version,
        questionId: task.question.id,
        answer: value,
      });
    };
    const proposal = run("coder", {
      command: "workflow.propose",
      key: "three-step",
      name: "Sample approval",
      reason: "Approve a sample.",
      change: {
        github: {
          seat: "native-coder2",
          login: "sample-executor",
          vaultPath: "/sample/github",
          techLead: "sample-lead",
          reviewer: "sample-reviewer",
          reviewBot: "sample-bot[bot]",
        },
        steps: [
          {
            kind: "work",
            name: "Prepare",
            waitsOn: "the item owner",
            movesWhen: "Preparation is complete",
          },
          { kind: "ownerYes", name: "Sample", waitsOn: "you", movesWhen: "You approve the sample" },
          {
            kind: "work",
            name: "Deliver",
            waitsOn: "the item owner",
            movesWhen: "Delivery is complete",
          },
        ],
      },
    });
    answer(proposal.id, "Accept");
    const draftInput = {
      command: "issue.draft",
      key: "discard",
      workflow: { name: "Sample approval", version: 1 },
      title: "Sample",
      body: "A synthetic draft.",
      owner: "native-coder",
      repository: { slug: "sample-org/sample-repo", id: "12345" },
      headRef: "sample-change",
    };
    const discard = run("coder", draftInput);
    const discarded = { command: "issue.dropDraft", draft: discard.id, version: discard.version };
    NodeAssert.throws(() => run("opener", discarded), /draft not found/i);
    NodeAssert.throws(() => run("coder", { ...discarded, version: 0 }), /draft changed/i);
    NodeAssert.equal(run("coder", discarded).dropped, true);
    NodeAssert.throws(
      () => run("coder", { command: "issue.readDraft", draft: discard.id }),
      /draft not found/i,
    );
    NodeAssert.equal(
      run("coder", { command: "task.get", id: discard.id + ":approval:1" }).state,
      "done",
    );
    NodeAssert.equal(wakes().length, 0);

    const draft = run("coder", { ...draftInput, key: "publish" });
    const github = as("coder2");
    answer(draft.id + ":approval:1", "Ok");
    const { beginWorkflowPublication, finishWorkflowPublication, workflowActionContext } =
      await import("../modules/coordination/workflow-actions.mjs");
    const { installIssueSchema, openIssue } = await import("../modules/coordination/issues.mjs");
    installIssueSchema(store);
    const operation = beginWorkflowPublication(store, github, draft.id);
    NodeAssert.throws(
      () => run("coder", { ...discarded, draft: draft.id, version: draft.version }),
      /sealed for publication/,
    );
    const { issue } = finishWorkflowPublication(
      store,
      github,
      draft.id,
      {
        repositoryId: "12345",
        number: 9,
        url: "https://github.com/sample-org/sample-repo/issues/9",
      },
      openIssue,
      operation.at,
    );
    const read = () => humanIssueRead(store, issue);
    NodeAssert.equal(read().step.phase, "working");
    NodeAssert.equal(read().step.index, 1);
    NodeAssert.equal(read().step.total, 3);
    NodeAssert.throws(() => workflowActionContext(store, github, issue, "open"), /Step 4/);
    const task = run("coder", {
      command: "task.assign",
      key: "later",
      id: "later",
      issue,
      owner: "coder2",
      title: "Deliver the sample",
      body: "Deliver the approved sample.",
      summary: "Deliver the approved sample.",
    });
    const handIn = (key) =>
      run("coder", { command: "step.handIn", key, issue, proof: "Work complete." });
    handIn("prepare");
    const waiting = read();
    NodeAssert.equal(waiting.step.index, 2);
    NodeAssert.equal(waiting.steps[0].passed, "work");
    NodeAssert.equal(waiting.step.phase, "waiting");
    NodeAssert.match(waiting.work.find(({ ref }) => ref === task.id).hold, /held at step 2/);
    NodeAssert.ok(!nextDeliveries(store, "p").some(({ taskId }) => taskId === task.id));
    const question = waiting.work.find(({ title }) => title === "Approve Sample?");
    const data = run("admin", { command: "task.get", id: question.ref });
    NodeAssert.throws(
      () =>
        run("admin", {
          command: "task.answer",
          id: question.ref,
          key: "bypass-approval",
          expectedVersion: data.version,
          questionId: data.question.id,
          answer: "Ok",
        }),
      /Only the company owner passes step 2/,
    );
    answer(question.ref, "Send back");
    NodeAssert.equal(read().step.phase, "working");
    NodeAssert.equal(read().step.index, 2);
    NodeAssert.ok(read().work.every(({ kind, state }) => kind !== "todo" || state !== "waiting"));
    handIn("prepare-again");
    const revisedQuestion = read().work.find(
      ({ title, state }) => title === "Approve Sample?" && state === "waiting",
    );
    const beforeTransfer = run("coder", { command: "task.get", id: revisedQuestion.ref });
    const transferred = store.tx(() =>
      transferSeatTasks(
        store,
        as("admin"),
        ["coder", "native-coder"],
        { actor: "coder2", projectId: "p", id: "native-coder2" },
        "sample-retirement",
      ),
    );
    NodeAssert.equal(transferred.owned, 1);
    const transferredCard = run("coder2", { command: "task.get", id: revisedQuestion.ref });
    NodeAssert.equal(transferredCard.owner, "coder2");
    NodeAssert.equal(transferredCard.state, "waiting");
    NodeAssert.deepEqual(transferredCard.question, beforeTransfer.question);
    answer(revisedQuestion.ref, "Ok");
    NodeAssert.equal(read().step.phase, "working");
    NodeAssert.equal(read().step.index, 3);
    NodeAssert.ok(nextDeliveries(store, "p").some(({ taskId }) => taskId === task.id));
    handIn("prepare");
    NodeAssert.equal(read().step.phase, "working");
    handIn("deliver");
    handIn("deliver");
    NodeAssert.equal(read().step.phase, "complete");
  },
);
