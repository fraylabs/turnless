import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE legacy_inbox_staged_snapshots (
    stable_store_id TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL,
    task_version INTEGER NOT NULL CHECK(task_version > 0), fingerprint TEXT NOT NULL,
    original_json TEXT NOT NULL, staged_at TEXT NOT NULL,
    PRIMARY KEY(stable_store_id,project_id,task_id,task_version)
  )`;
  yield* sql`CREATE TABLE legacy_inbox_staged_heads (
    stable_store_id TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL,
    task_version INTEGER NOT NULL, fingerprint TEXT NOT NULL,
    PRIMARY KEY(stable_store_id,project_id,task_id),
    FOREIGN KEY(stable_store_id,project_id,task_id,task_version)
      REFERENCES legacy_inbox_staged_snapshots(stable_store_id,project_id,task_id,task_version)
  )`;
});
