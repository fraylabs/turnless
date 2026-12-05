import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// Issue #14: task delivery's activity check reads
// MAX(updated_at) FROM projection_thread_messages WHERE thread_id=? AND updated_at>=?
// on every delivery pass. No index covers updated_at, so SQLite walks the
// thread's whole transcript (38k rows on the longest live thread, ~1 s cold),
// synchronously on the main thread. This index makes it a single seek.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_thread_messages_thread_updated
    ON projection_thread_messages(thread_id, updated_at)
  `;
});
