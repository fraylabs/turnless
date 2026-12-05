import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// Issue #14: these reads run synchronously on the server's main thread, at every
// thread.session.set and every history-tree round. Without these indexes, SQLite
// walks a long thread's whole activity or message history to find a few rows,
// which held the event loop for seconds on the live 0.0.465 trace. Each
// index holds only the rows its read wants, so it stays small. The kind
// column lets SQLite seek each wanted kind directly, with or without ANALYZE.
// The session-set index serves the watchdog's "when did this turn first run"
// read (TaskDelivery turnRunningSince): a long thread has ~100k session-set
// events, and the read filtered each payload to find one turn.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_thread_activities_user_input_lifecycle
    ON projection_thread_activities(thread_id, kind)
    WHERE kind IN (
      'user-input.requested',
      'user-input.resolved',
      'provider.user-input.respond.failed'
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_thread_messages_streaming
    ON projection_thread_messages(thread_id, created_at)
    WHERE is_streaming = 1
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orch_thread_session_set_turn
    ON orchestration_events(stream_id, json_extract(payload_json, '$.session.activeTurnId'), occurred_at)
    WHERE aggregate_kind = 'thread' AND event_type = 'thread.session-set'
  `;
});
