import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Queue order is rowid (insertion) order, which never ties.
  yield* sql`CREATE TABLE IF NOT EXISTS projection_queued_messages (
    message_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    message_json TEXT NOT NULL,
    queued_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_projection_queued_messages_thread
    ON projection_queued_messages(thread_id)`;
});
