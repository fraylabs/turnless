import { recoverInterruptedProviderStart } from "./orchestration/InterruptedStartRecovery.ts";
import { isSessionBusy } from "./orchestration/IdleOnlyStart.ts";
import { logInternalShutdownRequest, markShuttingDown } from "./shutdownState.ts";
import { TaskDelivery, type TaskDeliveryStatus } from "./coordination/TaskDelivery.ts";
import {
  CommandId,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_SERVER_SETTINGS,
  type ModelSelection,
  type OrchestrationProjectShell,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { resolveProjectAutoPull } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Equal from "effect/Equal";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { accountCooldowns } from "./provider/capacityWait.ts";
import { ProviderRegistry } from "./provider/Services/ProviderRegistry.ts";
import { sameContinuation } from "./provider/Services/ProviderAdapterRegistry.ts";
import {
  capacityProbeBackoffMs,
  needsCapacityRefresh,
  projectPool,
  quotaWaitText,
  selectPooledModel,
} from "./provider/accountPool.ts";
import { prepareClaudeSessionDirectoriesAtStartup } from "./provider/Drivers/ClaudeSessionStartup.ts";
import { recordClaudeSessionStartup } from "./provider/Drivers/ClaudeSessionStartupRecord.ts";

import { resolveThreadWorkspaceCwd } from "./checkpointing/Utils.ts";

import * as ServerConfig from "./config.ts";
import * as Keybindings from "./keybindings.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as OrchestrationEngine from "./orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import * as OrchestrationReactor from "./orchestration/Services/OrchestrationReactor.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ProviderService from "./provider/Services/ProviderService.ts";
import * as ProviderSessionDirectory from "./provider/Services/ProviderSessionDirectory.ts";
import * as ProviderSessionReaper from "./provider/Services/ProviderSessionReaper.ts";
import { forkParked } from "./serverActivation.ts";
import * as ServiceLauncherClient from "./cloud/serviceLauncherClient.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import {
  formatHeadlessServeOutput,
  formatHostForUrl,
  isWildcardHost,
  issueHeadlessServeAccessInfo,
} from "./startupAccess.ts";

export class ServerRuntimeStartupError extends Schema.TaggedErrorClass<ServerRuntimeStartupError>()(
  "ServerRuntimeStartupError",
  {
    mode: ServerConfig.RuntimeMode,
    host: Schema.NullOr(Schema.String),
    port: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Server runtime startup failed before command readiness.";
  }
}

export class ServerRuntimeStartup extends Context.Service<
  ServerRuntimeStartup,
  {
    readonly getDeliveryStatus: Effect.Effect<TaskDeliveryStatus>;
    readonly fixDelivery: (
      id: string,
    ) => Effect.Effect<{ readonly fixed: boolean; readonly message: string }>;
    readonly awaitCommandReady: Effect.Effect<void, ServerRuntimeStartupError>;
    readonly markHttpListening: Effect.Effect<void>;
    readonly markRunningProviderSessionsForContinuation: Effect.Effect<
      ReadonlyArray<ThreadId>,
      ServerUpdateThreadContinuationError
    >;
    readonly clearProviderSessionContinuationMarkers: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<void, ServerUpdateThreadContinuationError>;
    readonly enqueueCommand: <A, E>(
      effect: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | ServerRuntimeStartupError>;
  }
>()("t3/serverRuntimeStartup") {}

interface QueuedCommand {
  readonly run: Effect.Effect<void, never>;
}

type CommandReadinessState = "pending" | "ready" | ServerRuntimeStartupError;

interface CommandGate {
  readonly awaitCommandReady: Effect.Effect<void, ServerRuntimeStartupError>;
  readonly signalCommandReady: Effect.Effect<void>;
  readonly failCommandReady: (error: ServerRuntimeStartupError) => Effect.Effect<void>;
  readonly enqueueCommand: <A, E>(
    effect: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | ServerRuntimeStartupError>;
}

const settleQueuedCommand = <A, E>(deferred: Deferred.Deferred<A, E>, exit: Exit.Exit<A, E>) =>
  Exit.isSuccess(exit)
    ? Deferred.succeed(deferred, exit.value)
    : Deferred.failCause(deferred, exit.cause);

export const makeCommandGate = Effect.gen(function* () {
  const commandReady = yield* Deferred.make<void, ServerRuntimeStartupError>();
  const commandQueue = yield* Queue.unbounded<QueuedCommand>();
  const commandReadinessState = yield* Ref.make<CommandReadinessState>("pending");

  const commandWorker = Effect.forever(
    Queue.take(commandQueue).pipe(Effect.flatMap((command) => command.run)),
  );
  yield* Effect.forkScoped(commandWorker);

  return {
    awaitCommandReady: Deferred.await(commandReady),
    signalCommandReady: Effect.gen(function* () {
      yield* Ref.set(commandReadinessState, "ready");
      yield* Deferred.succeed(commandReady, undefined).pipe(Effect.orDie);
    }),
    failCommandReady: (error) =>
      Effect.gen(function* () {
        yield* Ref.set(commandReadinessState, error);
        yield* Deferred.fail(commandReady, error).pipe(Effect.orDie);
      }),
    enqueueCommand: <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        const readinessState = yield* Ref.get(commandReadinessState);
        if (readinessState === "ready") {
          return yield* effect;
        }
        if (readinessState !== "pending") {
          return yield* readinessState;
        }

        const result = yield* Deferred.make<A, E | ServerRuntimeStartupError>();
        yield* Queue.offer(commandQueue, {
          run: Deferred.await(commandReady).pipe(
            Effect.flatMap(() => effect),
            Effect.exit,
            Effect.flatMap((exit) => settleQueuedCommand(result, exit)),
          ),
        });
        return yield* Deferred.await(result);
      }),
  } satisfies CommandGate;
});

export const recordStartupHeartbeat = Effect.gen(function* () {
  const analytics = yield* AnalyticsService.AnalyticsService;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;

  const { threadCount, projectCount } = yield* projectionSnapshotQuery.getCounts().pipe(
    Effect.catch((cause) =>
      Effect.logWarning("failed to gather startup projection counts for telemetry", {
        cause,
      }).pipe(
        Effect.as({
          threadCount: 0,
          projectCount: 0,
        }),
      ),
    ),
  );

  yield* analytics.record("server.boot.heartbeat", {
    threadCount,
    projectCount,
  });
});

