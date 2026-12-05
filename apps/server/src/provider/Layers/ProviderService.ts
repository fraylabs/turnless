import { getMcpToolListHash } from "../../mcp/McpToolList.ts";
/**
 * ProviderServiceLive - Cross-provider orchestration layer.
 *
 * Routes validated transport/API calls to provider adapters through
 * `ProviderAdapterRegistry` and `ProviderSessionDirectory`, and exposes a
 * unified provider event stream for subscribers.
 *
 * It does not implement provider protocol details (adapter concern).
 *
 * @module ProviderServiceLive
 */
import {
  EventId,
  MessageId,
  ModelSelection,
  NonNegativeInt,
  ProviderInterruptTurnInput,
  ProviderRespondToRequestInput,
  ProviderRespondToUserInputInput,
  RuntimeRequestId,
  ProviderSendTurnInput,
  ProviderSessionStartInput,
  ProviderStopSessionInput,
  ProviderUploadFeedbackInput,
  ThreadId,
  TurnId,
  type ProviderInstanceId,
  type ProviderDriverKind,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type TurnlessToolReadinessCode,
} from "@t3tools/contracts";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { causeErrorTag } from "@t3tools/shared/observability";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { resolveProjectAgentBrowserAccess } from "@t3tools/shared/serverSettings";
import * as DateTime from "effect/DateTime";
import type { CompleteRuntimeTurnInput } from "../../persistence/ProviderSessionRuntime.ts";
import * as Deferred from "effect/Deferred";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import {
  increment,
  providerMetricAttributes,
  providerRuntimeEventsTotal,
  providerSessionsTotal,
  providerTurnDuration,
  providerTurnsTotal,
  providerTurnMetricAttributes,
  withMetrics,
} from "../../observability/Metrics.ts";
import {
  ProviderAdapterRequestError,
  type ProviderAdapterError,
  ProviderValidationError,
  ProviderWorkspaceMissingError,
  TurnlessToolUnavailableError,
} from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import * as ProviderAdapterRegistry from "../Services/ProviderAdapterRegistry.ts";
import * as ProviderService from "../Services/ProviderService.ts";
import * as ProviderSessionDirectory from "../Services/ProviderSessionDirectory.ts";
import { type EventNdjsonLogger } from "./EventNdjsonLogger.ts";
import * as ProviderEventLoggers from "./ProviderEventLoggers.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import * as McpProviderSession from "../../mcp/McpProviderSession.ts";
import { registerComputerUseSecretProvider } from "../../mcp/toolkits/board/computerUse.ts";
import { registerComputerUsePurposeConfigPath } from "../../coordination/BoatMacSiteBlock.ts";
import { createComputerUseActAsSecretProvider } from "../../mcp/toolkits/board/computerUseActAsSecretProvider.ts";
import { readComputerUsePurposeConfig } from "../../mcp/toolkits/board/computerUsePurposeConfig.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  prepareSkillRole,
  readRoleGuidanceShown,
  roleGuidanceForTurn,
  roleGuidanceShown,
} from "../skillRoleDelivery.ts";
import { providerConversation } from "../providerConversation.ts";
import * as ProjectionSnapshotQuery from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { isNewChat } from "../../board/ConversationKind.ts";
const isModelSelection = Schema.is(ModelSelection);

/** How long a manual context compaction may run before ProviderService gives up on it. */
const COMPACTION_COMPLETION_TIMEOUT = "10 minutes";

interface PendingCompaction {
  readonly completion: Deferred.Deferred<string>;
  readonly native: boolean;
  readonly providerInstanceId: ProviderInstanceId;
  readonly requestId: MessageId | undefined;
  readonly earlyEvents: ProviderRuntimeEvent[];
  compactedEventObserved: boolean;
  expectedTurnId: TurnId | undefined;
}

/**
 * Hook for tests that want to override the canonical event logger pulled
 * from `ProviderEventLoggers`. Production wiring leaves this undefined and
 * reads the logger off the tag.
 */
export interface ProviderServiceLiveOptions {
  readonly canonicalEventLogger?: EventNdjsonLogger;
  /**
   * Overrides MCP credential issuance. The real issuer reads a module-global
   * registry that only a running MCP server installs, which makes the
   * agent-browser-access gate unobservable from a unit test; this seam lets a
   * test see whether a credential was requested at all.
   */
  readonly issueMcpCredential?: typeof McpSessionRegistry.issueActiveMcpCredential;
  /** Same seam as `issueMcpCredential`, for observing the deny path's revoke. */
  readonly revokeMcpCredential?: typeof McpSessionRegistry.revokeActiveMcpThread;
}

interface TurnAnalyticsMetadata {
  readonly requestId: number;
  readonly provider: ProviderDriverKind;
  readonly startedAtMs: number;
  readonly mixedModels: boolean;
  readonly model?: string;
  readonly effort?: string;
  readonly interactionMode?: string;
  readonly runtimeMode?: string;
}

interface ActiveTurnAnalytics {
  readonly metadata: TurnAnalyticsMetadata;
  readonly requestAssociated: boolean;
}

interface DeferredTurnAnalyticsCompletion {
  readonly completionKey: string;
  readonly completedAtMs: number;
  readonly terminalProperties: Readonly<Record<string, unknown>>;
}

interface TurnAnalyticsSessionState {
  readonly pendingByRequestId: Map<number, TurnAnalyticsMetadata>;
  readonly activeByTurnId: Map<string, ActiveTurnAnalytics>;
  readonly deferredCompletionsByTurnId: Map<string, DeferredTurnAnalyticsCompletion>;
}

interface TurnAnalyticsState {
  readonly sessions: Map<string, TurnAnalyticsSessionState>;
  readonly completedKeys: Set<string>;
  readonly completedOrder: Array<string>;
}

const MAX_COMPLETED_TURN_ANALYTICS_KEYS = 512;
const MAX_ACTIVE_TURN_ANALYTICS_PER_SESSION = 8;

function setActiveTurnAnalytics(
  session: TurnAnalyticsSessionState,
  turnId: string,
  active: ActiveTurnAnalytics,
): void {
  session.activeByTurnId.set(turnId, active);
  while (session.activeByTurnId.size > MAX_ACTIVE_TURN_ANALYTICS_PER_SESSION) {
    const oldestTurnId = session.activeByTurnId.keys().next().value;
    if (oldestTurnId === undefined) return;
    session.activeByTurnId.delete(oldestTurnId);
  }
}

function turnAnalyticsSessionKey(instanceId: ProviderInstanceId, threadId: ThreadId): string {
  return `${String(instanceId)}\u0000${String(threadId)}`;
}

function turnAnalyticsCompletionKey(
  instanceId: ProviderInstanceId,
  threadId: ThreadId,
  turnId: string,
): string {
  return `${turnAnalyticsSessionKey(instanceId, threadId)}\u0000${turnId}`;
}

function turnEffort(modelSelection: ProviderSendTurnInput["modelSelection"]): string | undefined {
  return (
    getModelSelectionStringOptionValue(modelSelection, "reasoningEffort") ??
    getModelSelectionStringOptionValue(modelSelection, "effort")
  );
}

type ProviderServiceMethod<Name extends keyof ProviderService.ProviderService["Service"]> =
  ProviderService.ProviderService["Service"][Name];

const ProviderRollbackConversationInput = Schema.Struct({
  threadId: ThreadId,
  numTurns: NonNegativeInt,
});

function omitResumeCursor<T extends { readonly resumeCursor?: unknown }>(
  input: T,
): Omit<T, "resumeCursor"> {
  const { resumeCursor: _resumeCursor, ...rest } = input;
  return rest;
}

function toValidationError(
  operation: string,
  issue: string,
  cause?: unknown,
): ProviderValidationError {
  return new ProviderValidationError({
    operation,
    issue,
    ...(cause !== undefined ? { cause } : {}),
  });
}

const decodeInputOrValidationError = <S extends Schema.Top>(input: {
  readonly operation: string;
  readonly schema: S;
  readonly payload: unknown;
}) => {
  const decodeProviderRequestInput = Schema.decodeUnknownEffect(input.schema);
  return decodeProviderRequestInput(input.payload).pipe(
    Effect.mapError(
      (schemaError) =>
        new ProviderValidationError({
          operation: input.operation,
          issue: SchemaIssue.makeFormatterDefault()(schemaError.issue),
          cause: schemaError,
        }),
    ),
  );
};

function toRuntimeStatus(session: ProviderSession): "starting" | "running" | "stopped" | "error" {
  switch (session.status) {
    case "connecting":
      return "starting";
    case "error":
      return "error";
    case "closed":
      return "stopped";
    case "ready":
    case "running":
    default:
      return "running";
  }
}

function toRuntimePayloadFromSession(
  session: ProviderSession,
  extra?: {
    readonly modelSelection?: unknown;
    readonly continueAfterServerUpdate?: TurnId;
    readonly lastRuntimeEvent?: string;
    readonly lastRuntimeEventAt?: string;
  },
): Record<string, unknown> {
  return {
    cwd: session.cwd ?? null,
    model: session.model ?? null,
    activeTurnId: session.activeTurnId ?? null,
    lastError: session.lastError ?? null,
    ...(extra?.continueAfterServerUpdate !== undefined
      ? { continueAfterServerUpdate: extra.continueAfterServerUpdate }
      : {}),
    ...(extra?.modelSelection !== undefined ? { modelSelection: extra.modelSelection } : {}),
    ...(extra?.lastRuntimeEvent !== undefined ? { lastRuntimeEvent: extra.lastRuntimeEvent } : {}),
    ...(extra?.lastRuntimeEventAt !== undefined
      ? { lastRuntimeEventAt: extra.lastRuntimeEventAt }
      : {}),
  };
}

function readPersistedModelSelection(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
): ModelSelection | undefined {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return undefined;
  }
  const raw = "modelSelection" in runtimePayload ? runtimePayload.modelSelection : undefined;
  return isModelSelection(raw) ? raw : undefined;
}

function readPersistedCwd(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
): string | undefined {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return undefined;
  }
  const rawCwd = "cwd" in runtimePayload ? runtimePayload.cwd : undefined;
  if (typeof rawCwd !== "string") return undefined;
  const trimmed = rawCwd.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const dieOnMissingBindingInstanceId = (
  operation: string,
  payload: {
    readonly providerInstanceId?: ProviderInstanceId | undefined;
    readonly provider?: ProviderDriverKind | undefined;
  },
): ProviderInstanceId => {
  if (payload.providerInstanceId !== undefined) {
    return payload.providerInstanceId;
  }
  throw new Error(
    payload.provider
      ? `${operation}: provider instance id is required for provider '${payload.provider}'.`
      : `${operation}: provider instance id is required.`,
  );
};

const correlateRuntimeEventWithInstance = (
  source: {
    readonly instanceId: ProviderInstanceId;
    readonly provider: ProviderDriverKind;
  },
  event: ProviderRuntimeEvent,
): ProviderRuntimeEvent => {
  if (event.provider !== source.provider) {
    throw new Error(
      `ProviderService.streamEvents: provider instance '${source.instanceId}' is backed by driver '${source.provider}' but emitted driver '${event.provider}'.`,
    );
  }
  if (event.providerInstanceId !== undefined && event.providerInstanceId !== source.instanceId) {
    throw new Error(
      `ProviderService.streamEvents: provider instance '${source.instanceId}' emitted event for instance '${event.providerInstanceId}'.`,
    );
  }
  return { ...event, providerInstanceId: source.instanceId };
};

