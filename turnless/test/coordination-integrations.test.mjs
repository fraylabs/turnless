// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { test } from "node:test";
import assert from "node:assert/strict";
import { BoardStore } from "@turnless/board-engine";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installCoordinationSource } from "../modules/coordination/source-schema.mjs";
import { installTaskSchema, bindTaskMembers, setTaskProjectEnabled, createTodo } from "../modules/coordination/tasks.mjs";
import { installRosterSchema } from "../modules/coordination/roster.mjs";
import { executeCommand } from "../modules/coordination/commands.mjs";
import { readCompanyServiceSeats, seedCompanySeatSettings } from "../modules/company-seat-settings.mjs";
import { putIntegration } from "../modules/coordination/integrations.mjs";

const RECOVERY = "fixture-recovery-thread";

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "turnless-integrations-")));
  const store = new BoardStore({ path: join(dir, "board.sqlite") });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true });
  });
  store.register([
    { id: "recording-seat", title: "Recorder" },
    { id: "infra-seat", title: "Infrastructure" },
    { id: "other-seat", title: "Other" },
  ]);
  installCoordinationSource(store);
  installTaskSchema(store);
  installRosterSchema(store);
  setTaskProjectEnabled(store, "p", true);
  bindTaskMembers(store, "p", [
    { actor: "recording-seat", nativeThreadId: "recording-thread" },
    { actor: "infra-seat", nativeThreadId: RECOVERY },
    { actor: "other-seat", nativeThreadId: "other-thread" },
  ]);
  store.db.prepare("INSERT INTO turnless_agent_roster VALUES(?,?,? ,NULL,'active',1)")
    .run("p", "recording-thread", "worker");
  store.db.prepare("INSERT INTO turnless_agent_roster VALUES(?,?,? ,NULL,'active',1)")
    .run("p", RECOVERY, "owner");
  store.db.prepare("INSERT INTO turnless_agent_roster VALUES(?,?,? ,NULL,'active',1)")
    .run("p", "other-thread", "worker");
  return { dir, store, principal: { actor: "recording-seat", projectId: "p", recoverySeat: RECOVERY, memberIds: ["recording-seat", "infra-seat", "other-seat"] } };
}

const redEntry = (id, health = "failing") => ({
  id, service: "Mail provider", name: "Production mail", purpose: "Send account notices",
  identity: "mail@example.test", account: "production", health,
});

test("red integration work is assigned to its active recording seat and deduplicated", (t) => {
  const { store, principal } = fixture(t);
  const first = putIntegration(store, principal, redEntry("mail"));
  assert.equal(first.todo, "integration-agent-mail");
  const assigned = store.db.prepare("SELECT owner,state FROM turnless_tasks WHERE id=?").get(first.todo);
  assert.equal(assigned.owner, "recording-seat");
  assert.equal(assigned.state, "queued");
  const second = putIntegration(store, principal, { ...redEntry("mail", "expiring"), name: "Updated" });
  assert.equal(second.todo, first.todo);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM turnless_tasks WHERE id LIKE 'integration-agent-%'").get().n, 1);
});

test("one-time company setup preserves the issue lead, recovery seat and vault seat", (t) => {
  const { dir, store, principal } = fixture(t);
  const lead = "other-thread";
  const settings = { lead, recovery: RECOVERY, vault: RECOVERY };
  seedCompanySeatSettings(dir, settings);
  // A later retry cannot overwrite an existing administrator choice.
  seedCompanySeatSettings(dir, { lead: "new-lead", recovery: "new-recovery", vault: "new-vault" });
  const { lead: issueLead } = JSON.parse(readFileSync(join(dir, "company", "issues.json"), "utf8"));
  const { recovery, vault } = readCompanyServiceSeats(dir);
  assert.equal(issueLead, lead);
  assert.equal(vault, RECOVERY);
  const issue = executeCommand(store, { ...principal, issueLead, attachedProjectIds: new Set(["p"]),
    rosterThreads: [
      { id: "recording-thread", projectId: "p", title: "Recorder" },
      { id: lead, projectId: "p", title: "Issue lead" },
    ],
  }, { command: "issue.open", key: "fixture-issue", title: "Example issue", body: "Synthetic report" });
  assert.equal(issue.owner, null);
  const wake = store.db.prepare("SELECT recipient FROM turnless_message_deliveries WHERE message_id LIKE 'turnless-issue-wake:%'").get();
  assert.equal(wake.recipient, "other-seat");
  store.db.prepare("UPDATE turnless_agent_roster SET lifecycle='archived' WHERE native_thread_id='recording-thread'").run();
  const result = putIntegration(store, { ...principal, recoverySeat: recovery }, redEntry("migrated"));
  assert.equal(store.db.prepare("SELECT owner FROM turnless_tasks WHERE id=?").get(result.todo).owner, "infra-seat");
});

test("missing or archived recording seat routes red integration work to the configured recovery seat", (t) => {
  const { store, principal } = fixture(t);
  store.db.prepare("UPDATE turnless_agent_roster SET lifecycle='archived' WHERE native_thread_id='recording-thread'").run();
  const archived = putIntegration(store, principal, redEntry("archived"));
  assert.equal(store.db.prepare("SELECT owner FROM turnless_tasks WHERE id=?").get(archived.todo).owner, "infra-seat");

  const missingPrincipal = { ...principal, actor: "other-seat" };
  store.db.prepare("DELETE FROM turnless_agent_roster WHERE native_thread_id='other-thread'").run();
  const missing = putIntegration(store, missingPrincipal, redEntry("missing"));
  assert.equal(store.db.prepare("SELECT owner FROM turnless_tasks WHERE id=?").get(missing.todo).owner, "infra-seat");
});

test("red integration recovery refuses when no recovery seat is configured", (t) => {
  const { store, principal } = fixture(t);
  store.db.prepare("UPDATE turnless_agent_roster SET lifecycle='archived' WHERE native_thread_id='recording-thread'").run();
  assert.throws(
    () => putIntegration(store, { ...principal, recoverySeat: undefined }, redEntry("unconfigured")),
    /Set a recovery seat in company\/service-seats\.json/,
  );
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM turnless_tasks").get().n, 0);
});

test("existing open integration To-do stays open without filing another task", (t) => {
  const { store, principal } = fixture(t);
  createTodo(store, principal, {
    command: "todo.create", id: "integration-legacy", key: "integration-legacy",
    title: "Mail provider: failing", ask: "Existing follow-up", kind: "action",
    userOnly: false,
  });
  const result = putIntegration(store, principal, redEntry("legacy"));
  assert.equal(result.todo, "integration-legacy");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM turnless_tasks WHERE id='integration-agent-legacy'").get().n, 0);
  assert.equal(store.db.prepare("SELECT state FROM turnless_tasks WHERE id='integration-legacy'").get().state, "waiting");
});

test("working integrations do not create recovery tasks", (t) => {
  const { store, principal } = fixture(t);
  assert.equal(putIntegration(store, principal, redEntry("healthy", "working")).todo, null);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM turnless_tasks").get().n, 0);
});
