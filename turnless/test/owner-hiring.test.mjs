// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { installCoordinationSource } from "../modules/coordination/source-schema.mjs";
import { installTaskSchema, setTaskProjectEnabled } from "../modules/coordination/tasks.mjs";
import {
  installRosterSchema,
  isRosterOwner,
  requireHiringAuthority,
} from "../modules/coordination/roster.mjs";
import { executeCommand } from "../modules/coordination/commands.mjs";
import {
  peekAgentCreate,
  recordAgentArchive,
  recordAgentCreate,
} from "../modules/coordination/agent-lifecycle.mjs";
import {
  dueEphemeralArchives,
  endAgentRun,
  markEphemeralArchived,
  openAgentRuns,
  recordAgentRun,
  recordEphemeralWorker,
} from "../modules/coordination/ephemeral-workers.mjs";

const OWNER = "owner";
const selection = { instanceId: "personal", model: "gpt" };

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "owner-hiring-")));
  const store = new BoardStore({ path: join(root, "board.sqlite") });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true });
  });
  installCoordinationSource(store);
  installTaskSchema(store);
  setTaskProjectEnabled(store, "p", true);
  installRosterSchema(store);
  const roster = store.db.prepare("INSERT INTO turnless_agent_roster VALUES('p',?,?,?,'active',1)");
  roster.run(OWNER, "Owner", null);
  roster.run("mine", "worker", OWNER);
  roster.run("theirs", "worker", "someone");
  const threads = ["owner", "mine", "theirs", "plain", "someone"].map((id) => ({
    id,
    projectId: "p",
    title: id,
    modelSelection: selection,
  }));
  threads.push({ id: "elsewhere", projectId: "shared", title: "x", modelSelection: selection });
  const principal = (nativeThreadId) => ({
    actor: nativeThreadId,
    projectId: "p",
    nativeThreadId,
    rosterThreads: threads,
    attachedProjectIds: new Set(["p", "shared"]),
    rosterAdministrators: [],
  });
  const hire = {
    key: "hire-1",
    title: "Helper",
    projectId: "p",
    modelSelection: selection,
    role: "worker",
    reportsTo: OWNER,
  };
  return { store, principal, hire };
}

test("the owner role comes from the caller's roster entry, never from input", (t) => {
  const { store, principal } = fixture(t);
  assert.equal(isRosterOwner(store, principal(OWNER)), true);
  assert.equal(isRosterOwner(store, principal("mine")), false);
  assert.deepEqual(requireHiringAuthority(store, principal(OWNER)), {
    projects: new Set(["p", "shared"]),
    administrator: false,
  });
  assert.throws(() => requireHiringAuthority(store, principal("plain")), /owners may hire/);
  store.db
    .prepare("UPDATE turnless_agent_roster SET lifecycle='archived' WHERE native_thread_id=?")
    .run(OWNER);
  assert.throws(() => requireHiringAuthority(store, principal(OWNER)), /owners may hire/);
});

test("an owner hires only workers reporting to itself, across the company Board", (t) => {
  const { store, principal, hire } = fixture(t);
  assert.equal(peekAgentCreate(store, principal(OWNER), hire), null);
  for (const [change, pattern] of [
    [{ role: "owner" }, /report to them/],
    [{ role: null }, /report to them/],
    [{ reportsTo: "someone" }, /report to them/],
    [{ projectId: "other-board" }, /not attached/],
  ])
    assert.throws(
      () => recordAgentCreate(store, principal(OWNER), { ...hire, key: "x", ...change }),
      pattern,
    );
  assert.throws(
    () => recordAgentCreate(store, principal("mine"), { ...hire, reportsTo: "mine" }),
    /owners may hire/,
  );
  assert.throws(
    () => recordAgentCreate(store, principal("plain"), { ...hire, reportsTo: "plain" }),
    /owners may hire/,
  );
  assert.equal(
    recordAgentCreate(store, principal(OWNER), { ...hire, projectId: "shared" }).stage,
    "recorded",
  );
});

test("an owner archives only workers that report to it, and cannot edit the roster directly", (t) => {
  const { store, principal } = fixture(t);
  const archive = (threadId) =>
    recordAgentArchive(store, principal(OWNER), {
      key: `a-${threadId}`,
      threadId,
      expectedVersion: 1,
    });
  assert.throws(() => archive("theirs"), /report to them/);
  assert.equal(archive("mine").stage, "recorded");
  assert.throws(
    () =>
      executeCommand(store, principal(OWNER), {
        command: "roster.put",
        key: "promote",
        id: "plain",
        expectedVersion: 0,
        role: "owner",
        reportsTo: null,
        lifecycle: "active",
        aliases: [],
      }),
    /configured roster administrators/,
  );
});

