import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const BoardMessageId = TrimmedNonEmptyString.pipe(Schema.check(Schema.isMaxLength(1_000)));
export type BoardMessageId = typeof BoardMessageId.Type;

export const BoardRequestStatus = Schema.Literals(["open", "in_progress", "blocked", "done"]);
export type BoardRequestStatus = typeof BoardRequestStatus.Type;

export const BoardPerson = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
});
export type BoardPerson = typeof BoardPerson.Type;

export const BoardMessageRecipient = Schema.Struct({
  id: TrimmedNonEmptyString,
  readRevision: NonNegativeInt,
});
export type BoardMessageRecipient = typeof BoardMessageRecipient.Type;

export const BoardMessageDelivery = Schema.Struct({
  recipientId: TrimmedNonEmptyString,
  state: TrimmedNonEmptyString,
  revision: PositiveInt,
  error: Schema.optionalKey(Schema.String),
});
export type BoardMessageDelivery = typeof BoardMessageDelivery.Type;

export const BoardTaskProgress = Schema.Struct({
  state: Schema.Literals(["queued", "working", "waiting", "done"]),
  version: PositiveInt,
  summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
  question: Schema.NullOr(
    Schema.Struct({ id: Schema.String, text: Schema.String, answerer: Schema.String }),
  ),
  result: Schema.NullOr(Schema.String),
  nextAction: Schema.NullOr(Schema.String),
  lastAnswerBy: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        actor: Schema.String,
        nativeThreadId: Schema.String,
        title: Schema.String,
        for: Schema.Literal("human"),
      }),
    ),
  ),
  lastAnswer: Schema.optionalKey(Schema.NullOr(Schema.String)),
  waitingOn: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        kind: Schema.Literals(["human", "seat", "task", "job", "children", "event", "unknown"]),
        id: Schema.String,
        label: Schema.String,
        since: Schema.String,
        stale: Schema.Boolean,
        staleReason: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  turnId: Schema.NullOr(Schema.String),
});
export type BoardTaskProgress = typeof BoardTaskProgress.Type;

const BoardMessageBase = {
  id: BoardMessageId,
  title: TrimmedNonEmptyString,
  author: TrimmedNonEmptyString,
  recipients: Schema.Array(BoardMessageRecipient),
  requestOwner: Schema.NullOr(TrimmedNonEmptyString),
  requestStatus: BoardRequestStatus,
  task: Schema.optionalKey(BoardTaskProgress),
  updatedAt: Schema.String,
  revision: PositiveInt,
  parentId: Schema.NullOr(BoardMessageId),
  kind: TrimmedNonEmptyString,
  // Messages only: who it went to and how urgently.
  audience: Schema.optionalKey(Schema.Literals(["seat", "seats", "team", "everyone"])),
  urgency: Schema.optionalKey(Schema.Literals(["now", "normal", "fyi"])),
  archived: Schema.Boolean,
  createdAt: Schema.String,
  deferredUntil: Schema.NullOr(Schema.String),
  delivery: Schema.Array(BoardMessageDelivery),
};

export const BoardMessageSummary = Schema.Struct(BoardMessageBase);
export type BoardMessageSummary = typeof BoardMessageSummary.Type;

export const BoardMessage = Schema.Struct({
  ...BoardMessageBase,
  body: Schema.String,
});
export type BoardMessage = typeof BoardMessage.Type;

export const BoardListFilters = Schema.Struct({
  projectId: Schema.optionalKey(TrimmedNonEmptyString),
  search: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(1_000)))),
  status: Schema.optionalKey(BoardRequestStatus),
  agent: Schema.optionalKey(Schema.String),
  announcementsOnly: Schema.optionalKey(Schema.Boolean),
  includeArchived: Schema.optionalKey(Schema.Boolean),
  offset: Schema.optionalKey(NonNegativeInt),
  limit: Schema.optionalKey(PositiveInt.pipe(Schema.check(Schema.isLessThanOrEqualTo(100)))),
});
export type BoardListFilters = typeof BoardListFilters.Type;

export const BoardSchedule = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  owner: Schema.String,
  state: Schema.String,
  timezone: Schema.String,
  cron: Schema.NullOr(Schema.String),
  at: Schema.NullOr(Schema.String),
  nextAt: Schema.NullOr(Schema.String),
  lastOutcome: Schema.NullOr(Schema.String),
});
export type BoardSchedule = typeof BoardSchedule.Type;

export const BoardListResult = Schema.Struct({
  total: NonNegativeInt,
  posts: Schema.Array(BoardMessageSummary),
  people: Schema.Array(BoardPerson),
  schedules: Schema.optionalKey(Schema.Array(BoardSchedule)),
});
export type BoardListResult = typeof BoardListResult.Type;

export const BoardDetailResult = Schema.Struct({
  message: BoardMessage,
  replies: Schema.Array(BoardMessage),
});
export type BoardDetailResult = typeof BoardDetailResult.Type;
