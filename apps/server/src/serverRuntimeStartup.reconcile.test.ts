import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type OrchestrationCommand,
  type OrchestrationSessionStatus,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  type ServerProvider,
  type ProviderSendTurnInput,
  type ProviderSessionStartInput,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as DateTime from "effect/DateTime";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ProviderRegistry } from "./provider/Services/ProviderRegistry.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { OrchestrationCommandInvariantError } from "./orchestration/Errors.ts";
import * as OrchestrationEngine from "./orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  ProviderSessionDirectoryPersistenceError,
  ProviderSessionNotFoundError,
} from "./provider/Errors.ts";
import * as ProviderService from "./provider/Services/ProviderService.ts";
import * as ProviderSessionDirectory from "./provider/Services/ProviderSessionDirectory.ts";
import { ServerActivation } from "./serverActivation.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";

const providerInstanceId = ProviderInstanceId.make("codex");
const updatedAt = "2026-08-20T12:00:00.000Z";

const makeThread = (
  id: string,
  status: OrchestrationSessionStatus,
  activeTurnId: TurnId | null = null,
  archivedAt: string | null = null,
  deletedAt: string | null = null,
) => ({
  id: ThreadId.make(id),
  projectId: ProjectId.make("project-quota"),
  modelSelection: { instanceId: providerInstanceId, model: "model" },
  latestTurn: null,
  archivedAt,
  deletedAt,
  interactionMode: "default" as const,
  session: {
    threadId: ThreadId.make(id),
    status,
    providerName: "codex" as const,
    providerInstanceId,
    runtimeMode: "full-access" as const,
    activeTurnId,
    lastError: null as string | null,
    updatedAt,
  },
});

const makeProviderService = (liveThreadIds: ReadonlyArray<ThreadId> = []) =>
  ({
    startSession: () => Effect.die("unused"),
    sendTurn: () => Effect.die("unused"),
    compactThread: () => Effect.die("unused"),
    interruptTurn: () => Effect.die("unused"),
    respondToRequest: () => Effect.die("unused"),
    respondToUserInput: () => Effect.die("unused"),
    stopSession: () => Effect.die("unused"),
    listSessions: () => Effect.succeed(liveThreadIds.map((threadId) => ({ threadId }) as never)),
    getCapabilities: () => Effect.die("unused"),
    assertConversationRollbackSupported: () => Effect.die("unused"),
    getInstanceInfo: () => Effect.die("unused"),
    rollbackConversation: () => Effect.die("unused"),
    uploadFeedback: () => Effect.die("unused"),
    streamEvents: Stream.empty,
  }) satisfies ProviderService.ProviderService["Service"];

const queryWithThreads = (
  threads: ReadonlyArray<ReturnType<typeof makeThread>>,
  allowedProviderInstanceIds: readonly ProviderInstanceId[] | null = null,
) =>
  ({
    getUserInputActivity: () => Effect.die("unused"),
    getCommandReadModel: () =>
      Effect.succeed({
        threads,
        projects: [
          {
            id: ProjectId.make("project-quota"),
            allowedProviderInstanceIds,
            workspaceRoot: "/tmp/restart-test",
          },
        ],
      } as never),
  }) as unknown as ProjectionSnapshotQuery.ProjectionSnapshotQuery["Service"];

const runReconciliation = (input: {
  readonly threads: ReadonlyArray<ReturnType<typeof makeThread>>;
  readonly continueAfterRestart?: boolean;
  readonly interruptedStart?: { messageId: string; commandId: string };
  readonly recoveryQueries?: unknown[][];
  readonly usagePercent?: () => number;
  readonly pool?: (source: ServerProvider) => readonly ServerProvider[];
  readonly refreshInstance?: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
  readonly allowedProviderInstanceIds?: readonly ProviderInstanceId[];
  readonly liveThreadIds?: ReadonlyArray<ThreadId>;
  readonly providerService?: ProviderService.ProviderService["Service"];
  readonly directory: ProviderSessionDirectory.ProviderSessionDirectory["Service"];
  readonly dispatch: OrchestrationEngine.OrchestrationEngineService["Service"]["dispatch"];
}) =>
  ServerRuntimeStartup.reconcileProviderSessions.pipe(
    Effect.provideService(
      ProjectionSnapshotQuery.ProjectionSnapshotQuery,
      queryWithThreads(input.threads, input.allowedProviderInstanceIds),
    ),
    Effect.provideService(
      ProviderService.ProviderService,
      input.providerService ?? makeProviderService(input.liveThreadIds),
    ),
    Effect.provideService(
      SqlClient.SqlClient,
      Object.assign(() => Effect.succeed([]), {
        unsafe: (query: string, params: unknown[]) => {
          if (query.includes("SELECT json_extract(m.payload_json"))
            input.recoveryQueries?.push(params);
          return Effect.succeed(
            query.includes("SELECT json_extract(m.payload_json") && input.interruptedStart
              ? [input.interruptedStart]
              : [],
          );
        },
      }) as unknown as SqlClient.SqlClient,
    ),
    Effect.provideService(ProviderRegistry, {
      getProviders: Effect.gen(function* () {
        const now = yield* DateTime.now;
        const source = {
          instanceId: providerInstanceId,
          driver: "codex",
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "authenticated", type: "chatgpt" },
          models: [{ slug: "model" }],
          usageLimits: {
            checkedAt: DateTime.formatIso(now),
            windows: [
              {
                id: "primary",
                kind: "session",
                label: "Session",
                usedPercent: input.usagePercent?.() ?? 20,
                resetsAt: DateTime.formatIso(DateTime.add(now, { seconds: 60 })),
              },
            ],
          },
        } as unknown as ServerProvider;
        return input.pool?.(source) ?? [source];
      }),
      streamChanges: Stream.never,
      refreshInstance: input.refreshInstance ?? (() => Effect.void),
    } as unknown as ProviderRegistry["Service"]),
    Effect.provideService(ProviderSessionDirectory.ProviderSessionDirectory, input.directory),
    Effect.provideService(OrchestrationEngine.OrchestrationEngineService, {
      readEvents: () => Stream.empty,
      readThreadEvents: () => Stream.empty,
      getThreadReplayStats: () => Effect.die("unused thread replay stats"),
      dispatch: input.dispatch,
      bootSequence: 42,
      streamDomainEvents: Stream.empty,
      subscribeDomainEvents: Effect.succeed(Stream.empty),
      latestSequence: Effect.succeed(0),
    }),
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({
          continueThreadsAfterServerUpdate: input.continueAfterRestart ?? false,
          allowSubscriptionAccountPooling: input.pool !== undefined,
        }),
        NodeServices.layer,
      ),
    ),
  );