const getAutoBootstrapThreadModelSelection = (): ModelSelection => ({
  instanceId: ProviderInstanceId.make("codex"),
  model: DEFAULT_MODEL,
});

export const resolveWelcomeBase = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const segments = serverConfig.cwd.split(/[/\\]/).filter(Boolean);
  const projectName = segments[segments.length - 1] ?? "project";

  return {
    cwd: serverConfig.cwd,
    projectName,
  } as const;
});

export const resolveAutoBootstrapWelcomeTargets = Effect.gen(function* () {
  const crypto = yield* Crypto.Crypto;
  const randomUUID = crypto.randomUUIDv4;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const projectionReadModelQuery = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
  const orchestrationEngine = yield* OrchestrationEngine.OrchestrationEngineService;
  const path = yield* Path.Path;

  let bootstrapProjectId: ProjectId | undefined;
  let bootstrapThreadId: ThreadId | undefined;
  let bootstrapProjectCreated = false;
  let bootstrapThreadCreated = false;

  if (serverConfig.autoBootstrapProjectFromCwd) {
    const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
    const defaultModelSelection =
      settings.defaultModelSelection ?? getAutoBootstrapThreadModelSelection();
    yield* Effect.gen(function* () {
      const existingProject = yield* projectionReadModelQuery.getActiveProjectByWorkspaceRoot(
        serverConfig.cwd,
      );
      let nextProjectId: ProjectId;
      let nextThreadModelSelection: ModelSelection;

      if (Option.isNone(existingProject)) {
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        nextProjectId = ProjectId.make(yield* randomUUID);
        const bootstrapProjectTitle = path.basename(serverConfig.cwd) || "project";
        nextThreadModelSelection = defaultModelSelection;
        yield* orchestrationEngine.dispatch({
          type: "project.create",
          commandId: CommandId.make(yield* randomUUID),
          projectId: nextProjectId,
          title: bootstrapProjectTitle,
          workspaceRoot: serverConfig.cwd,
          createdAt,
        });
        bootstrapProjectId = nextProjectId;
        bootstrapProjectCreated = true;
      } else {
        nextProjectId = existingProject.value.id;
        bootstrapProjectId = nextProjectId;
        nextThreadModelSelection =
          existingProject.value.defaultModelSelection ?? defaultModelSelection;
      }

      yield* Effect.gen(function* () {
        const existingThreadId =
          yield* projectionReadModelQuery.getFirstActiveThreadIdByProjectId(nextProjectId);
        if (Option.isNone(existingThreadId)) {
          const createdAt = DateTime.formatIso(yield* DateTime.now);
          const createdThreadId = ThreadId.make(yield* randomUUID);
          yield* orchestrationEngine.dispatch({
            type: "thread.create",
            commandId: CommandId.make(yield* randomUUID),
            threadId: createdThreadId,
            projectId: nextProjectId,
            title: "New thread",
            modelSelection: nextThreadModelSelection,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt,
          });
          bootstrapThreadId = createdThreadId;
          bootstrapThreadCreated = true;
        } else {
          bootstrapThreadId = existingThreadId.value;
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("startup thread auto-bootstrap failed", {
                bootstrapProjectId: nextProjectId,
                cause,
              }),
        ),
      );
    });
  }

  return {
    ...(bootstrapProjectId ? { bootstrapProjectId } : {}),
    ...(bootstrapThreadId ? { bootstrapThreadId } : {}),
    ...(bootstrapProjectId ? { bootstrapProjectCreated } : {}),
    ...(bootstrapThreadId ? { bootstrapThreadCreated } : {}),
  } as const;
});

export const completeAutoBootstrapWelcome = <A extends object, E, R>(
  bootstrap: Effect.Effect<A, E, R>,
) =>
  bootstrap.pipe(
    Effect.matchCauseEffect({
      onFailure: (cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("startup auto-bootstrap failed", { cause }).pipe(
              Effect.as({ bootstrapStatus: "complete" as const }),
            ),
      onSuccess: (targets) =>
        Effect.succeed({
          ...targets,
          bootstrapStatus: "complete" as const,
        }),
    }),
  );

const resolveStartupBrowserTarget = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const localUrl = `http://localhost:${serverConfig.port}`;
  const bindUrl =
    serverConfig.host && !isWildcardHost(serverConfig.host)
      ? `http://${formatHostForUrl(serverConfig.host)}:${serverConfig.port}`
      : localUrl;
  const baseTarget = serverConfig.devUrl?.toString() ?? bindUrl;
  return yield* Effect.succeed(serverConfig.mode === "desktop" ? baseTarget : undefined).pipe(
    Effect.flatMap((target) =>
      target ? Effect.succeed(target) : serverAuth.issueStartupPairingUrl(baseTarget),
    ),
  );
});

const maybeOpenBrowser = (target: string) =>
  Effect.gen(function* () {
    const serverConfig = yield* ServerConfig.ServerConfig;
    if (serverConfig.noBrowser) {
      return;
    }
    const externalLauncher = yield* ExternalLauncher.ExternalLauncher;

    yield* externalLauncher.launchBrowser(target).pipe(
      Effect.catch(() =>
        Effect.logInfo("browser auto-open unavailable", {
          hint: `Open ${target} in your browser.`,
        }),
      ),
    );
  });

const runStartupPhase = <A, E, R>(phase: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.annotateSpans({ "startup.phase": phase }),
    Effect.withSpan(`server.startup.${phase}`),
  );

const ORPHANED_PROVIDER_SESSION_ERROR =
  "Provider session did not survive a server restart. Send a new message to continue.";
const SERVER_UPDATE_CONTINUATION_KEY = "continueAfterServerUpdate";
const SERVER_UPDATE_CONTINUATION_PROMPT = "Continue where you left off.";

class ProviderSessionContinuationError extends Schema.TaggedErrorClass<ProviderSessionContinuationError>()(
  "ProviderSessionContinuationError",
  {
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return `Could not continue thread '${this.threadId}': the provider instance is missing.`;
  }
}

export class ServerUpdateThreadContinuationError extends Schema.TaggedErrorClass<ServerUpdateThreadContinuationError>()(
  "ServerUpdateThreadContinuationError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Could not prepare running threads to continue after the update.";
  }
}

