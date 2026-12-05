import { workflowStepKinds } from "../../../../../../turnless/modules/coordination/workflow-steps.mjs";
import {
  TurnlessHandoffInput,
  BOARD_BODY_MAX_CHARS,
  BOARD_TITLE_MAX_CHARS,
  BoardMessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderOptionSelection,
  ThreadId,
  TrimmedNonEmptyString,
  ModelSelection,
  ProviderOptionSelections,
  RuntimeMode,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/unstable/ai";

import { PERSON_RESULT_GUIDANCE } from "../../../skills/humanCommunication.ts";
import { HELP_GROUPS } from "../../../skills/turnlessHelp.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { TaskDelivery } from "../../../coordination/TaskDeliveryService.ts";
import { ProjectBoardFailure, ProjectBoardService } from "../../ProjectBoardService.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { ServerConfig } from "../../../config.ts";
import { ActAsManagementRequestSchema } from "./actasManagementRequestSchema.ts";

import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { TextGeneration } from "../../../textGeneration/TextGeneration.ts";
import { ProviderService } from "../../../provider/Services/ProviderService.ts";

import { OrchestrationCommandReceiptRepository } from "../../../persistence/Services/OrchestrationCommandReceipts.ts";

export const PROJECT_BOARD_BODY_MAX_CHARS = BOARD_BODY_MAX_CHARS;
export const PROJECT_BOARD_TITLE_MAX_CHARS = BOARD_TITLE_MAX_CHARS;
export const PROJECT_BOARD_LIST_LIMIT = 50;
export const PROJECT_BOARD_RECIPIENT_LIMIT = 20;

const IdempotencyKey = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
);
const Title = TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_BOARD_TITLE_MAX_CHARS));
const Body = TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_BOARD_BODY_MAX_CHARS));
/** An issue number (12), "#12", or its full id. */
const IssueRef = Schema.Union([Schema.Int, TrimmedNonEmptyString.check(Schema.isMaxLength(200))]);
// An outcome by number or id, like an issue.
const WorkflowPin = Schema.Struct({
  name: TrimmedNonEmptyString,
  version: Schema.Int,
});
const WorkflowRepository = Schema.Struct({
  slug: TrimmedNonEmptyString,
  id: TrimmedNonEmptyString,
});
const OutcomeRef = IssueRef;
const ItemText = TrimmedNonEmptyString.check(Schema.isMaxLength(4000));
// A named, versioned way of working an item, e.g. {name:"review-release", version:"3"}.
const ItemMethod = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  version: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
});
// A versioned skill's name, e.g. "fix-bug"; agent.run and skills.read also take a library copy id.
const SkillName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(127),
  Schema.isPattern(/^[a-z0-9][a-z0-9:_-]*$/),
);
const SkillVersion = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const SkillReason = TrimmedNonEmptyString.check(Schema.isMaxLength(4000));
const SkillPath = TrimmedNonEmptyString.check(Schema.isMaxLength(240));
// A version is the whole folder: SKILL.md as `text`, other files added or replaced, files removed.
const SkillChanges = {
  text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4 * 1024 * 1024))),
  files: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        path: SkillPath,
        text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16 * 1024 * 1024))),
        base64: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(44 * 1024 * 1024))),
        executable: Schema.optionalKey(Schema.Boolean),
      }),
    ).check(Schema.isMaxLength(2000)),
  ),
  remove: Schema.optionalKey(Schema.Array(SkillPath).check(Schema.isMaxLength(2000))),
};
// What a staying agent.run may spend before it is stopped: tokens and/or turns. Tokens
// are the total its driver reports, including cached input; change them later with agent.budget.
const RunBudget = Schema.Struct({
  tokens: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  turns: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});
const RunLine = TrimmedNonEmptyString.check(Schema.isMaxLength(2000));
// What one agent.run may reach: only narrows its character's own grant.
const RunHolds = Schema.Struct({
  // Connection aliases can be longer than site IDs.
  sites: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,79}$/))).check(
      Schema.isMaxLength(100),
    ),
  ),
  vaultPaths: Schema.optionalKey(
    Schema.Array(
      TrimmedNonEmptyString.check(Schema.isMaxLength(500), Schema.isPattern(/^\//)),
    ).check(Schema.isMaxLength(200)),
  ),
  files: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(4096))).check(
      Schema.isMaxLength(500),
    ),
  ),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
const TaskAnswerText = Schema.String.check(
  Schema.isPattern(/\S/),
  Schema.isMaxLength(PROJECT_BOARD_BODY_MAX_CHARS),
);
const TaskSummary = TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
  description: "One short plain-language sentence, without IDs or jargon.",
});
// The local command for secret.deliver / secret.shape, and the plain label the person sees.
const SecretRun = TrimmedNonEmptyString.check(Schema.isMaxLength(4000));
const SecretLabel = TrimmedNonEmptyString.check(
  Schema.isMaxLength(80),
  Schema.isPattern(/^[^\r\n]+$/),
);
const TodoText = TrimmedNonEmptyString.check(Schema.isMaxLength(2000));
/** the user's To-do: how a question to the human shows in their Inbox. */
const TodoFields = {
  kind: Schema.optionalKey(Schema.Literals(["decision", "action"])),
  recommendation: Schema.optionalKey(TodoText),
  why: Schema.optionalKey(TodoText),
  where: Schema.optionalKey(TodoText),
  userOnly: Schema.optionalKey(Schema.Boolean),
};
const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ProjectionSnapshotQuery,
  ProjectBoardService,
  TaskDelivery,
  ServerConfig,
];

