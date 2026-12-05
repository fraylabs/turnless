import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// Correlation runs once per displayed turn. Avoid scanning all thread events
// and activities for sparse recovery, stop, and runtime-error evidence.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orch_thread_start_sequence
    ON orchestration_events(aggregate_kind, stream_id, event_type, sequence DESC)
    WHERE aggregate_kind = 'thread' AND event_type = 'thread.turn-start-requested'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orch_thread_stop_time
    ON orchestration_events(stream_id, occurred_at)
    WHERE aggregate_kind = 'thread'
      AND event_type IN ('thread.turn-interrupt-requested', 'thread.session-stop-requested')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_activity_turn_error
    ON projection_thread_activities(thread_id, turn_id, sequence DESC, created_at DESC, activity_id DESC)
    WHERE kind = 'runtime.error'
  `;
});