function hasServerUpdateContinuationMarker(
  runtimePayload: unknown,
): runtimePayload is Record<string, unknown> {
  return (
    runtimePayload !== null &&
    typeof runtimePayload === "object" &&
    !Array.isArray(runtimePayload) &&
    SERVER_UPDATE_CONTINUATION_KEY in runtimePayload
  );
}

function readRuntimePayload(runtimePayload: unknown): Record<string, unknown> {
  return runtimePayload !== null &&
    typeof runtimePayload === "object" &&
    !Array.isArray(runtimePayload)
    ? (runtimePayload as Record<string, unknown>)
    : {};
}

const isServerUpdateThreadContinuationError = Schema.is(ServerUpdateThreadContinuationError);

function readServerUpdateContinuationTurnId(runtimePayload: unknown): TurnId | null {
  if (!hasServerUpdateContinuationMarker(runtimePayload)) {
    return null;
  }
  const value = runtimePayload[SERVER_UPDATE_CONTINUATION_KEY];
  return typeof value === "string" && value.length > 0 ? TurnId.make(value) : null;
}

const toServerUpdateThreadContinuationError = (cause: unknown) =>
  isServerUpdateThreadContinuationError(cause)
    ? cause
    : new ServerUpdateThreadContinuationError({ cause });

export const markRunningProviderSessionsForContinuation = Effect.gen(function* () {
  const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
  const query = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
  const { threads } = yield* query.getCommandReadModel();
  const running = threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      thread.deletedAt === null &&
      thread.session?.status === "running" &&
      thread.session.activeTurnId !== null,
  );

  const marked: ThreadId[] = [];
  return yield* Effect.gen(function* () {
    for (const thread of running) {
      const activeTurnId = thread.session?.activeTurnId;
      if (activeTurnId === null || activeTurnId === undefined) {
        continue;
      }
      const binding = yield* directory.getBinding(thread.id);
      if (Option.isNone(binding)) {
        continue;
      }
      if (binding.value.resumeCursor === null || binding.value.resumeCursor === undefined) {
        continue;
      }
      yield* directory.upsert({
        ...binding.value,
        runtimePayload: {
          ...readRuntimePayload(binding.value.runtimePayload),
          [SERVER_UPDATE_CONTINUATION_KEY]: activeTurnId,
          continueAfterServerUpdatePrepared: null,
        },
      });
      marked.push(thread.id);
    }
    return marked;
  }).pipe(
    Effect.catchCause((cause) =>
      clearProviderSessionContinuationMarkers(marked).pipe(Effect.andThen(Effect.failCause(cause))),
    ),
  );
}).pipe(Effect.mapError(toServerUpdateThreadContinuationError));

const SHUTDOWN_CONTINUATION_MARK_TIMEOUT = Duration.seconds(1);

/**
 * Graceful shutdown (app quit, SIGTERM/SIGINT, install swap) marks running
 * turns the same way a server self-update does, so the next startup resumes
 * them instead of settling them as orphaned. Crashes never reach this, so
 * they keep the orphaned-session behaviour. Bounded and never fails: quitting
 * must not hang or error because marking did.
 */
const markForContinuationOnShutdown = markRunningProviderSessionsForContinuation.pipe(
  // Finalizers run uninterruptibly; let the timeout actually cut marking off.
  Effect.interruptible,
  Effect.timeoutOption(SHUTDOWN_CONTINUATION_MARK_TIMEOUT),
  Effect.flatMap(
    Option.match({
      onNone: () =>
        Effect.logWarning("timed out marking running threads to continue after shutdown"),
      onSome: (threadIds) =>
        threadIds.length === 0
          ? Effect.void
          : Effect.logInfo("marked running threads to continue after shutdown", {
              threadIds,
            }),
    }),
  ),
  Effect.catchCause((cause) =>
    Effect.logWarning("failed to mark running threads to continue after shutdown", { cause }),
  ),
);

/** Flags the shutdown first, so provider streams it breaks aren't reported as errors. */
export const markRunningProviderSessionsOnShutdown = Effect.sync(markShuttingDown).pipe(
  Effect.tap(() => Effect.sync(() => logInternalShutdownRequest("server-runtime-scope-close"))),
  Effect.andThen(markForContinuationOnShutdown),
);

const clearContinuationMarkers = (
  directory: ProviderSessionDirectory.ProviderSessionDirectory["Service"],
  threadIds: ReadonlyArray<ThreadId>,
) =>
  Effect.forEach(
    threadIds,
    (threadId) =>
      directory.getBinding(threadId).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (binding) =>
              directory.upsert({
                ...binding,
                runtimePayload: {
                  ...readRuntimePayload(binding.runtimePayload),
                  [SERVER_UPDATE_CONTINUATION_KEY]: null,
                  continueAfterServerUpdatePrepared: null,
                },
              }),
          }),
        ),
      ),
    { concurrency: "unbounded", discard: true },
  );

export const clearProviderSessionContinuationMarkers = (threadIds: ReadonlyArray<ThreadId>) =>
  Effect.gen(function* () {
    const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
    yield* clearContinuationMarkers(directory, threadIds);
  }).pipe(Effect.mapError(toServerUpdateThreadContinuationError));

