// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { installWorkSchema } from "../modules/coordination/work-schema.mjs";
import {
  assignTask,
  installTaskSchema,
  readTask,
  setTaskProjectEnabled,
} from "../modules/coordination/tasks.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "work-schema-"));
  const store = new BoardStore({ path: join(root, "board.sqlite") });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  store.register(["author", "owner"].map((id) => ({ id, title: id })));
  return store;
}
const tables = (store) =>
  store.db
    .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'turnless_%'")
    .all()
    .map(({ name }) => name)
    .sort();

test("a fresh Board gets only the inbox tables", (t) => {
  const store = fixture(t);
  installWorkSchema(store);
  installWorkSchema(store);
  assert.deepEqual(tables(store), [
    "turnless_agent_aliases",
    "turnless_agent_operations",
    "turnless_agent_roster",
    "turnless_agent_seats",
    "turnless_coordination_messages",
    "turnless_delivery_meta",
    "turnless_meeting_decisions",
    "turnless_meeting_delivery_reads",
    "turnless_meeting_lines",
    "turnless_meeting_link_outbox",
    "turnless_meeting_members",
    "turnless_meetings",
    "turnless_message_deliveries",
    "turnless_missed_wakes",
    "turnless_roster_receipts",
    "turnless_schedule_reflections",
    "turnless_schedules",
    "turnless_task_child_waits",
    "turnless_task_child_waits_seen",
    "turnless_task_events",
    "turnless_task_job_waits",
    "turnless_task_links",
    "turnless_task_members",
    "turnless_task_message_waits",
    "turnless_task_projects",
    "turnless_task_receipts",
    "turnless_task_scratch_manifests",
    "turnless_task_task_waits",
    "turnless_tasks",
  ]);
  assert.equal(
    store.db
      .prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='trigger' AND name LIKE 'turnless_%'")
      .get().n,
    0,
  );
});

test("an existing Board keeps its removed-feature tables and data and still takes tasks", (t) => {
  const store = fixture(t);
  // The shape older Boards have: the change counter with its triggers, New Work
  // tables and the New Work delivery mode on task projects.
  store.db.exec(`
    CREATE TABLE turnless_coordination_generation (id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL);
    INSERT INTO turnless_coordination_generation VALUES(1,1);
    CREATE TABLE turnless_task_projects (project_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL,
      delivery_mode TEXT NOT NULL DEFAULT 'full', legacy_source_project TEXT);
    CREATE TABLE turnless_new_work (id TEXT PRIMARY KEY, task_id TEXT, state TEXT);
    INSERT INTO turnless_new_work VALUES('w','old-task','paused');
    CREATE TABLE turnless_autonomy_checkpoints (id TEXT PRIMARY KEY);
    CREATE TRIGGER turnless_coordination_messages_INSERT AFTER INSERT ON messages BEGIN
      UPDATE turnless_coordination_generation SET generation=generation+1 WHERE id=1; END;`);
  installWorkSchema(store);
  installTaskSchema(store);
  store.db.exec("ALTER TABLE turnless_tasks DROP COLUMN summary");
  installTaskSchema(store);
  assert.ok(
    store.db.prepare("PRAGMA table_info(turnless_tasks)").all().some(({ name }) => name === "summary"),
  );
  setTaskProjectEnabled(store, "p", true);
  const task = assignTask(
    store,
    { actor: "author", projectId: "p", memberIds: ["author", "owner"] },
    { id: "t", key: "t", owner: "owner", title: "Ship", body: "Ship it" },
  );
  assert.equal(task.state, "queued");
  assert.equal(task.summary, "Ship");
  assert.equal(readTask(store, { actor: "owner", projectId: "p" }, "t").owner, "owner");
  assert.deepEqual(store.db.prepare("SELECT * FROM turnless_new_work").all().map((row) => ({ ...row })), [
    { id: "w", task_id: "old-task", state: "paused" },
  ]);
  assert.ok(tables(store).includes("turnless_autonomy_checkpoints"));
  assert.ok(
    store.db.prepare("SELECT generation FROM turnless_coordination_generation").get().generation > 1,
  );
});
