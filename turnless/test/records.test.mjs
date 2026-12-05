// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { installCoordinationSource } from "../modules/coordination/source-schema.mjs";
import {
  answerHumanTask,
  bindTaskMembers,
  installTaskSchema,
  setTaskProjectEnabled,
} from "../modules/coordination/tasks.mjs";
import { installRosterSchema } from "../modules/coordination/roster.mjs";
import { executeCommand } from "../modules/coordination/commands.mjs";
import {
  memoryView,
  searchBoard,
  whereYouAre,
  whereYouAreView,
  companyRules,
  ownerDisplayName,
} from "../modules/coordination/records.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "turnless-records-"));
  let time = Date.parse("2026-10-05T00:00:00.000Z");
  const store = new BoardStore({ path: join(dir, "board.sqlite"), clock: () => time });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true });
  });
  const actors = ["operator", "owner", "service", "worker"];
  store.register(actors.map((id) => ({ id, title: `${id} seat` })));
  installCoordinationSource(store);
  installTaskSchema(store);
  setTaskProjectEnabled(store, "p", true);
  bindTaskMembers(
    store,
    "p",
    actors.map((actor) => ({ actor, nativeThreadId: `thread-${actor}` })),
  );
  installRosterSchema(store);
  const seat = store.db.prepare(
    "INSERT OR REPLACE INTO turnless_agent_roster VALUES('p',?,?,?,'active',1)",
  );
  seat.run("thread-operator", "Operator", "owner");
  seat.run("thread-owner", "owner", "thread-operator");
  seat.run("thread-service", "Infrastructure service", "thread-operator");
  seat.run("thread-worker", "worker", "thread-owner");
  const rosterThreads = actors.map((actor) => ({
    id: `thread-${actor}`,
    projectId: "p",
    title: `${actor} seat`,
  }));
  const principal = (actor, admin = false) => ({
    actor,
    projectId: "p",
    memberIds: actors,
    nativeThreadId: `thread-${actor}`,
    rosterThreads,
    rosterAdministrators: admin ? [`thread-${actor}`] : [],
  });
  const advance = (ms) => {
    time += ms;
  };
  return { store, principal, advance };
}

const record = (input) => ({ command: "decision.record", decidedBy: "user", ...input });

test("admins and owners record decisions; they are replaced, never edited", (t) => {
  const { store, principal, advance } = fixture(t);
  assert.throws(
    () => executeCommand(store, principal("worker"), record({ key: "k", text: "No." })),
    /Only administrators and owners/,
  );
  const domain = executeCommand(
    store,
    principal("operator", true),
    record({
      key: "example-domain",
      text: "example.invalid exists; use it.",
      source: "the user in chat",
    }),
  );
  assert.deepEqual(domain, {
    id: "d-1",
    text: "example.invalid exists; use it.",
    decidedBy: "the user",
    decidedAt: "2026-10-05T00:00:00.000Z",
    scope: "company",
    source: "the user in chat",
  });
  // Identical retries return the same decision; different text under the key is refused.
  assert.deepEqual(
    executeCommand(
      store,
      principal("operator", true),
      record({
        key: "example-domain",
        text: "example.invalid exists; use it.",
        source: "the user in chat",
      }),
    ),
    domain,
  );
  assert.throws(
    () =>
      executeCommand(
        store,
        principal("operator", true),
        record({ key: "example-domain", text: "x" }),
      ),
    /conflicts/,
  );
  assert.throws(
    () => executeCommand(store, principal("owner"), record({ key: "long", text: "x".repeat(301) })),
    /at most 300/,
  );
  advance(1000);
  const own = executeCommand(
    store,
    principal("owner"),
    record({ key: "own", text: "Ship weekly.", decidedBy: "self", scope: "project" }),
  );
  assert.equal(own.decidedBy, "owner seat");
  assert.equal(own.scope, "p");
  advance(1000);
  const newer = executeCommand(
    store,
    principal("operator", true),
    record({
      key: "example-domain-2",
      text: "example.invalid is the main domain.",
      replaces: "d-1",
    }),
  );
  assert.equal(newer.replaces, "d-1");
  assert.throws(
    () =>
      executeCommand(
        store,
        principal("owner"),
        record({ key: "again", text: "y", replaces: "d-1" }),
      ),
    /already replaced by d-3/,
  );
  // Everyone reads current decisions; superseded ones only on request, marked.
  const list = (input = {}) =>
    executeCommand(store, principal("worker"), { command: "decision.list", ...input }).decisions;
  assert.deepEqual(
    list().map((d) => d.id),
    ["d-3", "d-2"],
  );
  assert.equal(list({ includeSuperseded: true }).find((d) => d.id === "d-1").supersededBy, "d-3");
  assert.deepEqual(
    list({ query: "WEEKLY" }).map((d) => d.id),
    ["d-2"],
  );
  assert.deepEqual(
    list({ scope: "company" }).map((d) => d.id),
    ["d-3"],
  );
});