/**
 * The published description: how to call, the frequent commands with their real
 * fields, and how to reach the rest. Every other command and rule is in the help
 * (turnless-help.md), served by group; the server checks each call against the
 * full per-command schema whatever a session's loaded definition shows.
 */
export const TURNLESS_FREQUENT_SIGNATURES = [
  'message {body, to?, parentId?, urgency?: "normal"|"now"|"fyi", title?, key?}',
  "task.assign {key, id, title, body, owner, summary, parentId?}",
  "task.get {id}",
  'task.dispose {id, outcome?: "done"|"working"|"waiting", result?, then?, waitingOn?, summary?, key?, expectedVersion?}',
  'todo.create {key, id, title, ask, kind?: "decision"|"action", recommendation?, why?, where?, userOnly?}',
  "notes.add {line}",
  "roster.list {includeArchived?}",
] as const;

export const TURNLESS_TOOL_DESCRIPTION =
  'Turnless coordination for this company (not a shell command). Call {request:{command:"<name>", ...fields}}; identity and project come from your thread. Frequent commands (? = optional):\n' +
  TURNLESS_FREQUENT_SIGNATURES.join("\n") +
  '\nEverything else: {request:{command:"help"}} lists the groups (' +
  HELP_GROUPS.join(", ") +
  '); {request:{command:"help",group:"<name>"}} gives a group\'s commands, fields and rules. Help is the current list even if this definition is older; a refused call names the wrong field. ' +
  "to is a seat ID or alias from roster.list, a list, team or everyone. End each assigned turn with task.dispose: done + result, working + then, or waiting + waitingOn {person|job|tasks|outside} + then. summary is one plain sentence without IDs. " +
  PERSON_RESULT_GUIDANCE;

