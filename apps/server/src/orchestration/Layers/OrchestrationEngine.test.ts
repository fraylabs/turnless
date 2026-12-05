import * as SqlClient from "effect/unstable/sql/SqlClient";
import { handleDesktopUpdateDrain } from "../../desktopUpdate/updateDrain.ts";
import { recoverInterruptedProviderStart } from "../InterruptedStartRecovery.ts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import * as ConfigProvider from "effect/ConfigProvider";

import {
  ApprovalRequestId,
  EventId,
  CheckpointRef,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import { reconcilePooledQuota } from "../../provider/pooledQuotaRecovery.ts";
import { ProviderRegistry } from "../../provider/Services/ProviderRegistry.ts";
import { threadRuntime } from "../../mcp/toolkits/board/threadRuntime.ts";
import { ProjectBoardService } from "../../mcp/ProjectBoardService.ts";
import { makeProviderRegistryMock } from "../../provider/testUtils/providerRegistryMock.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vite-plus/test";

import { PersistenceSqlError } from "../../persistence/Errors.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import * as OrchestrationCommandReceipts from "../../persistence/Services/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../../persistence/Layers/Sqlite.ts";
import {
  OrchestrationEventStore,
  type OrchestrationEventStoreShape,
} from "../../persistence/Services/OrchestrationEventStore.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { OrchestrationEngineLive as OrchestrationEngineLiveBase } from "./OrchestrationEngine.ts";
import { storedConversationKind } from "../../board/ConversationKind.ts";
import {
  ServerSettingsService,
  layerTest as accountPresetSettingsTest,
} from "../../serverSettings.ts";
const accountPresetTestLayer = accountPresetSettingsTest();
const OrchestrationEngineLive = OrchestrationEngineLiveBase.pipe(
  Layer.provideMerge(accountPresetTestLayer),
);
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive as OrchestrationProjectionSnapshotQueryLiveBase } from "./ProjectionSnapshotQuery.ts";
const OrchestrationProjectionSnapshotQueryLive = OrchestrationProjectionSnapshotQueryLiveBase.pipe(
  Layer.provide(accountPresetTestLayer),
);
import * as ThreadBackgroundLiveness from "../ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../ThreadPlanProgress.ts";
import * as PreviewManager from "../../preview/Manager.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  OrchestrationProjectionPipeline,
  type OrchestrationProjectionPipelineShape,
} from "../Services/ProjectionPipeline.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { ServerConfig } from "../../config.ts";
import {
  ProviderService,
  type TurnlessToolReadiness,
} from "../../provider/Services/ProviderService.ts";

const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);
const asCheckpointRef = (value: string): CheckpointRef => CheckpointRef.make(value);
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

// What the provider says about each session's Turnless tool; a test may change it.
let turnlessToolReadiness: TurnlessToolReadiness = { state: "configured" };

function makeOrchestrationLayer(databasePath?: string) {
  const persistence = databasePath
    ? makeSqlitePersistenceLive(databasePath)
    : SqlitePersistenceMemory;
  const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-orchestration-engine-test-",
  });
  return Layer.mergeAll(
    OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
    ),
    OrchestrationProjectionSnapshotQueryLive,
  ).pipe(
    Layer.provideMerge(
      Layer.mock(ProviderService)({
        getTurnlessToolReadiness: () => Effect.sync(() => turnlessToolReadiness),
        getInstanceInfo: (instanceId) => {
          const driverKind = ProviderDriverKind.make(
            instanceId.includes("claude") ? "claudeAgent" : "codex",
          );
          return Effect.succeed({
            instanceId,
            driverKind,
            displayName: undefined,
            enabled: !instanceId.includes("disabled"),
            continuationIdentity: {
              driverKind,
              continuationKey: instanceId.includes("isolated")
                ? `codex:isolated:${instanceId}`
                : "codex:shared:test",
            },
          });
        },
      }),
    ),
    Layer.provideMerge(ThreadBackgroundLiveness.layer),
    Layer.provideMerge(PreviewManager.layer),
    Layer.provide(ThreadPlanProgress.layer),
    Layer.provideMerge(OrchestrationEventStoreLive),
    Layer.provideMerge(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(RepositoryIdentityResolver.layer),
    Layer.provideMerge(persistence),
    Layer.provideMerge(ServerConfigLayer),
    Layer.provideMerge(NodeServices.layer),
  );
}

async function createOrchestrationSystem(databasePath?: string, companyRoot?: string) {
  const runtime = ManagedRuntime.make(
    makeOrchestrationLayer(databasePath).pipe(
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
      Layer.provide(Layer.succeed(HostProcessEnvironment,
        companyRoot === undefined ? {} : { TURNLESS_EXPERIMENT_ROOT: companyRoot },
      )),
    ),
  );
  const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
  const eventStore = await runtime.runPromise(Effect.service(OrchestrationEventStore));
  const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
  const accountSettings = await runtime.runPromise(Effect.service(ServerSettingsService));
  const previewManager = await runtime.runPromise(Effect.service(PreviewManager.PreviewManager));
  const backgroundLiveness = await runtime.runPromise(
    Effect.service(ThreadBackgroundLiveness.ThreadBackgroundLivenessService),
  );
  return {
    engine,
    eventStore,
    snapshotQuery,
    reconcilePool: (
      providers: readonly ServerProvider[],
      allowSubscriptionAccountPooling = false,
    ) =>
      runtime.runPromise(
        accountSettings
          .updateSettings({ allowSubscriptionAccountPooling })
          .pipe(
            Effect.andThen(reconcilePooledQuota),
            Effect.provideService(ProviderRegistry, makeProviderRegistryMock(providers)),
          ),
      ),
    updateAccountPresets: (presets: import("@t3tools/contracts/settings").AiAccountPresets) =>
      runtime.runPromise(accountSettings.updateSettings({ aiAccountPresets: presets })),
    backgroundLiveness,
    previewManager,
    readModel: () => runtime.runPromise(snapshotQuery.getSnapshot()),
    readThread: (threadId: ThreadId) =>
      runtime.runPromise(snapshotQuery.getThreadDetailById(threadId)),
    run: <A, E>(effect: Effect.Effect<A, E>) => runtime.runPromise(effect),
    runSql: <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => runtime.runPromise(effect),
    dispose: () => runtime.dispose(),
  };
}

function now() {
  return "2026-01-01T00:00:00.000Z";
}

