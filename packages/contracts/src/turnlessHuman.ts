// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as Schema from "effect/Schema";

import { NonNegativeInt } from "./baseSchemas.ts";
import { TurnlessDeliveredSecretId } from "./turnlessMobile.ts";

/**
 * Read-only human snapshot (`turnless.human.snapshot`) and its invalidation stream
 * (`turnless.human.events`). The server takes no viewer, environment or project
 * input: coverage is every project in this environment's Turnless catalog, under
 * the caller's authenticated session. Facts the engine does not record are
 * explicitly unavailable, never synthesized. Mutations are not part of this read.
 */

/** Changes whenever the authenticated session or its scopes change; clients drop cached data. */
export const TurnlessHumanContext = Schema.Struct({ epoch: Schema.String });
export type TurnlessHumanContext = typeof TurnlessHumanContext.Type;

export const TurnlessHumanTaskState = Schema.Literals(["to-do", "in-progress", "waiting", "done"]);
export type TurnlessHumanTaskState = typeof TurnlessHumanTaskState.Type;

/** A task version the UI can address exactly. `revision` is the engine task version. */
export const TurnlessHumanTaskRef = Schema.Struct({
  projectId: Schema.String,
  taskId: Schema.String,
  revision: Schema.String,
  fingerprint: Schema.String,
  title: Schema.String,
  state: TurnlessHumanTaskState,
  waitingOn: Schema.NullOr(Schema.String),
  summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Last Board update; used to show how long a task has been waiting. */
  updatedAt: Schema.optionalKey(Schema.String),
});
export type TurnlessHumanTaskRef = typeof TurnlessHumanTaskRef.Type;

export const TurnlessHumanFix = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("action"), id: Schema.String, label: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("instruction"), text: Schema.String }),
]);
export type TurnlessHumanFix = typeof TurnlessHumanFix.Type;
export const TurnlessAgentLook = Schema.Struct({ family: NonNegativeInt, shape: NonNegativeInt });
export type TurnlessAgentLook = typeof TurnlessAgentLook.Type;

export const TurnlessHumanAgent = Schema.Struct({
  projectId: Schema.String,
  /** The canonical native T3 thread ID. */
  threadId: Schema.String,
  name: Schema.String,
  role: Schema.String,
  /** Safe permission projection: connection labels and vault prefixes only. */
  secretGrants: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Toolkit groups actually enabled for this seat in this install. */
  tools: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Native thread ID of the roster member this agent reports to; absent from older servers. */
  reportsTo: Schema.optionalKey(Schema.NullOr(Schema.String)),
  lifecycle: Schema.Literals(["active", "off"]),
  execution: Schema.Literals(["running", "idle", "unknown"]),
  current: Schema.NullOr(TurnlessHumanTaskRef),
  /** The first queued task in current server order (not an invented priority). */
  next: Schema.NullOr(TurnlessHumanTaskRef),
  queuedCount: NonNegativeInt,
  lastActiveAt: Schema.NullOr(Schema.String),
  /** A human question this agent is waiting on; `inboxItemId` names its Inbox item. */
  humanWait: Schema.NullOr(
    Schema.Struct({ reason: Schema.String, inboxItemId: Schema.String, projectId: Schema.String }),
  ),
  /** A confirmed incident; `incidentId` and `projectId` scope the same Inbox problem item. */
  problem: Schema.NullOr(
    Schema.Struct({
      reason: Schema.String,
      /** The delivery problem's `code` and raw `detail` behind `reason`. */
      code: Schema.optionalKey(Schema.String),
      detail: Schema.optionalKey(Schema.String),
      /** When the quota it waits for resets (ISO); clients show it in local time. */
      resetAt: Schema.optionalKey(Schema.String),
      incidentId: Schema.String,
      projectId: Schema.String,
      fix: Schema.optionalKey(Schema.NullOr(TurnlessHumanFix)),
    }),
  ),
  /** Character look chosen at hire; absent for agents hired before looks were stored. */
  look: Schema.optionalKey(TurnlessAgentLook),
  /** The agent's most recent finished task, for its idle line. */
  lastResult: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        title: Schema.String,
        result: Schema.NullOr(Schema.String),
        at: Schema.String,
      }),
    ),
  ),
  /** The agent's soonest active scheduled run; absent when none is scheduled or older servers. */
  nextRun: Schema.optionalKey(Schema.Struct({ title: Schema.String, at: Schema.String })),
  /** The roster list group this character shows under; absent when ungrouped. */
  group: Schema.optionalKey(Schema.String),
  /** Set for a seat hired as a one-shot ephemeral worker; such seats stay out of the seat list. */
  ephemeral: Schema.optionalKey(Schema.Literal(true)),
  /** Unfinished tasks this agent owns, in any state. */
  openTasks: Schema.optionalKey(NonNegativeInt),
  /** When the agent's latest turn last moved (ISO); null when it never ran one. */
  lastTurnAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** One-shot sub-agents this character is running right now inside its own conversation. */
  runningAgents: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  ),
});
export type TurnlessHumanAgent = typeof TurnlessHumanAgent.Type;