const makeProviderService = Effect.fn("makeProviderService")(function* (
  options?: ProviderServiceLiveOptions,
) {
  const analytics = yield* Effect.service(AnalyticsService.AnalyticsService);
  const serverConfig = yield* ServerConfig.ServerConfig;
  registerComputerUsePurposeConfigPath(`${serverConfig.stateDir}/computer-use.json`);
  if (serverConfig.actasCustody?.url && serverConfig.actasCustody.token) {
    const computerUseConfig = readComputerUsePurposeConfig(serverConfig.stateDir);
    registerComputerUseSecretProvider(createComputerUseActAsSecretProvider({
      custodyUrl: serverConfig.actasCustody.url,
      custodyToken: serverConfig.actasCustody.token,
      privateHandleLedgerPath: `${serverConfig.stateDir}/computer-use/private-handles.enc`,
      ...(computerUseConfig.config ? { purposeConfig: computerUseConfig.config } : {}),
      ...(computerUseConfig.error ? { purposeConfigError: computerUseConfig.error } : {}),
    }));
  }
  const eventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
  // Options-provided logger wins (test overrides); otherwise we take whatever
  // the `ProviderEventLoggers` tag exposes — `undefined` means "no canonical
  // log writer is attached", which downstream code already handles as a
  // no-op.
  const canonicalEventLogger = options?.canonicalEventLogger ?? eventLoggers.canonical;

  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistry;
  const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const projectionQuery = yield* Effect.serviceOption(
    ProjectionSnapshotQuery.ProjectionSnapshotQuery,
  );
  const issueMcpCredential =
    options?.issueMcpCredential ?? McpSessionRegistry.issueActiveMcpCredential;
  const revokeMcpCredential =
    options?.revokeMcpCredential ?? McpSessionRegistry.revokeActiveMcpThread;
  const fileSystem = yield* FileSystem.FileSystem;
  const skillPath = yield* Path.Path;
  const runtimeEventPubSub = yield* PubSub.unbounded<ProviderRuntimeEvent>();
  const pendingCompactions = new Map<ThreadId, PendingCompaction>();
  // Sends are already serialized per thread. Keep early terminal receipts only
  // for the lifetime of the send, including its final persistence write.
  const sendingTerminalEvents = new Map<ThreadId, CompleteRuntimeTurnInput[]>();
  const timedOutNativeCompactions = new Set<ThreadId>();
  const threadOperationLocks = new Map<
    ThreadId,
    { readonly semaphore: Semaphore.Semaphore; users: number }
  >();
  const withThreadOperationLock = <A, E, R>(
    threadId: ThreadId,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const existing = threadOperationLocks.get(threadId);
        if (existing !== undefined) {
          existing.users += 1;
          return existing.semaphore;
        }
        const semaphore = Semaphore.makeUnsafe(1);
        threadOperationLocks.set(threadId, { semaphore, users: 1 });
        return semaphore;
      }),
      (semaphore) => semaphore.withPermits(1)(effect),
      (semaphore) =>
        Effect.sync(() => {
          const current = threadOperationLocks.get(threadId);
          if (current?.semaphore !== semaphore) return;
          current.users -= 1;
          if (current.users === 0) threadOperationLocks.delete(threadId);
        }),
    );
  const settleCompaction = (threadId: ThreadId, pending: PendingCompaction, terminal: string) =>
    Effect.gen(function* () {
      if (pendingCompactions.get(threadId) !== pending) return false;
      pendingCompactions.delete(threadId);
      yield* Deferred.succeed(pending.completion, terminal);
      return true;
    });
  const turnAnalytics = yield* Ref.make<TurnAnalyticsState>({
    sessions: new Map(),
    completedKeys: new Set(),
    completedOrder: [],
  });
  let turnAnalyticsRequestId = 0;
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const finishTurnAnalytics = (
    state: TurnAnalyticsState,
    input: {
      readonly sessionKey: string;
      readonly turnId: string;
      readonly completion: DeferredTurnAnalyticsCompletion;
    },
  ): Readonly<Record<string, unknown>> | undefined => {
    if (state.completedKeys.has(input.completion.completionKey)) return undefined;
    state.completedKeys.add(input.completion.completionKey);
    state.completedOrder.push(input.completion.completionKey);
    while (state.completedOrder.length > MAX_COMPLETED_TURN_ANALYTICS_KEYS) {
      const expired = state.completedOrder.shift();
      if (expired) state.completedKeys.delete(expired);
    }

    const session = state.sessions.get(input.sessionKey);
    const metadata = session?.activeByTurnId.get(input.turnId)?.metadata;
    session?.activeByTurnId.delete(input.turnId);
    session?.deferredCompletionsByTurnId.delete(input.turnId);
    if (
      session &&
      session.activeByTurnId.size === 0 &&
      session.pendingByRequestId.size === 0 &&
      session.deferredCompletionsByTurnId.size === 0
    ) {
      state.sessions.delete(input.sessionKey);
    }

    return {
      ...input.completion.terminalProperties,
      ...(metadata?.model ? { model: metadata.model } : {}),
      ...(metadata?.effort ? { effort: metadata.effort } : {}),
      ...(metadata?.interactionMode ? { interactionMode: metadata.interactionMode } : {}),
      ...(metadata?.runtimeMode ? { runtimeMode: metadata.runtimeMode } : {}),
      ...(metadata ? { mixedModels: metadata.mixedModels } : {}),
      ...(metadata
        ? { durationMs: Math.max(0, input.completion.completedAtMs - metadata.startedAtMs) }
        : {}),
    };
  };

  const recordCompletedTurnProperties = (
    properties: ReadonlyArray<Readonly<Record<string, unknown>>>,
  ) =>
    Effect.forEach(properties, (entry) => analytics.record("provider.turn.completed", entry), {
      discard: true,
    });

  const clearTurnAnalyticsSession = (providerInstanceId: ProviderInstanceId, threadId: ThreadId) =>
    Effect.gen(function* () {
      const properties = yield* Ref.modify(turnAnalytics, (state) => {
        const sessionKey = turnAnalyticsSessionKey(providerInstanceId, threadId);
        const session = state.sessions.get(sessionKey);
        const completed: Array<Readonly<Record<string, unknown>>> = [];
        if (session) {
          for (const [turnId, completion] of session.deferredCompletionsByTurnId) {
            const entry = finishTurnAnalytics(state, { sessionKey, turnId, completion });
            if (entry) completed.push(entry);
          }
        }
        state.sessions.delete(sessionKey);
        return [completed, state] as const;
      });
      yield* recordCompletedTurnProperties(properties);
    });

  const beginTurnAnalytics = Effect.fn("beginTurnAnalytics")(function* (input: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly provider: ProviderDriverKind;
    readonly threadId: ThreadId;
    readonly modelSelection: ProviderSendTurnInput["modelSelection"];
    readonly interactionMode: ProviderSendTurnInput["interactionMode"];
    readonly runtimeMode: string | undefined;
  }) {
    const startedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
    turnAnalyticsRequestId += 1;
    const requestId = turnAnalyticsRequestId;
    const effort = turnEffort(input.modelSelection);
    return yield* Ref.modify(turnAnalytics, (state) => {
      const key = turnAnalyticsSessionKey(input.providerInstanceId, input.threadId);
      const session = state.sessions.get(key) ?? {
        pendingByRequestId: new Map(),
        activeByTurnId: new Map(),
        deferredCompletionsByTurnId: new Map(),
      };
      const metadata: TurnAnalyticsMetadata = {
        provider: input.provider,
        startedAtMs,
        mixedModels: false,
        requestId,
        ...(input.modelSelection?.model ? { model: input.modelSelection.model } : {}),
        ...(effort ? { effort } : {}),
        ...(input.interactionMode ? { interactionMode: input.interactionMode } : {}),
        ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}),
      };
      session.pendingByRequestId.set(requestId, metadata);
      state.sessions.set(key, session);
      return [metadata, state] as const;
    });
  });

  const clearPendingTurnAnalytics = (input: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly threadId: ThreadId;
    readonly requestId: number;
  }) =>
    Effect.gen(function* () {
      const properties = yield* Ref.modify(turnAnalytics, (state) => {
        const sessionKey = turnAnalyticsSessionKey(input.providerInstanceId, input.threadId);
        const session = state.sessions.get(sessionKey);
        if (!session)
          return [[] as ReadonlyArray<Readonly<Record<string, unknown>>>, state] as const;
        session.pendingByRequestId.delete(input.requestId);
        const completed: Array<Readonly<Record<string, unknown>>> = [];
        if (session.pendingByRequestId.size === 0) {
          for (const [turnId, completion] of session.deferredCompletionsByTurnId) {
            const entry = finishTurnAnalytics(state, { sessionKey, turnId, completion });
            if (entry) completed.push(entry);
          }
        }
        if (
          session.activeByTurnId.size === 0 &&
          session.pendingByRequestId.size === 0 &&
          session.deferredCompletionsByTurnId.size === 0
        ) {
          state.sessions.delete(sessionKey);
        }
        return [completed, state] as const;
      });
      yield* recordCompletedTurnProperties(properties);
    });

  const associateTurnAnalytics = (input: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly threadId: ThreadId;
    readonly turnId: string;
    readonly metadata: TurnAnalyticsMetadata;
  }) =>
    Effect.gen(function* () {
      const properties = yield* Ref.modify(turnAnalytics, (state) => {
        const completionKey = turnAnalyticsCompletionKey(
          input.providerInstanceId,
          input.threadId,
          input.turnId,
        );
        const sessionKey = turnAnalyticsSessionKey(input.providerInstanceId, input.threadId);
        const session = state.sessions.get(sessionKey);
        if (!session || state.completedKeys.has(completionKey)) {
          if (session) {
            session.pendingByRequestId.delete(input.metadata.requestId);
            if (
              session.activeByTurnId.size === 0 &&
              session.pendingByRequestId.size === 0 &&
              session.deferredCompletionsByTurnId.size === 0
            ) {
              state.sessions.delete(sessionKey);
            }
          }
          return [[] as ReadonlyArray<Readonly<Record<string, unknown>>>, state] as const;
        }
        const existing = session.activeByTurnId.get(input.turnId);
        const existingMetadata = existing?.metadata;
        const base = existing?.requestAssociated ? existing.metadata : input.metadata;
        setActiveTurnAnalytics(session, input.turnId, {
          requestAssociated: true,
          metadata: {
            ...base,
            ...(existingMetadata?.model
              ? { model: existingMetadata.model }
              : input.metadata.model
                ? { model: input.metadata.model }
                : {}),
            ...(existingMetadata?.effort
              ? { effort: existingMetadata.effort }
              : input.metadata.effort
                ? { effort: input.metadata.effort }
                : {}),
            ...(base?.interactionMode
              ? {}
              : input.metadata.interactionMode
                ? { interactionMode: input.metadata.interactionMode }
                : {}),
            ...(base?.runtimeMode
              ? {}
              : input.metadata.runtimeMode
                ? { runtimeMode: input.metadata.runtimeMode }
                : {}),
            mixedModels: existingMetadata?.mixedModels ?? input.metadata.mixedModels,
          },
        });
        session.pendingByRequestId.delete(input.metadata.requestId);
        const completion = session.deferredCompletionsByTurnId.get(input.turnId);
        const completed = completion
          ? finishTurnAnalytics(state, {
              sessionKey,
              turnId: input.turnId,
              completion,
            })
          : undefined;
        return [completed ? [completed] : [], state] as const;
      });
      yield* recordCompletedTurnProperties(properties);
    });

  const observeTurnStartedForAnalytics = Effect.fn("observeTurnStartedForAnalytics")(function* (
    source: { readonly instanceId: ProviderInstanceId; readonly provider: ProviderDriverKind },
    event: Extract<ProviderRuntimeEvent, { readonly type: "turn.started" }>,
  ) {
    if (!event.turnId) return;
    const observedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
    yield* Ref.update(turnAnalytics, (state) => {
      const completionKey = turnAnalyticsCompletionKey(
        source.instanceId,
        event.threadId,
        String(event.turnId),
      );
      if (state.completedKeys.has(completionKey)) return state;
      const sessionKey = turnAnalyticsSessionKey(source.instanceId, event.threadId);
      const session = state.sessions.get(sessionKey) ?? {
        pendingByRequestId: new Map(),
        activeByTurnId: new Map(),
        deferredCompletionsByTurnId: new Map(),
      };
      // A start never binds send metadata on its own. Claude can start a
      // synthetic turn for leftover agent output while sendTurn is still
      // preparing the real turn, so only the adapter's sendTurn response
      // links a request to its turn. Completions that land before that
      // response wait in deferredCompletionsByTurnId.
      const current = session.activeByTurnId.get(String(event.turnId));
      const metadata: TurnAnalyticsMetadata = {
        ...(current?.metadata ?? {
          requestId: ++turnAnalyticsRequestId,
          provider: source.provider,
          startedAtMs: observedAtMs,
          mixedModels: false,
        }),
        ...(event.payload.model ? { model: event.payload.model } : {}),
        ...(event.payload.effort ? { effort: event.payload.effort } : {}),
      };
      setActiveTurnAnalytics(session, String(event.turnId), {
        metadata,
        requestAssociated: current?.requestAssociated ?? false,
      });
      state.sessions.set(sessionKey, session);
      return state;
    });
  });

  const observeModelReroutedForAnalytics = (
    source: { readonly instanceId: ProviderInstanceId },
    event: Extract<ProviderRuntimeEvent, { readonly type: "model.rerouted" }>,
  ) =>
    Ref.update(turnAnalytics, (state) => {
      const session = state.sessions.get(
        turnAnalyticsSessionKey(source.instanceId, event.threadId),
      );
      if (!session) return state;
      if (event.turnId) {
        const current = session.activeByTurnId.get(String(event.turnId));
        if (current) {
          session.activeByTurnId.set(String(event.turnId), {
            ...current,
            metadata: { ...current.metadata, mixedModels: true },
          });
        }
      } else {
        for (const [turnId, current] of session.activeByTurnId) {
          session.activeByTurnId.set(turnId, {
            ...current,
            metadata: { ...current.metadata, mixedModels: true },
          });
        }
      }
      return state;
    });

  const recordTurnCompletedAnalytics = Effect.fn("recordTurnCompletedAnalytics")(function* (
    source: { readonly instanceId: ProviderInstanceId; readonly provider: ProviderDriverKind },
    event: Extract<ProviderRuntimeEvent, { readonly type: "turn.completed" | "turn.aborted" }>,
  ) {
    if (!event.turnId) return;
    const completedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
    const tokenUsage = event.payload.tokenUsage;
    const completion: DeferredTurnAnalyticsCompletion = {
      completionKey: turnAnalyticsCompletionKey(
        source.instanceId,
        event.threadId,
        String(event.turnId),
      ),
      completedAtMs,
      terminalProperties: {
        provider: source.provider,
        terminalStatus:
          event.type === "turn.completed"
            ? event.payload.state
            : event.payload.reason.toLowerCase().includes("interrupt")
              ? "interrupted"
              : "cancelled",
        usageStatus: tokenUsage?.usageStatus ?? "unavailable",
        usageScope: tokenUsage?.usageScope ?? "main_agent",
        ...(tokenUsage ? { hasSubagents: tokenUsage.hasSubagents } : {}),
        ...(tokenUsage?.inputTokens !== undefined ? { inputTokens: tokenUsage.inputTokens } : {}),
        ...(tokenUsage?.cachedInputTokens !== undefined
          ? { cachedInputTokens: tokenUsage.cachedInputTokens }
          : {}),
        ...(tokenUsage?.cacheCreationTokens !== undefined
          ? { cacheCreationTokens: tokenUsage.cacheCreationTokens }
          : {}),
        ...(tokenUsage?.outputTokens !== undefined
          ? { outputTokens: tokenUsage.outputTokens }
          : {}),
        ...(tokenUsage?.reasoningTokens !== undefined
          ? { reasoningTokens: tokenUsage.reasoningTokens }
          : {}),
      },
    };
    const properties = yield* Ref.modify(turnAnalytics, (state) => {
      if (state.completedKeys.has(completion.completionKey)) {
        return [[] as ReadonlyArray<Readonly<Record<string, unknown>>>, state] as const;
      }
      const turnId = String(event.turnId);
      const sessionKey = turnAnalyticsSessionKey(source.instanceId, event.threadId);
      const session = state.sessions.get(sessionKey);
      if (session?.deferredCompletionsByTurnId.has(turnId)) {
        return [[] as ReadonlyArray<Readonly<Record<string, unknown>>>, state] as const;
      }
      const active = session?.activeByTurnId.get(turnId);
      const needsAssociation =
        (session?.pendingByRequestId.size ?? 0) > 0 && active?.requestAssociated !== true;
      if (!session || !needsAssociation) {
        const completed = finishTurnAnalytics(state, { sessionKey, turnId, completion });
        return [completed ? [completed] : [], state] as const;
      }

      session.deferredCompletionsByTurnId.set(turnId, completion);
      const completed: Array<Readonly<Record<string, unknown>>> = [];
      while (session.deferredCompletionsByTurnId.size > MAX_ACTIVE_TURN_ANALYTICS_PER_SESSION) {
        const oldest = session.deferredCompletionsByTurnId.entries().next().value;
        if (!oldest) break;
        const [oldestTurnId, oldestCompletion] = oldest;
        const entry = finishTurnAnalytics(state, {
          sessionKey,
          turnId: oldestTurnId,
          completion: oldestCompletion,
        });
        if (entry) completed.push(entry);
      }
      return [completed, state] as const;
    });
    yield* recordCompletedTurnProperties(properties);
  });
  // Board access is always attached. Unreadable browser settings deny only preview,
  // and the HTTP middleware enforces the current preference on live credentials.
  const agentBrowserAccessEnabled = Effect.fn("ProviderService.agentBrowserAccessEnabled")(
    function* (threadId: ThreadId) {
      const settings = yield* serverSettings.getSettings;
      if (Object.keys(settings.projectAgentBrowserAccessOverrides).length === 0) {
        return settings.enableAgentBrowserAccess;
      }
      // Provider-only runtimes may omit orchestration. An unresolved project
      // must not bypass an explicit browser override.
      if (Option.isNone(projectionQuery)) return false;
      const thread = yield* projectionQuery.value.getThreadShellById(threadId);
      if (Option.isNone(thread)) return false;
      return resolveProjectAgentBrowserAccess(settings, thread.value.projectId);
    },
    Effect.catch((cause) =>
      Effect.logWarning(
        "Could not read server settings; withholding agent browser access for this session.",
        { cause },
      ).pipe(Effect.as(false)),
    ),
  );

  const verifiedTurnlessTools = new Map<
    ThreadId,
    {
      readonly attachment: McpProviderSession.McpProviderSessionConfig;
      readonly adapter: ProviderAdapterShape<ProviderAdapterError>;
      readonly sessionCreatedAt: string;
    }
  >();
  const toolProofEpochs = new Map<ThreadId, number>();
  const invalidateTurnlessToolProof = (threadId: ThreadId) => {
    verifiedTurnlessTools.delete(threadId);
    toolProofEpochs.set(threadId, (toolProofEpochs.get(threadId) ?? 0) + 1);
  };

  const prepareMcpSession = (threadId: ThreadId, providerInstanceId: ProviderInstanceId) =>
    Effect.gen(function* () {
      invalidateTurnlessToolProof(threadId);
      const previewEnabled = yield* agentBrowserAccessEnabled(threadId);
      const credential = yield* issueMcpCredential({
        threadId,
        providerInstanceId,
        previewEnabled,
        // A chat made after kinds landed reaches no vault.
        ...(serverConfig.actasCustody?.vaultUrl &&
        serverConfig.actasCustody.token &&
        !isNewChat(threadId) ? {
          actasVault: { url: serverConfig.actasCustody.vaultUrl, brokerToken: serverConfig.actasCustody.token },
        } : {}),
      });
      if (credential) {
        yield* Effect.sync(() =>
          McpSessionRegistry.storeMcpProviderSession(credential.config, serverConfig.actasCustody),
        );
      }
      return credential;
    });
  const clearMcpSession = (threadId: ThreadId) =>
    McpSessionRegistry.revokeActiveMcpThread(threadId).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          invalidateTurnlessToolProof(threadId);
          McpProviderSession.clearMcpProviderSession(threadId);
        }),
      ),
    );

  // A compacted conversation's summary may or may not keep the role guidance it got,
  // so its next turn gives the role again, or NO_SKILL_ROLE once it is removed.
  const markRoleGuidanceCompacted = (threadId: ThreadId) =>
    directory.getBinding(threadId).pipe(
      Effect.flatMap((binding) => {
        const shown = Option.isSome(binding)
          ? readRoleGuidanceShown(binding.value.runtimePayload)
          : undefined;
        return Option.isSome(binding) && shown
          ? directory.upsert({
              threadId,
              provider: binding.value.provider,
              runtimePayload: { roleGuidance: { ...shown, compacted: true } },
            })
          : Effect.void;
      }),
      Effect.catch((error) =>
        Effect.logWarning("Could not record a compaction for the role guidance", error),
      ),
    );

  const publishRuntimeEvent = (event: ProviderRuntimeEvent): Effect.Effect<void> =>
    (isCompactedEvent(event) ? markRoleGuidanceCompacted(event.threadId) : Effect.void).pipe(
      Effect.as(event),
      Effect.tap((canonicalEvent) =>
        canonicalEventLogger
          ? canonicalEventLogger.write(canonicalEvent, canonicalEvent.threadId)
          : Effect.void,
      ),
      Effect.flatMap((canonicalEvent) => PubSub.publish(runtimeEventPubSub, canonicalEvent)),
      Effect.asVoid,
    );

  const isCompactedEvent = (
    event: ProviderRuntimeEvent,
  ): event is Extract<ProviderRuntimeEvent, { readonly type: "thread.state.changed" }> =>
    event.type === "thread.state.changed" && event.payload.state === "compacted";
  const withCompactionRequestId = (
    event: ProviderRuntimeEvent,
    pending: PendingCompaction,
  ): ProviderRuntimeEvent =>
    pending.requestId === undefined
      ? event
      : {
          ...event,
          requestId: RuntimeRequestId.make(String(pending.requestId)),
        };
  const compactionTerminal = (event: ProviderRuntimeEvent): string | null =>
    event.type === "turn.completed"
      ? event.payload.state
      : event.type === "runtime.error" || event.type === "turn.aborted"
        ? event.type
        : null;
  const processFallbackCompactionEvent = (
    pending: PendingCompaction,
    event: ProviderRuntimeEvent,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (pendingCompactions.get(event.threadId) !== pending) {
        yield* publishRuntimeEvent(event);
        return;
      }
      const matchesTurn = event.turnId !== undefined && event.turnId === pending.expectedTurnId;
      if (matchesTurn && isCompactedEvent(event)) {
        pending.compactedEventObserved = true;
        yield* publishRuntimeEvent(withCompactionRequestId(event, pending));
        return;
      }
      yield* publishRuntimeEvent(event);
      const terminal = compactionTerminal(event);
      if (!matchesTurn || terminal === null) return;
      const settled = yield* settleCompaction(event.threadId, pending, terminal);
      if (!settled || terminal !== "completed" || pending.compactedEventObserved) return;
      const compactedEvent = {
        ...event,
        eventId: EventId.make(`${event.eventId}:context-compaction`),
        type: "thread.state.changed",
        payload: {
          state: "compacted",
          detail: { source: "provider-native-command" },
        },
        ...(pending.requestId !== undefined
          ? { requestId: RuntimeRequestId.make(String(pending.requestId)) }
          : {}),
      } satisfies ProviderRuntimeEvent;
      yield* increment(providerRuntimeEventsTotal, {
        provider: compactedEvent.provider,
        eventType: compactedEvent.type,
      });
      yield* publishRuntimeEvent(compactedEvent);
    });

  const requireBindingInstanceId = (
    operation: string,
    payload: {
      readonly providerInstanceId?: ProviderInstanceId | undefined;
      readonly provider?: ProviderDriverKind | undefined;
    },
  ): Effect.Effect<ProviderInstanceId, ProviderValidationError> =>
    payload.providerInstanceId !== undefined
      ? Effect.succeed(payload.providerInstanceId)
      : Effect.fail(
          toValidationError(
            operation,
            payload.provider
              ? `Provider instance id is required for provider '${payload.provider}'.`
              : "Provider instance id is required.",
          ),
        );

  const upsertSessionBinding = (
    session: ProviderSession,
    threadId: ThreadId,
    extra?: {
      readonly modelSelection?: unknown;
      readonly continueAfterServerUpdate?: TurnId;
      readonly lastRuntimeEvent?: string;
      readonly lastRuntimeEventAt?: string;
    },
  ) =>
    Effect.gen(function* () {
      const providerInstanceId = yield* requireBindingInstanceId(
        "ProviderService.upsertSessionBinding",
        session,
      );
      yield* directory.upsert({
        threadId,
        provider: session.provider,
        providerInstanceId,
        runtimeMode: session.runtimeMode,
        status: toRuntimeStatus(session),
        ...(session.resumeCursor !== undefined ? { resumeCursor: session.resumeCursor } : {}),
        runtimePayload: {
          ...toRuntimePayloadFromSession(session, extra),
          mcpToolListHash:
            McpProviderSession.readMcpProviderSession(threadId)?.toolListHash ?? null,
        },
      });
    });

  const processRuntimeEvent = (
    source: {
      readonly instanceId: ProviderInstanceId;
      readonly provider: ProviderDriverKind;
    },
    event: ProviderRuntimeEvent,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const canonicalEvent = yield* Effect.sync(() =>
        correlateRuntimeEventWithInstance(source, event),
      );
      if (
        canonicalEvent.type === "runtime.error" ||
        canonicalEvent.type === "session.exited" ||
        (canonicalEvent.type === "session.state.changed" &&
          canonicalEvent.payload.state === "error") ||
        (canonicalEvent.type === "turn.completed" && canonicalEvent.payload.state === "failed")
      )
        invalidateTurnlessToolProof(canonicalEvent.threadId);
      yield* increment(providerRuntimeEventsTotal, {
        provider: canonicalEvent.provider,
        eventType: canonicalEvent.type,
      });
      if (canonicalEvent.type === "turn.started") {
        yield* observeTurnStartedForAnalytics(source, canonicalEvent);
      } else if (canonicalEvent.type === "model.rerouted") {
        yield* observeModelReroutedForAnalytics(source, canonicalEvent);
      } else if (
        canonicalEvent.type === "turn.completed" ||
        canonicalEvent.type === "turn.aborted"
      ) {
        if (canonicalEvent.turnId !== undefined) {
          const completion = {
            threadId: canonicalEvent.threadId,
            providerInstanceId: source.instanceId,
            turnId: String(canonicalEvent.turnId),
            eventType: canonicalEvent.type,
            createdAt: canonicalEvent.createdAt,
          };
          sendingTerminalEvents.get(canonicalEvent.threadId)?.push(completion);
          yield* directory.completeTurn(completion).pipe(Effect.catch(Effect.logError));
        }
        yield* recordTurnCompletedAnalytics(source, canonicalEvent);
      } else if (canonicalEvent.type === "session.exited") {
        yield* clearTurnAnalyticsSession(source.instanceId, canonicalEvent.threadId);
      }
      if (
        isCompactedEvent(canonicalEvent) &&
        timedOutNativeCompactions.delete(canonicalEvent.threadId)
      ) {
        yield* publishRuntimeEvent(canonicalEvent);
        return;
      }
      const pendingCompaction = pendingCompactions.get(canonicalEvent.threadId);
      if (!pendingCompaction) {
        yield* publishRuntimeEvent(canonicalEvent);
        return;
      }
      if (pendingCompaction.providerInstanceId !== source.instanceId) {
        yield* publishRuntimeEvent(canonicalEvent);
        return;
      }
      if (pendingCompaction.native) {
        const compacted = isCompactedEvent(canonicalEvent);
        const terminal = compacted ? "completed" : compactionTerminal(canonicalEvent);
        yield* publishRuntimeEvent(
          compacted ? withCompactionRequestId(canonicalEvent, pendingCompaction) : canonicalEvent,
        );
        if (terminal !== null)
          yield* settleCompaction(canonicalEvent.threadId, pendingCompaction, terminal);
        return;
      }
      if (
        pendingCompaction.expectedTurnId === undefined &&
        canonicalEvent.turnId !== undefined &&
        (isCompactedEvent(canonicalEvent) || compactionTerminal(canonicalEvent) !== null)
      ) {
        pendingCompaction.earlyEvents.push(canonicalEvent);
        return;
      }
      yield* processFallbackCompactionEvent(pendingCompaction, canonicalEvent);
    });

  // `subscribedAdapters` is our source-of-truth for "which instance adapters
  // are currently wired into the runtime event bus". It both tracks the set
  // of live subscriptions (so `reconcileInstanceSubscriptions` can diff and
  // fork only the *new* or *rebuilt* ones) and serves as the dynamic adapter
  // list consumed by `stopStaleSessionsForThread`, `listSessions`, and
  // `runStopAll` — replacing the pre-Slice-D startup snapshot so hot-added
  // instances become visible to those call sites as soon as settings edits
  // land.
  const subscribedAdapters = yield* Ref.make(
    new Map<ProviderInstanceId, ProviderAdapterShape<ProviderAdapterError>>(),
  );

  const getAdapterEntries = Ref.get(subscribedAdapters).pipe(
    Effect.map((map) => Array.from(map.entries())),
  );

  // Rebuild the map of id → adapter from the registry and fork a new event
  // subscription for every instance that is either brand new or whose adapter
  // identity changed (indicating the underlying `ProviderInstance` was torn
  // down and rebuilt by `ProviderInstanceRegistry.reconcile`). Orphaned
  // fibers for removed/replaced instances exit on their own because their
  // adapter's `streamEvents` source terminates when the old scope closes.
  const reconcileInstanceSubscriptions = Effect.gen(function* () {
    const previous = yield* Ref.get(subscribedAdapters);
    const currentIds = yield* registry.listInstances();
    const next = new Map<ProviderInstanceId, ProviderAdapterShape<ProviderAdapterError>>();
    for (const id of currentIds) {
      const adapterOption = yield* registry
        .getByInstance(id)
        .pipe(Effect.tapError(Effect.logWarning), Effect.option);
      if (Option.isNone(adapterOption)) continue;
      const adapter = adapterOption.value;
      next.set(id, adapter);
      if (previous.get(id) !== adapter) {
        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          processRuntimeEvent(
            {
              instanceId: id,
              provider: adapter.provider,
            },
            event,
          ),
        ).pipe(Effect.forkScoped);
      }
    }
    yield* Ref.set(subscribedAdapters, next);
  });

  const instanceChanges = yield* registry.subscribeChanges;
  yield* reconcileInstanceSubscriptions;
  yield* Stream.runForEach(
    Stream.fromSubscription(instanceChanges),
    () => reconcileInstanceSubscriptions,
  ).pipe(Effect.forkScoped);

  const recoverSessionForThread = Effect.fn("recoverSessionForThread")(function* (input: {
    readonly binding: ProviderSessionDirectory.ProviderRuntimeBinding;
    readonly operation: string;
  }) {
    const bindingInstanceId = yield* requireBindingInstanceId(input.operation, input.binding);
    yield* Effect.annotateCurrentSpan({
      "provider.operation": "recover-session",
      "provider.kind": input.binding.provider,
      "provider.instance_id": bindingInstanceId,
      "provider.thread_id": input.binding.threadId,
    });
    return yield* Effect.gen(function* () {
      const adapter = yield* registry.getByInstance(bindingInstanceId);
      const hasResumeCursor =
        input.binding.resumeCursor !== null && input.binding.resumeCursor !== undefined;
      const hasActiveSession = yield* adapter.hasSession(input.binding.threadId);
      if (hasActiveSession) {
        const activeSessions = yield* adapter.listSessions();
        const existing = activeSessions.find(
          (session) => session.threadId === input.binding.threadId,
        );
        if (existing) {
          yield* upsertSessionBinding(
            { ...existing, providerInstanceId: bindingInstanceId },
            input.binding.threadId,
          );
          yield* analytics.record("provider.session.recovered", {
            provider: existing.provider,
            strategy: "adopt-existing",
            hasResumeCursor: existing.resumeCursor !== undefined,
          });
          return { adapter, session: existing } as const;
        }
      }

      if (!hasResumeCursor) {
        return yield* toValidationError(
          input.operation,
          `Cannot recover thread '${input.binding.threadId}' because no provider resume state is persisted.`,
        );
      }

      const persistedCwd = readPersistedCwd(input.binding.runtimePayload);
      const persistedModelSelection = readPersistedModelSelection(input.binding.runtimePayload);

      yield* prepareMcpSession(input.binding.threadId, bindingInstanceId);
      const resumed = yield* adapter
        .startSession({
          threadId: input.binding.threadId,
          provider: input.binding.provider,
          providerInstanceId: bindingInstanceId,
          ...(persistedCwd ? { cwd: persistedCwd } : {}),
          ...(persistedModelSelection ? { modelSelection: persistedModelSelection } : {}),
          ...(hasResumeCursor ? { resumeCursor: input.binding.resumeCursor } : {}),
          runtimeMode: input.binding.runtimeMode ?? "full-access",
        })
        .pipe(Effect.onError(() => clearMcpSession(input.binding.threadId)));
      if (resumed.provider !== adapter.provider) {
        yield* clearMcpSession(input.binding.threadId);
        return yield* toValidationError(
          input.operation,
          `Adapter/provider mismatch while recovering thread '${input.binding.threadId}'. Expected '${adapter.provider}', received '${resumed.provider}'.`,
        );
      }

      yield* upsertSessionBinding(
        { ...resumed, providerInstanceId: bindingInstanceId },
        input.binding.threadId,
      );
      yield* analytics.record("provider.session.recovered", {
        provider: resumed.provider,
        strategy: "resume-thread",
        hasResumeCursor: resumed.resumeCursor !== undefined,
      });
      return { adapter, session: resumed } as const;
    }).pipe(
      withMetrics({
        counter: providerSessionsTotal,
        attributes: providerMetricAttributes(input.binding.provider, {
          operation: "recover",
        }),
      }),
    );
  });

  const resolveRoutableSession = Effect.fn("resolveRoutableSession")(function* (input: {
    readonly threadId: ThreadId;
    readonly operation: string;
    readonly allowRecovery: boolean;
  }) {
    const bindingOption = yield* directory.getBinding(input.threadId);
    const binding = Option.getOrUndefined(bindingOption);
    if (!binding) {
      return yield* toValidationError(
        input.operation,
        `Cannot route thread '${input.threadId}' because no persisted provider binding exists.`,
      );
    }
    const instanceId = yield* requireBindingInstanceId(input.operation, binding);
    const adapter = yield* registry.getByInstance(instanceId);

    const hasRequestedSession = yield* adapter.hasSession(input.threadId);
    if (hasRequestedSession) {
      return {
        adapter,
        instanceId,
        threadId: input.threadId,
        runtimeMode: binding.runtimeMode,
        isActive: true,
      } as const;
    }

    if (!input.allowRecovery) {
      return {
        adapter,
        instanceId,
        threadId: input.threadId,
        runtimeMode: binding.runtimeMode,
        isActive: false,
      } as const;
    }

    const recovered = yield* recoverSessionForThread({
      binding,
      operation: input.operation,
    });
    return {
      adapter: recovered.adapter,
      instanceId,
      threadId: input.threadId,
      runtimeMode: recovered.session.runtimeMode,
      isActive: true,
    } as const;
  });

  const stopStaleSessionsForThread = Effect.fn("stopStaleSessionsForThread")(function* (input: {
    readonly threadId: ThreadId;
    readonly currentInstanceId: ProviderInstanceId;
  }) {
    const currentAdapters = yield* getAdapterEntries;
    yield* Effect.forEach(
      currentAdapters,
      ([instanceId, adapter]) =>
        instanceId === input.currentInstanceId
          ? Effect.void
          : Effect.gen(function* () {
              const hasSession = yield* adapter.hasSession(input.threadId);
              if (!hasSession) {
                return;
              }

              yield* adapter.stopSession(input.threadId).pipe(
                Effect.tap(() =>
                  analytics.record("provider.session.stopped", {
                    provider: adapter.provider,
                  }),
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("provider.session.stop-stale-failed", {
                    threadId: input.threadId,
                    provider: adapter.provider,
                    cause,
                  }),
                ),
              );
            }),
      { discard: true },
    );
  });

  const startSession: ProviderServiceMethod<"startSession"> = Effect.fn("startSession")(
    function* (threadId, rawInput) {
      const parsed = yield* decodeInputOrValidationError({
        operation: "ProviderService.startSession",
        schema: ProviderSessionStartInput,
        payload: rawInput,
      });

      const resolvedInstanceId = yield* requireBindingInstanceId(
        "ProviderService.startSession",
        parsed,
      );
      let metricProvider = parsed.provider ?? String(resolvedInstanceId);
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "start-session",
        "provider.instance_id": resolvedInstanceId,
        "provider.thread_id": threadId,
        "provider.runtime_mode": parsed.runtimeMode,
      });
      return yield* Effect.gen(function* () {
        const instanceInfo = yield* registry.getInstanceInfo(resolvedInstanceId);
        const resolvedProvider = instanceInfo.driverKind;
        metricProvider = resolvedProvider;
        if (parsed.provider !== undefined && parsed.provider !== resolvedProvider) {
          return yield* toValidationError(
            "ProviderService.startSession",
            `Provider instance '${resolvedInstanceId}' belongs to driver '${resolvedProvider}', not '${parsed.provider}'.`,
          );
        }
        const input = {
          ...parsed,
          threadId,
          provider: resolvedProvider,
        };
        if (!instanceInfo.enabled) {
          return yield* toValidationError(
            "ProviderService.startSession",
            `Provider instance '${resolvedInstanceId}' is disabled in Turnless settings.`,
          );
        }
        const persistedBinding = Option.getOrUndefined(yield* directory.getBinding(threadId));
        let canReusePersistedResumeCursor =
          persistedBinding?.providerInstanceId === resolvedInstanceId;
        // A thread moved to another provider or an account with separate resume
        // state can't resume the old conversation, and a binding to a removed
        // account can't block a turn: all of these start fresh.
        let dropRequestedResumeCursor =
          persistedBinding !== undefined && persistedBinding.provider !== resolvedProvider;
        if (
          persistedBinding?.provider === resolvedProvider &&
          persistedBinding.providerInstanceId !== resolvedInstanceId &&
          (input.resumeCursor != null || persistedBinding.resumeCursor != null)
        ) {
          const previousInstanceId = yield* requireBindingInstanceId(
            "ProviderService.startSession",
            persistedBinding,
          );
          const previousInfo = Option.getOrUndefined(
            yield* registry.getInstanceInfo(previousInstanceId).pipe(Effect.option),
          );
          if (
            previousInfo === undefined ||
            previousInfo.continuationIdentity.continuationKey !==
              instanceInfo.continuationIdentity.continuationKey
          ) {
            dropRequestedResumeCursor = true;
          } else {
            canReusePersistedResumeCursor = true;
          }
        }
        const effectiveResumeCursor = dropRequestedResumeCursor
          ? undefined
          : (input.resumeCursor ??
            (canReusePersistedResumeCursor ? persistedBinding?.resumeCursor : undefined));
        const effectiveCwd =
          input.cwd ??
          (persistedBinding?.providerInstanceId === resolvedInstanceId
            ? readPersistedCwd(persistedBinding.runtimePayload)
            : undefined);
        yield* Effect.annotateCurrentSpan({
          "provider.kind": resolvedProvider,
          "provider.resume_cursor.source":
            input.resumeCursor !== undefined
              ? "request"
              : effectiveResumeCursor !== undefined && canReusePersistedResumeCursor
                ? "persisted"
                : "none",
          "provider.resume_cursor.present": effectiveResumeCursor !== undefined,
          "provider.cwd.source":
            input.cwd !== undefined
              ? "request"
              : effectiveCwd !== undefined &&
                  persistedBinding?.providerInstanceId === resolvedInstanceId
                ? "persisted"
                : "none",
          "provider.cwd.effective": effectiveCwd ?? "",
        });
        if (effectiveCwd !== undefined) {
          // Fail fast with an actionable error when the workspace folder is
          // gone (e.g. moved, deleted, or replaced by a plain file).
          // Otherwise every adapter surfaces this as a misleading "failed to
          // spawn <binary>" process error. Stat failures other than "missing"
          // fall through to the adapter.
          const workspaceIsDirectory = yield* fileSystem.stat(effectiveCwd).pipe(
            Effect.map((workspaceStat) => workspaceStat.type === "Directory"),
            Effect.catch((statError) => Effect.succeed(statError.reason._tag !== "NotFound")),
          );
          if (!workspaceIsDirectory) {
            return yield* new ProviderWorkspaceMissingError({ threadId, cwd: effectiveCwd });
          }
        }
        const adapter = yield* registry.getByInstance(resolvedInstanceId);
        // A compatible account switch resumes the same native conversation.
        // Release its old writer before the replacement tries to acquire it.
        if (
          canReusePersistedResumeCursor &&
          effectiveResumeCursor != null &&
          persistedBinding?.providerInstanceId !== undefined &&
          persistedBinding.providerInstanceId !== resolvedInstanceId
        ) {
          const previousAdapter = yield* registry.getByInstance(
            persistedBinding.providerInstanceId,
          );
          const previousSessions = yield* previousAdapter.listSessions();
          const previousSession = previousSessions.find((session) => session.threadId === threadId);
          if (previousSession !== undefined) {
            if (
              previousSession.status === "running" ||
              previousSession.status === "connecting" ||
              previousSession.activeTurnId !== undefined
            ) {
              return yield* toValidationError(
                "ProviderService.startSession",
                `Thread '${threadId}' still has active work on its previous provider instance.`,
              );
            }
            yield* previousAdapter.stopSession(threadId);
            if (yield* previousAdapter.hasSession(threadId)) {
              return yield* toValidationError(
                "ProviderService.startSession",
                `Thread '${threadId}' still has a writer on its previous provider instance.`,
              );
            }
          }
        }
        yield* clearTurnAnalyticsSession(resolvedInstanceId, threadId);
        yield* prepareMcpSession(threadId, resolvedInstanceId);
        const session = yield* adapter
          .startSession({
            ...omitResumeCursor(input),
            providerInstanceId: resolvedInstanceId,
            ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
            ...(effectiveResumeCursor !== undefined ? { resumeCursor: effectiveResumeCursor } : {}),
          })
          .pipe(Effect.onError(() => clearMcpSession(threadId)));

        if (session.provider !== adapter.provider) {
          yield* clearMcpSession(threadId);
          return yield* toValidationError(
            "ProviderService.startSession",
            `Adapter/provider mismatch: requested '${adapter.provider}', received '${session.provider}'.`,
          );
        }
        const sessionWithInstance = {
          ...session,
          providerInstanceId: resolvedInstanceId,
        };

        yield* stopStaleSessionsForThread({
          threadId,
          currentInstanceId: resolvedInstanceId,
        });
        yield* upsertSessionBinding(sessionWithInstance, threadId, {
          modelSelection: input.modelSelection,
        });
        yield* analytics.record("provider.session.started", {
          provider: sessionWithInstance.provider,
          runtimeMode: input.runtimeMode,
          hasResumeCursor: sessionWithInstance.resumeCursor !== undefined,
          hasCwd: typeof effectiveCwd === "string" && effectiveCwd.trim().length > 0,
          hasModel:
            typeof input.modelSelection?.model === "string" &&
            input.modelSelection.model.trim().length > 0,
        });
        timedOutNativeCompactions.delete(threadId);

        // Changing runtime mode restarts the session, so the transition is only
        // observable here, by diffing against the mode the previous session for
        // this thread was bound to. Recording it separately is what makes the
        // "started supervised, switched to full access" funnel answerable.
        const previousRuntimeMode = persistedBinding?.runtimeMode;
        if (previousRuntimeMode !== undefined && previousRuntimeMode !== input.runtimeMode) {
          yield* analytics.record("provider.runtime_mode.changed", {
            provider: sessionWithInstance.provider,
            from: previousRuntimeMode,
            to: input.runtimeMode,
          });
        }

        return sessionWithInstance;
      }).pipe(
        withMetrics({
          counter: providerSessionsTotal,
          attributes: () =>
            providerMetricAttributes(metricProvider, {
              operation: "start",
            }),
        }),
        (effect) => withThreadOperationLock(threadId, effect),
      );
    },
  );

  const sendTurn: ProviderServiceMethod<"sendTurn"> = Effect.fn("sendTurn")(
    function* (rawInput, sendOptions) {
      const parsed = yield* decodeInputOrValidationError({
        operation: "ProviderService.sendTurn",
        schema: ProviderSendTurnInput,
        payload: rawInput,
      });

      const attachments = parsed.attachments ?? [];
      if (!parsed.input && attachments.length === 0 && parsed.continuation !== true) {
        return yield* toValidationError(
          "ProviderService.sendTurn",
          "Either input text or at least one attachment is required",
        );
      }

      const inputTextWithCitations =
        parsed.input === undefined ? undefined : expandAssistantCitationsForProvider(parsed.input);
      if (inputTextWithCitations !== parsed.input) {
        yield* decodeInputOrValidationError({
          operation: "ProviderService.sendTurn",
          schema: ProviderSendTurnInput.fields.input,
          payload: inputTextWithCitations,
        });
      }

      // Every attachment gets an on-disk path in the prompt so the model's tools
      // can dereference the actual file. All attachments then go to the adapter,
      // and each adapter decides what its provider ingests natively: OpenCode
      // sends generic files as file parts, the others send images only and rely
      // on the path line for everything else. Unresolvable ids are skipped here
      // and surface as adapter errors when the file is read.
      const attachmentPathLines = attachments.flatMap((attachment) => {
        const attachmentPath = resolveAttachmentPath({
          attachmentsDir: serverConfig.attachmentsDir,
          attachment,
        });
        return attachmentPath === null
          ? []
          : [`[Attached ${attachment.type} "${attachment.name}" is saved at: ${attachmentPath}]`];
      });
      const inputTextWithAttachmentPaths =
        attachmentPathLines.length === 0
          ? inputTextWithCitations
          : [inputTextWithCitations, attachmentPathLines.join("\n")]
              .filter((part): part is string => typeof part === "string" && part.length > 0)
              .join("\n\n");

      const input = {
        ...parsed,
        ...(inputTextWithAttachmentPaths !== undefined
          ? { input: inputTextWithAttachmentPaths }
          : {}),
      };
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "send-turn",
        "provider.thread_id": input.threadId,
        "provider.interaction_mode": input.interactionMode,
        "provider.attachment_count": attachments.length,
      });
      let metricProvider = "unknown";
      let metricModel = input.modelSelection?.model;
      return yield* Effect.gen(function* () {
        let routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.sendTurn",
          allowRecovery: false,
        });
        if (
          input.continuation === true &&
          !input.input &&
          attachments.length === 0 &&
          routed.adapter.capabilities.promptlessTurnContinuation !== true
        ) {
          return yield* toValidationError(
            "ProviderService.sendTurn",
            `Provider '${routed.adapter.provider}' requires an explicit continuation prompt`,
          );
        }
        const attachment = McpProviderSession.readMcpProviderSession(input.threadId);
        if (
          routed.isActive &&
          attachment?.toolListHash !== undefined &&
          attachment.toolListHash !== getMcpToolListHash()
        ) {
          const sessions = yield* routed.adapter.listSessions();
          const session = sessions.find((entry) => entry.threadId === input.threadId);
          // A steer must never restart an in-flight turn. The first idle send
          // reloads the provider while preserving its native conversation.
          if (
            session &&
            !session.activeTurnId &&
            session.status !== "running" &&
            session.status !== "connecting"
          ) {
            yield* routed.adapter.stopSession(input.threadId);
            yield* clearMcpSession(input.threadId);
            const binding = yield* directory.getBinding(input.threadId);
            const selection =
              input.modelSelection ??
              (Option.isSome(binding)
                ? readPersistedModelSelection(binding.value.runtimePayload)
                : undefined);
            yield* startSession(input.threadId, {
              threadId: input.threadId,
              provider: routed.adapter.provider,
              providerInstanceId: routed.instanceId,
              runtimeMode: session.runtimeMode,
              ...(session.cwd ? { cwd: session.cwd } : {}),
              ...(session.resumeCursor !== undefined ? { resumeCursor: session.resumeCursor } : {}),
              ...(selection ? { modelSelection: selection } : {}),
            });
            routed = yield* resolveRoutableSession({
              threadId: input.threadId,
              operation: "ProviderService.sendTurn",
              allowRecovery: true,
            });
          }
        }
        if (!routed.isActive) {
          routed = yield* resolveRoutableSession({
            threadId: input.threadId,
            operation: "ProviderService.sendTurn",
            allowRecovery: true,
          });
        }
        sendingTerminalEvents.set(input.threadId, []);
        metricProvider = routed.adapter.provider;
        metricModel = input.modelSelection?.model;
        yield* Effect.annotateCurrentSpan({
          "provider.kind": routed.adapter.provider,
          "provider.instance_id": routed.instanceId,
          ...(input.modelSelection?.model ? { "provider.model": input.modelSelection.model } : {}),
        });
        // A turn is the clearest sign a session is still alive. The MCP
        // credential is minted once at session start and reaches the agent
        // through an environment variable its process reads only at spawn.
        // Rotating it in place would mean passing the raw token in a new MCP
        // config, so we keep the existing token valid instead: sessions that go
        // a long time between browser tool calls used to lose the toolkit.
        yield* McpSessionRegistry.touchActiveMcpThread(input.threadId);
        const analyticsModelSelection =
          input.modelSelection?.instanceId === routed.instanceId ? input.modelSelection : undefined;
        const { turn, roleGuidance } = yield* Effect.acquireUseRelease(
          beginTurnAnalytics({
            providerInstanceId: routed.instanceId,
            provider: routed.adapter.provider,
            threadId: input.threadId,
            modelSelection: analyticsModelSelection,
            interactionMode: input.interactionMode,
            runtimeMode: routed.runtimeMode,
          }),
          (turnMetadata) =>
            Effect.gen(function* () {
              const roleContext =
                input.continuation === true
                  ? undefined
                  : yield* serverSettings.getSettings.pipe(
                      Effect.flatMap((settings) =>
                        prepareSkillRole({
                          inventory: settings.skillInventory,
                          threadId: input.threadId,
                          provider: routed.adapter.provider,
                          attachmentsDir: serverConfig.attachmentsDir,
                        }),
                      ),
                      Effect.provideService(FileSystem.FileSystem, fileSystem),
                      Effect.provideService(Path.Path, skillPath),
                      Effect.mapError((error) =>
                        toValidationError(
                          "ProviderService.sendTurn",
                          `Could not prepare selected skill role: ${String(error)}`,
                        ),
                      ),
                    );
              if (sendOptions?.requiresTurnlessTool === true)
                yield* requireTurnlessToolReady(input.threadId, routed.instanceId, routed.adapter);
              const conversation = providerConversation(
                (yield* routed.adapter.listSessions()).find(
                  (session) => session.threadId === input.threadId,
                )?.resumeCursor,
              );
              const binding = yield* directory.getBinding(input.threadId);
              const guidance =
                input.continuation === true
                  ? undefined
                  : roleGuidanceForTurn(
                      roleContext,
                      conversation,
                      Option.isSome(binding)
                        ? readRoleGuidanceShown(binding.value.runtimePayload)
                        : undefined,
                    );
              const turn = yield* routed.adapter
                .sendTurn(
                  guidance
                    ? { ...input, input: [input.input, guidance].filter(Boolean).join("\n\n") }
                    : input,
                )
                .pipe(
                  Effect.withSpan("ProviderService.dispatchTurn", {
                    attributes: {
                      "provider.thread_id": input.threadId,
                      "provider.instance_id": routed.instanceId,
                      "provider.kind": routed.adapter.provider,
                    },
                  }),
                );
              yield* associateTurnAnalytics({
                providerInstanceId: routed.instanceId,
                threadId: input.threadId,
                turnId: String(turn.turnId),
                metadata: turnMetadata,
              });
              return {
                turn,
                roleGuidance:
                  guidance && conversation !== null
                    ? roleGuidanceShown(conversation, guidance)
                    : undefined,
              };
            }),
          (turnMetadata) =>
            clearPendingTurnAnalytics({
              providerInstanceId: routed.instanceId,
              threadId: input.threadId,
              requestId: turnMetadata.requestId,
            }),
        );
        yield* directory.upsert({
          threadId: input.threadId,
          provider: routed.adapter.provider,
          providerInstanceId: routed.instanceId,
          status: "running",
          ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
          runtimePayload: {
            ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
            activeTurnId: turn.turnId,
            // Admission and marker consumption must survive the same restart.
            continueAfterServerUpdate: null,
            continueAfterServerUpdatePrepared: null,
            lastRuntimeEvent: "provider.sendTurn",
            lastRuntimeEventAt: yield* nowIso,
            ...(roleGuidance ? { roleGuidance } : {}),
          },
        });
        // A terminal event can precede the adapter response. Reapply its exact
        // compare-and-clear after send persistence so that write cannot revive it.
        for (const completion of sendingTerminalEvents.get(input.threadId) ?? []) {
          yield* directory.completeTurn(completion);
        }
        yield* analytics.record("provider.turn.sent", {
          provider: routed.adapter.provider,
          model: input.modelSelection?.model,
          interactionMode: input.interactionMode,
          // Session-start events alone skew runtime mode toward users who toggle
          // often, since every toggle restarts the session. Recording it per turn
          // gives a usage-weighted view and lets it cross with interactionMode.
          runtimeMode: routed.runtimeMode,
          attachmentCount: attachments.length,
          hasInput: typeof input.input === "string" && input.input.trim().length > 0,
        });
        return turn;
      }).pipe(
        withMetrics({
          counter: providerTurnsTotal,
          timer: providerTurnDuration,
          attributes: () =>
            providerTurnMetricAttributes({
              provider: metricProvider,
              model: metricModel,
              extra: {
                operation: "send",
              },
            }),
        }),
        Effect.ensuring(Effect.sync(() => sendingTerminalEvents.delete(input.threadId))),
        Effect.onError(() => Effect.sync(() => invalidateTurnlessToolProof(input.threadId))),
        (effect) => withThreadOperationLock(input.threadId, effect),
      );
    },
  );

  const compactThread: ProviderServiceMethod<"compactThread"> = Effect.fn("compactThread")(
    function* (threadId, modelSelection, requestId) {
      const routed = yield* resolveRoutableSession({
        threadId,
        operation: "ProviderService.compactThread",
        allowRecovery: true,
      });
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "compact-thread",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": threadId,
      });
      yield* McpSessionRegistry.touchActiveMcpThread(threadId);
      const compaction = routed.adapter.compaction;
      if (compaction === undefined) {
        return yield* toValidationError(
          "ProviderService.compactThread",
          `Provider '${routed.adapter.provider}' does not support context compaction.`,
        );
      }
      const completion = yield* Deferred.make<string>();
      const pending: PendingCompaction = {
        completion,
        native: compaction.type === "native",
        providerInstanceId: routed.instanceId,
        requestId,
        earlyEvents: [],
        compactedEventObserved: false,
        expectedTurnId: undefined,
      };
      if (compaction.type === "native" && timedOutNativeCompactions.has(threadId)) {
        return yield* new ProviderAdapterRequestError({
          provider: routed.adapter.provider,
          method: "thread/compact",
          detail:
            "The previous context compaction may still be running. Restart the provider session before retrying.",
        });
      }
      const claimed = yield* Effect.sync(() => {
        if (pendingCompactions.has(threadId)) return false;
        pendingCompactions.set(threadId, pending);
        return true;
      });
      if (!claimed) {
        return yield* new ProviderAdapterRequestError({
          provider: routed.adapter.provider,
          method: "thread/compact",
          detail: "Context compaction is already in progress.",
        });
      }
      const clearPending = Effect.sync(() => {
        if (pendingCompactions.get(threadId) === pending) {
          pendingCompactions.delete(threadId);
        }
      });
      const awaitNativeCompaction = (start: Effect.Effect<void, ProviderAdapterError>) =>
        start.pipe(
          Effect.andThen(Deferred.await(completion)),
          Effect.timeout(COMPACTION_COMPLETION_TIMEOUT),
          Effect.catchTag("TimeoutError", (cause) =>
            Effect.sync(() => {
              timedOutNativeCompactions.add(threadId);
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  new ProviderAdapterRequestError({
                    provider: routed.adapter.provider,
                    method: "thread/compact",
                    detail: `Provider did not report completed context compaction within ${COMPACTION_COMPLETION_TIMEOUT}.`,
                    cause,
                  }),
                ),
              ),
            ),
          ),
        );
      const awaitFallbackCompaction = Deferred.await(completion).pipe(
        Effect.timeout(COMPACTION_COMPLETION_TIMEOUT),
        Effect.mapError(
          (cause) =>
            new ProviderAdapterRequestError({
              provider: routed.adapter.provider,
              method: "turn/start",
              detail: `Provider did not finish context compaction within ${COMPACTION_COMPLETION_TIMEOUT}.`,
              cause,
            }),
        ),
      );
      const terminal = yield* (
        compaction.type === "native"
          ? awaitNativeCompaction(compaction.start(routed.threadId, modelSelection))
          : Effect.gen(function* () {
              const turn = yield* sendTurn({
                threadId,
                input: compaction.command,
                ...(modelSelection !== undefined ? { modelSelection } : {}),
              }).pipe(
                Effect.onError(() =>
                  Effect.forEach(pending.earlyEvents.splice(0), publishRuntimeEvent, {
                    discard: true,
                  }),
                ),
              );
              pending.expectedTurnId = turn.turnId;
              const earlyEvents = pending.earlyEvents.splice(0);
              for (const earlyEvent of earlyEvents) {
                yield* processFallbackCompactionEvent(pending, earlyEvent);
              }
              return yield* awaitFallbackCompaction;
            })
      ).pipe(Effect.ensuring(clearPending));
      if (terminal !== "completed") {
        return yield* new ProviderAdapterRequestError({
          provider: routed.adapter.provider,
          method: compaction.type === "native" ? "thread/compact" : "turn/start",
          detail: `Context compaction ended with ${terminal}.`,
        });
      }
      yield* analytics.record("provider.thread.compacted", {
        provider: routed.adapter.provider,
      });
    },
  );

  const interruptTurn: ProviderServiceMethod<"interruptTurn"> = Effect.fn("interruptTurn")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.interruptTurn",
        schema: ProviderInterruptTurnInput,
        payload: rawInput,
      });
      let metricProvider = "unknown";
      return yield* Effect.gen(function* () {
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.interruptTurn",
          allowRecovery: true,
        });
        metricProvider = routed.adapter.provider;
        yield* Effect.annotateCurrentSpan({
          "provider.operation": "interrupt-turn",
          "provider.kind": routed.adapter.provider,
          "provider.thread_id": input.threadId,
          "provider.turn_id": input.turnId,
        });
        yield* routed.adapter.interruptTurn(routed.threadId, input.turnId);
        yield* analytics.record("provider.turn.interrupted", {
          provider: routed.adapter.provider,
        });
      }).pipe(
        withMetrics({
          counter: providerTurnsTotal,
          outcomeAttributes: () =>
            providerMetricAttributes(metricProvider, {
              operation: "interrupt",
            }),
        }),
      );
    },
  );

  const respondToRequest: ProviderServiceMethod<"respondToRequest"> = Effect.fn("respondToRequest")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.respondToRequest",
        schema: ProviderRespondToRequestInput,
        payload: rawInput,
      });
      let metricProvider = "unknown";
      return yield* Effect.gen(function* () {
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.respondToRequest",
          allowRecovery: true,
        });
        metricProvider = routed.adapter.provider;
        yield* Effect.annotateCurrentSpan({
          "provider.operation": "respond-to-request",
          "provider.kind": routed.adapter.provider,
          "provider.thread_id": input.threadId,
          "provider.request_id": input.requestId,
        });
        yield* routed.adapter.respondToRequest(routed.threadId, input.requestId, input.decision);
        yield* analytics.record("provider.request.responded", {
          provider: routed.adapter.provider,
          decision: input.decision,
        });
      }).pipe(
        withMetrics({
          counter: providerTurnsTotal,
          outcomeAttributes: () =>
            providerMetricAttributes(metricProvider, {
              operation: "approval-response",
            }),
        }),
      );
    },
  );

  const respondToUserInput: ProviderServiceMethod<"respondToUserInput"> = Effect.fn(
    "respondToUserInput",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.respondToUserInput",
      schema: ProviderRespondToUserInputInput,
      payload: rawInput,
    });
    let metricProvider = "unknown";
    return yield* Effect.gen(function* () {
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.respondToUserInput",
        allowRecovery: true,
      });
      metricProvider = routed.adapter.provider;
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "respond-to-user-input",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
        "provider.request_id": input.requestId,
      });
      yield* routed.adapter.respondToUserInput(routed.threadId, input.requestId, input.answers);
    }).pipe(
      withMetrics({
        counter: providerTurnsTotal,
        outcomeAttributes: () =>
          providerMetricAttributes(metricProvider, {
            operation: "user-input-response",
          }),
      }),
    );
  });

  const stopSession: ProviderServiceMethod<"stopSession"> = Effect.fn("stopSession")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.stopSession",
        schema: ProviderStopSessionInput,
        payload: rawInput,
      });
      let metricProvider = "unknown";
      return yield* Effect.gen(function* () {
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.stopSession",
          allowRecovery: false,
        });
        metricProvider = routed.adapter.provider;
        yield* Effect.annotateCurrentSpan({
          "provider.operation": "stop-session",
          "provider.kind": routed.adapter.provider,
          "provider.thread_id": input.threadId,
        });
        if (routed.isActive) {
          yield* routed.adapter.stopSession(routed.threadId);
        }
        const pendingCompaction = pendingCompactions.get(input.threadId);
        if (pendingCompaction !== undefined) {
          yield* settleCompaction(input.threadId, pendingCompaction, "turn.aborted");
        }
        timedOutNativeCompactions.delete(input.threadId);
        yield* clearTurnAnalyticsSession(routed.instanceId, input.threadId);
        yield* clearMcpSession(input.threadId);
        yield* directory.upsert({
          threadId: input.threadId,
          provider: routed.adapter.provider,
          providerInstanceId: routed.instanceId,
          status: "stopped",
          runtimePayload: {
            activeTurnId: null,
            continueAfterServerUpdate: null,
            continueAfterServerUpdatePrepared: null,
          },
        });
        yield* analytics.record("provider.session.stopped", {
          provider: routed.adapter.provider,
        });
      }).pipe(
        withMetrics({
          counter: providerSessionsTotal,
          outcomeAttributes: () =>
            providerMetricAttributes(metricProvider, {
              operation: "stop",
            }),
        }),
      );
    },
  );

  const listSessions: ProviderServiceMethod<"listSessions"> = Effect.fn("listSessions")(
    function* () {
      const currentAdapters = yield* getAdapterEntries;
      const sessionsByProvider = yield* Effect.forEach(currentAdapters, ([instanceId, adapter]) =>
        adapter.listSessions().pipe(
          Effect.map((sessions) =>
            sessions.map((session) => ({
              ...session,
              providerInstanceId: instanceId,
            })),
          ),
        ),
      );
      const activeSessions = sessionsByProvider.flatMap((sessions) => sessions);
      // Only live adapter sessions appear in this response. Resolving every
      // historical binding here makes each call scale with the full thread
      // history instead of the active session set.
      const persistedBindings = yield* Effect.forEach(
        [...new Set(activeSessions.map((session) => session.threadId))],
        (threadId) =>
          directory
            .getBinding(threadId)
            .pipe(
              Effect.orElseSucceed(() =>
                Option.none<ProviderSessionDirectory.ProviderRuntimeBinding>(),
              ),
            ),
        { concurrency: "unbounded" },
      ).pipe(
        Effect.orElseSucceed(
          () => [] as Array<Option.Option<ProviderSessionDirectory.ProviderRuntimeBinding>>,
        ),
      );
      const bindingsByThreadId = new Map<
        ThreadId,
        ProviderSessionDirectory.ProviderRuntimeBinding
      >();
      for (const bindingOption of persistedBindings) {
        const binding = Option.getOrUndefined(bindingOption);
        if (binding) {
          bindingsByThreadId.set(binding.threadId, binding);
        }
      }

      const sessions: ProviderSession[] = [];
      for (const session of activeSessions) {
        const binding = bindingsByThreadId.get(session.threadId);
        if (!binding) {
          sessions.push(session);
          continue;
        }

        const overrides: {
          resumeCursor?: ProviderSession["resumeCursor"];
          runtimeMode?: ProviderSession["runtimeMode"];
          providerInstanceId?: ProviderSession["providerInstanceId"];
        } = {};
        overrides.providerInstanceId = dieOnMissingBindingInstanceId(
          "ProviderService.listSessions",
          binding,
        );
        if (binding.provider !== session.provider) {
          return yield* Effect.die(
            new Error(
              `ProviderService.listSessions: thread '${session.threadId}' is active on provider '${session.provider}' but persisted binding names provider '${binding.provider}'.`,
            ),
          );
        }
        if (overrides.providerInstanceId !== session.providerInstanceId) {
          return yield* Effect.die(
            new Error(
              `ProviderService.listSessions: thread '${session.threadId}' is active on provider instance '${session.providerInstanceId}' but persisted binding names '${overrides.providerInstanceId}'.`,
            ),
          );
        }
        if (session.resumeCursor === undefined && binding.resumeCursor !== undefined) {
          overrides.resumeCursor = binding.resumeCursor;
        }
        if (binding.runtimeMode !== undefined) {
          overrides.runtimeMode = binding.runtimeMode;
        }
        sessions.push(Object.assign({}, session, overrides));
      }
      return sessions;
    },
  );

  const getCapabilities: ProviderServiceMethod<"getCapabilities"> = (instanceId) =>
    registry.getByInstance(instanceId).pipe(Effect.map((adapter) => adapter.capabilities));

  const getInstanceInfo: ProviderServiceMethod<"getInstanceInfo"> = (instanceId) =>
    registry.getInstanceInfo(instanceId);

  // Claude connects MCP servers after its session starts, and again after a
  // reconnect, so `t3-code` reads as pending (or is not listed yet) for a while.
  // Wait on that status rather than guessing from the session's age.
  const TOOL_CONNECT_TIMEOUT_MS = 45_000;
  const TOOL_RECONNECT_TIMEOUT_MS = 10_000;
  type TurnlessToolCheck =
    | Exclude<ProviderService.TurnlessToolReadiness, { readonly state: "unavailable" }>
    | { readonly state: "unavailable"; readonly reason: TurnlessToolReadinessCode };
  const unavailableTurnlessTool = (reason: TurnlessToolReadinessCode): TurnlessToolCheck => ({
    state: "unavailable",
    reason,
  });
  const inspectTurnlessTool = Effect.fn("ProviderService.inspectTurnlessTool")(function* (
    threadId: ThreadId,
    instanceId: ProviderInstanceId,
    exactAdapter?: ProviderAdapterShape<ProviderAdapterError>,
    fresh = false,
  ) {
    if (fresh) invalidateTurnlessToolProof(threadId);
    const denyProof = (reason: TurnlessToolReadinessCode) => {
      invalidateTurnlessToolProof(threadId);
      return unavailableTurnlessTool(reason);
    };
    const instance = yield* registry.getInstanceInfo(instanceId).pipe(Effect.option);
    if (Option.isNone(instance)) return denyProof("provider-instance-unavailable");
    if (!instance.value.enabled) return denyProof("provider-instance-disabled");

    const adapterOption =
      exactAdapter === undefined
        ? yield* registry.getByInstance(instanceId).pipe(Effect.option)
        : Option.some(exactAdapter);
    if (Option.isNone(adapterOption)) return denyProof("provider-instance-unavailable");
    const adapter = adapterOption.value;
    if (
      adapter.capabilities.sessionMcpToolInventory !== true ||
      adapter.readSessionMcpToolInventory === undefined
    )
      return denyProof("session-tool-inventory-unsupported");
    if (!(yield* adapter.hasSession(threadId))) {
      invalidateTurnlessToolProof(threadId);
      return { state: "configured" } as const;
    }

    // The provider inventory alone cannot establish that `t3-code` is the
    // host-issued server rather than a colliding user configuration. Require
    // the exact current host attachment before trusting the provider's view.
    const attachment = McpProviderSession.readMcpProviderSession(threadId);
    if (attachment?.providerInstanceId !== instanceId)
      return denyProof("host-tool-attachment-missing");
    const session = (yield* adapter.listSessions()).find((s) => s.threadId === threadId);
    if (!session) {
      invalidateTurnlessToolProof(threadId);
      return denyProof("session-tool-inventory-unavailable");
    }
    const cached = verifiedTurnlessTools.get(threadId);
    const healthy = session.status !== "error" && session.status !== "closed";
    if (
      healthy &&
      cached?.attachment === attachment &&
      cached.adapter === adapter &&
      cached.sessionCreatedAt === session.createdAt
    ) {
      yield* Effect.annotateCurrentSpan("turnless.tool.proof", "reused");
      return { state: "verified" } as const;
    }
    verifiedTurnlessTools.delete(threadId);
    const epoch = toolProofEpochs.get(threadId) ?? 0;

    // Codex's status request can outlive MCP startup notifications, including on
    // an already-started session. Give the inventory itself a bounded minute;
    // a five-second cutoff can reject a healthy session before its list arrives.
    const inventory = yield* adapter.readSessionMcpToolInventory(threadId).pipe(
      Effect.timeoutOption("60 seconds"),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not inspect provider MCP tool inventory.", {
          threadId,
          providerInstanceId: instanceId,
          cause,
        }).pipe(Effect.as(Option.none())),
      ),
    );
    if (Option.isNone(inventory)) return denyProof("session-tool-inventory-unavailable");
    // Server names are unique per session, so anything but one entry is none.
    const servers = inventory.value.filter((server) => server.name === "t3-code");
    const server = servers.length === 1 ? servers[0] : undefined;
    if (!server) return denyProof("turnless-server-missing");
    if (server.connection === "connecting") return denyProof("turnless-server-connecting");
    if (server.connection === "failed") return denyProof("turnless-server-disconnected");
    if (server.tools.filter((tool) => tool === "turnless").length !== 1)
      return denyProof("turnless-tool-not-registered");
    // A restart or error during the RPC must not install proof for the old
    // attachment. Proof is process-local and scoped to this exact live session.
    if (
      McpProviderSession.readMcpProviderSession(threadId) !== attachment ||
      (toolProofEpochs.get(threadId) ?? 0) !== epoch
    )
      return denyProof("current-session-tool-unverified");
    const currentSession = (yield* adapter.listSessions()).find((s) => s.threadId === threadId);
    if (
      !currentSession ||
      currentSession.createdAt !== session.createdAt ||
      currentSession.status === "error" ||
      currentSession.status === "closed"
    )
      return denyProof("current-session-tool-unverified");
    verifiedTurnlessTools.set(threadId, {
      attachment,
      adapter,
      sessionCreatedAt: session.createdAt,
    });
    yield* Effect.annotateCurrentSpan("turnless.tool.proof", "verified");
    return { state: "verified" } as const;
  });

  const getTurnlessToolReadiness: NonNullable<
    ProviderService.ProviderServiceShape["getTurnlessToolReadiness"]
  > = (threadId, instanceId, options) =>
    inspectTurnlessTool(threadId, instanceId, undefined, options?.fresh);

  const requireTurnlessToolReady = Effect.fn("ProviderService.requireTurnlessToolReady")(function* (
    threadId: ThreadId,
    instanceId: ProviderInstanceId,
    adapter: ProviderAdapterShape<ProviderAdapterError>,
  ) {
    const startedAt = yield* Clock.currentTimeMillis;
    const statusesSeen: string[] = [];
    let readiness = unavailableTurnlessTool("session-tool-inventory-unavailable");
    const readUntilSettled = (deadline: number) =>
      Effect.gen(function* () {
        for (;;) {
          readiness = yield* inspectTurnlessTool(threadId, instanceId, adapter);
          const outcome = readiness.state === "unavailable" ? readiness.reason : readiness.state;
          if (statusesSeen.at(-1) !== outcome) statusesSeen.push(outcome);
          // Claude marks the server connected a moment before its tool list
          // lands, so an empty list on a connected server is still starting.
          const starting =
            ProviderService.isTurnlessToolConnecting(readiness) ||
            (readiness.state === "unavailable" &&
              readiness.reason === "turnless-tool-not-registered");
          if (!starting || (yield* Clock.currentTimeMillis) >= deadline) return;
          yield* Effect.sleep("500 millis");
        }
      });
    // Bound the whole wait, not each of its reads independently. A slow
    // inventory must not turn the wait into a series of one-minute reads.
    yield* Effect.gen(function* () {
      yield* readUntilSettled(startedAt + TOOL_CONNECT_TIMEOUT_MS);
      // A failed link stays failed. Claude can reconnect it in place; other
      // providers recover when delivery restarts the session.
      if (
        readiness.state !== "unavailable" ||
        readiness.reason !== "turnless-server-disconnected" ||
        adapter.reconnectSessionMcpServer === undefined
      )
        return;
      const reconnected = yield* adapter.reconnectSessionMcpServer(threadId, "t3-code").pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          Effect.logWarning("Could not reconnect the session's Turnless MCP server.", {
            threadId,
            providerInstanceId: instanceId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
      yield* Effect.annotateCurrentSpan("turnless.tool.reconnected", reconnected);
      if (reconnected)
        yield* readUntilSettled((yield* Clock.currentTimeMillis) + TOOL_RECONNECT_TIMEOUT_MS);
    }).pipe(Effect.timeoutOption("60 seconds"));

    const now = yield* Clock.currentTimeMillis;
    const attachment = McpProviderSession.readMcpProviderSession(threadId);
    const servedAt =
      attachment && McpProviderSession.readMcpToolListServedAt(attachment.providerSessionId);
    const evidence = {
      waitMs: now - startedAt,
      statusesSeen,
      ...(attachment?.issuedAt !== undefined ? { credentialAgeMs: now - attachment.issuedAt } : {}),
      ...(servedAt !== undefined ? { toolListServedAgoMs: now - servedAt } : {}),
    };
    yield* Effect.annotateCurrentSpan({
      "turnless.tool.wait_ms": evidence.waitMs,
      "turnless.tool.statuses_seen": statusesSeen.join(","),
      ...(evidence.credentialAgeMs !== undefined
        ? { "turnless.tool.credential_age_ms": evidence.credentialAgeMs }
        : {}),
      "turnless.tool.list_served": servedAt !== undefined,
      ...(evidence.toolListServedAgoMs !== undefined
        ? { "turnless.tool.list_served_ago_ms": evidence.toolListServedAgoMs }
        : {}),
    });
    if (readiness.state !== "verified")
      return yield* new TurnlessToolUnavailableError({
        provider: adapter.provider,
        code:
          readiness.state === "unavailable" ? readiness.reason : "current-session-tool-unverified",
        ...evidence,
      });
  });

  const assertTurnlessToolReady = Effect.fn("ProviderService.assertTurnlessToolReady")(function* (
    threadId: ThreadId,
  ) {
    const routed = yield* resolveRoutableSession({
      threadId,
      operation: "turnless.tool.readiness",
      allowRecovery: false,
    });
    if (!routed.isActive) {
      return yield* new TurnlessToolUnavailableError({
        provider: routed.adapter.provider,
        code: "current-session-tool-unverified",
        waitMs: 0,
        statusesSeen: [],
      });
    }
    yield* requireTurnlessToolReady(threadId, routed.instanceId, routed.adapter);
  });

  const assertConversationRollbackSupported: ProviderServiceMethod<"assertConversationRollbackSupported"> =
    Effect.fn("assertConversationRollbackSupported")(function* (threadId) {
      const routed = yield* resolveRoutableSession({
        threadId,
        operation: "ProviderService.assertConversationRollbackSupported",
        allowRecovery: false,
      });
      if (routed.adapter.capabilities.supportsConversationRollback === false) {
        return yield* toValidationError(
          "ProviderService.assertConversationRollbackSupported",
          `Provider '${routed.adapter.provider}' does not support conversation rewind.`,
        );
      }
    });

  const rollbackConversation: ProviderServiceMethod<"rollbackConversation"> = Effect.fn(
    "rollbackConversation",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.rollbackConversation",
      schema: ProviderRollbackConversationInput,
      payload: rawInput,
    });
    if (input.numTurns === 0) {
      return;
    }
    let metricProvider = "unknown";
    return yield* Effect.gen(function* () {
      yield* assertConversationRollbackSupported(input.threadId);
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.rollbackConversation",
        allowRecovery: true,
      });
      metricProvider = routed.adapter.provider;
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "rollback-conversation",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
        "provider.rollback_turns": input.numTurns,
      });
      yield* routed.adapter.rollbackThread(routed.threadId, input.numTurns);
      yield* analytics.record("provider.conversation.rolled_back", {
        provider: routed.adapter.provider,
        turns: input.numTurns,
      });
    }).pipe(
      withMetrics({
        counter: providerTurnsTotal,
        outcomeAttributes: () =>
          providerMetricAttributes(metricProvider, {
            operation: "rollback",
          }),
      }),
    );
  });

  const uploadFeedback: ProviderServiceMethod<"uploadFeedback"> = Effect.fn("uploadFeedback")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.uploadFeedback",
        schema: ProviderUploadFeedbackInput,
        payload: rawInput,
      });
      let routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.uploadFeedback",
        allowRecovery: false,
      });
      if (routed.adapter.uploadFeedback === undefined) {
        return yield* toValidationError(
          "ProviderService.uploadFeedback",
          `Provider '${routed.adapter.provider}' does not support feedback uploads.`,
        );
      }
      if (!routed.isActive) {
        routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.uploadFeedback",
          allowRecovery: true,
        });
      }
      const uploadFeedback = routed.adapter.uploadFeedback;
      if (uploadFeedback === undefined) {
        return yield* toValidationError(
          "ProviderService.uploadFeedback",
          `Provider '${routed.adapter.provider}' does not support feedback uploads.`,
        );
      }
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "upload-feedback",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
      });
      return yield* uploadFeedback(input);
    },
  );

  const runStopAll = Effect.fn("runStopAll")(function* () {
    const continueAfterRestart = yield* serverSettings.getSettings.pipe(
      Effect.map((settings) => settings.continueThreadsAfterServerUpdate),
      Effect.orElseSucceed(() => false),
    );
    const properties = yield* Ref.modify(turnAnalytics, (state) => {
      const completed: Array<Readonly<Record<string, unknown>>> = [];
      for (const [sessionKey, session] of state.sessions) {
        for (const [turnId, completion] of session.deferredCompletionsByTurnId) {
          const entry = finishTurnAnalytics(state, { sessionKey, turnId, completion });
          if (entry) completed.push(entry);
        }
      }
      state.sessions.clear();
      return [completed, state] as const;
    });
    yield* recordCompletedTurnProperties(properties);
    const threadIds = yield* directory.listThreadIds();
    const currentAdapters = yield* getAdapterEntries;
    const activeSessions = yield* Effect.forEach(currentAdapters, ([instanceId, adapter]) =>
      adapter.listSessions().pipe(
        Effect.map((sessions) =>
          sessions.map((session) => ({
            ...session,
            providerInstanceId: instanceId,
          })),
        ),
      ),
    ).pipe(Effect.map((sessionsByAdapter) => sessionsByAdapter.flatMap((sessions) => sessions)));
    yield* Effect.forEach(activeSessions, (session) =>
      Effect.flatMap(nowIso, (lastRuntimeEventAt) =>
        upsertSessionBinding(session, session.threadId, {
          ...(continueAfterRestart && session.status === "running" && session.activeTurnId
            ? { continueAfterServerUpdate: session.activeTurnId }
            : {}),
          lastRuntimeEvent: "provider.stopAll",
          lastRuntimeEventAt,
        }),
      ),
    ).pipe(Effect.asVoid);
    yield* Effect.forEach(currentAdapters, ([, adapter]) => adapter.stopAll()).pipe(Effect.asVoid);
    yield* McpSessionRegistry.revokeAllActiveMcpCredentials();
    McpProviderSession.clearAllMcpProviderSessions();
    verifiedTurnlessTools.clear();
    toolProofEpochs.clear();
    const bindings = yield* directory.listBindings().pipe(Effect.orElseSucceed(() => []));
    yield* Effect.forEach(bindings, (binding) =>
      Effect.gen(function* () {
        const providerInstanceId = dieOnMissingBindingInstanceId(
          "ProviderService.stopAll",
          binding,
        );
        return yield* directory.upsert({
          threadId: binding.threadId,
          provider: binding.provider,
          providerInstanceId,
          status: "stopped",
          runtimePayload: {
            activeTurnId: null,
            lastRuntimeEvent: "provider.stopAll",
            lastRuntimeEventAt: yield* nowIso,
          },
        });
      }),
    ).pipe(Effect.asVoid);
    yield* analytics.record("provider.sessions.stopped_all", {
      sessionCount: threadIds.length,
    });
    yield* analytics.flush;
  });

  yield* Effect.addFinalizer(() =>
    runStopAll().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("failed to stop provider service", {
          errorTag: causeErrorTag(cause),
        }),
      ),
    ),
  );

  return {
    startSession,
    sendTurn,
    compactThread,
    interruptTurn,
    respondToRequest,
    respondToUserInput,
    stopSession,
    listSessions,
    getCapabilities,
    getInstanceInfo,
    getTurnlessToolReadiness,
    assertTurnlessToolReady,
    assertConversationRollbackSupported,
    rollbackConversation,
    uploadFeedback,
    // Each access creates a fresh PubSub subscription so that multiple
    // consumers (ProviderRuntimeIngestion, CheckpointReactor, etc.) each
    // independently receive all runtime events.
    get streamEvents(): ProviderServiceMethod<"streamEvents"> {
      return Stream.fromPubSub(runtimeEventPubSub);
    },
  } satisfies ProviderService.ProviderService["Service"];
});

export const ProviderServiceLive = Layer.effect(
  ProviderService.ProviderService,
  makeProviderService(),
);

export function makeProviderServiceLive(options?: ProviderServiceLiveOptions) {
  return Layer.effect(ProviderService.ProviderService, makeProviderService(options));
}
