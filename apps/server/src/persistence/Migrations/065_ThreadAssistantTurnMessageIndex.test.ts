import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../Migrations.ts";

const INDEX = "idx_projection_thread_messages_assistant_turn";
// The two live #14 reads: the checkpoint turn read and the assistant EXISTS check.
const READS = [
  "SELECT message_id FROM projection_thread_messages WHERE thread_id='long' AND turn_id='t7' AND role='assistant' ORDER BY created_at ASC, message_id ASC",
  "SELECT EXISTS (SELECT 1 FROM projection_thread_messages WHERE thread_id='long' AND turn_id='t7' AND role='assistant' AND (0 = 0 OR is_streaming = 1) LIMIT 1) AS e",
];

it.layer(NodeSqliteClient.layerMemory())("thread assistant-turn message index", (it) => {
  it.effect("seeks one turn's assistant messages without reading the transcript", () =>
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
      for (const read of READS) {
        const plan = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${read}`);
        const detail = plan.map((row) => row.detail).join("\n");
        assert.include(detail, ` INDEX ${INDEX} `, detail);
        assert.notInclude(detail, "TEMP B-TREE", detail);
      }
      const rows = yield* sql.unsafe<{ readonly message_id: string }>(READS[0]!);
      assert.deepEqual(
        rows.map((row) => row.message_id),
        ["m71", "m73", "m75", "m77", "m79"],
      );
      assert.deepEqual(yield* runMigrations(), []);
    }),
  );
});
