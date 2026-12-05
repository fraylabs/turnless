import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type ProjectId,
  type ProviderInstanceId,
  type ProviderOptionSelection,
  RuntimeMode,
  ThreadId,
  OrchestrationThreadNotIdleError,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import type { BoardStore } from "@turnless/board-engine";
import {
  recentAnnouncements,
  withAnnouncements,
} from "../../../../../../turnless/modules/coordination/announcements.mjs";
import {
  companyBasicsText,
  companyRules,
} from "../../../../../../turnless/modules/coordination/records.mjs";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  ProjectBoardFailure,
  ProjectBoardService,
  type ProjectBoardScope,
} from "../../ProjectBoardService.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { idleOnlyArchiveState } from "../../../orchestration/IdleOnlyStart.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { catalogModel, projectMayUse } from "./threadModel.ts";
import { detectCodexChromeRuntime } from "../../../provider/CodexChromeRuntime.ts";
import {
  advanceAgentOperation,
  agentOnboarding,
  agentOperationIds,
  queuedOnboarding,
  assertBriefDeliverable,
  archiveAgentRoster,
  completeAgentRoster,
  finishAgentArchive,
  finishAgentUnarchive,
  recordAgentUnarchive,
  prepareAgentUnarchiveDispatch,
  peekAgentCreate,
  prepareAgentArchiveDispatch,
  previewAgentCreate,
  recordAgentArchive,
  resolveArchiveMember,
  recordAgentBrief,
  recordAgentBriefRefused,
  queuedAgentBrief,
  recordAgentCreate,
  type AgentOperation,
  type AgentView,
} from "../../../../../../turnless/modules/coordination/agent-lifecycle.mjs";
import {
  requireHiringAuthority,
  type RosterPrincipal,
} from "../../../../../../turnless/modules/coordination/roster.mjs";

type Request =
  | { readonly command: "agent.catalog"; readonly projectId: ProjectId }
  | {
      readonly command: "agent.create";
      readonly key: string;
      readonly title: string;
      readonly projectId: ProjectId;
      readonly modelSelection: {
        readonly instanceId: ProviderInstanceId;
        readonly model: string;
        readonly options?: ReadonlyArray<ProviderOptionSelection>;
      };
      readonly role: string | null;
      readonly reportsTo: string | null;
      readonly brief?: { readonly title: string; readonly body: string };
      readonly seat?: {
        readonly title?: string;
        readonly kind: "owner" | "service" | "worker";
        readonly outcome: string;
        readonly reportsTo?: string;
        readonly context?: string;
      };
      readonly ephemeral?: true;
      readonly briefFinal?: true;
      readonly preview?: boolean;
    }
  | {
      readonly command: "agent.archive";
      /** The character by thread title or alias; or pass threadId. */
      readonly name?: string;
      readonly threadId?: ThreadId;
      /** A native ID, thread title or alias. */
      readonly successor?: string;
      readonly key: string;
      readonly expectedVersion?: number;
    };
type UnarchiveRequest = {
  readonly command: "agent.unarchive";
  readonly key: string;
  readonly threadId: ThreadId;
  readonly expectedVersion: number;
};
type CreateRequest = Extract<Request, { command: "agent.create" }>;
type ArchiveRequest = Omit<Extract<Request, { command: "agent.archive" }>, "command">;

const fail = (detail: string) => new ProjectBoardFailure({ code: "work_conflict", detail });
/** Company basics plus the latest announcements, as every seat brief opens. */
const briefCompany = (
  board: ProjectBoardService["Service"],
  scope: ProjectBoardScope,
  target: ProjectId,
) =>
  Effect.gen(function* () {
    const intro = yield* board.companyTextFor(target);
    const rules = yield* board.roster(scope, (store) => companyRules(store), target, {
      readOnly: true,
    });
    const basics = companyBasicsText(intro, rules);
    const recent = yield* board.roster(scope, (store) => recentAnnouncements(store, 3), target, {
      readOnly: true,
    });
    return withAnnouncements(basics, recent);
  });
