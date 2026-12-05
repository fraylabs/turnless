// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import {
  nextDeliveries,
  beginDelivery,
  endDelivery,
  MAX_RETRIES,
} from "../modules/coordination/delivery.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { installCoordinationSource } from "../modules/coordination/source-schema.mjs";
import {
  installTaskSchema,
  bindTaskMembers,
  assignTask,
  setTaskProjectEnabled,
  disposeTask,
  readTask,
  answerTask,
} from "../modules/coordination/tasks.mjs";
import {
  installRosterSchema,
  putRoster,
  putSeat,
  readRoster,
} from "../modules/coordination/roster.mjs";
import { readNotes, writeNotes } from "../modules/coordination/notes.mjs";
import { executeCommand } from "../modules/coordination/commands.mjs";
import { composeSeatBrief } from "../modules/coordination/onboarding.mjs";
import { installScheduleSchema } from "../modules/coordination/schedules.mjs";
import {
  recordAgentUnarchive,
  prepareAgentUnarchiveDispatch,
  finishAgentUnarchive,
  agentOperationIds,
  advanceAgentOperation,
  archiveAgentRoster,
  resolveArchiveMember,
  assertArchivable,
  hireRuntimeMode,
  completeAgentRoster,
  finishAgentArchive,
  peekAgentCreate,
  prepareAgentArchiveDispatch,
  previewAgentCreate,
  queuedAgentBrief,
  recordAgentBriefRefused,
  recordAgentArchive,
  recordAgentCreate,
} from "../modules/coordination/agent-lifecycle.mjs";

const ADMIN = "00000000-0000-4000-8000-0000000000ad";
const selection = {
  instanceId: "personal",
  model: "gpt",
  options: [{ id: "effort", value: "high" }],
};

function fixture(t, { schema = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-lifecycle-")));
  const store = new BoardStore({ path: join(root, "board.sqlite") });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true });
  });
  store.register([
    { id: "worker", title: "Worker" },
    { id: ADMIN, title: "Admin" },
  ]);
  installCoordinationSource(store);
  installTaskSchema(store);
  setTaskProjectEnabled(store, "p", true);
  setTaskProjectEnabled(store, "shared", true);
  if (schema) {
    installRosterSchema(store);
    for (const id of [ADMIN, "worker"])
      store.db
        .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
        .run("p", id);
  }
  const threads = [
    {
      id: ADMIN,
      projectId: "p",
      title: "Admin",
      runtimeMode: "approval-required",
      modelSelection: selection,
    },
    { id: "worker", projectId: "p", title: "Worker", modelSelection: selection },
    { id: "foreign", projectId: "q", title: "Foreign", modelSelection: selection },
  ];
  const principal = {
    actor: ADMIN,
    projectId: "p",
    nativeThreadId: ADMIN,
    rosterThreads: threads,
    attachedProjectIds: new Set(["p", "shared"]),
    rosterAdministrators: [ADMIN],
  };
  const input = {
    key: "hire-1",
    title: "Reviewer",
    projectId: "shared",
    modelSelection: selection,
    role: "Reviewer",
    reportsTo: ADMIN,
  };
  return { root, store, threads, principal, input };
}

const created = (op, input, extra = {}) => ({
  id: op.threadId,
  projectId: op.projectId,
  title: input.title,
  modelSelection: input.modelSelection,
  archivedAt: null,
  ...extra,
});

test("hiring needs configured authority, the caller's Board and custody migration", (t) => {
  const { store, principal, input } = fixture(t);
  assert.throws(
    () => recordAgentCreate(store, { ...principal, rosterAdministrators: [] }, input),
    /configured roster administrators/,
  );
  assert.throws(
    () => recordAgentCreate(store, { ...principal, rosterAdministrators: undefined }, input),
    /configured roster administrators/,
  );
  assert.throws(
    () => recordAgentCreate(store, principal, { ...input, projectId: "q" }),
    /not attached to this Board/,
  );
  assert.throws(
    () => recordAgentCreate(store, principal, { ...input, reportsTo: "foreign" }),
    /Reports-to/,
  );
  assert.throws(
    () => recordAgentCreate(store, principal, { ...input, brief: { title: "x", body: "" } }),
    /brief/,
  );
  const bare = fixture(t, { schema: false });
  assert.throws(
    () => recordAgentCreate(bare.store, bare.principal, bare.input),
    /custody migration/,
  );
  assert.equal(store.db.prepare("SELECT count(*) n FROM turnless_agent_operations").get().n, 0);
});