it.effect("marks active running sessions that have persisted resume state", () => {
  const active = makeThread("thread-mark-active", "running", TurnId.make("turn-mark-active"));
  const archived = makeThread(
    "thread-mark-archived",
    "running",
    TurnId.make("turn-mark-archived"),
    updatedAt,
  );
  const ready = makeThread("thread-mark-ready", "ready");
  const missingResumeState = makeThread(
    "thread-mark-missing-resume-state",
    "running",
    TurnId.make("turn-mark-missing-resume-state"),
  );
  const bindingReads: ThreadId[] = [];
  const upserts: ProviderSessionDirectory.ProviderRuntimeBinding[] = [];

  return ServerRuntimeStartup.markRunningProviderSessionsForContinuation.pipe(
    Effect.provideService(
      ProjectionSnapshotQuery.ProjectionSnapshotQuery,
      queryWithThreads([active, archived, ready, missingResumeState]),
    ),
    Effect.provideService(ProviderSessionDirectory.ProviderSessionDirectory, {
      getBinding: (threadId) =>
        Effect.sync(() => bindingReads.push(threadId)).pipe(
          Effect.as(
            Option.some({
              threadId,
              provider: ProviderDriverKind.make("codex"),
              providerInstanceId,
              ...(threadId === active.id ? { resumeCursor: { threadId } } : {}),
              runtimePayload: { activeTurnId: "turn-mark-active" },
            }),
          ),
        ),
      upsert: (binding) => Effect.sync(() => upserts.push(binding)),
      completeTurn: () => Effect.die("unused"),
      recordImportedTranscript: () => Effect.die("unused"),
      getProvider: () => Effect.die("unused"),
      listThreadIds: () => Effect.die("unused"),
      listBindings: () => Effect.succeed([]),
    }),
    Effect.tap((marked) =>
      Effect.sync(() => {
        assert.deepStrictEqual(bindingReads, [active.id, missingResumeState.id]);
        assert.deepStrictEqual(marked, [active.id]);
        assert.deepStrictEqual(upserts[0]?.runtimePayload, {
          activeTurnId: "turn-mark-active",
          continueAfterServerUpdate: active.session.activeTurnId,
          continueAfterServerUpdatePrepared: null,
        });
      }),
    ),
  );
});

const makeMergingDirectory = (
  bindings: Map<ThreadId, ProviderSessionDirectory.ProviderRuntimeBinding>,
  overrides: Partial<ProviderSessionDirectory.ProviderSessionDirectory["Service"]> = {},
): ProviderSessionDirectory.ProviderSessionDirectory["Service"] => ({
  getBinding: (threadId) => Effect.sync(() => Option.fromNullishOr(bindings.get(threadId))),
  // Merge runtime payloads like the real directory does.
  upsert: (binding) =>
    Effect.sync(() => {
      const existing = bindings.get(binding.threadId);
      const existingPayload =
        existing?.runtimePayload !== null && typeof existing?.runtimePayload === "object"
          ? (existing.runtimePayload as Record<string, unknown>)
          : {};
      const nextPayload =
        binding.runtimePayload !== null && typeof binding.runtimePayload === "object"
          ? (binding.runtimePayload as Record<string, unknown>)
          : {};
      bindings.set(binding.threadId, {
        ...existing,
        ...binding,
        resumeCursor:
          binding.resumeCursor !== undefined ? binding.resumeCursor : existing?.resumeCursor,
        runtimePayload: { ...existingPayload, ...nextPayload },
      });
    }),
  completeTurn: () => Effect.die("unused"),
  recordImportedTranscript: () => Effect.die("unused"),
  getProvider: () => Effect.die("unused"),
  listThreadIds: () => Effect.die("unused"),
  listBindings: () => Effect.succeed([]),
  ...overrides,
});

const closeScopeWithShutdownMarking = (input: {
  readonly threads: ReadonlyArray<ReturnType<typeof makeThread>>;
  readonly directory: ProviderSessionDirectory.ProviderSessionDirectory["Service"];
}) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Scope.addFinalizer(
      scope,
      ServerRuntimeStartup.markRunningProviderSessionsOnShutdown.pipe(
        Effect.provideService(
          ProjectionSnapshotQuery.ProjectionSnapshotQuery,
          queryWithThreads(input.threads),
        ),
        Effect.provideService(ProviderSessionDirectory.ProviderSessionDirectory, input.directory),
      ),
    );
    // A signal-driven shutdown closes the server scope with an interruption.
    return yield* Scope.close(scope, Exit.interrupt()).pipe(Effect.exit);
  });

it.effect("graceful shutdown marks a running turn and startup continues it", () =>
  Effect.gen(function* () {
    const thread = makeThread("thread-shutdown", "running", TurnId.make("turn-shutdown"));
    const bindings = new Map<ThreadId, ProviderSessionDirectory.ProviderRuntimeBinding>([
      [
        thread.id,
        {
          threadId: thread.id,
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId,
          status: "running",
          resumeCursor: { threadId: thread.id },
          runtimePayload: { activeTurnId: thread.session.activeTurnId },
        },
      ],
    ]);
    const directory = makeMergingDirectory(bindings);

    const closed = yield* closeScopeWithShutdownMarking({ threads: [thread], directory });
    assert.isTrue(Exit.isSuccess(closed));
    assert.deepStrictEqual(bindings.get(thread.id)?.runtimePayload, {
      activeTurnId: thread.session.activeTurnId,
      continueAfterServerUpdate: thread.session.activeTurnId,
      continueAfterServerUpdatePrepared: null,
    });

    // Marking again (e.g. the self-update path already marked) is harmless.
    yield* closeScopeWithShutdownMarking({ threads: [thread], directory });
    assert.deepStrictEqual(bindings.get(thread.id)?.runtimePayload, {
      activeTurnId: thread.session.activeTurnId,
      continueAfterServerUpdate: thread.session.activeTurnId,
      continueAfterServerUpdatePrepared: null,
    });

    // The provider service then stops its sessions, as on a real shutdown.
    yield* directory.upsert({
      threadId: thread.id,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId,
      status: "stopped",
      runtimePayload: { activeTurnId: null, lastRuntimeEvent: "provider.stopAll" },
    });

    const continuationSent = yield* Deferred.make<void>();
    const sends: ProviderSendTurnInput[] = [];
    const dispatched: OrchestrationCommand[] = [];
    yield* runReconciliation({
      threads: [thread],
      // Shutdown continuation does not depend on the update-era opt-in.
      continueAfterRestart: false,
      providerService: {
        ...makeProviderService(),
        getCapabilities: () => Effect.succeed({ sessionModelSwitch: "in-session" }),
        sendTurn: (input) =>
          Effect.sync(() => sends.push(input)).pipe(
            Effect.andThen(Deferred.succeed(continuationSent, undefined)),
            Effect.as({ threadId: input.threadId, turnId: TurnId.make("turn-continued") }),
          ),
      },
      directory,
      dispatch: (command) =>
        Effect.sync(() => dispatched.push(command)).pipe(
          Effect.as({ sequence: dispatched.length }),
        ),
    });
    yield* Deferred.await(continuationSent);

    assert.deepStrictEqual(sends, [
      { threadId: thread.id, input: "Continue where you left off.", interactionMode: "default" },
    ]);
    assert.isFalse(
      dispatched.some(
        (command) => command.type === "thread.session.set" && command.session.status === "error",
      ),
    );
  }),
);