/**
 * Queues the Onboarding task for the seat this keyed create or unarchive made
 * active: company basics as company.read shows them, the seat, decisions since
 * it was last active, and one ask. Its manager assigns it, so the result goes
 * to them; with no active manager the caller assigns it. A failure is reported
 * in the receipt and never undoes the hire or restore.
 */
const queueOnboarding = Effect.fn("Turnless.agentOnboarding")(function* (
  scope: ProjectBoardScope,
  target: ProjectId,
  key: string,
  archivedAt: string | null = null,
) {
  const board = yield* ProjectBoardService;
  const intro = yield* board.companyTextFor(target);
  const company = companyBasicsText(
    intro,
    yield* board.roster(scope, (store) => companyRules(store), target, { readOnly: true }),
  );
  const task = yield* board.roster(
    scope,
    (store, principal) => agentOnboarding(store, principal, { key, company, archivedAt }),
    target,
    { readOnly: true },
  );
  if (task.queued) return { taskId: task.id };
  const assign = (as: ProjectBoardScope) =>
    board
      .execute(as, {
        command: "task.assign",
        key: task.key,
        id: task.id,
        title: task.title,
        body: task.body,
        owner: task.owner,
        summary: "Read the company basics and decisions; dispose with one line: your next move.",
      })
      .pipe(Effect.result);
  let queued = task.managerId
    ? yield* assign({ ...scope, invokingThreadId: ThreadId.make(task.managerId) })
    : yield* assign(scope);
  if (queued._tag === "Failure" && task.managerId) queued = yield* assign(scope);
  return queued._tag === "Failure"
    ? { taskId: task.id, notQueued: queued.failure.detail }
    : { taskId: task.id };
});
const queryFailed = (detail: string) => (cause: unknown) =>
  new ProjectBoardFailure({ code: "query_failed", detail, cause });
const isRuntimeMode = Schema.is(RuntimeMode);

// A stored result is the original receipt for that key; current state lives in roster.list.
const replayed = (result: unknown, onboarding?: string | null) =>
  typeof result === "object" && result !== null
    ? { ...result, ...(onboarding ? { onboarding: { taskId: onboarding } } : {}), replayed: true }
    : result;
/** The receipt's Onboarding task, when this key queued one. */
const onboardingOf = (scope: ProjectBoardScope, target: ProjectId | undefined, key: string) =>
  Effect.gen(function* () {
    const board = yield* ProjectBoardService;
    return yield* board.roster(
      scope,
      (store, principal) => queuedOnboarding(store, principal, key),
      target,
      { readOnly: true },
    );
  });

// Board refusals that retrying the identical request cannot change. Other
// failures (membership races, reads, storage) leave the brief resumable.
const briefRefusals = new Set([
  "permission_denied",
  "cross_project",
  "board_unavailable",
  "work_conflict",
  "idempotency_conflict",
]);

// Accounts a new agent in this project may use: the project's account policy
// (including AI account presets) plus the live enabled/available catalog. There
// is deliberately no caller-supplied override.
export const projectAccounts = Effect.fn("Turnless.agentAccounts")(function* (projectId: ProjectId) {
  const query = yield* ProjectionSnapshotQuery;
  const project = yield* query
    .getProjectShellById(projectId)
    .pipe(Effect.mapError(queryFailed("Could not read the project's account policy.")));
  if (Option.isNone(project)) return yield* fail("The target project is unavailable.");
  const providers = yield* (yield* ProviderRegistry).getProviders;
  return providers.filter((provider) => projectMayUse(project.value, provider));
});

const requireTargetProject = Effect.fn("Turnless.agentTargetProject")(function* (
  scope: ProjectBoardScope,
  projectId: ProjectId,
) {
  const board = yield* ProjectBoardService;
  yield* board.roster(
    scope,
    (store, principal) => {
      if (!requireHiringAuthority(store, principal).projects.has(projectId))
        throw Error("Agent target project is not attached to this Board");
    },
    projectId,
    { readOnly: true },
  );
});

