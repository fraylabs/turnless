import { guardTurnStartEventModelSelection } from "../clientModelSelectionGuard.ts";
import { isSessionBusy } from "../IdleOnlyStart.ts";
import {
  type ChatAttachment,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  type HostPowerSnapshot,
  type ModelSelection,
  type OrchestrationEvent,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ProjectId,
  type OrchestrationSession,
  ThreadId,
  type ProviderSession,
  type RuntimeMode,
  type TurnId,
} from "@t3tools/contracts";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { isTemporaryWorktreeBranch, WORKTREE_BRANCH_PREFIX } from "@t3tools/shared/git";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { make as makeBoardView } from "../../board/BoardViewService.ts";
import { acceptDirectTree, directTree } from "../../coordination/DirectTree.ts";
import { conversationOf } from "../../coordination/ViewShown.ts";
import { historyTreeSeats } from "../../turnless/historyTree.ts";

import { HostPowerMonitor } from "../../background/HostPowerMonitor.ts";
import { resolveThreadWorkspaceCwd } from "../../checkpointing/Utils.ts";
import { increment, orchestrationEventsProcessedTotal } from "../../observability/Metrics.ts";
import {
  ProviderAdapterRequestError,
  ProviderAdapterValidationError,
  ProviderValidationError,
  ProviderWorkspaceMissingError,
  TurnlessToolUnavailableError,
} from "../../provider/Errors.ts";
import type { ProviderServiceError } from "../../provider/Errors.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import { ProviderAuthService } from "../../provider/Services/ProviderAuthService.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { ProviderRegistry } from "../../provider/Services/ProviderRegistry.ts";
import {
  CAPACITY_PROBE_BACKOFF_MS,
  capacityWaitKey,
  canRunModel,
  isPooledDriver,
  needsCapacityRefresh,
  projectPool,
  capacityProbeBackoffMs,
  selectPooledModel,
  type CapacityWait,
} from "../../provider/accountPool.ts";
import { accountCooldowns, pendingCapacityRequests } from "../../provider/capacityWait.ts";
import { reconcilePooledQuota } from "../../provider/pooledQuotaRecovery.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  isProjectProviderInstanceAllowed,
  resolveTurnProviderInstanceId,
} from "../ProjectProviderPolicy.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import {
  ProviderCommandReactor,
  type ProviderCommandReactorShape,
} from "../Services/ProviderCommandReactor.ts";
import { forkParked, ServerActivation } from "../../serverActivation.ts";
import { canReplaceThreadTitle, DEFAULT_THREAD_TITLE } from "../threadTitles.ts";
import {
  resolveSourceControlWriterModelSelection,
  ServerSettingsService,
} from "../../serverSettings.ts";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import { GitWorkflowService } from "../../git/GitWorkflowService.ts";
const isProviderAdapterRequestError = Schema.is(ProviderAdapterRequestError);
const isProviderAdapterValidationError = Schema.is(ProviderAdapterValidationError);
const isProviderWorkspaceMissingError = Schema.is(ProviderWorkspaceMissingError);
const isProviderValidationError = Schema.is(ProviderValidationError);
const isTurnlessToolUnavailableError = Schema.is(TurnlessToolUnavailableError);
const isProviderDriverKind = Schema.is(ProviderDriverKind);
const PROVIDER_SESSION_START_TIMEOUT_MS = 60_000;
const PROVIDER_SESSION_START_CLEANUP_TIMEOUT_MS = 5_000;
// A check that hangs gives way to the next one instead of ending them all.
const CAPACITY_PASS_LIMIT = "60 seconds";

type ProviderIntentEvent = Extract<
  OrchestrationEvent,
  {
    type:
      | "thread.meta-updated"
      | "thread.runtime-mode-set"
      | "thread.turn-start-requested"
      | "thread.turn-interrupt-requested"
      | "thread.approval-response-requested"
      | "thread.user-input-response-requested"
      | "thread.session-stop-requested"
      | "thread.settled";
  }
>;

/** What a provider failure activity records. See `ProviderFailureActivityPayload`. */
interface ProviderFailure {
  readonly detail: string;
  readonly code?: string;
  /** What the Turnless tool check saw before it refused the turn. */
  readonly readiness?: {
    readonly waitMs: number;
    readonly statusesSeen: ReadonlyArray<string>;
    readonly credentialAgeMs?: number;
    readonly toolListServedAgoMs?: number;
  };
}

function toNonEmptyProviderInput(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized && normalized.length > 0 ? normalized : undefined;
}

const isCompactCommandMessage = (message: ThreadTitleMessage): boolean =>
  message.role === "user" &&
  (message.attachments?.length ?? 0) === 0 &&
  message.text.trim().toLowerCase() === "/compact";
function mapProviderSessionStatusToOrchestrationStatus(
  status: "connecting" | "ready" | "running" | "error" | "closed",
): OrchestrationSession["status"] {
  switch (status) {
    case "connecting":
      return "starting";
    case "running":
      return "running";
    case "error":
      return "error";
    case "closed":
      return "stopped";
    case "ready":
    default:
      return "ready";
  }
}

const turnStartKeyForEvent = (event: ProviderIntentEvent): string =>
  event.commandId !== null ? `command:${event.commandId}` : `event:${event.eventId}`;

const isHostAsleep = (power: HostPowerSnapshot) =>
  power.stale || power.suspended || power.locked === "true";

const HANDLED_TURN_START_KEY_MAX = 10_000;
const HANDLED_TURN_START_KEY_TTL = Duration.minutes(30);
const DEFAULT_RUNTIME_MODE: RuntimeMode = "full-access";
const MAX_REGENERATION_ATTACHMENTS = 4;
const MAX_THREAD_TITLE_CONTEXT_CHARS = 8_000;
const MAX_FIRST_USER_TITLE_CONTEXT_CHARS = 2_000;
const THREAD_TITLE_CONTEXT_TRUNCATION_MARKER = "[Earlier content truncated]\n\n";
const FIRST_USER_CONTEXT_TRUNCATION_MARKER = "\n[First user message truncated]";

type ThreadTitleMessage = {
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
};

function formatThreadTitleSection(message: ThreadTitleMessage): string | undefined {
  if (message.role === "system") {
    return undefined;
  }
  const text = assistantCitationsToPlainText(message.text).trim();
  const attachmentSummary = (message.attachments ?? [])
    .map((attachment) => attachment.name)
    .join(", ");
  const contents = [
    ...(text.length > 0 ? [text] : []),
    ...(attachmentSummary.length > 0 ? [`[Attachments: ${attachmentSummary}]`] : []),
  ].join("\n");
  return contents.length > 0 ? `${message.role.toUpperCase()}:\n${contents}` : undefined;
}

function limitFirstUserSection(section: string): string {
  if (section.length <= MAX_FIRST_USER_TITLE_CONTEXT_CHARS) {
    return section;
  }
  return `${section.slice(
    0,
    MAX_FIRST_USER_TITLE_CONTEXT_CHARS - FIRST_USER_CONTEXT_TRUNCATION_MARKER.length,
  )}${FIRST_USER_CONTEXT_TRUNCATION_MARKER}`;
}

function collectRecentThreadTitleContext(
  messages: ReadonlyArray<ThreadTitleMessage>,
  maxChars: number,
): {
  readonly context: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly truncated: boolean;
} {
  let context = "";
  let truncated = false;
  const retainedAttachments: Array<ChatAttachment> = [];

  for (const message of messages.toReversed()) {
    const section = formatThreadTitleSection(message);
    if (section === undefined) {
      continue;
    }

    const separator = context.length > 0 ? "\n\n" : "";
    const available = maxChars - context.length - separator.length;
    if (section.length > available) {
      if (available > 0) {
        context = `${section.slice(-available)}${separator}${context}`;
        retainedAttachments.unshift(...(message.attachments ?? []));
      }
      truncated = true;
      break;
    }
    context = `${section}${separator}${context}`;
    retainedAttachments.unshift(...(message.attachments ?? []));
  }

  return { context, attachments: retainedAttachments, truncated };
}

function formatThreadTitleContext(messages: ReadonlyArray<ThreadTitleMessage>): {
  readonly message: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
} {
  const recent = collectRecentThreadTitleContext(messages, MAX_THREAD_TITLE_CONTEXT_CHARS);
  if (!recent.truncated) {
    return {
      message: recent.context,
      attachments: recent.attachments.slice(-MAX_REGENERATION_ATTACHMENTS),
    };
  }

  const firstUserMessage = messages.find(
    (message) => message.role === "user" && formatThreadTitleSection(message),
  );
  const firstUserSection = firstUserMessage
    ? formatThreadTitleSection(firstUserMessage)
    : undefined;
  if (!firstUserMessage || !firstUserSection) {
    return {
      message: `${THREAD_TITLE_CONTEXT_TRUNCATION_MARKER}${recent.context}`,
      attachments: recent.attachments.slice(-MAX_REGENERATION_ATTACHMENTS),
    };
  }

  const pinnedSection = limitFirstUserSection(firstUserSection);
  const recentContextBudget =
    MAX_THREAD_TITLE_CONTEXT_CHARS -
    pinnedSection.length -
    "\n\n".length -
    THREAD_TITLE_CONTEXT_TRUNCATION_MARKER.length;
  const retainedRecent = collectRecentThreadTitleContext(messages, recentContextBudget);
  const pinnedAttachment = firstUserMessage.attachments?.[0];
  const recentAttachments = retainedRecent.attachments.filter(
    (attachment) => attachment.id !== pinnedAttachment?.id,
  );

  return {
    message: `${pinnedSection}\n\n${THREAD_TITLE_CONTEXT_TRUNCATION_MARKER}${retainedRecent.context}`,
    attachments: [
      ...(pinnedAttachment ? [pinnedAttachment] : []),
      ...recentAttachments.slice(
        -(MAX_REGENERATION_ATTACHMENTS - (pinnedAttachment === undefined ? 0 : 1)),
      ),
    ],
  };
}

function providerErrorLabel(value: string | undefined): string {
  const normalized = value?.trim();
  return normalized && normalized.length > 0 ? normalized : "unknown";
}

export function providerErrorLabelFromInstanceHint(input: {
  readonly instanceId?: string | undefined;
  readonly modelSelectionInstanceId?: string | undefined;
  readonly sessionProvider?: string | undefined;
}): string {
  return providerErrorLabel(
    input.instanceId ?? input.modelSelectionInstanceId ?? input.sessionProvider,
  );
}

function findProviderAdapterRequestError(
  cause: Cause.Cause<ProviderServiceError>,
): ProviderAdapterRequestError | undefined {
  const failReason = cause.reasons.find(Cause.isFailReason);
  return isProviderAdapterRequestError(failReason?.error) ? failReason.error : undefined;
}

function isUnknownPendingApprovalRequestError(cause: Cause.Cause<ProviderServiceError>): boolean {
  const error = findProviderAdapterRequestError(cause);
  if (error) {
    const detail = error.detail.toLowerCase();
    return (
      detail.includes("unknown pending approval request") ||
      detail.includes("unknown pending permission request") ||
      detail.includes("unknown pending codex approval request")
    );
  }
  const message = Cause.pretty(cause).toLowerCase();
  return (
    message.includes("unknown pending approval request") ||
    message.includes("unknown pending permission request") ||
    message.includes("unknown pending codex approval request")
  );
}

function isUnknownPendingUserInputRequestError(cause: Cause.Cause<ProviderServiceError>): boolean {
  const error = findProviderAdapterRequestError(cause);
  if (error) {
    const detail = error.detail.toLowerCase();
    return (
      detail.includes("unknown pending user-input request") ||
      detail.includes("unknown pending user input request") ||
      detail.includes("unknown pending codex user input request")
    );
  }
  const message = Cause.pretty(cause).toLowerCase();
  return (
    message.includes("unknown pending user-input request") ||
    message.includes("unknown pending user input request") ||
    message.includes("unknown pending codex user input request")
  );
}

