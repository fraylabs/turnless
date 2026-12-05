import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE inbox_watchdog_intents (
    scope_id TEXT PRIMARY KEY NOT NULL CHECK(length(scope_id) BETWEEN 1 AND 128),
    notification_key TEXT UNIQUE NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('status-unavailable','delivery-needs-attention'))
  )`;
});