const catalog = Effect.fn("Turnless.agentCatalog")(function* (
  scope: ProjectBoardScope,
  projectId: ProjectId,
) {
  yield* requireTargetProject(scope, projectId);
  const accounts = yield* projectAccounts(projectId);
  return {
    projectId,
    accounts: accounts.map((provider) => ({
      instanceId: provider.instanceId,
      name: provider.displayName ?? provider.instanceId,
      chrome: chromeAbility(provider.driver),
      models: provider.models.map(({ slug, name, capabilities }) => ({
        model: slug,
        name,
        options: capabilities?.optionDescriptors ?? [],
      })),
    })),
  };
});

/**
 * Whether seats on this account can use the agent Chrome profile through the ChatGPT
 * extension. Only Codex seats can: the runtime is the ChatGPT app's Codex plugin.
 */
const chromeAbility = (driver: string): { readonly available: boolean; readonly note?: string } => {
  if (driver !== "codex")
    return {
      available: false,
      note: "Only Codex seats can use the ChatGPT browser runtime; give browser work to a Codex seat with chrome.available.",
    };
  const runtime = detectCodexChromeRuntime(process.env.CODEX_HOME);
  return runtime.available ? { available: true } : { available: false, note: runtime.reason };
};

const validateSelection = Effect.fn("Turnless.agentSelection")(function* (input: CreateRequest) {
  const accounts = yield* projectAccounts(input.projectId);
  const provider = accounts.find((entry) => entry.instanceId === input.modelSelection.instanceId);
  if (!provider)
    return yield* fail(
      "That account is not enabled and available for the target project. Use agent.catalog to choose an allowed account.",
    );
  const model = catalogModel(
    provider,
    input.modelSelection.model,
    input.modelSelection.options ?? [],
    "agent.catalog",
  );
  if (typeof model === "string") return yield* fail(model);
});

const createInput = (input: CreateRequest) => ({
  key: input.key,
  title: input.title,
  projectId: input.projectId,
  modelSelection: {
    instanceId: input.modelSelection.instanceId,
    model: input.modelSelection.model,
    ...(input.modelSelection.options?.length ? { options: input.modelSelection.options } : {}),
  },
  // A seat's kind is its roster role.
  role: input.role ?? input.seat?.kind ?? null,
  reportsTo: input.reportsTo,
  ...(input.brief === undefined ? {} : { brief: input.brief }),
  ...(input.seat === undefined ? {} : { seat: input.seat }),
  ...(input.ephemeral === true ? { ephemeral: true as const } : {}),
  ...(input.briefFinal === true ? { briefFinal: true as const } : {}),
});

// Dispatches the retained native command. The engine deduplicates the command
// ID, and the thread ID is deterministic, so an uncertain reply is reconciled
// against the projection and retried only with the identical command.
const dispatchCreate = Effect.fn("Turnless.agentCreateDispatch")(function* (
  operation: AgentOperation,
  input: ReturnType<typeof createInput>,
) {
  const query = yield* ProjectionSnapshotQuery;
  const threadId = ThreadId.make(operation.threadId);
  const existing = yield* query
    .getThreadShellById(threadId)
    .pipe(Effect.mapError(queryFailed("Could not read the new agent thread.")));
  if (Option.isSome(existing)) {
    if (existing.value.projectId !== operation.projectId)
      return yield* fail("Agent thread ID is already in use in another project.");
    return undefined;
  }
  const engine = yield* OrchestrationEngineService;
  const exit = yield* engine
    .dispatch({
      type: "thread.create",
      commandId: CommandId.make(operation.commandId),
      threadId,
      projectId: input.projectId,
      title: input.title,
      // A one-shot hire is an agent; every other hire is a character.
      kind: input.ephemeral === true ? "agent" : "character",
      modelSelection: input.modelSelection,
      runtimeMode: isRuntimeMode(operation.runtimeMode)
        ? operation.runtimeMode
        : "approval-required",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      branch: null,
      worktreePath: null,
      createdAt: operation.createdAt,
    })
    .pipe(Effect.exit);
  if (Exit.isSuccess(exit)) return exit.value.sequence;
  const after = yield* query
    .getThreadShellById(threadId)
    .pipe(Effect.mapError(queryFailed("Could not reconcile the new agent thread.")));
  if (Option.isSome(after) && after.value.projectId === operation.projectId) return undefined;
  return yield* new ProjectBoardFailure({
    code: "work_conflict",
    detail:
      "Agent creation was not confirmed. Retry the identical request with the same key; it resumes and never creates a second agent.",
    cause: exit.cause,
  });
});