export const reconcileProviderSessions = Effect.gen(function* () {
  const crypto = yield* Crypto.Crypto;
  const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
  const orchestrationEngine = yield* OrchestrationEngine.OrchestrationEngineService;
  const providerService = yield* ProviderService.ProviderService;
  const query = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
  const settings = yield* ServerSettings.ServerSettingsService;
  const quotaRegistry = yield* Effect.serviceOption(ProviderRegistry);
  const quotaSql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const refreshingStartup = new Set<ProviderInstanceId>();
  const continueAfterRestart = yield* settings.getSettings.pipe(
    Effect.map((value) => value.continueThreadsAfterServerUpdate),
    Effect.catch((cause) =>
      Effect.logWarning("could not read restart continuation preference", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

  const liveThreadIds = new Set(
    (yield* providerService.listSessions()).map((session) => session.threadId),
  );
  const { threads } = yield* query.getCommandReadModel();
  // Provider startup can report ready before the continuation is submitted.
  // Find those markers in one read rather than querying every idle thread.
  const preparedThreadIds = new Set(
    (yield* directory.listBindings().pipe(
      Effect.catch((cause) =>
        Effect.logWarning("failed to read prepared provider continuations", { cause }).pipe(
          Effect.andThen(
            Effect.forEach(
              threads.filter(
                (thread) => thread.session?.status === "ready" && !liveThreadIds.has(thread.id),
              ),
              (thread) =>
                directory.getBinding(thread.id).pipe(Effect.orElseSucceed(() => Option.none())),
            ),
          ),
          Effect.map((bindings) =>
            bindings.flatMap((binding) => (Option.isSome(binding) ? [binding.value] : [])),
          ),
        ),
      ),
    ))
      .filter(
        (binding) =>
          readServerUpdateContinuationTurnId(binding.runtimePayload) !== null &&
          readRuntimePayload(binding.runtimePayload).activeTurnId === null &&
          readRuntimePayload(binding.runtimePayload).continueAfterServerUpdatePrepared === true,
      )
      .map((binding) => binding.threadId),
  );
  const orphanedThreads = threads.filter(
    (thread) =>
      thread.session !== null &&
      (isSessionBusy(thread.session) ||
        (thread.session.status === "ready" && preparedThreadIds.has(thread.id))) &&
      !liveThreadIds.has(thread.id),
  );

  for (const thread of orphanedThreads) {
    const session = thread.session;
    if (session === null) {
      continue;
    }
    const binding = yield* directory.getBinding(thread.id).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("failed to read orphaned provider session directory binding", {
              threadId: thread.id,
              cause,
            }).pipe(Effect.as(Option.none())),
      ),
    );
    const continuationMarkerPresent =
      Option.isSome(binding) && hasServerUpdateContinuationMarker(binding.value.runtimePayload);
    const continuationTurnId = Option.isSome(binding)
      ? readServerUpdateContinuationTurnId(binding.value.runtimePayload)
      : null;
    const continuationMarked =
      continuationTurnId !== null &&
      (session.activeTurnId === null || continuationTurnId === session.activeTurnId) &&
      Option.isSome(binding) &&
      (session.activeTurnId !== null ||
        readRuntimePayload(binding.value.runtimePayload).activeTurnId == null ||
        readRuntimePayload(binding.value.runtimePayload).activeTurnId === continuationTurnId);
    const preparedWhileReady =
      session.status === "ready" &&
      session.activeTurnId === null &&
      continuationMarked &&
      Option.isSome(binding) &&
      readRuntimePayload(binding.value.runtimePayload).activeTurnId === null &&
      readRuntimePayload(binding.value.runtimePayload).continueAfterServerUpdatePrepared === true;
    // Runtime events advance the projection's turn, but not the directory's
    // last admitted turn. Use the projection to identify interrupted work.
    const interruptedByRestart =
      continueAfterRestart &&
      session.status === "running" &&
      session.activeTurnId !== null &&
      Option.isSome(binding) &&
      binding.value.status === "running" &&
      binding.value.resumeCursor != null;
    let reconciliationBinding = binding;
    const settleAsError = (lastError: string) =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          if (Option.isSome(reconciliationBinding)) {
            yield* directory.upsert({
              ...reconciliationBinding.value,
              status: "stopped",
              runtimePayload: {
                ...readRuntimePayload(reconciliationBinding.value.runtimePayload),
                activeTurnId: null,
                ...(continuationMarkerPresent || interruptedByRestart
                  ? {
                      [SERVER_UPDATE_CONTINUATION_KEY]: null,
                      continueAfterServerUpdatePrepared: null,
                    }
                  : {}),
              },
            });
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning(
                  "failed to reconcile orphaned provider session directory binding",
                  { threadId: thread.id, cause },
                ),
          ),
        );

        yield* Effect.gen(function* () {
          const reconciledAt = DateTime.formatIso(yield* DateTime.now);
          yield* orchestrationEngine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make(yield* crypto.randomUUIDv4),
            threadId: thread.id,
            session: {
              ...session,
              ...(Option.isSome(reconciliationBinding) &&
              reconciliationBinding.value.providerInstanceId
                ? { providerInstanceId: reconciliationBinding.value.providerInstanceId }
                : {}),
              status: "error",
              activeTurnId: null,
              lastError,
              updatedAt: reconciledAt,
            },
            createdAt: reconciledAt,
          });
        }).pipe(
          Effect.retry({ times: 1 }),
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning("failed to settle orphaned provider session projection", {
                  threadId: thread.id,
                  cause,
                }),
          ),
        );
      });

    if (
      Option.isSome(binding) &&
      (continuationMarked || interruptedByRestart) &&
      (session.status === "running" || session.status === "starting" || preparedWhileReady) &&
      binding.value.resumeCursor != null &&
      thread.archivedAt === null &&
      thread.deletedAt === null
    ) {
      const prepared = yield* Effect.gen(function* () {
        yield* directory.upsert({
          ...binding.value,
          status: "starting",
          runtimePayload: {
            ...readRuntimePayload(binding.value.runtimePayload),
            // Keep recovery durable if this process also exits before sending.
            [SERVER_UPDATE_CONTINUATION_KEY]: session.activeTurnId ?? continuationTurnId,
            continueAfterServerUpdatePrepared: true,
            activeTurnId: null,
          },
        });
        const resumedAt = DateTime.formatIso(yield* DateTime.now);
        yield* orchestrationEngine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(yield* crypto.randomUUIDv4),
          threadId: thread.id,
          session: {
            ...session,
            status: "starting",
            activeTurnId: null,
            lastError: null,
            updatedAt: resumedAt,
          },
          createdAt: resumedAt,
        });
      }).pipe(Effect.retry({ times: 1 }), Effect.exit);
      if (Exit.isFailure(prepared)) {
        if (Cause.hasInterrupts(prepared.cause)) {
          return yield* Effect.failCause(prepared.cause);
        }
        yield* Effect.logWarning("failed to prepare provider session continuation", {
          threadId: thread.id,
          cause: prepared.cause,
        });
        yield* settleAsError(ORPHANED_PROVIDER_SESSION_ERROR);
        continue;
      }

      yield* forkParked(
        Effect.gen(function* () {
          const continuation = Effect.gen(function* () {
            const providerInstanceId = binding.value.providerInstanceId;
            if (providerInstanceId === undefined) {
              return yield* new ProviderSessionContinuationError({
                threadId: thread.id,
              });
            }
            let capabilities = yield* providerService.getCapabilities(providerInstanceId);
            yield* orchestrationEngine.awaitAdmissionsOpen ?? Effect.void;
            if (binding.value.provider === "codex") {
              let waitedForQuota = false;
              // Probes made while admission could not read an account, and
              // when the next may run.
              let probes = 0;
              let nextProbeAt = 0;
              // Preserve the exact cursor while choosing only compatible group accounts.
              // A quota wait stays prepared and is never an unknown send.
              while (true) {
                const current = yield* query.getCommandReadModel();
                const currentThread = current.threads.find((row) => row.id === thread.id);
                const latestBinding = yield* directory.getBinding(thread.id);
                if (
                  !currentThread ||
                  currentThread.archivedAt ||
                  currentThread.deletedAt ||
                  currentThread.session?.status === "stopped" ||
                  currentThread.latestTurn?.turnId !== thread.latestTurn?.turnId ||
                  currentThread.latestTurn?.requestedAt !== thread.latestTurn?.requestedAt ||
                  !Equal.equals(currentThread.modelSelection, thread.modelSelection) ||
                  Option.isNone(latestBinding) ||
                  latestBinding.value.providerInstanceId !== providerInstanceId ||
                  !Equal.equals(latestBinding.value.resumeCursor, binding.value.resumeCursor) ||
                  readServerUpdateContinuationTurnId(latestBinding.value.runtimePayload) !==
                    (session.activeTurnId ?? continuationTurnId) ||
                  (waitedForQuota &&
                    (currentThread.session?.activeTurnId ||
                      currentThread.session?.status !== "ready"))
                )
                  return false;
                const project = current.projects?.find((row) => row.id === thread.projectId);
                const providers = Option.isSome(quotaRegistry)
                  ? yield* quotaRegistry.value.getProviders
                  : [];
                const accountSettings = yield* settings.getSettings;
                const policy = accountSettings.codexSubscriptionPolicy;
                const now = DateTime.toEpochMillis(yield* DateTime.now);
                const cooldowns = Option.isSome(quotaSql)
                  ? yield* accountCooldowns.pipe(
                      Effect.provideService(SqlClient.SqlClient, quotaSql.value),
                    )
                  : undefined;
                const choice =
                  cooldowns === undefined
                    ? {
                        kind: "waiting" as const,
                        reason: "waiting-for-subscription-quota" as const,
                        nextCheckAt: null,
                        accounts: [],
                      }
                    : selectPooledModel({
                        providers,
                        selection: { ...thread.modelSelection, instanceId: providerInstanceId },
                        ...projectPool(project, accountSettings),
                        now,
                        hasHistory: true,
                        cwd: currentThread.worktreePath ?? project?.workspaceRoot,
                        // A thread resumed after a restart stays on its account when it has room.
                        preferredInstanceId: providerInstanceId,
                        keepPreferred: true,
                        blockedUntil: cooldowns,
                      });
                if (choice.kind !== "waiting") {
                  const selection = choice.selection;
                  const chosen = providers.find(
                    (provider) => provider.instanceId === selection.instanceId,
                  );
                  if (
                    choice.kind === "selected" &&
                    Option.isSome(quotaRegistry) &&
                    needsCapacityRefresh(
                      chosen,
                      now,
                      cooldowns?.get(selection.instanceId),
                      policy.thresholdPercent,
                    ) &&
                    !refreshingStartup.has(selection.instanceId)
                  ) {
                    const registry = quotaRegistry.value;
                    refreshingStartup.add(selection.instanceId);
                    yield* forkParked(
                      registry.refreshInstance(selection.instanceId).pipe(
                        Effect.timeoutOption("120 seconds"),
                        Effect.catchCause((cause) =>
                          Cause.hasInterrupts(cause)
                            ? Effect.failCause(cause)
                            : Effect.logWarning("restart capacity refresh failed", {
                                instanceId: selection.instanceId,
                                cause,
                              }),
                        ),
                        Effect.ensuring(
                          Effect.sync(() => {
                            refreshingStartup.delete(selection.instanceId);
                          }),
                        ),
                      ),
                    );
                  }
                  if (selection.instanceId !== providerInstanceId) {
                    const source = yield* providerService.getInstanceInfo(providerInstanceId);
                    const target = yield* providerService.getInstanceInfo(selection.instanceId);
                    const targetCapabilities = yield* providerService.getCapabilities(
                      selection.instanceId,
                    );
                    if (
                      !target.enabled ||
                      source.driverKind !== binding.value.provider ||
                      source.continuationIdentity.driverKind !== source.driverKind ||
                      !sameContinuation(target, source) ||
                      target.continuationIdentity.driverKind !==
                        source.continuationIdentity.driverKind ||
                      targetCapabilities.promptlessTurnContinuation !== true
                    )
                      return yield* new ProviderSessionContinuationError({ threadId: thread.id });
                    const cwd = resolveThreadWorkspaceCwd({
                      thread: currentThread,
                      projects: project ? [project] : [],
                    });
                    if (!cwd)
                      return yield* new ProviderSessionContinuationError({ threadId: thread.id });
                    // ProviderService refuses an active prior writer and stops only
                    // its idle session before resuming this exact native cursor.
                    yield* providerService.startSession(thread.id, {
                      threadId: thread.id,
                      provider: binding.value.provider,
                      providerInstanceId: selection.instanceId,
                      cwd,
                      title: currentThread.title,
                      modelSelection: selection,
                      resumeCursor: binding.value.resumeCursor,
                      runtimeMode: currentThread.runtimeMode,
                    });
                    const resumedThread = (yield* query.getCommandReadModel()).threads.find(
                      (row) => row.id === thread.id,
                    );
                    if (
                      !resumedThread ||
                      resumedThread.archivedAt ||
                      resumedThread.deletedAt ||
                      resumedThread.session?.status === "stopped" ||
                      resumedThread.session?.activeTurnId ||
                      resumedThread.latestTurn?.turnId !== thread.latestTurn?.turnId ||
                      resumedThread.latestTurn?.requestedAt !== thread.latestTurn?.requestedAt ||
                      !Equal.equals(resumedThread.modelSelection, thread.modelSelection)
                    )
                      return false;
                    const resumedBinding = yield* directory.getBinding(thread.id);
                    if (
                      Option.isNone(resumedBinding) ||
                      resumedBinding.value.providerInstanceId !== selection.instanceId ||
                      resumedBinding.value.provider !== binding.value.provider ||
                      !Equal.equals(resumedBinding.value.resumeCursor, binding.value.resumeCursor)
                    )
                      return yield* new ProviderSessionContinuationError({ threadId: thread.id });
                    reconciliationBinding = resumedBinding;
                    capabilities = targetCapabilities;
                    const updatedAt = DateTime.formatIso(yield* DateTime.now);
                    yield* orchestrationEngine.dispatch({
                      type: "thread.session.set",
                      commandId: CommandId.make(yield* crypto.randomUUIDv4),
                      threadId: thread.id,
                      session: {
                        ...session,
                        providerInstanceId: selection.instanceId,
                        status: "starting",
                        activeTurnId: null,
                        lastError: null,
                        updatedAt,
                      },
                      createdAt: updatedAt,
                    });
                  }
                  break;
                }
                waitedForQuota = true;
                const heldAt = DateTime.formatIso(yield* DateTime.now);
                yield* orchestrationEngine.dispatch({
                  type: "thread.session.set",
                  commandId: CommandId.make(yield* crypto.randomUUIDv4),
                  threadId: thread.id,
                  createdAt: heldAt,
                  session: {
                    ...session,
                    status: "ready",
                    activeTurnId: null,
                    updatedAt: heldAt,
                    lastError: `${quotaWaitText(choice.nextCheckAt)}. Restart continuation is preserved.`,
                  },
                });
                const changes = Option.isSome(quotaRegistry)
                  ? Stream.merge(
                      quotaRegistry.value.streamChanges.pipe(Stream.map(() => undefined)),
                      settings.streamChanges.pipe(Stream.map(() => undefined)),
                    )
                  : settings.streamChanges.pipe(Stream.map(() => undefined));
                const change = Stream.runHead(changes).pipe(
                  Effect.flatMap((event) =>
                    Option.isSome(event) ? Effect.succeed(false) : Effect.never,
                  ),
                );
                // A known reset is the next check. Otherwise the accounts
                // admission could not read are probed at once, then on the
                // capacity backoff, until it can decide.
                const checkAt =
                  choice.nextCheckAt ?? (choice.accounts.length ? nextProbeAt : Infinity);
                const checkWake = Number.isFinite(checkAt)
                  ? Effect.sleep(Math.max(1000, checkAt - now)).pipe(Effect.as(true))
                  : Effect.never;
                const checkDue = yield* Effect.raceFirst(change, checkWake);
                // A new user request, Stop, archive, or changed binding wins. Never
                // revive an obsolete restart continuation after waiting for quota.
                const latest = (yield* query.getCommandReadModel()).threads.find(
                  (row) => row.id === thread.id,
                );
                const currentBinding = yield* directory.getBinding(thread.id);
                if (
                  !latest ||
                  latest.archivedAt ||
                  latest.deletedAt ||
                  latest.session?.activeTurnId ||
                  latest.session?.status !== "ready" ||
                  latest.latestTurn?.turnId !== thread.latestTurn?.turnId ||
                  latest.latestTurn?.requestedAt !== thread.latestTurn?.requestedAt ||
                  !Equal.equals(latest.modelSelection, currentThread?.modelSelection) ||
                  Option.isNone(currentBinding) ||
                  currentBinding.value.providerInstanceId !== providerInstanceId ||
                  !Equal.equals(currentBinding.value.resumeCursor, binding.value.resumeCursor) ||
                  readServerUpdateContinuationTurnId(currentBinding.value.runtimePayload) !==
                    (session.activeTurnId ?? continuationTurnId)
                )
                  return false;
                if (checkDue && choice.nextCheckAt === null && Option.isSome(quotaRegistry)) {
                  probes++;
                  nextProbeAt =
                    DateTime.toEpochMillis(yield* DateTime.now) + capacityProbeBackoffMs(probes);
                  const registry = quotaRegistry.value;
                  yield* Effect.forEach(choice.accounts, (id) => registry.refreshInstance(id), {
                    concurrency: 4,
                    discard: true,
                  });
                }
                yield* orchestrationEngine.awaitAdmissionsOpen ?? Effect.void;
              }
            }
            yield* providerService.sendTurn({
              threadId: thread.id,
              ...(capabilities.promptlessTurnContinuation === true
                ? { continuation: true }
                : { input: SERVER_UPDATE_CONTINUATION_PROMPT }),
              interactionMode: thread.interactionMode,
            });
            return true;
          });
          const continuationExit = yield* Effect.exit(continuation);
          if (Exit.isSuccess(continuationExit) || Cause.hasInterrupts(continuationExit.cause)) {
            if (Exit.isSuccess(continuationExit) && continuationExit.value) {
              yield* clearContinuationMarkers(directory, [thread.id]).pipe(
                Effect.uninterruptible,
                Effect.catchCause((cause) =>
                  Effect.logWarning("failed to clear completed provider session continuation", {
                    threadId: thread.id,
                    cause,
                  }),
                ),
              );
            }
            return;
          }
          yield* Effect.logWarning("failed to continue provider session after server restart", {
            threadId: thread.id,
            cause: continuationExit.cause,
          });
          yield* settleAsError(
            "Could not continue this thread after the server restart. Send a new message to continue.",
          ).pipe(Effect.ignoreCause);
        }),
      );
      continue;
    }

    yield* settleAsError(ORPHANED_PROVIDER_SESSION_ERROR);
  }
  // Starting/error/stopped sessions can all retain the interrupted user message.
  // Running continuations and live providers must never be manufactured as failures.
  for (const thread of threads) {
    if (
      thread.archivedAt === null &&
      !liveThreadIds.has(thread.id) &&
      (!thread.session ||
        (!thread.session.activeTurnId &&
          ["starting", "error", "stopped", "ready"].includes(thread.session.status)))
    ) {
      yield* recoverInterruptedProviderStart(thread.id, orchestrationEngine.bootSequence ?? 0);
    }
  }
}).pipe(
  Effect.catchCause((cause) =>
    Cause.hasInterrupts(cause)
      ? Effect.failCause(cause)
      : Effect.logWarning("provider session startup reconciliation failed", { cause }),
  ),
);