it("reconciles history durably across reopen and rejects collisions or a writer without partial writes", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "history-refresh-"));
  const path = NodePath.join(dir, "state.sqlite");
  let system = await createOrchestrationSystem(path);
  const threadId = ThreadId.make("import:codex:history-refresh");
  const projectId = ProjectId.make("history-project");
  const message = {
    messageId: MessageId.make("import:codex-sync:native:answer"),
    role: "assistant" as const,
    text: "Retained answer",
    createdAt: now(),
  };
  const command = {
    type: "thread.history.reconcile" as const,
    commandId: CommandId.make("history-refresh-1"),
    threadId,
    expectedLatestTurnId: null,
    expectedProviderInstanceId: ProviderInstanceId.make("codex"),
    expectedProviderSessionId: "native",
    messages: [message],
  };
  try {
    await system.run(
      system.engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("history-project"),
        projectId,
        title: "History",
        workspaceRoot: dir,
        createdAt: now(),
      }),
    );
    await system.run(
      system.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("history-thread"),
        threadId,
        projectId,
        title: "History",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: now(),
      }),
    );
    const db = new NodeSqlite.DatabaseSync(path);
    db.prepare(`INSERT INTO provider_session_runtime(thread_id,provider_name,provider_instance_id,adapter_key,runtime_mode,status,last_seen_at,resume_cursor_json,runtime_payload_json)
      VALUES (?, 'codex', 'codex', 'codex', 'full-access', 'stopped', ?, '{"threadId":"native"}', '{}')`).run(
      threadId,
      now(),
    );
    db.close();
    const accepted = await system.run(system.engine.dispatch(command));
    const before = await system.run(Stream.runCollect(system.engine.readEvents(0)));
    await system.dispose();
    system = await createOrchestrationSystem(path);
    expect(await system.run(system.engine.dispatch(command))).toEqual(accepted);
    await system.run(
      system.engine.dispatch({ ...command, commandId: CommandId.make("history-refresh-reopen") }),
    );
    expect(await system.run(Stream.runCollect(system.engine.readEvents(0)))).toEqual(before);
    await expect(
      system.run(
        system.engine.dispatch({
          ...command,
          commandId: CommandId.make("history-conflict"),
          messages: [
            { ...message, messageId: MessageId.make("import:codex-sync:new:answer") },
            { ...message, text: "Overwritten" },
          ],
        }),
      ),
    ).rejects.toBeDefined();
    expect(await system.run(Stream.runCollect(system.engine.readEvents(0)))).toEqual(before);
    const writer = new NodeSqlite.DatabaseSync(path);
    writer
      .prepare("UPDATE provider_session_runtime SET status='running' WHERE thread_id=?")
      .run(threadId);
    writer.close();
    await expect(
      system.run(
        system.engine.dispatch({
          ...command,
          commandId: CommandId.make("history-running"),
          messages: [{ ...message, messageId: MessageId.make("import:codex-sync:new:answer") }],
        }),
      ),
    ).rejects.toBeDefined();
    expect(await system.run(Stream.runCollect(system.engine.readEvents(0)))).toEqual(before);
    const idle = new NodeSqlite.DatabaseSync(path);
    idle
      .prepare(`UPDATE provider_session_runtime SET provider_instance_id='codex_current',
      runtime_payload_json='{"activeTurnId":null}' WHERE thread_id=?`)
      .run(threadId);
    idle
      .prepare(`INSERT INTO projection_thread_sessions(thread_id,status,provider_name,provider_instance_id,active_turn_id,updated_at)
      VALUES (?, 'ready', 'codex', 'codex_current', NULL, ?)`)
      .run(threadId, now());
    idle.close();
    const currentCommand = {
      ...command,
      expectedProviderInstanceId: ProviderInstanceId.make("codex_current"),
    };
    await system.run(
      system.engine.dispatch({
        ...currentCommand,
        commandId: CommandId.make("history-idle-current"),
      }),
    );
    for (const [index, patch] of [
      `UPDATE provider_session_runtime SET runtime_payload_json='{"activeTurnId":"live"}'`,
      `UPDATE provider_session_runtime SET runtime_payload_json='{}'`,
      `UPDATE provider_session_runtime SET runtime_payload_json='{"activeTurnId":null}', provider_instance_id='other'`,
    ].entries()) {
      const changed = new NodeSqlite.DatabaseSync(path);
      changed.exec(patch);
      changed.close();
      await expect(
        system.run(
          system.engine.dispatch({
            ...currentCommand,
            commandId: CommandId.make(`history-idle-reject-${index}`),
          }),
        ),
      ).rejects.toBeDefined();
    }
    const detail = await system.readThread(threadId);
    expect(Option.isSome(detail) && detail.value.messages.map((entry) => entry.text)).toEqual([
      "Retained answer",
    ]);
  } finally {
    await system.dispose();
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

const hasMetricSnapshot = (
  snapshots: ReadonlyArray<Metric.Metric.Snapshot>,
  id: string,
  attributes: Readonly<Record<string, string>>,
) =>
  snapshots.some(
    (snapshot) =>
      snapshot.id === id &&
      Object.entries(attributes).every(([key, value]) => snapshot.attributes?.[key] === value),
  );

describe("OrchestrationEngine", () => {
  it("closes a thread's preview tabs when its running turn ends", async () => {
    const system = await createOrchestrationSystem();
    const projectId = ProjectId.make("preview-turn-end-project");
    const threadId = ThreadId.make("preview-turn-end-thread");
    try {
      await system.run(
        system.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("preview-turn-end-project"),
          projectId,
          title: "Preview turn end",
          workspaceRoot: "/tmp/preview-turn-end",
          createdAt: now(),
        }),
      );
      await system.run(
        system.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("preview-turn-end-thread"),
          threadId,
          projectId,
          title: "Preview turn end",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: now(),
        }),
      );
      await system.run(
        system.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("preview-turn-started"),
          threadId,
          createdAt: now(),
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: TurnId.make("preview-turn-end-turn"),
            lastError: null,
            updatedAt: now(),
          },
        }),
      );
      await system.run(system.previewManager.open({ threadId }));
      expect((await system.run(system.previewManager.list({ threadId }))).sessions).toHaveLength(1);

      await system.run(
        system.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("preview-turn-finished"),
          threadId,
          createdAt: now(),
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now(),
          },
        }),
      );
      expect((await system.run(system.previewManager.list({ threadId }))).sessions).toHaveLength(0);
    } finally {
      await system.dispose();
    }
  });

  it("cancels queued task resolution without a later mutation", async () => {
    const system = await createOrchestrationSystem();
    let mutations = 0;
    try {
      await system.run(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const blocker = yield* Effect.forkChild(
            system.engine.withTaskResolutionGuard!(
              Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
            ),
          );
          yield* Deferred.await(entered);
          const queued = yield* Effect.forkChild(
            system.engine.withTaskResolutionGuard!(Effect.sync(() => mutations++)),
          );
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(queued);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(blocker);
          // This fences the cancelled operation's position on the same queue.
          yield* system.engine.readAdmissions!;
          expect(mutations).toBe(0);
        }),
      );
    } finally {
      await system.dispose();
    }
  });

  it("settles started task resolution before returning caller interruption", async () => {
    const system = await createOrchestrationSystem();
    let mutationCompleted = false;
    let interruptionReturned = false;
    try {
      await system.run(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const resolution = yield* Effect.forkChild(
            system.engine.withTaskResolutionGuard!(
              Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                mutationCompleted = true;
              }),
            ),
          );
          yield* Deferred.await(entered);
          const interruption = yield* Effect.forkChild(
            Fiber.interrupt(resolution).pipe(
              Effect.tap(() => Effect.sync(() => (interruptionReturned = true))),
            ),
          );
          yield* Effect.yieldNow;
          expect(interruptionReturned).toBe(false);
          expect(mutationCompleted).toBe(false);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(interruption);
          expect(mutationCompleted).toBe(true);
          expect(interruptionReturned).toBe(true);
          yield* system.engine.readAdmissions!;
        }),
      );
    } finally {
      await system.dispose();
    }
  });

  it("orders a racing admission and pause at one durable sequence boundary", async () => {
    const system = await createOrchestrationSystem();
    try {
      const command = {
        type: "project.create" as const,
        commandId: CommandId.make("maintenance-race"),
        projectId: ProjectId.make("maintenance-race"),
        title: "Race",
        workspaceRoot: "/tmp/maintenance-race",
        createdAt: now(),
      };
      const admitted = system.run(system.engine.dispatch(command));
      const paused = system.run(system.engine.pauseAdmissions!("race-owner"));
      const [admissionResult, pauseResult] = await Promise.allSettled([admitted, paused]);
      expect(pauseResult.status).toBe("fulfilled");
      if (pauseResult.status !== "fulfilled") return;
      const projects = (await system.readModel()).projects;
      if (admissionResult.status === "fulfilled") {
        expect(admissionResult.value.sequence).toBeLessThanOrEqual(
          pauseResult.value.lastAdmittedSequence,
        );
        expect(projects).toHaveLength(1);
      } else {
        expect(admissionResult.reason).toMatchObject({
          _tag: "OrchestrationAdmissionsPausedError",
          noWrite: true,
        });
        expect(projects).toHaveLength(0);
      }
      expect(await system.run(system.engine.readAdmissions!)).toEqual(pauseResult.value);
    } finally {
      await system.dispose();
    }
  });

  effectIt.effect(
    "expires an abandoned update pause without requests, persists resume, and wakes admission waiters",
    () =>
      Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        const sql = yield* SqlClient.SqlClient;
        const pause = yield* engine.pauseAdmissions!("desktop-update:abandoned");
        const waiter = yield* Effect.forkScoped(engine.awaitAdmissionsOpen!);
        yield* TestClock.adjust("15 minutes");
        // A repeated begin must not renew the original lease.
        expect(yield* engine.pauseAdmissions!("desktop-update:abandoned")).toEqual(pause);
        yield* TestClock.adjust("14 minutes");
        expect((yield* engine.readAdmissions!).paused).toBe(true);
        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(waiter);
        expect(yield* engine.readAdmissions!).toMatchObject({
          generation: pause.generation,
          paused: false,
          ownerToken: null,
        });
        const rows = yield* sql<{
          paused: number;
          owner_token: string | null;
        }>`SELECT paused, owner_token FROM orchestration_admission_barrier WHERE id = 1`;
        expect(rows).toEqual([{ paused: 0, owner_token: null }]);
        const expiredStatus = yield* Effect.exit(
          handleDesktopUpdateDrain(
            engine,
            { action: "status", token: "abandoned" },
            { readMaintenanceWork: Effect.succeed({ parked: 0, drained: true }) },
            { listSessions: () => Effect.succeed([]) },
          ),
        );
        expect(expiredStatus).toMatchObject({
          _tag: "Failure",
          cause: {
            reasons: expect.arrayContaining([
              expect.objectContaining({
                error: expect.objectContaining({
                  _tag: "DesktopUpdateDrainRejectedError",
                }),
              }),
            ]),
          },
        });
        yield* engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("after-update-expiry"),
          projectId: ProjectId.make("after-update-expiry"),
          title: "After expiry",
          workspaceRoot: "/tmp/after-update-expiry",
          createdAt: now(),
        });
      }).pipe(Effect.provide(makeOrchestrationLayer())),
  );

  effectIt.effect("an old update expiry cannot release a newer update pause", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const old = yield* engine.pauseAdmissions!("desktop-update:first");
      yield* TestClock.adjust("15 minutes");
      yield* engine.resumeAdmissions!(old.generation, old.ownerToken!);
      const newer = yield* engine.pauseAdmissions!("desktop-update:second");
      yield* TestClock.adjust("15 minutes");
      expect(yield* engine.readAdmissions!).toEqual(newer);
      yield* TestClock.adjust("15 minutes");
      expect((yield* engine.readAdmissions!).paused).toBe(false);
    }).pipe(Effect.provide(makeOrchestrationLayer())),
  );

  effectIt.effect("update expiry never releases other maintenance owners", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const update = yield* engine.pauseAdmissions!("desktop-update:cancelled");
      yield* engine.resumeAdmissions!(update.generation, update.ownerToken!);
      const maintenance = yield* engine.pauseAdmissions!("recovery-owner");
      yield* TestClock.adjust("45 minutes");
      expect(yield* engine.readAdmissions!).toEqual(maintenance);
    }).pipe(Effect.provide(makeOrchestrationLayer())),
  );

  it("rejects new work while paused, and a restart never leaves admissions paused", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-admissions-"));
    const databasePath = NodePath.join(directory, "state.sqlite");
    let system = await createOrchestrationSystem(databasePath);
    const firstProject = ProjectId.make("maintenance-before");
    const secondProject = ProjectId.make("maintenance-after");
    const rejectedCommand = {
      type: "project.create" as const,
      commandId: CommandId.make("maintenance-rejected"),
      projectId: secondProject,
      title: "After",
      workspaceRoot: "/tmp/maintenance-after",
      createdAt: now(),
    };
    try {
      const accepted = await system.run(
        system.engine.dispatch({
          ...rejectedCommand,
          commandId: CommandId.make("maintenance-before"),
          projectId: firstProject,
          title: "Before",
          workspaceRoot: "/tmp/maintenance-before",
        }),
      );
      const paused = await system.run(system.engine.pauseAdmissions!("recovery-1"));
      expect(paused).toMatchObject({
        paused: true,
        generation: 1,
        ownerToken: "recovery-1",
        lastAdmittedSequence: accepted.sequence,
      });
      expect(await system.run(system.engine.pauseAdmissions!("recovery-1"))).toEqual(paused);
      await expect(
        system.run(system.engine.pauseAdmissions!("recovery-1", 0)),
      ).rejects.toMatchObject({ _tag: "AdmissionBarrierConflictError", actualGeneration: 1 });
      expect(await system.run(system.engine.pauseAdmissions!("recovery-1", 1))).toEqual(paused);
      await expect(
        system.run(system.engine.pauseAdmissions!("other-recovery")),
      ).rejects.toMatchObject({ _tag: "AdmissionBarrierConflictError" });
      await expect(system.run(system.engine.dispatch(rejectedCommand))).rejects.toMatchObject({
        _tag: "OrchestrationAdmissionsPausedError",
        generation: 1,
      });
      expect((await system.readModel()).projects).toHaveLength(1);
      await system.dispose();
      system = await createOrchestrationSystem(databasePath);
      // A pause from an old version opens on the next start (generation advances).
      expect(await system.run(system.engine.readAdmissions!)).toMatchObject({
        paused: false,
        generation: 2,
        ownerToken: null,
      });
      const after = await system.run(system.engine.dispatch(rejectedCommand));
      expect(after.sequence).toBeGreaterThan(accepted.sequence);
      expect((await system.readModel()).projects).toHaveLength(2);
    } finally {
      await system.dispose();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  it("accepts an unsent message after owned maintenance cancellation without replaying prior work", async () => {
    const system = await createOrchestrationSystem();
    const projectId = ProjectId.make("cancelled-maintenance-project");
    const threadId = ThreadId.make("cancelled-maintenance-thread");
    const events = () => system.run(Stream.runCollect(system.engine.readEvents(0)));
    const message = (id: string, text: string) => ({
      type: "thread.turn.start" as const,
      commandId: CommandId.make(id),
      threadId,
      message: { messageId: MessageId.make(id), role: "user" as const, text, attachments: [] },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required" as const,
      createdAt: now(),
    });
    try {
      await system.run(
        system.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cancel-project"),
          projectId,
          title: "Cancellation",
          workspaceRoot: "/tmp/cancelled-maintenance",
          createdAt: now(),
        }),
      );
      await system.run(
        system.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cancel-thread"),
          threadId,
          projectId,
          title: "Cancellation",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt: now(),
        }),
      );
      const original = message("before-cancel", "Previously accepted work");
      await system.run(system.engine.dispatch(original));
      const before = await events();
      const paused = await system.run(system.engine.pauseAdmissions!("failed-update"));
      const draft = message("after-cancel", "My preserved cleanup draft");
      await expect(system.run(system.engine.dispatch(draft))).rejects.toMatchObject({
        _tag: "OrchestrationAdmissionsPausedError",
        noWrite: true,
        message: expect.stringContaining("Your message was not sent. Check Settings"),
      });
      expect(await events()).toEqual(before);
      await expect(
        system.run(system.engine.resumeAdmissions!(paused.generation, "wrong-owner")),
      ).rejects.toMatchObject({ _tag: "AdmissionBarrierConflictError" });
      expect((await system.run(system.engine.readAdmissions!)).paused).toBe(true);
      await system.run(system.engine.resumeAdmissions!(paused.generation, "failed-update"));
      expect(await system.run(system.engine.readAdmissions!)).toMatchObject({
        paused: false,
        ownerToken: null,
      });
      const accepted = await system.run(system.engine.dispatch(draft));
      expect(await system.run(system.engine.dispatch(draft))).toEqual(accepted);
      const after = await events();
      expect(after.filter((event) => event.commandId === original.commandId)).toEqual(
        before.filter((event) => event.commandId === original.commandId),
      );
      expect(
        after.filter((event) => event.commandId === draft.commandId).map((event) => event.type),
      ).toEqual(["thread.message-sent", "thread.turn-start-requested"]);
      const detail = Option.getOrThrow(await system.readThread(threadId));
      expect(detail.messages.filter((entry) => entry.id === draft.message.messageId)).toHaveLength(
        1,
      );
    } finally {
      await system.dispose();
    }
  });

  it.each(["running", "stopped"] as const)(
    "sends async answers with a %s session and rejects old duplicate replies",
    async (status) => {
      const directory = await NodeFSP.mkdtemp(
        NodePath.join(NodeOS.tmpdir(), "t3-async-questions-"),
      );
      const databasePath = NodePath.join(directory, "state.sqlite");
      let system = await createOrchestrationSystem(databasePath);
      const threadId = ThreadId.make("async-thread");
      const projectId = ProjectId.make("async-project");
      const requestId = ApprovalRequestId.make("codex-async:question-1");
      try {
        await system.run(
          system.engine.dispatch({
            type: "project.create",
            commandId: CommandId.make("async-project"),
            projectId,
            title: "Async questions",
            workspaceRoot: "/tmp/async-questions",
            createdAt: now(),
          }),
        );
        await system.run(
          system.engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make("async-thread"),
            threadId,
            projectId,
            title: "Async questions",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: now(),
          }),
        );
        await system.run(
          system.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("async-session"),
            threadId,
            createdAt: now(),
            session: {
              threadId,
              status,
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: status === "running" ? TurnId.make("turn-1") : null,
              lastError: null,
              updatedAt: now(),
            },
          }),
        );
        await system.run(
          system.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("async-question"),
            threadId,
            createdAt: now(),
            activity: {
              id: EventId.make("async-question"),
              kind: "user-input.requested",
              summary: "User input requested",
              tone: "info",
              turnId: TurnId.make("turn-1"),
              createdAt: now(),
              payload: {
                requestId,
                responseMode: "message",
                questions: [
                  {
                    id: "0",
                    header: "Question",
                    question: "Which package manager?",
                    options: [{ label: "pnpm", description: "" }],
                  },
                  {
                    id: "1",
                    header: "Question",
                    question: "What should it be named?",
                    options: [],
                  },
                ],
              },
            },
          }),
        );
        const appendWork = async (prefix: string, createdAt: string) => {
          for (let index = 0; index < 501; index += 1) {
            await system.run(
              system.engine.dispatch({
                type: "thread.activity.append",
                commandId: CommandId.make(`${prefix}-${index}`),
                threadId,
                createdAt,
                activity: {
                  id: EventId.make(`${prefix}-${index}`),
                  kind: "tool.completed",
                  summary: "Work continued",
                  payload: {},
                  tone: "info",
                  turnId: TurnId.make("turn-1"),
                  createdAt,
                },
              }),
            );
          }
        };
        await appendWork("work", "2026-01-01T00:00:01.000Z");
        const before = await system.readModel();
        expect(
          before.threads[0]?.activities.some((activity) => activity.id === "async-question"),
        ).toBe(true);
        if (status === "stopped") {
          await system.dispose();
          system = await createOrchestrationSystem(databasePath);
        }
        const response = {
          type: "thread.user-input.respond" as const,
          commandId: CommandId.make("async-response"),
          threadId,
          requestId,
          answers: { "0": "pnpm", "1": "Example" },
          createdAt: "2026-01-01T00:00:02.000Z",
        };
        await expect(
          system.run(
            system.engine.dispatch({
              ...response,
              commandId: CommandId.make("incomplete-answer"),
              answers: { "0": "pnpm" },
            }),
          ),
        ).rejects.toThrow("Answer each question before sending.");
        await system.run(system.engine.dispatch(response));
        const after = await system.readModel();
        const userMessages = after.threads[0]?.messages.filter(
          (message) => message.role === "user",
        );
        expect(userMessages).toHaveLength(1);
        expect(userMessages?.[0]?.text).toBe(
          "Which package manager?\npnpm\n\nWhat should it be named?\nExample",
        );
        expect(
          after.threads[0]?.activities.find((activity) => activity.kind === "user-input.resolved")
            ?.payload,
        ).toMatchObject({ requestId, responseMode: "message", answers: response.answers });
        const events = await system.run(Stream.runCollect(system.engine.readEvents(0)));
        expect(
          Array.from(events)
            .filter((event) => event.commandId === response.commandId)
            .map((event) => event.type),
        ).toEqual([
          "thread.activity-appended",
          "thread.message-sent",
          "thread.turn-start-requested",
        ]);
        await expect(
          system.run(
            system.engine.dispatch({
              ...response,
              commandId: CommandId.make("second-client-reply"),
            }),
          ),
        ).rejects.toThrow("This question has already been answered.");
        await appendWork("later-work", "2026-01-01T00:00:03.000Z");
        const afterEviction = Option.getOrThrow(await system.readThread(threadId));
        expect(
          afterEviction.activities.some((activity) => activity.kind === "user-input.resolved"),
        ).toBe(false);
        if (status === "stopped") {
          await system.dispose();
          system = await createOrchestrationSystem(databasePath);
        }
        await expect(
          system.run(
            system.engine.dispatch({
              ...response,
              commandId: CommandId.make("reply-after-eviction"),
            }),
          ),
        ).rejects.toThrow("This question has already been answered.");
      } finally {
        await system.dispose();
        await NodeFSP.rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("bootstraps command handling from persisted projections without reading the full snapshot", async () => {
    let nextSequence = 8;
    const eventStore: OrchestrationEventStoreShape = {
      append: (event) =>
        Effect.sync(() => {
          const savedEvent = {
            ...event,
            sequence: nextSequence,
          } as OrchestrationEvent;
          nextSequence += 1;
          return savedEvent;
        }),
      readFromSequence: () => Stream.empty,
      readAll: () =>
        Stream.fail(
          new PersistenceSqlError({
            operation: "test.readAll",
            detail: "historical replay should not be used during bootstrap",
          }),
        ),
      hasEventAfter: () => Effect.succeed(false),
      readAggregateRange: () => Stream.die("unused aggregate replay"),
      getAggregateReplayStats: () => Effect.die("unused aggregate replay stats"),
    };

    const projectionSnapshot = {
      snapshotSequence: 7,
      updatedAt: "2026-03-03T00:00:04.000Z",
      projects: [
        {
          id: asProjectId("project-bootstrap"),
          title: "Bootstrap Project",
          workspaceRoot: "/tmp/project-bootstrap",
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          scripts: [],
          createdAt: "2026-03-03T00:00:00.000Z",
          updatedAt: "2026-03-03T00:00:01.000Z",
          deletedAt: null,
        },
      ],
      threads: [
        {
          id: ThreadId.make("thread-bootstrap"),
          projectId: asProjectId("project-bootstrap"),
          title: "Bootstrap Thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access" as const,
          branch: null,
          worktreePath: null,
          latestTurn: null,
          createdAt: "2026-03-03T00:00:02.000Z",
          updatedAt: "2026-03-03T00:00:03.000Z",
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          deletedAt: null,
          messages: [],
          proposedPlans: [],
          activities: [],
          checkpoints: [],
          session: null,
        },
      ],
    };
    const commandReadModel = {
      ...projectionSnapshot,
      threads: projectionSnapshot.threads.map((thread) => ({
        ...thread,
        messages: [],
        proposedPlans: [],
        activities: [],
        checkpoints: [],
      })),
    };
    let fullSnapshotReadCount = 0;

    const layer = OrchestrationEngineLive.pipe(
      Layer.provide(
        Layer.succeed(ProjectionSnapshotQuery, {
          getUserInputActivity: () => Effect.die("unused"),
          getCommandReadModel: () => Effect.succeed(commandReadModel),
          getSnapshot: () =>
            Effect.sync(() => {
              fullSnapshotReadCount += 1;
              return projectionSnapshot;
            }),
          getShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: projectionSnapshot.snapshotSequence,
              projects: [],
              threads: [],
              updatedAt: projectionSnapshot.updatedAt,
            }),
          getArchivedShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: projectionSnapshot.snapshotSequence,
              projects: [],
              threads: [],
              updatedAt: projectionSnapshot.updatedAt,
            }),
          getSnapshotSequence: () =>
            Effect.succeed({ snapshotSequence: projectionSnapshot.snapshotSequence }),
          getCounts: () => Effect.succeed({ projectCount: 1, threadCount: 1 }),
          getEventReplayStats: () => Effect.die("unused"),
          getActiveProjectByWorkspaceRoot: () => Effect.succeed(Option.none()),
          getProjectShellById: () => Effect.succeed(Option.none()),
          getFirstActiveThreadIdByProjectId: () => Effect.succeed(Option.none()),
          getImportedAgentSessionSources: () => Effect.die("unused"),
          getThreadCheckpointContext: () => Effect.succeed(Option.none()),
          getFullThreadDiffContext: () => Effect.succeed(Option.none()),
          getThreadRuntimeContext: () => Effect.die("unused"),
          getTurnStartMessage: () => Effect.die("unused"),
          getThreadShellById: () => Effect.succeed(Option.none()),
          getThreadDetailById: () => Effect.succeed(Option.none()),
          getThreadDetailSnapshot: () => Effect.succeed(Option.none()),
          searchThreads: () => Effect.succeed({ matches: [] }),
        }),
      ),
      Layer.provide(
        Layer.succeed(OrchestrationProjectionPipeline, {
          bootstrap: Effect.void,
          projectEvent: () => Effect.void,
          projectEventDeferred: () => Effect.succeed(Effect.void),
        } satisfies OrchestrationProjectionPipelineShape),
      ),
      Layer.provide(Layer.succeed(OrchestrationEventStore, eventStore)),
      Layer.provide(ThreadBackgroundLiveness.layer),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(SqlitePersistenceMemory),
      Layer.provideMerge(NodeServices.layer),
    );

    const runtime = ManagedRuntime.make(layer);

    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    expect(await runtime.runPromise(engine.latestSequence)).toBe(7);
    const result = await runtime.runPromise(
      engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-bootstrap-thread-update"),
        threadId: ThreadId.make("thread-bootstrap"),
        title: "Updated Bootstrap Thread",
      }),
    );

    expect(result.sequence).toBe(8);
    expect(await runtime.runPromise(engine.latestSequence)).toBe(8);
    expect(fullSnapshotReadCount).toBe(0);

    await runtime.dispose();
  });

  effectIt.effect("preserves the blocked-settle error and persists its rejected receipt", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const receipts = yield* OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository;
      const projectId = ProjectId.make("project-blocked-settle");
      const threadId = ThreadId.make("thread-blocked-settle");
      const commandId = CommandId.make("cmd-blocked-settle");
      const createdAt = now();

      yield* engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-blocked-settle-project-create"),
        projectId,
        title: "Project",
        workspaceRoot: "/tmp/project-blocked-settle",
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-blocked-settle-thread-create"),
        threadId,
        projectId,
        title: "Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-blocked-settle-session-set"),
        threadId,
        createdAt,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
      });

      const sequence = yield* engine.latestSequence;
      const error = yield* engine
        .dispatch({ type: "thread.settle", commandId, threadId })
        .pipe(Effect.flip);
      const message =
        "This thread still needs attention. Resolve or interrupt it first, then try again.";
      expect(error).toMatchObject({
        _tag: "OrchestrationThreadSettleBlockedError",
        threadId,
        message,
      });
      expect(Option.getOrNull(yield* receipts.getByCommandId({ commandId }))).toMatchObject({
        commandId,
        aggregateKind: "thread",
        aggregateId: threadId,
        status: "rejected",
        error: message,
        resultSequence: sequence,
      });
      expect(yield* engine.latestSequence).toBe(sequence);
    }).pipe(Effect.provide(makeOrchestrationLayer())),
  );

  effectIt.effect(
    "rejects persisted changes and live background work without blocking unrelated threads",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(now()));
        const engine = yield* OrchestrationEngineService;
        const snapshots = yield* ProjectionSnapshotQuery;
        const backgroundLiveness = yield* ThreadBackgroundLiveness.ThreadBackgroundLivenessService;
        const projectId = ProjectId.make("project-auto-settle-guard");
        const guardedThreadId = ThreadId.make("thread-auto-settle-guarded");
        const unrelatedThreadId = ThreadId.make("thread-auto-settle-unrelated");
        const liveThreadId = ThreadId.make("thread-auto-settle-live");

        yield* engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-auto-settle-guard-project"),
          projectId,
          title: "Project",
          workspaceRoot: "/tmp/project-auto-settle-guard",
          createdAt: now(),
        });
        for (const threadId of [guardedThreadId, unrelatedThreadId, liveThreadId]) {
          yield* engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`cmd-create-${threadId}`),
            threadId,
            projectId,
            title: "Thread",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5-codex",
            },
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt: now(),
          });
        }

        const beforeUpdate = yield* snapshots.getSnapshot();
        const snapshotSequence = beforeUpdate.snapshotSequence;
        const originalUpdatedAt = beforeUpdate.threads.find(
          (thread) => thread.id === guardedThreadId,
        )?.updatedAt;
        yield* engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-auto-settle-guard-meta"),
          threadId: guardedThreadId,
          branch: "new-branch",
        });
        const afterUpdate = yield* snapshots.getSnapshot();
        expect(afterUpdate.threads.find((thread) => thread.id === guardedThreadId)?.updatedAt).toBe(
          originalUpdatedAt,
        );

        // Automatic settlement stamps the last activity, never the sweep time.
        const lastActivityAt = "2025-12-20T00:00:00.000Z";
        const staleError = yield* engine
          .dispatch({
            type: "thread.auto-settle",
            commandId: CommandId.make("cmd-auto-settle-stale-snapshot"),
            threadId: guardedThreadId,
            snapshotSequence,
            settledAt: lastActivityAt,
          })
          .pipe(Effect.flip);
        expect(staleError._tag).toBe("OrchestrationCommandInvariantError");

        const livenessSnapshotSequence = yield* engine.latestSequence;
        for (const [taskType, expectedLiveness] of [
          ["subagent", "working"],
          ["local_bash", "monitoring"],
        ] as const) {
          backgroundLiveness.recordTaskLiveness({
            threadId: liveThreadId,
            taskId: `task-${expectedLiveness}`,
            taskType,
            status: undefined,
            kind: "started",
          });
          expect(backgroundLiveness.getThreadBackgroundLiveness(liveThreadId)).toBe(
            expectedLiveness,
          );
          expect(yield* engine.latestSequence).toBe(livenessSnapshotSequence);

          const livenessError = yield* engine
            .dispatch({
              type: "thread.auto-settle",
              commandId: CommandId.make(`cmd-auto-settle-${expectedLiveness}`),
              threadId: liveThreadId,
              snapshotSequence: livenessSnapshotSequence,
              settledAt: lastActivityAt,
            })
            .pipe(Effect.flip);
          expect(livenessError._tag).toBe("OrchestrationCommandInvariantError");
          expect(yield* engine.latestSequence).toBe(livenessSnapshotSequence);
          backgroundLiveness.clearThreadLiveness(liveThreadId);
        }

        yield* engine.dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make("cmd-auto-settle-after-liveness-cleared"),
          threadId: liveThreadId,
          snapshotSequence: livenessSnapshotSequence,
          settledAt: lastActivityAt,
        });

        const freshSnapshotSequence = yield* engine.latestSequence;
        yield* engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-auto-settle-unrelated-meta"),
          threadId: unrelatedThreadId,
          title: "Unrelated update",
        });
        yield* engine.dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make("cmd-auto-settle-after-unrelated-update"),
          threadId: guardedThreadId,
          snapshotSequence: freshSnapshotSequence,
          settledAt: lastActivityAt,
        });

        const settled = yield* snapshots.getSnapshot();
        for (const threadId of [guardedThreadId, liveThreadId]) {
          const thread = settled.threads.find((candidate) => candidate.id === threadId);
          expect(thread?.settledOverride).toBe("settled");
          expect(thread?.settledAt).toBe(lastActivityAt);
          expect(thread?.updatedAt).toBe(now());
        }
      }).pipe(Effect.provide(makeOrchestrationLayer())),
  );

  it("persists deterministic read models for repeated snapshot reads", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-1-create"),
        projectId: asProjectId("project-1"),
        title: "Project 1",
        workspaceRoot: "/tmp/project-1",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-1-create"),
        threadId: ThreadId.make("thread-1"),
        projectId: asProjectId("project-1"),
        title: "Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("msg-1"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt,
      }),
    );

    const readModelA = await system.readModel();
    const readModelB = await system.readModel();
    expect(readModelB).toEqual(readModelA);
    await system.dispose();
  });

  it("archives and unarchives threads through orchestration commands", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-archive-create"),
        projectId: asProjectId("project-archive"),
        title: "Project Archive",
        workspaceRoot: "/tmp/project-archive",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-archive-create"),
        threadId: ThreadId.make("thread-archive"),
        projectId: asProjectId("project-archive"),
        title: "Archive me",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-archive-title-regeneration"),
        threadId: ThreadId.make("thread-archive"),
        regenerateTitle: true,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("cmd-thread-archive"),
        threadId: ThreadId.make("thread-archive"),
      }),
    );
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-archive")
        ?.archivedAt,
    ).not.toBeNull();
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-archive")
        ?.titleRegeneration,
    ).toBeNull();

    await system.run(
      engine.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("cmd-thread-unarchive"),
        threadId: ThreadId.make("thread-archive"),
      }),
    );
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-archive")
        ?.archivedAt,
    ).toBeNull();
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-archive")
        ?.titleRegeneration,
    ).toBeNull();
    await system.run(
      engine.dispatch({
        type: "thread.title.regeneration.complete",
        commandId: CommandId.make("cmd-thread-archive-stale-title-completion"),
        threadId: ThreadId.make("thread-archive"),
        requestId: CommandId.make("cmd-thread-archive-title-regeneration"),
        title: "Stale generated title",
      }),
    );
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-archive")?.title,
    ).toBe("Archive me");

    await system.dispose();
  });

  it("replays append-only events from sequence", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-replay-create"),
        projectId: asProjectId("project-replay"),
        title: "Replay Project",
        workspaceRoot: "/tmp/project-replay",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-replay-create"),
        threadId: ThreadId.make("thread-replay"),
        projectId: asProjectId("project-replay"),
        title: "replay",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("cmd-thread-replay-delete"),
        threadId: ThreadId.make("thread-replay"),
      }),
    );

    const events = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(events.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
      "thread.deleted",
    ]);
    await system.dispose();
  });

  it("streams persisted domain events in order", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-stream-create"),
        projectId: asProjectId("project-stream"),
        title: "Stream Project",
        workspaceRoot: "/tmp/project-stream",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    const eventTypes: string[] = [];
    await system.run(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<OrchestrationEvent>();
        yield* Effect.forkScoped(
          Stream.take(engine.streamDomainEvents, 2).pipe(
            Stream.runForEach((event) => Queue.offer(eventQueue, event).pipe(Effect.asVoid)),
          ),
        );
        yield* Effect.sleep("10 millis");
        yield* engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-stream-thread-create"),
          threadId: ThreadId.make("thread-stream"),
          projectId: asProjectId("project-stream"),
          title: "domain-stream",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        });
        yield* engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-stream-thread-update"),
          threadId: ThreadId.make("thread-stream"),
          title: "domain-stream-updated",
        });
        eventTypes.push((yield* Queue.take(eventQueue)).type);
        eventTypes.push((yield* Queue.take(eventQueue)).type);
      }).pipe(Effect.scoped),
    );

    expect(eventTypes).toEqual(["thread.created", "thread.meta-updated"]);
    await system.dispose();
  });

  it("does not regress a generated branch to a stale temporary worktree branch", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-branch-race-project-create"),
        projectId: asProjectId("project-branch-race"),
        title: "Branch Race Project",
        workspaceRoot: "/tmp/project-branch-race",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-branch-race-thread-create"),
        threadId: ThreadId.make("thread-branch-race"),
        projectId: asProjectId("project-branch-race"),
        title: "Branch Race Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: "t3code/generated-branch-name",
        worktreePath: "/tmp/project-branch-race-worktree",
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-stale-temporary-branch-sync"),
        threadId: ThreadId.make("thread-branch-race"),
        branch: "t3code/1234abcd",
        expectedBranch: "t3code/1234abcd",
      }),
    );

    const snapshot = await system.readModel();
    expect(snapshot.threads[0]?.branch).toBe("t3code/generated-branch-name");
    await system.dispose();
  });

  it.each(["unlink", "relink", "branch", "worktree", "project", "delete"] as const)(
    "rejects PR discovery completed after a newer %s command",
    async (change) => {
      const system = await createOrchestrationSystem();
      try {
        const projectId = ProjectId.make("pr-race-project");
        const threadId = ThreadId.make("pr-race-thread");
        const previous = {
          projectId,
          repository: "owner/repository",
          number: 1,
          url: "https://example.test/owner/repository/pull/1",
        };
        const replacement = {
          ...previous,
          number: 2,
          url: "https://example.test/owner/repository/pull/2",
        };
        await system.run(
          system.engine.dispatch({
            type: "project.create",
            commandId: CommandId.make("pr-race-project-create"),
            projectId,
            title: "PR race project",
            workspaceRoot: "/tmp/pr-race-project",
            defaultModelSelection: null,
            createdAt: now(),
          }),
        );
        await system.run(
          system.engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make("pr-race-thread-create"),
            threadId,
            projectId,
            title: "PR race thread",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "feature",
            worktreePath: null,
            createdAt: now(),
          }),
        );
        const observed = await system.run(
          system.engine.dispatch({
            type: "thread.meta.update",
            commandId: CommandId.make("pr-race-link"),
            threadId,
            linkedPullRequest: previous,
          }),
        );
        const metadataChanges = {
          unlink: { linkedPullRequest: null },
          relink: {
            linkedPullRequest: {
              ...previous,
              number: 3,
              url: "https://example.test/owner/repository/pull/3",
            },
          },
          branch: { branch: "another-feature" },
          worktree: { worktreePath: "/tmp/another-worktree" },
          project: {},
        };
        await system.run(
          system.engine.dispatch(
            change === "project"
              ? {
                  type: "project.meta.update",
                  commandId: CommandId.make("pr-race-project-move"),
                  projectId,
                  workspaceRoot: "/tmp/another-project-root",
                }
              : change === "delete"
                ? { type: "thread.delete", commandId: CommandId.make("pr-race-delete"), threadId }
                : {
                    type: "thread.meta.update",
                    commandId: CommandId.make(`pr-race-${change}`),
                    threadId,
                    ...metadataChanges[change],
                  },
          ),
        );
        const command = {
          type: "thread.pull-request.sync",
          commandId: CommandId.make("pr-race-stale-sync"),
          threadId,
          projectId,
          snapshotSequence: observed.sequence,
          expected: {
            workspaceRoot: "/tmp/pr-race-project",
            branch: "feature",
            worktreePath: null,
            linkedPullRequest: previous,
            branchPullRequest: null,
          },
          branchPullRequest: replacement,
          linkedPullRequest: replacement,
        } satisfies OrchestrationCommand;
        const error = await system.run(system.engine.dispatch(command).pipe(Effect.flip));
        expect(error._tag).toBe("OrchestrationCommandInvariantError");
        if (change === "delete") return;
        const current = (await system.readModel()).threads[0];
        expect(current?.branchPullRequest ?? null).toBeNull();
        expect(current?.linkedPullRequest ?? null).toEqual(
          change === "unlink"
            ? null
            : change === "relink"
              ? metadataChanges.relink.linkedPullRequest
              : previous,
        );
      } finally {
        await system.dispose();
      }
    },
  );

  it("saves PR associations through streaming and unrelated metadata edits", async () => {
    const system = await createOrchestrationSystem();
    try {
      const projectId = ProjectId.make("pr-sync-project");
      const threadId = ThreadId.make("pr-sync-thread");
      await system.run(
        system.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("pr-sync-project-create"),
          projectId,
          title: "PR sync project",
          workspaceRoot: "/tmp/pr-sync-project",
          defaultModelSelection: null,
          createdAt: now(),
        }),
      );
      const created = await system.run(
        system.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("pr-sync-thread-create"),
          threadId,
          projectId,
          title: "PR sync thread",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "feature",
          worktreePath: null,
          createdAt: now(),
        }),
      );
      const reference = {
        projectId,
        repository: "owner/repository",
        number: 42,
        url: "https://example.test/owner/repository/pull/42",
      };
      const activityAt = "2026-01-01T01:00:00.000Z";
      await system.run(
        system.engine.dispatch({
          type: "thread.message.assistant.delta",
          commandId: CommandId.make("pr-sync-streaming-message"),
          threadId,
          messageId: MessageId.make("pr-sync-message"),
          delta: "The PR is ready.",
          createdAt: activityAt,
        }),
      );
      await system.run(
        system.engine.dispatch({
          type: "thread.meta.update",
          modelChangeGuard: {
            sourceThreadId: threadId,
            expectedModelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5",
            },
          },
          commandId: CommandId.make("pr-sync-title-and-model"),
          threadId,
          title: "Renamed thread",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        }),
      );
      await system.run(
        system.engine.dispatch({
          type: "project.meta.update",
          commandId: CommandId.make("pr-sync-project-title"),
          projectId,
          title: "Renamed project",
        }),
      );
      const beforeSync = (await system.readModel()).threads[0];
      await system.run(
        system.engine.dispatch({
          type: "thread.pull-request.sync",
          commandId: CommandId.make("pr-sync-discovery"),
          projectId,
          threadId,
          snapshotSequence: created.sequence,
          expected: {
            workspaceRoot: "/tmp/pr-sync-project",
            branch: "feature",
            worktreePath: null,
            linkedPullRequest: null,
            branchPullRequest: null,
          },
          branchPullRequest: reference,
        }),
      );
      const current = (await system.readModel()).threads[0];
      expect(current?.branchPullRequest).toEqual(reference);
      expect(current?.linkedPullRequest ?? null).toBeNull();
      expect(current?.updatedAt).toBe(beforeSync?.updatedAt);
    } finally {
      await system.dispose();
    }
  });

  it("allows authoritative worktree bootstrap to assign a temporary branch", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-worktree-bootstrap-project-create"),
        projectId: asProjectId("project-worktree-bootstrap"),
        title: "Worktree Bootstrap Project",
        workspaceRoot: "/tmp/project-worktree-bootstrap",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-worktree-bootstrap-thread-create"),
        threadId: ThreadId.make("thread-worktree-bootstrap"),
        projectId: asProjectId("project-worktree-bootstrap"),
        title: "Worktree Bootstrap Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: "main",
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-authoritative-worktree-bootstrap"),
        threadId: ThreadId.make("thread-worktree-bootstrap"),
        branch: "t3code/1234abcd",
        worktreePath: "/tmp/project-worktree-bootstrap-worktree",
      }),
    );

    const snapshot = await system.readModel();
    expect(snapshot.threads[0]?.branch).toBe("t3code/1234abcd");
    expect(snapshot.threads[0]?.worktreePath).toBe("/tmp/project-worktree-bootstrap-worktree");
    await system.dispose();
  });

  it("records command ack duration using the first committed event type", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-ack-create"),
        projectId: asProjectId("project-ack"),
        title: "Ack Project",
        workspaceRoot: "/tmp/project-ack",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-ack-create"),
        threadId: ThreadId.make("thread-ack"),
        projectId: asProjectId("project-ack"),
        title: "Ack Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    const snapshots = await system.run(Metric.snapshot);
    expect(
      hasMetricSnapshot(snapshots, "t3_orchestration_command_ack_duration", {
        commandType: "thread.create",
        aggregateKind: "thread",
        ackEventType: "thread.created",
      }),
    ).toBe(true);

    await system.dispose();
  });

  it("records failed command dispatches as metric failures", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-thread-missing-project"),
          threadId: ThreadId.make("thread-missing-project"),
          projectId: asProjectId("project-missing"),
          title: "Missing Project Thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      ),
    ).rejects.toThrow("does not exist");

    const snapshots = await system.run(Metric.snapshot);
    expect(
      hasMetricSnapshot(snapshots, "t3_orchestration_commands_total", {
        commandType: "thread.create",
        aggregateKind: "thread",
        outcome: "failure",
      }),
    ).toBe(true);

    await system.dispose();
  });

  it("stores completed checkpoint summaries even when no files changed", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-turn-diff-create"),
        projectId: asProjectId("project-turn-diff"),
        title: "Turn Diff Project",
        workspaceRoot: "/tmp/project-turn-diff",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-turn-diff-create"),
        threadId: ThreadId.make("thread-turn-diff"),
        projectId: asProjectId("project-turn-diff"),
        title: "Turn diff thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-turn-diff-complete"),
        threadId: ThreadId.make("thread-turn-diff"),
        turnId: asTurnId("turn-1"),
        completedAt: createdAt,
        checkpointRef: asCheckpointRef("refs/t3/checkpoints/thread-turn-diff/turn/1"),
        status: "ready",
        files: [],
        checkpointTurnCount: 1,
        createdAt,
      }),
    );

    const thread = (await system.readModel()).threads.find(
      (entry) => entry.id === "thread-turn-diff",
    );
    expect(thread?.checkpoints).toEqual([
      {
        turnId: asTurnId("turn-1"),
        checkpointTurnCount: 1,
        checkpointRef: asCheckpointRef("refs/t3/checkpoints/thread-turn-diff/turn/1"),
        status: "ready",
        files: [],
        assistantMessageId: null,
        completedAt: createdAt,
      },
    ]);
    await system.dispose();
  });

  it("keeps processing queued commands after a storage failure", async () => {
    type StoredEvent =
      ReturnType<OrchestrationEventStoreShape["append"]> extends Effect.Effect<infer A, any, any>
        ? A
        : never;
    const events: StoredEvent[] = [];
    let nextSequence = 1;
    let shouldFailFirstAppend = true;

    const flakyStore: OrchestrationEventStoreShape = {
      append(event) {
        if (shouldFailFirstAppend && event.commandId === CommandId.make("cmd-flaky-1")) {
          shouldFailFirstAppend = false;
          return Effect.fail(
            new PersistenceSqlError({
              operation: "test.append",
              detail: "append failed",
            }),
          );
        }
        const savedEvent = {
          ...event,
          sequence: nextSequence,
        } as StoredEvent;
        nextSequence += 1;
        events.push(savedEvent);
        return Effect.succeed(savedEvent);
      },
      readFromSequence(sequenceExclusive) {
        return Stream.fromIterable(events.filter((event) => event.sequence > sequenceExclusive));
      },
      readAll() {
        return Stream.fromIterable(events);
      },
      hasEventAfter: () => Effect.succeed(false),
      readAggregateRange: () => Stream.die("unused aggregate replay"),
      getAggregateReplayStats: () => Effect.die("unused aggregate replay stats"),
    };

    const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-orchestration-engine-test-",
    });

    const runtime = ManagedRuntime.make(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(ThreadBackgroundLiveness.layer),
        Layer.provide(ThreadPlanProgress.layer),
        Layer.provide(OrchestrationProjectionPipelineLive),
        Layer.provide(Layer.succeed(OrchestrationEventStore, flakyStore)),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolver.layer),
        Layer.provide(SqlitePersistenceMemory),
        Layer.provideMerge(ServerConfigLayer),
        Layer.provideMerge(NodeServices.layer),
      ),
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const createdAt = now();

    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-flaky-create"),
        projectId: asProjectId("project-flaky"),
        title: "Flaky Project",
        workspaceRoot: "/tmp/project-flaky",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    await expect(
      runtime.runPromise(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-flaky-1"),
          threadId: ThreadId.make("thread-flaky-fail"),
          projectId: asProjectId("project-flaky"),
          title: "flaky-fail",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      ),
    ).rejects.toThrow("append failed");

    const result = await runtime.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-flaky-2"),
        threadId: ThreadId.make("thread-flaky-ok"),
        projectId: asProjectId("project-flaky"),
        title: "flaky-ok",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    expect(result.sequence).toBe(2);
    const eventsAfterRetry = await runtime.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(eventsAfterRetry.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
    ]);
    await runtime.dispose();
  });

  it("rolls back all events for a multi-event command when projection fails mid-dispatch", async () => {
    let shouldFailRequestedProjection = true;
    const flakyProjectionPipeline: OrchestrationProjectionPipelineShape = {
      bootstrap: Effect.void,
      projectEvent: () => Effect.void,
      projectEventDeferred: (event) => {
        if (
          shouldFailRequestedProjection &&
          event.commandId === CommandId.make("cmd-turn-start-atomic") &&
          event.type === "thread.turn-start-requested"
        ) {
          shouldFailRequestedProjection = false;
          return Effect.fail(
            new PersistenceSqlError({
              operation: "test.projection",
              detail: "projection failed",
            }),
          );
        }
        return Effect.succeed(Effect.void);
      },
    };

    const runtime = ManagedRuntime.make(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(ThreadBackgroundLiveness.layer),
        Layer.provide(ThreadPlanProgress.layer),
        Layer.provide(Layer.succeed(OrchestrationProjectionPipeline, flakyProjectionPipeline)),
        Layer.provide(OrchestrationEventStoreLive),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolver.layer),
        Layer.provide(SqlitePersistenceMemory),
        Layer.provide(NodeServices.layer),
      ),
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const createdAt = now();

    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-atomic-create"),
        projectId: asProjectId("project-atomic"),
        title: "Atomic Project",
        workspaceRoot: "/tmp/project-atomic",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await runtime.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-atomic-create"),
        threadId: ThreadId.make("thread-atomic"),
        projectId: asProjectId("project-atomic"),
        title: "atomic",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    const turnStartCommand = {
      type: "thread.turn.start" as const,
      commandId: CommandId.make("cmd-turn-start-atomic"),
      threadId: ThreadId.make("thread-atomic"),
      message: {
        messageId: asMessageId("msg-atomic-1"),
        role: "user" as const,
        text: "hello",
        attachments: [],
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required" as const,
      createdAt,
    };

    await expect(runtime.runPromise(engine.dispatch(turnStartCommand))).rejects.toThrow(
      "projection failed",
    );

    const eventsAfterFailure = await runtime.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(eventsAfterFailure.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
    ]);

    const retryResult = await runtime.runPromise(engine.dispatch(turnStartCommand));
    expect(retryResult.sequence).toBe(4);

    const eventsAfterRetry = await runtime.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(eventsAfterRetry.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
      "thread.message-sent",
      "thread.turn-start-requested",
    ]);
    expect(
      eventsAfterRetry.filter((event) => event.commandId === turnStartCommand.commandId),
    ).toHaveLength(2);

    await runtime.dispose();
  });

  it("reconciles command state when append persists but projection fails", async () => {
    type StoredEvent =
      ReturnType<OrchestrationEventStoreShape["append"]> extends Effect.Effect<infer A, any, any>
        ? A
        : never;
    const events: StoredEvent[] = [];
    let nextSequence = 1;

    const nonTransactionalStore: OrchestrationEventStoreShape = {
      append(event) {
        const savedEvent = {
          ...event,
          sequence: nextSequence,
        } as StoredEvent;
        nextSequence += 1;
        events.push(savedEvent);
        return Effect.succeed(savedEvent);
      },
      readFromSequence(sequenceExclusive) {
        return Stream.fromIterable(events.filter((event) => event.sequence > sequenceExclusive));
      },
      readAll() {
        return Stream.fromIterable(events);
      },
      hasEventAfter: () => Effect.succeed(false),
      readAggregateRange: () => Stream.die("unused aggregate replay"),
      getAggregateReplayStats: () => Effect.die("unused aggregate replay stats"),
    };

    let shouldFailProjection = true;
    const flakyProjectionPipeline: OrchestrationProjectionPipelineShape = {
      bootstrap: Effect.void,
      projectEvent: () => Effect.void,
      projectEventDeferred: (event) => {
        if (
          shouldFailProjection &&
          event.commandId === CommandId.make("cmd-thread-archive-sync-fail")
        ) {
          shouldFailProjection = false;
          return Effect.fail(
            new PersistenceSqlError({
              operation: "test.projection",
              detail: "projection failed",
            }),
          );
        }
        return Effect.succeed(Effect.void);
      },
    };

    const runtime = ManagedRuntime.make(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(ThreadBackgroundLiveness.layer),
        Layer.provide(ThreadPlanProgress.layer),
        Layer.provide(Layer.succeed(OrchestrationProjectionPipeline, flakyProjectionPipeline)),
        Layer.provide(Layer.succeed(OrchestrationEventStore, nonTransactionalStore)),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolver.layer),
        Layer.provide(SqlitePersistenceMemory),
        Layer.provide(NodeServices.layer),
      ),
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const createdAt = now();

    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-sync-create"),
        projectId: asProjectId("project-sync"),
        title: "Sync Project",
        workspaceRoot: "/tmp/project-sync",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await runtime.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-sync-create"),
        threadId: ThreadId.make("thread-sync"),
        projectId: asProjectId("project-sync"),
        title: "sync-before",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    await expect(
      runtime.runPromise(
        engine.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("cmd-thread-archive-sync-fail"),
          threadId: ThreadId.make("thread-sync"),
        }),
      ),
    ).rejects.toThrow("projection failed");

    await expect(
      runtime.runPromise(
        engine.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("cmd-thread-archive-sync-retry"),
          threadId: ThreadId.make("thread-sync"),
        }),
      ),
    ).rejects.toThrow("already archived");

    await runtime.dispose();
  });

  it("fails command dispatch when command invariants are violated", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-invariant-missing-thread"),
          threadId: ThreadId.make("thread-missing"),
          message: {
            messageId: asMessageId("msg-missing"),
            role: "user",
            text: "hello",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now(),
        }),
      ),
    ).rejects.toThrow("Thread 'thread-missing' does not exist");

    await system.dispose();
  });

  it("rejects duplicate thread creation", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-duplicate-create"),
        projectId: asProjectId("project-duplicate"),
        title: "Duplicate Project",
        workspaceRoot: "/tmp/project-duplicate",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-duplicate-1"),
        threadId: ThreadId.make("thread-duplicate"),
        projectId: asProjectId("project-duplicate"),
        title: "duplicate",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-thread-duplicate-2"),
          threadId: ThreadId.make("thread-duplicate"),
          projectId: asProjectId("project-duplicate"),
          title: "duplicate",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      ),
    ).rejects.toThrow("already exists");

    await system.dispose();
  });

  it("replays the accepted receipt for a genuine retry of the same command", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-retry-project-create"),
        projectId: asProjectId("project-retry"),
        title: "Retry Project",
        workspaceRoot: "/tmp/project-retry",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-retry-thread-create"),
        threadId: ThreadId.make("thread-retry"),
        projectId: asProjectId("project-retry"),
        title: "retry",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    const turnStart = {
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-retry-turn-start"),
      threadId: ThreadId.make("thread-retry"),
      message: {
        messageId: asMessageId("msg-retry"),
        role: "user",
        text: "hello",
        attachments: [],
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
      createdAt,
    } as const;

    const first = await system.run(engine.dispatch(turnStart));
    const second = await system.run(engine.dispatch(turnStart));
    expect(second.sequence).toBe(first.sequence);

    const readModel = await system.readModel();
    const thread = readModel.threads.find((candidate) => candidate.id === "thread-retry");
    expect(thread?.messages.filter((message) => message.role === "user")).toHaveLength(1);

    await system.dispose();
  });

  it("rejects reusing an accepted command id for a different aggregate", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-conflict-project-create"),
        projectId: asProjectId("project-conflict"),
        title: "Conflict Project",
        workspaceRoot: "/tmp/project-conflict",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    for (const threadId of ["thread-conflict-a", "thread-conflict-b"]) {
      await system.run(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`cmd-${threadId}-create`),
          threadId: ThreadId.make(threadId),
          projectId: asProjectId("project-conflict"),
          title: threadId,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      );
    }

    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-conflict-turn-start"),
        threadId: ThreadId.make("thread-conflict-a"),
        message: {
          messageId: asMessageId("msg-conflict-a"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt,
      }),
    );

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-conflict-turn-start"),
          threadId: ThreadId.make("thread-conflict-b"),
          message: {
            messageId: asMessageId("msg-conflict-b"),
            role: "user",
            text: "hello again",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      ),
    ).rejects.toThrow("already used for thread 'thread-conflict-a'");

    const readModel = await system.readModel();
    const targetThread = readModel.threads.find(
      (candidate) => candidate.id === "thread-conflict-b",
    );
    expect(targetThread?.messages.filter((message) => message.role === "user")).toHaveLength(0);

    await system.dispose();
  });

  it("stamps the dispatching client's origin onto persisted event metadata", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await system.run(
      engine.dispatch(
        {
          type: "project.create",
          commandId: CommandId.make("cmd-origin-project-create"),
          projectId: asProjectId("project-origin"),
          title: "Origin Project",
          workspaceRoot: "/tmp/project-origin",
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          createdAt,
        },
        { origin: { surface: "mobile", appVersion: "1.2.3" } },
      ),
    );
    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-no-origin-project-create"),
        projectId: asProjectId("project-no-origin"),
        title: "No Origin Project",
        workspaceRoot: "/tmp/project-no-origin",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    const events = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(Effect.map((chunk) => Array.from(chunk))),
    );
    const withOrigin = events.find((event) => event.commandId === "cmd-origin-project-create");
    const withoutOrigin = events.find(
      (event) => event.commandId === "cmd-no-origin-project-create",
    );

    expect(withOrigin?.metadata.origin).toEqual({ surface: "mobile", appVersion: "1.2.3" });
    expect(withoutOrigin?.metadata.origin).toBeUndefined();

    await system.dispose();
  });
});