const create = Effect.fn("Turnless.agentCreate")(function* (
  scope: ProjectBoardScope,
  request: CreateRequest,
) {
  const board = yield* ProjectBoardService;
  const input = createInput(request);
  const target = input.projectId;
  let operation = yield* board.roster(
    scope,
    (store, principal) => peekAgentCreate(store, principal, input),
    target,
    { readOnly: true },
  );
  // A preview never resumes or replays: it shows a new hire before it exists.
  if (request.preview === true && operation !== null)
    return yield* fail(
      "Agent preview: this key already belongs to a hire. Preview with a new key, or send the identical request without preview to resume that hire.",
    );
  if (operation?.result)
    return replayed(operation.result, yield* onboardingOf(scope, target, input.key));
  if (operation === null && (input.brief || input.seat)) {
    // Refuse an undeliverable brief before anything is created.
    yield* board.roster(scope, (store, principal) => assertBriefDeliverable(store, input), target, {
      readOnly: true,
    });
  }
  if (operation === null || operation.stage === "recorded") {
    // Account and model are rechecked until the native thread exists.
    yield* validateSelection(request);
    if (operation === null) {
      // The brief this hire would send, composed with every check a hire runs.
      // A preview returns it here and creates nothing; a hire refuses here too
      // if it could not be composed, before any thread exists.
      const company = yield* briefCompany(board, scope, target);
      const preview = yield* board.roster(
        scope,
        (store, principal) => previewAgentCreate(store, principal, input, { company }),
        target,
        { readOnly: true },
      );
      if (request.preview === true) return preview;
    }
    operation = yield* board.roster(
      scope,
      (store, principal) => recordAgentCreate(store, principal, input),
      target,
    );
  }
  if (operation.stage === "recorded") {
    const recorded = operation;
    const sequence = yield* dispatchCreate(recorded, input);
    operation = yield* board.roster(
      scope,
      (store, principal) =>
        advanceAgentOperation(
          store,
          principal,
          input.key,
          "created",
          sequence === undefined ? {} : { sequence },
        ),
      target,
    );
  }
  let agent: AgentView | undefined;
  // The brief to queue: a seat's stored welcome, or the hand-written brief.
  let brief = input.brief ?? null;
  if (operation.stage === "created" || operation.stage === "ready") {
    const current = operation;
    const company =
      current.stage === "created" && input.seat ? yield* briefCompany(board, scope, target) : "";
    const completed = yield* board.roster(
      scope,
      (store, principal) => completeAgentRoster(store, principal, input, current, { company }),
      target,
    );
    operation = completed.operation;
    agent = completed.agent;
    brief = completed.brief;
  }
  // Onboarding is the seat's first task, ahead of the hirer's brief. Ephemeral
  // workers do one task and leave, so they get none.
  const onboarding =
    agent && input.ephemeral !== true ? yield* queueOnboarding(scope, target, input.key) : null;
  const receipt = (result: unknown) =>
    onboarding && typeof result === "object" && result !== null
      ? { ...result, onboarding }
      : result;
  if (operation.result) return receipt(operation.result);
  if (brief && operation.stage === "ready" && agent) {
    const briefed = { ...input, brief };
    // The brief is an ordinary Board task, so it waits for idle-only admission.
    // Its ID and key are fixed by the operation: a retry cannot queue it twice.
    const ids = agentOperationIds("create", scope.invokingThreadId, input.key);
    const created = agent;
    const agentId = operation.threadId;
    const alreadyQueued = yield* board.roster(
      scope,
      (store, principal) => queuedAgentBrief(store, principal, briefed),
      target,
    );
    const queued = alreadyQueued
      ? ({ _tag: "Success" } as const)
      : yield* board
          .execute(scope, {
            command: "task.assign",
            key: ids.briefKey,
            id: ids.briefId,
            title: brief.title,
            body: brief.body,
            owner: operation.threadId,
            summary: "Complete the assigned onboarding brief.",
          })
          .pipe(Effect.result);
    if (queued._tag === "Failure") {
      const refusal = queued.failure;
      if (!briefRefusals.has(refusal.code))
        return yield* new ProjectBoardFailure({
          code: refusal.code,
          detail: `Agent ${agentId} was created and is ready, but its brief was not queued yet: ${refusal.detail} Retry the identical request with the same key to queue it.`,
          cause: refusal,
        });
      operation = yield* board.roster(
        scope,
        (store, principal) =>
          recordAgentBriefRefused(store, principal, briefed, created, refusal.detail),
        target,
      );
    } else
      operation = yield* board.roster(
        scope,
        (store, principal) => recordAgentBrief(store, principal, briefed, created, ids.briefId),
        target,
      );
  }
  if (operation.result) return receipt(operation.result);
  return yield* fail("Agent setup is incomplete. Retry the identical request with the same key.");
});