it.effect("starts all continued sessions while sharing a single slow usage refresh", () =>
  Effect.gen(function* () {
    const threads = Array.from({ length: 8 }, (_, i) =>
      makeThread(`thread-continue-${i}`, "running", TurnId.make(`turn-continue-${i}`)),
    );
    const bindings = new Map<ThreadId, ProviderSessionDirectory.ProviderRuntimeBinding>(
      threads.map((thread) => [
        thread.id,
        {
          threadId: thread.id,
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId,
          status: "running",
          resumeCursor: { threadId: thread.id },
          runtimePayload: {
            activeTurnId: thread.session.activeTurnId,
            continueAfterServerUpdate: thread.session.activeTurnId,
          },
        },
      ]),
    );
    const sends: ThreadId[] = [];
    let probes = 0;
    const allSent = yield* Deferred.make<void>();
    yield* runReconciliation({
      threads,
      pool: (source) => [
        {
          ...source,
          usageLimits: {
            checkedAt: source.usageLimits!.checkedAt,
            windows: [],
            unavailable: { reason: "probeFailed" },
          },
        },
      ],
      refreshInstance: () =>
        Effect.sync(() => {
          probes++;
        }).pipe(Effect.andThen(Effect.never)),
      directory: makeMergingDirectory(bindings),
      providerService: {
        ...makeProviderService(),
        getCapabilities: () => Effect.succeed({ sessionModelSwitch: "in-session" }),
        sendTurn: (input) =>
          Effect.gen(function* () {
            sends.push(input.threadId);
            if (sends.length === threads.length) yield* Deferred.succeed(allSent, undefined);
            return { threadId: input.threadId, turnId: TurnId.make(`next-${input.threadId}`) };
          }),
      },
      dispatch: () => Effect.succeed({ sequence: 1 }),
    });
    const waiting = yield* Effect.forkChild(
      Deferred.await(allSent).pipe(Effect.timeoutOption("2 seconds")),
    );
    yield* TestClock.adjust("2 seconds");
    yield* Fiber.join(waiting);
    assert.strictEqual(sends.length, 8);
    assert.strictEqual(probes, 1);
  }),
);

it.effect("shutdown marking never fails or hangs the shutdown", () =>
  Effect.gen(function* () {
    const thread = makeThread("thread-shutdown-fail", "running", TurnId.make("turn-fail"));
    const failing = makeMergingDirectory(new Map(), {
      getBinding: () =>
        Effect.fail(
          new ProviderSessionDirectoryPersistenceError({
            operation: "test",
            detail: "boom",
          }),
        ),
    });
    const failed = yield* closeScopeWithShutdownMarking({ threads: [thread], directory: failing });
    assert.isTrue(Exit.isSuccess(failed));

    const hanging = makeMergingDirectory(new Map(), { getBinding: () => Effect.never });
    const fiber = yield* closeScopeWithShutdownMarking({
      threads: [thread],
      directory: hanging,
    }).pipe(Effect.forkChild);
    yield* TestClock.adjust("2 seconds");
    const hung = yield* Fiber.join(fiber);
    assert.isTrue(Exit.isSuccess(hung));
  }),
);

it.effect.each(
  (["marked update", "opt-in restart"] as const).flatMap((recovery) =>
    (["current", "previous", "missing"] as const).map((persistedTurn) => ({
      recovery,
      persistedTurn,
    })),
  ),
)(
  "continues $recovery sessions with a $persistedTurn directory turn",
  ({ recovery, persistedTurn }) =>
    Effect.gen(function* () {
      const codex = makeThread(
        "thread-continue-codex",
        "running",
        TurnId.make("turn-continue-codex"),
      );
      const fallbackContinuationTurnId = TurnId.make("turn-continue-fallback");
      const fallback = makeThread(
        "thread-continue-fallback",
        recovery === "marked update" ? "starting" : "running",
        recovery === "marked update" ? null : fallbackContinuationTurnId,
      );
      const fallbackProviderInstanceId = ProviderInstanceId.make("claudeAgent");
      const continuationSent = yield* Deferred.make<void>();
      const continuationCleared = yield* Deferred.make<void>();
      const sends: ProviderSendTurnInput[] = [];
      const dispatched: OrchestrationCommand[] = [];
      const upserts: ProviderSessionDirectory.ProviderRuntimeBinding[] = [];
      const bindings = new Map<ThreadId, ProviderSessionDirectory.ProviderRuntimeBinding>(
        [codex, fallback].map((thread) => [
          thread.id,
          {
            threadId: thread.id,
            provider:
              thread.id === codex.id
                ? ProviderDriverKind.make("codex")
                : ProviderDriverKind.make("claudeAgent"),
            providerInstanceId:
              thread.id === codex.id ? providerInstanceId : fallbackProviderInstanceId,
            status: "running" as const,
            resumeCursor: { threadId: thread.id },
            runtimePayload: {
              activeTurnId:
                thread.id === codex.id && persistedTurn !== "current"
                  ? persistedTurn === "previous"
                    ? "previous-provider-turn"
                    : null
                  : thread.session.activeTurnId,
              ...(recovery === "marked update"
                ? {
                    continueAfterServerUpdate:
                      thread.id === codex.id
                        ? codex.session.activeTurnId
                        : fallbackContinuationTurnId,
                  }
                : {}),
            },
          },
        ]),
      );
      const providerService: ProviderService.ProviderService["Service"] = {
        ...makeProviderService(),
        getCapabilities: (instanceId) =>
          Effect.succeed({
            sessionModelSwitch: "in-session",
            ...(instanceId === providerInstanceId ? { promptlessTurnContinuation: true } : {}),
          }),
        sendTurn: (input) =>
          Effect.gen(function* () {
            sends.push(input);
            if (sends.length === 2) {
              yield* Deferred.succeed(continuationSent, undefined);
            }
            return {
              threadId: input.threadId,
              turnId: TurnId.make(`continued-${String(input.threadId)}`),
            };
          }),
      };

      yield* runReconciliation({
        threads: [codex, fallback],
        continueAfterRestart: recovery === "opt-in restart",
        providerService,
        directory: {
          getBinding: (threadId) =>
            Effect.sync(() => {
              const binding = bindings.get(threadId);
              return binding === undefined ? Option.none() : Option.some(binding);
            }),
          upsert: (binding) =>
            Effect.sync(() => {
              bindings.set(binding.threadId, binding);
              upserts.push(binding);
              const clearedCount = upserts.filter((candidate) => {
                const payload = candidate.runtimePayload;
                return (
                  payload !== null &&
                  typeof payload === "object" &&
                  !Array.isArray(payload) &&
                  "continueAfterServerUpdate" in payload &&
                  payload.continueAfterServerUpdate === null
                );
              }).length;
              return clearedCount === 1;
            }).pipe(
              Effect.flatMap((firstMarkerCleared) =>
                firstMarkerCleared ? Deferred.succeed(continuationCleared, undefined) : Effect.void,
              ),
            ),
          completeTurn: () => Effect.die("unused"),
          recordImportedTranscript: () => Effect.die("unused"),
          getProvider: () => Effect.die("unused"),
          listThreadIds: () => Effect.die("unused"),
          listBindings: () => Effect.succeed([]),
        },
        dispatch: (command) =>
          Effect.sync(() => dispatched.push(command)).pipe(
            Effect.as({ sequence: dispatched.length }),
          ),
      });
      assert.isTrue(
        dispatched.every(
          (command) =>
            command.type === "thread.session.set" && command.session.status === "starting",
        ),
      );
      yield* Deferred.await(continuationSent);
      yield* Deferred.await(continuationCleared);

      assert.deepStrictEqual(
        sends.toSorted((left, right) =>
          String(left.threadId).localeCompare(String(right.threadId)),
        ),
        [
          { threadId: codex.id, continuation: true, interactionMode: "default" },
          {
            threadId: fallback.id,
            input: "Continue where you left off.",
            interactionMode: "default",
          },
        ],
      );
      assert.deepStrictEqual(
        dispatched.map((command) =>
          command.type === "thread.session.set"
            ? {
                threadId: command.threadId,
                status: command.session.status,
                activeTurnId: command.session.activeTurnId,
              }
            : null,
        ),
        [
          {
            threadId: codex.id,
            status: "starting",
            activeTurnId: null,
          },
          {
            threadId: fallback.id,
            status: "starting",
            activeTurnId: null,
          },
        ],
      );
      for (const [thread, continuationTurnId] of [
        [codex, codex.session.activeTurnId],
        [fallback, fallbackContinuationTurnId],
      ] as const) {
        assert.deepStrictEqual(
          upserts
            .filter((binding) => binding.threadId === thread.id)
            .map((binding) => binding.runtimePayload)[0],
          {
            continueAfterServerUpdate: continuationTurnId,
            continueAfterServerUpdatePrepared: true,
            activeTurnId: null,
          },
        );
      }
      assert.equal(
        upserts.some((binding) => {
          const payload = binding.runtimePayload;
          return (
            payload !== null &&
            typeof payload === "object" &&
            !Array.isArray(payload) &&
            "continueAfterServerUpdate" in payload &&
            payload.continueAfterServerUpdate === null
          );
        }),
        true,
      );
    }),
);

