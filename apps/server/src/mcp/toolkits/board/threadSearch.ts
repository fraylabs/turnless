import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { stripScaffolding } from "../../../coordination/Scaffold.ts";
import { ProjectBoardFailure, type ProjectBoardScope } from "../../ProjectBoardService.ts";

export type ThreadSearchRequest = {
  readonly query?: string;
  readonly since?: string;
  readonly until?: string;
  readonly limit?: number;
};

const CUT = 4096;
// Rows read before the scaffolding is stripped and the query rechecked.
const SCAN = 400;

/**
 * history.search with source "thread": the caller's own T3 conversation, verbatim,
 * newest first, for what its Board record doesn't cover. Delivery scaffolding
 * (notes, views) is left out so a query doesn't match every delivery.
 */
export const threadSearch = Effect.fn("Turnless.threadSearch")(function* (
  scope: ProjectBoardScope,
  input: ThreadSearchRequest,
) {
  const sql = yield* SqlClient.SqlClient;
  const query = input.query?.trim() ?? "";
  const limit = input.limit ?? 10;
  const rows = yield* sql<{ messageId: string; role: string; text: string; date: string }>`
    SELECT message_id AS "messageId", role, text, created_at AS date
    FROM projection_thread_messages
    WHERE thread_id=${scope.invokingThreadId} AND is_streaming=0 AND role IN ('user','assistant')
      AND created_at >= ${input.since ?? ""} AND created_at <= ${input.until ?? "9999"}
      AND (${query}='' OR instr(lower(text), lower(${query}))>0)
    ORDER BY created_at DESC LIMIT ${SCAN}`.pipe(
    Effect.mapError(
      (cause) =>
        new ProjectBoardFailure({
          code: "query_failed",
          detail: "Could not search your conversation.",
          cause,
        }),
    ),
  );
  const hits = rows
    .map((row) => ({ ...row, text: row.role === "user" ? stripScaffolding(row.text) : row.text }))
    .filter((row) => !query || row.text.toLowerCase().includes(query.toLowerCase()));
  return {
    results: hits.slice(0, limit).map((row) => ({
      kind: "thread",
      id: row.messageId,
      role: row.role,
      date: row.date,
      text: row.text.length > CUT ? `${row.text.slice(0, CUT)} …(cut)` : row.text,
    })),
    ...(hits.length > limit
      ? { omitted: hits.length - limit, hint: "Narrow with query, since or until." }
      : {}),
  };
});