const InboxBase = {
  /** Stable, project-scoped canonical identity of the underlying question or incident. */
  id: Schema.String,
  projectId: Schema.String,
  /** Company label when Work spans linked Boards. */
  side: Schema.optionalKey(Schema.String),
  taskId: Schema.String,
  revision: Schema.String,
  fingerprint: Schema.String,
  title: Schema.String,
  context: Schema.String,
  answerSummary: Schema.optionalKey(Schema.String),
  askedBy: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
};
/** Account/setup work only the person can complete. No secret values. */
const handoffFields = {
  actasHandoffId: Schema.optionalKey(Schema.String),
  service: Schema.String,
  url: Schema.String,
  account: Schema.String,
  passwordPath: Schema.optionalKey(Schema.String),
  steps: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
  humanStep: Schema.Literals(["sign_up", "phone_check", "captcha", "id_check", "other"]),
  codeInbox: Schema.optionalKey(Schema.Struct({ address: Schema.String, id: Schema.String })),
  prefill: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
};
export const TurnlessHandoffInput = Schema.Struct({
  ...handoffFields,
  passwordDeliveryKey: Schema.optionalKey(Schema.String),
});
export type TurnlessHandoffInput = typeof TurnlessHandoffInput.Type;
export const TurnlessHandoff = Schema.Struct({
  ...handoffFields,
  passwordDeliveryId: Schema.optionalKey(TurnlessDeliveredSecretId),
});
export type TurnlessHandoff = typeof TurnlessHandoff.Type;

/** The user's To-do details an agent gave with its question. */
export const TurnlessHumanTodo = Schema.Struct({
  handoff: Schema.optionalKey(TurnlessHandoff),
  kind: Schema.Literals(["decision", "action"]),
  recommendation: Schema.NullOr(Schema.String),
  why: Schema.NullOr(Schema.String),
  where: Schema.NullOr(Schema.String),
  /** One-way door: only the user can answer it. */
  userOnly: Schema.Boolean,
  step: Schema.optionalKey(Schema.Number),
  choices: Schema.optionalKey(Schema.Array(Schema.String)),
  /** An automatic Blocked escalation (delivery gave up), not an agent's own question. */
  blocked: Schema.Boolean,
  /** Unfinished tasks that wait on this answer through parent chains. */
  unblocks: NonNegativeInt,
  /** Always false since Inbox delegates were retired; kept so phone builds that require it still decode. */
  fromDelegates: Schema.Boolean,
});
export type TurnlessHumanTodo = typeof TurnlessHumanTodo.Type;

/** Display details from the recorded workflow approval. Copy keeps the source formatting after masking. */
const TurnlessWorkflowApprovalPreview = Schema.Struct({
  copyText: Schema.String,
  markdown: Schema.optionalKey(Schema.String),
  link: Schema.optionalKey(Schema.Struct({ href: Schema.String, label: Schema.String })),
});
export type TurnlessWorkflowApprovalPreview = typeof TurnlessWorkflowApprovalPreview.Type;

