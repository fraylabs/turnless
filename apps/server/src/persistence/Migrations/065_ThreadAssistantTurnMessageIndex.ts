import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// Issue #14: the checkpoint reactor and the "does this turn have an assistant
// message" check read one turn's assistant messages. With only the
// (thread_id, created_at) indexes, SQLite walks the thread's whole transcript
// (14k rows on long threads) to find them, synchronously on the main thread.
// This partial index seeks straight to the turn's assistant rows, in order.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_thread_messages_assistant_turn
    ON projection_thread_messages(thread_id, turn_id, created_at, message_id)
    WHERE role = 'assistant'
  `;
});