test("the user's answers to decision To-dos become decisions; action To-dos don't", (t) => {
  const { store, principal } = fixture(t);
  const todo = (id, kind) =>
    executeCommand(store, principal("owner"), {
      command: "todo.create",
      key: id,
      id,
      title: id,
      ask: `Should we ${id}?`,
      kind,
    });
  const lawyer = todo("hire-lawyer", "decision");
  todo("sign-in", "action");
  answerHumanTask(store, "p", {
    id: "hire-lawyer",
    key: "a1",
    expectedVersion: lawyer.version,
    questionId: lawyer.question.id,
    answer: "Use the in-house review, not an outside service.",
  });
  const signIn = executeCommand(store, principal("owner"), { command: "task.get", id: "sign-in" });
  answerHumanTask(store, "p", {
    id: "sign-in",
    key: "a2",
    expectedVersion: signIn.version,
    questionId: signIn.question.id,
    answer: "Done",
  });
  const decisions = executeCommand(store, principal("service"), {
    command: "decision.list",
  }).decisions;
  assert.equal(decisions.length, 1);
  assert.deepEqual(
    { ...decisions[0], decidedAt: undefined },
    {
      id: "d-1",
      text: "Use the in-house review, not an outside service.",
      decidedBy: "the user",
      decidedAt: undefined,
      scope: "p",
      source: "hire-lawyer",
      question: "Should we hire-lawyer?",
    },
  );
});

test("history.search returns the caller's own Board record verbatim, newest first", (t) => {
  const { store, principal, advance } = fixture(t);
  const task = executeCommand(store, principal("operator", true), {
    command: "task.assign",
    key: "t1",
    id: "t1",
    title: "Move the records copy",
    body: "Keep company records under .turnless/work/company-records.",
    owner: "thread-owner",
    summary: "Move the company records copy.",
  });
  assert.equal(task.summary, "Move the company records copy.");
  advance(1000);
  // Delivery would have started the owner's turn.
  store.db.prepare("UPDATE turnless_tasks SET state='working' WHERE id='t1'").run();
  const finished = executeCommand(store, principal("owner"), {
    command: "task.dispose",
    key: "d1",
    id: "t1",
    expectedVersion: task.version,
    disposition: "done",
    summary: "Move the company records copy.",
    result: "Moved to .turnless/work/company-records; old folder left for the user.",
  });
  assert.equal(finished.summary, "Move the company records copy.");
  assert.equal(
    finished.result,
    "Moved to .turnless/work/company-records; old folder left for the user.",
  );
  advance(1000);
  executeCommand(store, principal("service"), {
    command: "message",
    to: "thread-owner",
    body: "The records folder is backed up nightly.",
  });
  executeCommand(store, principal("service"), {
    command: "message",
    to: "thread-operator",
    body: "Not about records for the owner.",
  });
  const search = (who, input) =>
    executeCommand(store, principal(who), { command: "history.search", ...input });
  const found = search("owner", { query: "records" });
  assert.deepEqual(
    found.results.map((r) => [r.kind, r.id]),
    [
      ["message", found.results[0].id],
      ["task", "t1"],
    ],
  );
  assert.match(found.results[0].text, /service seat → owner seat/);
  assert.match(found.results[1].text, /Result: Moved to \.turnless\/work\/company-records/);
  // Other agents don't see it; time bounds apply.
  assert.deepEqual(search("worker", { query: "records" }).results, []);
  assert.deepEqual(
    search("owner", { query: "records", until: "2026-10-05T00:00:01.500Z" }).results.map(
      (r) => r.id,
    ),
    ["t1"],
  );
});

test("where-you-are view lists open work, results, the user's answers and decisions", (t) => {
  const { store, principal } = fixture(t);
  executeCommand(store, principal("operator", true), {
    command: "task.assign",
    key: "t1",
    id: "t1",
    title: "Write the spec",
    body: "Short.",
    owner: "thread-owner",
    summary: "Write the project spec.",
  });
  executeCommand(
    store,
    principal("operator", true),
    record({ key: "k", text: "Spending is earned." }),
  );
  const view = whereYouAre(store, {
    actor: "owner",
    nativeThreadId: "thread-owner",
    projectId: "p",
  });
  assert.match(view, /Your open tasks:\n- t1 \(queued\) Write the spec/);
  assert.match(view, /Current decisions .*\n- d-1 2026-10-05 the user: Spending is earned\./);
  assert.match(view, /history\.search/);
  assert.ok(view.length < 6000);
  assert.match(
    whereYouAre(store, { actor: "worker", nativeThreadId: "thread-worker", projectId: "p" }),
    /Current decisions/,
  );
});

