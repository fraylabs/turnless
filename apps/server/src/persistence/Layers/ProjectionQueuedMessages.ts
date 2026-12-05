import { OrchestrationQueuedMessage, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

import { toPersistenceSqlError } from "../Errors.ts";
import {
  ProjectionQueuedMessage,
  ProjectionQueuedMessageKey,
  ProjectionQueuedMessageRepository,
  ProjectionQueuedMessageThreadInput,
  type ProjectionQueuedMessageRepositoryShape,
} from "../Services/ProjectionQueuedMessages.ts";

const QueuedMessageRow = Schema.Struct({
  threadId: ThreadId,
  message: Schema.fromJsonString(OrchestrationQueuedMessage),
});

const makeProjectionQueuedMessageRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Replace, not update: a re-queued message id moves to the queue tail.
  const upsertRow = SqlSchema.void({
    Request: ProjectionQueuedMessage,
    execute: ({ threadId, message }) => sql`
      INSERT OR REPLACE INTO projection_queued_messages (message_id, thread_id, message_json, queued_at)
      VALUES (${message.messageId}, ${threadId}, ${JSON.stringify(message)}, ${message.queuedAt})
    `,
  });

  const updateTextRow = SqlSchema.void({
    Request: Schema.Struct({ ...ProjectionQueuedMessageKey.fields, text: Schema.String }),
    execute: ({ threadId, messageId, text }) => sql`
      UPDATE projection_queued_messages
      SET message_json = json_set(message_json, '$.text', ${text})
      WHERE thread_id = ${threadId} AND message_id = ${messageId}
    `,
  });

  const listRows = SqlSchema.findAll({
    Request: ProjectionQueuedMessageThreadInput,
    Result: QueuedMessageRow,
    execute: ({ threadId }) => sql`
      SELECT thread_id AS "threadId", message_json AS "message"
      FROM projection_queued_messages
      WHERE thread_id = ${threadId}
      ORDER BY rowid ASC
    `,
  });

  const listAllRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: QueuedMessageRow,
    execute: () => sql`
      SELECT thread_id AS "threadId", message_json AS "message"
      FROM projection_queued_messages
      ORDER BY rowid ASC
    `,
  });

  const deleteRow = SqlSchema.void({
    Request: ProjectionQueuedMessageKey,
    execute: ({ threadId, messageId }) => sql`
      DELETE FROM projection_queued_messages
      WHERE thread_id = ${threadId} AND message_id = ${messageId}
    `,
  });

  const deleteThreadRows = SqlSchema.void({
    Request: ProjectionQueuedMessageThreadInput,
    execute: ({ threadId }) => sql`
      DELETE FROM projection_queued_messages WHERE thread_id = ${threadId}
    `,
  });

  const fail = (operation: string) =>
    toPersistenceSqlError(`ProjectionQueuedMessageRepository.${operation}:query`);

  return {
    upsert: (row) => upsertRow(row).pipe(Effect.mapError(fail("upsert"))),
    updateText: (input) => updateTextRow(input).pipe(Effect.mapError(fail("updateText"))),
    listByThreadId: (input) =>
      listRows(input).pipe(
        Effect.map((rows) => rows.map((row) => row.message)),
        Effect.mapError(fail("listByThreadId")),
      ),
    listAll: () => listAllRows(undefined).pipe(Effect.mapError(fail("listAll"))),
    deleteByMessageId: (input) =>
      deleteRow(input).pipe(Effect.mapError(fail("deleteByMessageId"))),
    deleteByThreadId: (input) =>
      deleteThreadRows(input).pipe(Effect.mapError(fail("deleteByThreadId"))),
  } satisfies ProjectionQueuedMessageRepositoryShape;
});

export const ProjectionQueuedMessageRepositoryLive = Layer.effect(
  ProjectionQueuedMessageRepository,
  makeProjectionQueuedMessageRepository,
);
