import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// The row survives a host crash. A restart must not silently reopen admissions.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_admission_barrier (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      generation INTEGER NOT NULL CHECK (generation >= 0),
      paused INTEGER NOT NULL CHECK (paused IN (0, 1)),
      owner_token TEXT,
      last_admitted_sequence INTEGER NOT NULL CHECK (last_admitted_sequence >= 0),
      changed_at TEXT NOT NULL
    )
  `;
  yield* sql`
    INSERT OR IGNORE INTO orchestration_admission_barrier
      (id, generation, paused, owner_token, last_admitted_sequence, changed_at)
    VALUES (1, 0, 0, NULL, 0, '1970-01-01T00:00:00.000Z')
  `;
});