it.effect("does not continue archived or deleted marked sessions", () => {
  const archived = makeThread(
    "thread-continue-archived",
    "running",
    TurnId.make("turn-continue-archived"),
    updatedAt,
  );
  const deleted = makeThread(
    "thread-continue-deleted",
    "running",
    TurnId.make("turn-continue-deleted"),
    null,
    updatedAt,
  );
  const sends: ProviderSendTurnInput[] = [];
  const dispatched: OrchestrationCommand[] = [];

  return runReconciliation({
    threads: [archived, deleted],
    providerService: {
      ...makeProviderService(),
      sendTurn: (input) =>
        Effect.sync(() => {
          sends.push(input);
          return {
            threadId: input.threadId,
            turnId: TurnId.make("unexpected-archived-turn"),
          };
        }),
    },
    directory: {
      getBinding: (threadId) => {
        const thread = threadId === archived.id ? archived : deleted;
        return Effect.succeed(
          Option.some({
            threadId,
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId,
            status: "running" as const,
            resumeCursor: { cursor: threadId },
            runtimePayload: {
              continueAfterServerUpdate: thread.session.activeTurnId,
            },
          }),
        );
      },
      upsert: () => Effect.void,
      completeTurn: () => Effect.die("unused"),
      recordImportedTranscript: () => Effect.die("unused"),
      getProvider: () => Effect.die("unused"),
      listThreadIds: () => Effect.die("unused"),
      listBindings: () => Effect.succeed([]),
    },
    dispatch: (command) =>
      Effect.sync(() => dispatched.push(command)).pipe(Effect.as({ sequence: dispatched.length })),
  }).pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        assert.deepStrictEqual(sends, []);
        assert.deepStrictEqual(
          dispatched.map((command) =>
            command.type === "thread.session.set"
              ? { threadId: command.threadId, status: command.session.status }
              : null,
          ),
          [
            { threadId: archived.id, status: "error" },
            { threadId: deleted.id, status: "error" },
          ],
        );
      }),
    ),
  );
});

it.effect("retries continuation preparation before settling a persistent failure", () => {
  const thread = makeThread(
    "thread-continuation-preparation-failure",
    "running",
    TurnId.make("turn-continuation-preparation-failure"),
  );
  const dispatched: OrchestrationCommand[] = [];
  const failure = new OrchestrationCommandInvariantError({
    commandType: "thread.session.set",
    detail: "simulated continuation preparation failure",
  });

  return runReconciliation({
    threads: [thread],
    directory: {
      getBinding: () =>
        Effect.succeed(
          Option.some({
            threadId: thread.id,
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId,
            status: "running" as const,
            resumeCursor: { cursor: thread.id },
            runtimePayload: {
              continueAfterServerUpdate: thread.session.activeTurnId,
            },
          }),
        ),
      upsert: () => Effect.void,
      completeTurn: () => Effect.die("unused"),
      recordImportedTranscript: () => Effect.die("unused"),
      getProvider: () => Effect.die("unused"),
      listThreadIds: () => Effect.die("unused"),
      listBindings: () => Effect.succeed([]),
    },
    dispatch: (command) => {
      if (command.type !== "thread.session.set") {
        return Effect.die("unexpected command");
      }
      dispatched.push(command);
      return command.session.status === "starting"
        ? Effect.fail(failure)
        : Effect.succeed({ sequence: dispatched.length });
    },
  }).pipe(
    Effect.tap(() =>
      Effect.sync(() =>
        assert.deepStrictEqual(
          dispatched.map(
            (command) => command.type === "thread.session.set" && command.session.status,
          ),
          ["starting", "starting", "error"],
        ),
      ),
    ),
  );
});

it.effect("reconciles multiple active and archived orphans but skips live sessions", () => {
  const starting = makeThread("thread-starting", "starting");
  const running = makeThread("thread-running", "running", TurnId.make("turn-running"));
  const staleActiveTurn = makeThread(
    "thread-stale-active-turn",
    "ready",
    TurnId.make("turn-stale-active"),
  );
  const archived = makeThread(
    "thread-archived",
    "running",
    TurnId.make("turn-archived"),
    updatedAt,
  );
  const live = makeThread("thread-live", "running", TurnId.make("turn-live"));
  const settled = makeThread("thread-ready", "ready");
  const dispatched: OrchestrationCommand[] = [];
  const bindingReads: ThreadId[] = [];
  const upserts: ProviderSessionDirectory.ProviderRuntimeBinding[] = [];

  return runReconciliation({
    threads: [starting, running, staleActiveTurn, archived, live, settled],
    liveThreadIds: [live.id],
    directory: {
      getBinding: (candidate) =>
        Effect.sync(() => bindingReads.push(candidate)).pipe(
          Effect.as(
            Option.some({
              threadId: candidate,
              provider: ProviderDriverKind.make("codex"),
              providerInstanceId,
              status: "running" as const,
              resumeCursor: { cursor: candidate },
              runtimePayload: {
                activeTurnId: "stale",
                unrelated: candidate,
                ...(candidate === staleActiveTurn.id
                  ? { continueAfterServerUpdate: "turn-from-an-earlier-update" }
                  : {}),
              },
            }),
          ),
        ),
      upsert: (binding) => Effect.sync(() => upserts.push(binding)),
      completeTurn: () => Effect.die("unused"),
      recordImportedTranscript: () => Effect.die("unused"),
      getProvider: () => Effect.die("unused"),
      listThreadIds: () => Effect.die("unused"),
      listBindings: () => Effect.succeed([]),
    },
    dispatch: (command) =>
      Effect.sync(() => dispatched.push(command)).pipe(Effect.as({ sequence: dispatched.length })),
  }).pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        const orphanIds = [starting.id, running.id, staleActiveTurn.id, archived.id];
        assert.deepStrictEqual(bindingReads, orphanIds);
        assert.deepStrictEqual(
          dispatched.map((command) => command.type === "thread.session.set" && command.threadId),
          orphanIds,
        );
        assert.deepStrictEqual(
          dispatched.map((command) =>
            command.type === "thread.session.set"
              ? {
                  status: command.session.status,
                  activeTurnId: command.session.activeTurnId,
                }
              : null,
          ),
          orphanIds.map(() => ({ status: "error" as const, activeTurnId: null })),
        );
        assert.equal(upserts.length, orphanIds.length);
        for (const binding of upserts) {
          assert.equal(binding.status, "stopped");
          assert.deepStrictEqual(
            binding.runtimePayload,
            binding.threadId === staleActiveTurn.id
              ? {
                  activeTurnId: null,
                  unrelated: binding.threadId,
                  continueAfterServerUpdate: null,
                  continueAfterServerUpdatePrepared: null,
                }
              : { activeTurnId: null, unrelated: binding.threadId },
          );
          assert.deepStrictEqual(binding.resumeCursor, { cursor: binding.threadId });
        }
      }),
    ),
  );
});