describe("idle-only turn admission", () => {
  async function fixture(id = "idle-recipient") {
    const system = await createOrchestrationSystem();
    const threadId = ThreadId.make(id),
      projectId = ProjectId.make("idle-project"),
      createdAt = now();
    await system.run(
      system.engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("idle-project-create"),
        projectId,
        title: "Idle test",
        workspaceRoot: "/tmp/idle-test",
        defaultModelSelection: null,
        createdAt,
      }),
    );
    await system.run(
      system.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("idle-thread-create"),
        threadId,
        projectId,
        title: "Recipient",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
        interactionMode: "default",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    let n = 0;
    const session = (
      status: "ready" | "starting" | "running" | "stopped" | "error" | "interrupted",
      activeTurnId: TurnId | null = null,
    ) =>
      system.run(
        system.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`idle-session-${++n}`),
          threadId,
          session: {
            threadId,
            status,
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            activeTurnId,
            lastError: null,
            runtimeMode: "approval-required",
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );
    const command = (id: string) => ({
      type: "thread.turn.start" as const,
      requireIdle: true as const,
      commandId: CommandId.make(id),
      threadId,
      message: {
        messageId: MessageId.make(id),
        role: "user" as const,
        text: "bounded notification",
        attachments: [],
      },
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      createdAt,
    });
    const events = () => system.run(Stream.runCollect(system.engine.readEvents(0)));
    return { ...system, projectId, threadId, session, command, events };
  }
  it("changes projected thread runtime through the admin command without dispatching an interrupt", async () => {
    const f = await fixture("runtime-admin-test");
    try {
      const scope = {projectId:f.projectId,invokingThreadId:f.threadId,threads:[]} as Parameters<typeof threadRuntime>[0];
      const request = {command:"thread.runtime.set" as const,threadId:f.threadId,key:"runtime-change",runtimeMode:"full-access" as const};
      const board = (admin: boolean) => ({admins:() => Effect.succeed({administrators:admin ? [f.threadId] : []})}) as unknown as ProjectBoardService["Service"];
      const invoke = (admin: boolean) => threadRuntime(scope, request).pipe(Effect.provideService(ProjectBoardService,board(admin)),Effect.provideService(OrchestrationEngineService,f.engine),Effect.provideService(ProjectionSnapshotQuery,f.snapshotQuery));
      const denied = await f.run(invoke(false).pipe(Effect.result));
      expect(denied._tag).toBe("Failure");
      if (denied._tag === "Failure") expect(denied.failure.code).toBe("permission_denied");
      const before = await f.events();
      const result = await f.run(invoke(true));
      expect(result).toMatchObject({threadId:f.threadId,runtimeMode:"full-access"});
      const conflict = await f.run(threadRuntime(scope, {...request,runtimeMode:"auto"}).pipe(Effect.provideService(ProjectBoardService,board(true)),Effect.provideService(OrchestrationEngineService,f.engine),Effect.provideService(ProjectionSnapshotQuery,f.snapshotQuery),Effect.result));
      expect(conflict._tag).toBe("Failure");
      if (conflict._tag === "Failure") expect(conflict.failure.code).toBe("work_conflict");
      const after = await f.events();
      const added = after.slice(before.length);
      expect(added.map(event => event.type)).toEqual(["thread.runtime-mode-set"]);
      const thread = await f.run(f.snapshotQuery.getThreadShellById(f.threadId));
      expect(Option.getOrUndefined(thread)?.runtimeMode).toBe("full-access");
    } finally { await f.dispose(); }
  });
  it("never recovers this boot’s queued start and deduplicates concurrent old-start recovery", async () => {
    const f = await fixture("boot-recovery-fence");
    try {
      expect(f.engine.bootSequence).toBe(0);
      await f.session("ready");
      await f.run(f.engine.dispatch(f.command("turnless-delivery:recovery-fence")));
      const cutoff = await f.run(f.engine.latestSequence);
      expect(f.engine.bootSequence).toBe(0);
      const recover = (throughSequence: number) =>
        f.runSql(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* recoverInterruptedProviderStart(f.threadId, throughSequence).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
              Effect.provideService(OrchestrationEngineService, f.engine),
              Effect.provide(NodeServices.layer),
            );
          }),
        );
      expect(await recover(f.engine.bootSequence ?? 0)).toBe(false);
      await Promise.all([recover(cutoff), recover(cutoff)]);
      const failures = (await f.events()).filter(
        (event) =>
          event.type === "thread.activity-appended" &&
          event.payload.activity.kind === "provider.turn.start.failed",
      );
      expect(failures).toHaveLength(1);
      expect(failures[0]?.commandId).toBe("interrupted-start:turnless-delivery:recovery-fence");
      expect(await recover(cutoff)).toBe(false);
      const failure = failures[0];
      if (failure?.type !== "thread.activity-appended") throw new Error("missing failure");
      await f.session("stopped");
      await f.run(
        f.engine.dispatch({
          ...f.command("turnless-delivery:recovery-retry"),
          createdAt: "2026-01-01T00:00:01.000Z",
          expectedProjectId: f.projectId,
          expectedSnapshotSequence: await f.run(f.engine.latestSequence),
          failedStartSupersession: {
            commandId: CommandId.make("turnless-delivery:recovery-fence"),
            messageId: MessageId.make("turnless-delivery:recovery-fence"),
            activityId: failure.payload.activity.id,
          },
        }),
      );
      expect(
        (await f.events()).filter((event) => event.type === "thread.turn-start-requested"),
      ).toHaveLength(2);
    } finally {
      await f.dispose();
    }
  });

  it.each([
    { reason: "turnless-server-connecting", admitted: true },
    { reason: "turnless-server-missing", admitted: true },
    { reason: "turnless-server-disconnected", admitted: false },
  ])("admits a delivery only while its Turnless tool is connecting ($reason)", async (input) => {
    const f = await fixture(`tool-${input.reason}`);
    turnlessToolReadiness = { state: "unavailable", reason: input.reason };
    try {
      await f.session("ready");
      const refused = await f.run(
        f.engine.dispatch(f.command(`turnless-delivery:${input.reason}`)).pipe(
          Effect.as(null),
          Effect.catch((error) => Effect.succeed(error)),
        ),
      );
      expect(refused).toEqual(
        input.admitted ? null : expect.objectContaining({ reason: "inbox-source-changed" }),
      );
      expect(
        (await f.events()).filter((e) => e.type === "thread.turn-start-requested"),
      ).toHaveLength(input.admitted ? 1 : 0);
    } finally {
      turnlessToolReadiness = { state: "configured" };
      await f.dispose();
    }
  });

  it("recovers a stopped capacity wait in the same boot and admits its retry", async () => {
    const f = await fixture();
    try {
      await f.session("ready");
      const id = "turnless-delivery:this-boot-wait";
      await f.run(f.engine.dispatch(f.command(id)));
      await f.run(
        f.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("wait-this-boot"),
          threadId: f.threadId,
          createdAt: "2026-01-01T00:00:00.000Z",
          activity: {
            id: EventId.make("capacity-wait"),
            kind: "provider.capacity.waiting",
            tone: "info",
            summary: "Waiting for quota",
            turnId: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            payload: { requestId: id },
          },
        }),
      );
      await f.run(
        f.engine.dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make("stop-wait"),
          threadId: f.threadId,
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
      );
      await f.session("stopped");
      expect(
        await f.runSql(
          recoverInterruptedProviderStart(f.threadId, f.engine.bootSequence ?? 0).pipe(
            Effect.provideService(OrchestrationEngineService, f.engine),
            Effect.provide(NodeServices.layer),
          ),
        ),
      ).toBe(true);
      const failure = (await f.events()).find(
        (e) =>
          e.type === "thread.activity-appended" &&
          e.payload.activity.kind === "provider.turn.start.failed",
      );
      if (failure?.type !== "thread.activity-appended") throw new Error("missing failure");
      expect(failure.payload.activity.summary).toBe("Stopped while waiting for account capacity");
      await f.run(
        f.engine.dispatch({
          ...f.command("turnless-delivery:retry-after-wait"),
          createdAt: "2026-01-01T00:00:01.000Z",
          expectedProjectId: f.projectId,
          expectedSnapshotSequence: await f.run(f.engine.latestSequence),
          failedStartSupersession: {
            commandId: CommandId.make(id),
            messageId: MessageId.make(id),
            activityId: failure.payload.activity.id,
          },
        }),
      );
      expect(
        (await f.events()).filter((e) => e.type === "thread.turn-start-requested"),
      ).toHaveLength(2);
    } finally {
      await f.dispose();
    }
  });

  it("conditional stop ignores unrelated app events but refuses newer thread work", async () => {
    const f = await fixture();
    try {
      await f.session("ready");
      const cutoff = await f.run(f.engine.latestSequence);
      await f.run(
        f.engine.dispatch({
          type: "project.meta.update",
          commandId: CommandId.make("unrelated-project-update"),
          projectId: f.projectId,
          title: "Renamed",
        }),
      );
      await f.run(
        f.engine.dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make("conditional-stop"),
          threadId: f.threadId,
          expectedSnapshotSequence: cutoff,
          createdAt: "2026-01-01T00:00:02.000Z",
        }),
      );
      const before = await f.run(f.engine.latestSequence);
      await f.session("ready");
      const rejected = await f.run(
        f.engine
          .dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("stale-conditional-stop"),
            threadId: f.threadId,
            expectedSnapshotSequence: before,
            createdAt: "2026-01-01T00:00:03.000Z",
          })
          .pipe(Effect.flip),
      );
      expect(rejected).toMatchObject({ reason: "snapshot-changed" });
    } finally {
      await f.dispose();
    }
  });

  it("task resolution sees a prior queued turn start and propagates refusal", async () => {
    const f = await fixture("resolution-prior-start");
    const refusal = { _tag: "ResolutionRefused", reason: "pending-turn", noWrite: true };
    try {
      await f.session("ready");
      await f.run(
        Effect.gen(function* () {
          const start = yield* Effect.forkChild(
            f.engine.dispatch(f.command("resolution-prior-start")),
          );
          yield* Effect.yieldNow;
          const rejected = yield* Effect.flip(
            f.engine.withTaskResolutionGuard!(
              Effect.gen(function* () {
                const events = yield* Stream.runCollect(f.engine.readEvents(0));
                expect(
                  events.filter((event) => event.type === "thread.turn-start-requested"),
                ).toHaveLength(1);
                return yield* Effect.fail(refusal);
              }),
            ),
          );
          expect(rejected).toBe(refusal);
          yield* Fiber.join(start);
          expect(yield* f.engine.withTaskResolutionGuard!(Effect.succeed("usable"))).toBe("usable");
          yield* f.engine.dispatch({
            type: "thread.meta.update",
            commandId: CommandId.make("resolution-after-refusal"),
            threadId: f.threadId,
            title: "Queue remains usable",
          });
        }),
      );
      expect((await f.readModel()).threads[0]?.title).toBe("Queue remains usable");
    } finally {
      await f.dispose();
    }
  });

  it("task resolution holds command serialization through its proof and mutation", async () => {
    const f = await fixture("resolution-blocks-start");
    let mutated = false;
    try {
      await f.session("ready");
      await f.run(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const resolution = yield* Effect.forkChild(
            f.engine.withTaskResolutionGuard!(
              Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                const events = yield* Stream.runCollect(f.engine.readEvents(0));
                expect(
                  events.filter((event) => event.type === "thread.turn-start-requested"),
                ).toHaveLength(0);
                yield* Effect.sync(() => (mutated = true));
                return "resolved";
              }),
            ),
          );
          yield* Deferred.await(entered);
          const start = yield* Effect.forkChild(
            f.engine
              .dispatch(f.command("resolution-following-start"))
              .pipe(Effect.tap(() => Effect.sync(() => expect(mutated).toBe(true)))),
          );
          yield* Effect.yieldNow;
          yield* Deferred.succeed(release, undefined);
          expect(yield* Fiber.join(resolution)).toBe("resolved");
          yield* Fiber.join(start);
        }),
      );
      expect(
        (await f.events()).filter((event) => event.type === "thread.turn-start-requested"),
      ).toHaveLength(1);
    } finally {
      await f.dispose();
    }
  });

  it("refuses a guarded archive after a turn starts before its serialized decision", async () => {
    const f = await fixture("archive-race-recipient");
    try {
      await f.session("ready");
      await f.run(f.engine.dispatch(f.command("archive-race-start")));
      await expect(
        f.run(
          f.engine.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("guarded-archive-busy"),
            threadId: f.threadId,
            requireIdle: true,
          }),
        ),
      ).rejects.toThrow();
      expect(
        (await f.readModel()).threads.find((thread) => thread.id === f.threadId)?.archivedAt,
      ).toBeNull();
      expect((await f.events()).filter((event) => event.type === "thread.archived")).toHaveLength(
        0,
      );
    } finally {
      await f.dispose();
    }
  });

  it("defers a guarded archive without a sticky receipt and accepts the same key when idle", async () => {
    const f = await fixture("archive-starting-recipient");
    try {
      const command = {
        type: "thread.archive" as const,
        commandId: CommandId.make("guarded-archive-starting"),
        threadId: f.threadId,
        requireIdle: true as const,
        expectedProjectId: f.projectId,
      };
      await f.session("starting");
      const before = await f.events();
      const error = await f.run(Effect.flip(f.engine.dispatch(command)));
      expect(error).toMatchObject({
        _tag: "OrchestrationThreadNotIdleError",
        noWrite: true,
        reason: "busy",
      });
      expect(await f.events()).toEqual(before);
      await f.session("ready");
      await f.run(f.engine.dispatch(command));
      expect((await f.events()).filter((event) => event.type === "thread.archived")).toHaveLength(
        1,
      );
    } finally {
      await f.dispose();
    }
  });

  it("refuses a guarded archive when its expected project no longer matches", async () => {
    const f = await fixture("archive-project-recipient");
    try {
      const before = await f.events();
      const error = await f.run(
        Effect.flip(
          f.engine.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("guarded-archive-project"),
            threadId: f.threadId,
            requireIdle: true,
            expectedProjectId: ProjectId.make("another-project"),
          }),
        ),
      );
      expect(error).toMatchObject({
        _tag: "OrchestrationThreadNotIdleError",
        noWrite: true,
        reason: "project-changed",
      });
      expect(await f.events()).toEqual(before);
    } finally {
      await f.dispose();
    }
  });

  it("archives a never-started agent once with the guarded command", async () => {
    const f = await fixture("archive-new-recipient");
    try {
      const command = {
        type: "thread.archive" as const,
        commandId: CommandId.make("guarded-archive-new"),
        threadId: f.threadId,
        requireIdle: true as const,
      };
      const first = await f.run(f.engine.dispatch(command));
      const replay = await f.run(f.engine.dispatch(command));
      expect(replay.sequence).toEqual(first.sequence);
      expect((await f.events()).filter((event) => event.type === "thread.archived")).toHaveLength(
        1,
      );
    } finally {
      await f.dispose();
    }
  });

  it("marks only direct authenticated client starts, never API role-user or idle delivery", async () => {
    const f = await fixture();
    try {
      await f.session("ready");
      await f.run(
        f.engine.dispatch({ ...f.command("idle"), requireIdle: true }, { directClient: true }),
      );
      await f.run(f.engine.dispatch({ ...f.command("api"), requireIdle: undefined }));
      await f.run(
        f.engine.dispatch(
          { ...f.command("direct"), requireIdle: undefined },
          { directClient: true },
        ),
      );
      const starts = (await f.events()).filter(
        (event) => event.type === "thread.turn-start-requested",
      );
      expect(starts.map((event) => event.metadata.directChat)).toEqual([
        undefined,
        undefined,
        true,
      ]);
    } finally {
      await f.dispose();
    }
  });
  it("rejects starting/running state without events or sticky rejection; later idle accepts once", async () => {
    const f = await fixture();
    try {
      const command = f.command("deferred-notice");
      for (const status of ["starting", "running"] as const) {
        await f.session(status);
        const before = await f.events();
        const error = await f.run(Effect.flip(f.engine.dispatch(command)));
        expect(error).toMatchObject({
          _tag: "OrchestrationThreadNotIdleError",
          noWrite: true,
          commandId: command.commandId,
        });
        expect(await f.events()).toEqual(before);
      }
      await f.session("ready");
      const accepted = await f.run(f.engine.dispatch(command));
      const after = await f.events();
      expect(await f.run(f.engine.dispatch(command))).toEqual(accepted);
      expect(await f.events()).toEqual(after);
      expect(after.filter((e) => e.type === "thread.message-sent")).toHaveLength(1);
    } finally {
      await f.dispose();
    }
  });
  it("retries a correlated preparation failure once without duplicating the accepted message", async () => {
    const f = await fixture();
    try {
      await f.session("ready");
      const original = f.command("failed-start-message");
      await f.run(f.engine.dispatch(original));
      await f.session("stopped");
      const failure = async (id: string, safeToRetry?: true) =>
        f.run(
          f.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(id),
            threadId: f.threadId,
            createdAt: original.createdAt,
            activity: {
              id: EventId.make(id),
              kind: "provider.turn.start.failed",
              tone: "error",
              summary: "Failed before send",
              turnId: null,
              createdAt: original.createdAt,
              payload: {
                requestId: original.message.messageId,
                ...(safeToRetry ? { safeToRetry } : {}),
              },
            },
          }),
        );
      await failure("ambiguous-failure");
      const retry = {
        ...original,
        commandId: CommandId.make("recover-start"),
        startFailureRecovery: { activityId: EventId.make("ambiguous-failure") },
      };
      const before = await f.events();
      expect(await f.run(Effect.flip(f.engine.dispatch(retry)))).toMatchObject({ noWrite: true });
      expect(await f.events()).toEqual(before);
      await failure("safe-failure", true);
      retry.startFailureRecovery.activityId = EventId.make("safe-failure");
      await f.session("running", TurnId.make("unexpected-live-turn"));
      expect(await f.run(Effect.flip(f.engine.dispatch(retry)))).toMatchObject({ noWrite: true });
      await f.session("stopped");
      // Native adoption is never recoverable, even after stopping.
      expect(await f.run(Effect.flip(f.engine.dispatch(retry)))).toMatchObject({ noWrite: true });
    } finally {
      await f.dispose();
    }
  });
  it("starts a new diagnostic only after exact failed pre-send proof, preserving the old input", async () => {
    const f = await fixture();
    try {
      await f.session("ready");
      const old = f.command("old-assignment");
      await f.run(f.engine.dispatch(old));
      await f.session("stopped");
      const failure = {
        type: "thread.activity.append" as const,
        commandId: CommandId.make("old-start-failure"),
        threadId: f.threadId,
        createdAt: old.createdAt,
        activity: {
          id: EventId.make("old-start-failure"),
          kind: "provider.turn.start.failed",
          tone: "error" as const,
          summary: "Tools unavailable before send",
          turnId: null,
          createdAt: old.createdAt,
          payload: {
            requestId: old.message.messageId,
            safeToRetry: true,
            toolReadinessBlocked: true,
          },
        },
      };
      await f.run(f.engine.dispatch(failure));
      const diagnostic = {
        ...f.command("new-read-only-diagnostic"),
        message: {
          ...f.command("new-read-only-diagnostic").message,
          text: "Check tools and skills; do not resume the old assignment.",
        },
        expectedProjectId: f.projectId,
        expectedSnapshotSequence: (await f.readModel()).snapshotSequence,
        failedStartSupersession: {
          commandId: old.commandId,
          messageId: old.message.messageId,
          activityId: failure.activity.id,
        },
        createdAt: DateTime.formatIso(DateTime.add(DateTime.nowUnsafe(), { hours: 1 })),
      };
      const before = await f.events();
      expect(
        await f.run(
          Effect.flip(
            f.engine.dispatch({
              ...diagnostic,
              failedStartSupersession: {
                ...diagnostic.failedStartSupersession,
                activityId: EventId.make("wrong-failure"),
              },
            }),
          ),
        ),
      ).toMatchObject({ noWrite: true });
      expect(await f.events()).toEqual(before);
      const accepted = await f.run(f.engine.dispatch(diagnostic));
      const after = await f.events();
      expect(await f.run(f.engine.dispatch(diagnostic))).toEqual(accepted);
      expect(await f.events()).toEqual(after);
      expect(after.filter((event) => event.type === "thread.message-sent")).toHaveLength(2);
      expect(after.filter((event) => event.type === "thread.turn-start-requested")).toHaveLength(2);
      expect(
        after.filter(
          (event) =>
            event.type === "thread.activity-appended" &&
            event.payload.activity.kind === "provider.turn.start.superseded",
        ),
      ).toHaveLength(1);
      expect(
        after.filter(
          (event) =>
            event.commandId === diagnostic.commandId && event.type === "thread.message-sent",
        ),
      ).toHaveLength(1);
    } finally {
      await f.dispose();
    }
  });
  it.each(["unmarked-failure", "accepted-input"])(
    "refuses failed-start supersession with %s",
    async (caseName) => {
      const f = await fixture();
      try {
        await f.session("ready");
        const old = f.command(`old-${caseName}`);
        await f.run(f.engine.dispatch(old));
        await f.session("stopped");
        await f.run(
          f.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(`failure-${caseName}`),
            threadId: f.threadId,
            createdAt: old.createdAt,
            activity: {
              id: EventId.make(`failure-${caseName}`),
              kind: "provider.turn.start.failed",
              tone: "error",
              summary: "Preparation failed",
              turnId: null,
              createdAt: old.createdAt,
              payload: {
                requestId: old.message.messageId,
                ...(caseName === "accepted-input" ? { safeToRetry: true as const } : {}),
                ...(caseName === "accepted-input" ? { toolReadinessBlocked: true } : {}),
              },
            },
          }),
        );
        if (caseName === "accepted-input") {
          await f.run(
            f.engine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make("provider-accepted-old-input"),
              threadId: f.threadId,
              createdAt: old.createdAt,
              activity: {
                id: EventId.make("provider-accepted-old-input"),
                kind: "provider.turn.input.accepted",
                tone: "info",
                summary: "Input accepted",
                turnId: null,
                createdAt: old.createdAt,
                payload: { requestId: old.message.messageId },
              },
            }),
          );
        }
        const diagnostic = {
          ...f.command(`new-${caseName}`),
          expectedProjectId: f.projectId,
          expectedSnapshotSequence: (await f.readModel()).snapshotSequence,
          failedStartSupersession: {
            commandId: old.commandId,
            messageId: old.message.messageId,
            activityId: EventId.make(`failure-${caseName}`),
          },
          createdAt: DateTime.formatIso(DateTime.add(DateTime.nowUnsafe(), { hours: 1 })),
        };
        const before = await f.events();
        expect(await f.run(Effect.flip(f.engine.dispatch(diagnostic)))).toMatchObject({
          noWrite: true,
        });
        expect(await f.events()).toEqual(before);
      } finally {
        await f.dispose();
      }
    },
  );
  it.each([
    ["safe", true],
    ["safe-human-interrupted", true],
    ["unsafe", false],
    ["unsafe-stopped", false],
  ] as const)(
    "the next delivery attempt recovers a %s failure on a safe or stopped session",
    async (caseName, safeToRetry) => {
      const f = await fixture();
      try {
        await f.session("ready");
        const old = f.command(
          caseName === "safe-human-interrupted"
            ? "human-original-message"
            : `turnless-delivery:task:t-${caseName}:1:1`,
        );
        await f.run(f.engine.dispatch(old));
        await f.session("error");
        const failureId = EventId.make(`session-start-failure-${caseName}`);
        await f.run(
          f.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(`session-start-failure-${caseName}`),
            threadId: f.threadId,
            createdAt: old.createdAt,
            activity: {
              id: failureId,
              kind: "provider.turn.start.failed",
              tone: "error",
              summary: "Provider turn start failed",
              turnId: null,
              createdAt: old.createdAt,
              payload: {
                requestId: old.message.messageId,
                detail:
                  caseName === "safe-human-interrupted"
                    ? "The app quit before this turn started"
                    : "Claude account directory requires an expected account email.",
                ...(safeToRetry ? { safeToRetry: true as const } : {}),
              },
            },
          }),
        );
        if (caseName === "unsafe-stopped") await f.session("stopped");
        const next = {
          ...f.command(`turnless-delivery:task:t-${caseName}:2:1`),
          expectedProjectId: f.projectId,
          expectedSnapshotSequence: (await f.readModel()).snapshotSequence,
          failedStartSupersession: {
            commandId: old.commandId,
            messageId: old.message.messageId,
            activityId: failureId,
          },
          createdAt: DateTime.formatIso(DateTime.add(DateTime.nowUnsafe(), { hours: 1 })),
        };
        const before = await f.events();
        if (!safeToRetry && caseName !== "unsafe-stopped") {
          expect(await f.run(Effect.flip(f.engine.dispatch(next)))).toMatchObject({
            noWrite: true,
          });
          expect(await f.events()).toEqual(before);
          return;
        }
        await f.run(f.engine.dispatch(next));
        const after = await f.events();
        expect(
          after.filter(
            (event) =>
              event.type === "thread.activity-appended" &&
              event.payload.activity.kind === "provider.turn.start.superseded",
          ),
        ).toHaveLength(1);
        expect(
          after.filter(
            (event) => event.commandId === next.commandId && event.type === "thread.message-sent",
          ),
        ).toHaveLength(1);
      } finally {
        await f.dispose();
      }
    },
  );
  it.each(["marker", "legacy", "saved-model"])(
    "preserves history and deduplicates a safe correlated retry (%s)",
    async (kind) => {
      const f = await fixture(kind === "legacy" ? "import:codex:legacy-native" : "idle-recipient");
      try {
        await f.session("ready");
        if (kind === "saved-model") {
          await f.run(
            f.engine.dispatch({
              type: "thread.meta.update",
              modelChangeGuard: {
                sourceThreadId: f.threadId,
                expectedModelSelection: (await f.readModel()).threads[0]!.modelSelection,
              },
              commandId: CommandId.make("retry-save-model"),
              threadId: f.threadId,
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "saved-model",
              },
            }),
          );
        }
        const original = f.command("safe-original");
        await f.run(f.engine.dispatch(original));
        await f.session("stopped");
        await f.run(
          f.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("safe-failure"),
            threadId: f.threadId,
            createdAt: original.createdAt,
            activity: {
              id: EventId.make("safe-failure"),
              kind: "provider.turn.start.failed",
              tone: "error",
              summary: "Preparation failed",
              turnId: null,
              createdAt: original.createdAt,
              payload: {
                requestId: original.message.messageId,
                ...(kind !== "legacy"
                  ? { safeToRetry: true }
                  : {
                      detail: `ProviderAdapterProcessError: Provider adapter process error (codex) for thread ${f.threadId}: thread ${String(f.threadId).replace("import:codex:", "")} already has an active writer\n    at startSession (native)\n    at ensureSessionForThread (host)`,
                    }),
              },
            },
          }),
        );
        const retry = {
          ...original,
          commandId: CommandId.make("safe-retry"),
          startFailureRecovery: { activityId: EventId.make("safe-failure") },
        };
        await f.run(
          f.engine.dispatch({
            type: "project.meta.update",
            commandId: CommandId.make(`safe-retry-scope-none-${kind}`),
            projectId: f.projectId,
            allowedProviderInstanceIds: [],
          }),
        );
        const beforeRestrictedRetry = await f.events();
        expect(await f.run(Effect.flip(f.engine.dispatch(retry)))).toMatchObject({
          _tag: "OrchestrationThreadNotIdleError",
          reason: "provider-not-allowed",
          noWrite: true,
        });
        expect(await f.events()).toEqual(beforeRestrictedRetry);
        await f.run(
          f.engine.dispatch({
            type: "project.meta.update",
            commandId: CommandId.make(`safe-retry-scope-all-${kind}`),
            projectId: f.projectId,
            allowedProviderInstanceIds: null,
          }),
        );
        const beforeRetry = await f.events();
        expect(
          await f.run(
            Effect.flip(
              f.engine.dispatch({
                ...retry,
                modelSelection: {
                  instanceId: ProviderInstanceId.make("different-account"),
                  model: "other-model",
                },
              }),
            ),
          ),
        ).toMatchObject({ noWrite: true });
        expect(await f.events()).toEqual(beforeRetry);
        await f.run(
          f.engine.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("mode-changed"),
            threadId: f.threadId,
            runtimeMode: "full-access",
            createdAt: original.createdAt,
          }),
        );
        expect(
          await f.run(Effect.flip(f.engine.dispatch({ ...retry, runtimeMode: "full-access" }))),
        ).toMatchObject({ noWrite: true });
        expect(await f.run(Effect.flip(f.engine.dispatch(retry)))).toMatchObject({ noWrite: true });
        await f.run(
          f.engine.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("mode-restored"),
            threadId: f.threadId,
            runtimeMode: "approval-required",
            createdAt: original.createdAt,
          }),
        );
        const accepted = await f.run(f.engine.dispatch(retry));
        expect(await f.run(f.engine.dispatch(retry))).toEqual(accepted);
        const after = await f.events();
        expect(after.filter((e) => e.type === "thread.message-sent")).toHaveLength(1);
        expect(after.filter((e) => e.type === "thread.turn-start-requested")).toHaveLength(2);
        await f.session("stopped");
        expect(
          await f.run(
            Effect.flip(f.engine.dispatch({ ...retry, commandId: CommandId.make("second-retry") })),
          ),
        ).toMatchObject({ noWrite: true });
      } finally {
        await f.dispose();
      }
    },
  );
  it("admits a delivery once a message steered into an errored turn was taken in", async () => {
    const f = await fixture("steered-into-errored-turn");
    const at = (seconds: number) =>
      DateTime.formatIso(
        DateTime.add(DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"), { seconds }),
      );
    let n = 0;
    const session = (
      status: "ready" | "running" | "stopped" | "error",
      updatedAt: string,
      activeTurnId: TurnId | null = null,
    ) =>
      f.run(
        f.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`steered-session-${++n}`),
          threadId: f.threadId,
          session: {
            threadId: f.threadId,
            status,
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            activeTurnId,
            lastError: null,
            runtimeMode: "approval-required",
            updatedAt,
          },
          createdAt: updatedAt,
        }),
      );
    try {
      await session("ready", at(0));
      await f.run(f.engine.dispatch({ ...f.command("turn-a-message"), createdAt: at(1) }));
      await session("running", at(2), TurnId.make("turn-a"));
      // A failed send ended the live turn as error; the next message was steered into it.
      await session("error", at(3));
      await f.run(
        f.engine.dispatch({ ...f.command("steered"), requireIdle: undefined, createdAt: at(4) }),
      );
      await session("ready", at(10));
      await session("stopped", at(20));
      const next = (id: string) =>
        f.engine.dispatch({ ...f.command(id), createdAt: at(30) }).pipe(
          Effect.as(null),
          Effect.catch((error) => Effect.succeed(error)),
        );
      // Not taken in yet: the message still holds the seat.
      expect(await f.run(next("turnless-delivery:before-accept"))).toMatchObject({
        _tag: "OrchestrationThreadNotIdleError",
        reason: "busy",
      });
      await f.run(
        f.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("steered-accepted"),
          threadId: f.threadId,
          createdAt: at(5),
          activity: {
            id: EventId.make("steered-accepted"),
            kind: "provider.turn.input.accepted",
            tone: "info",
            summary: "Input accepted",
            turnId: TurnId.make("turn-a"),
            createdAt: at(5),
            payload: { requestId: "steered" },
          },
        }),
      );
      expect(await f.run(next("turnless-delivery:after-accept"))).toBeNull();
      expect(
        (await f.events()).filter((e) => e.type === "thread.turn-start-requested"),
      ).toHaveLength(3);
    } finally {
      await f.dispose();
    }
  });
  it("serializes idle-to-pending race, preserves human steering, never ages out pending starts", async () => {
    const f = await fixture();
    try {
      await f.session("ready");
      expect((await f.readModel()).threads[0]?.session?.status).toBe("ready");
      const results = await Promise.allSettled([
        f.run(f.engine.dispatch(f.command("notice-one"))),
        f.run(f.engine.dispatch(f.command("notice-two"))),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
      expect((await f.events()).filter((e) => e.type === "thread.message-sent")).toHaveLength(1);
      expect((await f.readModel()).threads[0]?.session?.status).toBe("ready");
      const error = await f.run(Effect.flip(f.engine.dispatch(f.command("notice-three"))));
      expect(error).toMatchObject({ _tag: "OrchestrationThreadNotIdleError", reason: "busy" });
      await f.run(f.engine.dispatch({ ...f.command("human-steer"), requireIdle: undefined }));
      expect((await f.events()).filter((e) => e.type === "thread.message-sent")).toHaveLength(2);
    } finally {
      await f.dispose();
    }
  });
  it("queues a person's send while busy and keeps idle-only deliveries behind it", async () => {
    const f = await fixture("queue-recipient");
    const queuedIds = async () =>
      ((await f.readModel()).threads[0]?.queuedMessages ?? []).map((entry) => entry.messageId);
    try {
      await f.session("ready");
      await f.run(f.engine.dispatch(f.command("work")));
      const person = { ...f.command("person"), requireIdle: undefined, queueIfBusy: true as const };
      await f.run(f.engine.dispatch(person));
      expect(await queuedIds()).toEqual(["person"]);
      expect(
        (await f.events()).filter((e) => e.type === "thread.message-sent").map((e) => e.payload),
      ).toHaveLength(1);

      // Natural completion preserves the queue until its normal drain.
      await f.session("running", TurnId.make("turn-work"));
      await f.session("ready");
      expect(await f.run(Effect.flip(f.engine.dispatch(f.command("delivery"))))).toMatchObject({
        _tag: "OrchestrationThreadNotIdleError",
        reason: "busy",
      });

      await f.run(
        f.engine.dispatch({
          type: "thread.queue.drain",
          commandId: CommandId.make("drain"),
          threadId: f.threadId,
          createdAt: now(),
        }),
      );
      expect(await queuedIds()).toEqual([]);
      const sent = (await f.events()).filter((e) => e.type === "thread.message-sent");
      expect(sent.map((e) => e.payload.messageId)).toEqual(["work", "person"]);
    } finally {
      await f.dispose();
    }
  });
  it.each(["interrupted", "error", "stopped"] as const)(
    "releases idle-only deliveries after a %s turn without sending queued text",
    async (status) => {
      const f = await fixture(`recovered-${status}`);
      try {
        await f.session("ready");
        await f.run(f.engine.dispatch(f.command("work")));
        await f.run(
          f.engine.dispatch({ ...f.command("person"), requireIdle: undefined, queueIfBusy: true }),
        );
        await f.session("running", TurnId.make("turn-work"));
        await f.session(status);
        expect((await f.readModel()).threads[0]?.queuedMessages).toEqual([]);
        await f.run(f.engine.dispatch(f.command("delivery")));
        const sent = (await f.events()).filter((event) => event.type === "thread.message-sent");
        expect(sent.map((event) => event.payload.messageId)).toEqual(["work", "delivery"]);
        expect(
          (await f.events()).filter(
            (event) =>
              event.type === "thread.activity-appended" &&
              event.payload.activity.kind === "queued-messages.restored",
          ),
        ).toHaveLength(1);
      } finally {
        await f.dispose();
      }
    },
  );
  it("rejects a stale project binding before recording a notification, then accepts the matching binding once", async () => {
    const f = await fixture();
    try {
      await f.session("ready");
      const before = await f.events();
      const command = {
        ...f.command("project-notice"),
        expectedProjectId: ProjectId.make("previous-project"),
      };
      const error = await f.run(Effect.flip(f.engine.dispatch(command)));
      expect(error).toMatchObject({
        _tag: "OrchestrationThreadNotIdleError",
        noWrite: true,
        reason: "project-changed",
      });
      expect(await f.events()).toEqual(before);
      const current = { ...command, expectedProjectId: ProjectId.make("idle-project") };
      const receipt = await f.run(f.engine.dispatch(current));
      const after = await f.events();
      expect(await f.run(f.engine.dispatch(current))).toEqual(receipt);
      expect(await f.events()).toEqual(after);
      expect(after.filter((e) => e.type === "thread.message-sent")).toHaveLength(1);
    } finally {
      await f.dispose();
    }
  });
  it("rejects changed native context inside admission without a write and preserves exact retry", async () => {
    const f = await fixture();
    try {
      await f.session("ready");
      const snapshot = await f.readModel();
      const command = {
        ...f.command("snapshot-notice"),
        expectedSnapshotSequence: snapshot.snapshotSequence,
      };
      await f.run(
        f.engine.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("context-change"),
          threadId: f.threadId,
          runtimeMode: "full-access",
          createdAt: command.createdAt,
        }),
      );
      const before = await f.events();
      expect(await f.run(Effect.flip(f.engine.dispatch(command)))).toMatchObject({
        noWrite: true,
        reason: "snapshot-changed",
      });
      expect(await f.events()).toEqual(before);
      const refreshed = {
        ...command,
        expectedSnapshotSequence: (await f.readModel()).snapshotSequence,
      };
      const receipt = await f.run(f.engine.dispatch(refreshed));
      const after = await f.events();
      expect(await f.run(f.engine.dispatch(refreshed))).toEqual(receipt);
      expect(await f.events()).toEqual(after);
    } finally {
      await f.dispose();
    }
  });
  it("enforces changed presets on live admission and snapshots without moving history", async () => {
    const f = await fixture("preset-admission");
    const work = ProviderInstanceId.make("codex_work");
    try {
      await f.session("ready");
      const original = await f.readThread(f.threadId);
      const before = await f.events();
      await f.updateAccountPresets({
        defaultPreset: "personal",
        personal: [ProviderInstanceId.make("codex")],
        work: [work],
        projects: { [f.projectId]: "work" },
      });
      expect(
        (await f.readModel()).projects.find((project) => project.id === f.projectId)
          ?.allowedProviderInstanceIds,
      ).toEqual([work]);
      const error = await f.run(Effect.flip(f.engine.dispatch(f.command("preset-denied"))));
      expect(error).toMatchObject({ reason: "provider-not-allowed", noWrite: true });
      expect(await f.events()).toEqual(before);
      expect(await f.readThread(f.threadId)).toEqual(original);
      await f.updateAccountPresets({
        defaultPreset: "personal",
        personal: [ProviderInstanceId.make("codex")],
        work: [work],
        projects: { [f.projectId]: "default" },
      });
      await f.run(f.engine.dispatch(f.command("preset-allowed")));
      expect(
        (await f.events()).filter((event) => event.type === "thread.turn-start-requested"),
      ).toHaveLength(1);
    } finally {
      await f.dispose();
    }
  });

  it("enforces exact project accounts for omitted, explicit, and metadata selections", async () => {
    const f = await fixture("project-account-scope");
    const work = ProviderInstanceId.make("codex_work");
    try {
      await f.session("ready");
      await f.run(
        f.engine.dispatch({
          type: "project.meta.update",
          commandId: CommandId.make("scope-project"),
          projectId: f.projectId,
          allowedProviderInstanceIds: [work],
        }),
      );
      const before = await f.events();

      for (const command of [
        f.command("scope-omitted"),
        {
          ...f.command("scope-explicit-disallowed"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        },
      ]) {
        const error = await f.run(Effect.flip(f.engine.dispatch(command)));
        expect(error).toMatchObject({
          _tag: "OrchestrationThreadNotIdleError",
          reason: "provider-not-allowed",
          noWrite: true,
        });
        expect(await f.events()).toEqual(before);
      }

      const metaError = await f.run(
        Effect.flip(
          f.engine.dispatch({
            type: "thread.meta.update",
            modelChangeGuard: {
              sourceThreadId: f.threadId,
              expectedModelSelection: (await f.readModel()).threads[0]!.modelSelection,
            },
            commandId: CommandId.make("scope-meta-disallowed"),
            threadId: f.threadId,
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          }),
        ),
      );
      expect(metaError).toMatchObject({
        _tag: "OrchestrationThreadNotIdleError",
        reason: "provider-not-allowed",
        noWrite: true,
      });
      expect(await f.events()).toEqual(before);

      await f.run(
        f.engine.dispatch({
          type: "thread.meta.update",
          modelChangeGuard: {
            sourceThreadId: f.threadId,
            expectedModelSelection: (await f.readModel()).threads[0]!.modelSelection,
          },
          commandId: CommandId.make("scope-meta-allowed"),
          threadId: f.threadId,
          modelSelection: { instanceId: work, model: "gpt-5" },
        }),
      );
      await f.run(
        f.engine.dispatch({
          ...f.command("scope-explicit-allowed"),
          modelSelection: { instanceId: work, model: "gpt-5" },
        }),
      );
      expect(
        (await f.events()).filter((event) => event.type === "thread.turn-start-requested"),
      ).toHaveLength(1);
    } finally {
      await f.dispose();
    }
  });

  it("applies project account scope to synthetic user-input turns without partial writes", async () => {
    const f = await fixture("project-account-user-input");
    const requestId = ApprovalRequestId.make("scope-question");
    try {
      await f.session("ready");
      await f.run(
        f.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("scope-question"),
          threadId: f.threadId,
          createdAt: now(),
          activity: {
            id: EventId.make("scope-question"),
            kind: "user-input.requested",
            summary: "User input requested",
            tone: "info",
            turnId: null,
            createdAt: now(),
            payload: {
              requestId,
              responseMode: "message",
              questions: [
                {
                  id: "choice",
                  header: "Account",
                  question: "Continue?",
                  options: [{ label: "Yes", description: "Continue" }],
                },
              ],
            },
          },
        }),
      );
      await f.run(
        f.engine.dispatch({
          type: "project.meta.update",
          commandId: CommandId.make("scope-none"),
          projectId: f.projectId,
          allowedProviderInstanceIds: [],
        }),
      );
      const before = await f.events();
      const error = await f.run(
        Effect.flip(
          f.engine.dispatch({
            type: "thread.user-input.respond",
            commandId: CommandId.make("scope-answer"),
            threadId: f.threadId,
            requestId,
            answers: { choice: "Yes" },
            createdAt: now(),
          }),
        ),
      );
      expect(error).toMatchObject({
        _tag: "OrchestrationThreadNotIdleError",
        reason: "provider-not-allowed",
        noWrite: true,
      });
      expect(await f.events()).toEqual(before);
    } finally {
      await f.dispose();
    }
  });
});