function stalePendingRequestDetail(
  requestKind: "approval" | "user-input",
  requestId: string,
): string {
  return `Stale pending ${requestKind} request: ${requestId}. Provider callback state does not survive app restarts or recovered sessions. Restart the turn to continue.`;
}

function buildGeneratedWorktreeBranchName(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/^refs\/heads\//, "")
    .replace(/['"`]/g, "");

  const withoutPrefix = normalized.startsWith(`${WORKTREE_BRANCH_PREFIX}/`)
    ? normalized.slice(`${WORKTREE_BRANCH_PREFIX}/`.length)
    : normalized;

  const branchFragment = withoutPrefix
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/-+/g, "-")
    .replace(/^[./_-]+|[./_-]+$/g, "")
    .slice(0, 64)
    .replace(/[./_-]+$/g, "");

  const safeFragment = branchFragment.length > 0 ? branchFragment : "update";
  return `${WORKTREE_BRANCH_PREFIX}/${safeFragment}`;
}

const make = Effect.gen(function* () {
  const crypto = yield* Crypto.Crypto;
  const environment = yield* HostProcessEnvironment;
  const sql = yield* SqlClient.SqlClient;
  const boardView = yield* makeBoardView(environment.TURNLESS_EXPERIMENT_ROOT);
  const orchestrationEngine = yield* OrchestrationEngineService;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const providerAuthService = yield* ProviderAuthService;
  const providerService = yield* ProviderService;
  const providerRegistry = yield* ProviderRegistry;
  const gitWorkflow = yield* GitWorkflowService;
  const fileSystem = yield* FileSystem.FileSystem;
  const vcsStatusBroadcaster = yield* VcsStatusBroadcaster;
  const textGeneration = yield* TextGeneration;
  const serverSettingsService = yield* ServerSettingsService;
  const hostPowerMonitor = yield* HostPowerMonitor;
  const serverCommandId = (tag: string) =>
    crypto.randomUUIDv4.pipe(Effect.map((uuid) => CommandId.make(`server:${tag}:${uuid}`)));
  const serverEventId = () => crypto.randomUUIDv4.pipe(Effect.map(EventId.make));
  const handledTurnStartKeys = yield* Cache.make<string, true>({
    capacity: HANDLED_TURN_START_KEY_MAX,
    timeToLive: HANDLED_TURN_START_KEY_TTL,
    lookup: () => Effect.succeed(true),
  });
  const parkedMaintenanceEvents = new Set<string>();
  const awaitAdmission = orchestrationEngine.awaitAdmissionsOpen ?? Effect.void;

  const hasHandledTurnStartRecently = (key: string) =>
    Cache.getOption(handledTurnStartKeys, key).pipe(
      Effect.flatMap((cached) =>
        Cache.set(handledTurnStartKeys, key, true).pipe(Effect.as(Option.isSome(cached))),
      ),
    );

  const threadModelSelections = new Map<string, ModelSelection>();
  const compactingThreadIds = new Set<ThreadId>();
  const stoppingThreadIds = new Set<ThreadId>();
  const capacityWatchdogWake = yield* Queue.sliding<void>(1);
  const refreshingCapacityInstances = new Set<ProviderInstanceId>();
  const refreshCapacityInstance = Effect.fn("ProviderCommandReactor.refreshAccountCapacity")(
    function* (instanceId: ProviderInstanceId) {
      if (refreshingCapacityInstances.has(instanceId)) return;
      refreshingCapacityInstances.add(instanceId);
      yield* providerRegistry.refreshInstance(instanceId).pipe(
        // Sleep can suspend the provider's network request much longer than
        // its apparent deadline. Bound the held-start probe so one delayed
        // request cannot suppress all later wake/retry checks for this account.
        // Claude's CLI health check, initialization and usage request have
        // sequential deadlines (4s + 25s + 60s). Allow those to finish and
        // publish their result, while still bounding a sleep-delayed probe.
        Effect.timeoutOption("120 seconds"),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.logWarning("account capacity refresh timed out", { instanceId }),
            onSome: () => Effect.void,
          }),
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("account capacity refresh failed", {
                instanceId,
                cause: Cause.pretty(cause),
              }),
        ),
        Effect.ensuring(
          Effect.sync(() => refreshingCapacityInstances.delete(instanceId)).pipe(
            Effect.andThen(Queue.offer(capacityWatchdogWake, undefined)),
          ),
        ),
      );
    },
  );

  // Turns held for account capacity, and quota recoveries, by request: the
  // accounts admission needs probed and the next known reset. The capacity
  // watchdog probes those accounts until the hold clears.
  const capacityHolds = new Map<
    string,
    Pick<CapacityWait, "reason" | "accounts" | "nextCheckAt">
  >();
  // Per account: probes made for current holds, and when the next may run.
  const capacityProbeBackoff = new Map<
    ProviderInstanceId,
    { readonly attempts: number; readonly nextProbeAt: number }
  >();
  const unresolvedCapacityBackoff = new Map<
    string,
    { readonly attempts: number; readonly nextProbeAt: number }
  >();
  const holdForCapacity = (
    key: string,
    wait: Pick<CapacityWait, "reason" | "accounts" | "nextCheckAt">,
  ) =>
    Effect.gen(function* () {
      if (!capacityHolds.has(key)) {
        // A new hold checks its accounts now, whatever their backoff. A probe
        // already running is that check: admission runs again when it ends.
        for (const id of wait.accounts) {
          const backoff = capacityProbeBackoff.get(id);
          if (backoff && !refreshingCapacityInstances.has(id))
            capacityProbeBackoff.set(id, { ...backoff, nextProbeAt: 0 });
        }
      }
      capacityHolds.set(key, {
        reason: wait.reason,
        accounts: wait.accounts,
        nextCheckAt: wait.nextCheckAt,
      });
      yield* Queue.offer(capacityWatchdogWake, undefined);
    });

  const appendProviderFailureActivity = (input: {
    readonly threadId: ThreadId;
    readonly kind:
      | "provider.turn.start.failed"
      | "provider.turn.interrupt.failed"
      | "provider.approval.respond.failed"
      | "provider.user-input.respond.failed"
      | "provider.session.stop.failed";
    readonly summary: string;
    readonly failure: ProviderFailure;
    readonly turnId: TurnId | null;
    readonly createdAt: string;
    readonly requestId?: string;
    readonly safeToRetry?: true;
    readonly toolReadinessBlocked?: true;
  }) =>
    Effect.all({
      commandId: serverCommandId("provider-failure-activity"),
      eventId: serverEventId(),
    }).pipe(
      Effect.flatMap(({ commandId, eventId }) =>
        orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId,
          threadId: input.threadId,
          activity: {
            id: eventId,
            tone: "error",
            kind: input.kind,
            summary: input.summary,
            payload: {
              detail: input.failure.detail,
              ...(input.failure.code ? { code: input.failure.code } : {}),
              ...(input.failure.readiness ? { readiness: input.failure.readiness } : {}),
              ...(input.requestId ? { requestId: input.requestId } : {}),
              ...(input.safeToRetry ? { safeToRetry: true } : {}),
              ...(input.toolReadinessBlocked ? { toolReadinessBlocked: true } : {}),
            },
            turnId: input.turnId,
            createdAt: input.createdAt,
          },
          createdAt: input.createdAt,
        }),
      ),
    );

  const appendApprovalResolvedActivity = (input: {
    readonly threadId: ThreadId;
    readonly requestId: string;
    readonly decision: "accept" | "acceptForSession" | "acceptAlways" | "decline" | "cancel";
    readonly createdAt: string;
  }) =>
    Effect.all({
      commandId: serverCommandId("approval-resolved-activity"),
      eventId: serverEventId(),
    }).pipe(
      Effect.flatMap(({ commandId, eventId }) =>
        orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId,
          threadId: input.threadId,
          activity: {
            id: eventId,
            tone: "approval",
            kind: "approval.resolved",
            summary: "Approval resolved",
            payload: {
              requestId: input.requestId,
              decision: input.decision,
            },
            turnId: null,
            createdAt: input.createdAt,
          },
          createdAt: input.createdAt,
        }),
      ),
    );

  // `detail` stays the raw text delivery compares; `code` names the failure for
  // people-facing copy. Stack traces go to the log, never into the thread.
  const describeFailure = (cause: Cause.Cause<unknown>): Effect.Effect<ProviderFailure> => {
    const error = cause.reasons.find(Cause.isFailReason)?.error;
    if (isTurnlessToolUnavailableError(error)) {
      const { code, waitMs, statusesSeen, credentialAgeMs, toolListServedAgoMs } = error;
      return Effect.succeed({
        detail: code,
        code,
        readiness: {
          waitMs,
          statusesSeen,
          ...(credentialAgeMs !== undefined ? { credentialAgeMs } : {}),
          ...(toolListServedAgoMs !== undefined ? { toolListServedAgoMs } : {}),
        },
      });
    }
    const code =
      Predicate.hasProperty(error, "_tag") && typeof error._tag === "string"
        ? { code: error._tag }
        : {};
    if (isProviderAdapterRequestError(error))
      return Effect.succeed({ detail: error.detail, ...code });
    if (isProviderAdapterValidationError(error) || isProviderValidationError(error))
      return Effect.succeed({ detail: error.issue, ...code });
    if (isProviderWorkspaceMissingError(error))
      return Effect.succeed({ detail: error.message, ...code });
    const squashed = Cause.squash(cause);
    return Effect.logWarning("provider command failed", { cause: Cause.pretty(cause) }).pipe(
      Effect.as({
        detail: squashed instanceof Error ? squashed.message : String(squashed),
        ...code,
      }),
    );
  };

  const setThreadSession = (input: {
    readonly threadId: ThreadId;
    readonly session: OrchestrationSession;
    readonly createdAt: string;
  }) =>
    serverCommandId("provider-session-set").pipe(
      Effect.flatMap((commandId) =>
        orchestrationEngine.dispatch({
          type: "thread.session.set",
          commandId,
          threadId: input.threadId,
          session: input.session,
          createdAt: input.createdAt,
        }),
      ),
    );

  const setThreadSessionErrorOnTurnStartFailure = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly detail: string;
    readonly createdAt: string;
  }) {
    const thread = yield* resolveThreadShell(input.threadId);
    if (!thread) {
      return;
    }
    const session = thread.session;
    // A send that fails to start (say the account-switch guard, while the earlier turn
    // still runs) must not end that live turn: an error session would settle it as error,
    // and input steered into it afterwards was then never recorded as settling.
    if (session?.status === "running" && session.activeTurnId !== null) return;
    yield* setThreadSession({
      threadId: input.threadId,
      session: {
        ...(session ?? {
          threadId: input.threadId,
          providerName: null,
          providerInstanceId: thread.modelSelection.instanceId,
          runtimeMode: thread.runtimeMode,
        }),
        status: session?.status === "stopped" ? "stopped" : "error",
        activeTurnId: null,
        lastError: input.detail,
        updatedAt: input.createdAt,
      },
      createdAt: input.createdAt,
    });
  });

  const restoreCompaction = Effect.fnUntraced(function* (threadId: ThreadId, fromRunning = false) {
    if (stoppingThreadIds.has(threadId)) {
      compactingThreadIds.delete(threadId);
      return;
    }
    const thread = yield* resolveThreadShell(threadId);
    if (!thread?.session) return;
    if (
      thread.session.status !== "starting" &&
      thread.session.status !== "ready" &&
      (!fromRunning || thread.session.status !== "running")
    )
      return;
    const completedAt = DateTime.formatIso(yield* DateTime.now);
    if (stoppingThreadIds.has(threadId)) {
      compactingThreadIds.delete(threadId);
      return;
    }
    yield* setThreadSession({
      threadId,
      session: {
        ...thread.session,
        status: "ready",
        activeTurnId: null,
        lastError: null,
        updatedAt: completedAt,
      },
      createdAt: completedAt,
    });
  });

  const resolveProject = Effect.fnUntraced(function* (projectId: ProjectId) {
    return yield* projectionSnapshotQuery
      .getProjectShellById(projectId)
      .pipe(Effect.map(Option.getOrUndefined));
  });

  /**
   * Recreates a thread's worktree from its branch when the directory has
   * disappeared. Provider sessions resume into the persisted cwd, so a missing
   * worktree makes every later turn fail as a bogus "session not found".
   * Best-effort: on failure the turn proceeds and reports the real error.
   */
  const ensureThreadWorktree = Effect.fnUntraced(function* (thread: {
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly branch: string | null;
    readonly worktreePath: string | null;
  }) {
    const { worktreePath, branch } = thread;
    if (!worktreePath || !branch) {
      return;
    }
    const exists = yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => true));
    if (exists) {
      return;
    }
    const project = yield* resolveProject(thread.projectId);
    if (!project) {
      return;
    }
    const cwd = project.workspaceRoot;
    yield* Effect.logWarning("provider command reactor recreating missing worktree", {
      threadId: thread.id,
      worktreePath,
      branch,
    });
    // A directory deleted without `git worktree remove` leaves an admin entry
    // that makes `git worktree add` refuse the path; prune clears it.
    yield* gitWorkflow.pruneWorktrees({ cwd }).pipe(
      Effect.andThen(gitWorkflow.createWorktree({ cwd, refName: branch, path: worktreePath })),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("provider command reactor failed to recreate worktree", {
              threadId: thread.id,
              worktreePath,
              cause: Cause.pretty(cause),
            }),
      ),
    );
  });

  const resolveThreadShell = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* projectionSnapshotQuery
      .getThreadShellById(threadId)
      .pipe(Effect.map(Option.getOrUndefined));
  });

  const resolveThreadDetail = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* projectionSnapshotQuery
      .getThreadDetailById(threadId, { activityKinds: [] })
      .pipe(Effect.map(Option.getOrUndefined));
  });

  const rejectStartedThreadModelChangeIfRequired = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly currentModelSelection: ModelSelection;
    readonly requestedModelSelection: ModelSelection | undefined;
  }) {
    const requestedModelSelection = input.requestedModelSelection;
    if (
      requestedModelSelection === undefined ||
      (input.currentModelSelection.instanceId === requestedModelSelection.instanceId &&
        input.currentModelSelection.model === requestedModelSelection.model)
    ) {
      return;
    }
    const providers = yield* providerRegistry.getProviders;
    const requiresNewThread =
      providers.find((snapshot) => snapshot.instanceId === input.currentModelSelection.instanceId)
        ?.requiresNewThreadForModelChange === true ||
      providers.find((snapshot) => snapshot.instanceId === requestedModelSelection.instanceId)
        ?.requiresNewThreadForModelChange === true;
    if (!requiresNewThread) {
      return;
    }
    return yield* new ProviderAdapterRequestError({
      provider: providerErrorLabelFromInstanceHint({
        instanceId: String(requestedModelSelection.instanceId),
        modelSelectionInstanceId: String(input.currentModelSelection.instanceId),
      }),
      method: "thread.turn.start",
      detail: `Thread '${input.threadId}' cannot switch models after the conversation has started. Start a new thread to use '${requestedModelSelection.model}'.`,
    });
  });

  const ensureSessionForThread = Effect.fn("ensureSessionForThread")(function* (
    threadId: ThreadId,
    createdAt: string,
    options?: {
      readonly modelSelection?: ModelSelection;
      readonly pendingTurnStart?: boolean;
    },
  ) {
    const thread = yield* resolveThreadShell(threadId);
    if (!thread) {
      return yield* Effect.die(new Error(`Thread '${threadId}' was not found in read model.`));
    }

    const desiredRuntimeMode = thread.runtimeMode;
    const requestedModelSelection = options?.modelSelection;
    const resolveActiveSession = (threadId: ThreadId) =>
      providerService
        .listSessions()
        .pipe(Effect.map((sessions) => sessions.find((session) => session.threadId === threadId)));

    const activeSession = yield* resolveActiveSession(threadId);
    const activeThreadSession =
      thread.session !== null && thread.session.status !== "stopped" && activeSession
        ? thread.session
        : null;
    if (
      activeThreadSession !== null &&
      activeSession !== undefined &&
      (activeThreadSession.providerInstanceId === undefined ||
        activeSession.providerInstanceId === undefined)
    ) {
      return yield* new ProviderAdapterRequestError({
        provider: providerErrorLabel(activeThreadSession.providerName ?? undefined),
        method: "thread.turn.start",
        detail: `Thread '${threadId}' has an active provider session without a provider instance id.`,
      });
    }
    const currentInstanceId =
      activeThreadSession !== null &&
      activeSession !== undefined &&
      activeSession.providerInstanceId !== undefined
        ? activeSession.providerInstanceId
        : (thread.session?.providerInstanceId ?? thread.modelSelection.instanceId);
    const desiredModelSelection = requestedModelSelection ?? thread.modelSelection;
    const desiredInstanceId = desiredModelSelection.instanceId;
    const admittedInstanceId =
      requestedModelSelection?.instanceId ??
      (activeThreadSession !== null ? currentInstanceId : desiredInstanceId);
    const policyProject = yield* resolveProject(thread.projectId);
    if (
      policyProject === undefined ||
      !isProjectProviderInstanceAllowed(policyProject, admittedInstanceId)
    ) {
      return yield* new ProviderAdapterRequestError({
        provider: providerErrorLabelFromInstanceHint({
          instanceId: String(admittedInstanceId),
        }),
        method: "thread.turn.start",
        detail:
          policyProject === undefined
            ? `Thread '${threadId}' references a missing project.`
            : `Provider instance '${admittedInstanceId}' is not allowed for this project.`,
      });
    }
    const currentInfo = yield* providerService.getInstanceInfo(currentInstanceId).pipe(
      Effect.mapError(
        () =>
          new ProviderAdapterRequestError({
            provider: providerErrorLabelFromInstanceHint({
              instanceId: String(currentInstanceId),
              modelSelectionInstanceId: String(thread.modelSelection.instanceId),
              sessionProvider: thread.session?.providerName ?? undefined,
            }),
            method: "thread.turn.start",
            detail: `Thread '${threadId}' references unknown provider instance '${currentInstanceId}'. The instance is not configured in this build.`,
          }),
      ),
    );
    const desiredInfo = yield* providerService.getInstanceInfo(desiredInstanceId).pipe(
      Effect.mapError(
        () =>
          new ProviderAdapterRequestError({
            provider: providerErrorLabelFromInstanceHint({
              instanceId: String(desiredModelSelection.instanceId),
            }),
            method: "thread.turn.start",
            detail: `Requested provider instance '${desiredInstanceId}' is not configured in this build.`,
          }),
      ),
    );
    const desiredDriverKind = desiredInfo.driverKind;
    if (!isProviderDriverKind(desiredDriverKind)) {
      return yield* new ProviderAdapterRequestError({
        provider: providerErrorLabel(String(desiredDriverKind)),
        method: "thread.turn.start",
        detail: `Requested provider instance '${desiredInstanceId}' uses unknown provider driver '${desiredDriverKind}'. The driver is not installed in this build.`,
      });
    }
    const preferredProvider: ProviderDriverKind = desiredDriverKind;
    if (thread.session !== null) {
      yield* rejectStartedThreadModelChangeIfRequired({
        threadId,
        currentModelSelection:
          activeSession?.model !== undefined
            ? {
                ...thread.modelSelection,
                instanceId: currentInstanceId,
                model: activeSession.model,
              }
            : thread.modelSelection,
        requestedModelSelection,
      });
    }
    if (
      thread.session !== null &&
      requestedModelSelection !== undefined &&
      requestedModelSelection.instanceId !== currentInstanceId
    ) {
      if (currentInfo.driverKind !== desiredInfo.driverKind) {
        return yield* new ProviderAdapterRequestError({
          provider: preferredProvider,
          method: "thread.turn.start",
          detail: `Thread '${threadId}' is bound to driver '${currentInfo.driverKind}' and cannot switch to '${desiredInfo.driverKind}'.`,
        });
      }
      if (
        currentInfo.continuationIdentity.continuationKey !==
        desiredInfo.continuationIdentity.continuationKey
      ) {
        return yield* new ProviderAdapterRequestError({
          provider: preferredProvider,
          method: "thread.turn.start",
          detail: `Thread '${threadId}' cannot switch from instance '${currentInstanceId}' to '${desiredInstanceId}' because their provider resume state is incompatible.`,
        });
      }
    }
    // Mark the start only once the switch is allowed: the next turn reads the
    // recorded account, so a refused switch must leave it unchanged.
    if (options?.pendingTurnStart === true && thread.session?.status !== "running") {
      yield* setThreadSession({
        threadId,
        session: {
          threadId,
          status: "starting",
          providerName: activeSession?.provider ?? preferredProvider,
          providerInstanceId: activeSession?.providerInstanceId ?? desiredInstanceId,
          runtimeMode: desiredRuntimeMode,
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      });
    }
    const project = yield* resolveProject(thread.projectId);
    const effectiveCwd = resolveThreadWorkspaceCwd({
      thread,
      projects: project ? [project] : [],
    });
    const refreshWorkspaceSnapshot = effectiveCwd
      ? providerRegistry
          .refreshWorkspaceSnapshot({ instanceId: desiredInstanceId, cwd: effectiveCwd })
          .pipe(Effect.forkDetach)
      : Effect.void;

    const startProviderSession = (input?: {
      readonly resumeCursor?: unknown;
      readonly provider?: ProviderDriverKind;
    }) => {
      const timeoutError = () =>
        new ProviderAdapterRequestError({
          provider: preferredProvider,
          method: "thread.turn.start",
          detail: `Provider session startup did not become ready within ${PROVIDER_SESSION_START_TIMEOUT_MS / 1_000} seconds.`,
        });
      return providerService
        .startSession(threadId, {
          threadId,
          ...(preferredProvider ? { provider: preferredProvider } : {}),
          providerInstanceId: desiredInstanceId,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          ...(thread.title ? { title: thread.title } : {}),
          modelSelection: desiredModelSelection,
          ...(input?.resumeCursor !== undefined ? { resumeCursor: input.resumeCursor } : {}),
          runtimeMode: desiredRuntimeMode,
        })
        .pipe(
          Effect.timeoutOption(PROVIDER_SESSION_START_TIMEOUT_MS),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                providerService
                  .stopSession({ threadId })
                  .pipe(
                    Effect.timeoutOption(PROVIDER_SESSION_START_CLEANUP_TIMEOUT_MS),
                    Effect.ignore,
                    Effect.andThen(Effect.fail(timeoutError())),
                  ),
              onSome: Effect.succeed,
            }),
          ),
          Effect.tap(() => refreshWorkspaceSnapshot),
        );
    };

    const bindSessionToThread = (session: ProviderSession) =>
      Effect.gen(function* () {
        if (session.providerInstanceId === undefined) {
          return yield* new ProviderAdapterRequestError({
            provider: providerErrorLabel(session.provider),
            method: "thread.turn.start",
            detail: `Provider session '${session.threadId}' started without a provider instance id.`,
          });
        }
        yield* setThreadSession({
          threadId,
          session: {
            threadId,
            status:
              options?.pendingTurnStart === true && session.status === "ready"
                ? "starting"
                : mapProviderSessionStatusToOrchestrationStatus(session.status),
            providerName: session.provider,
            providerInstanceId: session.providerInstanceId,
            runtimeMode: desiredRuntimeMode,
            // Provider turn ids are not orchestration turn ids.
            activeTurnId: null,
            lastError: session.lastError ?? null,
            updatedAt: session.updatedAt,
          },
          createdAt,
        });
      });

    const existingSessionThreadId =
      thread.session && thread.session.status !== "stopped" && activeSession ? thread.id : null;
    if (existingSessionThreadId) {
      const runtimeModeChanged = thread.runtimeMode !== thread.session?.runtimeMode;
      const cwdChanged = effectiveCwd !== activeSession?.cwd;
      const sessionModelSwitch = (yield* providerService.getCapabilities(desiredInstanceId))
        .sessionModelSwitch;
      const modelChanged =
        requestedModelSelection !== undefined &&
        requestedModelSelection.model !== activeSession?.model;
      const instanceChanged =
        requestedModelSelection !== undefined &&
        activeSession?.providerInstanceId !== requestedModelSelection.instanceId;
      const shouldRestartForModelChange = modelChanged && sessionModelSwitch === "unsupported";
      const previousModelSelection = threadModelSelections.get(threadId);
      const shouldRestartForModelSelectionChange =
        preferredProvider === "claudeAgent" &&
        requestedModelSelection !== undefined &&
        !Equal.equals(previousModelSelection, requestedModelSelection);

      if (
        !runtimeModeChanged &&
        !cwdChanged &&
        !instanceChanged &&
        !shouldRestartForModelChange &&
        !shouldRestartForModelSelectionChange
      ) {
        yield* refreshWorkspaceSnapshot;
        return existingSessionThreadId;
      }

      // An account (instance) switch cannot happen while the current session
      // has a turn in flight: ProviderService refuses it and every delivery
      // would retry the restart. Keep the work on the current session (it
      // steers or queues there like a same-account delivery); the switch
      // happens on the first start after the seat is idle.
      const sessionBusy =
        thread.session?.status === "running" ||
        activeSession?.status === "running" ||
        activeSession?.status === "connecting" ||
        activeSession?.activeTurnId !== undefined;
      if (instanceChanged && sessionBusy) {
        yield* Effect.logInfo("provider command reactor deferring account switch until idle", {
          threadId,
          currentInstanceId,
          desiredInstanceId,
        });
        yield* refreshWorkspaceSnapshot;
        return existingSessionThreadId;
      }

      const resumeCursor = shouldRestartForModelChange
        ? undefined
        : (activeSession?.resumeCursor ?? undefined);
      yield* Effect.logInfo("provider command reactor restarting provider session", {
        threadId,
        existingSessionThreadId,
        currentProvider: activeSession?.provider,
        currentInstanceId,
        desiredInstanceId,
        desiredProvider: desiredModelSelection.instanceId,
        currentRuntimeMode: thread.session?.runtimeMode,
        desiredRuntimeMode: thread.runtimeMode,
        runtimeModeChanged,
        previousCwd: activeSession?.cwd,
        desiredCwd: effectiveCwd,
        cwdChanged,
        modelChanged,
        instanceChanged,
        shouldRestartForModelChange,
        shouldRestartForModelSelectionChange,
        hasResumeCursor: resumeCursor !== undefined,
      });
      const restartedSession = yield* startProviderSession(
        resumeCursor !== undefined ? { resumeCursor } : undefined,
      );

      yield* Effect.logInfo("provider command reactor restarted provider session", {
        threadId,
        previousSessionId: existingSessionThreadId,
        restartedSessionThreadId: restartedSession.threadId,
        provider: restartedSession.provider,
        runtimeMode: restartedSession.runtimeMode,
        cwd: restartedSession.cwd,
      });
      yield* bindSessionToThread(restartedSession);
      return restartedSession.threadId;
    }

    const startedSession = yield* startProviderSession(undefined);
    yield* bindSessionToThread(startedSession);
    return startedSession.threadId;
  });

  const buildSendTurnRequestForThread = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly messageText: string;
    readonly attachments?: ReadonlyArray<ChatAttachment>;
    readonly modelSelection?: ModelSelection;
    readonly interactionMode?: "default" | "plan";
    readonly createdAt: string;
  }) {
    const thread = yield* resolveThreadShell(input.threadId);
    if (!thread) {
      return yield* Effect.die(
        new Error(`Thread '${input.threadId}' was not found in read model.`),
      );
    }
    yield* ensureSessionForThread(input.threadId, input.createdAt, {
      ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
      pendingTurnStart: true,
    });
    if (input.modelSelection !== undefined) {
      threadModelSelections.set(input.threadId, input.modelSelection);
    }
    const normalizedInput = toNonEmptyProviderInput(input.messageText);
    const normalizedAttachments = input.attachments ?? [];
    const activeSession = yield* providerService
      .listSessions()
      .pipe(
        Effect.map((sessions) => sessions.find((session) => session.threadId === input.threadId)),
      );
    const sessionModelSwitch =
      activeSession === undefined
        ? "in-session"
        : activeSession.providerInstanceId === undefined
          ? yield* new ProviderAdapterRequestError({
              provider: providerErrorLabel(activeSession.provider),
              method: "thread.turn.start",
              detail: `Active provider session '${activeSession.threadId}' is missing a provider instance id.`,
            })
          : (yield* providerService.getCapabilities(activeSession.providerInstanceId))
              .sessionModelSwitch;
    const requestedModelSelection =
      input.modelSelection ?? threadModelSelections.get(input.threadId) ?? thread.modelSelection;
    const modelForTurn =
      sessionModelSwitch === "unsupported" && input.modelSelection === undefined
        ? activeSession?.model !== undefined
          ? {
              ...requestedModelSelection,
              model: activeSession.model,
            }
          : requestedModelSelection
        : input.modelSelection;

    return {
      threadId: input.threadId,
      ...(normalizedInput ? { input: normalizedInput } : {}),
      ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
      ...(modelForTurn !== undefined ? { modelSelection: modelForTurn } : {}),
      ...(input.interactionMode !== undefined ? { interactionMode: input.interactionMode } : {}),
    };
  });

  const maybeGenerateAndRenameWorktreeBranchForFirstTurn = Effect.fn(
    "maybeGenerateAndRenameWorktreeBranchForFirstTurn",
  )(function* (input: {
    readonly threadId: ThreadId;
    readonly branch: string | null;
    readonly worktreePath: string | null;
    readonly messageText: string;
    readonly attachments?: ReadonlyArray<ChatAttachment>;
  }) {
    if (!input.branch || !input.worktreePath) {
      return;
    }
    if (!isTemporaryWorktreeBranch(input.branch)) {
      return;
    }

    const oldBranch = input.branch;
    const cwd = input.worktreePath;
    const attachments = input.attachments ?? [];
    yield* Effect.gen(function* () {
      const settings = yield* serverSettingsService.getSettings;
      const modelSelection =
        settings.sourceControlWriterModelSelection === null
          ? settings.textGenerationModelSelection
          : resolveSourceControlWriterModelSelection(
              settings,
              yield* providerRegistry.getProviders,
            );
      const thread = yield* resolveThreadShell(input.threadId);
      const project = thread ? yield* resolveProject(thread.projectId) : undefined;
      if (
        project === undefined ||
        !isProjectProviderInstanceAllowed(project, modelSelection.instanceId)
      ) {
        return;
      }

      const generated = yield* textGeneration.generateBranchName({
        cwd,
        message: input.messageText,
        ...(attachments.length > 0 ? { attachments } : {}),
        modelSelection,
      });
      if (!generated) return;

      const targetBranch = buildGeneratedWorktreeBranchName(generated.branch);
      if (targetBranch === oldBranch) return;

      const renamed = yield* gitWorkflow.renameBranch({ cwd, oldBranch, newBranch: targetBranch });
      yield* orchestrationEngine.dispatch({
        type: "thread.meta.update",
        commandId: yield* serverCommandId("worktree-branch-rename"),
        threadId: input.threadId,
        branch: renamed.branch,
        worktreePath: cwd,
      });
      yield* vcsStatusBroadcaster.refreshStatus(cwd).pipe(Effect.ignoreCause({ log: true }));
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider command reactor failed to generate or rename worktree branch", {
          threadId: input.threadId,
          cwd,
          oldBranch,
          cause: Cause.pretty(cause),
        }),
      ),
    );
  });

  const maybeGenerateThreadTitleForFirstTurn = Effect.fn("maybeGenerateThreadTitleForFirstTurn")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly cwd: string;
      readonly messageText: string;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly titleSeed?: string;
    }) {
      const attachments = input.attachments ?? [];
      yield* Effect.gen(function* () {
        const { textGenerationModelSelection: modelSelection } =
          yield* serverSettingsService.getSettings;
        const thread = yield* resolveThreadShell(input.threadId);
        const project = thread ? yield* resolveProject(thread.projectId) : undefined;
        if (
          project === undefined ||
          !isProjectProviderInstanceAllowed(project, modelSelection.instanceId)
        ) {
          return;
        }

        const generated = yield* textGeneration
          .generateThreadTitle({
            cwd: input.cwd,
            message: input.messageText,
            ...(attachments.length > 0 ? { attachments } : {}),
            modelSelection,
          })
          .pipe(
            Effect.retry({
              times: 2,
              schedule: Schedule.exponential("2 seconds"),
            }),
          );
        if (!generated) return;

        const latestThread = yield* resolveThreadShell(input.threadId);
        if (!latestThread) return;
        if (!canReplaceThreadTitle(latestThread.title, input.titleSeed)) {
          return;
        }

        yield* orchestrationEngine.dispatch({
          type: "thread.meta.update",
          commandId: yield* serverCommandId("thread-title-rename"),
          threadId: input.threadId,
          title: generated.title,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider command reactor failed to generate or rename thread title", {
            threadId: input.threadId,
            cwd: input.cwd,
            cause: Cause.pretty(cause),
          }),
        ),
      );
    },
  );

  const regenerateThreadTitle = Effect.fn("regenerateThreadTitle")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.meta-updated" }>,
    requestId: CommandId,
  ) {
    if (event.payload.regenerateTitle !== true) {
      return { _tag: "Superseded" } as const;
    }

    const thread = yield* resolveThreadDetail(event.payload.threadId);
    if (!thread || thread.titleRegeneration?.requestId !== requestId) {
      return { _tag: "Superseded" } as const;
    }

    const { message, attachments } = formatThreadTitleContext(thread.messages);
    if (message.length === 0) {
      return { _tag: "Completed", title: undefined } as const;
    }

    const previousTitle = event.payload.previousTitle ?? thread.title;
    if (thread.title !== previousTitle) {
      return { _tag: "Superseded" } as const;
    }
    const project = yield* resolveProject(thread.projectId);
    const cwd =
      resolveThreadWorkspaceCwd({
        thread,
        projects: project ? [project] : [],
      }) ?? process.cwd();
    const { textGenerationModelSelection: modelSelection } =
      yield* serverSettingsService.getSettings;
    if (
      project === undefined ||
      !isProjectProviderInstanceAllowed(project, modelSelection.instanceId)
    ) {
      return { _tag: "Completed", title: undefined } as const;
    }
    const generated = yield* textGeneration.generateThreadTitle({
      cwd,
      message,
      previousTitle,
      ...(attachments.length > 0 ? { attachments } : {}),
      modelSelection,
    });
    if (generated.title === DEFAULT_THREAD_TITLE || generated.title === previousTitle) {
      return { _tag: "Completed", title: undefined } as const;
    }

    const latestThread = yield* resolveThreadShell(event.payload.threadId);
    if (
      !latestThread ||
      latestThread.titleRegeneration?.requestId !== requestId ||
      latestThread.title !== previousTitle
    ) {
      return { _tag: "Superseded" } as const;
    }

    return { _tag: "Completed", title: generated.title } as const;
  });
  const dispatchThreadTitleRegenerationCompletion = Effect.fn(
    "dispatchThreadTitleRegenerationCompletion",
  )(function* (input: {
    readonly threadId: ThreadId;
    readonly requestId: CommandId;
    readonly title?: string;
  }) {
    yield* orchestrationEngine.dispatch({
      type: "thread.title.regeneration.complete",
      commandId: yield* serverCommandId("thread-title-regeneration-complete"),
      threadId: input.threadId,
      requestId: input.requestId,
      ...(input.title !== undefined ? { title: input.title } : {}),
    });
  });
  const findInterruptedThreadTitleRegenerations = Effect.fn(
    "findInterruptedThreadTitleRegenerations",
  )(function* () {
    const readModel = yield* projectionSnapshotQuery.getCommandReadModel();
    return readModel.threads.flatMap((thread) => {
      const requestId = thread.titleRegeneration?.requestId;
      return requestId === undefined ? [] : [{ threadId: thread.id, requestId }];
    });
  });
  const clearInterruptedThreadTitleRegenerations = Effect.fn(
    "clearInterruptedThreadTitleRegenerations",
  )(function* (
    interrupted: ReadonlyArray<{ readonly threadId: ThreadId; readonly requestId: CommandId }>,
  ) {
    yield* Effect.forEach(
      interrupted,
      ({ threadId, requestId }) => {
        return dispatchThreadTitleRegenerationCompletion({
          threadId,
          requestId,
        }).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) {
              return Effect.interrupt;
            }
            return Effect.logWarning(
              "provider command reactor failed to clear interrupted title regeneration",
              {
                threadId,
                cause: Cause.pretty(cause),
              },
            );
          }),
        );
      },
      { discard: true },
    );
  });
  const processThreadTitleRegenerationSafely = Effect.fn("processThreadTitleRegenerationSafely")(
    function* (event: Extract<ProviderIntentEvent, { type: "thread.meta-updated" }>) {
      if (event.payload.regenerateTitle !== true) {
        return;
      }

      const requestId = event.payload.titleRegeneration?.requestId ?? event.commandId;
      if (requestId === null) {
        return;
      }
      const result = yield* regenerateThreadTitle(event, requestId).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.failCause(cause);
          }
          return Effect.logWarning("provider command reactor failed to regenerate thread title", {
            threadId: event.payload.threadId,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as({ _tag: "Completed", title: undefined } as const));
        }),
      );
      if (result._tag === "Superseded") {
        return;
      }

      const completion = {
        threadId: event.payload.threadId,
        requestId,
        ...(result.title !== undefined ? { title: result.title } : {}),
      };
      yield* dispatchThreadTitleRegenerationCompletion(completion).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.failCause(cause);
          }
          return Effect.logWarning(
            "provider command reactor retrying title regeneration completion",
            {
              threadId: event.payload.threadId,
              cause: Cause.pretty(cause),
            },
          ).pipe(Effect.andThen(dispatchThreadTitleRegenerationCompletion(completion)));
        }),
      );
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.failCause(cause);
          }
          return Effect.logWarning(
            "provider command reactor failed to complete title regeneration",
            {
              threadId: event.payload.threadId,
              cause: Cause.pretty(cause),
            },
          );
        }),
      ),
  );
  const threadTitleRegenerationWorker = yield* makeDrainableWorker(
    processThreadTitleRegenerationSafely,
  );

  const processTurnStartRequested = Effect.fn("processTurnStartRequested")(function* (
    requestedEvent: Extract<ProviderIntentEvent, { type: "thread.turn-start-requested" }>,
    capacityResume = false,
  ) {
    let event = requestedEvent;
    const key = turnStartKeyForEvent(event);
    if (capacityResume) {
      const pending = yield* pendingCapacityRequests;
      if (!pending.some((row) => row.eventId === event.eventId)) return;
    } else if (yield* hasHandledTurnStartRecently(key)) {
      return;
    }

    const thread = yield* resolveThreadShell(event.payload.threadId);
    if (!thread) {
      return;
    }
    // Ordinary sends use the saved model, including replay and queue/capacity
    // resume. Validated quota recovery retains its explicitly targeted account.
    event = {
      ...event,
      payload: guardTurnStartEventModelSelection(event.payload, thread.modelSelection),
    };
    const turnStart = yield* projectionSnapshotQuery.getTurnStartMessage({
      threadId: thread.id,
      messageId: event.payload.messageId,
    });
    if (Option.isNone(turnStart) || turnStart.value.message.role !== "user") {
      yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.start.failed",
        summary: "Provider turn start failed",
        failure: {
          detail: `User message '${event.payload.messageId}' was not found for turn start request.`,
        },
        turnId: null,
        createdAt: event.payload.createdAt,
        requestId: event.payload.messageId,
      });
      return;
    }
    const { message, hasOtherUserMessages } = turnStart.value;
    const appendTurnStartFailure = (
      summary: string,
      failure: ProviderFailure,
      safeToRetry?: true,
      toolReadinessBlocked?: true,
    ) =>
      appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.start.failed",
        summary,
        failure,
        turnId: null,
        createdAt: event.payload.createdAt,
        requestId: event.payload.messageId,
        ...(safeToRetry ? { safeToRetry } : {}),
        ...(toolReadinessBlocked ? { toolReadinessBlocked } : {}),
      });

    const handleTurnStartFailure = (
      cause: Cause.Cause<unknown>,
      safeToRetry?: true,
      toolReadinessBlocked?: true,
    ) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.void;
      }
      return Effect.gen(function* () {
        const failure = yield* describeFailure(cause);
        yield* setThreadSessionErrorOnTurnStartFailure({
          threadId: event.payload.threadId,
          detail: failure.detail,
          createdAt: event.payload.createdAt,
        });
        yield* appendTurnStartFailure(
          "Provider turn start failed",
          failure,
          safeToRetry,
          toolReadinessBlocked,
        );
      });
    };

    const recoverTurnStartFailure = (cause: Cause.Cause<unknown>) =>
      handleTurnStartFailure(cause).pipe(
        Effect.catchCause((recoveryCause) =>
          Effect.logWarning("provider command reactor failed to recover turn start failure", {
            eventType: event.type,
            threadId: event.payload.threadId,
            cause: Cause.pretty(recoveryCause),
            originalCause: Cause.pretty(cause),
          }),
        ),
      );

    const project = yield* resolveProject(thread.projectId);
    const providerInstanceId = resolveTurnProviderInstanceId(
      thread,
      event.payload.modelSelection?.instanceId,
    );
    const canPool = project !== undefined && !isSessionBusy(thread.session);
    const providers = canPool ? yield* providerRegistry.getProviders : [];
    // The thread's last account holds its prompt cache: prefer it unless this turn
    // asks for another model.
    const lastAccount = thread.session?.providerInstanceId;
    const requestedModel = event.payload.modelSelection?.model;
    const lastTurn = thread.latestTurn;
    const lastUsedAt = lastTurn
      ? Date.parse(lastTurn.completedAt ?? lastTurn.startedAt ?? lastTurn.requestedAt)
      : NaN;
    const affinity =
      lastAccount !== undefined &&
      (requestedModel === undefined || requestedModel === thread.modelSelection.model)
        ? {
            preferredInstanceId: lastAccount,
            ...(Number.isFinite(lastUsedAt) ? { preferredUsedAt: lastUsedAt } : {}),
          }
        : {};
    let capacityCooldowns: ReadonlyMap<string, number> = new Map();
    let capacityThreshold = 100;
    const pooledChoice = canPool
      ? yield* Effect.gen(function* () {
          const [now, blockedUntil, settings] = yield* Effect.all(
            [DateTime.now, accountCooldowns, serverSettingsService.getSettings],
            { concurrency: 3 },
          );
          capacityCooldowns = blockedUntil;
          capacityThreshold = settings.codexSubscriptionPolicy.thresholdPercent;
          const choice = selectPooledModel({
            providers,
            selection: event.payload.modelSelection ?? thread.modelSelection,
            ...projectPool(project, settings),
            now: DateTime.toEpochMillis(now),
            hasHistory: hasOtherUserMessages || event.payload.quotaRecovery !== undefined,
            cwd: thread.worktreePath ?? project.workspaceRoot,
            ...affinity,
            blockedUntil,
            // Automatic quota recovery never resends to the account that refused it
            // until a later usage reading establishes capacity.
            ...(event.payload.quotaRecovery &&
            thread.latestTurn &&
            thread.session?.providerInstanceId
              ? {
                  rejected: {
                    instanceId: thread.session.providerInstanceId,
                    at: Date.parse(thread.latestTurn.completedAt ?? thread.latestTurn.requestedAt),
                  },
                }
              : {}),
          });
          yield* Effect.annotateCurrentSpan({
            "provider.thread_id": thread.id,
            "capacity.choice": choice.kind,
            ...(choice.kind === "waiting" ? { "capacity.reason": choice.reason } : {}),
            ...(choice.kind === "selected"
              ? { "provider.instance_id": choice.selection.instanceId }
              : {}),
          });
          return choice;
        }).pipe(Effect.withSpan("ProviderCommandReactor.selectAccountCapacity"))
      : undefined;
    const quotaSourceAllowed =
      event.payload.quotaRecovery === undefined ||
      (project !== undefined &&
        isProjectProviderInstanceAllowed(
          project,
          event.payload.quotaRecovery.sourceModelSelection.instanceId,
        ));
    if (
      project === undefined ||
      (!isProjectProviderInstanceAllowed(project, providerInstanceId) &&
        (!pooledChoice || pooledChoice.kind === "unmanaged")) ||
      !quotaSourceAllowed
    ) {
      yield* appendTurnStartFailure(
        "Provider turn start blocked",
        { detail: `Provider instance '${providerInstanceId}' is not allowed for this project.` },
        true,
      );
      return;
    }

    const authCommandHandled = yield* Effect.gen(function* () {
      if (!isProjectProviderInstanceAllowed(project, providerInstanceId)) return false;
      // Native account commands belong to the thread's existing provider session.
      const instanceId =
        thread.session?.providerInstanceId ??
        event.payload.modelSelection?.instanceId ??
        thread.modelSelection.instanceId;
      const handled = yield* providerAuthService.tryHandlePromptCommand({
        instanceId,
        text: message.text,
        hasAttachments: (message.attachments?.length ?? 0) > 0,
      });
      if (!handled) {
        return false;
      }

      const instanceInfo = yield* providerService.getInstanceInfo(instanceId);
      yield* setThreadSession({
        threadId: thread.id,
        session: {
          threadId: thread.id,
          status: "stopped",
          providerName: instanceInfo.driverKind,
          providerInstanceId: instanceId,
          runtimeMode: thread.runtimeMode,
          activeTurnId: null,
          lastError: null,
          updatedAt: event.payload.createdAt,
        },
        createdAt: event.payload.createdAt,
      });
      yield* orchestrationEngine.dispatch({
        type: "thread.activity.append",
        commandId: yield* serverCommandId("provider-sign-out"),
        threadId: thread.id,
        activity: {
          id: yield* serverEventId(),
          tone: "info",
          kind: "provider.auth.signed-out",
          summary: "Provider signed out",
          payload: { providerInstanceId: instanceId },
          turnId: null,
          createdAt: event.payload.createdAt,
        },
        createdAt: event.payload.createdAt,
      });
      return true;
    }).pipe(Effect.catchCause((cause) => recoverTurnStartFailure(cause).pipe(Effect.as(true))));
    if (authCommandHandled) {
      return;
    }

    let executionSelection = event.payload.modelSelection ?? thread.modelSelection;
    // Stamped when they happen: a claim after a long hold is not a claim at
    // request time.
    const capacityActivity = (
      kind: "waiting" | "claimed",
      key: string,
      summary: string,
      payload: Record<string, unknown>,
    ) =>
      DateTime.now.pipe(
        Effect.map(DateTime.formatIso),
        Effect.flatMap((createdAt) =>
          orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(`server:capacity-${kind}:${event.eventId}${key}`),
            threadId: event.payload.threadId,
            createdAt,
            activity: {
              id: EventId.make(`capacity-${kind}:${event.eventId}${key}`),
              kind: `provider.capacity.${kind}`,
              tone: "info",
              summary,
              turnId: null,
              createdAt,
              payload: { eventId: event.eventId, requestId: event.payload.messageId, ...payload },
            },
          }),
        ),
      );
    // The reset time rides in the payload for clients to localize.
    const capacityWaiting = (wait: CapacityWait) =>
      capacityActivity(
        "waiting",
        `:${capacityWaitKey(wait)}`,
        wait.reason === "capacity-unknown"
          ? "Choosing an account with capacity..."
          : wait.reason === "no-compatible-account"
            ? "No compatible account is available"
            : "Waiting for subscription quota",
        {
          reason: wait.reason,
          nextCheckAt: wait.nextCheckAt,
          ...(wait.blocker ? { blocker: wait.blocker } : {}),
        },
      );
    const capacityClaimed = (instanceId: ProviderInstanceId) =>
      Effect.sync(() => void capacityHolds.delete(event.eventId)).pipe(
        Effect.andThen(
          capacityActivity("claimed", "", "Account capacity selected", { instanceId }),
        ),
      );
    // Steering stays on the active session. Every idle send, including slash
    // prompts and quota recovery, must pass current capacity policy. Recovery
    // commands retain their receipt; only the compatible execution account changes.
    if (pooledChoice) {
      const choice = pooledChoice;
      if (choice.kind === "waiting") {
        yield* capacityWaiting(choice);
        // The capacity watchdog checks the accounts again until the hold clears.
        // Probes read account metadata only; they never start a model request.
        yield* holdForCapacity(event.eventId, choice);
        return;
      }
      if (capacityResume && choice.kind === "unmanaged") {
        const source = providers.find(
          (provider) => provider.instanceId === executionSelection.instanceId,
        );
        // Claude unsupported telemetry retains its existing unmanaged behavior;
        // Codex may be unmanaged only after explicit API-key authentication.
        // A missing or disabled account remains held.
        if (
          !source ||
          !isPooledDriver(source.driver) ||
          (source.driver === "codex"
            ? source.auth.type !== "apiKey"
            : source.usageLimits?.unavailable?.reason !== "unsupported") ||
          !canRunModel(source, executionSelection.model) ||
          !isProjectProviderInstanceAllowed(project, source.instanceId)
        )
          return;
        yield* capacityClaimed(source.instanceId);
      }
      if (choice.kind === "selected") {
        executionSelection = choice.selection;
        // Persist before any session/send side effect. A interrupted claim is
        // uncertain and requires receipt reconciliation, never automatic replay.
        yield* capacityClaimed(executionSelection.instanceId);
        const selected = providers.find(
          (provider) => provider.instanceId === executionSelection.instanceId,
        );
        const currentTime = DateTime.toEpochMillis(yield* DateTime.now);
        // Metadata refresh never blocks the send; concurrent starts share it.
        if (
          needsCapacityRefresh(
            selected,
            currentTime,
            capacityCooldowns.get(executionSelection.instanceId),
            capacityThreshold,
          )
        )
          yield* refreshCapacityInstance(executionSelection.instanceId).pipe(Effect.forkScoped);
      }
    }
    if (capacityResume && isSessionBusy(thread.session)) return;

    yield* ensureThreadWorktree(thread);

    const isCompactCommand = isCompactCommandMessage(message);
    if (!hasOtherUserMessages && !isCompactCommand) {
      const project = yield* resolveProject(thread.projectId);
      const generationCwd =
        resolveThreadWorkspaceCwd({
          thread,
          projects: project ? [project] : [],
        }) ?? process.cwd();
      const generationInput = {
        messageText: assistantCitationsToPlainText(message.text),
        ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
        ...(event.payload.titleSeed !== undefined ? { titleSeed: event.payload.titleSeed } : {}),
      };

      yield* maybeGenerateAndRenameWorktreeBranchForFirstTurn({
        threadId: event.payload.threadId,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
        ...generationInput,
      }).pipe(Effect.forkScoped);

      if (canReplaceThreadTitle(thread.title, event.payload.titleSeed)) {
        yield* maybeGenerateThreadTitleForFirstTurn({
          threadId: event.payload.threadId,
          cwd: generationCwd,
          ...generationInput,
        }).pipe(Effect.forkScoped);
      }
    }

    const compactionModelSelection =
      executionSelection.instanceId !== thread.modelSelection.instanceId ||
      event.payload.modelSelection !== undefined
        ? executionSelection
        : undefined;
    let compactionSessionEnsured = false;
    const handleCompactionFailure = (cause: Cause.Cause<unknown>) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.void;
      }
      if (!compactionSessionEnsured) {
        return Effect.gen(function* () {
          const failure = yield* describeFailure(cause);
          yield* setThreadSessionErrorOnTurnStartFailure({
            threadId: event.payload.threadId,
            detail: failure.detail,
            createdAt: event.payload.createdAt,
          });
          yield* appendTurnStartFailure("Context compaction failed", failure);
        });
      }
      return describeFailure(cause).pipe(
        Effect.flatMap((failure) => appendTurnStartFailure("Context compaction failed", failure)),
        Effect.ensuring(
          restoreCompaction(event.payload.threadId).pipe(
            Effect.catchCause((restoreCause) =>
              Effect.logWarning("failed to restore provider session after compaction failure", {
                threadId: event.payload.threadId,
                cause: Cause.pretty(restoreCause),
              }),
            ),
          ),
        ),
        Effect.asVoid,
      );
    };
    const recoverCompactionFailure = (cause: Cause.Cause<unknown>) =>
      handleCompactionFailure(cause).pipe(
        Effect.catchCause((recoveryCause) =>
          Effect.logWarning("provider command reactor failed to recover compaction failure", {
            eventType: event.type,
            threadId: event.payload.threadId,
            cause: Cause.pretty(recoveryCause),
            originalCause: Cause.pretty(cause),
          }),
        ),
      );
    if (isCompactCommand) {
      if (!hasOtherUserMessages) {
        return yield* appendTurnStartFailure("Context compaction failed", {
          detail: "Context compaction requires an existing conversation.",
        });
      }
      const latestThread = yield* resolveThreadShell(event.payload.threadId);
      if (
        compactingThreadIds.has(event.payload.threadId) ||
        latestThread?.session?.status === "starting" ||
        latestThread?.session?.status === "running"
      ) {
        yield* appendTurnStartFailure("Context compaction failed", {
          detail: "Context compaction is unavailable while a provider turn is running.",
        });
        return;
      }
      compactingThreadIds.add(event.payload.threadId);
      yield* Effect.gen(function* () {
        yield* awaitAdmission;
        yield* ensureSessionForThread(
          event.payload.threadId,
          event.payload.createdAt,
          compactionModelSelection !== undefined
            ? { modelSelection: compactionModelSelection, pendingTurnStart: true }
            : { pendingTurnStart: true },
        );
        compactionSessionEnsured = true;
        if (compactionModelSelection !== undefined) {
          threadModelSelections.set(event.payload.threadId, compactionModelSelection);
        }
        yield* providerService.compactThread(
          event.payload.threadId,
          compactionModelSelection,
          event.payload.messageId,
        );
      }).pipe(
        Effect.andThen(restoreCompaction(event.payload.threadId, true)),
        Effect.catchCause(recoverCompactionFailure),
        Effect.ensuring(Effect.sync(() => void compactingThreadIds.delete(event.payload.threadId))),
        Effect.forkScoped,
      );
      return;
    }
    if (compactingThreadIds.has(event.payload.threadId)) {
      return yield* appendTurnStartFailure("Provider turn start failed", {
        detail: "Wait for context compaction to finish before sending another message.",
      });
    }
    const sendTurnRequest = yield* buildSendTurnRequestForThread({
      threadId: event.payload.threadId,
      messageText: message.text,
      ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
      ...(executionSelection.instanceId !== thread.modelSelection.instanceId ||
      event.payload.modelSelection !== undefined
        ? { modelSelection: executionSelection }
        : {}),
      interactionMode: event.payload.interactionMode,
      createdAt: event.payload.createdAt,
    }).pipe(
      Effect.map(Option.some),
      Effect.catchCause((cause) =>
        handleTurnStartFailure(cause, true).pipe(Effect.as(Option.none())),
      ),
    );

    if (Option.isNone(sendTurnRequest)) {
      return;
    }

    yield* awaitAdmission;
    const root = environment.TURNLESS_EXPERIMENT_ROOT;
    const memory = root && !event.payload.requiresTurnlessTool && historyTreeSeats(root).has(thread.id)
      ? yield* Effect.gen(function* () {
          const [state] = yield* sql<{ compacted: string | null; cursor: string | null }>`
            SELECT (SELECT max(created_at) FROM projection_thread_activities
              WHERE thread_id=${thread.id} AND kind='context-compaction') AS compacted,
              (SELECT resume_cursor_json FROM provider_session_runtime
              WHERE thread_id=${thread.id}) AS cursor`;
          return yield* boardView.humanReadProject(thread.projectId, (store) =>
            directTree(store, root, thread.id, {
              conversation: conversationOf(state?.cursor),
              compacted: state?.compacted ?? "",
            }, Math.max(0, 110_000 - (sendTurnRequest.value.input?.length ?? 0))),
          );
        }).pipe(Effect.catchCause((cause) => Cause.hasInterrupts(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("Could not prepare direct history delivery", cause).pipe(Effect.as(undefined))))
      : undefined;
    const providerInput = memory
      ? { ...sendTurnRequest.value, input: memory.text + (sendTurnRequest.value.input ?? "") }
      : sendTurnRequest.value;
    yield* (
      event.payload.requiresTurnlessTool
        ? providerService.sendTurn(providerInput, { requiresTurnlessTool: true })
        : providerService.sendTurn(providerInput)
    ).pipe(
      Effect.tap(() => memory
        ? boardView.humanWrite(thread.projectId, (store) => acceptDirectTree(store, memory.note)).pipe(
            Effect.catchCause((cause) => Effect.logWarning("Could not record direct history delivery", cause)),
          )
        : Effect.void),
      Effect.tap((accepted) =>
        orchestrationEngine
          .dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(`server:provider-input-accepted:${event.eventId}`),
            threadId: event.payload.threadId,
            createdAt: event.payload.createdAt,
            activity: {
              id: EventId.make(`provider-input-accepted:${event.eventId}`),
              kind: "provider.turn.input.accepted",
              tone: "info",
              summary: "Provider accepted input",
              turnId: accepted.turnId,
              createdAt: event.payload.createdAt,
              payload: { requestId: event.payload.messageId },
            },
          })
          .pipe(
            // The provider already accepted: a receipt-write failure is unknown,
            // not permission to mark the send failed or replay it.
            Effect.catchCause((cause) =>
              Effect.logError("Could not persist provider input receipt", cause),
            ),
          ),
      ),
      Effect.asVoid,
      Effect.catchCause((cause) => {
        const failure = cause.reasons.find(Cause.isFailReason)?.error;
        if (event.payload.requiresTurnlessTool && isTurnlessToolUnavailableError(failure)) {
          return handleTurnStartFailure(cause, true, true);
        }
        return recoverTurnStartFailure(cause);
      }),
      Effect.forkScoped,
    );
  });

  const processTurnInterruptRequested = Effect.fn("processTurnInterruptRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.turn-interrupt-requested" }>,
  ) {
    const thread = yield* resolveThreadShell(event.payload.threadId);
    if (!thread) {
      return;
    }
    const session = thread.session;
    // A queued interrupt is a request for one exact turn, not permission to
    // stop whatever newer turn happens to occupy the thread when it is read.
    if (event.payload.turnId !== undefined && session?.activeTurnId !== event.payload.turnId) {
      return;
    }
    if (!session || session.status === "stopped") {
      return yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.interrupt.failed",
        summary: "Provider turn interrupt failed",
        failure: { detail: "No active provider session is bound to this thread." },
        turnId: event.payload.turnId ?? null,
        createdAt: event.payload.createdAt,
      });
    }

    const recoverInterruptFailure = (cause: Cause.Cause<unknown>) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.interrupt;
      }

      return Effect.gen(function* () {
        const failure = yield* describeFailure(cause);
        const latestThread = yield* resolveThreadShell(event.payload.threadId);
        const latestSession = latestThread?.session;
        if (
          !latestSession ||
          latestSession.status === "stopped" ||
          latestSession.status === "ready" ||
          (event.payload.turnId !== undefined &&
            latestSession.activeTurnId !== event.payload.turnId)
        ) {
          return;
        }

        yield* providerService.stopSession({ threadId: event.payload.threadId }).pipe(
          Effect.catchCause((stopCause) => {
            if (Cause.hasInterruptsOnly(stopCause)) {
              return Effect.interrupt;
            }
            return Effect.logWarning(
              "provider command reactor failed to stop session after interrupt failure",
              {
                threadId: event.payload.threadId,
                cause: Cause.pretty(stopCause),
                originalCause: Cause.pretty(cause),
              },
            );
          }),
        );
        const stoppedThread = yield* resolveThreadShell(event.payload.threadId);
        const stoppedSession = stoppedThread?.session;
        if (
          !stoppedSession ||
          stoppedSession.status === "stopped" ||
          stoppedSession.status === "ready" ||
          (event.payload.turnId !== undefined &&
            stoppedSession.activeTurnId !== event.payload.turnId)
        ) {
          return;
        }

        yield* setThreadSession({
          threadId: event.payload.threadId,
          session: {
            ...stoppedSession,
            status: "stopped",
            activeTurnId: null,
            lastError: failure.detail,
            updatedAt: event.payload.createdAt,
          },
          createdAt: event.payload.createdAt,
        });
        yield* appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.turn.interrupt.failed",
          summary: "Provider turn interrupt failed",
          failure,
          turnId: event.payload.turnId ?? null,
          createdAt: event.payload.createdAt,
        });
      });
    };

    // Orchestration turn ids are not provider turn ids, so interrupt by session.
    yield* providerService
      .interruptTurn({ threadId: event.payload.threadId })
      .pipe(Effect.catchCause(recoverInterruptFailure));
  });

  const processApprovalResponseRequested = Effect.fn("processApprovalResponseRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.approval-response-requested" }>,
  ) {
    const thread = yield* resolveThreadShell(event.payload.threadId);
    if (!thread) {
      return;
    }
    const hasSession = thread.session && thread.session.status !== "stopped";
    if (!hasSession) {
      return yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.approval.respond.failed",
        summary: "Provider approval response failed",
        failure: { detail: stalePendingRequestDetail("approval", event.payload.requestId) },
        turnId: null,
        createdAt: event.payload.createdAt,
        requestId: event.payload.requestId,
      });
    }

    const responded = yield* providerService
      .respondToRequest({
        threadId: event.payload.threadId,
        requestId: event.payload.requestId,
        decision: event.payload.decision,
      })
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          (isUnknownPendingApprovalRequestError(cause)
            ? Effect.succeed({
                detail: stalePendingRequestDetail("approval", event.payload.requestId),
              })
            : describeFailure(cause)
          ).pipe(
            Effect.flatMap((failure) =>
              appendProviderFailureActivity({
                threadId: event.payload.threadId,
                kind: "provider.approval.respond.failed",
                summary: "Provider approval response failed",
                failure,
                turnId: null,
                createdAt: event.payload.createdAt,
                requestId: event.payload.requestId,
              }).pipe(Effect.as(false)),
            ),
          ),
        ),
      );
    if (responded) {
      yield* appendApprovalResolvedActivity({
        threadId: event.payload.threadId,
        requestId: event.payload.requestId,
        decision: event.payload.decision,
        createdAt: event.payload.createdAt,
      });
    }
  });

  const processUserInputResponseRequested = Effect.fn("processUserInputResponseRequested")(
    function* (
      event: Extract<ProviderIntentEvent, { type: "thread.user-input-response-requested" }>,
    ) {
      const thread = yield* resolveThreadShell(event.payload.threadId);
      if (!thread) {
        return;
      }
      const hasSession = thread.session && thread.session.status !== "stopped";
      if (!hasSession) {
        return yield* appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.user-input.respond.failed",
          summary: "Provider user input response failed",
          failure: { detail: stalePendingRequestDetail("user-input", event.payload.requestId) },
          turnId: null,
          createdAt: event.payload.createdAt,
          requestId: event.payload.requestId,
        });
      }

      yield* providerService
        .respondToUserInput({
          threadId: event.payload.threadId,
          requestId: event.payload.requestId,
          answers: event.payload.answers,
        })
        .pipe(
          Effect.catchCause((cause) =>
            (isUnknownPendingUserInputRequestError(cause)
              ? Effect.succeed({
                  detail: stalePendingRequestDetail("user-input", event.payload.requestId),
                })
              : describeFailure(cause)
            ).pipe(
              Effect.flatMap((failure) =>
                appendProviderFailureActivity({
                  threadId: event.payload.threadId,
                  kind: "provider.user-input.respond.failed",
                  summary: "Provider user input response failed",
                  failure,
                  turnId: null,
                  createdAt: event.payload.createdAt,
                  requestId: event.payload.requestId,
                }),
              ),
            ),
          ),
        );
    },
  );

  const processSessionStopRequested = Effect.fn("processSessionStopRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.session-stop-requested" }>,
  ) {
    const thread = yield* resolveThreadShell(event.payload.threadId);
    if (!thread) {
      return;
    }

    const now = event.payload.createdAt;
    const wasCompacting = compactingThreadIds.has(thread.id);
    stoppingThreadIds.add(thread.id);
    const clearStopping = Effect.sync(() => void stoppingThreadIds.delete(thread.id));
    yield* (
      thread.session && thread.session.status !== "stopped"
        ? providerService.stopSession({ threadId: thread.id }).pipe(
            Effect.catchTags({
              ProviderValidationError: (error) =>
                error.issue.includes("no persisted provider binding exists")
                  ? providerService
                      .listSessions()
                      .pipe(
                        Effect.flatMap((sessions) =>
                          sessions.some((session) => session.threadId === thread.id)
                            ? Effect.fail(error)
                            : Effect.void,
                        ),
                      )
                  : Effect.fail(error),
              ProviderSessionNotFoundError: (error) =>
                providerService
                  .listSessions()
                  .pipe(
                    Effect.flatMap((sessions) =>
                      sessions.some((session) => session.threadId === thread.id)
                        ? Effect.fail(error)
                        : Effect.void,
                    ),
                  ),
            }),
          )
        : Effect.void
    ).pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.interrupt;
          }
          return Effect.sync(() => {
            stoppingThreadIds.delete(thread.id);
            return wasCompacting && !compactingThreadIds.has(thread.id);
          }).pipe(
            Effect.flatMap((compactionSettled) =>
              compactionSettled ? restoreCompaction(thread.id) : Effect.void,
            ),
            Effect.andThen(describeFailure(cause)),
            Effect.flatMap((failure) =>
              appendProviderFailureActivity({
                threadId: thread.id,
                kind: "provider.session.stop.failed",
                summary: "Provider session stop failed",
                failure,
                turnId: null,
                createdAt: now,
              }),
            ),
          );
        },
        onSuccess: () =>
          setThreadSession({
            threadId: thread.id,
            session: {
              threadId: thread.id,
              status: "stopped",
              providerName: thread.session?.providerName ?? null,
              ...(thread.session?.providerInstanceId !== undefined
                ? { providerInstanceId: thread.session.providerInstanceId }
                : {}),
              runtimeMode: thread.session?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
              activeTurnId: null,
              lastError: thread.session?.lastError ?? null,
              updatedAt: now,
            },
            createdAt: now,
          }),
      }),
      Effect.ensuring(clearStopping),
    );
  });

  const processDomainEvent = Effect.fn("processDomainEvent")(function* (
    event: ProviderIntentEvent,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration.event_type": event.type,
      "orchestration.thread_id": event.payload.threadId,
      ...(event.commandId ? { "orchestration.command_id": event.commandId } : {}),
    });
    yield* increment(orchestrationEventsProcessedTotal, {
      eventType: event.type,
    });
    switch (event.type) {
      case "thread.meta-updated":
        yield* threadTitleRegenerationWorker.enqueue(event);
        return;
      case "thread.runtime-mode-set": {
        const thread = yield* resolveThreadShell(event.payload.threadId);
        if (!thread?.session || thread.session.status === "stopped") {
          return;
        }
        const cachedModelSelection = threadModelSelections.get(event.payload.threadId);
        yield* ensureSessionForThread(
          event.payload.threadId,
          event.occurredAt,
          cachedModelSelection !== undefined ? { modelSelection: cachedModelSelection } : {},
        );
        return;
      }
      case "thread.turn-start-requested":
        yield* processTurnStartRequested(event);
        return;
      case "thread.turn-interrupt-requested":
        yield* processTurnInterruptRequested(event);
        return;
      case "thread.approval-response-requested":
        yield* processApprovalResponseRequested(event);
        return;
      case "thread.user-input-response-requested":
        yield* processUserInputResponseRequested(event);
        return;
      case "thread.session-stop-requested":
        yield* processSessionStopRequested(event);
        return;
      case "thread.settled": {
        const thread = yield* projectionSnapshotQuery.getThreadShellById(event.payload.threadId);
        if (
          Option.isNone(thread) ||
          thread.value.session == null ||
          thread.value.session.status === "stopped"
        ) {
          return;
        }
        yield* orchestrationEngine.dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make(`session-stop-for-settle:${event.commandId ?? event.eventId}`),
          threadId: event.payload.threadId,
          createdAt: event.occurredAt,
          onlyIfSettled: true,
        });
        return;
      }
    }
  });

  let requeueAfterResume: (
    item: ProviderIntentEvent | "capacity-changed",
  ) => Effect.Effect<void> = () => Effect.void;
  const parkWhilePaused = (item: ProviderIntentEvent | "capacity-changed") =>
    Effect.gen(function* () {
      if (orchestrationEngine.readAdmissions === undefined) return false;
      const admissions = yield* orchestrationEngine.readAdmissions;
      if (!admissions.paused) return false;
      if (
        admissions.ownerToken?.startsWith("desktop-update:") &&
        item !== "capacity-changed" &&
        ["thread.approval-response-requested", "thread.user-input-response-requested"].includes(
          item.type,
        )
      )
        return false;
      const key = item === "capacity-changed" ? item : item.eventId;
      if (parkedMaintenanceEvents.has(key)) return true;
      parkedMaintenanceEvents.add(key);
      yield* Effect.gen(function* () {
        yield* awaitAdmission;
        yield* requeueAfterResume(item);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            parkedMaintenanceEvents.delete(key);
          }),
        ),
        Effect.forkScoped,
      );
      return true;
    });

  const processDomainEventSafely = (event: ProviderIntentEvent) =>
    Effect.gen(function* () {
      if (
        event.type !== "thread.turn-interrupt-requested" &&
        event.type !== "thread.session-stop-requested" &&
        event.type !== "thread.settled" &&
        (yield* parkWhilePaused(event))
      )
        return;
      yield* processDomainEvent(event);
    }).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logWarning("provider command reactor failed to process event", {
          eventType: event.type,
          cause: Cause.pretty(cause),
        });
      }),
    );

  // A held turn start that capacity may now admit. It runs on the same worker
  // as every other intent, so one request can never be started twice at once.
  type CapacityResume = {
    readonly capacityResume: Extract<ProviderIntentEvent, { type: "thread.turn-start-requested" }>;
  };
  const queuedCapacityResumes = new Set<string>();
  const processCapacityResume = ({ capacityResume: event }: CapacityResume) =>
    Effect.gen(function* () {
      queuedCapacityResumes.delete(event.eventId);
      // While paused, the capacity check that runs after the pause offers it again.
      if (yield* parkWhilePaused("capacity-changed")) return;
      yield* processTurnStartRequested(event, true);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("held turn start failed to resume", { cause: Cause.pretty(cause) }),
      ),
    );
  const worker = yield* makeDrainableWorker((item: ProviderIntentEvent | CapacityResume) =>
    "capacityResume" in item ? processCapacityResume(item) : processDomainEventSafely(item),
  );

  // Capacity checks have their own worker: they read every failed thread, and
  // providers report changes far more often than a check completes, so checks
  // queued with the intents would leave turn starts waiting behind them.
  let capacityPassQueued = false;
  const capacityPass = Effect.gen(function* () {
    if (yield* parkWhilePaused("capacity-changed")) return;
    // Holds made while this check runs are not in `pending`; leave them alone.
    const holdsBefore = [...capacityHolds.keys()];
    const pending = yield* pendingCapacityRequests;
    for (const request of pending) {
      const events = yield* Stream.runCollect(
        orchestrationEngine.readEvents(request.sequence - 1, 1),
      );
      const event = events[0];
      if (
        event?.type === "thread.turn-start-requested" &&
        event.eventId === request.eventId &&
        !queuedCapacityResumes.has(event.eventId)
      ) {
        // One step, so the time limit cannot leave a request marked but not queued.
        yield* Effect.suspend(() => {
          queuedCapacityResumes.add(event.eventId);
          return worker.enqueue({ capacityResume: event });
        }).pipe(Effect.uninterruptible);
      }
    }
    const waits = yield* reconcilePooledQuota;
    for (const wait of waits) yield* holdForCapacity(`quota:${wait.key}`, wait);
    // A request that was claimed, stopped or superseded holds nothing.
    const held = new Set([
      ...pending.map((request) => request.eventId),
      ...waits.map((wait) => `quota:${wait.key}`),
    ]);
    for (const key of holdsBefore) if (!held.has(key)) capacityHolds.delete(key);
  });
  const capacityWorker = yield* makeDrainableWorker((_item: "capacity-changed") =>
    Effect.suspend(() => {
      // A change from here on is not in this check, so it queues the next one.
      capacityPassQueued = false;
      return capacityPass;
    }).pipe(
      Effect.timeoutOption(CAPACITY_PASS_LIMIT),
      Effect.flatMap((done) =>
        Option.isSome(done)
          ? Effect.void
          : Effect.logWarning("capacity wait reconciliation did not finish in time"),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("capacity wait reconciliation failed", {
          cause: Cause.pretty(cause),
        }),
      ),
    ),
  );
  const queueCapacityPass = Effect.suspend(() => {
    if (capacityPassQueued) return Effect.void;
    capacityPassQueued = true;
    return capacityWorker.enqueue("capacity-changed");
  }).pipe(Effect.uninterruptible);
  requeueAfterResume = (item) =>
    item === "capacity-changed" ? queueCapacityPass : worker.enqueue(item);
  // A capacity check can hand a held start to the intent worker, so that one is
  // drained again after it.
  const drainWorkers = Effect.gen(function* () {
    yield* worker.drain;
    yield* capacityWorker.drain;
    yield* worker.drain;
    yield* threadTitleRegenerationWorker.drain;
  });

  // Every hold gets a next check, whether or not a client is in the
  // foreground: a held turn is demand. An account is probed only while
  // admission says its snapshot cannot settle the hold, on a backoff that
  // starts over once no hold names the account. Each probe re-runs admission.
  const capacityWatchdog = Effect.gen(function* () {
    for (;;) {
      if (capacityHolds.size === 0) {
        capacityProbeBackoff.clear();
        unresolvedCapacityBackoff.clear();
        yield* Queue.take(capacityWatchdogWake);
        continue;
      }
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const held = new Set<ProviderInstanceId>();
      const due = new Set<ProviderInstanceId>();
      let resetPassed = false;
      let unresolvedDue = false;
      let wakeAt = now + CAPACITY_PROBE_BACKOFF_MS.at(-1)!;
      for (const [key, hold] of capacityHolds) {
        for (const id of hold.accounts) held.add(id);
        if (hold.nextCheckAt !== null) {
          // A known reset is the next check; nothing changes before it.
          if (hold.nextCheckAt > now) wakeAt = Math.min(wakeAt, hold.nextCheckAt);
          else {
            // A passed reset admits again once, and admission names the
            // accounts to probe.
            capacityHolds.set(key, { ...hold, nextCheckAt: null });
            resetPassed = true;
          }
          continue;
        }
        if (hold.reason === "capacity-unknown" && hold.accounts.length === 0) {
          const backoff = unresolvedCapacityBackoff.get(key);
          const at = backoff?.nextProbeAt ?? 0;
          if (at <= now) {
            const attempts = (backoff?.attempts ?? 0) + 1;
            const nextProbeAt = now + capacityProbeBackoffMs(attempts);
            unresolvedCapacityBackoff.set(key, { attempts, nextProbeAt });
            wakeAt = Math.min(wakeAt, nextProbeAt);
            unresolvedDue = true;
          } else {
            wakeAt = Math.min(wakeAt, at);
          }
          continue;
        }
        for (const id of hold.accounts) {
          // A running probe re-runs admission when it ends, which wakes this loop.
          if (refreshingCapacityInstances.has(id)) continue;
          const at = capacityProbeBackoff.get(id)?.nextProbeAt ?? 0;
          if (at <= now) due.add(id);
          else wakeAt = Math.min(wakeAt, at);
        }
      }
      for (const id of capacityProbeBackoff.keys())
        if (!held.has(id)) capacityProbeBackoff.delete(id);
      for (const key of unresolvedCapacityBackoff.keys())
        if (!capacityHolds.has(key)) unresolvedCapacityBackoff.delete(key);
      for (const id of due) {
        const attempts = (capacityProbeBackoff.get(id)?.attempts ?? 0) + 1;
        const nextProbeAt = now + capacityProbeBackoffMs(attempts);
        capacityProbeBackoff.set(id, { attempts, nextProbeAt });
        wakeAt = Math.min(wakeAt, nextProbeAt);
        // Started at once, so the account reads as probing before anything
        // else runs.
        yield* refreshCapacityInstance(id).pipe(
          Effect.andThen(queueCapacityPass),
          Effect.forkScoped({ startImmediately: true }),
        );
      }
      if (resetPassed || unresolvedDue) yield* queueCapacityPass;
      yield* Effect.raceFirst(
        Effect.sleep(Duration.millis(Math.max(0, wakeAt - now))),
        Queue.take(capacityWatchdogWake),
      );
    }
  });
  // Waking from sleep is a new situation: check every held account now.
  const recheckCapacity = Effect.sync(() => {
    capacityProbeBackoff.clear();
    unresolvedCapacityBackoff.clear();
  }).pipe(Effect.andThen(Queue.offer(capacityWatchdogWake, undefined)));

  const start: ProviderCommandReactorShape["start"] = Effect.fn("start")(function* () {
    const interruptedTitleRegenerations = yield* findInterruptedThreadTitleRegenerations().pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logWarning(
          "provider command reactor failed to find interrupted title regenerations",
          { cause: Cause.pretty(cause) },
        ).pipe(Effect.as([]));
      }),
    );
    const processEvent = Effect.fn("processEvent")(function* (event: OrchestrationEvent) {
      if (
        event.type === "thread.session-set" ||
        (event.type === "thread.meta-updated" && event.payload.modelSelection !== undefined) ||
        (event.type === "thread.activity-appended" &&
          event.payload.activity.kind === "runtime.error")
      ) {
        return yield* queueCapacityPass;
      }
      if (
        (event.type === "thread.meta-updated" && event.payload.regenerateTitle === true) ||
        event.type === "thread.runtime-mode-set" ||
        event.type === "thread.turn-start-requested" ||
        event.type === "thread.turn-interrupt-requested" ||
        event.type === "thread.approval-response-requested" ||
        event.type === "thread.user-input-response-requested" ||
        event.type === "thread.session-stop-requested" ||
        event.type === "thread.settled"
      ) {
        return yield* worker.enqueue(event);
      }
    });

    // Subscribe before returning, even while event handling waits for server activation.
    const domainEvents = yield* orchestrationEngine.subscribeDomainEvents;
    yield* forkParked(Stream.runForEach(domainEvents, processEvent));
    yield* forkParked(Stream.runForEach(providerRegistry.streamChanges, () => queueCapacityPass));
    yield* forkParked(
      Stream.runForEach(serverSettingsService.streamChanges, () => queueCapacityPass),
    );
    yield* forkParked(queueCapacityPass);
    yield* forkParked(capacityWatchdog);
    let hostAsleep = isHostAsleep(yield* hostPowerMonitor.snapshot);
    yield* forkParked(
      Stream.runForEach(hostPowerMonitor.streamChanges, (snapshot) => {
        const woke = hostAsleep && !isHostAsleep(snapshot);
        hostAsleep = isHostAsleep(snapshot);
        return woke ? recheckCapacity : Effect.void;
      }),
    );

    // The domain event stream is hot, so work pending before this reactor
    // starts cannot be resumed. Correlated completions only clear the request
    // captured here, leaving any newer request untouched.
    const clearInterrupted = clearInterruptedThreadTitleRegenerations(
      interruptedTitleRegenerations,
    ).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logWarning(
          "provider command reactor failed to clear interrupted title regenerations",
          {
            cause: Cause.pretty(cause),
          },
        );
      }),
    );
    const activation = yield* ServerActivation;
    if (activation === undefined) {
      yield* clearInterrupted;
    } else {
      yield* forkParked(clearInterrupted);
    }
  });

  return {
    start,
    readMaintenanceWork: Effect.gen(function* () {
      const drained = Option.isSome(yield* drainWorkers.pipe(Effect.timeoutOption("50 millis")));
      // A coalesced capacity refresh is a deferred wake-up, not an admitted
      // provider operation. Startup schedules it even with a persisted pause;
      // counting it would deadlock reopen -> quiescence -> resume. Retain the
      // wake-up until admission opens, and still count every real event ID.
      const parked =
        parkedMaintenanceEvents.size - (parkedMaintenanceEvents.has("capacity-changed") ? 1 : 0);
      return { parked, drained };
    }),
    drain: drainWorkers,
  } satisfies ProviderCommandReactorShape;
});

export const ProviderCommandReactorLive = Layer.effect(ProviderCommandReactor, make);