it.effect(
  "settles projections when directory bindings are absent, corrupt, or fail to upsert",
  () => {
    const absent = makeThread("thread-binding-absent", "starting");
    const corrupt = makeThread("thread-binding-corrupt", "running");
    const upsertFailure = makeThread("thread-binding-upsert-failure", "running");
    const dispatched: OrchestrationCommand[] = [];
    const corruptFailure = new ProviderSessionDirectoryPersistenceError({
      operation: "ProviderSessionDirectory.getBinding",
      detail: "corrupt persisted binding",
    });
    const writeFailure = new ProviderSessionDirectoryPersistenceError({
      operation: "ProviderSessionDirectory.upsert",
      detail: "failed binding write",
    });

    return runReconciliation({
      threads: [absent, corrupt, upsertFailure],
      directory: {
        getBinding: (candidate) =>
          candidate === absent.id
            ? Effect.succeed(Option.none())
            : candidate === corrupt.id
              ? Effect.fail(corruptFailure)
              : Effect.succeed(
                  Option.some({
                    threadId: candidate,
                    provider: ProviderDriverKind.make("codex"),
                    providerInstanceId,
                  }),
                ),
        upsert: () => Effect.fail(writeFailure),
        completeTurn: () => Effect.die("unused"),
        recordImportedTranscript: () => Effect.die("unused"),
        getProvider: () => Effect.die("unused"),
        listThreadIds: () => Effect.die("unused"),
        listBindings: () => Effect.succeed([]),
      },
      dispatch: (command) =>
        Effect.sync(() => dispatched.push(command)).pipe(
          Effect.as({ sequence: dispatched.length }),
        ),
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          assert.deepStrictEqual(
            dispatched.map((command) => command.type === "thread.session.set" && command.threadId),
            [absent.id, corrupt.id, upsertFailure.id],
          );
        }),
      ),
    );
  },
);

it.effect("retries failed projections and continues after a persistent failure", () => {
  const transient = makeThread("thread-dispatch-transient-failure", "running");
  const persistent = makeThread("thread-dispatch-persistent-failure", "running");
  const later = makeThread("thread-dispatch-success", "running");
  const attempted: ThreadId[] = [];
  let transientAttempts = 0;
  const failure = new OrchestrationCommandInvariantError({
    commandType: "thread.session.set",
    detail: "simulated startup reconciliation failure",
  });

  return runReconciliation({
    threads: [transient, persistent, later],
    directory: {
      getBinding: () => Effect.succeed(Option.none()),
      upsert: () => Effect.void,
      completeTurn: () => Effect.die("unused"),
      recordImportedTranscript: () => Effect.die("unused"),
      getProvider: () => Effect.die("unused"),
      listThreadIds: () => Effect.die("unused"),
      listBindings: () => Effect.succeed([]),
    },
    dispatch: (command) => {
      if (command.type !== "thread.session.set") {
        return Effect.die("unexpected command");
      }
      attempted.push(command.threadId);
      if (command.threadId === transient.id && transientAttempts++ === 0) {
        return Effect.fail(failure);
      }
      return command.threadId === persistent.id
        ? Effect.fail(failure)
        : Effect.succeed({ sequence: attempted.length });
    },
  }).pipe(
    Effect.tap(() =>
      Effect.sync(() =>
        assert.deepStrictEqual(attempted, [
          transient.id,
          transient.id,
          persistent.id,
          persistent.id,
          later.id,
        ]),
      ),
    ),
  );
});

it.effect("does not fail startup when the live provider session inventory cannot be read", () => {
  let queried = false;
  return ServerRuntimeStartup.reconcileProviderSessions.pipe(
    Effect.provideService(ProjectionSnapshotQuery.ProjectionSnapshotQuery, {
      getUserInputActivity: () => Effect.die("unused"),
      getCommandReadModel: () =>
        Effect.sync(() => {
          queried = true;
          return { threads: [] } as never;
        }),
    } as unknown as ProjectionSnapshotQuery.ProjectionSnapshotQuery["Service"]),
    Effect.provideService(ProviderService.ProviderService, {
      ...makeProviderService(),
      listSessions: () => Effect.die("provider inventory unavailable"),
    }),
    Effect.provideService(ProviderSessionDirectory.ProviderSessionDirectory, {
      getBinding: () => Effect.die("unused"),
      upsert: () => Effect.die("unused"),
      completeTurn: () => Effect.die("unused"),
      recordImportedTranscript: () => Effect.die("unused"),
      getProvider: () => Effect.die("unused"),
      listThreadIds: () => Effect.die("unused"),
      listBindings: () => Effect.succeed([]),
    }),
    Effect.provideService(OrchestrationEngine.OrchestrationEngineService, {
      readEvents: () => Stream.empty,
      readThreadEvents: () => Stream.empty,
      getThreadReplayStats: () => Effect.die("unused thread replay stats"),
      dispatch: () => Effect.die("unused"),
      streamDomainEvents: Stream.empty,
      subscribeDomainEvents: Effect.succeed(Stream.empty),
      latestSequence: Effect.succeed(0),
    }),
    Effect.provide(Layer.mergeAll(NodeServices.layer, ServerSettings.layerTest())),
    Effect.tap(() => Effect.sync(() => assert.equal(queried, false))),
  );
});

for (const scenario of [
  "disabled",
  "stopped projection",
  "finished projection",
  "stopped binding",
  "missing cursor",
  "marked without cursor",
  "marked stopped projection",
  "marked superseded turn",
] as const) {
  it.effect(`does not recover an interrupted session with ${scenario}`, () => {
    const turnId = TurnId.make("turn-excluded-recovery");
    const thread = makeThread(
      "thread-excluded-recovery",
      scenario.includes("stopped projection")
        ? "stopped"
        : scenario === "finished projection"
          ? "ready"
          : scenario === "marked superseded turn"
            ? "starting"
            : "running",
      scenario === "marked superseded turn" ? null : turnId,
    );
    const dispatched: OrchestrationCommand[] = [];
    const upserts: ProviderSessionDirectory.ProviderRuntimeBinding[] = [];
    return runReconciliation({
      threads: [thread],
      continueAfterRestart: scenario !== "disabled",
      directory: {
        getBinding: () =>
          Effect.succeed(
            Option.some({
              threadId: thread.id,
              provider: ProviderDriverKind.make("codex"),
              providerInstanceId,
              status: scenario === "stopped binding" ? "stopped" : "running",
              ...(scenario.includes("cursor") ? {} : { resumeCursor: { threadId: thread.id } }),
              runtimePayload: {
                activeTurnId: scenario === "marked superseded turn" ? "another-turn" : turnId,
                ...(scenario.startsWith("marked") ? { continueAfterServerUpdate: turnId } : {}),
              },
            }),
          ),
        upsert: (binding) =>
          Effect.sync(() => {
            upserts.push(binding);
          }),
        completeTurn: () => Effect.die("unused"),
        recordImportedTranscript: () => Effect.die("unused"),
        getProvider: () => Effect.die("unused"),
        listThreadIds: () => Effect.die("unused"),
        listBindings: () => Effect.succeed([]),
      },
      dispatch: (command) =>
        Effect.sync(() => {
          dispatched.push(command);
          return { sequence: dispatched.length };
        }),
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          assert.deepStrictEqual(
            dispatched.map(
              (command) => command.type === "thread.session.set" && command.session.status,
            ),
            ["error"],
          );
          assert.deepStrictEqual(
            upserts.map((binding) => binding.status),
            ["stopped"],
          );
        }),
      ),
    );
  });
}

