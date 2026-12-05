import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layerMemory())("turn correlation migration", (it) => {
  it.effect("preserves event and activity evidence and installs seekable indexes once", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 52 });
      for (const [id, kind] of [
        ["start", "thread.turn-start-requested"],
        ["interrupt", "thread.turn-interrupt-requested"],
        ["stop", "thread.session-stop-requested"],
      ] as const) {
        yield* sql`INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json)
          VALUES (${id},'thread',${id},1,${kind},'2026-09-20T00:00:00Z','user','{}','{}')`;
      }
      yield* sql`INSERT INTO projection_thread_activities(activity_id,thread_id,turn_id,tone,kind,summary,payload_json,created_at,sequence)
        VALUES ('error','start','turn','error','runtime.error','quota','{}','2026-09-20T00:00:00Z',1)`;
      const events = yield* sql`SELECT * FROM orchestration_events ORDER BY sequence`;
      const activities = yield* sql`SELECT * FROM projection_thread_activities`;
      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 53 }), [
        [53, "TurnCorrelationIndexes"],
      ]);
      assert.deepEqual(yield* sql`SELECT * FROM orchestration_events ORDER BY sequence`, events);
      assert.deepEqual(yield* sql`SELECT * FROM projection_thread_activities`, activities);
      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 53 }), []);
      const plans = [
        [
          "idx_orch_thread_start_sequence",
          "SELECT payload_json FROM orchestration_events WHERE aggregate_kind='thread' AND stream_id='start' AND event_type='thread.turn-start-requested' ORDER BY sequence DESC LIMIT 1",
        ],
        [
          "idx_orch_thread_stop_time",
          "SELECT 1 FROM orchestration_events WHERE stream_id='stop' AND aggregate_kind='thread' AND event_type IN ('thread.turn-interrupt-requested','thread.session-stop-requested') AND occurred_at>='2026-09-20'",
        ],
        [
          "idx_activity_turn_error",
          "SELECT payload_json FROM projection_thread_activities WHERE thread_id='start' AND turn_id='turn' AND kind='runtime.error' ORDER BY sequence DESC,created_at DESC,activity_id DESC LIMIT 32",
        ],
      ];
      for (const [index, query] of plans) {
        const plan = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`);
        const detail = plan.map((row) => row.detail).join("\n");
        assert.include(detail, `USING INDEX ${index}`);
        assert.notInclude(detail, "USE TEMP B-TREE");
      }
    }),
  );
});