export const TurnlessHumanInboxItem = Schema.Union([
  Schema.Struct({
    ...InboxBase,
    kind: Schema.Literal("question"),
    todo: Schema.optionalKey(TurnlessHumanTodo),
    approvalPreview: Schema.optionalKey(TurnlessWorkflowApprovalPreview),
  }),
  Schema.Struct({
    ...InboxBase,
    kind: Schema.Literal("problem"),
    /** The delivery problem's `code` and raw `detail` behind `context`. */
    code: Schema.optionalKey(Schema.String),
    detail: Schema.optionalKey(Schema.String),
    /** When the quota it waits for resets (ISO); clients show it in local time. */
    resetAt: Schema.optionalKey(Schema.String),
    fix: Schema.Null,
    recovery: Schema.optionalKey(TurnlessHumanFix),
  }),
]);
export type TurnlessHumanInboxItem = typeof TurnlessHumanInboxItem.Type;

/** Needs you lists and counts every open question waiting on the user, the same on the desktop, the phone and its pushes. */
export const isNeedsYouItem = (item: TurnlessHumanInboxItem): boolean => item.kind === "question";

export const TurnlessHumanWorkTask = Schema.Struct({
  ref: TurnlessHumanTaskRef,
  ownerThreadId: Schema.NullOr(Schema.String),
  ownerName: Schema.String,
  /** Child tasks this task waits for; the engine records no other dependency kind. */
  waitsFor: Schema.Array(
    Schema.Struct({
      projectId: Schema.String,
      taskId: Schema.String,
      title: Schema.String,
      ownerName: Schema.String,
      state: Schema.Literals(["done", "unfinished"]),
    }),
  ),
  waitReason: Schema.NullOr(Schema.String),
  result: Schema.NullOr(Schema.String),
  answerSummary: Schema.optionalKey(Schema.String),
  /** When the task was assigned. */
  createdAt: Schema.optionalKey(Schema.String),
});
export type TurnlessHumanWorkTask = typeof TurnlessHumanWorkTask.Type;

/** One owner's queued tasks in current server order. Reordering is not offered in this read. */
export const TurnlessHumanWorkQueue = Schema.Struct({
  projectId: Schema.String,
  ownerThreadId: Schema.String,
  ownerName: Schema.String,
  revision: Schema.String,
  fingerprint: Schema.String,
  tasks: Schema.Array(Schema.Struct({ projectId: Schema.String, taskId: Schema.String })),
  canReorder: Schema.Literal(false),
});
export type TurnlessHumanWorkQueue = typeof TurnlessHumanWorkQueue.Type;

/** A done task. Verification and evidence are not recorded by the engine yet. */
export const TurnlessHumanOutcome = Schema.Struct({
  projectId: Schema.String,
  taskId: Schema.String,
  title: Schema.String,
  result: Schema.NullOr(Schema.String),
  answerSummary: Schema.optionalKey(Schema.String),
  owner: Schema.String,
  /** The owner's chat, so "Open chat" never resolves a display name. */
  ownerThreadId: Schema.optionalKey(Schema.String),
  completedAt: Schema.String,
  state: Schema.Literal("done"),
});
export type TurnlessHumanOutcome = typeof TurnlessHumanOutcome.Type;

export const TurnlessHumanProjectCoverage = Schema.Struct({
  projectId: Schema.String,
  name: Schema.String,
  /** Null when this project's board was read in full. */
  unavailable: Schema.NullOr(Schema.String),
  latestSummary: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({ taskId: Schema.String, text: Schema.String, updatedAt: Schema.String }),
    ),
  ),
});

export const TurnlessHumanIntegration = Schema.Struct({
  id: Schema.String,
  service: Schema.String,
  name: Schema.String,
  identity: Schema.NullOr(Schema.String),
  account: Schema.NullOr(Schema.String),
  purpose: Schema.NullOr(Schema.String),
  health: Schema.Literals(["working", "expiring", "failing"]),
  expiresAt: Schema.NullOr(Schema.String),
  lastUsedAt: Schema.NullOr(Schema.String),
  cost: Schema.NullOr(Schema.String),
  addedBy: Schema.String,
  updatedAt: Schema.String,
});

