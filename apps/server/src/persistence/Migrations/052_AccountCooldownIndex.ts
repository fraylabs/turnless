import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// Cooldown reads run on the server's main thread. Keep unrelated activity
// history out of the scan and supply the account grouping in index order.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_capacity_exhausted_account_until
    ON projection_thread_activities(
      json_extract(payload_json, '$.accountId'),
      json_extract(payload_json, '$.until')
    )
    WHERE kind = 'provider.capacity.exhausted'
  `;
});