describe("atomic quota recovery", () => {
  const source = {
    instanceId: ProviderInstanceId.make("codex-source"),
    model: "gpt-6-astra",
    options: [{ id: "reasoningEffort", value: "medium" }],
  };
  const target = { ...source, instanceId: ProviderInstanceId.make("codex-target") };
  async function fixture(databasePath?: string, confirmed = true) {
    const f = await createOrchestrationSystem(databasePath);
    const threadId = ThreadId.make("quota-thread"),
      projectId = ProjectId.make("quota-project"),
      turnId = TurnId.make("quota-failed");
    const dispatch = (command: OrchestrationCommand) => f.run(f.engine.dispatch(command));
    await dispatch({
      type: "project.create",
      commandId: CommandId.make("quota-project"),
      projectId,
      title: "Quota",
      workspaceRoot: "/tmp/quota",
      createdAt: now(),
    });
    await dispatch({
      type: "thread.create",
      commandId: CommandId.make("quota-thread"),
      threadId,
      projectId,
      title: "Quota",
      modelSelection: source,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt: now(),
    });
    const command = (id: string) => ({
      type: "thread.turn.start" as const,
      commandId: CommandId.make(id),
      threadId,
      requireIdle: true as const,
      modelSelection: target,
      quotaRecovery: { expectedFailedTurnId: turnId, sourceModelSelection: source },
      message: {
        messageId: MessageId.make(id),
        role: "user" as const,
        text: "Resume existing work; reconcile uncertain external operations first.",
        attachments: [],
      },
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      createdAt: "2026-01-01T00:00:02.000Z",
    });
    let index = 0;
    const session = (
      status: "running" | "error" | "stopped" | "ready",
      activeTurnId: TurnId | null = null,
      lastError: string | null = confirmed
        ? "You've hit your usage limit."
        : "Network disconnected",
    ) =>
      dispatch({
        type: "thread.session.set",
        commandId: CommandId.make(`quota-session-${++index}`),
        threadId,
        session: {
          threadId,
          status,
          providerName: "codex",
          providerInstanceId: source.instanceId,
          activeTurnId,
          lastError,
          runtimeMode: "full-access",
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      });
    await session("ready", null, null);
    await dispatch({
      ...command("original"),
      modelSelection: source,
      quotaRecovery: undefined,
      createdAt: now(),
    });
    await session("running", turnId, null);
    await dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("quota-error"),
      threadId,
      createdAt: "2026-01-01T00:00:01.000Z",
      activity: {
        id: EventId.make("quota-error"),
        kind: "runtime.error",
        tone: "error",
        summary: "Runtime error",
        turnId,
        createdAt: "2026-01-01T00:00:01.000Z",
        payload: {
          provider: "codex",
          errorClass: confirmed ? "usageLimitExceeded" : "provider_error",
          message: confirmed ? "You've hit your usage limit." : "Network disconnected",
        },
      },
    });
    await session("error");
    return {
      ...f,
      dispatch,
      threadId,
      turnId,
      command,
      session,
      events: () => f.run(Stream.runCollect(f.engine.readEvents(0))),
    };
  }
  it.each([false, true])(
    "native pool consumes projected quota evidence and respects explicit Stop (%s)",
    async (stop) => {
      const f = await fixture();
      try {
        if (stop)
          await f.dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("pool-stop"),
            threadId: f.threadId,
            createdAt: "2026-01-01T00:00:03.000Z",
          });
        const providers: ServerProvider[] = [source, target].map((selection, i) => ({
          instanceId: selection.instanceId,
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated" },
          checkedAt: DateTime.formatIso(DateTime.nowUnsafe()),
          continuation: { groupKey: "shared" },
          models: [{ slug: selection.model, name: "Astra", isCustom: false, capabilities: null }],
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
        await f.reconcilePool(providers, true);
        await f.reconcilePool(providers, true);
        const starts = (await f.events()).filter(
          (event) =>
            event.type === "thread.turn-start-requested" &&
            event.payload.quotaRecovery !== undefined,
        );
        expect(starts).toHaveLength(stop ? 0 : 1);
        if (!stop)
          expect(starts[0]).toMatchObject({
            payload: {
              modelSelection: target,
              quotaRecovery: { expectedFailedTurnId: f.turnId, sourceModelSelection: source },
            },
          });
      } finally {
        await f.dispose();
      }
    },
  );
  it("switches and starts once, including receipt replay after a server restart", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "quota-restart-"));
    const db = NodePath.join(dir, "state.sqlite");
    const f = await fixture(db);
    const command = f.command("quota-recovery-once");
    let resumed: Awaited<ReturnType<typeof createOrchestrationSystem>> | undefined;
    try {
      expect((await f.readModel()).threads[0]?.latestTurn?.state).toBe("error");
      const accepted = await f.dispatch(command);
      const events = await f.events();
      expect(
        events.filter(
          (e) => e.commandId === command.commandId && e.type === "thread.turn-start-requested",
        ),
      ).toHaveLength(1);
      expect((await f.readModel()).threads[0]?.modelSelection).toEqual(target);
      expect(await f.dispatch(command)).toEqual(accepted);
      expect(await f.events()).toEqual(events);
      await f.dispose();
      resumed = await createOrchestrationSystem(db);
      expect(await resumed.run(resumed.engine.dispatch(command))).toEqual(accepted);
      expect(await resumed.run(Stream.runCollect(resumed.engine.readEvents(0)))).toEqual(events);
    } finally {
      if (resumed) await resumed.dispose();
      else await f.dispose();
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
  it("rejects unrelated provider failures even when the caller requests quota recovery", async () => {
    const f = await fixture(undefined, false);
    try {
      const before = await f.events();
      const error = await f.run(Effect.flip(f.engine.dispatch(f.command("unconfirmed"))));
      expect(error).toMatchObject({
        _tag: "OrchestrationQuotaRecoveryRejectedError",
        reason: "quota-unconfirmed",
        noWrite: true,
      });
      expect(await f.events()).toEqual(before);
    } finally {
      await f.dispose();
    }
  });
  it.each([false, true])(
    "resumes pending failure after capacity returns (selection moved: %s)",
    async (moved) => {
      const f = await fixture();
      try {
        if (moved)
          await f.dispatch({
            type: "thread.meta.update",
            modelChangeGuard: {
              sourceThreadId: f.threadId,
              expectedModelSelection: (await f.readModel()).threads[0]!.modelSelection,
            },
            commandId: CommandId.make("previous-selection"),
            threadId: f.threadId,
            modelSelection: target,
          });
        const selected = moved ? target : source;
        const command = {
          ...f.command("capacity-returned"),
          modelSelection: selected,
          quotaRecovery: { expectedFailedTurnId: f.turnId, sourceModelSelection: selected },
        };
        const receipt = await f.dispatch(command);
        expect(await f.dispatch(command)).toEqual(receipt);
        expect(
          (await f.events()).filter(
            (e) => e.commandId === command.commandId && e.type === "thread.turn-start-requested",
          ),
        ).toHaveLength(1);
      } finally {
        await f.dispose();
      }
    },
  );
  it("does not resume after an explicit Stop even if the failed turn remains visible", async () => {
    const f = await fixture();
    try {
      await f.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("human-stop"),
        threadId: f.threadId,
        createdAt: "2026-01-01T00:00:03.000Z",
      });
      const before = await f.events();
      const error = await f.run(Effect.flip(f.engine.dispatch(f.command("cancelled-recovery"))));
      expect(error).toMatchObject({ noWrite: true });
      expect(await f.events()).toEqual(before);
    } finally {
      await f.dispose();
    }
  });
  it.each([
    ["source", [target.instanceId]],
    ["target", [source.instanceId]],
  ] as const)(
    "rejects quota recovery when the %s account is outside project scope",
    async (_kind, allowed) => {
      const f = await fixture();
      try {
        await f.dispatch({
          type: "project.meta.update",
          commandId: CommandId.make(`quota-scope-${_kind}`),
          projectId: ProjectId.make("quota-project"),
          allowedProviderInstanceIds: [...allowed],
        });
        const before = await f.events();
        const error = await f.run(
          Effect.flip(f.engine.dispatch(f.command(`quota-scope-reject-${_kind}`))),
        );
        expect(error).toMatchObject({
          _tag: "OrchestrationThreadNotIdleError",
          reason: "provider-not-allowed",
          noWrite: true,
        });
        expect(await f.events()).toEqual(before);
      } finally {
        await f.dispose();
      }
    },
  );
  it("serializes recovery against concurrent Board admission", async () => {
    const f = await fixture();
    try {
      const board = {
        ...f.command("board-notice"),
        quotaRecovery: undefined,
        modelSelection: source,
      };
      const results = await Promise.allSettled([
        f.dispatch(f.command("recover")),
        f.dispatch(board),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
      expect(
        (await f.events()).filter((e) => e.type === "thread.turn-start-requested"),
      ).toHaveLength(2);
    } finally {
      await f.dispose();
    }
  });
  it.each([
    "wrong-source",
    "wrong-failure",
    "changed-model",
    "isolated-home",
    "disabled",
    "other-driver",
    "running",
    "background",
  ] as const)("rejects %s without writes", async (condition) => {
    const f = await fixture();
    try {
      const command = f.command("reject");
      if (condition === "wrong-source")
        command.quotaRecovery.sourceModelSelection = { ...source, instanceId: target.instanceId };
      if (condition === "wrong-failure")
        command.quotaRecovery.expectedFailedTurnId = TurnId.make("other-turn");
      if (condition === "changed-model")
        command.modelSelection = { ...target, model: "other-model" };
      if (condition === "isolated-home")
        command.modelSelection = {
          ...target,
          instanceId: ProviderInstanceId.make("codex-isolated"),
        };
      if (condition === "disabled")
        command.modelSelection = {
          ...target,
          instanceId: ProviderInstanceId.make("codex-disabled"),
        };
      if (condition === "other-driver")
        command.modelSelection = {
          ...target,
          instanceId: ProviderInstanceId.make("claude-target"),
        };
      if (condition === "running") await f.session("running", f.turnId);
      if (condition === "background")
        f.backgroundLiveness.recordTaskLiveness({
          threadId: f.threadId,
          taskId: "child",
          taskType: "agent",
          status: "running",
          kind: "started",
        });
      const before = await f.events();
      const rejected = await f.run(Effect.flip(f.engine.dispatch(command)));
      expect(rejected).toMatchObject({
        _tag: "OrchestrationQuotaRecoveryRejectedError",
        noWrite: true,
      });
      expect(await f.events()).toEqual(before);
    } finally {
      await f.dispose();
    }
  });
  it("changes only selection for idle stopped sessions and keeps the latest turn", async () => {
    const f = await fixture();
    try {
      await f.session("stopped");
      const before = await f.readModel();
      await f.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("select-only"),
        threadId: f.threadId,
        modelSelection: target,
        quotaRecovery: { expectedFailedTurnId: null, sourceModelSelection: source },
      });
      const after = await f.readModel();
      expect(after.threads[0]?.latestTurn).toEqual(before.threads[0]?.latestTurn);
      expect(after.threads[0]?.messages).toEqual(before.threads[0]?.messages);
      expect(after.threads[0]?.modelSelection).toEqual(target);
    } finally {
      await f.dispose();
    }
  });
});