/**
 * The agent.archive path, also used by the delivery loop to retire ephemeral
 * workers as the agent that hired them.
 */
export const archiveAgent = Effect.fn("Turnless.agentArchive")(function* (
  scope: ProjectBoardScope,
  request: ArchiveRequest,
) {
  const board = yield* ProjectBoardService;
  const { name } = request;
  if (request.threadId === undefined && name === undefined)
    return yield* fail("agent.archive needs the character's name or threadId.");
  // Names and aliases become native IDs first, so a retry carries the same request.
  // A threadId is taken as given, so the Board's own refusals stay as they were.
  const { threadId, successor } = yield* board.roster(scope, (store, principal) => ({
    threadId: request.threadId ?? ThreadId.make(resolveArchiveMember(store, principal, name ?? "")),
    successor:
      request.successor === undefined
        ? undefined
        : resolveArchiveMember(store, principal, request.successor, { activeOnly: true }),
  }));
  const input = {
    key: request.key,
    threadId,
    ...(request.expectedVersion === undefined ? {} : { expectedVersion: request.expectedVersion }),
    ...(successor === undefined ? {} : { successor }),
  };
  const query = yield* ProjectionSnapshotQuery;
  const onBoard = Effect.fn("Turnless.agentArchivePreflight")(function* <A>(
    use: (store: BoardStore, principal: RosterPrincipal) => A,
  ) {
    const pending = query.hasOutstandingTurns
      ? yield* query
          .hasOutstandingTurns(threadId)
          .pipe(Effect.mapError(queryFailed("Could not verify outstanding agent turns.")))
      : false;
    return yield* board.roster(scope, (store, principal) =>
      use(store, {
        ...principal,
        // The roster boundary supplies full native shell facts, not tool input.
        archiveIdleState: (thread) =>
          pending ? "busy" : idleOnlyArchiveState(thread as OrchestrationThreadShell),
      }),
    );
  });
  let operation = yield* onBoard((store, principal) => recordAgentArchive(store, principal, input));
  if (operation.result) return replayed(operation.result);
  if (operation.stage === "recorded") {
    const recorded = operation;
    operation = yield* onBoard((store, principal) =>
      archiveAgentRoster(store, principal, input, recorded),
    );
  }
  const current = operation;
  const { archived } = yield* onBoard((store, principal) =>
    prepareAgentArchiveDispatch(store, principal, input, current),
  );
  if (!archived) {
    const engine = yield* OrchestrationEngineService;
    const exit = yield* engine
      .dispatch({
        type: "thread.archive",
        commandId: CommandId.make(current.commandId),
        threadId: threadId,
        requireIdle: true,
        expectedProjectId: current.projectId as ProjectId,
      })
      .pipe(Effect.exit);
    if (Exit.isFailure(exit)) {
      const refused = exit.cause.reasons
        .filter(Cause.isFailReason)
        .map((reason) => reason.error)
        .find(Schema.is(OrchestrationThreadNotIdleError));
      // Archived threads leave the active shell; reconcile against the archive list.
      const archivedThreads = yield* query
        .getArchivedShellSnapshot()
        .pipe(Effect.mapError(queryFailed("Could not reconcile the agent archive.")));
      if (!archivedThreads.threads.some((thread) => thread.id === threadId))
        return yield* new ProjectBoardFailure({
          code: "work_conflict",
          detail: `Agent archive was not confirmed${refused?.noWrite ? `: ${refused.reason} (no write)` : ""}. The roster already blocks new work; retry the identical request with the same key when idle.`,
          cause: exit.cause,
        });
    }
  }
  operation = yield* onBoard((store, principal) =>
    finishAgentArchive(store, principal, input, current),
  );
  return operation.result;
});

