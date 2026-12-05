import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** Index only explicit waits. No event/projection state is rewritten. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orch_events_capacity_wait
    ON orchestration_events(aggregate_kind, event_type, sequence)
    WHERE aggregate_kind = 'thread' AND event_type = 'thread.activity-appended'
      AND json_extract(payload_json, '$.activity.kind') = 'provider.capacity.waiting'
  `;
});
