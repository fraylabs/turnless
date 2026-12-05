import * as Schema from "effect/Schema";

const Id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));
const Project = Schema.Struct({ projectId: Id });
export const TurnlessMeetingListInput = Project;
export type TurnlessMeetingListInput = typeof TurnlessMeetingListInput.Type;
export const TurnlessMeetingTranscriptInput = Schema.Struct({ projectId: Id, meeting: Id });
export type TurnlessMeetingTranscriptInput = typeof TurnlessMeetingTranscriptInput.Type;
export const TurnlessMeetingMutationInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("start"),
    projectId: Id,
    mutationId: Id,
    title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    members: Schema.Array(Id),
  }),
  Schema.Struct({
    action: Schema.Literal("say"),
    projectId: Id,
    mutationId: Id,
    meeting: Id,
    body: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_000)),
    replyTo: Schema.optionalKey(Id),
  }),
  Schema.Struct({ action: Schema.Literal("close"), projectId: Id, mutationId: Id, meeting: Id }),
  Schema.Struct({
    action: Schema.Literal("decision"),
    projectId: Id,
    mutationId: Id,
    meeting: Id,
    line: Id,
  }),
]);
export type TurnlessMeetingMutationInput = typeof TurnlessMeetingMutationInput.Type;

export const TurnlessMeetingLine = Schema.Struct({
  sequence: Schema.Number,
  message_id: Schema.String,
  author: Schema.String,
  reply_to: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  body: Schema.String,
  metadata: Schema.NullOr(Schema.String),
  author_name: Schema.String,
});
export const TurnlessMeetingRoom = Schema.Struct({
  id: Schema.String,
  project_id: Schema.String,
  title: Schema.String,
  started_by: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  started_at: Schema.String,
  closed_at: Schema.NullOr(Schema.String),
  closed_by: Schema.NullOr(Schema.String),
});
export const TurnlessMeetingListResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ready"),
    options: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        role: Schema.NullOr(Schema.String),
      }),
    ),
    meetings: Schema.Array(
      Schema.Struct({
        ...TurnlessMeetingRoom.fields,
        last_seen: Schema.Number,
        last: Schema.NullOr(TurnlessMeetingLine),
        unread: Schema.Boolean,
        decisionCount: Schema.Number,
      }),
    ),
  }),
  Schema.Struct({ status: Schema.Literal("unavailable"), reason: Schema.String }),
]);
export const TurnlessMeetingTranscriptResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ready"),
    meeting: TurnlessMeetingRoom,
    members: Schema.Array(
      Schema.Struct({
        actor: Schema.String,
        kind: Schema.Literals(["human", "seat", "link"]),
        display_name: Schema.String,
      }),
    ),
    lines: Schema.Array(TurnlessMeetingLine),
    decisions: Schema.Array(Schema.Struct({ line_id: Schema.String, decision_id: Schema.String })),
  }),
  Schema.Struct({ status: Schema.Literal("unavailable"), reason: Schema.String }),
]);
export const TurnlessMeetingMutationResult = Schema.Struct({
  mutationId: Id,
  status: Schema.Literals(["accepted", "rejected"]),
  explanation: Schema.String,
  meetingId: Schema.optionalKey(Id),
  decisionId: Schema.optionalKey(Id),
});
export type TurnlessMeetingListResult = typeof TurnlessMeetingListResult.Type;
export type TurnlessMeetingTranscriptResult = typeof TurnlessMeetingTranscriptResult.Type;
export type TurnlessMeetingMutationResult = typeof TurnlessMeetingMutationResult.Type;