test("rules are company-wide decisions under a heading that only administrators record", (t) => {
  const { store, principal } = fixture(t);
  const admin = principal("operator", true);
  assert.throws(
    () =>
      executeCommand(
        store,
        principal("owner"),
        record({ key: "r", text: "x", rule: true, heading: "H" }),
      ),
    /Only company administrators can record rules/,
  );
  assert.throws(
    () => executeCommand(store, admin, record({ key: "r", text: "x", rule: true })),
    /heading is required/,
  );
  assert.throws(
    () => executeCommand(store, admin, record({ key: "r", text: "x", heading: "H" })),
    /heading is only for rules/,
  );
  assert.throws(
    () =>
      executeCommand(
        store,
        admin,
        record({ key: "r", text: "x", rule: true, heading: "H", scope: "p" }),
      ),
    /rules are company-wide/,
  );
  const long = "y".repeat(900);
  const made = executeCommand(
    store,
    admin,
    record({ key: "r", text: long, rule: true, heading: "How we build" }),
  );
  assert.equal(made.heading, "How we build");
  assert.deepEqual(companyRules(store), [
    { heading: "How we build", rules: [{ id: made.id, text: long }] },
  ]);
  // A plain decision replacing a rule ends it.
  executeCommand(store, admin, record({ key: "end", text: "Retired.", replaces: made.id }));
  assert.deepEqual(companyRules(store), []);
  // Rules aren't repeated in where-you-are's decisions.
  assert.doesNotMatch(
    whereYouAre(store, { actor: "owner", nativeThreadId: "thread-owner", projectId: "p" }),
    /yyyy/,
  );
});

test("a resumed conversation sees only the view lines new since it last looked", (t) => {
  const { store, principal } = fixture(t);
  const who = { actor: "owner", nativeThreadId: "thread-owner", projectId: "p" };
  executeCommand(store, principal("operator", true), {
    command: "task.assign",
    key: "t1",
    id: "t1",
    title: "Write the spec",
    body: "Short.",
    owner: "thread-owner",
    summary: "Write the project spec.",
  });
  const first = whereYouAreView(store, who);
  assert.match(first.text, /new or compacted/);
  assert.equal(first.seen.length, 1);
  assert.match(whereYouAreView(store, who, first.seen).text, /^Where you are: nothing changed/);
  executeCommand(store, principal("operator", true), record({ key: "k", text: "Ship it." }));
  const next = whereYouAreView(store, who, first.seen);
  assert.match(next.text, /changes since this conversation last saw it/);
  assert.match(next.text, /Current decisions .*\n- d-1 .*Ship it\./);
  assert.doesNotMatch(next.text, /Write the spec/);
  assert.equal(next.seen.length, 2);
});

test("memory view gives a person's screen fields, grouping repeated hand-offs", (t) => {
  const { store, principal } = fixture(t);
  for (const id of ["p1", "p2", "p3"])
    executeCommand(store, principal("owner", true), {
      command: "task.assign",
      key: id,
      id,
      title: "Ping the worker",
      body: "Short.",
      owner: "thread-worker",
      summary: "Ping the worker.",
    });
  executeCommand(
    store,
    principal("operator", true),
    record({ key: "k", text: "Spending is earned." }),
  );
  const view = memoryView(store, {
    actor: "owner",
    nativeThreadId: "thread-owner",
    projectId: "p",
  });
  assert.equal(view.handed.length, 1);
  assert.equal(view.handed[0].count, 3);
  assert.equal(view.handed[0].owner.name, "worker seat");
  assert.equal(view.handed[0].owner.threadId, "thread-worker");
  assert.deepEqual(
    view.decisions.map((d) => [d.text, d.byHuman]),
    [["Spending is earned.", true]],
  );
  assert.ok(!JSON.stringify(view).includes("history.search"));
});

test("Board search returns title, people and a snippet around the match", (t) => {
  const { store, principal } = fixture(t);
  executeCommand(store, principal("operator", true), {
    command: "task.assign",
    key: "t1",
    id: "t1",
    title: "Write the spec",
    body: "Keep it short and mention the pricing page.",
    owner: "thread-owner",
    summary: "Write the pricing page spec.",
  });
  const [hit] = searchBoard(store, { query: "pricing" }).results;
  assert.equal(hit.title, "Write the spec");
  assert.equal(hit.from.name, "operator seat");
  assert.equal(hit.to.threadId, "thread-owner");
  assert.match(hit.snippet, /pricing page/);
});