for (const preparedStatus of [
  "starting",
  "ready",
  "ready with failed scan",
  "completed after update marking",
] as const) {
  it.effect(`recovers again if startup exits with a prepared ${preparedStatus} session`, () =>
    Effect.gen(function* () {
      const turnId = TurnId.make("turn-interrupted-startup");
      const thread = makeThread("thread-interrupted-startup", "running", turnId);
      const activation = yield* Deferred.make<void>();
      const cleared = yield* Deferred.make<void>();
      const sends: ProviderSendTurnInput[] = [];
      let binding: ProviderSessionDirectory.ProviderRuntimeBinding = {
        threadId: thread.id,
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId,
        status: "running",
        resumeCursor: { threadId: thread.id },
        runtimePayload: { activeTurnId: turnId },
      };
      const input = {
        threads: [thread],
        continueAfterRestart: true,
        providerService: {
          ...makeProviderService(),
          getCapabilities: () =>
            Effect.succeed({
              sessionModelSwitch: "in-session" as const,
              promptlessTurnContinuation: true,
            }),
          sendTurn: (input: ProviderSendTurnInput) =>
            Effect.sync(() => {
              sends.push(input);
              return { threadId: input.threadId, turnId: TurnId.make("turn-recovered") };
            }),
        },
        directory: {
          getBinding: () => Effect.sync(() => Option.some(binding)),
          upsert: (next: ProviderSessionDirectory.ProviderRuntimeBinding) =>
            Effect.gen(function* () {
              binding = next;
              if (binding.status !== "starting" || sends.length === 0) return;
              yield* Deferred.succeed(cleared, undefined);
            }),
          completeTurn: () => Effect.die("unused"),
          recordImportedTranscript: () => Effect.die("unused"),
          getProvider: () => Effect.die("unused"),
          listThreadIds: () => Effect.die("unused"),
          listBindings: () =>
            preparedStatus === "ready with failed scan"
              ? Effect.fail(
                  new ProviderSessionDirectoryPersistenceError({
                    operation: "listBindings",
                    detail: "unreadable unrelated binding",
                  }),
                )
              : Effect.sync(() => [{ ...binding, lastSeenAt: "2026-01-01T00:00:00.000Z" }]),
        },
        dispatch: (command: OrchestrationCommand) =>
          Effect.sync(() => {
            if (command.type === "thread.session.set") {
              thread.session.status = command.session.status;
              thread.session.activeTurnId = command.session.activeTurnId;
            }
            return { sequence: 1 };
          }),
      };

      yield* runReconciliation(input).pipe(
        Effect.provideService(ServerActivation, Deferred.await(activation)),
        Effect.scoped,
      );
      assert.deepStrictEqual(sends, []);
      assert.equal(thread.session.status, "starting");
      assert.equal(thread.session.activeTurnId, null);
      assert.deepStrictEqual(binding.runtimePayload, {
        activeTurnId: null,
        continueAfterServerUpdate: turnId,
        continueAfterServerUpdatePrepared: true,
      });

      if (preparedStatus === "completed after update marking") {
        thread.session.status = "ready";
        binding = {
          ...binding,
          status: "stopped",
          runtimePayload: {
            activeTurnId: null,
            continueAfterServerUpdate: turnId,
            continueAfterServerUpdatePrepared: null,
          },
        };
        yield* runReconciliation(input);
        assert.deepStrictEqual(sends, []);
        assert.equal(thread.session.status, "ready");
        return;
      }
      thread.session.status =
        preparedStatus === "ready with failed scan" ? "ready" : preparedStatus;
      yield* runReconciliation(input);
      yield* Deferred.await(cleared);
      assert.deepStrictEqual(sends, [
        { threadId: thread.id, continuation: true, interactionMode: "default" },
      ]);
      assert.deepStrictEqual(binding.runtimePayload, {
        activeTurnId: null,
        continueAfterServerUpdate: null,
        continueAfterServerUpdatePrepared: null,
      });
    }),
  );
}

it.effect("settles failed opt-in recovery without retrying the provider turn", () =>
  Effect.gen(function* () {
    const turnId = TurnId.make("turn-failed-recovery");
    const thread = makeThread("thread-failed-recovery", "running", turnId);
    const settled = yield* Deferred.make<void>();
    const sends: ProviderSendTurnInput[] = [];
    const dispatched: OrchestrationCommand[] = [];
    const preparedPayloads: unknown[] = [];
    let binding: ProviderSessionDirectory.ProviderRuntimeBinding = {
      threadId: thread.id,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId,
      status: "running",
      resumeCursor: { threadId: thread.id },
      runtimePayload: { activeTurnId: turnId },
    };
    yield* runReconciliation({
      threads: [thread],
      continueAfterRestart: true,
      providerService: {
        ...makeProviderService(),
        getCapabilities: () =>
          Effect.succeed({ sessionModelSwitch: "in-session", promptlessTurnContinuation: true }),
        sendTurn: (input) =>
          Effect.gen(function* () {
            sends.push(input);
            preparedPayloads.push(binding.runtimePayload);
            return yield* new ProviderSessionNotFoundError({ threadId: input.threadId });
          }),
      },
      directory: {
        getBinding: () => Effect.sync(() => Option.some(binding)),
        upsert: (next) =>
          Effect.sync(() => {
            binding = next;
          }),
        completeTurn: () => Effect.die("unused"),
        recordImportedTranscript: () => Effect.die("unused"),
        getProvider: () => Effect.die("unused"),
        listThreadIds: () => Effect.die("unused"),
        listBindings: () => Effect.succeed([]),
      },
      dispatch: (command) =>
        Effect.gen(function* () {
          dispatched.push(command);
          if (command.type === "thread.session.set" && command.session.status === "error") {
            yield* Deferred.succeed(settled, undefined);
          }
          return { sequence: dispatched.length };
        }),
    });
    yield* Deferred.await(settled);
    assert.equal(sends.length, 1);
    assert.deepStrictEqual(preparedPayloads, [
      {
        activeTurnId: null,
        continueAfterServerUpdate: turnId,
        continueAfterServerUpdatePrepared: true,
      },
    ]);
    assert.deepStrictEqual(
      dispatched.map(
        (command) =>
          command.type === "thread.session.set" && {
            status: command.session.status,
            activeTurnId: command.session.activeTurnId,
          },
      ),
      [
        { status: "starting", activeTurnId: null },
        { status: "error", activeTurnId: null },
      ],
    );
    assert.equal(binding.status, "stopped");
    assert.deepStrictEqual(binding.runtimePayload, {
      activeTurnId: null,
      continueAfterServerUpdate: null,
      continueAfterServerUpdatePrepared: null,
    });
  }),
);

