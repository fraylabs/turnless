import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../persistence/Migrations.ts";
import {
  accountCooldowns,
  accountCooldownSql,
  pendingCapacityRequests,
  pendingCapacityRequestSql,
} from "./capacityWait.ts";

const layer = it.layer(NodeSqliteClient.layerMemory());
layer("capacity wait recovery", (it) => {
  it.effect(
    "migrates populated cooldown history without changing results and maintains indexed grouping",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 51 });
        yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<100000)
        INSERT INTO projection_thread_activities
          (activity_id,thread_id,tone,kind,summary,payload_json,created_at)
        SELECT 'noise-'||i,'history','info','provider.other','unrelated',
          '{"accountId":"a","until":9999999999999}','2026-09-20T00:00:00Z' FROM n
      `;
        for (const [id, thread, account, until] of [
          ["a1", "one", "a", 2000],
          ["a2", "two", "a", 9000],
          ["a3", "one", "a", 4000],
          ["b1", "two", "b", 3000],
          ["b2", "three", "b", 3000],
          ["expired", "three", "c", 0],
        ] as const) {
          yield* sql`INSERT INTO projection_thread_activities
          (activity_id,thread_id,tone,kind,summary,payload_json,created_at)
          VALUES (${id},${thread},'info','provider.capacity.exhausted','cooldown',
            json_object('accountId',${account},'until',${until}),'2026-09-20T00:00:00Z')`;
        }
        const before = yield* accountCooldowns;
        assert.deepEqual(
          before,
          new Map([
            ["a", 9000],
            ["b", 3000],
            ["c", 0],
          ]),
        );
        const rowsBefore =
          yield* sql`SELECT * FROM projection_thread_activities WHERE kind='provider.capacity.exhausted' ORDER BY activity_id`;
        const migrated = yield* runMigrations({ toMigrationInclusive: 52 });
        assert.deepEqual(migrated, [[52, "AccountCooldownIndex"]]);
        assert.deepEqual(yield* accountCooldowns, before);
        assert.deepEqual(
          yield* sql`SELECT * FROM projection_thread_activities WHERE kind='provider.capacity.exhausted' ORDER BY activity_id`,
          rowsBefore,
        );
        assert.equal(
          (yield* sql`SELECT count(*) n FROM projection_thread_activities`)[0]?.n,
          100006,
        );
        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${accountCooldownSql}`,
        );
        const details = plan.map((row) => row.detail).join("\n");
        assert.include(details, "USING INDEX idx_projection_capacity_exhausted_account_until");
        assert.notInclude(details, "USE TEMP B-TREE");
        assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 52 }), []);
        yield* sql`UPDATE projection_thread_activities SET payload_json='{"accountId":"b","until":12000}' WHERE activity_id='a2'`;
        assert.deepEqual(
          yield* accountCooldowns,
          new Map([
            ["a", 4000],
            ["b", 12000],
            ["c", 0],
          ]),
        );
        yield* sql`DELETE FROM projection_thread_activities WHERE activity_id='a2'`;
        yield* sql`UPDATE projection_thread_activities SET kind='provider.other' WHERE activity_id='a3'`;
        assert.deepEqual(
          yield* accountCooldowns,
          new Map([
            ["a", 2000],
            ["b", 3000],
            ["c", 0],
          ]),
        );
        yield* sql`DELETE FROM projection_thread_activities WHERE kind='provider.capacity.exhausted'`;
        assert.deepEqual(yield* accountCooldowns, new Map());
      }),
  );
  it.effect(
    "uses indexed receipts at production history scale and preserves all replay fences",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        // Historic turns dwarf actual capacity waits. This shape exposed the
        // correlated full-history scan that small reactor fixtures concealed.
        yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100000)
        INSERT INTO orchestration_events
          (event_id, aggregate_kind, stream_id, stream_version, event_type,
           occurred_at, actor_kind, payload_json, metadata_json)
        SELECT 'old-' || i, 'thread', 'history', i, 'thread.turn-start-requested',
          '2026-09-20T00:00:00Z', 'server', '{}', '{}' FROM n
      `;
        let version = 100001;
        const append = (thread: string, id: string, type: string, payload: unknown) => sql`
        INSERT INTO orchestration_events
          (event_id, aggregate_kind, stream_id, stream_version, event_type,
           occurred_at, actor_kind, payload_json, metadata_json)
        VALUES (${id}, 'thread', ${thread}, ${version++}, ${type},
          '2026-09-20T00:00:00Z', 'server', ${JSON.stringify(payload)}, '{}')
      `;
        for (const name of [
          "ready",
          "stopped",
          "claimed",
          "accepted",
          "failed",
          "newer",
          "foreign",
        ]) {
          yield* append(name, name, "thread.turn-start-requested", { messageId: name });
          yield* append(name, `${name}-wait`, "thread.activity-appended", {
            activity: { kind: "provider.capacity.waiting", payload: { eventId: name } },
          });
        }
        yield* append("stopped", "stop", "thread.turn-interrupt-requested", {});
        for (const [name, kind] of [
          ["claimed", "provider.capacity.claimed"],
          ["accepted", "provider.turn.input.accepted"],
          ["failed", "provider.turn.start.failed"],
        ]) {
          yield* append(name!, `${name}-fence`, "thread.activity-appended", {
            activity: { kind, payload: { requestId: name } },
          });
        }
        yield* append("newer", "replacement", "thread.turn-start-requested", { messageId: "new" });
        // A receipt from another thread must not suppress this request.
        yield* append("other", "foreign-fence", "thread.activity-appended", {
          activity: { kind: "provider.capacity.claimed", payload: { requestId: "foreign" } },
        });
        // Duplicate wait evidence must not duplicate execution eligibility.
        yield* append("ready", "ready-wait-again", "thread.activity-appended", {
          activity: { kind: "provider.capacity.waiting", payload: { eventId: "ready" } },
        });
        // Most waits in a real store were long since followed by another turn.
        for (let i = 0; i < 200; i++) {
          yield* append(`settled-${i}`, `settled-${i}`, "thread.turn-start-requested", {
            messageId: `settled-${i}`,
          });
          yield* append(`settled-${i}`, `settled-${i}-wait`, "thread.activity-appended", {
            activity: { kind: "provider.capacity.waiting", payload: { eventId: `settled-${i}` } },
          });
          yield* append(`settled-${i}`, `settled-${i}-next`, "thread.turn-start-requested", {
            messageId: `settled-${i}-next`,
          });
        }
        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${pendingCapacityRequestSql}`,
        );
        const details = plan.map((row) => row.detail).join("\n");
        assert.include(details, "idx_orch_events_capacity_wait");
        // Settled waits are dropped from the start-request index, before any
        // per-request event read (#14).
        assert.include(details, "USING COVERING INDEX idx_orch_thread_start_sequence");
        assert.include(details, "aggregate_kind=? AND stream_id=? AND sequence>?");
        assert.notInclude(details, "SCAN x");
        const rows = yield* pendingCapacityRequests;
        assert.deepEqual(
          rows.map((row) => row.eventId),
          ["ready", "foreign"],
        );
        assert.equal((yield* sql`SELECT COUNT(*) AS n FROM orchestration_events`)[0]?.n, 100621);
      }),
  );
});