interface StartupOptions {
  readonly activate?: Effect.Effect<void>;
  readonly awaitAuxiliaryParked?: Effect.Effect<void>;
  readonly abort?: (error: ServerRuntimeStartupError) => Effect.Effect<void>;
}

export const autoPullProjects = Effect.fn("autoPullProjects")(function* (
  projects: ReadonlyArray<OrchestrationProjectShell>,
  settings: Pick<
    typeof DEFAULT_SERVER_SETTINGS,
    "defaultAutoPull" | "projectAutoPullOverrides"
  > = DEFAULT_SERVER_SETTINGS,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const workspaceRoots = [
    ...new Set(
      projects
        .filter((project) => resolveProjectAutoPull(settings, project.id, project.autoPull))
        .map((project) => project.workspaceRoot),
    ),
  ];

  yield* Effect.forEach(
    workspaceRoots,
    (cwd) =>
      Effect.gen(function* () {
        const status = yield* git.statusDetails(cwd);
        if (
          !status.isRepo ||
          !status.isDefaultBranch ||
          !status.hasUpstream ||
          status.hasWorkingTreeChanges ||
          status.aheadCount > 0
        ) {
          yield* Effect.logDebug("Skipped automatic project pull", {
            cwd,
            reason: !status.isRepo
              ? "not-a-repository"
              : !status.isDefaultBranch
                ? "not-on-default-branch"
                : !status.hasUpstream
                  ? "no-upstream"
                  : status.hasWorkingTreeChanges
                    ? "working-tree-changes"
                    : "local-commits",
          });
          return;
        }

        if (status.behindCount <= 0) return;

        const result = yield* git.pullCurrentBranch(cwd);
        yield* Effect.logDebug("Automatic project pull completed", {
          cwd,
          status: result.status,
          refName: result.refName,
        });
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Automatic project pull failed", {
            cwd,
            cause,
          }),
        ),
      ),
    { concurrency: 4, discard: true },
  );
});