it.effect.each(["reset", "stop", "new-request"])(
  "holds restart continuation for subscription quota; outcome=%s",
  (outcome) =>
    Effect.gen(function* () {
      const original = makeThread("quota-restart", "running", TurnId.make("old-turn"));
      const threads = [original];
      let usagePercent = 95;
      let sends = 0;
      const held = yield* Deferred.make<void>();
      const sent = yield* Deferred.make<void>();
      const cleared = yield* Deferred.make<void>();
      let binding: ProviderSessionDirectory.ProviderRuntimeBinding = {
        threadId: original.id,
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId,
        status: "running",
        resumeCursor: { threadId: original.id },
        runtimePayload: { activeTurnId: "old-turn", continueAfterServerUpdate: "old-turn" },
      };
      yield* runReconciliation({
        threads,
        usagePercent: () => usagePercent,
        providerService: {
          ...makeProviderService(),
          getCapabilities: () => Effect.succeed({ promptlessTurnContinuation: true } as never),
          sendTurn: (input) =>
            Effect.gen(function* () {
              sends++;
              yield* Deferred.succeed(sent, undefined);
              return { threadId: input.threadId, turnId: TurnId.make("new-turn") };
            }),
        },
        directory: {
          getBinding: () => Effect.succeed(Option.some(binding)),
          upsert: (next) =>
            Effect.gen(function* () {
              binding = next;
              if (
                (next.runtimePayload as Record<string, unknown>).continueAfterServerUpdate === null
              )
                yield* Deferred.succeed(cleared, undefined);
            }),
          completeTurn: () => Effect.die("unused"),
          recordImportedTranscript: () => Effect.die("unused"),
          getProvider: () => Effect.die("unused"),
          listThreadIds: () => Effect.die("unused"),
          listBindings: () => Effect.succeed([]),
        },
        dispatch: (command) =>
          Effect.gen(function* () {
            if (command.type === "thread.session.set") {
              threads[0] = { ...original, session: command.session as typeof original.session };
              if (command.session.lastError?.startsWith("Waiting for subscription quota"))
                yield* Deferred.succeed(held, undefined);
            }
            return { sequence: 1 };
          }),
      });
      yield* Deferred.await(held);
      assert.equal(sends, 0);
      assert.equal(
        (binding.runtimePayload as Record<string, unknown>).continueAfterServerUpdatePrepared,
        true,
      );
      usagePercent = 20;
      if (outcome === "stop")
        threads[0] = { ...threads[0]!, session: { ...threads[0]!.session, status: "stopped" } };
      if (outcome === "new-request")
        threads[0] = {
          ...threads[0]!,
          latestTurn: {
            turnId: TurnId.make("other-request"),
            requestedAt: "2026-09-30T00:00:00Z",
          } as never,
        };
      yield* TestClock.adjust("60 seconds");
      if (outcome === "reset") {
        yield* Deferred.await(sent);
        yield* Deferred.await(cleared);
        assert.equal(sends, 1);
      } else {
        yield* Effect.yieldNow;
        assert.equal(sends, 0);
      }
    }),
);

it.effect("continues a restarted turn when usage is unavailable", () =>
  Effect.gen(function* () {
    const original = makeThread("unknown-restart", "running", TurnId.make("old-turn"));
    const threads = [original];
    let reachable = false;
    const probes: number[] = [];
    const held = yield* Deferred.make<void>();
    const sent = yield* Deferred.make<void>();
    let binding: ProviderSessionDirectory.ProviderRuntimeBinding = {
      threadId: original.id,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId,
      status: "running",
      resumeCursor: { threadId: original.id },
      runtimePayload: { activeTurnId: "old-turn", continueAfterServerUpdate: "old-turn" },
    };
    yield* runReconciliation({
      threads,
      // After the restart the account's probe fails, as in a dark wake.
      pool: (source) => [
        reachable
          ? source
          : ({
              ...source,
              status: "warning",
              usageLimits: {
                checkedAt: source.usageLimits!.checkedAt,
                windows: [],
                unavailable: { reason: "probeFailed" },
              },
            } as ServerProvider),
      ],
      refreshInstance: () =>
        Effect.gen(function* () {
          probes.push(DateTime.toEpochMillis(yield* DateTime.now));
          return yield* Effect.never;
        }),
      providerService: {
        ...makeProviderService(),
        getCapabilities: () => Effect.succeed({ promptlessTurnContinuation: true } as never),
        sendTurn: (input) =>
          Deferred.succeed(sent, undefined).pipe(
            Effect.as({ threadId: input.threadId, turnId: TurnId.make("new-turn") }),
          ),
      },
      directory: {
        getBinding: () => Effect.succeed(Option.some(binding)),
        upsert: (next) =>
          Effect.sync(() => {
            binding = next;
          }),
        completeTurn: () => Effect.die("unused"),
        recordImportedTranscript: () => Effect.die("unused"),
        getProvider: () => Effect.die("unused"),
        listThreadIds: () => Effect.die("unused"),
        listBindings: () => Effect.succeed([]),
      },
      dispatch: (command) =>
        Effect.gen(function* () {
          if (command.type === "thread.session.set") {
            threads[0] = { ...original, session: command.session as typeof original.session };
            if (command.session.lastError?.startsWith("Waiting for subscription quota"))
              yield* Deferred.succeed(held, undefined);
          }
          return { sequence: 1 };
        }),
    });
    yield* Deferred.await(sent);
    yield* Effect.yieldNow;
    assert.equal(probes.length, 1);
    assert.isFalse(yield* Deferred.isDone(held));
  }),
);

