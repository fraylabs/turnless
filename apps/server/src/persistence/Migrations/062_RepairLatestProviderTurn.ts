import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// A late checkpoint used to replace latest_turn_id with the previous turn.
// Repair pointers to adopted native inputs only; pending starts, capacity
// waits and checkpoint-only imported history are not proof of a newer turn.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE projection_threads AS thread
    SET latest_turn_id = (
      SELECT turn.turn_id FROM projection_turns turn
      WHERE turn.thread_id = thread.thread_id
        AND turn.turn_id IS NOT NULL AND turn.pending_message_id IS NOT NULL
      ORDER BY turn.requested_at DESC, turn.turn_id DESC LIMIT 1
    )
    WHERE EXISTS (
      SELECT 1 FROM projection_thread_sessions session
      WHERE session.thread_id = thread.thread_id AND session.active_turn_id IS NULL
    ) AND EXISTS (
      SELECT 1 FROM projection_turns newer
      LEFT JOIN projection_turns current
        ON current.thread_id = thread.thread_id AND current.turn_id = thread.latest_turn_id
      WHERE newer.thread_id = thread.thread_id
        AND newer.turn_id IS NOT NULL AND newer.pending_message_id IS NOT NULL
        AND (current.turn_id IS NULL OR newer.requested_at > current.requested_at)
    )
  `;
});