export const make = (options?: StartupOptions) =>
  Effect.gen(function* () {
    const serverConfig = yield* ServerConfig.ServerConfig;
    const keybindings = yield* Keybindings.Keybindings;
    const orchestrationReactor = yield* OrchestrationReactor.OrchestrationReactor;
    const providerSessionReaper = yield* ProviderSessionReaper.ProviderSessionReaper;
    const lifecycleEvents = yield* ServerLifecycleEvents.ServerLifecycleEvents;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
    const providerSessionDirectory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
    const crypto = yield* Crypto.Crypto;
    const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;

    const startupLifetime = yield* Scope.Scope;
    const delivery = yield* Effect.serviceOption(TaskDelivery);
    const commandGate = yield* makeCommandGate;
    const httpListening = yield* Deferred.make<void>();
    const reactorScope = yield* Scope.make("sequential");

    const syncAutoPullProjects = projectionSnapshotQuery.getShellSnapshot().pipe(
      Effect.flatMap((snapshot) =>
        serverSettings.getSettings.pipe(
          Effect.flatMap((settings) => autoPullProjects(snapshot.projects, settings)),
        ),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Failed to load projects for automatic pull", { cause }),
      ),
    );

    yield* Effect.addFinalizer(() => Scope.close(reactorScope, Exit.void));
    // Registered after the reactor finalizer so it runs first, and this layer
    // closes before the provider service it depends on stops its sessions, so
    // threads still read as running here.
    yield* Effect.addFinalizer(() =>
      markRunningProviderSessionsOnShutdown.pipe(
        Effect.provideService(
          ProjectionSnapshotQuery.ProjectionSnapshotQuery,
          projectionSnapshotQuery,
        ),
        Effect.provideService(
          ProviderSessionDirectory.ProviderSessionDirectory,
          providerSessionDirectory,
        ),
      ),
    );

    const startup = Effect.gen(function* () {
      yield* Effect.logDebug("startup phase: starting keybindings runtime");
      yield* runStartupPhase(
        "keybindings.start",
        keybindings.start.pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to start keybindings runtime", {
              path: error.configPath,
              detail: error.detail,
              cause: error.cause,
            }),
          ),
        ),
      );

      yield* Effect.logDebug("startup phase: starting server settings runtime");
      yield* runStartupPhase(
        "settings.start",
        serverSettings.start.pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to start server settings runtime", {
              path: error.settingsPath,
              operation: error.operation,
              providerInstanceId: error.providerInstanceId,
              environmentVariable: error.environmentVariable,
              cause: error.cause,
            }),
          ),
        ),
      );

      // The orchestration roots are still parked here, so no resumed provider
      // session may start while the metadata-only repair checks and runs.
      yield* runStartupPhase(
        "claude-session-directories",
        Effect.gen(function* () {
          const result = yield* Effect.gen(function* () {
            const settings = yield* serverSettings.getSettings;
            const snapshot = yield* projectionSnapshotQuery.getCommandReadModel();
            const workspaces = [
              ...snapshot.projects.map((project) => project.workspaceRoot),
              ...snapshot.threads.flatMap((thread) => thread.worktreePath ? [thread.worktreePath] : []),
            ];
            const prepared = yield* Effect.tryPromise(() =>
              prepareClaudeSessionDirectoriesAtStartup({ settings, workspaces }),
            );
            return { ...prepared, failed: false };
          }).pipe(
            Effect.orElseSucceed(() => ({ repaired: 0, skipped: 1, idle: false, failed: true, reason: "inventory-unstable" as const, attempts: 0 })),
          );
          yield* recordClaudeSessionStartup(result);
        }),
      );

      yield* Effect.logDebug("startup phase: parking orchestration roots at activation");
      yield* runStartupPhase(
        "reactors.start",
        Effect.gen(function* () {
          yield* orchestrationReactor.start().pipe(Scope.provide(reactorScope));
          yield* providerSessionReaper.start().pipe(Scope.provide(reactorScope));
        }),
      );

      yield* runStartupPhase("provider-sessions.reconcile", reconcileProviderSessions);

      yield* Effect.logDebug("startup phase: syncing clean projects");
      yield* runStartupPhase("projects.auto-pull", syncAutoPullProjects);

      const welcomeBase = yield* resolveWelcomeBase;
      const environment = yield* serverEnvironment.getDescriptor;
      yield* Effect.logDebug("startup phase: preparing welcome payload");

      if (serverConfig.autoBootstrapProjectFromCwd) {
        yield* forkParked(
          runStartupPhase(
            "welcome.autobootstrap",
            Effect.gen(function* () {
              const bootstrapCompletion = yield* completeAutoBootstrapWelcome(
                resolveAutoBootstrapWelcomeTargets.pipe(
                  Effect.provideService(Crypto.Crypto, crypto),
                ),
              );

              yield* Effect.logDebug(
                "startup phase: publishing completed bootstrap welcome event",
                {
                  environmentId: environment.environmentId,
                  cwd: welcomeBase.cwd,
                  projectName: welcomeBase.projectName,
                  ...bootstrapCompletion,
                },
              );
              yield* lifecycleEvents.publish({
                version: 1,
                type: "welcome",
                payload: {
                  environment,
                  ...welcomeBase,
                  ...bootstrapCompletion,
                },
              });
            }).pipe(Effect.ignoreCause({ log: true })),
          ),
        );
      }

      yield* forkParked(
        Effect.gen(function* () {
          yield* Effect.logDebug("startup phase: recording startup heartbeat");
          yield* recordStartupHeartbeat.pipe(
            Effect.annotateSpans({ "startup.phase": "heartbeat.record" }),
            Effect.withSpan("server.startup.heartbeat.record"),
            Effect.ignoreCause({ log: true }),
          );
          if (serverConfig.startupPresentation === "headless") {
            const accessInfo = yield* issueHeadlessServeAccessInfo();
            yield* runStartupPhase(
              "headless.output",
              Console.log(formatHeadlessServeOutput(accessInfo)),
            );
          } else {
            const startupBrowserTarget = yield* resolveStartupBrowserTarget;
            if (serverConfig.mode !== "desktop") {
              yield* Effect.logInfo(
                "Authentication required. Open T3 Code using the pairing URL.",
              ).pipe(Effect.annotateLogs({ pairingUrl: startupBrowserTarget }));
            }
            yield* runStartupPhase("browser.open", maybeOpenBrowser(startupBrowserTarget));
          }
        }),
      );

      yield* Effect.logDebug("startup phase: waiting for http listener");
      yield* runStartupPhase("http.wait", Deferred.await(httpListening));
      yield* runStartupPhase(
        "auxiliary-roots.parked",
        options?.awaitAuxiliaryParked ?? Effect.void,
      );

      // This is the prepared boundary. Every dependency has been acquired and
      // every runtime root has confirmed that it is parked before this request.
      const updateOutcome = yield* launcher.prepareTrial;
      yield* runStartupPhase(
        "welcome.publish",
        lifecycleEvents.publish({
          version: 1,
          type: "welcome",
          payload: {
            environment,
            ...welcomeBase,
            bootstrapStatus: serverConfig.autoBootstrapProjectFromCwd ? "pending" : "complete",
          },
        }),
      );
      yield* options?.activate ?? Effect.void;

      yield* Effect.logDebug("Accepting commands");
      // Boards are prepared before any command: interrupted deliveries requeue first.
      if (Option.isSome(delivery)) yield* delivery.value.prepare;
      yield* commandGate.signalCommandReady;
      if (Option.isSome(delivery)) yield* delivery.value.start.pipe(Effect.forkIn(startupLifetime));
      yield* runStartupPhase(
        "ready.publish",
        lifecycleEvents.publish({
          version: 1,
          type: "ready",
          payload: {
            at: DateTime.formatIso(yield* DateTime.now),
            environment,
            ...(updateOutcome === undefined ? {} : { updateOutcome }),
          },
        }),
      );
      yield* Effect.logDebug("startup phase: complete");
    }).pipe(
      Effect.annotateSpans({
        "server.mode": serverConfig.mode,
        "server.port": serverConfig.port,
        "server.host": serverConfig.host ?? "default",
      }),
      Effect.withSpan("server.startup", { kind: "server", root: true }),
    );

    yield* Effect.forkScoped(
      Effect.exit(startup).pipe(
        Effect.flatMap((startupExit) => {
          if (Exit.isSuccess(startupExit)) return Effect.void;
          const error = new ServerRuntimeStartupError({
            mode: serverConfig.mode,
            host: serverConfig.host ?? null,
            port: serverConfig.port,
            cause: startupExit.cause,
          });
          return Effect.logError("server runtime startup failed", {
            cause: startupExit.cause,
          }).pipe(
            Effect.andThen(commandGate.failCommandReady(error)),
            Effect.andThen(options?.abort?.(error) ?? Effect.void),
          );
        }),
      ),
    );

    return {
      getDeliveryStatus: Option.isSome(delivery)
        ? delivery.value.getStatus
        : Effect.succeed({ state: "off" as const, problems: [], heartbeat: 0 }),
      fixDelivery: (id: string) =>
        Option.isSome(delivery)
          ? delivery.value.fix(id)
          : Effect.succeed({ fixed: false, message: "Delivery is off" }),
      awaitCommandReady: commandGate.awaitCommandReady,
      markHttpListening: Deferred.succeed(httpListening, undefined),
      markRunningProviderSessionsForContinuation: markRunningProviderSessionsForContinuation.pipe(
        Effect.provideService(
          ProjectionSnapshotQuery.ProjectionSnapshotQuery,
          projectionSnapshotQuery,
        ),
        Effect.provideService(
          ProviderSessionDirectory.ProviderSessionDirectory,
          providerSessionDirectory,
        ),
      ),
      clearProviderSessionContinuationMarkers: (threadIds) =>
        clearProviderSessionContinuationMarkers(threadIds).pipe(
          Effect.provideService(
            ProviderSessionDirectory.ProviderSessionDirectory,
            providerSessionDirectory,
          ),
        ),
      enqueueCommand: commandGate.enqueueCommand,
    } satisfies ServerRuntimeStartup["Service"];
  });

export const layerWithOptions = (options?: StartupOptions) =>
  Layer.effect(ServerRuntimeStartup, make(options));

export const layer = layerWithOptions();
