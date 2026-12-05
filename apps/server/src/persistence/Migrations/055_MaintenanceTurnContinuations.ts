import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** One row per canonical thread. Nothing is backfilled from historical turns. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS maintenance_turn_continuations (
      thread_id TEXT PRIMARY KEY,
      turn_id TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK (generation >= 0),
      owner_token TEXT NOT NULL,
      provider_instance_id TEXT NOT NULL,
      provider_continuation_key TEXT NOT NULL,
      resume_cursor_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('prepared', 'sending-unknown', 'accepted')),
      result_turn_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
});
