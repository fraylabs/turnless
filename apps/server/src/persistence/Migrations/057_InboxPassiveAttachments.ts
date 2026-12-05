import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE agent_inbox_passive_attachments (
    item_id TEXT PRIMARY KEY REFERENCES agent_inbox_items(item_id),
    command_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    recipient_thread_id TEXT NOT NULL,
    sender_thread_id TEXT NOT NULL,
    text TEXT NOT NULL,
    attached_at TEXT NOT NULL
  )`;
});