it("replays exact model changes and rejects changed payloads under the same key", async () => {
  const system = await createOrchestrationSystem();
  const { engine } = system;
  const projectId = asProjectId("model-tool-project");
  const threadId = ThreadId.make("model-tool-thread");
  const selection = { instanceId: ProviderInstanceId.make("codex"), model: "old-model" };
  try {
    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("model-project"),
        projectId,
        title: "Model",
        workspaceRoot: "/tmp/model-tool-project",
        defaultModelSelection: selection,
        createdAt: now(),
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("model-thread"),
        threadId,
        projectId,
        title: "Model",
        modelSelection: selection,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt: now(),
      }),
    );
    const change = {
      type: "thread.meta.update" as const,
      commandId: CommandId.make("model-change"),
      threadId,
      modelSelection: { ...selection, model: "new-model" },
      modelChangeGuard: { sourceThreadId: threadId, expectedModelSelection: selection },
    };
    const first = await system.run(engine.dispatch(change));
    expect(await system.run(engine.dispatch(change))).toEqual(first);
    await expect(
      system.run(
        engine.dispatch({ ...change, modelSelection: { ...selection, model: "other-model" } }),
      ),
    ).rejects.toThrow("different request");
    await expect(
      system.run(
        engine.dispatch({
          ...change,
          modelChangeGuard: {
            ...change.modelChangeGuard,
            expectedModelSelection: { ...selection, model: "wrong-baseline" },
          },
        }),
      ),
    ).rejects.toThrow("different request");
    expect(
      (await system.readModel()).threads.find((t) => t.id === threadId)?.modelSelection.model,
    ).toBe("new-model");
  } finally {
    await system.dispose();
  }
});

