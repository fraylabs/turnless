import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../Migrations.ts";

const INDEX = "idx_projection_thread_messages_thread_updated";
// The messages part of TaskDelivery's activitySince read, the live #14 slow query.
const READ =
  "SELECT MAX(updated_at) AS message FROM projection_thread_messages WHERE thread_id='long' AND updated_at>='2026-11-12T00:00:14990'";

it.layer(NodeSqliteClient.layerMemory())("thread message updated_at index", (it) => {
  it.effect("seeks the latest message update without reading the transcript", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 14999)
        INSERT INTO projection_thread_messages
          (message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at)
        SELECT 'm' || i, 'long', 't' || (i / 10), CASE i % 2 WHEN 0 THEN 'user' ELSE 'assistant' END,
          'text', 0, printf('2026-11-12T00:00:%05d', i), printf('2026-11-12T00:00:%05d', i)
        FROM n
      `;
      const plan = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${READ}`);
      const detail = plan.map((row) => row.detail).join("\n");
      assert.include(detail, ` INDEX ${INDEX} `, detail);
      assert.include(detail, "updated_at>?", detail);
      const rows = yield* sql.unsafe<{ readonly message: string | null }>(READ);
      assert.deepEqual(rows, [{ message: "2026-11-12T00:00:14999" }]);
      assert.deepEqual(yield* runMigrations(), []);
    }),
  );
});
