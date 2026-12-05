// @effect-diagnostics nodeBuiltinImport:off
import {
  resolveThreadMetadataUpdateForNextTurn,
  threadSettingsErrorMessage,
} from "../../../../web/src/threadModelSave.ts";
import { guardClientTurnStartModelSelection } from "../clientModelSelectionGuard.ts";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import { BoardStore } from "@turnless/board-engine";
import { ensureProjectBoards } from "../../board/AutoProjectBoards.ts";
import { readTreeShown } from "../../coordination/ViewShown.ts";
import { directTree } from "../../coordination/DirectTree.ts";

import {
  ModelSelection,
  ProviderRuntimeEvent,
  ProviderSession,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSetupError,
  type ServerProvider,
  type CodexSubscriptionPolicy,
  type HostPowerSnapshot,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import {
  ApprovalRequestId,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { it as effectIt } from "@effect/vitest";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import { deriveServerPaths, ServerConfig } from "../../config.ts";
import { TextGenerationError } from "@t3tools/contracts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderValidationError,
  ProviderWorkspaceMissingError,
  TurnlessToolUnavailableError,
  type ProviderServiceError,
} from "../../provider/Errors.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../../provider/Services/ProviderService.ts";
import { ProviderAuthService } from "../../provider/Services/ProviderAuthService.ts";
import { makeProviderRegistryMock } from "../../provider/testUtils/providerRegistryMock.ts";
import { ProviderRegistry } from "../../provider/Services/ProviderRegistry.ts";
import { pendingCapacityRequests } from "../../provider/capacityWait.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../ThreadPlanProgress.ts";
import {
  providerErrorLabelFromInstanceHint,
  ProviderCommandReactorLive,
} from "./ProviderCommandReactor.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProviderCommandReactor } from "../Services/ProviderCommandReactor.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";

const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asApprovalRequestId = (value: string): ApprovalRequestId => ApprovalRequestId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);

const assistantQuoteText = "Retain the reconnect backoff.";
const assistantCitation = {
  version: 1 as const,
  environmentId: EnvironmentId.make("source-environment"),
  threadId: ThreadId.make("source-thread"),
  messageId: asMessageId("source-message"),
  text: assistantQuoteText,
  start: 0,
  end: assistantQuoteText.length,
  prefix: "",
  suffix: "",
};

const deriveServerPathsSync = (baseDir: string, devUrl: URL | undefined) =>
  Effect.runSync(deriveServerPaths(baseDir, devUrl).pipe(Effect.provide(NodeServices.layer)));

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = (await Effect.runPromise(Clock.currentTimeMillis)) + timeoutMs;
  const poll = async (): Promise<void> => {
    if (await predicate()) {
      return;
    }
    if ((await Effect.runPromise(Clock.currentTimeMillis)) >= deadline) {
      throw new Error("Timed out waiting for expectation.");
    }
    await Effect.runPromise(Effect.yieldNow);
    return poll();
  };

  return poll();
}