test("#240 R1-7 finds an older company message behind a full page of tasks", (t) => {
  const { store, principal, advance } = fixture(t);
  executeCommand(store, principal("service"), {
    command: "message",
    to: "thread-owner",
    body: "An earlier message",
  });
  for (let index = 0; index < 51; index++) {
    advance(1000);
    executeCommand(store, principal("operator", true), {
      command: "task.assign",
      id: `task-${index}`,
      key: `task-${index}`,
      title: "A later task",
      body: "Synthetic work",
      owner: "thread-owner",
      summary: "Synthetic work",
    });
  }
  const page = searchBoard(store, { kind: "message" });
  assert.deepEqual(
    page.results.map((hit) => hit.kind),
    ["message"],
  );
  assert.equal(page.omitted, undefined);
});

test("first-run display name is used without rewriting recorded history", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "turnless-profile-"));
  mkdirSync(join(dir, "boards"));
  const store = new BoardStore({ path: join(dir, "boards", "board.sqlite") });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true });
  });
  assert.equal(ownerDisplayName(store), "the user");
  writeFileSync(join(dir, "first-team.json"), JSON.stringify({ input: { displayName: "Alex" } }));
  assert.equal(ownerDisplayName(store), "Alex");
  writeFileSync(join(dir, "first-team.json"), "malformed");
  assert.equal(ownerDisplayName(store), "the user");
});

test("approved recommendations become rules while the source task keeps the question", (t) => {
  const { store, principal } = fixture(t);
  const todo = executeCommand(store, principal("owner"), {
    command: "todo.create",
    key: "rule",
    id: "rule",
    title: "Choose a cadence",
    ask: "How often should the team ship?",
    recommendation: "Ship weekly.",
    kind: "decision",
  });
  answerHumanTask(store, "p", {
    id: todo.id,
    key: "answer-rule",
    expectedVersion: todo.version,
    questionId: todo.question.id,
    answer: "Approved as recommended: Ship weekly.",
  });
  const decision = executeCommand(store, principal("owner"), { command: "decision.list" })
    .decisions[0];
  assert.equal(decision.text, "Ship weekly.");
  assert.equal(decision.question, "How often should the team ship?");
  assert.equal(
    executeCommand(store, principal("owner"), { command: "decision.list", query: "How often" })
      .decisions[0].id,
    decision.id,
  );
  assert.equal(decision.decidedBy, "the user");
  assert.equal(decision.source, todo.id);
  assert.equal(todo.question.text, "How often should the team ship?");
});

test("Start this records the chosen recommendation and preserves a different free-text answer", (t) => {
  const { store, principal } = fixture(t);
  const rule = "Write a project brief with a goal, audience and first milestone.";
  for (const [id, recommendation, answer, expected] of [
    ["first", rule, `Start this: ${rule}`, rule],
    ["numbered", `1. ${rule}`, `Start this: 1. ${rule}`, rule],
    ["other", rule, "Start this: Research my other idea.", "Start this: Research my other idea."],
  ]) {
    const todo = executeCommand(store, principal("owner"), {
      command: "todo.create",
      key: id,
      id,
      title: "What should we do first?",
      ask: "Choose a first project.",
      kind: "decision",
      recommendation,
    });
    answerHumanTask(store, "p", {
      id,
      key: `answer-${id}`,
      expectedVersion: todo.version,
      questionId: todo.question.id,
      answer,
    });
    const decision = executeCommand(store, principal("owner"), {
      command: "decision.list",
    }).decisions.find((item) => item.source === id);
    assert.equal(decision.text, expected);
    assert.equal(todo.question.text, "Choose a first project.");
  }
});

test("the welcome's first pick is a task choice, not a team rule", (t) => {
  const { store, principal } = fixture(t);
  const todo = executeCommand(store, principal("owner"), {
    command: "todo.create",
    key: "first-next",
    id: "turnless-first-next",
    title: "What should we do first?",
    ask: "Choose a first project.",
    kind: "decision",
    recommendation: "Write a project brief.",
  });
  answerHumanTask(store, "p", {
    id: "turnless-first-next",
    key: "answer-first-next",
    expectedVersion: todo.version,
    questionId: todo.question.id,
    answer: "Start this: Write a project brief.",
  });
  const decisions = executeCommand(store, principal("owner"), {
    command: "decision.list",
  }).decisions;
  assert.equal(decisions.filter((item) => item.source === "turnless-first-next").length, 0);
});