describe("conversation kinds", () => {
  it("S1: scopes legacy access to the opted-in company for newly opened chats", async () => {
    const root = await NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "chat-kind-")));
    const company = {
      id: "company-a", name: "Company A", basicsRoot: root, teams: [],
      database: NodePath.join(root, "synthetic.sqlite"), projectIds: ["kinds-opted-in"],
    };
    const companyFile = NodePath.join(root, "companies.json");
    await NodeFSP.writeFile(companyFile, JSON.stringify({
      version: 1,
      companies: [{ ...company, newChats: "legacy" }],
    }));
    const system = await createOrchestrationSystem(undefined, root);
    // The engine retains the startup decision even if the file changes later.
    await NodeFSP.writeFile(companyFile, "{");
    const create = (threadId: string, projectId: string) => ({
      type: "thread.create" as const,
      commandId: CommandId.make(`kinds-create-${threadId}`),
      threadId: ThreadId.make(threadId),
      projectId: ProjectId.make(projectId),
      title: "Chat",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access" as const,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      branch: null,
      worktreePath: null,
      createdAt: now(),
    });
    const turn = (commandId: string, threadId: string) => ({
      type: "thread.turn.start" as const,
      commandId: CommandId.make(commandId),
      threadId: ThreadId.make(threadId),
      message: {
        messageId: MessageId.make(commandId),
        role: "user" as const,
        text: "A job",
        attachments: [],
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "full-access" as const,
      createdAt: now(),
    });
    const outcome = (command: ReturnType<typeof turn>) =>
      system.run(
        system.engine.dispatch(command).pipe(
          Effect.match({
            onFailure: (error) => JSON.stringify(error),
            onSuccess: () => "accepted",
          }),
        ),
      );
    try {
      for (const [projectId, title] of [
        ["kinds-strict", "Strict workspace"],
        ["kinds-opted-in", "Opted-in workspace"],
      ] as const)
        await system.run(
          system.engine.dispatch({
            type: "project.create",
            commandId: CommandId.make(`kinds-project-${projectId}`),
            projectId: ProjectId.make(projectId),
            title,
            workspaceRoot: `/tmp/${projectId}`,
            createdAt: now(),
          }),
        );
      await system.run(
        system.engine.dispatch(create("kinds-new-chat", "kinds-strict"), { directClient: true }),
      );
      await system.run(
        system.engine.dispatch(create("kinds-opted-in-chat", "kinds-opted-in"), {
          directClient: true,
        }),
      );
      await system.run(system.engine.dispatch(create("kinds-server-thread", "kinds-strict")));
      expect(storedConversationKind("kinds-new-chat")).toEqual({ kind: "chat", legacy: false });
      expect(storedConversationKind("kinds-opted-in-chat")).toEqual({ kind: "chat", legacy: true });
      expect(storedConversationKind("kinds-server-thread")).toEqual({ kind: "chat", legacy: true });
      const rows = await system.runSql(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ readonly threadId: string; readonly kind: string; readonly legacy: number }>`
            SELECT thread_id AS "threadId", kind, legacy FROM conversation_kinds
            WHERE thread_id LIKE 'kinds-%' ORDER BY thread_id
          `;
        }),
      );
      expect(rows.map((row) => ({ ...row }))).toEqual([
        { threadId: "kinds-new-chat", kind: "chat", legacy: 0 },
        { threadId: "kinds-opted-in-chat", kind: "chat", legacy: 1 },
        { threadId: "kinds-server-thread", kind: "chat", legacy: 1 },
      ]);

      // A Board delivery or a relay never reaches a new chat.
      expect(await outcome(turn("turnless-delivery:kinds-1", "kinds-new-chat"))).toContain(
        "is a chat",
      );
      expect(
        await outcome({
          ...turn("kinds-relay", "kinds-new-chat"),
          sourceThreadMessage: {
            threadId: ThreadId.make("kinds-server-thread"),
          },
        } as never),
      ).toContain("is a chat");
      // Both forms of legacy access allow the delivery.
      expect(await outcome(turn("turnless-delivery:kinds-2", "kinds-opted-in-chat"))).not.toContain(
        "is a chat",
      );
      expect(await outcome(turn("turnless-delivery:kinds-3", "kinds-server-thread"))).not.toContain(
        "is a chat",
      );
      // The user's own message to the chat goes through.
      expect(await outcome(turn("kinds-own-message", "kinds-new-chat"))).not.toContain("is a chat");
    } finally {
      await system.dispose();
      await NodeFSP.rm(root, { recursive: true });
    }
  });
});
