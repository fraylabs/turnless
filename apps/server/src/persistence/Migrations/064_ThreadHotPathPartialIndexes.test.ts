import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../Migrations.ts";

// Issue #14: the live 0.0.465 slow-sql records named these reads. Each
// walked a long thread's whole history on the main thread to find a few rows.
const LIFECYCLE = `SELECT activity_id FROM projection_thread_activities
  WHERE thread_id = 'long'
    AND kind IN (
      'user-input.requested',
      'user-input.resolved',
      'provider.user-input.respond.failed'
    )
  ORDER BY CASE WHEN sequence IS NULL THEN 0 ELSE 1 END ASC, sequence ASC, created_at ASC, activity_id ASC`;
const STREAMING = `SELECT min(created_at) AS at FROM projection_thread_messages
  WHERE thread_id='long' AND is_streaming=1`;
// Same text as TaskDelivery turnRunningSince.
const SESSION_SET = `SELECT MIN(occurred_at) AS at FROM orchestration_events
  WHERE aggregate_kind='thread' AND stream_id='long' AND event_type='thread.session-set'
    AND json_extract(payload_json,'$.session.activeTurnId')='t19000'`;

it.layer(NodeSqliteClient.layerMemory())("thread hot-path partial indexes", (it) => {
  it.effect("serve the lifecycle and streaming reads from their own small indexes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 64 });
      // A long thread: many ordinary activities and settled messages, a few that match.
      yield* sql.unsafe(`
        WITH RECURSIVE r(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM r WHERE i < 20000)
        INSERT INTO projection_thread_activities(activity_id,thread_id,turn_id,tone,kind,summary,payload_json,created_at,sequence)
        SELECT 'a' || i, 'long', 'turn', 'info',
          CASE WHEN i % 5000 = 0 THEN 'user-input.requested' ELSE 'tool.completed' END,
          's', '{}', printf('2026-11-12T00:00:%05d', i), i
        FROM r`);
      yield* sql.unsafe(`
        WITH RECURSIVE r(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM r WHERE i < 20000)
        INSERT INTO projection_thread_messages(message_id,thread_id,turn_id,role,text,is_streaming,created_at,updated_at)
        SELECT 'm' || i, 'long', 'turn', 'assistant', 't', CASE WHEN i = 19999 THEN 1 ELSE 0 END,
          printf('2026-11-12T00:00:%05d', i), printf('2026-11-12T00:00:%05d', i)
        FROM r`);
      yield* sql.unsafe(`
        WITH RECURSIVE r(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM r WHERE i < 20000)
        INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json)
        SELECT 'e' || i, 'thread', 'long', i, 'thread.session-set', printf('2026-11-12T00:00:%05d', i),
          'server', json_object('session', json_object('activeTurnId', 't' || (i / 10 * 10))), '{}'
        FROM r`);
      for (const [index, query] of [
        ["idx_projection_thread_activities_user_input_lifecycle", LIFECYCLE],
        ["idx_projection_thread_messages_streaming", STREAMING],
        ["idx_orch_thread_session_set_turn", SESSION_SET],
      ] as const) {
        const plan = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`);
        const detail = plan.map((row) => row.detail).join("\n");
        // "USING INDEX" or "USING COVERING INDEX": either way, its own index.
        assert.include(detail, ` INDEX ${index} `, detail);
      }
      const lifecycle = yield* sql.unsafe<{ readonly activity_id: string }>(LIFECYCLE);
      assert.deepEqual(
        lifecycle.map((row) => row.activity_id),
        ["a5000", "a10000", "a15000", "a20000"],
      );
      const streaming = yield* sql.unsafe<{ readonly at: string | null }>(STREAMING);
      assert.equal(streaming[0]?.at, "2026-11-12T00:00:19999");
      const sessionSet = yield* sql.unsafe<{ readonly at: string | null }>(SESSION_SET);
      assert.equal(sessionSet[0]?.at, "2026-11-12T00:00:19000");
      // Running the migrations again adds nothing.
      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 64 }), []);
    }),
  );
});
