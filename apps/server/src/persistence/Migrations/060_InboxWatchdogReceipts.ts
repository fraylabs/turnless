import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE inbox_watchdog_receipts (
    scope_id TEXT NOT NULL REFERENCES inbox_watchdog_intents(scope_id),
    notification_key TEXT NOT NULL,
    receipt_hash TEXT NOT NULL CHECK(length(receipt_hash)=64),
    receipt_json TEXT NOT NULL CHECK(length(receipt_json) BETWEEN 1 AND 2048),
    receipt_status TEXT NOT NULL CHECK(receipt_status IN ('sent','uncertain','failed','skipped')),
    PRIMARY KEY(scope_id,receipt_hash)
  )`;
});
