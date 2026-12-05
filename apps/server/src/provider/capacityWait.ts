import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export const accountCooldownSql = `
    SELECT json_extract(payload_json, '$.accountId') AS "accountId",
      MAX(json_extract(payload_json, '$.until')) AS "until"
    FROM projection_thread_activities WHERE kind = 'provider.capacity.exhausted'
    GROUP BY json_extract(payload_json, '$.accountId')
  `;

export const accountCooldowns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql.unsafe<{ readonly accountId: string; readonly until: number }>(
    accountCooldownSql,
  );
  return new Map(rows.map((row) => [row.accountId, row.until]));
});

/** Reconstruct only explicitly held, never-attempted requests. The immutable
 * native event is the request; this is not a second work queue. A claim is an
 * uncertainty fence, not a lease: a crash must never make a send replayable. */
// Start from the sparse, indexed wait receipts, not every historical turn.
// Include aggregate_kind on successor reads to use the existing stream index.
export const pendingCapacityRequestSql = `
    WITH waits AS MATERIALIZED (
        SELECT stream_id, json_extract(payload_json, '$.activity.payload.eventId') AS event_id
        FROM orchestration_events w
        WHERE w.aggregate_kind = 'thread' AND w.event_type = 'thread.activity-appended'
          AND json_extract(w.payload_json, '$.activity.kind') = 'provider.capacity.waiting'
          -- A wait comes after its request, so a later turn start in the stream
          -- supersedes that request (the replay fence below says the same). Drop
          -- those waits here from the start-request index alone: on the live
          -- 0.0.465 store 26 of 2719 waits remain, and only they need the
          -- per-request event reads below (#14, 1.4 s on the main thread).
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_events s
            WHERE s.aggregate_kind = 'thread' AND s.stream_id = w.stream_id
              AND s.event_type = 'thread.turn-start-requested' AND s.sequence > w.sequence
          )
    )
    SELECT DISTINCT e.sequence, e.event_id AS "eventId"
    FROM waits w JOIN orchestration_events e ON e.event_id = w.event_id
    WHERE e.aggregate_kind = 'thread' AND e.stream_id = w.stream_id
      AND e.event_type = 'thread.turn-start-requested'
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_events x
        WHERE x.aggregate_kind = 'thread' AND x.stream_id = e.stream_id AND x.sequence > e.sequence
          AND (
            x.event_type IN ('thread.turn-interrupt-requested', 'thread.session-stop-requested',
              'thread.turn-start-requested', 'thread.settled', 'thread.deleted')
            OR (x.event_type = 'thread.activity-appended'
              AND json_extract(x.payload_json, '$.activity.kind') IN (
                'provider.capacity.claimed', 'provider.turn.input.accepted', 'provider.turn.start.failed')
              AND json_extract(x.payload_json, '$.activity.payload.requestId') =
                json_extract(e.payload_json, '$.messageId'))
          )
      )
    ORDER BY e.sequence
  `;

export const pendingCapacityRequests = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.unsafe<{ readonly sequence: number; readonly eventId: string }>(
    pendingCapacityRequestSql,
  );
});
