import * as Schema from "effect/Schema";

const Id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));
export const TurnlessIssueListInput = Schema.Struct({
  projectId: Id,
  state: Schema.optionalKey(Schema.Literals(["open", "closed"])),
  search: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
});
export type TurnlessIssueListInput = typeof TurnlessIssueListInput.Type;
export const TurnlessIssueReadInput = Schema.Struct({ projectId: Id, issue: Id });
export type TurnlessIssueReadInput = typeof TurnlessIssueReadInput.Type;

export const TurnlessItemMethod = Schema.Struct({ name: Schema.String, version: Schema.String });
export type TurnlessItemMethod = typeof TurnlessItemMethod.Type;
/** new: unowned; assigned: owned, nothing running; working: linked work open; waiting: a To-do waits on the user. */
export const TurnlessItemStage = Schema.Literals(["new", "assigned", "working", "waiting", "closed"]);
export type TurnlessItemStage = typeof TurnlessItemStage.Type;

/** What an item serves: a measurable result one seat owns. */
export const TurnlessOutcome = Schema.Struct({
  number: Schema.Number,
  id: Schema.String,
  title: Schema.String,
  measure: Schema.String,
  state: Schema.Literals(["active", "achieved", "dropped"]),
  owner: Schema.NullOr(Schema.String),
  ownerName: Schema.NullOr(Schema.String),
  createdBy: Schema.String,
  createdByName: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  open: Schema.Number,
  closed: Schema.Number,
});
export type TurnlessOutcome = typeof TurnlessOutcome.Type;

/** A task, To-do or agent run carried under an item. */
export const TurnlessItemWork = Schema.Struct({
  kind: Schema.String,
  ref: Schema.String,
  via: Schema.String,
  linkedBy: Schema.String,
  linkedByName: Schema.String,
  linkedAt: Schema.String,
  title: Schema.String,
  state: Schema.String,
  owner: Schema.optionalKey(Schema.String),
  ownerName: Schema.optionalKey(Schema.String),
  hold: Schema.optionalKey(Schema.String),
  result: Schema.optionalKey(Schema.NullOr(Schema.String)),
  output: Schema.optionalKey(Schema.String),
  evidence: Schema.optionalKey(Schema.Array(Schema.String)),
  createdAt: Schema.optionalKey(Schema.String),
  updatedAt: Schema.optionalKey(Schema.String),
  answer: Schema.optionalKey(Schema.NullOr(Schema.String)),
  answeredAt: Schema.optionalKey(Schema.String),
});
export type TurnlessItemWork = typeof TurnlessItemWork.Type;

/** One line of an item's self-writing story. */
export const TurnlessItemTimelineEntry = Schema.Struct({
  at: Schema.String,
  kind: Schema.String,
  actor: Schema.NullOr(Schema.String),
  actorName: Schema.NullOr(Schema.String),
  text: Schema.String,
  ref: Schema.optionalKey(Schema.String),
});
export type TurnlessItemTimelineEntry = typeof TurnlessItemTimelineEntry.Type;

