import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE agent_inbox_items (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL,
    source_project_id TEXT NOT NULL,
    recipient_thread_id TEXT NOT NULL,
    sender_thread_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('message', 'task')),
    text TEXT NOT NULL,
    title TEXT,
    created_at TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'done')),
    completed_at TEXT,
    result TEXT,
    completion_command_id TEXT,
    completion_fence INTEGER,
    CHECK ((state = 'queued' AND completed_at IS NULL AND result IS NULL) OR
           (state = 'done' AND completed_at IS NOT NULL AND result IS NOT NULL)),
    CHECK ((completion_command_id IS NULL) = (completion_fence IS NULL))
  )`;
  yield* sql`CREATE INDEX agent_inbox_queue ON agent_inbox_items(project_id, recipient_thread_id, state, sequence)`;
  yield* sql`CREATE TABLE agent_inbox_attempts (
    command_id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL REFERENCES agent_inbox_items(item_id),
    fence INTEGER NOT NULL CHECK (fence > 0),
    state TEXT NOT NULL CHECK (state IN ('prepared', 'accepted', 'terminal')),
    prepared_at TEXT NOT NULL,
    command_json TEXT NOT NULL,
    accepted_at TEXT,
    turn_id TEXT,
    terminal_at TEXT,
    outcome TEXT CHECK (outcome IN ('completed', 'failed')),
    result TEXT,
    UNIQUE(item_id, fence),
    CHECK (turn_id IS NULL OR accepted_at IS NOT NULL),
    CHECK (state != 'accepted' OR accepted_at IS NOT NULL),
    CHECK ((state = 'terminal' AND terminal_at IS NOT NULL AND outcome IS NOT NULL) OR
           (state != 'terminal' AND terminal_at IS NULL AND outcome IS NULL AND result IS NULL))
  )`;
  yield* sql`CREATE UNIQUE INDEX agent_inbox_active_attempt ON agent_inbox_attempts(item_id) WHERE state != 'terminal'`;
});