it.effect.each([
  "compatible",
  "foreign-group",
  "foreign-key",
  "foreign-driver",
  "disallowed",
  "unsupported",
  "exhausted",
  "active",
  "changed-cursor",
  "new-request",
  "lost-response",
] as const)("restart continuation group routing: %s", (outcome) =>
  Effect.gen(function* () {
    const peerId = ProviderInstanceId.make("codex-peer");
    const original = {
      ...makeThread("group-restart", "running", TurnId.make("old-turn")),
      runtimeMode: "full-access" as const,
      title: "Restart",
      worktreePath: null,
    };
    const threads = [original];
    const cursor = { threadId: "exact-native-thread", checkpoint: 7 };
    let binding: ProviderSessionDirectory.ProviderRuntimeBinding = {
      threadId: original.id,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId,
      status: "running",
      resumeCursor: cursor,
      runtimePayload: { activeTurnId: "old-turn", continueAfterServerUpdate: "old-turn" },
    };
    const starts: ProviderSessionStartInput[] = [];
    let sends = 0;
    const settled = yield* Deferred.make<void>();
    const directory: ProviderSessionDirectory.ProviderSessionDirectory["Service"] = {
      getBinding: () => Effect.succeed(Option.some(binding)),
      upsert: (next) =>
        Effect.gen(function* () {
          binding = next;
          if ((next.runtimePayload as Record<string, unknown>).continueAfterServerUpdate === null)
            yield* Deferred.succeed(settled, undefined);
        }),
      completeTurn: () => Effect.die("unused"),
      recordImportedTranscript: () => Effect.die("unused"),
      getProvider: () => Effect.die("unused"),
      listThreadIds: () => Effect.die("unused"),
      listBindings: () => Effect.succeed([]),
    };
    const providerService = {
      ...makeProviderService(),
      getInstanceInfo: (id: ProviderInstanceId) =>
        Effect.succeed({
          instanceId: id,
          enabled: true,
          driverKind: ProviderDriverKind.make(
            id === peerId && outcome === "foreign-driver" ? "claudeAgent" : "codex",
          ),
          continuationIdentity: {
            driverKind: ProviderDriverKind.make("codex"),
            continuationKey: id === peerId && outcome === "foreign-key" ? "foreign" : "shared",
          },
        } as never),
      getCapabilities: (id: ProviderInstanceId) =>
        Effect.succeed({
          promptlessTurnContinuation: !(id === peerId && outcome === "unsupported"),
        } as never),
      startSession: (_id: ThreadId, request: ProviderSessionStartInput) =>
        Effect.gen(function* () {
          starts.push(request);
          if (outcome === "active")
            return yield* new ProviderSessionNotFoundError({ threadId: original.id });
          binding = {
            ...binding,
            providerInstanceId: request.providerInstanceId!,
            resumeCursor:
              outcome === "changed-cursor" ? { threadId: "wrong" } : request.resumeCursor,
          };
          if (outcome === "new-request") {
            threads[0] = {
              ...threads[0]!,
              latestTurn: { turnId: TurnId.make("new-request"), requestedAt: updatedAt } as never,
            };
            yield* Deferred.succeed(settled, undefined);
          }
          return {
            threadId: original.id,
            status: "ready",
            providerInstanceId: request.providerInstanceId,
          } as never;
        }),
      sendTurn: (request: ProviderSendTurnInput) =>
        Effect.gen(function* () {
          sends++;
          assert.equal(request.continuation, true);
          if (outcome === "lost-response")
            return yield* new ProviderSessionNotFoundError({ threadId: original.id });
          return { threadId: original.id, turnId: TurnId.make("continued-turn") };
        }),
    };
    yield* runReconciliation({
      threads,
      providerService,
      directory,
      usagePercent: () => 96,
      ...(outcome === "disallowed" ? { allowedProviderInstanceIds: [providerInstanceId] } : {}),
      pool: (source) => [
        { ...source, continuation: { groupKey: "shared" } } as ServerProvider,
        {
          ...source,
          instanceId: peerId,
          continuation: { groupKey: outcome === "foreign-group" ? "foreign" : "shared" },
          usageLimits: {
            ...source.usageLimits!,
            windows: [
              {
                ...source.usageLimits!.windows[0]!,
                usedPercent: outcome === "exhausted" ? 99 : 10,
              },
            ],
          },
        } as ServerProvider,
      ],
      dispatch: (command) =>
        Effect.gen(function* () {
          if (command.type === "thread.session.set") {
            threads[0] = { ...threads[0]!, session: command.session as typeof original.session };
            if (command.session.lastError) yield* Deferred.succeed(settled, undefined);
          }
          return { sequence: 1 };
        }),
    });
    yield* Deferred.await(settled);
    yield* Effect.yieldNow;
    if (outcome === "compatible" || outcome === "lost-response") {
      assert.equal(sends, 1);
      assert.equal(starts[0]?.providerInstanceId, peerId);
      assert.deepStrictEqual(starts[0]?.resumeCursor, cursor);
      assert.deepStrictEqual(starts[0]?.modelSelection, { instanceId: peerId, model: "model" });
      if (outcome === "compatible") {
        assert.equal(threads[0]?.session.providerInstanceId, peerId);
        // The preference remains A, but a later restart resumes the retained B
        // binding without switching back to the exhausted preference account.
        threads[0] = {
          ...threads[0]!,
          session: {
            ...threads[0]!.session,
            status: "running",
            activeTurnId: TurnId.make("second-turn"),
          },
        };
        binding = {
          ...binding,
          status: "running",
          runtimePayload: { activeTurnId: "second-turn", continueAfterServerUpdate: "second-turn" },
        };
        const secondSent = yield* Deferred.make<void>();
        yield* runReconciliation({
          threads,
          directory,
          providerService: {
            ...providerService,
            sendTurn: (request) =>
              providerService
                .sendTurn(request)
                .pipe(Effect.tap(() => Deferred.succeed(secondSent, undefined))),
          },
          pool: (source) => [
            {
              ...source,
              instanceId: peerId,
              continuation: { groupKey: "shared" },
            } as ServerProvider,
          ],
          dispatch: () => Effect.succeed({ sequence: 1 }),
        });
        yield* Deferred.await(secondSent);
        assert.equal(sends, 2);
        assert.equal(starts.length, 1);
      }
    } else assert.equal(sends, 0);
    if (
      [
        "foreign-group",
        "disallowed",
        "exhausted",
        "foreign-key",
        "foreign-driver",
        "unsupported",
      ].includes(outcome)
    )
      assert.equal(starts.length, 0);
    if (["foreign-group", "disallowed", "exhausted"].includes(outcome)) {
      assert.ok(threads[0]?.session.lastError?.startsWith("Waiting for subscription quota"));
      assert.equal(
        (binding.runtimePayload as Record<string, unknown>).continueAfterServerUpdatePrepared,
        true,
      );
    }
    if (outcome === "lost-response") {
      assert.equal(binding.providerInstanceId, peerId);
      assert.equal(threads[0]?.session.providerInstanceId, peerId);
      yield* runReconciliation({
        threads,
        directory,
        providerService,
        dispatch: () => Effect.succeed({ sequence: 1 }),
      });
      yield* Effect.yieldNow;
      assert.equal(sends, 1);
    }
  }),
);

for (const delivery of [true, false]) {
  it.effect(`records an interrupted ${delivery ? "delivery" : "human"} start after restart`, () => {
    const thread = makeThread("interrupted-start", "starting");
    const recoveryQueries: unknown[][] = [];
    const commands: OrchestrationCommand[] = [];
    return runReconciliation({
      threads: [thread],
      recoveryQueries,
      interruptedStart: {
        messageId: "unadopted",
        commandId: delivery ? "turnless-delivery:task:1" : "human:1",
      },
      directory: makeMergingDirectory(new Map()),
      dispatch: (command) =>
        Effect.sync(() => {
          commands.push(command);
          return { sequence: commands.length };
        }),
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          const failure = commands.find((command) => command.type === "thread.activity.append");
          assert.strictEqual(failure?.type, "thread.activity.append");
          if (failure?.type !== "thread.activity.append") return;
          assert.deepStrictEqual(recoveryQueries, [[thread.id, 42, 42]]);
          assert.strictEqual(failure.commandId, "interrupted-start:unadopted");
          assert.strictEqual(failure.activity.kind, "provider.turn.start.failed");
          assert.deepStrictEqual(failure.activity.payload, {
            requestId: "unadopted",
            detail: "The app quit before this turn started",
            safeToRetry: true,
          });
        }),
      ),
    );
  });
}
it.effect("never fails an interrupted start belonging to a live provider", () => {
  const thread = makeThread("live-start", "starting");
  const commands: OrchestrationCommand[] = [];
  return runReconciliation({
    threads: [thread],
    liveThreadIds: [thread.id],
    interruptedStart: { messageId: "unadopted", commandId: "turnless-delivery:task:1" },
    directory: makeMergingDirectory(new Map()),
    dispatch: (command) =>
      Effect.sync(() => {
        commands.push(command);
        return { sequence: commands.length };
      }),
  }).pipe(Effect.tap(() => Effect.sync(() => assert.strictEqual(commands.length, 0))));
});

it.effect("does not scan archived threads for interrupted starts", () => {
  const thread = makeThread("archived-start", "starting", null, updatedAt);
  const recoveryQueries: unknown[][] = [];
  return runReconciliation({
    threads: [thread],
    recoveryQueries,
    interruptedStart: { messageId: "unadopted", commandId: "turnless-delivery:task:1" },
    directory: makeMergingDirectory(new Map()),
    dispatch: () => Effect.succeed({ sequence: 1 }),
  }).pipe(Effect.tap(() => Effect.sync(() => assert.deepStrictEqual(recoveryQueries, []))));
});