const WorkflowStepDescription = {
  index: Schema.Number,
  name: Schema.String,
  waitsOn: Schema.String,
  movesWhen: Schema.String,
  noGoesTo: Schema.NullOr(Schema.Number),
};
const WorkflowStep = Schema.Struct({
  ...WorkflowStepDescription,
  total: Schema.Number,
  backCount: Schema.Number,
  reason: Schema.optionalKey(Schema.String),
  phase: Schema.Literals(["waiting", "working", "complete"]),
  merge: Schema.optionalKey(
    Schema.Struct({
      revision: Schema.String,
      number: Schema.Number,
      status: Schema.Literals(["unavailable", "working", "waiting", "refused", "merged"]),
      reason: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type TurnlessWorkflowStep = typeof WorkflowStep.Type;

export function workflowStepLabel(step: TurnlessWorkflowStep): string {
  const wait = step.phase === "waiting" ? ` · waits on ${step.waitsOn}` : "";
  const returns = step.backCount
    ? ` · went back ${step.backCount} ${step.backCount === 1 ? "time" : "times"}`
    : "";
  return `${step.index}/${step.total} ${step.name}${wait}${returns}`;
}

export function workflowPassLabel(pass: string | null): string | undefined {
  if (pass === "read") return "Read from GitHub";
  if (pass === "confirmed") return "Confirmed by you";
  if (pass === "owner") return "Approved by you";
  if (pass === "work") return "Handed in";
  return undefined;
}

export function workflowWarningsWithKeys(warnings: readonly string[] | undefined) {
  const counts = new Map<string, number>();
  return warnings?.map((warning) => {
    const count = (counts.get(warning) ?? 0) + 1;
    counts.set(warning, count);
    return { warning, key: `${count}:${warning}` };
  });
}

export function workflowMergeLabel(merge: NonNullable<TurnlessWorkflowStep["merge"]>): string {
  const revision = merge.revision.slice(0, 7);
  if (merge.status === "working") return `Working · merging ${revision}`;
  if (merge.status === "merged") return `Merged revision ${revision}`;
  if (merge.status === "refused") return `Merge refused · ${revision}`;
  if (merge.status === "unavailable") return `Merge unavailable · ${revision}`;
  return `PR #${merge.number} · approved revision ${revision}`;
}

export const TurnlessIssueRow = Schema.Struct({
  number: Schema.Number,
  id: Schema.String,
  title: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  owner: Schema.NullOr(Schema.String),
  ownerName: Schema.NullOr(Schema.String),
  opener: Schema.String,
  openerName: Schema.String,
  rank: Schema.NullOr(Schema.Number),
  duplicateOf: Schema.NullOr(Schema.Number),
  openedAt: Schema.String,
  updatedAt: Schema.String,
  closedAt: Schema.NullOr(Schema.String),
  comments: Schema.Number,
  // Item fields; absent from servers older than items.
  outcome: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  method: Schema.optionalKey(Schema.NullOr(TurnlessItemMethod)),
  stage: Schema.optionalKey(TurnlessItemStage),
  openWork: Schema.optionalKey(Schema.Number),
  workflow: Schema.optionalKey(TurnlessItemMethod),
  publication: Schema.optionalKey(Schema.Struct({ number: Schema.Number, url: Schema.String })),
  step: Schema.optionalKey(WorkflowStep),
  workflowWarnings: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type TurnlessIssueRow = typeof TurnlessIssueRow.Type;
export const TurnlessIssueEvent = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["comment", "assign", "close", "reopen", "duplicate"]),
  actor: Schema.String,
  actorName: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  owner: Schema.optionalKey(Schema.String),
  rank: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  duplicateOf: Schema.optionalKey(Schema.Number),
  duplicate: Schema.optionalKey(Schema.Number),
});
export type TurnlessIssueEvent = typeof TurnlessIssueEvent.Type;

export const TurnlessIssueListResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ready"),
    issues: Schema.Array(TurnlessIssueRow),
    open: Schema.Number,
    closed: Schema.Number,
    outcomes: Schema.optionalKey(Schema.Array(TurnlessOutcome)),
  }),
  Schema.Struct({ status: Schema.Literal("unavailable"), reason: Schema.String }),
]);
export type TurnlessIssueListResult = typeof TurnlessIssueListResult.Type;
export const TurnlessIssueReadResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ready"),
    issue: Schema.Struct({
      ...TurnlessIssueRow.fields,
      body: Schema.String,
      closedBy: Schema.NullOr(Schema.String),
      duplicates: Schema.Array(Schema.Number),
      events: Schema.Array(TurnlessIssueEvent),
      wanted: Schema.optionalKey(Schema.NullOr(Schema.String)),
      doneMeans: Schema.optionalKey(Schema.NullOr(Schema.String)),
      outcomeTitle: Schema.optionalKey(Schema.NullOr(Schema.String)),
      proof: Schema.optionalKey(Schema.NullOr(Schema.String)),
      work: Schema.optionalKey(Schema.Array(TurnlessItemWork)),
      steps: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            ...WorkflowStepDescription,
            passed: Schema.NullOr(Schema.String),
          }),
        ),
      ),
      timeline: Schema.optionalKey(Schema.Array(TurnlessItemTimelineEntry)),
    }),
  }),
  Schema.Struct({ status: Schema.Literal("unavailable"), reason: Schema.String }),
]);
export type TurnlessIssueReadResult = typeof TurnlessIssueReadResult.Type;