export type TurnlessHumanIntegration = typeof TurnlessHumanIntegration.Type;

export const TurnlessHumanSnapshot = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("unavailable"),
    context: TurnlessHumanContext,
    reason: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literal("ready"),
    context: TurnlessHumanContext,
    /** Content hash; equal revisions mean an unchanged snapshot. */
    revision: Schema.String,
    capturedAt: Schema.String,
    /** Every catalog project, with any that could not be read. Partial is never complete. */
    projects: Schema.Array(TurnlessHumanProjectCoverage),
    agents: Schema.Array(TurnlessHumanAgent),
    inbox: Schema.Array(TurnlessHumanInboxItem),
    health: Schema.Struct({
      /** "Delivering", or "Problem: <specific cause>". */
      summary: Schema.String,
      problem: Schema.Boolean,
      known: Schema.Boolean,
      /** The action that actually performs the recovery, through /api/turnless/inbox/fix. */
      fix: Schema.NullOr(Schema.Struct({ id: Schema.String, label: Schema.String })),
    }),
    work: Schema.Struct({
      tasks: Schema.Array(TurnlessHumanWorkTask),
      queues: Schema.Array(TurnlessHumanWorkQueue),
    }),
    outcomes: Schema.Array(TurnlessHumanOutcome),
    /** The company's integrations record. Optional so older servers still decode. */
    integrations: Schema.optionalKey(Schema.Array(TurnlessHumanIntegration)),
    /** What this read cannot report yet, in plain words, so the UI never implies it. */
    unsupported: Schema.Array(Schema.String),
  }),
]);
export type TurnlessHumanSnapshot = typeof TurnlessHumanSnapshot.Type;

export const TurnlessHumanEvent = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("changed"), epoch: Schema.String, revision: Schema.String }),
  /** The session behind this stream ended or changed; drop all cached human data. */
  Schema.Struct({ kind: Schema.Literal("context-reset"), epoch: Schema.String }),
]);
export type TurnlessHumanEvent = typeof TurnlessHumanEvent.Type;

/** The user answers one Inbox question; `mutationId` makes retries exact. */
export const TurnlessHumanAnswerInput = Schema.Struct({
  mutationId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  projectId: Schema.String,
  taskId: Schema.String,
  questionId: Schema.String,
  expectedVersion: Schema.Int,
  answer: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_000)),
});
export type TurnlessHumanAnswerInput = typeof TurnlessHumanAnswerInput.Type;

/** The user writes a reply to one Board message; it posts as the human. `mutationId` makes retries exact. */
export const TurnlessHumanReplyInput = Schema.Struct({
  mutationId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  projectId: Schema.String,
  parentId: Schema.String.check(Schema.isMinLength(1)),
  body: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_000)),
});
export type TurnlessHumanReplyInput = typeof TurnlessHumanReplyInput.Type;

/** Add a chat to the team or remove it. */
export const TurnlessHumanTeamInput = Schema.Struct({
  mutationId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  threadId: Schema.String.check(Schema.isMinLength(1)),
  onTeam: Schema.Boolean,
});
export type TurnlessHumanTeamInput = typeof TurnlessHumanTeamInput.Type;

export const TurnlessHumanFixInput = Schema.Struct({
  mutationId: Schema.String,
  projectId: Schema.String,
  incidentId: Schema.String,
  fingerprint: Schema.String,
  actionId: Schema.String,
});
export type TurnlessHumanFixInput = typeof TurnlessHumanFixInput.Type;

export const TurnlessHumanReceipt = Schema.Struct({
  mutationId: Schema.String,
  status: Schema.Literals(["resolved", "accepted", "unknown", "rejected"]),
  explanation: Schema.String,
});
export type TurnlessHumanReceipt = typeof TurnlessHumanReceipt.Type;

