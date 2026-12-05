import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layerMemory())("conversation kinds backfill", (it) => {
  it.effect("stores a legacy kind for every existing conversation", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 66 });
      for (const threadId of ["own-chat", "agent-run-abc", "seat"])
        yield* sql`
          INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at)
          VALUES (${threadId}, 'p', 'Thread', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')
        `;
      yield* runMigrations({ toMigrationInclusive: 67 });
      const rows = yield* sql<{
        readonly threadId: string;
        readonly kind: string;
        readonly legacy: number;
        readonly recordedAt: string;
      }>`
        SELECT thread_id AS "threadId", kind, legacy, recorded_at AS "recordedAt"
        FROM conversation_kinds ORDER BY thread_id
      `;
      // A run is an agent; the rest are chats until the Board rosters settle them
      // at startup. All keep today's access.
      assert.deepEqual(
        rows.map((row) => ({ ...row })),
        [
          {
            threadId: "agent-run-abc",
            kind: "agent",
            legacy: 1,
            recordedAt: "2026-11-01T00:00:00.000Z",
          },
          { threadId: "own-chat", kind: "chat", legacy: 1, recordedAt: "2026-11-01T00:00:00.000Z" },
          { threadId: "seat", kind: "chat", legacy: 1, recordedAt: "2026-11-01T00:00:00.000Z" },
        ],
      );
      const refused = yield* sql`
        INSERT INTO conversation_kinds (thread_id, kind, legacy, recorded_at)
        VALUES ('x', 'robot', 0, '2026-11-18T00:00:00.000Z')
      `.pipe(Effect.flip);
      assert.ok(refused);
      assert.deepEqual(yield* runMigrations(), []);
    }),
  );
});