test("a keyed operation is retained with deterministic IDs before dispatch", (t) => {
  const { store, threads, principal, input } = fixture(t);
  assert.equal(peekAgentCreate(store, principal, input), null);
  const first = recordAgentCreate(store, principal, input);
  const again = recordAgentCreate(store, principal, input);
  const ids = agentOperationIds("create", ADMIN, input.key);
  assert.deepEqual(again, first);
  assert.equal(first.stage, "recorded");
  assert.equal(first.threadId, ids.threadId);
  assert.match(
    first.threadId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.equal(first.commandId, ids.commandId);
  assert.equal(first.runtimeMode, "full-access");
  assert.throws(
    () => recordAgentCreate(store, principal, { ...input, role: "Other" }),
    /key conflicts/,
  );
  assert.throws(
    () =>
      peekAgentCreate(store, principal, { ...input, modelSelection: { ...selection, model: "x" } }),
    /key conflicts/,
  );
  // A retained request resumes even if its manager changes afterwards.
  const managed = recordAgentCreate(store, principal, {
    ...input,
    key: "managed",
    reportsTo: "worker",
  });
  threads[1].archivedAt = "2026-09-30T00:00:00.000Z";
  assert.deepEqual(
    peekAgentCreate(store, principal, { ...input, key: "managed", reportsTo: "worker" }),
    managed,
  );
  assert.throws(
    () => recordAgentCreate(store, principal, { ...input, key: "fresh", reportsTo: "worker" }),
    /Reports-to/,
  );
  threads[1].archivedAt = null;
  // Another caller with the same key gets its own operation and IDs.
  const other = { ...principal, nativeThreadId: "worker", rosterAdministrators: [ADMIN, "worker"] };
  assert.notEqual(recordAgentCreate(store, other, input).threadId, first.threadId);
});

test("administrators hire at full access; other hirers keep the existing cap", (t) => {
  const { store, principal, input } = fixture(t);
  principal.rosterThreads[0].runtimeMode = "full-access";
  assert.equal(recordAgentCreate(store, principal, input).runtimeMode, "full-access");
  principal.rosterThreads[1].runtimeMode = "full-access";
  store.db.prepare("UPDATE turnless_agent_roster SET role='owner' WHERE native_thread_id='worker'").run();
  const owner = { ...principal, nativeThreadId: "worker" };
  assert.equal(recordAgentCreate(store, owner, {...input, key:"owner-hire", role:"worker", reportsTo:"worker"}).runtimeMode, "auto");
  assert.equal(hireRuntimeMode(undefined, true), "full-access");
  for (const [hirer, hire] of [
    ["auto-accept-edits", "auto-accept-edits"],
    ["approval-required", "approval-required"],
    [undefined, "approval-required"],
  ])
    assert.equal(hireRuntimeMode({ runtimeMode: hirer }), hire);
});

test("roster setup verifies the exact result and never recreates a missing thread", (t) => {
  const { store, threads, principal, input } = fixture(t);
  let op = recordAgentCreate(store, principal, input);
  op = advanceAgentOperation(store, principal, input.key, "created", { sequence: 7 });
  assert.throws(() => completeAgentRoster(store, principal, input, op), /will not be recreated/);
  threads.push(created(op, input, { modelSelection: { ...selection, options: [] } }));
  assert.throws(() => completeAgentRoster(store, principal, input, op), /model differs/);
  threads[threads.length - 1].modelSelection = selection;
  const result = completeAgentRoster(store, principal, input, op);
  assert.equal(result.operation.stage, "ready");
  assert.deepEqual(result.agent, {
    id: op.threadId,
    title: "Reviewer",
    projectId: "shared",
    modelSelection: selection,
    role: "Reviewer",
    reportsTo: ADMIN,
    lifecycle: "active",
    version: 1,
    aliases: [],
  });
  assert.deepEqual(result.operation.result.agent, result.agent);
  // A crash after roster metadata but before the stage write resumes from the receipt.
  store.db.prepare("UPDATE turnless_agent_operations SET stage='created',result=NULL").run();
  const resumed = completeAgentRoster(store, principal, input, { ...op, stage: "created" });
  assert.deepEqual(resumed.agent, result.agent);
  assert.equal(
    store.db
      .prepare("SELECT count(*) n FROM turnless_agent_roster WHERE native_thread_id=?")
      .get(op.threadId).n,
    1,
  );
  // Stages only move forward.
  assert.equal(advanceAgentOperation(store, principal, input.key, "created").stage, "ready");
});

test("archive guards busy, pending and uncertain work and keeps history", (t) => {
  const { store, threads, principal } = fixture(t);
  bindTaskMembers(store, "p", [{ actor: "worker", nativeThreadId: "worker" }]);
  const worker = threads[1];
  const input = { key: "archive-1", threadId: "worker", expectedVersion: 0 };
  for (const busy of [
    { session: { status: "running", activeTurnId: "turn" } },
    { session: { status: "ready", activeTurnId: null }, hasPendingApprovals: true },
    { hasPendingUserInput: true },
    { latestTurn: { state: "running" } },
    { backgroundLiveness: "working" },
  ]) {
    Object.assign(worker, busy);
    assert.throws(() => recordAgentArchive(store, principal, input), /busy/);
    for (const key of Object.keys(busy)) delete worker[key];
  }
  store.post({
    id: "open-task",
    title: "Task",
    body: "Body",
    author: "worker",
    recipients: ["worker"],
  });
  store.db
    .prepare(
      "INSERT INTO turnless_tasks(id,project_id,owner,state,version,updated_at) VALUES(?,?,?,?,1,?)",
    )
    .run("open-task", "p", "worker", "working", "now");
  assert.throws(() => recordAgentArchive(store, principal, input), /unfinished Board tasks/);
  store.db.prepare("UPDATE turnless_tasks SET state='done'").run();
  store.db
    .prepare(
      "INSERT INTO turnless_task_events(id,task_id,version,owner,reason,state) VALUES(?,?,?,?,?,?)",
    )
    .run("event", "open-task", 1, "worker", "assigned", "unknown");
  assert.throws(() => recordAgentArchive(store, principal, input), /uncertain task deliveries/);
  store.db.prepare("UPDATE turnless_task_events SET state='started'").run();
  assert.throws(
    () => recordAgentArchive(store, principal, { ...input, expectedVersion: 3 }),
    /version conflict/,
  );
  assert.throws(
    () => recordAgentArchive(store, principal, { ...input, threadId: "foreign" }),
    /current native thread/,
  );
  assert.throws(
    () => recordAgentArchive(store, principal, { ...input, threadId: ADMIN }),
    /own thread/,
  );
  assert.equal(store.db.prepare("SELECT count(*) n FROM turnless_agent_operations").get().n, 0);
  const history = store.db.prepare("SELECT * FROM history").all();
  // An active schedule no longer blocks archive; archiving pauses it.
  installScheduleSchema(store);
  store.db
    .prepare(
      `INSERT INTO turnless_schedules VALUES(?,?,?,?,1,'active',?,?,?,?,?,?,NULL,NULL)`,
    )
    .run("daily", "p", ADMIN, "worker", "Daily", "Body", "UTC", "0 9 * * *", null, "2026-10-23T09:00:00.000Z");

  let op = recordAgentArchive(store, principal, input);
  op = archiveAgentRoster(store, principal, input, op);
  assert.equal(op.stage, "roster-archived");
  assert.deepEqual(
    { ...store.db.prepare("SELECT state,next_at FROM turnless_schedules WHERE id='daily'").get() },
    { state: "paused", next_at: null },
  );
  assert.equal(
    readRoster(store, "p", threads).members.find((m) => m.id === "worker"),
    undefined,
  );
  assert.deepEqual(prepareAgentArchiveDispatch(store, principal, input, op), { archived: false });
  assert.throws(() => finishAgentArchive(store, principal, input, op), /readback is incomplete/);
  worker.archivedAt = "2026-09-30T00:00:00.000Z";
  assert.deepEqual(prepareAgentArchiveDispatch(store, principal, input, op), { archived: true });
  op = finishAgentArchive(store, principal, input, op);
  assert.equal(op.stage, "archived");
  assert.equal(op.result.history, "retained");
  assert.deepEqual(recordAgentArchive(store, principal, input).result, op.result);
  assert.throws(
    () => recordAgentArchive(store, principal, { ...input, expectedVersion: 1 }),
    /key conflicts/,
  );
  assert.deepEqual(store.db.prepare("SELECT * FROM history").all(), history);
  assert.doesNotThrow(() => assertArchivable(store, worker));
  // A retained archive replays from its record even once the thread is gone.
  const gone = { ...principal, rosterThreads: threads.filter((t) => t.id !== "worker") };
  assert.deepEqual(recordAgentArchive(store, gone, input).result, op.result);
});

test("trusted native archive preflight blocks both initial recording and later roster mutation", (t) => {
  const { store, principal } = fixture(t);
  const input = { key: "archive-preflight", threadId: "worker", expectedVersion: 0 };
  let state = "busy";
  const guarded = { ...principal, archiveIdleState: () => state };
  assert.throws(() => recordAgentArchive(store, guarded, input), /archive refused: busy/);
  assert.equal(store.db.prepare("SELECT count(*) n FROM turnless_agent_operations").get().n, 0);
  state = "idle";
  const recorded = recordAgentArchive(store, guarded, input);
  state = "unknown";
  assert.throws(
    () => archiveAgentRoster(store, guarded, input, recorded),
    /archive refused: unknown/,
  );
  assert.equal(
    readRoster(store, "p", principal.rosterThreads).members.find((member) => member.id === "worker")
      .lifecycle,
    "active",
  );
  assert.equal(
    store.db.prepare("SELECT stage FROM turnless_agent_operations").get().stage,
    "recorded",
  );
  state = "idle";
  const archived = archiveAgentRoster(store, guarded, input, recorded);
  state = "busy";
  assert.throws(
    () => prepareAgentArchiveDispatch(store, guarded, input, archived),
    /archive refused: busy/,
  );
  assert.equal(
    store.db.prepare("SELECT stage FROM turnless_agent_operations").get().stage,
    "roster-archived",
  );
});

test("roster archive removes administrative authority from every agent mutation", (t) => {
  const { store, principal, input } = fixture(t);
  store.db
    .prepare("INSERT OR REPLACE INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'archived',1)")
    .run("p", ADMIN);
  assert.throws(() => recordAgentCreate(store, principal, input), /Archived roster members/);
  assert.throws(
    () =>
      recordAgentArchive(store, principal, {
        key: "archive",
        threadId: "worker",
        expectedVersion: 0,
      }),
    /Archived roster members/,
  );
  assert.equal(store.db.prepare("SELECT count(*) n FROM turnless_agent_operations").get().n, 0);
});

test("a brief task queued earlier is recorded as queued, never refused", (t) => {
  const { store, threads, principal, input } = fixture(t);
  const briefed = { ...input, projectId: "p", brief: { title: "Brief", body: "Do it" } };
  let op = recordAgentCreate(store, principal, briefed);
  op = advanceAgentOperation(store, principal, briefed.key, "created");
  threads.push(created(op, briefed));
  const { agent } = completeAgentRoster(store, principal, briefed, op);
  assert.equal(queuedAgentBrief(store, principal, briefed), null);
  const { briefId, briefKey } = agentOperationIds("create", ADMIN, briefed.key);
  store.register([{ id: op.threadId, title: "Reviewer" }]);
  assignTask(
    store,
    { ...principal, memberIds: [ADMIN, op.threadId] },
    {
      command: "task.assign",
      key: briefKey,
      id: briefId,
      title: briefed.brief.title,
      body: briefed.brief.body,
      owner: op.threadId,
      summary: "Complete the assigned onboarding brief.",
    },
  );
  assert.equal(queuedAgentBrief(store, principal, briefed), briefId);
  const settled = recordAgentBriefRefused(store, principal, briefed, agent, "route removed");
  assert.equal(settled.stage, "briefed");
  assert.deepEqual(settled.result.brief, {
    status: "queued",
    taskId: briefId,
    delivery: "idle-only",
  });
});

for (const mismatch of ["actor", "owner", "project", "body"]) {
  test(`an unrelated brief task does not count as this hire's receipt (${mismatch})`, (t) => {
    const { store, principal, input } = fixture(t);
    const briefed = { ...input, projectId: "p", brief: { title: "Brief", body: "Do it" } };
    const ids = agentOperationIds("create", ADMIN, briefed.key);
    store.register([{ id: ids.threadId, title: "Reviewer" }]);
    assignTask(
      store,
      {
        ...principal,
        actor: mismatch === "actor" ? "worker" : ADMIN,
        projectId: mismatch === "project" ? "shared" : "p",
        memberIds: [ADMIN, "worker", ids.threadId],
      },
      {
        command: "task.assign",
        key: ids.briefKey,
        id: ids.briefId,
        title: briefed.brief.title,
        body: mismatch === "body" ? "Unrelated work" : briefed.brief.body,
        owner: mismatch === "owner" ? "worker" : ids.threadId,
        summary: "Complete the assigned onboarding brief.",
      },
    );
    assert.equal(queuedAgentBrief(store, principal, briefed), null);
  });
}

test("a cross-project brief receipt survives route removal and legacy actor bindings", (t) => {
  const { store, principal, input } = fixture(t);
  const briefed = { ...input, brief: { title: "Brief", body: "Do it" } };
  const ids = agentOperationIds("create", ADMIN, briefed.key);
  store.register([
    { id: "legacy-admin", title: "Admin alias" },
    { id: "legacy-hire", title: "Hire alias" },
  ]);
  bindTaskMembers(store, "p", [{ actor: "legacy-admin", nativeThreadId: ADMIN }]);
  bindTaskMembers(store, "shared", [{ actor: "legacy-hire", nativeThreadId: ids.threadId }]);
  assignTask(
    store,
    {
      ...principal,
      actor: "legacy-admin",
      projectId: "shared",
      memberIds: ["legacy-admin", "legacy-hire"],
    },
    {
      command: "task.assign",
      key: ids.briefKey,
      id: ids.briefId,
      title: briefed.brief.title,
      body: briefed.brief.body,
      owner: "legacy-hire",
      summary: "Complete the assigned onboarding brief.",
    },
  );
  setTaskProjectEnabled(store, "shared", false);
  assert.equal(queuedAgentBrief(store, principal, briefed), ids.briefId);
  assert.equal(
    queuedAgentBrief(store, principal, { ...briefed, brief: { title: "Changed", body: "Do it" } }),
    null,
  );
});

test("a seat composes the welcome brief once and shows on the roster and teams", (t) => {
  const { store, threads, principal, input } = fixture(t);
  putRoster(store, principal, {
    key: "worker-role",
    id: "worker",
    expectedVersion: 0,
    role: "Builder",
    reportsTo: ADMIN,
    lifecycle: "active",
    aliases: [],
  });
  const seat = {
    title: "Release owner",
    kind: "owner",
    outcome: "Turnless ships signed and notarized, and real users can install it.",
    context: "We sell the mobile licence, so a broken desktop install costs us every sale.",
  };
  const hire = {
    ...input,
    projectId: "p",
    role: "owner",
    seat,
    brief: { title: "Welcome aboard", body: "Start with the release checklist." },
  };
  assert.throws(
    () => recordAgentCreate(store, principal, { ...hire, key: "mismatch", role: "Reviewer" }),
    /seat kind/,
  );
  assert.throws(
    () =>
      recordAgentCreate(store, principal, { ...hire, key: "bad", seat: { ...seat, kind: "boss" } }),
    /owner, service or worker/,
  );
  let op = recordAgentCreate(store, principal, hire);
  op = advanceAgentOperation(store, principal, hire.key, "created");
  threads.push(created(op, hire));
  const done = completeAgentRoster(store, principal, hire, op);
  assert.equal(done.operation.stage, "ready");
  assert.equal(done.operation.result, null, "the brief is still to be queued");
  // The seat holds what it is for; the name is the thread title.
  assert.deepEqual(done.agent.seat, { kind: "owner", outcome: seat.outcome });
  assert.equal(done.agent.role, "owner");
  const { title, body } = done.brief;
  assert.equal(title, "Welcome aboard");
  assert.match(body, /^Welcome to the team\. You're Reviewer\. You're an owner/);
  assert.match(body, /Your outcome: Turnless ships signed and notarized/);
  assert.match(body, new RegExp(`You report to Admin \\(ID ${ADMIN}\\)\\.`));
  assert.match(body, /Some context from whoever hired you:\nWe sell the mobile licence/);
  assert.match(
    body,
    /Who's on the team right now:\n- Admin: no role set\. ID [^\n]+\n- Worker: Builder\. ID worker/,
  );
  assert.ok(!body.includes(`ID ${op.threadId}`), "the new agent is not listed as a teammate");
  assert.ok(!body.includes("Foreign"), "agents outside the Board are not listed");
  assert.match(body, /\{"request":\{"command":"help"\}\}/);
  assert.match(body, /Keep durable notes with notes\.write about what matters for your outcome/);
  assert.ok(
    body.endsWith("Start with the release checklist."),
    "the hand-written body is appended",
  );
  // Seats show on roster.list; members without one are unchanged.
  const roster = executeCommand(store, principal, { command: "roster.list" }).members;
  assert.deepEqual(roster.find((m) => m.id === op.threadId).seat, done.agent.seat);
  assert.equal("seat" in roster.find((m) => m.id === "worker"), false);

});

test("a worker seat's welcome is short and has no notes line", () => {
  const brief = composeSeatBrief({
    seat: { title: "Docs fix", kind: "worker", outcome: "Fix the install page.", reportsTo: "Ada" },
    title: "Docs worker",
    agentId: "new",
    reportsTo: null,
    members: [],
  });
  assert.equal(brief.title, "Welcome, Docs worker");
  assert.match(brief.body, /You report to Ada\./);
  assert.match(brief.body, /You're the first one here/);
  assert.ok(!brief.body.includes("notes.write"));
  assert.ok(!brief.body.includes("Some context from"));
});

test("a teammate with daily usage but no seat is listed by role", () => {
  // readRoster gives such a member a seat holding only dailyUsage.
  const brief = composeSeatBrief({
    seat: { kind: "owner", outcome: "Ship the release." },
    title: "Release owner",
    agentId: "new",
    reportsTo: null,
    members: [
      { id: "ops", title: "Ops", lifecycle: "active", role: "service", seat: { dailyUsage: {} } },
    ],
  });
  assert.match(brief.body, /- Ops: service\. ID ops/);
});

test("a seat brief for a fresh Board names no seat outside its roster", () => {
  const brief = composeSeatBrief({
    seat: { kind: "owner", outcome: "Ship the release." },
    title: "Release owner",
    agentId: "new",
    reportsTo: "owner",
    members: [],
  });
  assert.match(brief.body, /You report to the owner, the person who runs this workspace\./);
  assert.match(brief.body, /ask whoever hired you, or a company administrator\./);
  for (const name of ["Example Owner", "founder", "the user"])
    assert.ok(!brief.body.includes(name), `the brief must not name "${name}"`);
});

const ownerSeat = {
  title: "Release owner",
  kind: "owner",
  outcome: "Turnless ships signed and notarized.",
};
const counts = (store) =>
  [
    "turnless_agent_operations",
    "turnless_agent_roster",
    "turnless_agent_seats",
    "turnless_tasks",
  ].map((table) => store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n);

test("a preview returns the exact brief a hire would send and records nothing", (t) => {
  const { store, threads, principal, input } = fixture(t);
  const hire = { ...input, projectId: "p", role: null, seat: ownerSeat };
  const before = counts(store);
  const company = "Example company guideline.";
  const preview = previewAgentCreate(store, principal, hire, { company });
  assert.equal(preview.preview, true);
  assert.equal(preview.brief.title, "Welcome, Reviewer");
  assert.match(preview.brief.body, /How we work here:\nExample company guideline\./);
  assert.deepEqual(counts(store), before, "nothing is recorded");
  assert.equal(peekAgentCreate(store, principal, hire), null, "the key is still unused");
  // The real hire, from the same team, sends that same brief.
  let op = recordAgentCreate(store, principal, hire);
  op = advanceAgentOperation(store, principal, hire.key, "created");
  threads.push(created(op, hire));
  const done = completeAgentRoster(store, principal, hire, op, { company });
  assert.deepEqual(done.brief, preview.brief);
  // A used key is refused instead of replayed.
  assert.throws(() => previewAgentCreate(store, principal, hire), /already belongs to a hire/);
  // Without a seat a preview shows the hand-written brief, or none.
  const brief = { title: "Review", body: "Check the release." };
  assert.deepEqual(
    previewAgentCreate(store, principal, { ...input, key: "b", brief }).brief,
    brief,
  );
  assert.equal(previewAgentCreate(store, principal, { ...input, key: "c" }).brief, null);
});

test("a preview refuses everything a hire refuses", (t) => {
  const { store, principal, input } = fixture(t);
  const hire = { ...input, projectId: "p", role: null, seat: ownerSeat };
  const refusals = [
    [{ ...principal, rosterAdministrators: [] }, hire, /configured roster administrators/],
    [principal, { ...hire, projectId: "q" }, /not attached to this Board/],
    [principal, { ...hire, reportsTo: "foreign" }, /Reports-to/],
    [principal, { ...hire, role: "Reviewer" }, /seat kind/],
    [principal, { ...hire, seat: { ...ownerSeat, kind: "boss" } }, /owner, service or worker/],
    [principal, { ...hire, briefFinal: true }, /briefFinal needs the brief/],
  ];
  for (const [who, request, error] of refusals) {
    assert.throws(() => previewAgentCreate(store, who, request), error);
    assert.throws(() => recordAgentCreate(store, who, request), error);
  }
  // Owners keep their own limits in a preview.
  putRoster(store, principal, {
    key: "make-owner",
    id: "worker",
    expectedVersion: 0,
    role: "owner",
    reportsTo: ADMIN,
    lifecycle: "active",
    aliases: [],
  });
  const owner = {
    ...principal,
    actor: "worker",
    nativeThreadId: "worker",
    rosterAdministrators: [],
  };
  assert.throws(
    () => previewAgentCreate(store, owner, { ...input, projectId: "p", key: "o", role: "worker" }),
    /Agent owners may hire only workers that report to them/,
  );
  assert.equal(
    previewAgentCreate(store, owner, {
      ...input,
      projectId: "p",
      key: "o",
      role: "worker",
      reportsTo: "worker",
      seat: { ...ownerSeat, kind: "worker" },
    }).preview,
    true,
  );
  assert.deepEqual(counts(store), [0, 2, 0, 0]);
});

test("a final brief is sent exactly as given, stored with the seat and replayed on retry", (t) => {
  const { store, threads, principal, input } = fixture(t);
  const brief = {
    title: "Welcome, release owner",
    body: `Edited by the founder.\n\n${"Line of context. ".repeat(600).trim()}`,
  };
  assert.ok(brief.body.length > 8000, "a final brief may use the full brief length");
  const hire = {
    ...input,
    projectId: "p",
    role: "owner",
    seat: ownerSeat,
    brief,
    briefFinal: true,
  };
  assert.deepEqual(previewAgentCreate(store, principal, hire, { company: "ignored" }).brief, brief);
  let op = recordAgentCreate(store, principal, hire);
  op = advanceAgentOperation(store, principal, hire.key, "created");
  threads.push(created(op, hire));
  const done = completeAgentRoster(store, principal, hire, op, { company: "ignored" });
  assert.deepEqual(done.brief, brief);
  assert.deepEqual(done.agent.seat, { kind: "owner", outcome: ownerSeat.outcome });
  assert.equal(done.agent.role, "owner");
  const stored = store.db.prepare("SELECT brief FROM turnless_agent_seats").get();
  assert.deepEqual(JSON.parse(stored.brief), brief);
  // A retry, even after the team changed, delivers the stored brief.
  threads.push({ id: "late", projectId: "p", title: "Late joiner", modelSelection: selection });
  const again = completeAgentRoster(store, principal, hire, done.operation);
  assert.deepEqual(again.brief, brief);
  assert.throws(
    () => recordAgentCreate(store, principal, { ...hire, briefFinal: false }),
    /briefFinal flag must be true or omitted/,
  );
});

test("company basics open a composed seat brief and are left out when empty", () => {
  const base = {
    seat: { title: "Docs fix", kind: "worker", outcome: "Fix the install page." },
    title: "Docs worker",
    agentId: "new",
    reportsTo: null,
    members: [],
  };
  const withCompany = composeSeatBrief({ ...base, company: "  Write plainly.\nShip small.  " });
  const parts = withCompany.body.split("\n\n");
  assert.equal(parts[2], "How we work here:\nWrite plainly.\nShip small.");
  assert.ok(parts[0].startsWith("Welcome to the team."));
  for (const company of [undefined, "", "   \n"])
    assert.ok(!composeSeatBrief({ ...base, company }).body.includes("How we work here"));
});

function handoffFixture(t) {
  const f = fixture(t);
  const { store, threads, principal } = f;
  for (const [id, projectId] of [
    ["successor", "shared"],
    ["colleague", "p"],
  ]) {
    store.register([{ id, title: id }]);
    threads.push({ id, projectId, title: id });
    store.db
      .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
      .run(projectId, id);
    bindTaskMembers(store, projectId, [{ actor: id, nativeThreadId: id }]);
  }
  bindTaskMembers(store, "p", [
    { actor: "worker", nativeThreadId: "worker" },
    { actor: ADMIN, nativeThreadId: ADMIN },
  ]);
  const assign = (id, actor, owner) =>
    assignTask(
      store,
      { ...principal, actor, memberIds: ["worker", "colleague", ADMIN] },
      { id, key: id, owner, title: id, body: id },
    );
  assign("owned", ADMIN, "worker");
  assign("assigned", "worker", "colleague");
  assign("question", ADMIN, "colleague");
  store.db.prepare("UPDATE turnless_tasks SET state='working' WHERE id='question'").run();
  disposeTask(
    store,
    { ...principal, actor: "colleague", memberIds: ["worker"] },
    {
      id: "question",
      key: "ask",
      expectedVersion: 1,
      disposition: "waiting",
      question: "Which adapter?",
      answerer: "worker",
    },
  );
  return {
    ...f,
    request: { key: "handoff", threadId: "worker", expectedVersion: 0, successor: "successor" },
  };
}

test("archive with a successor atomically moves owned, assigned and answerer work across projects", (t) => {
  const { store, threads, principal, request } = handoffFixture(t);
  assert.throws(
    () => recordAgentArchive(store, principal, { ...request, successor: undefined }),
    /unfinished/,
  );
  let op = recordAgentArchive(store, principal, request);
  op = archiveAgentRoster(store, principal, request, op);
  assert.equal(op.stage, "roster-archived");
  const owned = readTask(store, principal, "owned");
  assert.equal(owned.owner, "successor");
  assert.equal(owned.projectId, "shared");
  assert.equal(owned.state, "queued");
  assert.equal(store.get("owned").requestOwner, "successor");
  assert.equal(store.get("assigned").author, "successor");
  const question = readTask(store, principal, "question");
  assert.equal(question.question.answerer, "successor");
  assert.equal(question.question.answererProject, "shared");
  assert.equal(
    nextDeliveries(store, "p").find((e) => e.reason === "question").threadId,
    "successor",
  );
  assert.equal(
    readRoster(store, "p", threads).members.some((m) => m.id === "worker"),
    false,
  );
  const before = store.db.prepare("SELECT count(*) n FROM history").get().n;
  archiveAgentRoster(store, principal, request, { ...op, stage: "recorded" });
  assert.equal(store.db.prepare("SELECT count(*) n FROM history").get().n, before);
  threads[1].archivedAt = "2026-10-04";
  op = finishAgentArchive(store, principal, request, op);
  assert.equal(op.result.successor, "successor");
  assert.equal(recordAgentArchive(store, principal, request).stage, "archived");
  assert.throws(
    () =>
      answerTask(
        store,
        { ...principal, actor: "worker" },
        {
          id: "question",
          key: "old-answer",
          expectedVersion: question.version,
          questionId: question.question.id,
          answer: "Old",
        },
      ),
    /Not the requested answerer/,
  );
  answerTask(
    store,
    {
      ...principal,
      actor: "successor",
      sourceProjectId: "shared",
      memberProjects: [{ actor: "successor", projectId: "shared" }],
    },
    {
      id: "question",
      key: "new-answer",
      expectedVersion: question.version,
      questionId: question.question.id,
      answer: "Use the adapter",
    },
  );
  // A future retry failure goes to the new assigner, in its own project.
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const version = readTask(store, principal, "assigned").version;
    const eventId = `task:assigned:${version}`;
    beginDelivery(store, eventId);
    endDelivery(store, eventId, { cause: "failed" });
    store.db.prepare("UPDATE turnless_tasks SET retry_at=NULL WHERE id='assigned'").run();
  }
  assert.equal(readTask(store, principal, "assigned").question.answerer, "successor");
  assert.equal(
    nextDeliveries(store, "p").find((e) => e.taskId === "assigned").threadId,
    "successor",
  );
});

test("archive by name with no version hands running schedules to the successor and says what moved", (t) => {
  const { store, threads, principal } = handoffFixture(t);
  store.register([{ id: "heir", title: "Heir" }]);
  threads.push({ id: "heir", projectId: "p", title: "Heir" });
  store.db
    .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
    .run("p", "heir");
  // The roster moved on since the caller last read it; no version is needed.
  store.db
    .prepare("UPDATE turnless_agent_roster SET version=4 WHERE native_thread_id='worker'")
    .run();
  installScheduleSchema(store);
  const schedule = store.db.prepare(
    `INSERT INTO turnless_schedules VALUES(?,?,?,?,1,?,?,?,?,?,?,?,NULL,NULL)`,
  );
  const next = "2026-10-23T09:00:00.000Z";
  schedule.run(
    "daily",
    "p",
    "worker",
    "worker",
    "active",
    "Daily",
    "Body",
    "UTC",
    "0 9 * * *",
    null,
    next,
  );
  schedule.run(
    "weekly",
    "p",
    ADMIN,
    "worker",
    "active",
    "Weekly",
    "Body",
    "UTC",
    "0 9 * * 1",
    null,
    next,
  );
  schedule.run(
    "off",
    "p",
    ADMIN,
    "worker",
    "paused",
    "Off",
    "Body",
    "UTC",
    "0 9 * * *",
    null,
    null,
  );

  // The name is the thread title, whatever its case; an ID still works.
  assert.equal(resolveArchiveMember(store, principal, " WORKER "), "worker");
  assert.equal(resolveArchiveMember(store, principal, "worker"), "worker");
  assert.throws(() => resolveArchiveMember(store, principal, "Nobody"), /No roster member/);
  threads.push({ id: "twin", projectId: "p", title: "Heir" });
  store.db
    .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
    .run("p", "twin");
  assert.throws(() => resolveArchiveMember(store, principal, "Heir"), /More than one/);
  threads.pop();
  store.db.prepare("DELETE FROM turnless_agent_roster WHERE native_thread_id='twin'").run();

  const request = {
    key: "by-name",
    threadId: resolveArchiveMember(store, principal, "Worker"),
    successor: resolveArchiveMember(store, principal, "heir", { activeOnly: true }),
  };
  let op = recordAgentArchive(store, principal, request);
  op = archiveAgentRoster(store, principal, request, op);
  assert.equal(op.stage, "roster-archived");
  const schedules = () =>
    Object.fromEntries(
      store.db
        .prepare(
          "SELECT id,owner,created_by AS author,state,next_at AS next FROM turnless_schedules",
        )
        .all()
        .map((row) => [row.id, row]),
    );
  // Still switched on, now the successor's; an author who left would stop the next run.
  assert.deepEqual(
    { ...schedules().daily },
    {
      id: "daily",
      owner: "heir",
      author: "heir",
      state: "active",
      next,
    },
  );
  assert.deepEqual(
    { ...schedules().weekly },
    {
      id: "weekly",
      owner: "heir",
      author: ADMIN,
      state: "active",
      next,
    },
  );
  assert.equal(schedules().off.owner, "worker");
  assert.equal(schedules().off.state, "paused");
  assert.equal(readTask(store, principal, "owned").owner, "heir");

  threads[1].archivedAt = "2026-10-04";
  op = finishAgentArchive(store, principal, request, op);
  assert.equal(
    op.result.moved,
    "1 open task, 1 task it had handed out, 1 waiting question and 2 running schedules moved to Heir.",
  );
  // An identical retry by name finds the archived character and replays the answer.
  assert.equal(resolveArchiveMember(store, principal, "Worker"), "worker");
  assert.throws(
    () => resolveArchiveMember(store, principal, "Worker", { activeOnly: true }),
    /No roster member/,
  );
  assert.equal(recordAgentArchive(store, principal, request).result.moved, op.result.moved);
});

test("archive without a successor or a version pauses schedules and says nothing moved", (t) => {
  const { store, threads, principal } = fixture(t);
  installScheduleSchema(store);
  store.db
    .prepare(`INSERT INTO turnless_schedules VALUES(?,?,?,?,1,'active',?,?,?,?,?,?,NULL,NULL)`)
    .run(
      "daily",
      "p",
      ADMIN,
      "worker",
      "Daily",
      "Body",
      "UTC",
      "0 9 * * *",
      null,
      "2026-10-23T09:00:00.000Z",
    );
  const request = { key: "plain", threadId: "worker" };
  let op = recordAgentArchive(store, principal, request);
  op = archiveAgentRoster(store, principal, request, op);
  assert.equal(
    store.db.prepare("SELECT state FROM turnless_schedules WHERE id='daily'").get().state,
    "paused",
  );
  threads[1].archivedAt = "2026-10-04";
  op = finishAgentArchive(store, principal, request, op);
  assert.match(op.result.moved, /nothing moved; its schedules are paused/);
});

test("successor handoff refuses plain, self, foreign and archived targets and rolls back on failure", (t) => {
  const { store, threads, principal, request } = handoffFixture(t);
  threads.push({ id: "plain", projectId: "p", title: "Plain" });
  for (const successor of ["plain", "worker", "foreign", "missing"])
    assert.throws(
      () => recordAgentArchive(store, principal, { ...request, successor }),
      /successor/,
    );
  store.db
    .prepare(
      "UPDATE turnless_agent_roster SET lifecycle='archived' WHERE native_thread_id='successor'",
    )
    .run();
  assert.throws(() => recordAgentArchive(store, principal, request), /successor/);
  store.db
    .prepare(
      "UPDATE turnless_agent_roster SET lifecycle='active' WHERE native_thread_id='successor'",
    )
    .run();
  const op = recordAgentArchive(store, principal, request);
  store.db.exec(
    "CREATE TRIGGER fail_handoff BEFORE INSERT ON turnless_roster_receipts BEGIN SELECT RAISE(ABORT,'injected failure'); END",
  );
  assert.throws(() => archiveAgentRoster(store, principal, request, op), /injected failure/);
  assert.equal(readTask(store, principal, "owned").owner, "worker");
  assert.equal(store.get("assigned").author, "worker");
  assert.equal(readTask(store, principal, "question").question.answerer, "worker");
  assert.equal(recordAgentArchive(store, principal, request).stage, "recorded");
  assert.equal(
    readRoster(store, "p", threads).members.some((m) => m.id === "worker"),
    true,
  );
});

test("unarchive enforces owner authority, version and deleted-thread guards and keeps seat brief and notes", (t) => {
  const { root, store, threads, principal } = fixture(t);
  const target = threads.find((t) => t.id === "worker");
  store.db
    .prepare("UPDATE turnless_agent_roster SET role='owner' WHERE native_thread_id=?")
    .run(ADMIN);
  putRoster(store, principal, {
    key: "worker-setup",
    id: "worker",
    expectedVersion: 0,
    role: "worker",
    reportsTo: ADMIN,
    lifecycle: "active",
    aliases: ["reviewer"],
    seat: { outcome: "Review releases" },
  });
  putSeat(
    store,
    "p",
    "worker",
    { title: "Reviewer", kind: "worker", outcome: "Review releases" },
    { title: "Stored welcome", body: "Original brief" },
  );
  writeNotes(root, "worker", "Retain review context.");
  const archive = { key: "archive", threadId: "worker", expectedVersion: 1 };
  const op = recordAgentArchive(store, principal, archive);
  archiveAgentRoster(store, principal, archive, op);
  target.archivedAt = "2026-10-01T00:00:00Z";
  finishAgentArchive(store, principal, archive, op);
  const seat = store.db
    .prepare("SELECT * FROM turnless_agent_seats WHERE native_thread_id='worker'")
    .get();
  const input = { key: "restore", threadId: "worker", expectedVersion: 2 };
  const owner = { ...principal, rosterAdministrators: [] };
  assert.throws(
    () => recordAgentUnarchive(store, owner, { ...input, expectedVersion: 1 }),
    /version conflict/,
  );
  const restore = recordAgentUnarchive(store, owner, input);
  assert.equal(prepareAgentUnarchiveDispatch(store, owner, input, restore).archived, true);
  assert.throws(() => finishAgentUnarchive(store, owner, input, restore), /readback is incomplete/);
  target.archivedAt = null;
  const result = finishAgentUnarchive(store, owner, input, restore).result;
  assert.equal(result.agent.version, 3);
  assert.equal(result.agent.lifecycle, "active");
  assert.equal(readNotes(root, "worker"), "Retain review context.");
  assert.deepEqual(result.agent.aliases, ["reviewer"]);
  assert.deepEqual(
    store.db.prepare("SELECT * FROM turnless_agent_seats WHERE native_thread_id='worker'").get(),
    seat,
  );
  assert.deepEqual(recordAgentUnarchive(store, owner, input).result, result);
  assert.throws(
    () => recordAgentUnarchive(store, owner, { ...input, expectedVersion: 3 }),
    /key conflicts/,
  );
  target.archivedAt = "2026-10-01T00:00:00Z";
  store.db
    .prepare("UPDATE turnless_agent_roster SET reports_to=NULL WHERE native_thread_id='worker'")
    .run();
  assert.throws(
    () => recordAgentUnarchive(store, owner, { ...input, key: "other", expectedVersion: 3 }),
    /only workers that report/,
  );
  target.deletedAt = "2026-10-02T00:00:00Z";
  assert.throws(
    () => recordAgentUnarchive(store, principal, { ...input, key: "deleted", expectedVersion: 3 }),
    /deleted or unavailable/,
  );
});

test("existing operation CHECK migrates without losing archived receipts", (t) => {
  const { store, threads, principal } = fixture(t);
  const archive = { key: "archive-old", threadId: "worker", expectedVersion: 0 };
  const op = recordAgentArchive(store, principal, archive);
  archiveAgentRoster(store, principal, archive, op);
  threads.find((t) => t.id === "worker").archivedAt = "2026-10-01T00:00:00Z";
  const old = finishAgentArchive(store, principal, archive, op).result;
  const sql = store.db
    .prepare("SELECT sql FROM sqlite_schema WHERE name='turnless_agent_operations'")
    .get().sql;
  store.db.exec(`ALTER TABLE turnless_agent_operations RENAME TO prior_operations;
    ${sql.replace("'create','archive','unarchive'", "'create','archive'")};
    INSERT INTO turnless_agent_operations SELECT * FROM prior_operations; DROP TABLE prior_operations;`);
  const restore = recordAgentUnarchive(store, principal, {
    key: "restore-old",
    threadId: "worker",
    expectedVersion: 1,
  });
  assert.equal(restore.kind, "unarchive");
  assert.deepEqual(recordAgentArchive(store, principal, archive).result, old);
  installRosterSchema(store);
});