export const TurnlessTool = Tool.make("turnless", {
  description: TURNLESS_TOOL_DESCRIPTION,
  parameters: Schema.Struct({
    request: Schema.Union([
      Schema.Struct({
        command: Schema.Literal("help"),
        group: Schema.optionalKey(Schema.Literals(HELP_GROUPS)),
      }),
      Schema.Struct({
        command: Schema.Literal("computerUse.site.put"),
        siteId: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/)),
        entry: Schema.Unknown,
      }).annotate({ parseOptions: { onExcessProperty: "error" } }),
      Schema.Struct({ command: Schema.Literal("computerUse.site.list") }),
      Schema.Struct({ command: Schema.Literal("computerUse.site.probeRenderIdentifier") }),
      Schema.Struct({
        command: Schema.Literal("computerUse.receipt.reconcile"),
        targetThreadId: ThreadId,
        machineId: Schema.String.check(Schema.isPattern(/^bx_[A-Za-z0-9_-]{4,64}$/)),
      }).annotate({ parseOptions: { onExcessProperty: "error" } }),
      // A step's receipt: without `done`, looks up whether the step under `key` already
      // ran; with `done`, records that it did (the first record stands).
      Schema.Struct({
        command: Schema.Literal("computerUse.receipt.reconcile"),
        key: IdempotencyKey,
        done: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2000))),
        issue: Schema.optionalKey(IssueRef),
      }).annotate({ parseOptions: { onExcessProperty: "error" } }),
      Schema.Struct({
        command: Schema.Literal("computerUse.site.remove"),
        siteId: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/)),
      }).annotate({ parseOptions: { onExcessProperty: "error" } }),
      Schema.Struct({
        command: Schema.Literal("actas.connect"),
        connection: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,79}$/)),
        minutes: Schema.optionalKey(
          Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 15 })),
        ),
      }),
      Schema.Struct({
        command: Schema.Literal("actas.management.import"),
        path: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
        custodyOwner: ThreadId,
      }).annotate({ parseOptions: { onExcessProperty: "error" } }),
      Schema.Struct({ command: Schema.Literal("actas.management.status") }),
      Schema.Struct({ command: Schema.Literal("actas.access.snapshot") }),
      Schema.Struct({ command: Schema.Literal("actas.access.negativeCheck") }),
      Schema.Struct({
        command: Schema.Literal("actas.runners.custody"),
        action: Schema.Literals(["adopt", "replace"]),
        runners: Schema.optionalKey(
          Schema.Record(
            Schema.String,
            Schema.Struct({
              connection: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,79}$/)),
              path: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
              minutes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 15 })),
            }),
          ),
        ),
      }).annotate({ parseOptions: { onExcessProperty: "error" } }),
      Schema.Struct({
        command: Schema.Literal("actas.seatBearer.custody"),
        action: Schema.Literals(["adopt", "rotate"]),
        path: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
      }).annotate({ parseOptions: { onExcessProperty: "error" } }),
      Schema.Struct({
        command: Schema.Literal("actas.seatBearer.custody"),
        action: Schema.Literal("issue"),
        bindingId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
        seatId: Schema.optional(ThreadId),
      }).annotate({ parseOptions: { onExcessProperty: "error" } }),
      Schema.Struct({
        command: Schema.Literal("actas.management.custodyOwner.set"),
        custodyOwner: Schema.NullOr(ThreadId),
      }).annotate({ parseOptions: { onExcessProperty: "error" } }),
      ActAsManagementRequestSchema,
      Schema.Struct({ command: Schema.Literal("history.view") }),
      Schema.Struct({
        command: Schema.Literal("history.zoom"),
        id: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        n: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      }),
      Schema.Struct({
        command: Schema.Literal("history.search"),
        query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1000))),
        since: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
        until: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
        limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
        source: Schema.optionalKey(Schema.Literals(["board", "thread"])),
      }),
      Schema.Struct({
        command: Schema.Literal("remote.run"),
        product: Schema.String.check(Schema.isMaxLength(40)),
        dir: Schema.String.check(Schema.isMaxLength(1000)),
        run: Schema.String.check(Schema.isMaxLength(4000)),
        get: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(500)))),
        include: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(500)))),
        size: Schema.optionalKey(Schema.Literals(["default", "large"])),
        timeoutMinutes: Schema.optionalKey(
          Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 180 })),
        ),
      }),
      Schema.Struct({
        command: Schema.Literal("review.run"),
        dir: Schema.String.check(Schema.isMaxLength(1000)),
        base: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
        plan: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100_000))),
        product: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(40))),
        /** The pull request's title and description, for the repo's review bot. */
        pr: Schema.optionalKey(
          Schema.Struct({
            title: Schema.String.check(Schema.isMaxLength(1000)),
            body: Schema.String.check(Schema.isMaxLength(100_000)),
          }),
        ),
      }),
      Schema.Struct({
        command: Schema.Literal("remote.get"),
        jobId: Schema.String.check(Schema.isMaxLength(64)),
        metadataOnly: Schema.optionalKey(Schema.Boolean),
        /** Wait up to this long for the job to end; returns the current view either way. */
        waitSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 600 }))),
      }),
      Schema.Struct({
        command: Schema.Literal("remote.cancel"),
        jobId: Schema.String.check(Schema.isMaxLength(64)),
      }),
      Schema.Struct({
        command: Schema.Literal("remote.reconcile"),
        jobId: Schema.String.check(Schema.isMaxLength(64)),
      }),
      Schema.Struct({
        command: Schema.Literal("browser.open"),
        site: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/)),
      }).annotate({ parseOptions: { onExcessProperty: "error" } }),
      Schema.Struct({
        command: Schema.Literal("browser.close"),
        site: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/)),
      }).annotate({ parseOptions: { onExcessProperty: "error" } }),
      Schema.Struct({ command: Schema.Literal("browser.list") }),
      Schema.Struct({
        command: Schema.Literal("decision.record"),
        key: IdempotencyKey,
        // At most 300 characters for a decision; a rule may run to 1,000.
        text: Schema.String.check(Schema.isMaxLength(1000)),
        rule: Schema.optionalKey(Schema.Boolean),
        heading: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
        // For rules, like company.write: a one-line summary, or false to record quietly.
        announce: Schema.optionalKey(Schema.Union([Schema.Boolean, Body])),
        // Left out, the decision is the calling seat's own.
        decidedBy: Schema.optionalKey(Schema.Literals(["user", "self"])),
        scope: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
        source: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
        replaces: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
        decidedAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
      }),
      Schema.Struct({
        command: Schema.Literal("decision.list"),
        query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1000))),
        scope: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
        since: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
        includeSuperseded: Schema.optionalKey(Schema.Boolean),
        limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
      }),
      Schema.Struct({
        command: Schema.Literal("integration.put"),
        id: Schema.String.check(Schema.isMaxLength(64)),
        service: Schema.String.check(Schema.isMaxLength(300)),
        name: Schema.String.check(Schema.isMaxLength(300)),
        identity: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
        account: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
        purpose: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
        health: Schema.Literals(["working", "expiring", "failing"]),
        expiresAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
        lastUsedAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
        cost: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
      }),
      Schema.Struct({
        command: Schema.Literal("integration.list"),
      }),
      Schema.Struct({
        command: Schema.Literal("thread.runtime.set"),
        threadId: ThreadId,
        key: IdempotencyKey,
        runtimeMode: RuntimeMode,
      }),
      Schema.Struct({
        command: Schema.Literal("thread.model.get"),
        threadId: Schema.optionalKey(ThreadId),
        instanceId: Schema.optionalKey(ProviderInstanceId),
      }),
      Schema.Struct({
        command: Schema.Literal("thread.model.set"),
        threadId: Schema.optionalKey(ThreadId),
        instanceId: Schema.optionalKey(ProviderInstanceId),
        key: IdempotencyKey,
        expectedModelSelection: ModelSelection,
        model: TrimmedNonEmptyString,
        options: Schema.optionalKey(ProviderOptionSelections),
      }),
      Schema.Struct({
        command: Schema.Literal("skills.list"),
        search: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
        offset: Schema.optionalKey(
          Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10000 })),
        ),
      }),
      Schema.Struct({
        command: Schema.Literal("skills.read"),
        id: TrimmedNonEmptyString,
        version: Schema.optionalKey(SkillVersion),
        path: Schema.optionalKey(TrimmedNonEmptyString),
        expectedSha256: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
      }),
      Schema.Struct({
        command: Schema.Literal("notes.read"),
        threadId: Schema.optionalKey(ThreadId),
      }),
      Schema.Struct({ command: Schema.Literal("notes.write"), text: Schema.String }),
      Schema.Struct({ command: Schema.Literal("notes.add"), line: TrimmedNonEmptyString }),
      Schema.Struct({ command: Schema.Literal("notes.remove"), match: TrimmedNonEmptyString }),
      Schema.Struct({
        command: Schema.Literal("notes.history"),
        threadId: Schema.optionalKey(ThreadId),
      }),
      Schema.Struct({
        command: Schema.Literal("notes.restore"),
        version: Schema.String,
        threadId: Schema.optionalKey(ThreadId),
      }),
      Schema.Struct({ command: Schema.Literal("admins") }),
      Schema.Struct({
        command: Schema.Literal("write-boundary.set"),
        key: IdempotencyKey,
        enabled: Schema.Boolean,
      }).annotate({ parseOptions: { onExcessProperty: "error" } }),
      Schema.Struct({
        command: Schema.Literal("agent.restart"),
        key: IdempotencyKey,
        threadId: ThreadId,
      }),
      Schema.Struct({
        command: Schema.Literal("thread.archive"),
        key: IdempotencyKey,
        threadId: ThreadId,
      }),
      Schema.Struct({
        command: Schema.Literal("thread.images.purge"),
        threadId: ThreadId,
        activityIds: Schema.optionalKey(
          Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(128))).check(
            Schema.isMinLength(1),
            Schema.isMaxLength(100),
          ),
        ),
        since: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
        until: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
        dryRun: Schema.optionalKey(Schema.Boolean),
      }).annotate({
        description:
          "Roster administrator: replace the image blocks of tool results in one thread with a placeholder, in the event store and the projection together; rows and text stay. Choose activityIds, or since and until (ISO times). dryRun counts without changing. Also rewrites the model transcript files that still hold a matching image, including results an earlier purge already removed from the stores, so it can be rerun to retry. A transcript is refused and left unchanged while a session may append to it; no session is stopped. Returns counts only: files rewritten and refused, images removed.",
        parseOptions: { onExcessProperty: "error" },
      }),
      Schema.Struct({
        command: Schema.Literal("thread.rename"),
        key: IdempotencyKey,
        threadId: ThreadId,
        title: Title,
      }),
      Schema.Struct({
        command: Schema.Literal("admins.set"),
        key: IdempotencyKey,
        threadId: ThreadId,
        admin: Schema.Boolean,
      }),
      Schema.Struct({ command: Schema.Literal("company.read") }),
      Schema.Struct({
        command: Schema.Literal("company.write"),
        text: Schema.String,
        announce: Schema.optionalKey(Schema.Union([Schema.Boolean, Body])),
      }),
      Schema.Struct({ command: Schema.Literal("inbox") }),
      Schema.Struct({ command: Schema.Literal("accounts.get") }).annotate({
        description:
          "Read each account pool, the projects on it, the order their turns try accounts and each account's state (signed in, enabled, out of quota and when it resets). Labels only, with any email address hidden.",
        parseOptions: { onExcessProperty: "error" },
      }),
      Schema.Struct({ command: Schema.Literal("heartbeat.scan") }).annotate({
        description:
          "Roster administrator: read bounded waiting-on-human, active-seat, stale-task and unanswered-question facts. Ages use server time.",
        parseOptions: { onExcessProperty: "error" },
      }),
      Schema.Struct({
        command: Schema.Literal("roster.list"),
        includeArchived: Schema.optionalKey(Schema.Boolean),
      }),
      Schema.Struct({ command: Schema.Literal("agent.catalog"), projectId: ProjectId }),
      Schema.Struct({
        command: Schema.Literal("agent.run"),
        skill: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
        brief: Body,
        issue: Schema.optionalKey(IssueRef),
        version: Schema.optionalKey(SkillVersion),
        model: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(300))),
        holds: Schema.optionalKey(RunHolds),
        stay: Schema.optionalKey(Schema.Literal(true)),
        resume: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(100))),
        budget: Schema.optionalKey(RunBudget),
      }),
      // A run that stays with its work: wait on a Boat job or its character, then say done.
      Schema.Struct({
        command: Schema.Literal("agent.wait"),
        job: TrimmedNonEmptyString.check(Schema.isPattern(/^[A-Za-z0-9-]{1,64}$/)),
      }),
      Schema.Struct({ command: Schema.Literal("agent.wait"), question: Body }),
      Schema.Struct({
        command: Schema.Literal("agent.done"),
        output: Body,
        evidence: Schema.optionalKey(Schema.Array(RunLine).check(Schema.isMaxLength(100))),
        guessed: Schema.Array(RunLine).check(Schema.isMaxLength(200)),
        made: Schema.optionalKey(
          Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(1000))).check(
            Schema.isMaxLength(500),
          ),
        ),
      }),
      Schema.Struct({ command: Schema.Literal("agent.done"), refused: Body }),
      // A review run's hand-back: its verdict, the reasons when it sends the work back,
      // and the evidence it gathered itself.
      Schema.Struct({
        command: Schema.Literal("agent.done"),
        verdict: Schema.Literals(["passed", "back"]),
        reasons: Schema.optionalKey(Schema.Array(RunLine).check(Schema.isMaxLength(100))),
        evidence: Schema.Array(RunLine).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
        output: Schema.optionalKey(Body),
      }),
      Schema.Struct({
        command: Schema.Literal("agent.answer"),
        run: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
        answer: Body,
      }),
      // The seat that started a staying run, or its Board's issue lead, changes or clears its limits.
      // A call must give tokens and/or turns, or clear alone; the command refuses anything else.
      Schema.Struct({
        command: Schema.Literal("agent.budget"),
        run: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
        tokens: Schema.optionalKey(Schema.Int),
        turns: Schema.optionalKey(Schema.Int),
        clear: Schema.optionalKey(Schema.Boolean),
      }),
      Schema.Struct({
        command: Schema.Literal("agent.create"),
        key: IdempotencyKey,
        title: Title,
        projectId: ProjectId,
        modelSelection: Schema.Struct({
          instanceId: ProviderInstanceId,
          model: TrimmedNonEmptyString,
          options: Schema.optionalKey(
            Schema.Array(ProviderOptionSelection).check(Schema.isMaxLength(32)),
          ),
        }),
        role: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
        reportsTo: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
        brief: Schema.optionalKey(Schema.Struct({ title: Title, body: Body })),
        seat: Schema.optionalKey(
          Schema.Struct({
            title: Schema.optionalKey(Title),
            kind: Schema.Literals(["owner", "service", "worker"]),
            outcome: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
            reportsTo: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
            context: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(4000))),
          }),
        ),
        ephemeral: Schema.optionalKey(Schema.Literal(true)),
        briefFinal: Schema.optionalKey(Schema.Literal(true)),
        preview: Schema.optionalKey(Schema.Boolean),
      }),
      Schema.Struct({
        command: Schema.Literal("project.create"),
        key: IdempotencyKey,
        title: Title,
        path: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
        scratch: Schema.optionalKey(Schema.Boolean),
      }),
      Schema.Struct({
        command: Schema.Literal("project.scratch"),
        key: IdempotencyKey,
        projectId: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
        scratch: Schema.Boolean,
      }),
      Schema.Struct({
        command: Schema.Literal("agent.interrupt"),
        key: IdempotencyKey,
        threadId: ThreadId,
        message: Schema.optionalKey(Body),
      }),
      Schema.Struct({
        command: Schema.Literal("agent.archive"),
        // The character by name or alias, or by threadId; one of the two.
        name: Schema.optionalKey(TrimmedNonEmptyString),
        threadId: Schema.optionalKey(ThreadId),
        // A name, alias or ID: receives the open tasks and running schedules.
        successor: Schema.optionalKey(TrimmedNonEmptyString),
        key: IdempotencyKey,
        expectedVersion: Schema.optionalKey(Schema.Int),
      }),
      Schema.Struct({
        command: Schema.Literal("agent.unarchive"),
        key: IdempotencyKey,
        threadId: ThreadId,
        expectedVersion: Schema.Int,
      }),
      Schema.Struct({
        command: Schema.Literal("roster.put"),
        key: IdempotencyKey,
        id: ThreadId,
        expectedVersion: Schema.Int,
        role: Schema.NullOr(TrimmedNonEmptyString),
        reportsTo: Schema.NullOr(TrimmedNonEmptyString),
        lifecycle: Schema.Literals(["active", "archived"]),
        aliases: Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(64)),
        seat: Schema.optionalKey(
          Schema.Struct({
            title: Schema.optionalKey(TrimmedNonEmptyString),
            outcome: Schema.optionalKey(TrimmedNonEmptyString),
          }),
        ),
        group: Schema.optionalKey(
          Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(80))),
        ),
      }),
      Schema.Struct({
        command: Schema.Literal("schedule.list"),
        includeFinished: Schema.optionalKey(Schema.Boolean),
      }),
      Schema.Struct({ command: Schema.Literal("schedule.get"), id: BoardMessageId }),
      Schema.Struct({
        command: Schema.Literal("schedule.create"),
        key: IdempotencyKey,
        id: BoardMessageId,
        owner: ThreadId,
        title: Title,
        body: Body,
        timezone: TrimmedNonEmptyString,
        cron: Schema.optionalKey(TrimmedNonEmptyString),
        at: Schema.optionalKey(TrimmedNonEmptyString),
      }),
      Schema.Struct({
        command: Schema.Literal("schedule.update"),
        key: IdempotencyKey,
        id: BoardMessageId,
        expectedVersion: Schema.Int,
        state: Schema.optionalKey(Schema.Literals(["active", "paused", "cancelled"])),
        owner: Schema.optionalKey(ThreadId),
        title: Schema.optionalKey(Title),
        body: Schema.optionalKey(Body),
        timezone: Schema.optionalKey(TrimmedNonEmptyString),
        cron: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
        at: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
      }),
      Schema.Struct({
        command: Schema.Literal("meeting.start"),
        key: Schema.optionalKey(IdempotencyKey),
        title: Title,
        members: Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(49)),
        body: Schema.optionalKey(Body),
      }),
      Schema.Struct({
        command: Schema.Literal("meeting.say"),
        key: Schema.optionalKey(IdempotencyKey),
        meeting: TrimmedNonEmptyString,
        body: Body,
        replyTo: Schema.optionalKey(BoardMessageId),
      }),
      Schema.Struct({ command: Schema.Literal("meeting.read"), meeting: TrimmedNonEmptyString }),
      Schema.Struct({ command: Schema.Literal("meeting.close"), meeting: TrimmedNonEmptyString }),
      Schema.Struct({ command: Schema.Literal("workflow.list") }),
      Schema.Struct({
        command: Schema.Literal("workflow.read"),
        name: TrimmedNonEmptyString,
        version: Schema.optionalKey(Schema.Int),
      }),
      Schema.Struct({
        command: Schema.Literal("workflow.propose"),
        key: IdempotencyKey,
        name: TrimmedNonEmptyString,
        change: Schema.Struct({
          github: Schema.Struct({
            seat: ThreadId,
            login: TrimmedNonEmptyString,
            vaultPath: TrimmedNonEmptyString,
            techLead: TrimmedNonEmptyString,
            reviewer: TrimmedNonEmptyString,
            reviewBot: TrimmedNonEmptyString,
          }),
          steps: Schema.Array(
            Schema.Struct({
              name: TrimmedNonEmptyString,
              kind: Schema.Literals(workflowStepKinds),
              waitsOn: TrimmedNonEmptyString,
              movesWhen: TrimmedNonEmptyString,
            }),
          ).check(Schema.isMinLength(1)),
        }),
        reason: TrimmedNonEmptyString,
      }),
      Schema.Struct({
        command: Schema.Literal("issue.draft"),
        key: IdempotencyKey,
        workflow: WorkflowPin,
        owner: ThreadId,
        title: Title,
        body: Body,
        wanted: Schema.optionalKey(ItemText),
        doneMeans: Schema.optionalKey(ItemText),
        repository: WorkflowRepository,
        headRepository: Schema.optionalKey(WorkflowRepository),
        headRef: TrimmedNonEmptyString,
      }),
      Schema.Struct({ command: Schema.Literal("issue.readDraft"), draft: TrimmedNonEmptyString }),
      Schema.Struct({
        command: Schema.Literal("issue.editDraft"),
        key: IdempotencyKey,
        draft: TrimmedNonEmptyString,
        version: Schema.Int,
        title: Schema.optionalKey(Title),
        body: Schema.optionalKey(Body),
        wanted: Schema.optionalKey(Schema.NullOr(ItemText)),
        doneMeans: Schema.optionalKey(Schema.NullOr(ItemText)),
        repository: Schema.optionalKey(WorkflowRepository),
        headRepository: Schema.optionalKey(WorkflowRepository),
        headRef: Schema.optionalKey(TrimmedNonEmptyString),
      }),
      Schema.Struct({
        command: Schema.Literal("issue.dropDraft"),
        draft: TrimmedNonEmptyString,
        version: Schema.Int,
      }),
      Schema.Struct({
        command: Schema.Literal("issue.publishDraft"),
        key: IdempotencyKey,
        draft: TrimmedNonEmptyString,
      }),
      Schema.Struct({
        command: Schema.Literal("step.source"),
        key: IdempotencyKey,
        issue: IssueRef,
        url: TrimmedNonEmptyString,
      }),
      Schema.Struct({
        command: Schema.Literal("step.handIn"),
        key: IdempotencyKey,
        issue: IssueRef,
        proof: Schema.Union([
          Body,
          Schema.Struct({ title: Title, body: Body, head: TrimmedNonEmptyString }),
        ]),
      }),
      Schema.Struct({
        command: Schema.Literal("pr.read"),
        key: IdempotencyKey,
        issue: IssueRef,
      }),
      Schema.Struct({
        command: Schema.Literal("pr.open"),
        key: IdempotencyKey,
        issue: IssueRef,
      }),
      Schema.Struct({
        command: Schema.Literal("pr.requestReviewer"),
        key: IdempotencyKey,
        issue: IssueRef,
      }),
      Schema.Struct({
        command: Schema.Literal("pr.merge"),
        key: IdempotencyKey,
        issue: IssueRef,
      }),
      Schema.Struct({
        command: Schema.Literal("issue.open"),
        key: IdempotencyKey,
        title: Title,
        body: Body,
        owner: Schema.optionalKey(ThreadId),
        wanted: Schema.optionalKey(ItemText),
        doneMeans: Schema.optionalKey(ItemText),
        outcome: Schema.optionalKey(OutcomeRef),
        method: Schema.optionalKey(ItemMethod),
        workflow: Schema.optionalKey(WorkflowPin),
      }),
      Schema.Struct({
        command: Schema.Literal("issue.update"),
        key: IdempotencyKey,
        issue: IssueRef,
        title: Schema.optionalKey(Title),
        wanted: Schema.optionalKey(Schema.NullOr(ItemText)),
        doneMeans: Schema.optionalKey(Schema.NullOr(ItemText)),
        outcome: Schema.optionalKey(Schema.NullOr(OutcomeRef)),
        method: Schema.optionalKey(Schema.NullOr(ItemMethod)),
        workflow: Schema.optionalKey(WorkflowPin),
      }),
      Schema.Struct({
        command: Schema.Literal("issue.comment"),
        key: IdempotencyKey,
        issue: IssueRef,
        body: Body,
        askOpener: Schema.optionalKey(Schema.Boolean),
        needsAnswerNow: Schema.optionalKey(Schema.Boolean),
      }),
      Schema.Struct({
        command: Schema.Literal("issue.assign"),
        key: IdempotencyKey,
        issue: IssueRef,
        owner: Schema.optionalKey(ThreadId),
        rank: Schema.optionalKey(Schema.NullOr(Schema.Int)),
      }),
      Schema.Struct({
        command: Schema.Literal("issue.close"),
        key: IdempotencyKey,
        issue: IssueRef,
        body: Body,
        duplicateOf: Schema.optionalKey(IssueRef),
      }),
      Schema.Struct({
        command: Schema.Literal("issue.reopen"),
        key: IdempotencyKey,
        issue: IssueRef,
        body: Body,
      }),
      Schema.Struct({
        command: Schema.Literal("issue.list"),
        state: Schema.optionalKey(Schema.Literals(["open", "closed", "all"])),
        search: Schema.optionalKey(TrimmedNonEmptyString),
        owner: Schema.optionalKey(ThreadId),
        limit: Schema.optionalKey(Schema.Int),
        // An outcome's items, or "none" for items under no outcome.
        outcome: Schema.optionalKey(OutcomeRef),
      }),
      Schema.Struct({ command: Schema.Literal("issue.read"), issue: IssueRef }),
      Schema.Struct({
        command: Schema.Literal("outcome.create"),
        key: IdempotencyKey,
        title: Title,
        measure: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
        owner: Schema.optionalKey(ThreadId),
      }),
      Schema.Struct({
        command: Schema.Literal("outcome.update"),
        key: IdempotencyKey,
        outcome: OutcomeRef,
        title: Schema.optionalKey(Title),
        measure: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2000))),
        owner: Schema.optionalKey(ThreadId),
        state: Schema.optionalKey(Schema.Literals(["active", "achieved", "dropped"])),
      }),
      Schema.Struct({
        command: Schema.Literal("outcome.list"),
        state: Schema.optionalKey(Schema.Literals(["active", "achieved", "dropped", "all"])),
      }),
      Schema.Struct({ command: Schema.Literal("outcome.get"), outcome: OutcomeRef }),
      Schema.Struct({
        command: Schema.Literal("skills.create"),
        key: IdempotencyKey,
        name: SkillName,
        ...SkillChanges,
        reason: Schema.optionalKey(SkillReason),
        owner: Schema.optionalKey(ThreadId),
      }),
      Schema.Struct({
        command: Schema.Literal("skills.import"),
        key: IdempotencyKey,
        // A skill folder, a folder of skill folders, or one .md file; or `copy`, a library copy's id or name.
        path: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(4096))),
        copy: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
        name: Schema.optionalKey(SkillName),
        reason: Schema.optionalKey(SkillReason),
        owner: Schema.optionalKey(ThreadId),
      }),
      Schema.Struct({
        command: Schema.Literal("skills.update"),
        key: IdempotencyKey,
        skill: SkillName,
        ...SkillChanges,
        reason: SkillReason,
        owner: Schema.optionalKey(ThreadId),
      }),
      Schema.Struct({
        command: Schema.Literal("skills.revert"),
        key: IdempotencyKey,
        skill: SkillName,
        version: SkillVersion,
        reason: SkillReason,
      }),
      Schema.Struct({
        command: Schema.Literal("skills.propose"),
        key: IdempotencyKey,
        skill: SkillName,
        reason: SkillReason,
        ...SkillChanges,
        run: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
      }),
      Schema.Struct({
        command: Schema.Literal("skills.proposal"),
        proposal: Schema.Int,
        full: Schema.optionalKey(Schema.Boolean),
      }),
      Schema.Struct({
        command: Schema.Literal("skills.accept"),
        key: IdempotencyKey,
        proposal: Schema.Int,
        reason: Schema.optionalKey(SkillReason),
      }),
      Schema.Struct({
        command: Schema.Literal("skills.decline"),
        key: IdempotencyKey,
        proposal: Schema.Int,
        reason: SkillReason,
      }),
      Schema.Struct({
        command: Schema.Literal("skills.runs"),
        skill: SkillName,
        limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
      }),
      Schema.Struct({
        command: Schema.Literal("message"),
        id: Schema.optionalKey(BoardMessageId),
        key: Schema.optionalKey(IdempotencyKey),
        // One seat, several seats, or "team" / "everyone" (administrators only).
        to: Schema.optionalKey(
          Schema.Union([ThreadId, Schema.Array(ThreadId).check(Schema.isMaxLength(50))]),
        ),
        title: Schema.optionalKey(Title),
        body: Body,
        parentId: Schema.optionalKey(BoardMessageId),
        urgency: Schema.optionalKey(Schema.Literals(["now", "normal", "fyi"])),
        notify: Schema.optionalKey(Schema.Boolean),
      }),
      Schema.Struct({
        command: Schema.Literal("digest"),
        since: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
        limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
      }),
      Schema.Struct({
        command: Schema.Literal("announce"),
        key: IdempotencyKey,
        title: Schema.optionalKey(Title),
        body: Body,
        includeWorkers: Schema.optionalKey(Schema.Boolean),
        urgent: Schema.optionalKey(Schema.Boolean),
      }),
      // One literal per branch: a multi-literal branch shows up in every other command's
      // validation error ("Expected read | task.get"), hiding the real missing field.
      Schema.Struct({ command: Schema.Literal("read"), id: BoardMessageId }),
      Schema.Struct({ command: Schema.Literal("task.get"), id: BoardMessageId }),
      Schema.Struct({
        command: Schema.Literal("task.reassign"),
        key: IdempotencyKey,
        id: BoardMessageId,
        expectedVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
        owner: ThreadId,
      }),
      Schema.Struct({
        command: Schema.Literal("task.cancel"),
        key: IdempotencyKey,
        id: BoardMessageId,
        expectedVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
        reason: Body,
      }),
      Schema.Struct({
        command: Schema.Literal("list"),
        limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
        before: Schema.optionalKey(Schema.Int),
        search: Schema.optionalKey(Schema.String),
      }),
      Schema.Struct({
        command: Schema.Literal("task.assign"),
        key: IdempotencyKey,
        id: BoardMessageId,
        title: Title,
        body: Body,
        owner: ThreadId,
        summary: TaskSummary,
        parentId: Schema.optionalKey(BoardMessageId),
        issue: Schema.optionalKey(IssueRef),
      }),
      Schema.Struct({
        command: Schema.Literal("task.dispose").annotate({ description: PERSON_RESULT_GUIDANCE }),
        key: Schema.optionalKey(IdempotencyKey),
        id: BoardMessageId,
        expectedVersion: Schema.optionalKey(Schema.Int),
        outcome: Schema.optionalKey(Schema.Literals(["done", "working", "waiting"])),
        waitingOn: Schema.optionalKey(
          Schema.Union([
            Schema.Struct({
              person: ThreadId,
              question: Schema.optionalKey(Body),
              message: Schema.optionalKey(BoardMessageId),
            }),
            Schema.Struct({
              job: TrimmedNonEmptyString.check(Schema.isPattern(/^rj-[A-Za-z0-9-]{1,61}$/)),
            }),
            Schema.Struct({
              tasks: Schema.Union([
                Schema.Literal("children"),
                BoardMessageId,
                Schema.Array(BoardMessageId).check(Schema.isMinLength(1)),
              ]),
            }),
            Schema.Struct({ outside: TrimmedNonEmptyString.check(Schema.isMaxLength(500)) }),
          ]),
        ),
        then: Schema.optionalKey(Body),
        // Older fields, still accepted; outcome/waitingOn/then is the documented form.
        disposition: Schema.optionalKey(Schema.Literals(["done", "continuing", "waiting"])),
        summary: Schema.optionalKey(TaskSummary),
        result: Schema.optionalKey(Body),
        nextAction: Schema.optionalKey(Body),
        question: Schema.optionalKey(Body),
        answerer: Schema.optionalKey(ThreadId),
        waitForChildren: Schema.optionalKey(Schema.Boolean),
        waitForJob: Schema.optionalKey(
          TrimmedNonEmptyString.check(Schema.isPattern(/^rj-[A-Za-z0-9-]{1,61}$/)),
        ),
        waitForMessageFrom: Schema.optionalKey(ThreadId),
        waitForTask: Schema.optionalKey(BoardMessageId),
        escalation: Schema.optionalKey(
          Schema.Struct({
            missing: TrimmedNonEmptyString.check(Schema.isMaxLength(1200)),
            attempted: TrimmedNonEmptyString.check(Schema.isMaxLength(1200)),
            whyHuman: TrimmedNonEmptyString.check(Schema.isMaxLength(1200)),
          }),
        ),
        ...TodoFields,
      }),
      Schema.Struct({
        command: Schema.Literal("todo.create").annotate({ description: PERSON_RESULT_GUIDANCE }),
        handoff: Schema.optionalKey(TurnlessHandoffInput),
        key: IdempotencyKey,
        id: BoardMessageId,
        title: Title,
        ask: Body,
        ...TodoFields,
        issue: Schema.optionalKey(IssueRef),
      }),
      // A local command whose output goes to the person privately; the seat sees only a length
      // and character classes. `run` is the local command (the `command` field names the Board command).
      Schema.Struct({
        command: Schema.Literal("secret.deliver"),
        run: SecretRun,
        label: SecretLabel,
        key: IdempotencyKey,
      }),
      Schema.Struct({
        command: Schema.Literal("secret.shape"),
        run: SecretRun,
      }),
      Schema.Struct({
        command: Schema.Literal("task.answer"),
        key: IdempotencyKey,
        id: BoardMessageId,
        expectedVersion: Schema.Int,
        questionId: TrimmedNonEmptyString,
        answer: TaskAnswerText,
      }),
    ]),
    // A misspelled or invented field fails by name instead of being dropped silently.
  }).annotate({ parseOptions: { onExcessProperty: "error" } }),
  success: Schema.Unknown,
  failure: ProjectBoardFailure,
  dependencies: [
    ...dependencies,
    ServerSettingsService,
    OrchestrationEngineService,
    ProviderRegistry,
    ProviderService,
    OrchestrationCommandReceiptRepository,
    TextGeneration,
  ],
})
  .annotate(Tool.Title, "Turnless Board")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const ProjectBoardToolkit = Toolkit.make(TurnlessTool);