test("agent.create refuses ephemeral hires; earlier ephemeral seats still retire", (t) => {
  const { store, principal, hire } = fixture(t);
  for (const request of [
    { ...hire, ephemeral: true },
    { ...hire, ephemeral: true, brief: { title: "One job", body: "Do it" } },
  ])
    assert.throws(
      () => recordAgentCreate(store, principal(OWNER), request),
      (error) => error.message === "start a one-shot agent inside your own conversation instead",
    );
  assert.throws(
    () => recordAgentCreate(store, principal(OWNER), { ...hire, ephemeral: false }),
    /ephemeral flag/,
  );
  assert.deepEqual(dueEphemeralArchives(store), []);
  recordEphemeralWorker(store, {
    projectId: "p",
    threadId: "mine",
    owner: OWNER,
    briefTaskId: "brief-1",
  });
  recordEphemeralWorker(store, {
    projectId: "p",
    threadId: "mine",
    owner: OWNER,
    briefTaskId: "brief-1",
  });
  store.db.exec("PRAGMA foreign_keys=OFF");
  store.db
    .prepare(
      `INSERT INTO turnless_tasks(id,project_id,owner,state,version,updated_at)
      VALUES('brief-1','p','mine','working',1,'t')`,
    )
    .run();
  assert.deepEqual(dueEphemeralArchives(store), []);
  store.db.prepare("UPDATE turnless_tasks SET state='done' WHERE id='brief-1'").run();
  const [due] = dueEphemeralArchives(store);
  assert.deepEqual(due, {
    projectId: "p",
    threadId: "mine",
    owner: OWNER,
    request: { key: "ephemeral-archive.mine", threadId: "mine", expectedVersion: 1 },
  });
  // A message still queued for the worker reaches it before it retires.
  store.db
    .prepare(
      `INSERT INTO turnless_message_deliveries(message_id,recipient,project_id,sender_project_id,
      state,created_at,updated_at) VALUES('m-1','mine','p','p','queued','t','t')`,
    )
    .run();
  assert.deepEqual(dueEphemeralArchives(store), []);
  store.db.prepare("UPDATE turnless_message_deliveries SET state='delivered'").run();
  assert.equal(dueEphemeralArchives(store).length, 1);
  // A team message wakes the worker like any other, so it too reaches it first.
  store.db
    .prepare(
      `INSERT INTO turnless_message_deliveries(message_id,recipient,project_id,sender_project_id,
      state,created_at,updated_at) VALUES('turnless-announcement-copy:a:mine','mine','p','p','queued','t','t')`,
    )
    .run();
  assert.deepEqual(dueEphemeralArchives(store), []);
  store.db.prepare("UPDATE turnless_message_deliveries SET state='delivered'").run();
  assert.equal(dueEphemeralArchives(store).length, 1);
  // Once an archive is underway its pinned version is reused, whatever the roster says now.
  recordAgentArchive(store, principal(OWNER), due.request);
  store.db
    .prepare("UPDATE turnless_agent_roster SET version=2 WHERE native_thread_id='mine'")
    .run();
  assert.equal(dueEphemeralArchives(store)[0].request.expectedVersion, 1);
  markEphemeralArchived(store, "p", "mine");
  assert.deepEqual(dueEphemeralArchives(store), []);
});

test("agent.run: a run has no roster row, and its end reaches its character once, as a waking message", (t) => {
  const { store } = fixture(t);
  // On a live Board every roster seat is a message recipient.
  store.register([{ id: OWNER, title: "Owner" }]);
  const run = (runId, owner = OWNER) =>
    recordAgentRun(store, {
      runId,
      projectId: "p",
      owner,
      skillId: "cutter",
      skillName: "Cutter",
      deadlineAt: "2026-11-13T01:00:00.000Z",
    });
  assert.throws(() => run("agent-run-x", "plain"), /active roster seats only/);
  const rosterBefore = store.db.prepare("SELECT count(*) AS n FROM turnless_agent_roster").get().n;
  run("agent-run-1");
  run("agent-run-2");
  run("agent-run-3");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM turnless_agent_roster").get().n, rosterBefore);
  assert.deepEqual(
    openAgentRuns(store).map(({ runId, owner, skillName }) => ({ runId, owner, skillName })),
    ["agent-run-1", "agent-run-2", "agent-run-3"].map((runId) => ({ runId, owner: OWNER, skillName: "Cutter" })),
  );
  const delivered = (runId) =>
    store.db
      .prepare(
        `SELECT r.body, d.recipient, d.state FROM messages m
        JOIN revisions r ON r.message_id=m.id
        JOIN turnless_message_deliveries d ON d.message_id=m.id WHERE m.id=?`,
      )
      .all(`agent-run-result:${runId}`)
      .map((row) => ({ ...row }));

  assert.equal(endAgentRun(store, { runId: "agent-run-1", finished: true, text: "Cut 3 clips.\n\n(1200 tokens)" }), true);
  assert.deepEqual(delivered("agent-run-1"), [
    { body: "Agent run Cutter finished: Cut 3 clips.\n\n(1200 tokens)", recipient: OWNER, state: "queued" },
  ]);
  // Once only.
  assert.equal(endAgentRun(store, { runId: "agent-run-1", finished: true, text: "again" }), false);
  assert.equal(delivered("agent-run-1").length, 1);

  assert.equal(endAgentRun(store, { runId: "agent-run-2", finished: false, text: "it reached its 60-minute limit." }), true);
  assert.deepEqual(delivered("agent-run-2"), [
    { body: "Agent run Cutter stopped: it reached its 60-minute limit.", recipient: OWNER, state: "queued" },
  ]);
  // A run that never started is ended silently: its caller heard it at once.
  assert.equal(endAgentRun(store, { runId: "agent-run-3", finished: false, text: "it could not start.", silent: true }), true);
  assert.deepEqual(delivered("agent-run-3"), []);
  assert.deepEqual(openAgentRuns(store), []);
});
