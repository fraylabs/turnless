import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// Every conversation has one kind: chat, agent or character (see
// board/ConversationKind.ts). Conversations made before kinds are backfilled as
// legacy, so they keep today's reach, folder and memory: an agent.run thread is
// an agent, every other thread a chat. When the server boots, Board rosters then
// settle roster seats as characters and one-shot hires as agents.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS conversation_kinds (
      thread_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('chat', 'agent', 'character')),
      legacy INTEGER NOT NULL CHECK (legacy IN (0, 1)),
      recorded_at TEXT NOT NULL
    )
  `;
  yield* sql`
    INSERT OR IGNORE INTO conversation_kinds (thread_id, kind, legacy, recorded_at)
    SELECT
      thread_id,
      CASE WHEN thread_id LIKE 'agent-run-%' THEN 'agent' ELSE 'chat' END,
      1,
      created_at
    FROM projection_threads
  `;
});