describe("ProviderCommandReactor", () => {
  let runtime: ManagedRuntime.ManagedRuntime<
    | OrchestrationEngineService
    | ProviderCommandReactor
    | ProjectionSnapshotQuery
    | SqlClient.SqlClient
    | HostPowerMonitor.HostPowerMonitor,
    unknown
  > | null = null;
  let scope: Scope.Closeable | null = null;
  const createdStateDirs = new Set<string>();
  const createdBaseDirs = new Set<string>();

  afterEach(async () => {
    if (scope) {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
    scope = null;
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
    for (const stateDir of createdStateDirs) {
      NodeFS.rmSync(stateDir, { recursive: true, force: true });
    }
    createdStateDirs.clear();
    for (const baseDir of createdBaseDirs) {
      NodeFS.rmSync(baseDir, { recursive: true, force: true });
    }
    createdBaseDirs.clear();
  });

  describe("provider error attribution", () => {
    it("uses the current provider instance slug when current instance lookup fails", () => {
      expect(
        providerErrorLabelFromInstanceHint({
          instanceId: "codex_personal",
          modelSelectionInstanceId: "codex",
          sessionProvider: "codex",
        }),
      ).toBe("codex_personal");
    });

    it("uses the desired provider instance slug when desired instance lookup fails", () => {
      expect(
        providerErrorLabelFromInstanceHint({
          instanceId: "claude_openrouter",
        }),
      ).toBe("claude_openrouter");
    });
  });

  async function createHarness(input?: {
    readonly providerSnapshots?: readonly ServerProvider[];
    readonly allowSubscriptionAccountPooling?: boolean;
    readonly refreshInstanceEffect?: (
      id: ProviderInstanceId,
    ) => Effect.Effect<readonly ServerProvider[]>;
    readonly codexSubscriptionPolicy?: CodexSubscriptionPolicy;
    readonly baseDir?: string;
    readonly threadModelSelection?: ModelSelection;
    readonly sessionModelSwitch?: "unsupported" | "in-session";
    readonly requiresNewThreadForModelChange?: boolean;
    readonly unreadableHistory?: boolean;
    readonly titleRegenerationCompletionDispatchFailures?: number;
    readonly titleRegenerationBeforeStart?: "one" | "two";
    readonly serverActivation?: Effect.Effect<void>;
    readonly startPaused?: boolean;
    readonly beforeReadySessionDispatch?: () => Effect.Effect<void>;
    readonly compactThreadEffect?: () => Effect.Effect<void, ProviderAdapterRequestError>;
    readonly interruptTurnEffect?: () => Effect.Effect<void, ProviderAdapterRequestError>;
    readonly stopSessionEffect?: () => Effect.Effect<void, ProviderServiceError>;
    readonly sendTurnEffect?: ProviderServiceShape["sendTurn"];
    readonly startSessionEffect?: (
      session: ProviderSession,
    ) => Effect.Effect<ProviderSession, ProviderServiceError>;
    readonly tryHandlePromptCommandEffect?: ProviderAuthService["Service"]["tryHandlePromptCommand"];
    /** Run the reactor on a TestClock set to the current time. */
    readonly testClock?: boolean;
    readonly treeRoot?: string;
    readonly threadId?: string;
  }) {
    const now = "2026-01-01T00:00:00.000Z";
    const baseDir =
      input?.baseDir ?? NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-reactor-"));
    createdBaseDirs.add(baseDir);
    const { stateDir } = deriveServerPathsSync(baseDir, undefined);
    createdStateDirs.add(stateDir);
    const runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());
    const providerChanges = Effect.runSync(PubSub.unbounded<readonly ServerProvider[]>());
    const tryHandlePromptCommand = vi.fn<ProviderAuthService["Service"]["tryHandlePromptCommand"]>(
      input?.tryHandlePromptCommandEffect ?? (() => Effect.succeed(false)),
    );
    let nextSessionIndex = 1;
    const runtimeSessions: Array<ProviderSession> = [];
    const modelSelection = input?.threadModelSelection ?? {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    };
    const startSessionEffect = input?.startSessionEffect;
    const startSession = vi.fn((_: unknown, input: unknown) => {
      const sessionIndex = nextSessionIndex++;
      const resumeCursor =
        typeof input === "object" && input !== null && "resumeCursor" in input
          ? input.resumeCursor
          : undefined;
      const threadId =
        typeof input === "object" &&
        input !== null &&
        "threadId" in input &&
        typeof input.threadId === "string"
          ? ThreadId.make(input.threadId)
          : ThreadId.make(`thread-${sessionIndex}`);
      const inputModelSelection =
        typeof input === "object" && input !== null && "modelSelection" in input
          ? (input.modelSelection as ModelSelection | undefined)
          : undefined;
      const providerInstanceId =
        typeof input === "object" && input !== null && "providerInstanceId" in input
          ? (input.providerInstanceId as ProviderInstanceId | undefined)
          : inputModelSelection?.instanceId;
      const provider =
        typeof input === "object" &&
        input !== null &&
        "provider" in input &&
        typeof input.provider === "string"
          ? (input.provider as ProviderSession["provider"])
          : ProviderDriverKind.make(inputModelSelection?.instanceId ?? modelSelection.instanceId);
      const session: ProviderSession = {
        provider,
        ...(providerInstanceId ? { providerInstanceId } : {}),
        status: "ready" as const,
        runtimeMode:
          typeof input === "object" &&
          input !== null &&
          "runtimeMode" in input &&
          (input.runtimeMode === "approval-required" || input.runtimeMode === "full-access")
            ? input.runtimeMode
            : "full-access",
        ...(typeof input === "object" &&
        input !== null &&
        "cwd" in input &&
        typeof input.cwd === "string"
          ? { cwd: input.cwd }
          : {}),
        ...((inputModelSelection?.model ?? modelSelection.model)
          ? { model: inputModelSelection?.model ?? modelSelection.model }
          : {}),
        threadId,
        resumeCursor: resumeCursor ?? { opaque: `resume-${sessionIndex}` },
        createdAt: now,
        updatedAt: now,
      };
      return (startSessionEffect?.(session) ?? Effect.succeed(session)).pipe(
        Effect.tap((startedSession) =>
          Effect.sync(() => {
            runtimeSessions.push(startedSession);
          }),
        ),
      );
    });
    const sendTurn = vi.fn<ProviderServiceShape["sendTurn"]>(
      (request, options) =>
        input?.sendTurnEffect?.(request, options) ??
        Effect.succeed({
          threadId: ThreadId.make("thread-1"),
          turnId: asTurnId("turn-1"),
        }),
    );
    const compactThread = vi.fn((_: ThreadId) => input?.compactThreadEffect?.() ?? Effect.void);
    const interruptTurn = vi.fn((_: unknown) => input?.interruptTurnEffect?.() ?? Effect.void);
    const respondToRequest = vi.fn<ProviderServiceShape["respondToRequest"]>(() => Effect.void);
    const respondToUserInput = vi.fn<ProviderServiceShape["respondToUserInput"]>(() => Effect.void);
    const stopSession = vi.fn((stopInput: unknown) =>
      (input?.stopSessionEffect?.() ?? Effect.void).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            const threadId =
              typeof stopInput === "object" && stopInput !== null && "threadId" in stopInput
                ? (stopInput as { threadId?: ThreadId }).threadId
                : undefined;
            if (!threadId) {
              return;
            }
            const index = runtimeSessions.findIndex((session) => session.threadId === threadId);
            if (index >= 0) {
              runtimeSessions.splice(index, 1);
            }
          }),
        ),
      ),
    );
    const renameBranch = vi.fn((input: unknown) =>
      Effect.succeed({
        branch:
          typeof input === "object" &&
          input !== null &&
          "newBranch" in input &&
          typeof input.newBranch === "string"
            ? input.newBranch
            : "renamed-branch",
      }),
    );
    const pruneWorktrees = vi.fn((_: { readonly cwd: string }) => Effect.void);
    const createWorktree = vi.fn(
      (input: { readonly refName: string; readonly path: string | null }) =>
        Effect.succeed({ worktree: { path: input.path ?? "", refName: input.refName } }),
    );
    const refreshStatus = vi.fn((_: string) =>
      Effect.succeed({
        isRepo: true,
        hasPrimaryRemote: true,
        isDefaultRef: false,
        refName: "renamed-branch",
        hasWorkingTreeChanges: false,
        workingTree: {
          files: [],
          insertions: 0,
          deletions: 0,
        },
        hasUpstream: true,
        aheadCount: 0,
        behindCount: 0,
        pr: null,
      }),
    );
    const generateBranchName = vi.fn<TextGeneration["Service"]["generateBranchName"]>((_) =>
      Effect.fail(
        new TextGenerationError({
          operation: "generateBranchName",
          detail: "disabled in test harness",
        }),
      ),
    );
    const generateThreadTitle = vi.fn<TextGeneration["Service"]["generateThreadTitle"]>((_) =>
      Effect.fail(
        new TextGenerationError({
          operation: "generateThreadTitle",
          detail: "disabled in test harness",
        }),
      ),
    );
    const providerSnapshots = input?.providerSnapshots ?? [
      { instanceId: ProviderInstanceId.make("claudeAgent") },
      {
        instanceId: modelSelection.instanceId,
        ...(input?.requiresNewThreadForModelChange === true
          ? { requiresNewThreadForModelChange: true }
          : {}),
      },
    ];

    const unsupported = () => Effect.die(new Error("Unsupported provider call in test")) as never;
    const service: ProviderServiceShape = {
      startSession: startSession as ProviderServiceShape["startSession"],
      sendTurn: sendTurn as ProviderServiceShape["sendTurn"],
      compactThread,
      interruptTurn: interruptTurn as ProviderServiceShape["interruptTurn"],
      respondToRequest: respondToRequest as ProviderServiceShape["respondToRequest"],
      respondToUserInput: respondToUserInput as ProviderServiceShape["respondToUserInput"],
      stopSession: stopSession as ProviderServiceShape["stopSession"],
      listSessions: () => Effect.succeed(runtimeSessions),
      getCapabilities: (_provider) =>
        Effect.succeed({
          sessionModelSwitch: input?.sessionModelSwitch ?? "in-session",
        }),
      assertConversationRollbackSupported: () => unsupported(),
      // Delivered tasks are admitted only once the account's Turnless tool is configured.
      getTurnlessToolReadiness: () => Effect.succeed({ state: "configured" as const }),
      getInstanceInfo: (instanceId) => {
        const raw = String(instanceId);
        const driverKind = ProviderDriverKind.make(
          raw.startsWith("claude")
            ? "claudeAgent"
            : raw.startsWith("codex")
              ? "codex"
              : raw.startsWith("antigravity")
                ? "antigravity"
                : raw,
        );
        return Effect.succeed({
          instanceId,
          driverKind,
          displayName: undefined,
          enabled: true,
          continuationIdentity: {
            driverKind,
            continuationKey:
              driverKind === ProviderDriverKind.make("codex")
                ? "codex:home:/shared-codex"
                : `${driverKind}:instance:${instanceId}`,
          },
        });
      },
      rollbackConversation: () => unsupported(),
      uploadFeedback: () => unsupported(),
      get streamEvents() {
        return Stream.fromPubSub(runtimeEventPubSub);
      },
    };

    const orchestrationLayer = OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(ThreadBackgroundLiveness.layer),
      Layer.provide(ThreadPlanProgress.layer),
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(RepositoryIdentityResolver.layer),
      Layer.provide(SqlitePersistenceMemory),
    );
    const projectionSnapshotLayer = OrchestrationProjectionSnapshotQueryLive.pipe(
      Layer.provide(ThreadBackgroundLiveness.layer),
      Layer.provide(ThreadPlanProgress.layer),
      Layer.provide(RepositoryIdentityResolver.layer),
      Layer.provide(SqlitePersistenceMemory),
    );
    let titleRegenerationCompletionDispatchAttempts = 0;
    const reactorOrchestrationLayer = Layer.effect(
      OrchestrationEngineService,
      Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        return {
          readAdmissions: engine.readAdmissions!,
          pauseAdmissions: engine.pauseAdmissions!,
          resumeAdmissions: engine.resumeAdmissions!,
          awaitAdmissionsOpen: engine.awaitAdmissionsOpen!,
          readEvents: engine.readEvents,
          readThreadEvents: engine.readThreadEvents,
          getThreadReplayStats: engine.getThreadReplayStats,
          dispatch: (command, options) => {
            if (command.type === "thread.title.regeneration.complete") {
              titleRegenerationCompletionDispatchAttempts += 1;
              if (
                titleRegenerationCompletionDispatchAttempts <=
                (input?.titleRegenerationCompletionDispatchFailures ?? 0)
              ) {
                return Effect.die(new Error("Injected title regeneration completion failure"));
              }
            }
            return (
              command.type === "thread.session.set" && command.session.status === "ready"
                ? (input?.beforeReadySessionDispatch?.() ?? Effect.void)
                : Effect.void
            ).pipe(Effect.andThen(engine.dispatch(command, options)));
          },
          get streamDomainEvents() {
            return engine.streamDomainEvents;
          },
          subscribeDomainEvents: engine.subscribeDomainEvents,
          latestSequence: engine.latestSequence,
        } satisfies OrchestrationEngineService["Service"];
      }),
    ).pipe(Layer.provide(orchestrationLayer));
    const layer = ProviderCommandReactorLive.pipe(
      Layer.provideMerge(reactorOrchestrationLayer),
      Layer.provideMerge(projectionSnapshotLayer),
      Layer.provideMerge(Layer.succeed(ProviderService, service)),
      Layer.provide(Layer.mock(ProviderAuthService, { tryHandlePromptCommand })),
      Layer.provideMerge(
        Layer.succeed(ProviderRegistry, {
          ...makeProviderRegistryMock(providerSnapshots as never),
          ...(input?.refreshInstanceEffect ? { refreshInstance: input.refreshInstanceEffect } : {}),
          streamChanges: Stream.fromPubSub(providerChanges),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          renameBranch,
          pruneWorktrees,
          createWorktree,
        } satisfies Partial<GitWorkflowService.GitWorkflowService["Service"]>),
      ),
      Layer.provideMerge(
        Layer.succeed(VcsStatusBroadcaster, {
          getStatus: () => Effect.die("getStatus should not be called in this test"),
          refreshLocalStatus: () =>
            Effect.die("refreshLocalStatus should not be called in this test"),
          refreshStatus,
          refreshPullRequestStatus: () =>
            Effect.die("refreshPullRequestStatus should not be called in this test"),
          streamStatus: () => Stream.die("streamStatus should not be called in this test"),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(TextGeneration, {
          generateBranchName,
          generateThreadTitle,
        }),
      ),
      Layer.provideMerge(
        ServerSettingsService.layerTest({
          allowSubscriptionAccountPooling: input?.allowSubscriptionAccountPooling ?? false,
          ...(input?.codexSubscriptionPolicy
            ? { codexSubscriptionPolicy: input.codexSubscriptionPolicy }
            : {}),
        }),
      ),
      Layer.provideMerge(HostPowerMonitor.layerTest),
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
      Layer.provideMerge(Layer.succeed(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: input?.treeRoot })),
      Layer.provideMerge(NodeServices.layer),
    );
    runtime = ManagedRuntime.make(
      input?.testClock ? layer.pipe(Layer.provideMerge(TestClock.layer())) : layer,
    );
    if (input?.testClock)
      await runtime.runPromise(TestClock.setTime(DateTime.toEpochMillis(DateTime.nowUnsafe())));

    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
    const reactor = await runtime.runPromise(Effect.service(ProviderCommandReactor));
    const runEffect = <A, E>(effect: Effect.Effect<A, E>) => runtime!.runPromise(effect);

    await Effect.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-create"),
        projectId: asProjectId("project-1"),
        title: "Provider Project",
        workspaceRoot: "/tmp/provider-project",
        defaultModelSelection: modelSelection,
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create"),
        threadId: ThreadId.make(input?.threadId ?? "thread-1"),
        projectId: asProjectId("project-1"),
        title: "Thread",
        modelSelection: modelSelection,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt: now,
      }),
    );
    if (input?.unreadableHistory === true) {
      // Metadata commands must not decode this unrelated message body.
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO projection_thread_messages (
              message_id, thread_id, turn_id, role, text, attachments_json,
              is_streaming, created_at, updated_at
            ) VALUES (
              'old-unreadable-message', 'thread-1', NULL, 'assistant',
              'Old assistant output', 'invalid json', 0, ${now}, ${now}
            )
          `;
        }),
      );
    }
    if (input?.titleRegenerationBeforeStart === "two") {
      await Effect.runPromise(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-thread-create-2"),
          threadId: ThreadId.make("thread-2"),
          projectId: asProjectId("project-1"),
          title: "Thread 2",
          modelSelection: modelSelection,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt: now,
        }),
      );
    }
    const titleRegenerationThreadIds =
      input?.titleRegenerationBeforeStart === "two"
        ? [ThreadId.make("thread-1"), ThreadId.make("thread-2")]
        : input?.titleRegenerationBeforeStart === "one"
          ? [ThreadId.make("thread-1")]
          : [];
    for (const [index, threadId] of titleRegenerationThreadIds.entries()) {
      await Effect.runPromise(
        engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make(
            `cmd-thread-title-regeneration-before-reactor-start-${index + 1}`,
          ),
          threadId,
          regenerateTitle: true,
        }),
      );
    }

    if (input?.startPaused) await runEffect(engine.pauseAdmissions!("maintenance-test", 0));
    scope = await Effect.runPromise(Scope.make("sequential"));
    // Started in the runtime, so its background work shares the runtime's clock.
    await runtime.runPromise(
      reactor
        .start()
        .pipe(
          Scope.provide(scope),
          Effect.provideService(ServerActivation, input?.serverActivation),
        ),
    );
    const drain = () => Effect.runPromise(reactor.drain);

    return {
      engine,
      maintenanceWork: () => runEffect(reactor.readMaintenanceWork!),
      capacityChanged: () =>
        Effect.runPromise(PubSub.publish(providerChanges, providerSnapshots as never)),
      pendingCapacity: () => runtime!.runPromise(pendingCapacityRequests),
      reportHostPower: (snapshot: HostPowerSnapshot) =>
        runtime!.runPromise(
          Effect.flatMap(Effect.service(HostPowerMonitor.HostPowerMonitor), (monitor) =>
            monitor.report(snapshot),
          ),
        ),
      restartReactor: async () => {
        await Effect.runPromise(Scope.close(scope!, Exit.void));
        scope = await Effect.runPromise(Scope.make("sequential"));
        await runtime!.runPromise(
          reactor
            .start()
            .pipe(Scope.provide(scope), Effect.provideService(ServerActivation, undefined)),
        );
      },
      snapshotQuery,
      readModel: () => Effect.runPromise(snapshotQuery.getSnapshot()),
      readPendingTurnStarts: () =>
        runtime!.runPromise(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<{ readonly threadId: string }>`
              SELECT thread_id AS "threadId"
              FROM projection_turns
              WHERE turn_id IS NULL AND state = 'pending'
            `;
          }),
        ),
      tryHandlePromptCommand,
      startSession,
      sendTurn,
      compactThread,
      interruptTurn,
      respondToRequest,
      respondToUserInput,
      stopSession,
      renameBranch,
      pruneWorktrees,
      createWorktree,
      refreshStatus,
      generateBranchName,
      generateThreadTitle,
      runtimeSessions,
      stateDir,
      drain,
      runEffect,
      get titleRegenerationCompletionDispatchAttempts() {
        return titleRegenerationCompletionDispatchAttempts;
      },
    };
  }

  it("persisted maintenance pause defers startup capacity refresh without blocking quiescence", async () => {
    const harness = await createHarness({ startPaused: true });
    await harness.drain();
    expect(await harness.maintenanceWork()).toEqual({ parked: 0, drained: true });
    expect(harness.sendTurn).not.toHaveBeenCalled();
    await harness.runEffect(harness.engine.resumeAdmissions!(1, "maintenance-test"));
    await harness.drain();
    expect(await harness.maintenanceWork()).toEqual({ parked: 0, drained: true });
  });

  it("real provider intents parked behind maintenance still block quiescence", async () => {
    const activation = await Effect.runPromise(Deferred.make<void>());
    const harness = await createHarness({ serverActivation: Deferred.await(activation) });
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("maintenance-queued-start"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: MessageId.make("maintenance-message"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await harness.runEffect(harness.engine.pauseAdmissions!("maintenance-test", 0));
    await Effect.runPromise(Deferred.succeed(activation, undefined));
    await vi.waitFor(async () => expect((await harness.maintenanceWork()).parked).toBe(1));
    expect(harness.sendTurn).not.toHaveBeenCalled();
  });

  effectIt.effect.each(["new", "ready", "stopped"] as const)(
    "handles sign-out for a %s thread before worktree repair, text helpers, or startup",
    (sessionStatus) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("antigravity-personal");
        const handled = yield* Deferred.make<void>();
        const harness = yield* Effect.promise(() =>
          createHarness({
            threadModelSelection: { instanceId, model: "gemini-3.1-pro" },
            tryHandlePromptCommandEffect: () =>
              Deferred.succeed(handled, undefined).pipe(Effect.as(true)),
          }),
        );
        const threadId = ThreadId.make("thread-1");
        const createdAt = "2026-01-01T00:00:00.000Z";
        if (sessionStatus !== "new") {
          yield* harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-sign-out-bound-session"),
            threadId,
            session: {
              threadId,
              providerInstanceId: instanceId,
              providerName: "antigravity",
              status: sessionStatus,
              runtimeMode: "approval-required",
              activeTurnId: null,
              lastError: null,
              updatedAt: createdAt,
            },
            createdAt,
          });
        }
        yield* harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-sign-out-worktree"),
          threadId,
          title: "New thread",
          branch: "t3code/1234abcd",
          worktreePath: NodePath.join(harness.stateDir, "missing-worktree"),
        });

        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-provider-sign-out"),
          threadId,
          message: {
            messageId: MessageId.make("message-provider-sign-out"),
            role: "user",
            text: "/logout",
            attachments: [],
          },
          modelSelection: {
            instanceId:
              sessionStatus === "new" ? instanceId : ProviderInstanceId.make("antigravity-other"),
            model: "gemini-3.1-pro",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        });
        yield* Deferred.await(handled);
        yield* Effect.promise(() => harness.drain());

        const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
          (entry) => entry.id === threadId,
        );
        expect(thread?.session).toMatchObject({
          status: "stopped",
          providerName: "antigravity",
          providerInstanceId: instanceId,
          activeTurnId: null,
          lastError: null,
        });
        expect(thread?.messages.map((message) => message.text)).toEqual(["/logout"]);
        expect(thread?.activities).toContainEqual(
          expect.objectContaining({ kind: "provider.auth.signed-out", tone: "info", turnId: null }),
        );
        expect(yield* Effect.promise(() => harness.readPendingTurnStarts())).toEqual([]);
        expect(harness.tryHandlePromptCommand).toHaveBeenCalledWith({
          instanceId,
          text: "/logout",
          hasAttachments: false,
        });
        expect(harness.pruneWorktrees).not.toHaveBeenCalled();
        expect(harness.createWorktree).not.toHaveBeenCalled();
        expect(harness.generateThreadTitle).not.toHaveBeenCalled();
        expect(harness.generateBranchName).not.toHaveBeenCalled();
        expect(harness.startSession).not.toHaveBeenCalled();
        expect(harness.sendTurn).not.toHaveBeenCalled();
      }),
  );

  effectIt.effect("clears a failed sign-out request without sending it as a prompt", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("antigravity-personal");
      const handled = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          threadModelSelection: { instanceId, model: "gemini-3.1-pro" },
          tryHandlePromptCommandEffect: () =>
            Deferred.succeed(handled, undefined).pipe(
              Effect.andThen(
                Effect.fail(
                  new ProviderSetupError({
                    instanceId,
                    operation: "logout",
                    detail: "The provider could not sign out. Try again.",
                  }),
                ),
              ),
            ),
        }),
      );
      const threadId = ThreadId.make("thread-1");

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-provider-sign-out-failed"),
        threadId,
        message: {
          messageId: MessageId.make("message-provider-sign-out-failed"),
          role: "user",
          text: "/logout",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      yield* Deferred.await(handled);
      yield* Effect.promise(() => harness.drain());

      const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(thread?.session).toMatchObject({
        status: "error",
        activeTurnId: null,
        lastError: expect.stringContaining("The provider could not sign out. Try again."),
      });
      expect(thread?.activities).toContainEqual(
        expect.objectContaining({ kind: "provider.turn.start.failed", tone: "error" }),
      );
      expect(
        thread?.activities.some((activity) => activity.kind === "provider.auth.signed-out"),
      ).toBe(false);
      expect(yield* Effect.promise(() => harness.readPendingTurnStarts())).toEqual([]);
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
    }),
  );

  effectIt.effect.each([
    { label: "a command mention", text: "What does /logout do?", attachments: [] },
    {
      label: "a command with an attachment",
      text: "/logout",
      attachments: [
        {
          type: "file" as const,
          id: "attached-notes",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 8,
        },
      ],
    },
    { label: "another provider's command", text: "/logout", attachments: [] },
  ])("sends $label when the provider auth handler leaves it unhandled", ({ text, attachments }) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          startSessionEffect: (session) =>
            Deferred.succeed(started, undefined).pipe(Effect.as(session)),
        }),
      );

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-provider-command-unhandled"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: MessageId.make("message-provider-command-unhandled"),
          role: "user",
          text,
          attachments,
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      yield* Deferred.await(started);
      yield* Effect.promise(() => harness.drain());

      expect(harness.tryHandlePromptCommand).toHaveBeenCalledWith({
        instanceId: ProviderInstanceId.make("codex"),
        text,
        hasAttachments: attachments.length > 0,
      });
      expect(harness.sendTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          input: text,
          ...(attachments.length > 0 ? { attachments } : {}),
        }),
      );
    }),
  );

  it.each(["ordinary", "slash", "compact", "unsupported", "stale-credits", "opt-in"] as const)(
    "enforces subscription admission for %s sends",
    async (scenario) => {
      const now = DateTime.formatIso(DateTime.nowUnsafe());
      const providers: ServerProvider[] = [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated", type: "chatgpt" },
          checkedAt: now,
          continuation: { groupKey: "shared" },
          models: [{ slug: "gpt-5-codex", name: "Codex", isCustom: false, capabilities: null }],
          skills: [],
          slashCommands: [],
          usageLimits: {
            checkedAt: now,
            credits: { hasCredits: true, unlimited: false },
            creditsCheckedAt: scenario === "stale-credits" ? "2020-01-01T00:00:00Z" : now,
            ...(scenario === "unsupported"
              ? { unavailable: { reason: "unsupported" as const } }
              : {}),
            windows: [
              {
                id: "primary",
                kind: "session",
                label: "Session",
                usedPercent: 95,
                resetsAt: DateTime.formatIso(DateTime.add(DateTime.nowUnsafe(), { hours: 1 })),
              },
            ],
          },
        },
      ];
      const harness = await createHarness({
        providerSnapshots: providers,
        codexSubscriptionPolicy: {
          thresholdPercent: 95,
          allowCredits: ["opt-in", "stale-credits"].includes(scenario),
        },
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("subscription-policy"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("subscription-input"),
            role: "user",
            text:
              scenario === "slash"
                ? "/review current changes"
                : scenario === "compact"
                  ? "/compact"
                  : "continue work",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: now,
        }),
      );
      if (scenario === "opt-in") await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      else await waitFor(async () => (await harness.pendingCapacity()).length === 1);
      await harness.drain();
      expect(harness.sendTurn).toHaveBeenCalledTimes(scenario === "opt-in" ? 1 : 0);
      expect(harness.interruptTurn).not.toHaveBeenCalled();
      expect(harness.compactThread).not.toHaveBeenCalled();
      if (scenario !== "opt-in") {
        expect(harness.startSession).not.toHaveBeenCalled();
        const snapshot = await harness.readModel();
        expect(
          snapshot.threads[0]?.activities.some(
            (a) =>
              a.kind === "provider.capacity.waiting" && a.summary.includes("subscription quota"),
          ),
        ).toBe(true);
      }
    },
  );

  const subscriptionProviders = (usedPercent: number): ServerProvider[] =>
    ["codex", "codex_spare"].map((id) => ({
      instanceId: ProviderInstanceId.make(id),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated", type: "chatgpt" },
      checkedAt: DateTime.formatIso(DateTime.nowUnsafe()),
      continuation: { groupKey: "shared" },
      models: [{ slug: "gpt-5-codex", name: "Codex", isCustom: false, capabilities: null }],
      skills: [],
      slashCommands: [],
      usageLimits: {
        checkedAt: DateTime.formatIso(DateTime.nowUnsafe()),
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "Session",
            usedPercent,
            resetsAt: DateTime.formatIso(DateTime.add(DateTime.nowUnsafe(), { hours: 1 })),
          },
        ],
      },
    }));
  it.each([
    { model: "gpt-5-codex", account: "codex_spare" },
    { model: "gpt-5-mini", account: "codex_spare" },
  ])(
    "keeps a compatible last account while running the saved model ($model)",
    async ({ model, account }) => {
      const providers = subscriptionProviders(20).map((provider) => ({
        ...provider,
        models: [
          ...provider.models,
          { slug: "gpt-5-mini", name: "Mini", isCustom: false, capabilities: null },
        ],
      }));
      const harness = await createHarness({
        allowSubscriptionAccountPooling: true,
        providerSnapshots: providers,
      });
      const now = DateTime.formatIso(DateTime.nowUnsafe());
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          modelChangeGuard: {
            sourceThreadId: ThreadId.make("thread-1"),
            expectedModelSelection: (await harness.readModel()).threads[0]!.modelSelection,
          },
          commandId: CommandId.make("pool-save-model"),
          threadId: ThreadId.make("thread-1"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model },
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("last-account"),
          threadId: ThreadId.make("thread-1"),
          createdAt: now,
          session: {
            threadId: ThreadId.make("thread-1"),
            status: "ready",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex_spare"),
            activeTurnId: null,
            lastError: null,
            runtimeMode: "approval-required",
            updatedAt: now,
          },
        }),
      );
      // The composer sends the thread's own account and model with every turn.
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("same-model"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("same-model-input"),
            role: "user",
            text: "continue",
            attachments: [],
          },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model },
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: now,
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      expect(harness.sendTurn.mock.calls[0]?.[0].modelSelection).toMatchObject({
        instanceId: account,
        model,
      });
    },
  );
  it("starts on an unknown account without waiting for a stalled refresh", async () => {
    const providers: ServerProvider[] = subscriptionProviders(20).map((p) => ({
      ...p,
      usageLimits: undefined,
    }));
    const started: string[] = [];
    const harness = await createHarness({
      allowSubscriptionAccountPooling: true,
      providerSnapshots: providers,
      refreshInstanceEffect: (id) =>
        Effect.gen(function* () {
          started.push(id);
          if (id === "codex") return yield* Effect.never;
          providers[1] = subscriptionProviders(20)[1]!;
          return providers;
        }),
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("parallel-capacity"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("parallel-capacity-input"),
          role: "user",
          text: "continue",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: DateTime.formatIso(DateTime.nowUnsafe()),
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await waitFor(() => started.includes("codex"));
    expect(harness.sendTurn.mock.calls[0]?.[0].modelSelection?.instanceId).toBe("codex");
  });
  it("refreshes aging capacity without blocking starts or duplicating account probes", async () => {
    const providers = subscriptionProviders(20);
    const old = DateTime.formatIso(DateTime.add(DateTime.nowUnsafe(), { seconds: -70 }));
    providers[0] = {
      ...providers[0]!,
      usageLimits: { ...providers[0]!.usageLimits!, checkedAt: old },
    };
    const refreshed: string[] = [];
    const harness = await createHarness({
      providerSnapshots: providers,
      refreshInstanceEffect: (id) =>
        Effect.sync(() => {
          refreshed.push(id);
        }).pipe(Effect.andThen(Effect.never)),
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("aging-thread-create"),
        threadId: ThreadId.make("thread-2"),
        projectId: asProjectId("project-1"),
        title: "Second capacity probe",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        branch: null,
        worktreePath: null,
        createdAt: DateTime.formatIso(DateTime.nowUnsafe()),
      }),
    );
    for (const id of ["thread-1", "thread-2"]) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`aging-${id}`),
          threadId: ThreadId.make(id),
          message: {
            messageId: asMessageId(`aging-input-${id}`),
            role: "user",
            text: "continue",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: DateTime.formatIso(DateTime.nowUnsafe()),
        }),
      );
    }
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    await harness.drain();
    expect(refreshed).toEqual(["codex"]);
  });
  it.each(["unsupported", "available-without-reset"] as const)(
    "starts without needlessly refreshing %s usage",
    async (kind) => {
      const [provider] = subscriptionProviders(20);
      const usage = provider!.usageLimits!;
      const providers = [
        {
          ...provider!,
          usageLimits:
            kind === "unsupported"
              ? { ...usage, windows: [], unavailable: { reason: "unsupported" as const } }
              : {
                  ...usage,
                  windows: usage.windows.map(({ resetsAt: _reset, ...window }) => window),
                },
        },
      ];
      let probes = 0;
      const harness = await createHarness({
        providerSnapshots: providers,
        refreshInstanceEffect: () =>
          Effect.sync(() => {
            probes++;
            return providers;
          }),
      });
      const now = DateTime.formatIso(DateTime.nowUnsafe());
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`no-probe-${kind}`),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId(`no-probe-input-${kind}`),
            role: "user",
            text: "continue",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: now,
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await harness.drain();
      expect(probes).toBe(0);
    },
  );
  it("starts a Claude turn while its unavailable usage probe never answers", async () => {
    const instanceId = ProviderInstanceId.make("claude_slow");
    const model = "claude-opus-5-5";
    const now = DateTime.formatIso(DateTime.nowUnsafe());
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "warning",
      auth: { status: "authenticated" },
      checkedAt: now,
      models: [{ slug: model, name: "Claude Opus", isCustom: false, capabilities: null }],
      skills: [],
      slashCommands: [],
      usageLimits: { checkedAt: now, windows: [], unavailable: { reason: "probeFailed" } },
    };
    let probes = 0;
    const harness = await createHarness({
      threadModelSelection: { instanceId, model },
      providerSnapshots: [provider],
      refreshInstanceEffect: () =>
        Effect.sync(() => {
          probes++;
        }).pipe(Effect.andThen(Effect.never)),
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("unknown-usage-start"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("unknown-usage-input"),
          role: "user",
          text: "continue",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: now,
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await waitFor(() => probes === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0].input).toBe("continue");
    expect(await harness.pendingCapacity()).toEqual([]);
  });

  it("starts after a failed usage probe without creating a capacity hold", async () => {
    const probeMessage =
      "Codex app-server provider probe failed: workspace routing discovery failed.";
    const account = (checkedAt: string, healthy: boolean): ServerProvider => ({
      ...subscriptionProviders(20)[0]!,
      status: healthy ? "ready" : "warning",
      checkedAt,
      ...(healthy ? {} : { message: probeMessage }),
      usageLimits: healthy
        ? {
            checkedAt,
            windows: [
              {
                id: "primary",
                kind: "session",
                label: "Session",
                usedPercent: 20,
                resetsAt: DateTime.formatIso(
                  DateTime.add(DateTime.makeUnsafe(checkedAt), { hours: 1 }),
                ),
              },
            ],
          }
        : {
            checkedAt,
            windows: [],
            unavailable: { reason: "probeFailed", message: probeMessage },
          },
    });
    // The account kept its models and sign-in when its probe failed in a dark wake.
    const providers = [account("2026-01-01T00:00:00.000Z", false)];
    let reachable = false;
    const probes: number[] = [];
    const harness = await createHarness({
      testClock: true,
      providerSnapshots: providers,
      refreshInstanceEffect: () =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          probes.push(DateTime.toEpochMillis(now));
          providers[0] = account(DateTime.formatIso(now), reachable);
          return providers;
        }),
    });
    const startedAt = await harness.runEffect(Clock.currentTimeMillis);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("held-capacity"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("held-capacity-input"),
          role: "user",
          text: "continue",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: DateTime.formatIso(DateTime.makeUnsafe(startedAt)),
      }),
    );
    await waitFor(() => probes.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.drain();
    expect(await harness.pendingCapacity()).toEqual([]);
    const activities = (await harness.readModel()).threads[0]?.activities ?? [];
    expect(activities.some((a) => a.kind === "provider.capacity.waiting")).toBe(false);
    expect(activities.some((a) => a.kind === "provider.capacity.claimed")).toBe(true);
  });

  it("starts while a background account probe times out without repeating the turn", async () => {
    const now = DateTime.formatIso(DateTime.nowUnsafe());
    const providers: ServerProvider[] = subscriptionProviders(20)
      .slice(0, 1)
      .map((provider) => ({
        ...provider,
        status: "warning" as const,
        usageLimits: {
          checkedAt: now,
          windows: [],
          unavailable: { reason: "probeFailed" as const, message: "connection timed out" },
        },
      }));
    let probes = 0;
    const harness = await createHarness({
      testClock: true,
      allowSubscriptionAccountPooling: false,
      providerSnapshots: providers,
      refreshInstanceEffect: () => {
        probes++;
        if (probes === 1) return Effect.never;
        return Effect.sync(() => {
          providers[0] = {
            ...providers[0]!,
            status: "ready",
            checkedAt: DateTime.formatIso(DateTime.nowUnsafe()),
            usageLimits: {
              checkedAt: DateTime.formatIso(DateTime.nowUnsafe()),
              windows: [
                {
                  id: "primary",
                  kind: "session",
                  label: "Session",
                  usedPercent: 20,
                  resetsAt: DateTime.formatIso(DateTime.add(DateTime.nowUnsafe(), { hours: 1 })),
                },
              ],
            },
          };
          return providers;
        });
      },
    });
    const startedAt = await harness.runEffect(Clock.currentTimeMillis);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("held-capacity-timeout"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("held-capacity-timeout-input"),
          role: "user",
          text: "continue",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: DateTime.formatIso(DateTime.makeUnsafe(startedAt)),
      }),
    );
    await waitFor(() => probes === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.runEffect(TestClock.adjust("120 seconds"));
    await harness.drain();
    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    expect(await harness.pendingCapacity()).toEqual([]);
  });

  it("lets a 90-second background probe finish after the turn starts", async () => {
    const now = DateTime.formatIso(DateTime.nowUnsafe());
    const providers: ServerProvider[] = subscriptionProviders(20)
      .slice(0, 1)
      .map((provider) => ({
        ...provider,
        status: "warning" as const,
        usageLimits: {
          checkedAt: now,
          windows: [],
          unavailable: { reason: "probeFailed" as const, message: "connection timed out" },
        },
      }));
    let probes = 0;
    let firstProbeCompleted = false;
    const harness = await createHarness({
      testClock: true,
      allowSubscriptionAccountPooling: false,
      providerSnapshots: providers,
      refreshInstanceEffect: () => {
        probes++;
        const first = probes === 1;
        return Effect.sleep("90 seconds").pipe(
          Effect.andThen(
            Effect.sync(() => {
              if (first) firstProbeCompleted = true;
              providers[0] = {
                ...providers[0]!,
                status: "ready",
                checkedAt: DateTime.formatIso(DateTime.nowUnsafe()),
                usageLimits: {
                  checkedAt: DateTime.formatIso(DateTime.nowUnsafe()),
                  windows: [
                    {
                      id: "primary",
                      kind: "session",
                      label: "Session",
                      usedPercent: 20,
                      resetsAt: DateTime.formatIso(
                        DateTime.add(DateTime.nowUnsafe(), { hours: 1 }),
                      ),
                    },
                  ],
                },
              };
              return providers;
            }),
          ),
        );
      },
    });
    const startedAt = await harness.runEffect(Clock.currentTimeMillis);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("held-capacity-timeout"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("held-capacity-timeout-input"),
          role: "user",
          text: "continue",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: DateTime.formatIso(DateTime.makeUnsafe(startedAt)),
      }),
    );
    await waitFor(() => probes === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(firstProbeCompleted).toBe(false);
    await harness.runEffect(TestClock.adjust("75 seconds"));
    expect(firstProbeCompleted).toBe(false);
    await harness.runEffect(TestClock.adjust("15 seconds"));
    await waitFor(() => firstProbeCompleted);
    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
  });

  it("admits a held turn again when its known reset passes, with nothing else to wake it", async () => {
    const instanceId = ProviderInstanceId.make("claude_a");
    const model = "claude-opus-5-5";
    const now = DateTime.formatIso(DateTime.nowUnsafe());
    const harness = await createHarness({
      testClock: true,
      threadModelSelection: { instanceId, model },
      providerSnapshots: [
        {
          instanceId,
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: now,
          models: [{ slug: model, name: "Claude Opus", isCustom: false, capabilities: null }],
          skills: [],
          slashCommands: [],
          usageLimits: { checkedAt: now, windows: [], unavailable: { reason: "unsupported" } },
        },
      ],
    });
    const startedAt = await harness.runEffect(Clock.currentTimeMillis);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("claude-quota-cooldown"),
        threadId: ThreadId.make("thread-1"),
        createdAt: now,
        activity: {
          id: EventId.make("claude-quota-cooldown"),
          kind: "provider.capacity.exhausted",
          tone: "info",
          summary: "Account capacity exhausted",
          turnId: null,
          createdAt: now,
          payload: { accountId: instanceId, until: startedAt + 60_000 },
        },
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cooldown-held"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("cooldown-held-input"),
          role: "user",
          text: "continue after the cooldown",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: now,
      }),
    );
    await waitFor(async () => (await harness.pendingCapacity()).length === 1);
    expect(
      (await harness.readModel()).threads[0]?.activities.find(
        (a) => a.kind === "provider.capacity.waiting",
      )?.payload,
    ).toMatchObject({
      reason: "capacity-exhausted",
      nextCheckAt: startedAt + 60_000,
      blocker: { kind: "over-quota" },
    });

    await harness.runEffect(TestClock.adjust(59_999));
    await harness.drain();
    expect(harness.sendTurn).not.toHaveBeenCalled();
    await harness.runEffect(TestClock.adjust(1));
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0].input).toBe("continue after the cooldown");
  });

  it("re-admits a held turn on the account the thread is switched to", async () => {
    const firstId = ProviderInstanceId.make("claude_a");
    const secondId = ProviderInstanceId.make("claude_b");
    const model = "claude-opus-5-5";
    const now = DateTime.formatIso(DateTime.nowUnsafe());
    const snapshot = (instanceId: ProviderInstanceId) => ({
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: now,
      models: [{ slug: model, name: "Claude Opus", isCustom: false, capabilities: null }],
      skills: [],
      slashCommands: [],
      usageLimits: { checkedAt: now, windows: [], unavailable: { reason: "unsupported" as const } },
    });
    const harness = await createHarness({
      testClock: true,
      threadModelSelection: { instanceId: firstId, model },
      providerSnapshots: [snapshot(firstId), snapshot(secondId)],
    });
    const startedAt = await harness.runEffect(Clock.currentTimeMillis);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("team-quota-cooldown"),
        threadId: ThreadId.make("thread-1"),
        createdAt: now,
        activity: {
          id: EventId.make("team-quota-cooldown"),
          kind: "provider.capacity.exhausted",
          tone: "info",
          summary: "Account capacity exhausted",
          turnId: null,
          createdAt: now,
          payload: { accountId: firstId, until: startedAt + 3_600_000 },
        },
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("switch-held"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("switch-held-input"),
          role: "user",
          text: "continue on the other account",
          attachments: [],
        },
        modelSelection: { instanceId: firstId, model },
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: now,
      }),
    );
    await waitFor(async () => (await harness.pendingCapacity()).length === 1);
    expect(harness.sendTurn).not.toHaveBeenCalled();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        modelChangeGuard: {
          sourceThreadId: ThreadId.make("thread-1"),
          expectedModelSelection: (await harness.readModel()).threads[0]!.modelSelection,
        },
        commandId: CommandId.make("switch-to-gmail"),
        threadId: ThreadId.make("thread-1"),
        modelSelection: { instanceId: secondId, model },
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0].input).toBe("continue on the other account");
    expect(harness.sendTurn.mock.calls[0]?.[0].modelSelection?.instanceId).toBe(secondId);
  });

  it("shares one background probe across concurrent turns without holding them", async () => {
    const probeMessage =
      "Codex app-server provider probe failed: workspace routing discovery failed.";
    const unreachable = (checkedAt: string): ServerProvider => ({
      ...subscriptionProviders(20)[0]!,
      status: "warning",
      checkedAt,
      message: probeMessage,
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: { reason: "probeFailed", message: probeMessage },
      },
    });
    const providers = [unreachable("2026-01-01T00:00:00.000Z")];
    const firstProbe = await Effect.runPromise(Deferred.make<void>());
    const probes: number[] = [];
    const harness = await createHarness({
      testClock: true,
      providerSnapshots: providers,
      refreshInstanceEffect: () =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          probes.push(DateTime.toEpochMillis(now));
          // More turns can start while the same slow probe runs.
          if (probes.length === 1) yield* Deferred.await(firstProbe);
          providers[0] = unreachable(DateTime.formatIso(now));
          return providers;
        }),
    });
    const createdAt = DateTime.formatIso(await harness.runEffect(DateTime.now));
    const hold = (threadId: string) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`held-${threadId}`),
          threadId: ThreadId.make(threadId),
          message: {
            messageId: asMessageId(`held-input-${threadId}`),
            role: "user",
            text: "continue",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt,
        }),
      );
    for (const threadId of ["thread-2", "thread-3"])
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create-${threadId}`),
          threadId: ThreadId.make(threadId),
          projectId: asProjectId("project-1"),
          title: threadId,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      );
    await hold("thread-1");
    await waitFor(() => probes.length === 1);
    await hold("thread-2");
    await hold("thread-3");
    await waitFor(() => harness.sendTurn.mock.calls.length === 3);
    await harness.drain();
    expect(probes).toHaveLength(1);
    expect(await harness.pendingCapacity()).toEqual([]);
    await Effect.runPromise(Deferred.succeed(firstProbe, undefined));
    await harness.drain();
    expect(harness.sendTurn).toHaveBeenCalledTimes(3);
  });

  for (const passed of ["window reset", "quota cooldown"] as const)
    it(`probes in the background for ${passed}`, async () => {
      const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));
      const now = DateTime.toEpochMillis(DateTime.nowUnsafe());
      const [account] = subscriptionProviders(20);
      // Checked 30 s ago, which admission accepts unless a reset or cooldown came since.
      const providers: ServerProvider[] = [
        {
          ...account!,
          usageLimits: {
            checkedAt: iso(now - 30_000),
            windows: [
              {
                id: "primary",
                kind: "session",
                label: "Session",
                usedPercent: passed === "window reset" ? 100 : 20,
                resetsAt: iso(passed === "window reset" ? now - 1000 : now + 3_600_000),
              },
            ],
          },
        },
      ];
      let probes = 0;
      const harness = await createHarness({
        providerSnapshots: providers,
        refreshInstanceEffect: () =>
          Effect.sync(() => {
            probes++;
            providers[0] = subscriptionProviders(20)[0]!;
            return providers;
          }),
      });
      if (passed === "quota cooldown")
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("quota-cooldown"),
            threadId: ThreadId.make("thread-1"),
            createdAt: iso(now - 125_000),
            activity: {
              id: EventId.make("quota-cooldown"),
              kind: "provider.capacity.exhausted",
              tone: "info",
              summary: "Account capacity exhausted",
              turnId: null,
              createdAt: iso(now - 125_000),
              payload: { accountId: account!.instanceId, until: now - 5_000 },
            },
          }),
        );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("fresh-but-unusable"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("fresh-but-unusable-input"),
            role: "user",
            text: "continue",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: iso(now),
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await waitFor(() => probes === 1);
      expect(probes).toBe(1);
      const activities = (await harness.readModel()).threads[0]?.activities ?? [];
      expect(activities.some((activity) => activity.kind === "provider.capacity.waiting")).toBe(
        false,
      );
    });

  it("keeps a validated quota-recovery target when the execution snapshot still names the exhausted source", async () => {
    const source = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" };
    const target = { ...source, instanceId: ProviderInstanceId.make("codex_spare") };
    const providers = subscriptionProviders(10).map((provider) => ({
      ...provider,
      usageLimits: {
        ...provider.usageLimits!,
        windows: provider.usageLimits!.windows.map((window) => ({
          ...window,
          usedPercent: provider.instanceId === source.instanceId ? 100 : 10,
        })),
      },
    }));
    const harness = await createHarness({
      providerSnapshots: providers,
      threadModelSelection: source,
    });
    const getShell = harness.snapshotQuery.getThreadShellById;
    // Exercise replay/projection lag: the recovery event is authoritative for
    // its validated account even while the shell still carries the source.
    const snapshot = vi
      .spyOn(harness.snapshotQuery, "getThreadShellById")
      .mockImplementation((...args) =>
        getShell(...args).pipe(
          Effect.map(Option.map((shell) => ({ ...shell, modelSelection: source }))),
        ),
      );
    try {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("recovery-target-send"),
          threadId: ThreadId.make("thread-1"),
          requireIdle: true,
          quotaRecovery: { expectedFailedTurnId: null, sourceModelSelection: source },
          modelSelection: target,
          message: {
            messageId: asMessageId("recovery-target-input"),
            role: "user",
            text: "resume work",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: DateTime.formatIso(DateTime.nowUnsafe()),
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({ modelSelection: target });
      expect(harness.sendTurn.mock.calls[0]?.[0].modelSelection).toEqual(target);
      expect(await harness.pendingCapacity()).toHaveLength(0);
    } finally {
      snapshot.mockRestore();
    }
  });

  it("revalidates explicitly targeted quota-recovery requests before any provider send", async () => {
    const harness = await createHarness({ providerSnapshots: subscriptionProviders(95) });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("recovery-policy"),
        threadId: ThreadId.make("thread-1"),
        requireIdle: true,
        quotaRecovery: {
          expectedFailedTurnId: null,
          sourceModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex_spare"),
          model: "gpt-5-codex",
        },
        message: {
          messageId: asMessageId("recovery-policy-input"),
          role: "user",
          text: "resume work",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: DateTime.formatIso(DateTime.nowUnsafe()),
      }),
    );
    await waitFor(async () => (await harness.pendingCapacity()).length === 1);
    await harness.drain();
    expect(harness.sendTurn).not.toHaveBeenCalled();
    expect(harness.startSession).not.toHaveBeenCalled();
  });
  it("quota refresh never interrupts or switches an active turn", async () => {
    const providers = subscriptionProviders(20);
    const harness = await createHarness({ providerSnapshots: providers });
    const now = DateTime.formatIso(DateTime.nowUnsafe());
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("active-policy"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("active-policy-input"),
          role: "user",
          text: "continue work",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: now,
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("active-policy-running"),
        threadId: ThreadId.make("thread-1"),
        createdAt: now,
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          activeTurnId: asTurnId("turn-1"),
          lastError: null,
          runtimeMode: "approval-required",
          updatedAt: now,
        },
      }),
    );
    providers[0] = subscriptionProviders(95)[0]!;
    await harness.capacityChanged();
    await harness.drain();
    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    expect(harness.startSession).toHaveBeenCalledTimes(1);
    expect(harness.interruptTurn).not.toHaveBeenCalled();
    expect(harness.stopSession).not.toHaveBeenCalled();
    expect((await harness.readModel()).threads[0]?.session?.providerInstanceId).toBe("codex");
  });

  it("automatically starts on a compatible healthy subscription without changing model options", async () => {
    const providers = ["codex", "codex_spare"].map((id, i): ServerProvider => ({
      instanceId: ProviderInstanceId.make(id),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: DateTime.formatIso(DateTime.nowUnsafe()),
      continuation: { groupKey: "shared" },
      models: [{ slug: "gpt-5-codex", name: "Codex", isCustom: false, capabilities: null }],
      skills: [],
      slashCommands: [],
      usageLimits: {
        checkedAt: DateTime.formatIso(DateTime.nowUnsafe()),
        windows: [
          {
            id: "primary",
            kind: "weekly",
            label: "Weekly",
            usedPercent: i === 0 ? 100 : 10,
            resetsAt: DateTime.formatIso(DateTime.add(DateTime.nowUnsafe(), { hours: 1 })),
          },
        ],
      },
    }));
    const harness = await createHarness({
      providerSnapshots: providers,
      allowSubscriptionAccountPooling: true,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("pool-start"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("pool-message"),
          role: "user",
          text: "continue work",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: DateTime.formatIso(DateTime.nowUnsafe()),
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0].modelSelection).toMatchObject({
      instanceId: "codex_spare",
      model: "gpt-5-codex",
    });
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: { instanceId: "codex_spare", model: "gpt-5-codex" },
    });
  });

  const startTurn = (harness: Awaited<ReturnType<typeof createHarness>>, id: string) =>
    Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(`${id}-command`),
        threadId: ThreadId.make("thread-1"),
        message: { messageId: asMessageId(id), role: "user", text: id, attachments: [] },
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: DateTime.formatIso(DateTime.nowUnsafe()),
      }),
    );
  const reportCapacity = async (
    harness: Awaited<ReturnType<typeof createHarness>>,
    times: number,
  ) => {
    for (let index = 0; index < times; index += 1) await harness.capacityChanged();
  };

  it("starts a turn while a capacity check hangs and more checks are due", async () => {
    const harness = await createHarness({ providerSnapshots: subscriptionProviders(20) });
    await harness.drain();
    const check = vi
      .spyOn(harness.snapshotQuery, "getShellSnapshot")
      .mockImplementation(() => Effect.never);
    try {
      await reportCapacity(harness, 20);
      await waitFor(() => check.mock.calls.length === 1);
      await startTurn(harness, "not-behind-capacity");
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      expect(check).toHaveBeenCalledTimes(1);
    } finally {
      check.mockRestore();
    }
  });

  it("runs one more capacity check for every change that arrives during one", async () => {
    const harness = await createHarness({ providerSnapshots: subscriptionProviders(20) });
    await harness.drain();
    const getShellSnapshot = harness.snapshotQuery.getShellSnapshot;
    const gate = await Effect.runPromise(Deferred.make<void>());
    let calls = 0;
    const check = vi.spyOn(harness.snapshotQuery, "getShellSnapshot").mockImplementation(() => {
      calls += 1;
      return calls === 1
        ? Deferred.await(gate).pipe(Effect.andThen(getShellSnapshot()))
        : getShellSnapshot();
    });
    try {
      await harness.capacityChanged();
      await waitFor(() => calls === 1);
      await reportCapacity(harness, 20);
      // Let the reactor read every change before the check ends.
      await Effect.runPromise(Effect.sleep("50 millis"));
      await Effect.runPromise(Deferred.succeed(gate, undefined));
      await waitFor(() => calls === 2);
      await harness.drain();
      expect(calls).toBe(2);
    } finally {
      check.mockRestore();
    }
  });

  it("ends a hung capacity check so the next one resumes a held turn", async () => {
    const providers = subscriptionProviders(100).slice(0, 1);
    const harness = await createHarness({ testClock: true, providerSnapshots: providers });
    await startTurn(harness, "held-behind-hang");
    await waitFor(async () => (await harness.pendingCapacity()).length === 1);
    await harness.drain();
    const getShellSnapshot = harness.snapshotQuery.getShellSnapshot;
    let calls = 0;
    const check = vi.spyOn(harness.snapshotQuery, "getShellSnapshot").mockImplementation(() => {
      calls += 1;
      return calls === 1 ? Effect.never : getShellSnapshot();
    });
    try {
      await harness.capacityChanged();
      await waitFor(() => calls === 1);
      expect(harness.sendTurn).not.toHaveBeenCalled();
      providers[0] = subscriptionProviders(10)[0]!;
      await harness.capacityChanged();
      await waitFor(async () => {
        await harness.runEffect(TestClock.adjust("10 seconds"));
        return harness.sendTurn.mock.calls.length === 1;
      });
      // Later checks run on the test clock too, so it keeps moving while draining.
      let drained = false;
      const drain = harness.drain().then(() => {
        drained = true;
      });
      await waitFor(async () => {
        await harness.runEffect(TestClock.adjust("10 seconds"));
        return drained;
      });
      await drain;
      expect(calls).toBeGreaterThan(1);
      expect(await harness.pendingCapacity()).toEqual([]);
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    } finally {
      check.mockRestore();
    }
  });

  it("resumes a held turn once when many capacity changes arrive together", async () => {
    const providers = subscriptionProviders(100).slice(0, 1);
    const harness = await createHarness({ providerSnapshots: providers });
    await startTurn(harness, "held-once");
    await waitFor(async () => (await harness.pendingCapacity()).length === 1);
    await harness.drain();
    expect(harness.sendTurn).not.toHaveBeenCalled();
    providers[0] = subscriptionProviders(10)[0]!;
    await reportCapacity(harness, 20);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.drain();
    await reportCapacity(harness, 20);
    await harness.drain();
    expect(await harness.pendingCapacity()).toEqual([]);
    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
  });

  for (const action of ["refresh", "restart", "stop", "unknown-claim"] as const) {
    it(`holds exhausted input without sending and reconciles ${action} without duplication`, async () => {
      const now = DateTime.formatIso(DateTime.nowUnsafe());
      const usage = {
        checkedAt: now,
        windows: [
          {
            id: "weekly",
            kind: "weekly" as const,
            label: "Weekly",
            usedPercent: 100,
            resetsAt: DateTime.formatIso(DateTime.add(DateTime.nowUnsafe(), { hours: 1 })),
          },
        ],
      };
      const providers: ServerProvider[] = [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: now,
          continuation: { groupKey: "shared" },
          models: [{ slug: "gpt-5-codex", name: "Codex", isCustom: false, capabilities: null }],
          skills: [],
          slashCommands: [],
          usageLimits: usage,
        },
      ];
      const harness = await createHarness({ providerSnapshots: providers });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("capacity-wait"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("capacity-input"),
            role: "user",
            text: "preserve this work",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: now,
        }),
      );
      await waitFor(async () => (await harness.pendingCapacity()).length === 1);
      await harness.drain();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.startSession).not.toHaveBeenCalled();
      if (action === "stop") {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("stop-capacity"),
            threadId: ThreadId.make("thread-1"),
            createdAt: now,
          }),
        );
      }
      if (action === "unknown-claim") {
        const pending = (await harness.pendingCapacity())[0]!;
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("crash-after-claim"),
            threadId: ThreadId.make("thread-1"),
            createdAt: now,
            activity: {
              id: EventId.make("crash-claim"),
              kind: "provider.capacity.claimed",
              tone: "info",
              summary: "Claim persisted before simulated crash",
              turnId: null,
              createdAt: now,
              payload: { eventId: pending.eventId, requestId: "capacity-input" },
            },
          }),
        );
      }
      const shouldSend = action === "refresh" || action === "restart";
      usage.windows[0]!.usedPercent = 10;
      if (action === "restart") await harness.restartReactor();
      else await harness.capacityChanged();
      if (shouldSend) await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await harness.drain();
      expect(await harness.pendingCapacity()).toEqual([]);
      await harness.capacityChanged();
      await harness.restartReactor();
      await harness.drain();
      expect(harness.sendTurn).toHaveBeenCalledTimes(shouldSend ? 1 : 0);
      if (shouldSend) expect(harness.sendTurn.mock.calls[0]?.[0].input).toBe("preserve this work");
    });
  }

  it.each(["none", "active", "expired"] as const)(
    "reconciles unsupported Claude telemetry with %s cooldown",
    async (cooldown) => {
      const now = DateTime.formatIso(DateTime.nowUnsafe());
      const instanceId = ProviderInstanceId.make("claude_a");
      const model = "claude-opus-5-5";
      const provider: ServerProvider = {
        instanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: now,
        continuation: { groupKey: "team" },
        models: [{ slug: model, name: "Claude Opus", isCustom: false, capabilities: null }],
        skills: [],
        slashCommands: [],
        usageLimits: {
          checkedAt: now,
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "Session",
              usedPercent: 100,
              resetsAt: DateTime.formatIso(DateTime.add(DateTime.nowUnsafe(), { hours: 1 })),
            },
          ],
          unavailable: { reason: "probeFailed" },
        },
      };
      const providers = [provider];
      const harness = await createHarness({
        providerSnapshots: providers,
        threadModelSelection: { instanceId, model },
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("claude-capacity-wait"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("claude-capacity-input"),
            role: "user",
            text: "continue the same request",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: now,
        }),
      );
      await waitFor(async () => (await harness.pendingCapacity()).length === 1);
      await harness.drain();
      expect(harness.sendTurn).not.toHaveBeenCalled();

      providers[0] = {
        ...provider,
        enabled: false,
        usageLimits: {
          checkedAt: DateTime.formatIso(DateTime.nowUnsafe()),
          windows: [],
          unavailable: { reason: "unsupported" },
        },
      };
      await harness.capacityChanged();
      await harness.drain();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(await harness.pendingCapacity()).toHaveLength(1);

      if (cooldown !== "none") {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("known-claude-exhaustion"),
            threadId: ThreadId.make("thread-1"),
            createdAt: now,
            activity: {
              id: EventId.make("known-claude-exhaustion"),
              kind: "provider.capacity.exhausted",
              tone: "info",
              summary: "Known provider quota cooldown",
              turnId: null,
              createdAt: now,
              payload: {
                accountId: instanceId,
                until:
                  DateTime.toEpochMillis(DateTime.nowUnsafe()) +
                  (cooldown === "active" ? 60_000 : -60_000),
              },
            },
          }),
        );
      }
      providers[0] = { ...providers[0]!, enabled: true };
      await harness.capacityChanged();
      if (cooldown === "active") {
        await harness.drain();
        await harness.capacityChanged();
        await harness.restartReactor();
        await harness.drain();
        expect(harness.sendTurn).not.toHaveBeenCalled();
        expect(harness.startSession).not.toHaveBeenCalled();
        expect(await harness.pendingCapacity()).toHaveLength(1);
        return;
      }
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await harness.drain();
      expect(await harness.pendingCapacity()).toEqual([]);
      await harness.capacityChanged();
      await harness.restartReactor();
      await harness.drain();
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn.mock.calls[0]?.[0].input).toBe("continue the same request");
    },
  );

  it.each([[true, false], [false, false], [true, true], [false, true]])("sends the tree on the first direct prompt and acknowledges only on acceptance (%s, queued=%s)", async (accepted, queued) => {
    const seat = "f0000008-0000-4000-8000-000000000001";
    const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "direct-tree-")));
    createdBaseDirs.add(root);
    NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "test");
    ensureProjectBoards(root, [{ id: "project-1", title: "Provider Project" }]);
    NodeFS.writeFileSync(NodePath.join(root, "history-tree-seats.json"), JSON.stringify([seat]));
    const dir = NodePath.join(root, "history-tree");
    NodeFS.mkdirSync(dir);
    const leaves = [{ src: "m:0", at: "2026-01-01T00:00:00Z", kind: "agent" }];
    NodeFS.writeFileSync(NodePath.join(dir, `${seat}.v2.json`), JSON.stringify({ version: 2, leaves, view: { parts: [[0, 0]], batch: false }, seen: { parts: [], batch: false } }));
    NodeFS.writeFileSync(NodePath.join(dir, `${seat}.v3.lines.jsonl`), JSON.stringify({ l: 0, i: 0, text: "agent: earlier" }) + "\n");
    const harness = await createHarness({ treeRoot: root, threadId: seat, ...(accepted ? {} : {
      sendTurnEffect: () => Effect.fail(new ProviderAdapterRequestError({ provider: "codex", method: "turn/start", detail: "Connection lost" })),
    }) });
    const now = "2026-01-01T00:01:00.000Z";
    const profile = JSON.parse(NodeFS.readFileSync(NodePath.join(root, "board-view.json"), "utf8"));
    const before = new BoardStore({ path: profile.projects[0].database });
    try {
      expect(directTree(before, root, seat, { conversation: null, compacted: now }, 0)).toBeUndefined();
      expect(directTree(before, root, "f0000008-0000-4000-8000-000000000002", { conversation: null, compacted: now }, 110_000)).toBeUndefined();
      expect(readTreeShown(before, seat)).toBeUndefined();
    } finally { before.close(); }
    if (queued) {
      await Effect.runPromise(harness.engine.dispatch({
        type: "thread.session.set", commandId: CommandId.make("busy"), threadId: ThreadId.make(seat), createdAt: now,
        session: { threadId: ThreadId.make(seat), providerInstanceId: ProviderInstanceId.make("codex"), providerName: "codex", status: "running", runtimeMode: "approval-required", activeTurnId: asTurnId("prior"), lastError: null, updatedAt: now },
      }));
      await Effect.runPromise(harness.engine.dispatch({
        type: "thread.turn.start", commandId: CommandId.make("queue"), threadId: ThreadId.make(seat), queueIfBusy: true,
        message: { messageId: asMessageId("direct-1"), role: "user", text: "hello", attachments: [] },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE, runtimeMode: "approval-required", createdAt: now,
      }));
    }
    await Effect.runPromise(harness.engine.dispatch({
      type: "thread.activity.append", commandId: CommandId.make("compact"), threadId: ThreadId.make(seat), createdAt: now,
      activity: { id: EventId.make("compact-1"), kind: "context-compaction", summary: "Compacted", tone: "info", turnId: null, createdAt: now, payload: {} },
    }));
    if (queued) {
      await Effect.runPromise(harness.engine.dispatch({
        type: "thread.session.set", commandId: CommandId.make("ready"), threadId: ThreadId.make(seat), createdAt: now,
        session: { threadId: ThreadId.make(seat), providerInstanceId: ProviderInstanceId.make("codex"), providerName: "codex", status: "ready", runtimeMode: "approval-required", activeTurnId: null, lastError: null, updatedAt: now },
      }));
      await Effect.runPromise(harness.engine.dispatch({ type: "thread.queue.drain", commandId: CommandId.make("drain"), threadId: ThreadId.make(seat), createdAt: now }));
    } else {
      await Effect.runPromise(harness.engine.dispatch({
        type: "thread.turn.start", commandId: CommandId.make("direct"), threadId: ThreadId.make(seat),
        message: { messageId: asMessageId("direct-1"), role: "user", text: "hello", attachments: [] },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE, runtimeMode: "approval-required", createdAt: now,
      }));
    }
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0].input).toContain("Your long memory");
    if (accepted) {
      await waitFor(() => {
        const store = new BoardStore({ path: profile.projects[0].database });
        try { return readTreeShown(store, seat)?.compacted === now; }
        finally { store.close(); }
      });
    } else await harness.drain();
    const store = new BoardStore({ path: profile.projects[0].database });
    try {
      const receipt = readTreeShown(store, seat);
      expect(receipt?.compacted).toBe(accepted ? now : undefined);
      const current = { conversation: receipt?.conversation ?? null, compacted: now };
      expect(Boolean(directTree(store, root, seat, current, 110_000))).toBe(!accepted);
    } finally { store.close(); }
  });

  it("reacts to thread.turn.start by ensuring session and sending provider turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-1"),
          role: "user",
          text: "hello reactor",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[1]).toBeUndefined();
    expect(harness.startSession.mock.calls[0]?.[0]).toEqual(ThreadId.make("thread-1"));
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      cwd: "/tmp/provider-project",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      runtimeMode: "approval-required",
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.status).toBe("starting");
    expect(thread?.session?.runtimeMode).toBe("approval-required");
    await waitFor(async () => {
      const current = await harness.readModel();
      return current.threads.some((t) =>
        t.activities.some(
          (a) =>
            a.kind === "provider.turn.input.accepted" &&
            a.turnId === "turn-1" &&
            Predicate.isObject(a.payload) &&
            "requestId" in a.payload &&
            a.payload.requestId === "user-message-1",
        ),
      );
    });
    // Acceptance is not a new turn-start event: preserve pending work until its
    // actual turn is observed. Existing-turn steering is settled by the projector.
    expect(await harness.readPendingTurnStarts()).toContainEqual({ threadId: "thread-1" });
  });

  effectIt.effect("records a safe pre-prompt failure when a delivered task lacks Turnless", () =>
    Effect.gen(function* () {
      const baseDir = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-tool-gate-blocked-")),
      );
      const order: string[] = [];
      const harness = yield* Effect.promise(() =>
        createHarness({
          baseDir,
          startSessionEffect: (session) =>
            Effect.sync(() => {
              order.push("session-prepared");
              return session;
            }),
          sendTurnEffect: () =>
            Effect.sync(() => order.push("guarded-send-attempted")).pipe(
              Effect.andThen(
                Effect.fail(
                  new TurnlessToolUnavailableError({
                    provider: "codex",
                    code: "turnless-server-disconnected",
                    waitMs: 1_200,
                    statusesSeen: ["turnless-server-disconnected"],
                    credentialAgeMs: 300_000,
                  }),
                ),
              ),
            ),
        }),
      );
      const threadId = ThreadId.make("thread-1");
      const createdAt = "2026-01-01T00:00:00.000Z";
      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-task-idle-session"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      });
      const command = {
        type: "thread.turn.start" as const,
        requireIdle: true as const,
        expectedProjectId: ProjectId.make("project-1"),
        expectedSnapshotSequence: (yield* Effect.promise(() => harness.readModel()))
          .snapshotSequence,
        commandId: CommandId.make("turnless-delivery:task-event:1"),
        threadId,
        message: {
          messageId: MessageId.make("turnless-delivery:task-event:1"),
          role: "user" as const,
          text: "Perform the Board task",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required" as const,
        createdAt,
      };

      yield* harness.engine.dispatch(command);
      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
      yield* Effect.promise(() => harness.drain());

      expect(order).toEqual(["session-prepared", "guarded-send-attempted"]);
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn).toHaveBeenCalledWith(expect.anything(), {
        requiresTurnlessTool: true,
      });
      const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(
        thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed")
          ?.payload,
      ).toEqual({
        detail: "turnless-server-disconnected",
        code: "turnless-server-disconnected",
        readiness: {
          waitMs: 1_200,
          statusesSeen: ["turnless-server-disconnected"],
          credentialAgeMs: 300_000,
        },
        requestId: "turnless-delivery:task-event:1",
        safeToRetry: true,
        toolReadinessBlocked: true,
      });
      // Delivery compares the session's raw error text; it stays the code.
      expect(thread?.session?.lastError).toBe("turnless-server-disconnected");
    }),
  );

  effectIt.effect("sends a delivered task after the prepared session verifies Turnless", () =>
    Effect.gen(function* () {
      const baseDir = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-tool-gate-ready-")),
      );
      const order: string[] = [];
      const harness = yield* Effect.promise(() =>
        createHarness({
          baseDir,
          startSessionEffect: (session) =>
            Effect.sync(() => {
              order.push("session-prepared");
              return session;
            }),
          sendTurnEffect: (request) =>
            Effect.sync(() => {
              order.push("turn-sent");
              return { threadId: request.threadId, turnId: asTurnId("turn-task") };
            }),
        }),
      );
      const threadId = ThreadId.make("thread-1");
      const createdAt = "2026-01-01T00:00:00.000Z";
      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-task-ready-session"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      });
      const command = {
        type: "thread.turn.start" as const,
        requireIdle: true as const,
        expectedProjectId: ProjectId.make("project-1"),
        expectedSnapshotSequence: (yield* Effect.promise(() => harness.readModel()))
          .snapshotSequence,
        commandId: CommandId.make("turnless-delivery:task-event:1"),
        threadId,
        message: {
          messageId: MessageId.make("turnless-delivery:task-event:1"),
          role: "user" as const,
          text: "Perform the Board task",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required" as const,
        createdAt,
      };

      yield* harness.engine.dispatch(command);
      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
      yield* Effect.promise(() => harness.drain());

      expect(order).toEqual(["session-prepared", "turn-sent"]);
      expect(harness.sendTurn).toHaveBeenCalledWith(expect.anything(), {
        requiresTurnlessTool: true,
      });
    }),
  );

  effectIt.effect("retains a turn dispatched immediately after start until activation", () =>
    Effect.gen(function* () {
      const activation = yield* Deferred.make<void>();
      const started = yield* Deferred.make<ProviderSession>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          serverActivation: Deferred.await(activation),
          startSessionEffect: (session) =>
            Deferred.succeed(started, session).pipe(Effect.as(session)),
        }),
      );

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-activation"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: MessageId.make("message-before-activation"),
          role: "user",
          text: "Start after activation",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      expect(yield* Deferred.isDone(started)).toBe(false);

      yield* Deferred.succeed(activation, undefined);
      const session = yield* Deferred.await(started);
      yield* Effect.promise(() => harness.drain());
      expect(session.threadId).toBe(ThreadId.make("thread-1"));
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
        threadId: ThreadId.make("thread-1"),
        input: "Start after activation",
      });
    }),
  );

  effectIt.effect("rechecks project account scope before dispatching an accepted queued turn", () =>
    Effect.gen(function* () {
      const activation = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({ serverActivation: Deferred.await(activation) }),
      );
      const threadId = ThreadId.make("thread-1");

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-scope-race-turn"),
        threadId,
        message: {
          messageId: MessageId.make("message-scope-race-turn"),
          role: "user",
          text: "Do not dispatch after the policy changes",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      yield* harness.engine.dispatch({
        type: "project.meta.update",
        commandId: CommandId.make("cmd-scope-race-policy"),
        projectId: ProjectId.make("project-1"),
        allowedProviderInstanceIds: [],
      });

      yield* Deferred.succeed(activation, undefined);
      yield* Effect.promise(() => harness.drain());

      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(thread?.session).toBeNull();
      expect(thread?.activities).toContainEqual(
        expect.objectContaining({
          kind: "provider.turn.start.failed",
          summary: "Provider turn start blocked",
        }),
      );
    }),
  );

  effectIt.effect("does not restart an excluded active session on runtime-mode changes", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() => createHarness());
      const threadId = ThreadId.make("thread-1");
      const createdAt = "2026-01-01T00:00:00.000Z";

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-scope-running-turn"),
        threadId,
        message: {
          messageId: MessageId.make("message-scope-running-turn"),
          role: "user",
          text: "Keep this turn running",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt,
      });
      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-scope-running-session"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: TurnId.make("turn-scope-running"),
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      });
      yield* harness.engine.dispatch({
        type: "project.meta.update",
        commandId: CommandId.make("cmd-scope-running-policy"),
        projectId: ProjectId.make("project-1"),
        allowedProviderInstanceIds: [],
      });
      yield* harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-scope-running-mode"),
        threadId,
        runtimeMode: "full-access",
        createdAt,
      });
      yield* Effect.promise(() => harness.drain());

      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(thread?.session).toMatchObject({
        status: "running",
        providerInstanceId: ProviderInstanceId.make("codex"),
        activeTurnId: TurnId.make("turn-scope-running"),
      });
    }),
  );

  effectIt.effect("starts a turn and generates its title without loading old message bodies", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const titleGenerated = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          unreadableHistory: true,
          startSessionEffect: (session) =>
            Deferred.succeed(started, undefined).pipe(Effect.as(session)),
        }),
      );
      harness.generateThreadTitle.mockReturnValue(
        Deferred.succeed(titleGenerated, undefined).pipe(Effect.as({ title: "Generated title" })),
      );
      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-with-old-history"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: MessageId.make("message-turn-start-with-old-history"),
          role: "user",
          text: "Use the current message",
          attachments: [],
        },
        titleSeed: "Thread",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      yield* Deferred.await(started);
      yield* Deferred.await(titleGenerated);
      yield* Effect.promise(() => harness.drain());

      expect(harness.sendTurn).toHaveBeenCalledWith(
        expect.objectContaining({ input: "Use the current message" }),
      );
      expect(harness.generateThreadTitle).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Use the current message" }),
      );
    }),
  );

  effectIt.effect("rejects /compact without conversation context", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() => createHarness());
      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-empty-compact"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-empty-compact"),
          role: "user",
          text: "/compact",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      yield* Effect.promise(() => harness.drain());
      expect(harness.compactThread).not.toHaveBeenCalled();
    }),
  );

  effectIt.effect("keeps turns blocked until compaction restores the session", () =>
    Effect.gen(function* () {
      const readyDispatchStarted = yield* Deferred.make<void>();
      const releaseReadyDispatch = yield* Deferred.make<void>();
      let blockReadyDispatch = false;
      const harness = yield* Effect.promise(() =>
        createHarness({
          beforeReadySessionDispatch: () =>
            blockReadyDispatch
              ? Deferred.succeed(readyDispatchStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseReadyDispatch)),
                )
              : Effect.void,
        }),
      );
      const threadId = ThreadId.make("thread-1");
      const now = "2026-01-01T00:00:00.000Z";
      const dispatchTurn = (id: string, text: string, createdAt: string) =>
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-${id}`),
          threadId,
          message: {
            messageId: asMessageId(`user-message-${id}`),
            role: "user",
            text,
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        });

      yield* dispatchTurn("before-blocked-compact", "hello", now);
      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-ready-before-blocked-compact"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });

      blockReadyDispatch = true;
      yield* dispatchTurn("blocked-compact", "/compact", "2026-01-01T00:00:01.000Z");
      yield* Deferred.await(readyDispatchStarted);

      yield* dispatchTurn("during-compact-recovery", "too soon", "2026-01-01T00:00:02.000Z");
      yield* Effect.promise(() =>
        waitFor(async () => {
          const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
          return (
            thread?.activities.some(
              (activity) => activity.kind === "provider.turn.start.failed",
            ) === true
          );
        }),
      );
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      expect(yield* Effect.promise(() => harness.readPendingTurnStarts())).toEqual([
        { threadId: "thread-1" },
      ]);

      yield* Deferred.succeed(releaseReadyDispatch, undefined);
      yield* Effect.promise(() =>
        waitFor(async () => {
          const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
          return thread?.session?.status === "ready";
        }),
      );
    }),
  );

  effectIt.effect("does not overwrite concurrent session state after compaction failure", () =>
    Effect.gen(function* () {
      const releaseCompaction = yield* Deferred.make<void>();
      const releaseRunningCompaction = yield* Deferred.make<void>();
      const releaseFailedStop = yield* Deferred.make<void>();
      let compactionCount = 0;
      const harness = yield* Effect.promise(() =>
        createHarness({
          compactThreadEffect: () =>
            Deferred.await(
              compactionCount++ === 0 ? releaseCompaction : releaseRunningCompaction,
            ).pipe(Effect.andThen(Effect.die("Compaction stopped"))),
          stopSessionEffect: () =>
            Deferred.await(releaseFailedStop).pipe(
              Effect.andThen(
                Effect.fail(
                  new ProviderAdapterRequestError({
                    provider: "codex",
                    method: "session.stop",
                    detail: "provider stop failed",
                  }),
                ),
              ),
            ),
        }),
      );
      const threadId = ThreadId.make("thread-1");
      const now = "2026-01-01T00:00:00.000Z";
      const dispatchCompact = (suffix: string, createdAt: string) =>
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-compact-${suffix}`),
          threadId,
          message: {
            messageId: asMessageId(`user-message-compact-${suffix}`),
            role: "user",
            text: "/compact",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        });

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-message-before-compact"),
        threadId,
        message: {
          messageId: asMessageId("user-message-before-compact"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      });
      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-ready-before-compact"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });
      yield* dispatchCompact("before-stop", now);
      yield* Effect.promise(() => waitFor(() => harness.compactThread.mock.calls.length === 1));
      const compactingThread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(compactingThread?.session?.status).toBe("starting");
      yield* harness.engine.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("cmd-stop-during-compact"),
        threadId,
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      yield* Effect.promise(() => waitFor(() => harness.stopSession.mock.calls.length === 1));
      yield* Deferred.succeed(releaseCompaction, undefined);
      yield* Effect.promise(() =>
        waitFor(async () => {
          const compactingThread = (await harness.readModel()).threads.find(
            (entry) => entry.id === threadId,
          );
          return (
            compactingThread?.activities.some(
              (activity) => activity.kind === "provider.turn.start.failed",
            ) === true
          );
        }),
      );
      const stoppingThread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(stoppingThread?.session?.status).toBe("starting");
      yield* Deferred.succeed(releaseFailedStop, undefined);
      yield* Effect.promise(() => harness.drain());

      const recoveredThread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(recoveredThread?.session?.status).toBe("ready");
      expect(
        recoveredThread?.activities.find(
          (activity) => activity.kind === "provider.session.stop.failed",
        ),
      ).toMatchObject({
        summary: "Provider session stop failed",
        payload: { detail: "provider stop failed" },
      });

      yield* dispatchCompact("before-running", "2026-01-01T00:00:02.000Z");
      yield* Effect.promise(() => waitFor(() => harness.compactThread.mock.calls.length === 2));
      yield* harness.engine.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("cmd-failed-stop-before-compaction-settles"),
        threadId,
        createdAt: "2026-01-01T00:00:02.500Z",
      });
      yield* Effect.promise(() =>
        waitFor(async () => {
          const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
          return (
            thread?.activities.filter(
              (activity) => activity.kind === "provider.session.stop.failed",
            ).length === 2
          );
        }),
      );
      const restartedThread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(restartedThread?.session?.status).toBe("starting");
      const restartedSession = restartedThread?.session;
      if (!restartedSession) return yield* Effect.die("Compaction session missing");
      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-running-during-compact"),
        threadId,
        session: {
          ...restartedSession,
          status: "running",
          activeTurnId: asTurnId("compaction-turn"),
          updatedAt: "2026-01-01T00:00:03.000Z",
        },
        createdAt: "2026-01-01T00:00:03.000Z",
      });
      yield* Deferred.succeed(releaseRunningCompaction, undefined);
      yield* Effect.promise(() => harness.drain());
      const runningThread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(runningThread?.session?.status).toBe("running");
    }),
  );
  effectIt.effect("projects starting before a slow provider session finishes", () =>
    Effect.gen(function* () {
      const releaseStart = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          startSessionEffect: (session) => Deferred.await(releaseStart).pipe(Effect.as(session)),
        }),
      );
      const now = "2026-01-01T00:00:00.000Z";

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-slow-provider"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-slow-provider"),
          role: "user",
          text: "start slowly",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      });

      yield* Effect.promise(() => waitFor(() => harness.startSession.mock.calls.length === 1));
      const duringStartup = yield* Effect.promise(() => harness.readModel());
      expect(
        duringStartup.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.session
          ?.status,
      ).toBe("starting");
      expect(harness.sendTurn).not.toHaveBeenCalled();

      yield* Deferred.succeed(releaseStart, undefined);
      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
    }),
  );

  effectIt.effect("shows the missing workspace message without a provider stack trace", () =>
    Effect.gen(function* () {
      const attempted = yield* Deferred.make<void>();
      const missingCwd = "/missing/project/worktree";
      const missingWorkspace = new ProviderWorkspaceMissingError({
        threadId: ThreadId.make("thread-1"),
        cwd: missingCwd,
      });
      const harness = yield* Effect.promise(() =>
        createHarness({
          startSessionEffect: () =>
            Deferred.succeed(attempted, undefined).pipe(
              Effect.andThen(Effect.fail(missingWorkspace)),
            ),
        }),
      );

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-missing-workspace"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-missing-workspace"),
          role: "user",
          text: "continue",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      yield* Deferred.await(attempted);
      yield* Effect.promise(() => harness.drain());

      const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === ThreadId.make("thread-1"),
      );
      expect(thread?.session).toMatchObject({
        status: "error",
        activeTurnId: null,
        lastError: missingWorkspace.message,
      });
      const failure = thread?.activities.find(
        (activity) => activity.kind === "provider.turn.start.failed",
      );
      expect(failure?.payload).toMatchObject({
        detail: missingWorkspace.message,
        safeToRetry: true,
        requestId: "user-message-missing-workspace",
      });
      expect(harness.runtimeSessions).toEqual([]);
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(yield* Effect.promise(() => harness.readPendingTurnStarts())).toEqual([]);
    }),
  );

  effectIt.effect("leaves a running turn live when another send fails to start", () =>
    Effect.gen(function* () {
      const attempted = yield* Deferred.make<void>();
      const guard = new ProviderValidationError({
        operation: "ProviderService.startSession",
        issue: "Thread 'thread-1' still has active work on its previous provider instance.",
      });
      const harness = yield* Effect.promise(() =>
        createHarness({
          startSessionEffect: () =>
            Deferred.succeed(attempted, undefined).pipe(Effect.andThen(Effect.fail(guard))),
          sendTurnEffect: () =>
            Deferred.succeed(attempted, undefined).pipe(Effect.andThen(Effect.fail(guard))),
        }),
      );
      const threadId = ThreadId.make("thread-1");
      const running = {
        threadId,
        status: "running" as const,
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "approval-required" as const,
        activeTurnId: asTurnId("turn-a"),
        lastError: null,
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-turn-a-running"),
        threadId,
        session: running,
        createdAt: running.updatedAt,
      });
      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-guarded"),
        threadId,
        message: {
          messageId: asMessageId("user-message-guarded"),
          role: "user",
          text: "Update",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:03.000Z",
      });
      yield* Deferred.await(attempted);
      yield* Effect.promise(() => harness.drain());

      const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      // The failure is recorded, but turn A keeps running: an error session would
      // settle it as error while it still runs.
      expect(
        thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed")
          ?.payload,
      ).toMatchObject({ requestId: "user-message-guarded" });
      expect(thread?.session).toMatchObject({ status: "running", activeTurnId: "turn-a" });
      expect(thread?.latestTurn).toMatchObject({ turnId: "turn-a", state: "running" });
    }),
  );

  effectIt.effect("fails and recovers when provider session startup never becomes ready", () =>
    Effect.gen(function* () {
      const attempted = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          testClock: true,
          startSessionEffect: () =>
            Deferred.succeed(attempted, undefined).pipe(Effect.andThen(Effect.never)),
        }),
      );
      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-never-ready"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-never-ready"),
          role: "user",
          text: "Continue after startup recovery.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      yield* Deferred.await(attempted);
      yield* Effect.promise(() => harness.runEffect(TestClock.adjust(60_000)));
      yield* Effect.promise(() => harness.drain());

      const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === ThreadId.make("thread-1"),
      );
      expect(thread?.session).toMatchObject({ status: "error", activeTurnId: null });
      expect(
        thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed")
          ?.payload,
      ).toMatchObject({ safeToRetry: true, requestId: "user-message-never-ready" });
      expect(harness.stopSession).toHaveBeenCalledWith({ threadId: ThreadId.make("thread-1") });
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(yield* Effect.promise(() => harness.readPendingTurnStarts())).toEqual([]);
    }),
  );

  for (const error of [
    new ProviderAdapterProcessError({
      provider: "codex",
      threadId: "thread-1",
      detail: "Codex app-server exited before the thread started.",
    }),
    new ProviderValidationError({
      operation: "ProviderService.startSession",
      issue: "Provider instance 'codex' is disabled in Turnless settings.",
    }),
  ]) {
    effectIt.effect(`records a ${error._tag} by message and code, without a stack trace`, () =>
      Effect.gen(function* () {
        const attempted = yield* Deferred.make<void>();
        const harness = yield* Effect.promise(() =>
          createHarness({
            startSessionEffect: () =>
              Deferred.succeed(attempted, undefined).pipe(Effect.andThen(Effect.fail(error))),
          }),
        );
        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-turn-start-stack"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("user-message-stack"),
            role: "user",
            text: "continue",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        yield* Deferred.await(attempted);
        yield* Effect.promise(() => harness.drain());

        const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
          (entry) => entry.id === ThreadId.make("thread-1"),
        );
        const detail = error._tag === "ProviderValidationError" ? error.issue : error.message;
        expect(
          thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed")
            ?.payload,
        ).toMatchObject({ detail, code: error._tag });
        expect(thread?.session?.lastError).toBe(detail);
      }),
    );
  }

  effectIt.effect("settles a failed provider startup and allows a clean retry", () =>
    Effect.gen(function* () {
      let failStartup = true;
      const attempted = yield* Deferred.make<void>();
      const sent = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          startSessionEffect: (session) =>
            failStartup
              ? Deferred.succeed(attempted, undefined).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new ProviderAdapterRequestError({
                        provider: "codex",
                        method: "thread.start",
                        detail: "deterministic startup failure",
                      }),
                    ),
                  ),
                )
              : Effect.succeed(session),
        }),
      );
      const now = "2026-01-01T00:00:00.000Z";

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-failure"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-failure"),
          role: "user",
          text: "fail once",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      });

      yield* Deferred.await(attempted);
      yield* Effect.promise(() => harness.drain());
      let readModel = yield* Effect.promise(() => harness.readModel());
      let thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      expect(thread?.session?.lastError).toContain("deterministic startup failure");
      expect(harness.sendTurn).not.toHaveBeenCalled();

      failStartup = false;
      harness.sendTurn.mockReturnValue(
        Deferred.succeed(sent, undefined).pipe(
          Effect.as({
            threadId: ThreadId.make("thread-1"),
            turnId: asTurnId("turn-1"),
          }),
        ),
      );
      const failure = thread?.activities.find(
        (activity) => activity.kind === "provider.turn.start.failed",
      );
      expect(failure?.payload).toMatchObject({ safeToRetry: true });
      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-retry"),
        threadId: ThreadId.make("thread-1"),
        requireIdle: true,
        startFailureRecovery: { activityId: failure!.id },
        message: {
          messageId: asMessageId("user-message-provider-failure"),
          role: "user",
          text: "fail once",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      });

      yield* Deferred.await(sent);
      yield* Effect.promise(() => harness.drain());
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      readModel = yield* Effect.promise(() => harness.readModel());
      thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      expect(thread?.session?.status).toBe("starting");
      expect(thread?.session?.lastError).toBeNull();
      expect(thread?.messages.filter((message) => message.role === "user")).toHaveLength(1);
    }),
  );

  effectIt.effect("does not mark an uncertain provider send failure safe to retry", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() =>
        createHarness({
          sendTurnEffect: () =>
            Effect.fail(
              new ProviderAdapterRequestError({
                provider: "codex",
                method: "turn/start",
                detail: "Connection lost after write",
              }),
            ),
        }),
      );
      const events = yield* harness.engine.subscribeDomainEvents;
      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("uncertain-send"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("uncertain-send"),
          role: "user",
          text: "work",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      const event = yield* events.pipe(
        Stream.filter(
          (event) =>
            event.type === "thread.activity-appended" &&
            event.payload.activity.kind === "provider.turn.start.failed",
        ),
        Stream.runHead,
      );
      expect(Option.isSome(event)).toBe(true);
      if (Option.isSome(event) && event.value.type === "thread.activity-appended") {
        expect(event.value.payload.activity.payload).not.toHaveProperty("safeToRetry");
      }
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    }).pipe(Effect.scoped),
  );

  it("retries thread title generation after a transient failure", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const seededTitle = "Please investigate reconnect failures after restar...";
    let attempts = 0;
    harness.generateThreadTitle.mockReturnValue(
      Effect.suspend(() => {
        attempts += 1;
        return attempts === 1
          ? Effect.fail(
              new TextGenerationError({
                operation: "generateThreadTitle",
                detail: "Claude CLI request timed out.",
              }),
            )
          : Effect.succeed({ title: "Generated title" });
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-seed"),
        threadId: ThreadId.make("thread-1"),
        title: seededTitle,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-title"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-title"),
          role: "user",
          text: "Please investigate reconnect failures after restarting the session.",
          attachments: [],
        },
        titleSeed: seededTitle,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);
    expect(harness.generateThreadTitle.mock.calls[0]?.[0]).toMatchObject({
      message: "Please investigate reconnect failures after restarting the session.",
    });

    await waitFor(async () => {
      const readModel = await harness.readModel();
      return (
        readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.title ===
        "Generated title"
      );
    });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Generated title");
    expect(attempts).toBe(2);
  });

  it("regenerates a thread title from the current conversation", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.generateThreadTitle.mockReturnValue(
      Effect.succeed({ title: "Resolve stale reconnect state" }),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-existing"),
        threadId: ThreadId.make("thread-1"),
        title: "Investigate reconnect regressions",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-title-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-title-regeneration"),
          role: "user",
          text: "Please investigate reconnect regressions after restarting the session.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-assistant-before-title-regeneration"),
        threadId: ThreadId.make("thread-1"),
        messageId: asMessageId("assistant-message-before-title-regeneration"),
        delta: "The remaining issue is stale reconnect state.",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-assistant-complete-before-title-regeneration"),
        threadId: ThreadId.make("thread-1"),
        messageId: asMessageId("assistant-message-before-title-regeneration"),
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-regenerate"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );

    await harness.drain();

    expect(harness.generateThreadTitle).toHaveBeenCalledTimes(1);
    expect(harness.generateThreadTitle.mock.calls[0]?.[0]).toMatchObject({
      cwd: "/tmp/provider-project",
      previousTitle: "Investigate reconnect regressions",
      message: [
        "USER:",
        "Please investigate reconnect regressions after restarting the session.",
        "",
        "ASSISTANT:",
        "The remaining issue is stale reconnect state.",
      ].join("\n"),
    });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Resolve stale reconnect state");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("pins the first user message when regeneration context is truncated", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const quoteText = "界".repeat(1_000);
    const citation = serializeAssistantCitation({
      ...assistantCitation,
      text: quoteText,
      end: quoteText.length,
    });
    const firstUserMessage = `Review subagent monitoring risks. ${citation} ${"Opening context. ".repeat(200)}`;
    const recentUserMessage = `LATEST FINDING: ${"implementation detail ".repeat(320)}`;
    harness.generateThreadTitle.mockReturnValue(
      Effect.succeed({ title: "Review subagent monitoring risks" }),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-existing-long"),
        threadId: ThreadId.make("thread-1"),
        title: "Generic PR review",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-long-title-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-long-title-regeneration"),
          role: "user",
          text: firstUserMessage,
          attachments: [
            {
              type: "image",
              id: "opening-context-image",
              name: "image.png",
              mimeType: "image/png",
              sizeBytes: 5,
            },
          ],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-middle-turn-before-long-title-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("middle-message-before-long-title-regeneration"),
          role: "user",
          text: "Temporary handoff details.",
          attachments: [
            {
              type: "image",
              id: "middle-context-image",
              name: "image.png",
              mimeType: "image/png",
              sizeBytes: 5,
            },
          ],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-recent-turn-before-long-title-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("recent-message-before-long-title-regeneration"),
          role: "user",
          text: recentUserMessage,
          attachments: [
            {
              type: "image",
              id: "recent-context-image",
              name: "image.png",
              mimeType: "image/png",
              sizeBytes: 5,
            },
          ],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-regenerate-long"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );

    await harness.drain();

    expect(harness.generateThreadTitle).toHaveBeenCalledTimes(1);
    const input = harness.generateThreadTitle.mock.calls[0]?.[0];
    if (!input) {
      throw new Error("Expected a title generation input");
    }
    const message = input.message;
    expect(message.startsWith(`USER:\nReview subagent monitoring risks. ${quoteText} `)).toBe(true);
    expect(message).not.toContain("t3-citation://");
    expect(message).toContain("[First user message truncated]");
    expect(message).toContain("[Earlier content truncated]");
    expect(message).toContain("image.png");
    expect(message).toHaveLength(8_000);
    expect(input.attachments?.map((attachment) => attachment.id)).toEqual([
      "opening-context-image",
      "recent-context-image",
    ]);
    const readModel = await harness.readModel();
    expect(
      readModel.threads
        .find((entry) => entry.id === ThreadId.make("thread-1"))
        ?.messages.find(
          (entry) => entry.id === asMessageId("user-message-before-long-title-regeneration"),
        )?.text,
    ).toBe(firstUserMessage);
  });

  it("clears title regeneration state left pending across reactor startup", async () => {
    const harness = await createHarness({
      titleRegenerationBeforeStart: "one",
    });

    expect(harness.generateThreadTitle).not.toHaveBeenCalled();
    expect(harness.titleRegenerationCompletionDispatchAttempts).toBe(1);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Thread");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("continues clearing startup title regeneration state after one completion fails", async () => {
    const harness = await createHarness({
      titleRegenerationBeforeStart: "two",
      titleRegenerationCompletionDispatchFailures: 1,
    });

    expect(harness.generateThreadTitle).not.toHaveBeenCalled();
    expect(harness.titleRegenerationCompletionDispatchAttempts).toBe(2);
    const readModel = await harness.readModel();
    expect(
      readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.titleRegeneration,
    ).not.toBeNull();
    expect(
      readModel.threads.find((entry) => entry.id === ThreadId.make("thread-2"))?.titleRegeneration,
    ).toBeNull();
  });

  it("keeps the current title when regeneration returns the fallback", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.generateThreadTitle.mockReturnValue(Effect.succeed({ title: "New thread" }));

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-before-fallback-regeneration"),
        threadId: ThreadId.make("thread-1"),
        title: "Keep meaningful title",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-fallback-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-fallback-regeneration"),
          role: "user",
          text: "Investigate the reconnect state.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-fallback-regeneration"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );

    await harness.drain();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Keep meaningful title");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("clears title regeneration state when generation fails", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-before-failed-regeneration"),
        threadId: ThreadId.make("thread-1"),
        title: "Keep title after failure",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-failed-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-failed-regeneration"),
          role: "user",
          text: "Investigate the reconnect state.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-failed-regeneration"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );

    await harness.drain();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Keep title after failure");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("retries a failed completion and continues regenerating", async () => {
    const harness = await createHarness({
      titleRegenerationCompletionDispatchFailures: 1,
    });
    const now = "2026-01-01T00:00:00.000Z";
    harness.generateThreadTitle
      .mockReturnValueOnce(Effect.succeed({ title: "Title lost to completion failure" }))
      .mockReturnValueOnce(Effect.succeed({ title: "Recovered regeneration worker" }));

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-before-completion-failure"),
        threadId: ThreadId.make("thread-1"),
        title: "Existing title",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-completion-failure"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-completion-failure"),
          role: "user",
          text: "Investigate the reconnect state.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-regeneration-completion-failure"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );
    await harness.drain();

    let readModel = await harness.readModel();
    let thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Title lost to completion failure");
    expect(thread?.titleRegeneration).toBeNull();

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-regeneration-after-completion-failure"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );
    await harness.drain();

    expect(harness.generateThreadTitle).toHaveBeenCalledTimes(2);
    expect(harness.titleRegenerationCompletionDispatchAttempts).toBe(3);
    readModel = await harness.readModel();
    thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Recovered regeneration worker");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("pins the first user context and attachment before the retained tail", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const firstUserContext = "USER:\nOld visual issue\n[Attachments: old-issue.png]";
    const truncationMarker = "[Earlier content truncated]\n\n";
    const retainedContext = "x".repeat(
      8_000 - firstUserContext.length - "\n\n".length - truncationMarker.length,
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-before-truncated-regeneration"),
        threadId: ThreadId.make("thread-1"),
        title: "Existing title",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-truncated-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-truncated-regeneration"),
          role: "user",
          text: "Old visual issue",
          attachments: [
            {
              type: "image",
              id: "old-title-context-image",
              name: "old-issue.png",
              mimeType: "image/png",
              sizeBytes: 5,
            },
          ],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-assistant-truncated-regeneration-context"),
        threadId: ThreadId.make("thread-1"),
        messageId: asMessageId("assistant-truncated-regeneration-context"),
        delta: `content before retained tail${"x".repeat(8_100)}`,
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-assistant-truncated-regeneration-context-complete"),
        threadId: ThreadId.make("thread-1"),
        messageId: asMessageId("assistant-truncated-regeneration-context"),
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-regenerate-truncated-context"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );

    await harness.drain();

    expect(harness.generateThreadTitle.mock.calls[0]?.[0].message).toBe(
      `${firstUserContext}\n\n${truncationMarker}${retainedContext}`,
    );
    expect(harness.generateThreadTitle.mock.calls[0]?.[0].attachments).toEqual([
      expect.objectContaining({
        id: "old-title-context-image",
        name: "old-issue.png",
      }),
    ]);
  });

  it("does not overwrite a manual rename while title regeneration is running", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const generatedTitle = await harness.runEffect(
      Deferred.make<{ readonly title: string }, never>(),
    );
    harness.generateThreadTitle.mockReturnValue(Deferred.await(generatedTitle));

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-before-regeneration-race"),
        threadId: ThreadId.make("thread-1"),
        title: "Existing thread title",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-regeneration-race"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-regeneration-race"),
          role: "user",
          text: "Investigate the reconnect state.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-regeneration-race"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );
    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);
    const pendingReadModel = await harness.readModel();
    expect(
      pendingReadModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))
        ?.titleRegeneration?.requestId,
    ).toBe(CommandId.make("cmd-thread-title-regeneration-race"));

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-manual-rename-during-regeneration"),
        threadId: ThreadId.make("thread-1"),
        title: "Keep manual rename",
      }),
    );
    await harness.runEffect(
      Deferred.succeed(generatedTitle, { title: "Generated title should not win" }),
    );
    await harness.drain();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Keep manual rename");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("does not overwrite a manual rename while title regeneration is queued", async () => {
    let releaseStart = () => {};
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const harness = await createHarness({
      startSessionEffect: (session) => Effect.promise(() => startGate).pipe(Effect.as(session)),
    });
    const now = "2026-01-01T00:00:00.000Z";
    harness.generateThreadTitle.mockReturnValue(
      Effect.succeed({ title: "Generated title should not win" }),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-before-queued-regeneration"),
        threadId: ThreadId.make("thread-1"),
        title: "Existing thread title",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-queued-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-queued-regeneration"),
          role: "user",
          text: "Investigate the reconnect state.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 1);

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-queued-regeneration"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-manual-rename-before-regeneration-starts"),
        threadId: ThreadId.make("thread-1"),
        title: "Keep queued manual rename",
      }),
    );
    releaseStart();
    await harness.drain();

    expect(harness.generateThreadTitle).not.toHaveBeenCalled();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Keep queued manual rename");
  });

  it("skips superseded title regeneration before generation starts", async () => {
    let releaseStart = () => {};
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const harness = await createHarness({
      startSessionEffect: (session) => Effect.promise(() => startGate).pipe(Effect.as(session)),
    });
    const now = "2026-01-01T00:00:00.000Z";
    harness.generateThreadTitle.mockReturnValue(
      Effect.succeed({ title: "Latest regenerated title" }),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-superseded-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-superseded-regeneration"),
          role: "user",
          text: "Investigate the reconnect state.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 1);

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-superseded-regeneration"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-latest-regeneration"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );
    releaseStart();
    await harness.drain();

    expect(harness.generateThreadTitle).toHaveBeenCalledTimes(1);
    expect(harness.titleRegenerationCompletionDispatchAttempts).toBe(1);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Latest regenerated title");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("does not overwrite an existing custom thread title on the first turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const seededTitle = "Please investigate reconnect failures after restar...";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-custom"),
        threadId: ThreadId.make("thread-1"),
        title: "Keep this custom title",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-title-preserve"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-preserve"),
          role: "user",
          text: "Please investigate reconnect failures after restarting the session.",
          attachments: [],
        },
        titleSeed: seededTitle,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.generateThreadTitle).not.toHaveBeenCalled();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Keep this custom title");
  });

  it("matches the client-seeded title even when the outgoing prompt is reformatted", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const seededTitle = "Fix reconnect spinner on resume";
    const prompt = `[effort:high]\\n\\nFix reconnect spinner on resume ${serializeAssistantCitation(assistantCitation)}`;
    harness.generateThreadTitle.mockReturnValue(
      Effect.succeed({
        title: "Reconnect spinner resume bug",
      }),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-formatted-seed"),
        threadId: ThreadId.make("thread-1"),
        title: seededTitle,
      }),
    );

    const titleUpdated = await harness.runEffect(
      harness.engine.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "thread.meta-updated" &&
            event.payload.title === "Reconnect spinner resume bug",
        ),
        Stream.take(1),
        Stream.toPull,
        Scope.provide(scope!),
      ),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-title-formatted"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-formatted"),
          role: "user",
          text: prompt,
          attachments: [],
        },
        titleSeed: seededTitle,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await harness.runEffect(titleUpdated);
    await harness.drain();

    expect(harness.generateThreadTitle.mock.calls[0]?.[0].message).toBe(
      `[effort:high]\\n\\nFix reconnect spinner on resume ${assistantQuoteText}`,
    );
    expect(harness.generateThreadTitle.mock.calls[0]?.[0].message).not.toContain("t3-citation://");
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Reconnect spinner resume bug");
    expect(
      thread?.messages.find((entry) => entry.id === asMessageId("user-message-title-formatted"))
        ?.text,
    ).toBe(prompt);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({ input: prompt });
  });

  it("generates a worktree branch name for the first turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const prompt = `Add a safer reconnect backoff. ${serializeAssistantCitation(assistantCitation)}`;
    const statusRefreshed = await harness.runEffect(Deferred.make<void>());
    const refreshStatus = harness.refreshStatus.getMockImplementation()!;
    harness.refreshStatus.mockImplementation((cwd) =>
      refreshStatus(cwd).pipe(Effect.tap(() => Deferred.succeed(statusRefreshed, undefined))),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-branch"),
        threadId: ThreadId.make("thread-1"),
        branch: "t3code/1234abcd",
        worktreePath: "/tmp/provider-project-worktree",
      }),
    );

    harness.generateBranchName.mockImplementation((input: unknown) =>
      Effect.succeed({
        branch:
          typeof input === "object" &&
          input !== null &&
          "modelSelection" in input &&
          typeof input.modelSelection === "object" &&
          input.modelSelection !== null &&
          "model" in input.modelSelection &&
          typeof input.modelSelection.model === "string"
            ? `feature/${input.modelSelection.model}`
            : "feature/generated",
      }),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-branch-model"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-branch-model"),
          role: "user",
          text: prompt,
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await harness.runEffect(Deferred.await(statusRefreshed));
    await harness.drain();
    expect(harness.generateBranchName.mock.calls[0]?.[0].message).toBe(
      `Add a safer reconnect backoff. ${assistantQuoteText}`,
    );
    expect(harness.generateBranchName.mock.calls[0]?.[0].message).not.toContain("t3-citation://");
    expect(harness.refreshStatus.mock.calls[0]?.[0]).toBe("/tmp/provider-project-worktree");
    const readModel = await harness.readModel();
    expect(
      readModel.threads
        .find((entry) => entry.id === ThreadId.make("thread-1"))
        ?.messages.find((entry) => entry.id === asMessageId("user-message-branch-model"))?.text,
    ).toBe(prompt);
  });

  it("never uses excluded global accounts for project title and branch generation", async () => {
    const companyInstanceId = ProviderInstanceId.make("company");
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: companyInstanceId,
        model: "company-model",
      },
    });
    const worktreePath = NodePath.join(harness.stateDir, "account-scoped-worktree");
    NodeFS.mkdirSync(worktreePath, { recursive: true });

    await harness.runEffect(
      harness.engine.dispatch({
        type: "project.meta.update",
        commandId: CommandId.make("cmd-project-account-scope-auxiliary"),
        projectId: ProjectId.make("project-1"),
        allowedProviderInstanceIds: [companyInstanceId],
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-account-scope-worktree"),
        threadId: ThreadId.make("thread-1"),
        branch: "t3code/1234abcd",
        worktreePath,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-account-scope-auxiliary"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: MessageId.make("message-account-scope-auxiliary"),
          role: "user",
          text: "Keep all model work on the company account",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.drain();

    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    expect(harness.generateThreadTitle).not.toHaveBeenCalled();
    expect(harness.generateBranchName).not.toHaveBeenCalled();

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-account-scope-regenerate"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );
    await harness.drain();

    expect(harness.generateThreadTitle).not.toHaveBeenCalled();
    const thread = (await harness.readModel()).threads.find(
      (entry) => entry.id === ThreadId.make("thread-1"),
    );
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("recreates a missing worktree from the thread branch before starting a turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const worktreePath = NodePath.join(harness.stateDir, "missing-worktree");

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-missing-worktree"),
        threadId: ThreadId.make("thread-1"),
        branch: "feature/restore",
        worktreePath,
      }),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-missing-worktree"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-missing-worktree"),
          role: "user",
          text: "continue",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    expect(harness.pruneWorktrees).toHaveBeenCalledWith({ cwd: "/tmp/provider-project" });
    expect(harness.createWorktree).toHaveBeenCalledWith({
      cwd: "/tmp/provider-project",
      refName: "feature/restore",
      path: worktreePath,
    });
    expect(harness.createWorktree.mock.invocationCallOrder[0]).toBeLessThan(
      harness.startSession.mock.invocationCallOrder[0]!,
    );
  });

  it.each([false, true])(
    "runs saved Opus 5.5 with a stale Opus 5 hint (existing session=%s)",
    async (existing) => {
      const saved = createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-opus-5-5",
        [{ id: "effort", value: "max" }],
      );
      const old = createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-opus-5", [
        { id: "effort", value: "medium" },
      ]);
      const harness = await createHarness({
        threadModelSelection: existing ? old : saved,
        sessionModelSwitch: "unsupported",
      });
      if (existing) {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make("old-opus-send"),
            threadId: ThreadId.make("thread-1"),
            message: {
              messageId: asMessageId("old-opus-message"),
              role: "user",
              text: "old turn",
              attachments: [],
            },
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "approval-required",
            createdAt: "2026-01-01T00:00:00.000Z",
          }),
        );
        await waitFor(() => harness.sendTurn.mock.calls.length === 1);
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.meta.update",
            modelChangeGuard: {
              sourceThreadId: ThreadId.make("thread-1"),
              expectedModelSelection: (await harness.readModel()).threads[0]!.modelSelection,
            },
            commandId: CommandId.make("save-opus-55"),
            threadId: ThreadId.make("thread-1"),
            modelSelection: saved,
          }),
        );
      }
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("saved-opus-send"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("saved-opus-message"),
            role: "user",
            text: "verify saved model",
            attachments: [],
          },
          modelSelection: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "claude-opus-5",
            [{ id: "effort", value: "medium" }],
          ),
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === (existing ? 2 : 1));
      expect(harness.startSession.mock.calls.at(-1)?.[1]).toMatchObject({ modelSelection: saved });
      expect(harness.sendTurn.mock.calls.at(-1)?.[0]).toMatchObject({ modelSelection: saved });
      const thread = (await harness.readModel()).threads.find(
        (t) => t.id === ThreadId.make("thread-1"),
      );
      expect(thread?.modelSelection).toEqual(saved);
    },
  );

  it.each([
    ["claude-opus-5-5", "claude-opus-5"],
    ["claude-opus-5", "claude-opus-5-5"],
  ])(
    "desktop idle picker saves and the next ordinary turn runs it (%s -> %s)",
    async (from, to) => {
      const current = createModelSelection(ProviderInstanceId.make("claudeAgent"), from);
      const picked = createModelSelection(ProviderInstanceId.make("claudeAgent"), to);
      const harness = await createHarness({
        threadModelSelection: current,
        sessionModelSwitch: "in-session",
      });
      const update = resolveThreadMetadataUpdateForNextTurn({
        threadId: ThreadId.make("thread-1"),
        currentModelSelection: current,
        nextModelSelection: picked,
        currentBranch: null,
      });
      expect(update).not.toBeNull();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("desktop-picker-save"),
          threadId: ThreadId.make("thread-1"),
          ...update!,
        }),
      );
      expect((await harness.readModel()).threads[0]!.modelSelection).toEqual(picked);
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("desktop-after-picker"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("desktop-after-picker"),
            role: "user",
            text: "verify desktop pick",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({ modelSelection: picked });
    },
  );

  it("stale desktop picker refuses visibly and retains the newer saved selection", async () => {
    const displayed = createModelSelection(
      ProviderInstanceId.make("claudeAgent"),
      "claude-opus-5-5",
    );
    const newer = createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-opus-5-5", [
      { id: "effort", value: "max" },
    ]);
    const harness = await createHarness({ threadModelSelection: displayed });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("concurrent-model-save"),
        threadId: ThreadId.make("thread-1"),
        modelSelection: newer,
        modelChangeGuard: {
          sourceThreadId: ThreadId.make("thread-1"),
          expectedModelSelection: displayed,
        },
      }),
    );
    const update = resolveThreadMetadataUpdateForNextTurn({
      threadId: ThreadId.make("thread-1"),
      currentModelSelection: displayed,
      nextModelSelection: { ...displayed, model: "claude-opus-5" },
      currentBranch: null,
    });
    const refusal = await Effect.runPromise(
      harness.engine
        .dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("stale-desktop-save"),
          threadId: ThreadId.make("thread-1"),
          ...update!,
        })
        .pipe(Effect.flip),
    );
    // Same formatter feeds ChatView's visible thread error, not a silent success.
    expect(threadSettingsErrorMessage(refusal, "Failed to send message.")).toContain(
      "model selection changed",
    );
    expect((await harness.readModel()).threads[0]!.modelSelection).toEqual(newer);
    expect(harness.sendTurn).not.toHaveBeenCalled();
  });

  it.each([false, true])("guarded account switch fresh=%s retains CAS", async (fresh) => {
    const saved = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5-codex");
    const picked = { ...saved, instanceId: ProviderInstanceId.make("codex_spare") };
    const harness = await createHarness({
      threadModelSelection: saved,
      providerSnapshots: subscriptionProviders(20),
    });
    const outcome = await Effect.runPromise(
      harness.engine
        .dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("guarded-account-switch"),
          threadId: ThreadId.make("thread-1"),
          modelSelection: picked,
          modelChangeGuard: {
            sourceThreadId: ThreadId.make("thread-1"),
            expectedModelSelection: fresh ? saved : picked,
          },
        })
        .pipe(Effect.exit),
    );
    expect(outcome._tag).toBe(fresh ? "Success" : "Failure");
    expect((await harness.readModel()).threads[0]!.modelSelection).toEqual(fresh ? picked : saved);
    if (!fresh) return;
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("account-next-send"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("account-next-send"),
          role: "user",
          text: "verify account",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({ modelSelection: picked });
  });

  it("non-mobile legacy unguarded pick still saves and its ordinary send proceeds", async () => {
    const saved = createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-opus-5-5");
    const picked = { ...saved, model: "claude-opus-5" };
    const harness = await createHarness({
      threadModelSelection: saved,
      sessionModelSwitch: "in-session",
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("legacy-phone:model-selection"),
        threadId: ThreadId.make("thread-1"),
        title: "Legacy pick",
        modelSelection: picked,
      }),
    );
    expect((await harness.readModel()).threads[0]).toMatchObject({
      title: "Legacy pick",
      modelSelection: picked,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("legacy-phone"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("legacy-phone"),
          role: "user",
          text: "verify legacy pick",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({ modelSelection: picked });
  });

  it.each(
    [false, true].flatMap((picked) => [false, true].map((forbidden) => ({ picked, forbidden }))),
  )(
    "mobile settings-sync preserves saved model and sends (picked=$picked, forbidden=$forbidden)",
    async ({ picked, forbidden }) => {
      const saved = createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-opus-5-5");
      const stale = {
        ...saved,
        instanceId: ProviderInstanceId.make(forbidden ? "forbidden-account" : "claudeAgent"),
        model: "claude-opus-5",
      };
      const harness = await createHarness({
        threadModelSelection: saved,
        sessionModelSwitch: "in-session",
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "project.meta.update",
          commandId: CommandId.make("mobile-account-scope"),
          projectId: asProjectId("project-1"),
          allowedProviderInstanceIds: [saved.instanceId],
        }),
      );
      const update = {
        type: "thread.meta.update" as const,
        commandId: CommandId.make("mobile-stale:model-selection"),
        threadId: ThreadId.make("thread-1"),
        modelSelection: stale,
        title: "Other mobile metadata",
      };
      const options = { origin: { surface: "mobile" as const, appVersion: "1.1.0" } };
      const first = await Effect.runPromise(harness.engine.dispatch(update, options));
      const retry = await Effect.runPromise(harness.engine.dispatch(update, options));
      expect(retry).toEqual(first);
      const thread = (await harness.readModel()).threads[0]!;
      expect(thread).toMatchObject({ title: "Other mobile metadata", modelSelection: saved });
      const notices = thread.activities.filter((a) => a.kind === "thread.model-change-ignored");
      expect(notices).toHaveLength(1);
      expect(notices[0]?.summary).toContain("Update Turnless on the phone");
      expect(notices[0]?.payload).toEqual({
        currentModelSelection: saved,
        requestedModelSelection: stale,
      });
      const client = guardClientTurnStartModelSelection({
        type: "thread.turn.start",
        commandId: CommandId.make("mobile-stale"),
        threadId: ThreadId.make("thread-1"),
        modelSelection: stale,
        ...(picked ? { modelSelectionPicked: true as const } : {}),
        message: {
          messageId: asMessageId("mobile-stale"),
          role: "user",
          text: "verify mobile send",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      await Effect.runPromise(
        harness.engine.dispatch(
          { ...client, message: { ...client.message, attachments: [] } },
          options,
        ),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({ modelSelection: saved });
      expect((await harness.readModel()).threads[0]!.modelSelection).toEqual(saved);
    },
  );

  it("mobile equal or absent metadata model adds no ignored-write notice", async () => {
    const saved = createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-opus-5-5");
    const harness = await createHarness({ threadModelSelection: saved });
    for (const [i, modelSelection] of [saved, undefined].entries()) {
      await Effect.runPromise(
        harness.engine.dispatch(
          {
            type: "thread.meta.update",
            commandId: CommandId.make(`mobile-no-notice-${i}`),
            threadId: ThreadId.make("thread-1"),
            ...(modelSelection ? { modelSelection } : {}),
            title: "Allowed title",
          },
          { origin: { surface: "mobile", appVersion: "1.1.0" } },
        ),
      );
    }
    const thread = (await harness.readModel()).threads[0]!;
    expect(thread.modelSelection).toEqual(saved);
    expect(thread.activities.filter((a) => a.kind === "thread.model-change-ignored")).toHaveLength(
      0,
    );
  });

  it.each([
    ["claude-opus-5-5", "claude-opus-5"],
    ["claude-opus-5", "claude-opus-5-5"],
  ])(
    "saved model change reaches existing Claude session without a send hint (%s -> %s)",
    async (from, to) => {
      const before = createModelSelection(ProviderInstanceId.make("claudeAgent"), from);
      const after = createModelSelection(ProviderInstanceId.make("claudeAgent"), to);
      const harness = await createHarness({
        threadModelSelection: before,
        sessionModelSwitch: "in-session",
      });
      const ordinary = (id: string) => ({
        type: "thread.turn.start" as const,
        commandId: CommandId.make(id),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId(id),
          role: "user" as const,
          text: "verify saved model",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required" as const,
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      await Effect.runPromise(harness.engine.dispatch(ordinary("before-model-save")));
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("explicit-model-save"),
          threadId: ThreadId.make("thread-1"),
          modelSelection: after,
          modelChangeGuard: {
            sourceThreadId: ThreadId.make("thread-1"),
            expectedModelSelection: before,
          },
        }),
      );
      await Effect.runPromise(harness.engine.dispatch(ordinary("after-model-save")));
      await waitFor(() => harness.sendTurn.mock.calls.length === 2);
      expect(harness.sendTurn.mock.calls.at(-1)?.[0]).toMatchObject({ modelSelection: after });
      expect((await harness.readModel()).threads[0]!.modelSelection).toEqual(after);
    },
  );

  it("forwards codex model options through session start and turn send", async () => {
    const harness = await createHarness({
      threadModelSelection: createModelSelection(
        ProviderInstanceId.make("codex"),
        "gpt-5.3-codex",
        [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ],
      ),
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-fast"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-fast"),
          role: "user",
          text: "hello fast mode",
          attachments: [],
        },
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ]),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ]),
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ]),
    });
  });

  it("forwards claude effort options through session start and turn send", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
        options: [{ id: "effort", value: "max" }],
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-effort"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-effort"),
          role: "user",
          text: "hello with effort",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "max" }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-sonnet-4-6",
        [{ id: "effort", value: "max" }],
      ),
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-sonnet-4-6",
        [{ id: "effort", value: "max" }],
      ),
    });
  });

  it("forwards claude fast mode options through session start and turn send", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
        options: [{ id: "fastMode", value: true }],
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-fast-mode"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-fast-mode"),
          role: "user",
          text: "hello with fast mode",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "fastMode", value: true }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-opus-4-6",
        [{ id: "fastMode", value: true }],
      ),
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-opus-4-6",
        [{ id: "fastMode", value: true }],
      ),
    });
  });

  it("forwards plan interaction mode to the provider turn request", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("cmd-interaction-mode-set-plan"),
        threadId: ThreadId.make("thread-1"),
        interactionMode: "plan",
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-plan"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-plan"),
          role: "user",
          text: "plan this change",
          attachments: [],
        },
        interactionMode: "plan",
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      interactionMode: "plan",
    });
  });

  it("preserves the active session model when in-session model switching is unsupported", async () => {
    const harness = await createHarness({ sessionModelSwitch: "unsupported" });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unsupported-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unsupported-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unsupported-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unsupported-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
    });
  });

  effectIt.effect(
    "rejects changing models after start when the provider requires a new thread",
    () =>
      Effect.gen(function* () {
        const harness = yield* Effect.promise(() =>
          createHarness({ requiresNewThreadForModelChange: true }),
        );
        const now = "2026-01-01T00:00:00.000Z";

        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-turn-start-restricted-1"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("user-message-restricted-1"),
            role: "user",
            text: "first",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        });

        yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));

        yield* harness.engine.dispatch({
          type: "thread.meta.update",
          modelChangeGuard: {
            sourceThreadId: ThreadId.make("thread-1"),
            expectedModelSelection: (yield* Effect.promise(() => harness.readModel())).threads[0]!
              .modelSelection,
          },
          commandId: CommandId.make("save-restricted-model"),
          threadId: ThreadId.make("thread-1"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.1-codex" },
        });
        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-turn-start-restricted-2"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("user-message-restricted-2"),
            role: "user",
            text: "second",
            attachments: [],
          },
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.1-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        });

        yield* Effect.promise(() =>
          waitFor(async () => {
            const readModel = await harness.readModel();
            const thread = readModel.threads.find(
              (entry) => entry.id === ThreadId.make("thread-1"),
            );
            return (
              thread?.activities.some(
                (activity) => activity.kind === "provider.turn.start.failed",
              ) ?? false
            );
          }),
        );

        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        const readModel = yield* Effect.promise(() => harness.readModel());
        const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
        expect(
          thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
        ).toMatchObject({
          payload: {
            detail: expect.stringContaining(
              "cannot switch models after the conversation has started",
            ),
          },
        });
      }),
  );

  it("ignores a first-turn provider override and uses the saved account", async () => {
    const harness = await createHarness({
      threadModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-first"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-first"),
          role: "user",
          text: "hello claude",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.startSession).toHaveBeenCalledTimes(1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.providerName).toBe("codex");
    expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("codex"));
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
    ).toBeUndefined();
  });

  it("reuses the same provider session when runtime mode is unchanged", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unchanged-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unchanged-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unchanged-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unchanged-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession.mock.calls.length).toBe(1);
    expect(harness.stopSession.mock.calls.length).toBe(0);
  });

  it("restarts an existing Codex thread on a compatible saved instance", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-compatible-codex-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-compatible-codex-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        modelChangeGuard: {
          sourceThreadId: ThreadId.make("thread-1"),
          expectedModelSelection: (await harness.readModel()).threads[0]!.modelSelection,
        },
        commandId: CommandId.make("save-compatible-account"),
        threadId: ThreadId.make("thread-1"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex_work"), model: "gpt-5-codex" },
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-compatible-codex-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-compatible-codex-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex_work"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.startSession).toHaveBeenCalledTimes(2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex_work"),
      resumeCursor: { opaque: "resume-1" },
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("codex_work"));
  });

  it("defers an account switch while a turn is running and sends on the current session", async () => {
    let guardFailures = 0;
    const harness = await createHarness({
      // Mirrors ProviderService.startSession: switching instances while the
      // previous instance still has a turn in flight is refused.
      startSessionEffect: (session) =>
        session.providerInstanceId === ProviderInstanceId.make("codex_work")
          ? Effect.sync(() => {
              guardFailures += 1;
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  new ProviderValidationError({
                    operation: "ProviderService.startSession",
                    issue: "Thread 'thread-1' still has active work on its previous provider instance.",
                  }),
                ),
              ),
            )
          : Effect.succeed(session),
    });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const startTurn = (index: number, instanceId: string) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-turn-start-midturn-${index}`),
          threadId,
          message: {
            messageId: asMessageId(`user-message-midturn-${index}`),
            role: "user",
            text: index === 0 ? "first" : `delivery ${index}`,
            attachments: [],
          },
          modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model: "gpt-5-codex" },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        }),
      );

    await startTurn(0, "codex");
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-midturn-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-running"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        modelChangeGuard: {
          sourceThreadId: threadId,
          expectedModelSelection: (await harness.readModel()).threads[0]!.modelSelection,
        },
        commandId: CommandId.make("save-midturn-account"),
        threadId,
        modelSelection: { instanceId: ProviderInstanceId.make("codex_work"), model: "gpt-5-codex" },
      }),
    );
    for (const index of [1, 2, 3]) {
      await startTurn(index, "codex_work");
    }
    await harness.drain();

    expect(guardFailures).toBe(0);
    expect(harness.startSession).toHaveBeenCalledTimes(1);
    expect(harness.sendTurn).toHaveBeenCalledTimes(4);
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("codex"));
    expect(
      thread?.activities.filter((activity) => activity.kind === "provider.turn.start.failed"),
    ).toEqual([]);
  });

  it("restarts the provider session when the thread workspace changes", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-workspace-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-workspace-1"),
          role: "user",
          text: "first in project root",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      cwd: "/tmp/provider-project",
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-worktree-change"),
        threadId: ThreadId.make("thread-1"),
        worktreePath: "/tmp/provider-project-worktree",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-workspace-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-workspace-2"),
          role: "user",
          text: "second in worktree",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      cwd: "/tmp/provider-project-worktree",
      resumeCursor: { opaque: "resume-1" },
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
      runtimeMode: "approval-required",
    });
  });

  it("restarts claude sessions when claude effort changes", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
        options: [{ id: "effort", value: "medium" }],
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-effort-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-effort-1"),
          role: "user",
          text: "first claude turn",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "medium" }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        modelChangeGuard: {
          sourceThreadId: ThreadId.make("thread-1"),
          expectedModelSelection: (await harness.readModel()).threads[0]!.modelSelection,
        },
        commandId: CommandId.make("save-effort-max"),
        threadId: ThreadId.make("thread-1"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "max" }],
        ),
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-effort-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-effort-2"),
          role: "user",
          text: "second claude turn",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "max" }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      resumeCursor: { opaque: "resume-1" },
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-sonnet-4-6",
        [{ id: "effort", value: "max" }],
      ),
    });
  });

  it("restarts the provider session when runtime mode is updated on the thread", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-initial-full-access"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-runtime-mode-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-runtime-mode-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-1"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return thread?.runtimeMode === "approval-required";
    });
    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-runtime-mode-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-runtime-mode-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      resumeCursor: { opaque: "resume-1" },
      runtimeMode: "approval-required",
    });
    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.runtimeMode).toBe("approval-required");
  });

  it("does not inject derived model options when restarting claude on runtime mode changes", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-runtime-mode-claude"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "claudeAgent",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-claude-no-options"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);

    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
      runtimeMode: "approval-required",
    });
  });

  it("does not stop the active session when restart fails before rebind", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-initial-full-access-2"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-restart-failure-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-restart-failure-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    harness.startSession.mockImplementationOnce(
      (_: unknown, __: unknown) => Effect.fail("simulated restart failure") as never,
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-restart-failure"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return thread?.runtimeMode === "approval-required";
    });
    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await harness.drain();

    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.sendTurn.mock.calls.length).toBe(1);

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.runtimeMode).toBe("full-access");
  });

  it("rejects provider changes after a thread is already bound to a session provider", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-switch-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-switch-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        modelChangeGuard: {
          sourceThreadId: ThreadId.make("thread-1"),
          expectedModelSelection: (await harness.readModel()).threads[0]!.modelSelection,
        },
        commandId: CommandId.make("save-cmd-turn-start-provider-switch-2"),
        threadId: ThreadId.make("thread-1"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-switch-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-switch-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return (
        thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed") ??
        false
      );
    });

    expect(harness.startSession.mock.calls.length).toBe(1);
    expect(harness.sendTurn.mock.calls.length).toBe(1);
    expect(harness.stopSession.mock.calls.length).toBe(0);

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.providerName).toBe("codex");
    expect(thread?.session?.runtimeMode).toBe("approval-required");
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
    ).toMatchObject({
      payload: {
        detail: expect.stringContaining("cannot switch to 'claudeAgent'"),
      },
    });
  });

  it("rejects cross-driver provider changes after the existing thread session has stopped", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-stopped-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "stopped",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        modelChangeGuard: {
          sourceThreadId: ThreadId.make("thread-1"),
          expectedModelSelection: (await harness.readModel()).threads[0]!.modelSelection,
        },
        commandId: CommandId.make("save-cmd-turn-start-stopped-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-stopped-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-stopped-provider-switch"),
          role: "user",
          text: "continue with claude",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return (
        thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed") ??
        false
      );
    });

    expect(harness.startSession.mock.calls.length).toBe(0);
    expect(harness.sendTurn.mock.calls.length).toBe(0);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
    ).toMatchObject({
      payload: {
        detail: expect.stringContaining("cannot switch to 'claudeAgent'"),
      },
    });
  });

  it("keeps the recorded account when a switch with incompatible resume state is refused", async () => {
    const harness = await createHarness({
      providerSnapshots: [
        { instanceId: ProviderInstanceId.make("claudeAgent") },
        { instanceId: ProviderInstanceId.make("claudeAgent_2") },
      ] as never,
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-refused-account-switch"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "stopped",
          providerName: "claudeAgent",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        modelChangeGuard: {
          sourceThreadId: ThreadId.make("thread-1"),
          expectedModelSelection: (await harness.readModel()).threads[0]!.modelSelection,
        },
        commandId: CommandId.make("save-cmd-turn-start-refused-account-switch"),
        threadId: ThreadId.make("thread-1"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent_2"),
          model: "claude-opus-4-6",
        },
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-refused-account-switch"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-refused-account-switch"),
          role: "user",
          text: "continue on the other account",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent_2"),
          model: "claude-opus-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return (
        thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed") ??
        false
      );
    });

    expect(harness.startSession.mock.calls.length).toBe(0);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
    ).toMatchObject({
      payload: { detail: expect.stringContaining("resume state is incompatible") },
    });
    // The next turn reads this account, so a refusal must not record the requested one.
    expect(thread?.session?.providerInstanceId).toBe("claudeAgent");
  });

  it("reacts to thread.turn.interrupt-requested by calling provider interrupt", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-1"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-turn-interrupt"),
        threadId: ThreadId.make("thread-1"),
        turnId: asTurnId("turn-1"),
        createdAt: now,
      }),
    );

    await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
    expect(harness.interruptTurn.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
    });
  });

  it("refuses an exact-turn interrupt once a newer turn owns the session", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-newer-session"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-new"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await expect(
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make("cmd-old-turn-interrupt"),
          threadId: ThreadId.make("thread-1"),
          turnId: asTurnId("turn-old"),
          createdAt: now,
        }),
      ),
    ).rejects.toMatchObject({ _tag: "OrchestrationThreadNotIdleError", noWrite: true });
    await harness.drain();
    expect(harness.interruptTurn).not.toHaveBeenCalled();
  });

  effectIt.effect(
    "stops a running session and records the failure when provider interrupt fails",
    () =>
      Effect.gen(function* () {
        const harness = yield* Effect.promise(() =>
          createHarness({
            interruptTurnEffect: () =>
              Effect.fail(
                new ProviderAdapterRequestError({
                  provider: "codex",
                  method: "thread.interrupt",
                  detail: "provider session disappeared",
                }),
              ),
            stopSessionEffect: () =>
              Effect.fail(
                new ProviderAdapterRequestError({
                  provider: "codex",
                  method: "session.stop",
                  detail: "provider process already exited",
                }),
              ),
          }),
        );
        const now = "2026-01-01T00:00:00.000Z";

        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-session-set-interrupt-failure"),
          threadId: ThreadId.make("thread-1"),
          session: {
            threadId: ThreadId.make("thread-1"),
            status: "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: asTurnId("turn-1"),
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        });

        yield* harness.engine.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make("cmd-turn-interrupt-provider-failure"),
          threadId: ThreadId.make("thread-1"),
          turnId: asTurnId("turn-1"),
          createdAt: now,
        });

        yield* Effect.promise(() =>
          waitFor(async () => {
            const thread = (await harness.readModel()).threads.find(
              (entry) => entry.id === ThreadId.make("thread-1"),
            );
            return thread?.session?.status === "stopped";
          }),
        );

        const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
          (entry) => entry.id === ThreadId.make("thread-1"),
        );
        expect(thread?.session).toMatchObject({
          status: "stopped",
          activeTurnId: null,
          lastError: "provider session disappeared",
        });
        expect(
          thread?.activities.find((activity) => activity.kind === "provider.turn.interrupt.failed"),
        ).toMatchObject({
          summary: "Provider turn interrupt failed",
          payload: { detail: "provider session disappeared" },
        });
        expect(harness.stopSession).toHaveBeenCalledWith({ threadId: ThreadId.make("thread-1") });
      }),
  );

  effectIt.effect("stops a starting session without a bound turn when interrupt fails", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() =>
        createHarness({
          interruptTurnEffect: () =>
            Effect.fail(
              new ProviderAdapterRequestError({
                provider: "codex",
                method: "thread.interrupt",
                detail: "provider session disappeared",
              }),
            ),
        }),
      );
      const now = "2026-01-01T00:00:00.000Z";

      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-interrupt-starting"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "starting",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });

      yield* harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-turn-interrupt-starting-provider-failure"),
        threadId: ThreadId.make("thread-1"),
        createdAt: now,
      });

      yield* Effect.promise(() => harness.drain());

      const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === ThreadId.make("thread-1"),
      );
      expect(thread?.session).toMatchObject({
        status: "stopped",
        activeTurnId: null,
        lastError: "provider session disappeared",
      });
      expect(harness.stopSession).toHaveBeenCalledWith({ threadId: ThreadId.make("thread-1") });
      expect(
        thread?.activities.find((activity) => activity.kind === "provider.turn.interrupt.failed"),
      ).toMatchObject({ payload: { detail: "provider session disappeared" } });
    }),
  );

  effectIt.effect("does not overwrite a session that became ready while an interrupt failed", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() => createHarness());
      const now = "2026-01-01T00:00:00.000Z";
      const completedAt = "2026-01-01T00:00:01.000Z";

      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-interrupt-race"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-1"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });

      harness.interruptTurn.mockImplementation(() =>
        harness.engine
          .dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-session-set-natural-completion"),
            threadId: ThreadId.make("thread-1"),
            session: {
              threadId: ThreadId.make("thread-1"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "approval-required",
              activeTurnId: null,
              lastError: null,
              updatedAt: completedAt,
            },
            createdAt: completedAt,
          })
          .pipe(
            Effect.catchCause((cause) => Effect.die(cause)),
            Effect.andThen(
              Effect.fail(
                new ProviderAdapterRequestError({
                  provider: "codex",
                  method: "thread.interrupt",
                  detail: "provider session disappeared",
                }),
              ),
            ),
          ),
      );

      yield* harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-turn-interrupt-race"),
        threadId: ThreadId.make("thread-1"),
        turnId: asTurnId("turn-1"),
        createdAt: now,
      });

      yield* Effect.promise(() => harness.drain());

      const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === ThreadId.make("thread-1"),
      );
      expect(thread?.session).toMatchObject({
        status: "ready",
        activeTurnId: null,
        lastError: null,
        updatedAt: completedAt,
      });
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(
        thread?.activities.some((activity) => activity.kind === "provider.turn.interrupt.failed"),
      ).toBe(false);
    }),
  );

  it("starts a fresh session when only projected session state exists", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-stale"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-stale"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-stale"),
          role: "user",
          text: "resume codex",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      runtimeMode: "approval-required",
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
    });
  });

  it("rejects active runtime sessions that are missing provider instance ids", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-missing-instance"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    harness.runtimeSessions.push({
      provider: ProviderDriverKind.make("codex"),
      status: "ready",
      runtimeMode: "approval-required",
      threadId: ThreadId.make("thread-1"),
      cwd: "/tmp/provider-project",
      resumeCursor: { opaque: "resume-without-instance" },
      createdAt: now,
      updatedAt: now,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-missing-instance"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-missing-instance"),
          role: "user",
          text: "resume codex",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return (
        thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed") ??
        false
      );
    });

    expect(harness.startSession.mock.calls.length).toBe(0);
    expect(harness.sendTurn.mock.calls.length).toBe(0);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
    ).toMatchObject({
      payload: {
        detail: expect.stringContaining("without a provider instance id"),
      },
    });
  });

  it("forwards approval responses without reading unrelated message bodies", async () => {
    const harness = await createHarness({ unreadableHistory: true });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-approval"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.approval.respond",
        commandId: CommandId.make("cmd-approval-respond"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("approval-request-1"),
        decision: "accept",
        createdAt: now,
      }),
    );

    await harness.drain();
    expect(harness.respondToRequest.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
      requestId: "approval-request-1",
      decision: "accept",
    });
    const events = await Effect.runPromise(
      Stream.runCollect(
        harness.engine.readThreadEvents({
          threadId: ThreadId.make("thread-1"),
          fromSequenceExclusive: 0,
          toSequenceInclusive: Number.MAX_SAFE_INTEGER,
        }),
      ),
    );
    const appendedKinds = Array.from(events).map((event) =>
      event.type === "thread.activity-appended" ? event.payload.activity.kind : event.type,
    );
    expect(appendedKinds).toContain("approval.resolved");
  });

  it("forwards user input answers without reading unrelated message bodies", async () => {
    const harness = await createHarness({ unreadableHistory: true });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-user-input"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.user-input.respond",
        commandId: CommandId.make("cmd-user-input-respond"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("user-input-request-1"),
        answers: {
          sandbox_mode: "workspace-write",
        },
        createdAt: now,
      }),
    );

    await harness.drain();
    expect(harness.respondToUserInput.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
      requestId: "user-input-request-1",
      answers: {
        sandbox_mode: "workspace-write",
      },
    });
  });

  it.each(["running", "stopped"] as const)(
    "normalizes stale approval callbacks in %s sessions",
    async (status) => {
      const harness = await createHarness();
      const now = "2026-01-01T00:00:00.000Z";
      harness.respondToRequest.mockImplementation(() =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: ProviderDriverKind.make("codex"),
            method: "item/requestApproval/decision",
            detail: "Unknown pending Codex approval request: approval-request-1",
          }),
        ),
      );

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-session-set-for-approval-error"),
          threadId: ThreadId.make("thread-1"),
          session: {
            threadId: ThreadId.make("thread-1"),
            status,
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        }),
      );

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("cmd-approval-requested"),
          threadId: ThreadId.make("thread-1"),
          activity: {
            id: EventId.make("activity-approval-requested"),
            tone: "approval",
            kind: "approval.requested",
            summary: "Command approval requested",
            payload: {
              requestId: "approval-request-1",
              requestKind: "command",
            },
            turnId: null,
            createdAt: now,
          },
          createdAt: now,
        }),
      );

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.approval.respond",
          commandId: CommandId.make("cmd-approval-respond-stale"),
          threadId: ThreadId.make("thread-1"),
          requestId: asApprovalRequestId("approval-request-1"),
          decision: "acceptForSession",
          createdAt: now,
        }),
      );

      await waitFor(async () => {
        const readModel = await harness.readModel();
        const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
        if (!thread) return false;
        return thread.activities.some(
          (activity) => activity.kind === "provider.approval.respond.failed",
        );
      });

      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      expect(thread).toBeDefined();

      const failureActivity = thread?.activities.find(
        (activity) => activity.kind === "provider.approval.respond.failed",
      );
      expect(failureActivity).toBeDefined();
      expect(failureActivity?.payload).toMatchObject({
        requestId: "approval-request-1",
        detail: expect.stringContaining("Stale pending approval request: approval-request-1"),
      });

      const resolvedActivity = thread?.activities.find(
        (activity) =>
          activity.kind === "approval.resolved" &&
          typeof activity.payload === "object" &&
          activity.payload !== null &&
          (activity.payload as Record<string, unknown>).requestId === "approval-request-1",
      );
      expect(resolvedActivity).toBeUndefined();
    },
  );

  it.each(["running", "stopped"] as const)(
    "normalizes stale user-input callbacks in %s sessions",
    async (status) => {
      const harness = await createHarness();
      const now = "2026-01-01T00:00:00.000Z";
      harness.respondToUserInput.mockImplementation(() =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: ProviderDriverKind.make("claudeAgent"),
            method: "item/tool/respondToUserInput",
            detail: "Unknown pending Codex user input request: user-input-request-1",
          }),
        ),
      );

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-session-set-for-user-input-error"),
          threadId: ThreadId.make("thread-1"),
          session: {
            threadId: ThreadId.make("thread-1"),
            status,
            providerName: "claudeAgent",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        }),
      );

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("cmd-user-input-requested"),
          threadId: ThreadId.make("thread-1"),
          activity: {
            id: EventId.make("activity-user-input-requested"),
            tone: "info",
            kind: "user-input.requested",
            summary: "User input requested",
            payload: {
              requestId: "user-input-request-1",
              questions: [
                {
                  id: "sandbox_mode",
                  header: "Sandbox",
                  question: "Which mode should be used?",
                  options: [
                    {
                      label: "workspace-write",
                      description: "Allow workspace writes only",
                    },
                  ],
                },
              ],
            },
            turnId: null,
            createdAt: now,
          },
          createdAt: now,
        }),
      );

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.user-input.respond",
          commandId: CommandId.make("cmd-user-input-respond-stale"),
          threadId: ThreadId.make("thread-1"),
          requestId: asApprovalRequestId("user-input-request-1"),
          answers: {
            sandbox_mode: "workspace-write",
          },
          createdAt: now,
        }),
      );

      await waitFor(async () => {
        const readModel = await harness.readModel();
        const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
        if (!thread) return false;
        return thread.activities.some(
          (activity) => activity.kind === "provider.user-input.respond.failed",
        );
      });

      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      expect(thread).toBeDefined();

      const failureActivity = thread?.activities.find(
        (activity) => activity.kind === "provider.user-input.respond.failed",
      );
      expect(failureActivity).toBeDefined();
      expect(failureActivity?.payload).toMatchObject({
        requestId: "user-input-request-1",
        detail: expect.stringContaining("Stale pending user-input request: user-input-request-1"),
      });

      const resolvedActivity = thread?.activities.find(
        (activity) =>
          activity.kind === "user-input.resolved" &&
          typeof activity.payload === "object" &&
          activity.payload !== null &&
          (activity.payload as Record<string, unknown>).requestId === "user-input-request-1",
      );
      expect(resolvedActivity).toBeUndefined();
    },
  );

  effectIt.effect.each([
    { missing: false, alive: false },
    { missing: true, alive: false },
    { missing: true, alive: true },
  ])(
    "stops a provider session only when a missing binding has no live adapter (%o)",
    ({ missing, alive }) =>
      Effect.gen(function* () {
        const harness = yield* Effect.promise(() =>
          createHarness({
            unreadableHistory: true,
            ...(missing
              ? {
                  stopSessionEffect: () =>
                    Effect.fail(
                      new ProviderValidationError({
                        operation: "stopSession",
                        issue:
                          "Cannot route thread 'thread-1' because no persisted provider binding exists.",
                      }),
                    ),
                }
              : {}),
          }),
        );
        const now = "2026-01-01T00:00:00.000Z";

        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-session-set-for-stop"),
          threadId: ThreadId.make("thread-1"),
          session: {
            threadId: ThreadId.make("thread-1"),
            status: "ready",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex_work"),
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        });

        if (alive)
          harness.runtimeSessions.push({
            provider: ProviderDriverKind.make("codex"),
            status: "ready",
            runtimeMode: "approval-required",
            threadId: ThreadId.make("thread-1"),
            cwd: "/tmp/provider-project",
            createdAt: now,
            updatedAt: now,
          });
        yield* harness.engine.dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make("cmd-session-stop"),
          threadId: ThreadId.make("thread-1"),
          createdAt: now,
        });

        yield* Effect.promise(() => harness.drain());
        expect(harness.stopSession).toHaveBeenCalledWith({ threadId: ThreadId.make("thread-1") });
        const thread = yield* harness.snapshotQuery
          .getThreadShellById(ThreadId.make("thread-1"))
          .pipe(Effect.map(Option.getOrThrow));
        expect(thread.session).not.toBeNull();
        expect(thread.session?.status).toBe(alive ? "ready" : "stopped");
        expect(thread.session?.threadId).toBe("thread-1");
        expect(thread.session?.providerInstanceId).toBe(ProviderInstanceId.make("codex_work"));
        expect(thread.session?.activeTurnId).toBeNull();
      }),
  );

  effectIt.effect("stops a ready provider session after automatic settlement", () =>
    Effect.gen(function* () {
      const sessionStopped = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          stopSessionEffect: () => Deferred.succeed(sessionStopped, undefined).pipe(Effect.asVoid),
        }),
      );
      const now = "2026-01-01T00:00:00.000Z";

      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-auto-settle"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex_work"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });
      const beforeSettlement = yield* Effect.promise(() => harness.readModel());

      yield* harness.engine.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("cmd-auto-settle-with-session"),
        threadId: ThreadId.make("thread-1"),
        snapshotSequence: beforeSettlement.snapshotSequence,
        settledAt: now,
      });

      yield* Deferred.await(sessionStopped);
      yield* Effect.promise(() => harness.drain());
      const readModel = yield* Effect.promise(() => harness.readModel());
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      expect(thread?.settledOverride).toBe("settled");
      expect(thread?.session?.status).toBe("stopped");
      expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("codex_work"));
    }),
  );
});