/** Hiring and archiving for the `turnless` tool (roster administrators and owners). */
export const agentLifecycle = Effect.fn("Turnless.agentLifecycle")(function* (
  scope: ProjectBoardScope,
  input: Request | UnarchiveRequest,
) {
  if (input.command === "agent.catalog") return yield* catalog(scope, input.projectId);
  if (input.command === "agent.create") return yield* create(scope, input);
  if (input.command === "agent.unarchive") return yield* unarchiveAgent(scope, input);
  return yield* archiveAgent(scope, input);
});

const unarchiveAgent = Effect.fn("Turnless.agentUnarchive")(function* (
  scope: ProjectBoardScope,
  request: UnarchiveRequest,
) {
  const board = yield* ProjectBoardService;
  const input = {
    key: request.key,
    threadId: request.threadId,
    expectedVersion: request.expectedVersion,
  };
  const operation = yield* board.roster(scope, (store, principal) =>
    recordAgentUnarchive(store, principal, input),
  );
  if (operation.result)
    return replayed(
      operation.result,
      yield* onboardingOf(scope, operation.projectId as ProjectId, input.key),
    );
  const { archived, archivedAt } = yield* board.roster(scope, (store, principal) =>
    prepareAgentUnarchiveDispatch(store, principal, input, operation),
  );
  if (archived) {
    const engine = yield* OrchestrationEngineService;
    const exit = yield* engine
      .dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make(operation.commandId),
        threadId: request.threadId,
      })
      .pipe(Effect.exit);
    if (Exit.isFailure(exit)) {
      const query = yield* ProjectionSnapshotQuery;
      const snapshot = yield* query
        .getShellSnapshot()
        .pipe(Effect.mapError(queryFailed("Could not reconcile the agent unarchive.")));
      if (
        !snapshot.threads.some(
          (thread) => thread.id === request.threadId && thread.archivedAt === null,
        )
      )
        return yield* new ProjectBoardFailure({
          code: "work_conflict",
          detail:
            "Agent unarchive was not confirmed. Retry the identical request with the same key.",
          cause: exit.cause,
        });
    }
  }
  const completed = yield* board.roster(scope, (store, principal) =>
    finishAgentUnarchive(store, principal, input, operation),
  );
  const target = completed.projectId as ProjectId;
  const onboarding = yield* queueOnboarding(scope, target, input.key, archivedAt);
  return typeof completed.result === "object" && completed.result !== null
    ? { ...completed.result, onboarding }
    : completed.result;
});