/** The user's Memory screen: the decision log, one agent's "Where you are", and a Board search. */
export const TurnlessMemoryDecision = Schema.Struct({
  id: Schema.String,
  question: Schema.optionalKey(Schema.String),
  text: Schema.String,
  decidedBy: Schema.String,
  /** Decided by the person using the app (shown as "You"), not by an agent. */
  byHuman: Schema.optionalKey(Schema.Boolean),
  /** The agent that recorded a person's decision on their behalf. */
  viaName: Schema.optionalKey(Schema.String),
  decidedAt: Schema.String,
  scope: Schema.String,
  source: Schema.NullOr(Schema.String),
  replaces: Schema.optionalKey(Schema.String),
  supersededBy: Schema.optionalKey(Schema.String),
});
export type TurnlessMemoryDecision = typeof TurnlessMemoryDecision.Type;

export const TurnlessMemoryDecisions = Schema.Struct({
  decisions: Schema.Array(TurnlessMemoryDecision),
});
export type TurnlessMemoryDecisions = typeof TurnlessMemoryDecisions.Type;

const MemoryPerson = Schema.Struct({ name: Schema.String, threadId: Schema.NullOr(Schema.String) });
const MemoryOpenTask = Schema.Struct({
  title: Schema.String,
  state: Schema.String,
  at: Schema.String,
  waitingOn: Schema.NullOr(
    Schema.Union([
      Schema.Struct({ human: Schema.Literal(true) }),
      Schema.Struct({
        human: Schema.Literal(false),
        name: Schema.String,
        threadId: Schema.NullOr(Schema.String),
      }),
    ]),
  ),
});
/** What an agent remembers, as fields for a person's screen: no IDs, no instructions. */
export const TurnlessMemoryAgentSections = Schema.Struct({
  working: Schema.Array(MemoryOpenTask),
  waiting: Schema.Array(MemoryOpenTask),
  queued: Schema.Array(MemoryOpenTask),
  handed: Schema.Array(
    Schema.Struct({
      title: Schema.String,
      state: Schema.String,
      at: Schema.String,
      count: NonNegativeInt,
      owner: MemoryPerson,
    }),
  ),
  finished: Schema.Array(
    Schema.Struct({ title: Schema.String, result: Schema.String, at: Schema.String }),
  ),
  answers: Schema.Array(
    Schema.Struct({ title: Schema.String, answer: Schema.String, at: Schema.String }),
  ),
  decisions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      text: Schema.String,
      byHuman: Schema.Boolean,
      decidedAt: Schema.String,
    }),
  ),
});
export type TurnlessMemoryAgentSections = typeof TurnlessMemoryAgentSections.Type;

export const TurnlessMemoryAgentView = Schema.Struct({
  threadId: Schema.String,
  /** The same "Where you are" text the agent gets, or empty when it has nothing yet. */
  text: Schema.String,
  sections: Schema.optionalKey(TurnlessMemoryAgentSections),
});
export type TurnlessMemoryAgentView = typeof TurnlessMemoryAgentView.Type;

export const TurnlessMemoryKind = Schema.Literals(["task", "message", "decision"]);

export const TurnlessMemorySearchResult = Schema.Struct({
  kind: TurnlessMemoryKind,
  id: Schema.String,
  date: Schema.String,
  text: Schema.String,
  /** The thread to open: a task's owner or a message's author. */
  threadId: Schema.NullOr(Schema.String),
  title: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(Schema.String),
  byHuman: Schema.optionalKey(Schema.Boolean),
  from: Schema.optionalKey(Schema.NullOr(MemoryPerson)),
  to: Schema.optionalKey(Schema.NullOr(MemoryPerson)),
  /** Text around the match (or the start), for one line under the title. */
  snippet: Schema.optionalKey(Schema.String),
});
export type TurnlessMemorySearchResult = typeof TurnlessMemorySearchResult.Type;

export const TurnlessMemorySearch = Schema.Struct({
  results: Schema.Array(TurnlessMemorySearchResult),
  omitted: Schema.optionalKey(NonNegativeInt),
});
export type TurnlessMemorySearch = typeof TurnlessMemorySearch.Type;
