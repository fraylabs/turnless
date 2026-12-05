import { modelWritePolicy } from "../modelWritePolicy.ts";
import { isTurnlessDelivery } from "../../coordination/TaskDeliveryCommand.ts";
import { isNewChat } from "../../board/ConversationKind.ts";
import { legacyChatProjects } from "../../board/CompanyDirectory.ts";
import type {
  OrchestrationClientOrigin,
  OrchestrationEvent,
  ModelSelection,
  OrchestrationReadModel,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import {
  ChatAttachment,
  OrchestrationCommand,
  OrchestrationQuotaRecoveryRejectedError,
  OrchestrationThreadNotIdleError,
  ThreadTurnStartRequestedPayload,
  ThreadMetaUpdatedPayload,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
const encodeHistoryIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
import {
  classifyQuotaEvidence,
  classifySignInEvidence,
  encodeQuotaEvidence,
} from "../../turnless/QuotaEvidence.ts";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  metricAttributes,
  orchestrationCommandAckDuration,
  orchestrationCommandsTotal,
  orchestrationCommandDuration,
} from "../../observability/Metrics.ts";
import { toPersistenceSqlError, type PersistenceSqlError } from "../../persistence/Errors.ts";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import { OrchestrationCommandReceiptRepository } from "../../persistence/Services/OrchestrationCommandReceipts.ts";
import {
  isTurnlessToolConnecting,
  ProviderService,
} from "../../provider/Services/ProviderService.ts";
import { isPooledDriver } from "../../provider/accountPool.ts";
import { sameContinuation } from "../../provider/Services/ProviderAdapterRegistry.ts";
import {
  isOrchestrationCommandRejection,
  OrchestrationCommandIdConflictError,
  OrchestrationCommandInvariantError,
  OrchestrationCommandPreviouslyRejectedError,
  type OrchestrationDispatchError,
  type OrchestrationProjectorDecodeError,
} from "../Errors.ts";
import {
  idleOnlyArchiveState,
  idleOnlyStartState,
  isSessionBusy,
  latestMessageAdopted,
} from "../IdleOnlyStart.ts";
import {
  isProjectProviderInstanceAllowed,
  resolveTurnProviderInstanceId,
} from "../ProjectProviderPolicy.ts";
import { decideOrchestrationCommand, isQueueableTurnStart } from "../decider.ts";
import { withAiAccountScope } from "@t3tools/contracts/settings";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import { boardMessageProjects } from "../../board/CompanyBoardAccess.ts";
import * as PreviewManager from "../../preview/Manager.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { createEmptyReadModel, projectEvent } from "../projector.ts";
import {
  AdmissionBarrierConflictError,
  DESKTOP_UPDATE_PAUSE_TTL,
  OrchestrationAdmissionsPausedError,
  allowedDuringMaintenance,
  type AdmissionBarrierState,
} from "../MaintenanceAdmissions.ts";
import { OrchestrationProjectionPipeline } from "../Services/ProjectionPipeline.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { ThreadBackgroundLivenessService } from "../ThreadBackgroundLiveness.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
const isThreadNotIdleError = Schema.is(OrchestrationThreadNotIdleError);
const isQuotaRecoveryRejectedError = Schema.is(OrchestrationQuotaRecoveryRejectedError);
const isAdmissionsPausedError = Schema.is(OrchestrationAdmissionsPausedError);
const isAdmissionBarrierConflictError = Schema.is(AdmissionBarrierConflictError);

const decodeStartFailurePayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      requestId: Schema.String,
      safeToRetry: Schema.optional(Schema.Literal(true)),
      toolReadinessBlocked: Schema.optional(Schema.Literal(true)),
      detail: Schema.optional(Schema.String),
    }),
  ),
);
const sameAttachments = Schema.toEquivalence(Schema.Array(ChatAttachment));
const decodeOriginalStart = Schema.decodeUnknownOption(
  Schema.fromJsonString(ThreadTurnStartRequestedPayload),
);

// Compatibility for the installed build's session-start writer collision. That
// build predates safeToRetry. Do not generalize this to arbitrary send failures.
function legacyWriterStartFailure(threadId: string, detail: string | undefined): boolean {
  if (!threadId.startsWith("import:codex:") || detail === undefined) return false;
  const nativeId = threadId.slice("import:codex:".length);
  return (
    detail.startsWith(
      `ProviderAdapterProcessError: Provider adapter process error (codex) for thread ${threadId}: thread ${nativeId} already has an active writer\n`,
    ) &&
    detail.includes("\n    at startSession (") &&
    detail.includes("\n    at ensureSessionForThread (")
  );
}

function modelOptionsEqual(left: ModelSelection, right: ModelSelection): boolean {
  if (left.model !== right.model) return false;
  if (left.options === undefined || right.options === undefined) {
    return left.options === right.options;
  }
  return (
    left.options.length === right.options.length &&
    left.options.every(
      (option, index) =>
        option.id === right.options?.[index]?.id && option.value === right.options[index]?.value,
    )
  );
}

function modelSelectionsEqual(left: ModelSelection, right: ModelSelection): boolean {
  return left.instanceId === right.instanceId && modelOptionsEqual(left, right);
}

const isOrchestrationCommandPreviouslyRejectedError = Schema.is(
  OrchestrationCommandPreviouslyRejectedError,
);
const isOrchestrationCommandIdConflictError = Schema.is(OrchestrationCommandIdConflictError);

interface CommandEnvelope {
  command: OrchestrationCommand;
  origin: OrchestrationClientOrigin | undefined;
  directClient?: boolean;
  result: Deferred.Deferred<{ sequence: number }, OrchestrationDispatchError>;
  startedAtMs: number;
}

function commandToAggregateRef(command: OrchestrationCommand): {
  readonly aggregateKind: "project" | "thread";
  readonly aggregateId: ProjectId | ThreadId;
} {
  switch (command.type) {
    case "project.create":
    case "project.meta.update":
    case "project.delete":
      return {
        aggregateKind: "project",
        aggregateId: command.projectId,
      };
    default:
      return {
        aggregateKind: "thread",
        aggregateId: command.threadId,
      };
  }
}

const makeOrchestrationEngine = Effect.gen(function* () {
  const engineScope = yield* Scope.Scope;
  const accountSettings = yield* ServerSettingsService;
  const environment = yield* HostProcessEnvironment;
  const legacyProjects = legacyChatProjects(environment.TURNLESS_EXPERIMENT_ROOT);
  const sql = yield* SqlClient.SqlClient;
  const eventStore = yield* OrchestrationEventStore;
  const commandReceiptRepository = yield* OrchestrationCommandReceiptRepository;
  const projectionPipeline = yield* OrchestrationProjectionPipeline;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const threadBackgroundLiveness = yield* ThreadBackgroundLivenessService;
  const previewManager = yield* Effect.serviceOption(PreviewManager.PreviewManager);
  const providerService = yield* Effect.serviceOption(ProviderService);
  const crypto = yield* Crypto.Crypto;
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  let commandReadModel = createEmptyReadModel(yield* nowIso);

  // Control operations and commands share one worker. No command can pass the
  // barrier between a successful pause write and its acknowledgement.
  const commandQueue = yield* Queue.unbounded<Effect.Effect<void>>();
  const initialBarrierRows = yield* sql<{
    generation: number;
    paused: number;
    owner_token: string | null;
    last_admitted_sequence: number;
    changed_at: string;
  }>`SELECT generation, paused, owner_token, last_admitted_sequence, changed_at FROM orchestration_admission_barrier WHERE id = 1`;
  const storedBarrier = initialBarrierRows[0];
  if (storedBarrier === undefined) {
    return yield* Effect.die(new Error("Missing orchestration admission barrier row"));
  }
  // Nothing may leave work paused across a restart: an old version's pause opens here.
  const initialBarrier =
    storedBarrier.paused === 1
      ? {
          ...storedBarrier,
          generation: storedBarrier.generation + 1,
          paused: 0,
          owner_token: null,
          changed_at: yield* nowIso,
        }
      : storedBarrier;
  if (storedBarrier.paused === 1)
    yield* sql`UPDATE orchestration_admission_barrier SET generation=${initialBarrier.generation},
      paused=0, owner_token=NULL, changed_at=${initialBarrier.changed_at} WHERE id=1`;
  let admissionBarrier: AdmissionBarrierState = {
    generation: initialBarrier.generation,
    paused: initialBarrier.paused === 1,
    ownerToken: initialBarrier.owner_token,
    lastAdmittedSequence: initialBarrier.last_admitted_sequence,
    changedAt: initialBarrier.changed_at,
  };
  let resumeSignal: Deferred.Deferred<void> | null = admissionBarrier.paused
    ? yield* Deferred.make<void>()
    : null;
  const eventPubSub = yield* PubSub.unbounded<OrchestrationEvent>();

  const projectEventsOntoReadModel = (
    baseReadModel: OrchestrationReadModel,
    events: ReadonlyArray<OrchestrationEvent>,
  ): Effect.Effect<OrchestrationReadModel, OrchestrationProjectorDecodeError, never> =>
    Effect.gen(function* () {
      let nextReadModel = baseReadModel;
      for (const event of events) {
        nextReadModel = yield* projectEvent(nextReadModel, event);
      }
      return nextReadModel;
    });

  const processEnvelope = (envelope: CommandEnvelope): Effect.Effect<void> => {
    const dispatchStartSequence = commandReadModel.snapshotSequence;
    let processingStartedAtMs = 0;
    const aggregateRef = commandToAggregateRef(envelope.command);
    const baseMetricAttributes = {
      commandType: envelope.command.type,
      aggregateKind: aggregateRef.aggregateKind,
    } as const;
    const reconcileReadModelAfterDispatchFailure = Effect.gen(function* () {
      const persistedEvents = yield* Stream.runCollect(
        eventStore.readFromSequence(dispatchStartSequence),
      ).pipe(Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)));
      if (persistedEvents.length === 0) {
        return;
      }

      commandReadModel = yield* projectEventsOntoReadModel(commandReadModel, persistedEvents);

      for (const persistedEvent of persistedEvents) {
        yield* PubSub.publish(eventPubSub, persistedEvent);
      }
    });

    return Effect.exit(
      Effect.gen(function* () {
        processingStartedAtMs = yield* Clock.currentTimeMillis;
        yield* Effect.annotateCurrentSpan({
          "orchestration.command_id": envelope.command.commandId,
          "orchestration.command_type": envelope.command.type,
          "orchestration.aggregate_kind": aggregateRef.aggregateKind,
          "orchestration.aggregate_id": aggregateRef.aggregateId,
        });

        const existingReceipt = yield* commandReceiptRepository.getByCommandId({
          commandId: envelope.command.commandId,
        });
        if (Option.isSome(existingReceipt)) {
          // A receipt only proves this exact command was handled. Replaying it
          // for a command aimed at another aggregate would report success for
          // work that never happened.
          if (
            existingReceipt.value.aggregateKind !== aggregateRef.aggregateKind ||
            existingReceipt.value.aggregateId !== aggregateRef.aggregateId
          ) {
            return yield* new OrchestrationCommandIdConflictError({
              commandId: envelope.command.commandId,
              receiptAggregateKind: existingReceipt.value.aggregateKind,
              receiptAggregateId: existingReceipt.value.aggregateId,
              commandAggregateKind: aggregateRef.aggregateKind,
              commandAggregateId: aggregateRef.aggregateId,
            });
          }
          if (existingReceipt.value.status === "accepted") {
            const retry = envelope.command;
            if (retry.type === "thread.meta.update" && retry.modelChangeGuard !== undefined) {
              const rows = yield* sql<{ readonly payload: string }>`
                SELECT payload_json AS payload FROM orchestration_events
                WHERE sequence = ${existingReceipt.value.resultSequence}
                  AND command_id = ${retry.commandId} AND event_type = 'thread.meta-updated'
              `.pipe(
                Effect.mapError(toPersistenceSqlError("OrchestrationEngine.modelChangeReplay")),
              );
              const prior =
                rows[0] &&
                Option.getOrUndefined(
                  Schema.decodeUnknownOption(Schema.fromJsonString(ThreadMetaUpdatedPayload))(
                    rows[0].payload,
                  ),
                );
              if (
                !prior?.modelSelection ||
                !prior.modelChangeGuard ||
                !retry.modelSelection ||
                prior.modelChangeGuard.sourceThreadId !== retry.modelChangeGuard.sourceThreadId ||
                !modelSelectionsEqual(prior.modelSelection, retry.modelSelection) ||
                !modelSelectionsEqual(
                  prior.modelChangeGuard.expectedModelSelection,
                  retry.modelChangeGuard.expectedModelSelection,
                )
              ) {
                return yield* new OrchestrationCommandInvariantError({
                  commandType: retry.type,
                  detail: "This model-change key already belongs to a different request.",
                });
              }
            }
            return {
              sequence: existingReceipt.value.resultSequence,
            };
          }
          return yield* new OrchestrationCommandPreviouslyRejectedError({
            commandId: envelope.command.commandId,
            detail: existingReceipt.value.error ?? "Previously rejected.",
          });
        }

        // This worker serializes ALL commands. Admission runs after receipt lookup
        // and before any event or provider request. Pending starts are durable but
        // absent from the lightweight command read model, so consult their table.
        const command = envelope.command;
        if (
          admissionBarrier.paused &&
          !allowedDuringMaintenance(command.type, admissionBarrier.ownerToken)
        ) {
          return yield* new OrchestrationAdmissionsPausedError({
            commandId: command.commandId,
            generation: admissionBarrier.generation,
            noWrite: true,
          });
        }
        // Nothing from the Board is sent to a chat made after kinds landed: no
        // job or message delivery, and no relay from another conversation.
        if (
          envelope.command.type === "thread.turn.start" &&
          (isTurnlessDelivery(envelope.command.commandId) ||
            envelope.command.sourceThreadMessage !== undefined) &&
          isNewChat(envelope.command.threadId, environment.TURNLESS_EXPERIMENT_ROOT)
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: envelope.command.type,
            detail: `thread ${envelope.command.threadId} is a chat; nothing from the Board is sent to a chat`,
          });
        }

        if (command.type === "thread.turn.interrupt" && command.turnId !== undefined) {
          const shell = yield* projectionSnapshotQuery.getThreadShellById(command.threadId);
          if (Option.isNone(shell) || shell.value.session?.activeTurnId !== command.turnId) {
            return yield* new OrchestrationThreadNotIdleError({
              commandId: command.commandId,
              threadId: command.threadId,
              noWrite: true,
              reason: "snapshot-changed",
            });
          }
        }
        if (
          command.type === "thread.session.stop" &&
          command.expectedSnapshotSequence !== undefined &&
          (command.expectedSnapshotSequence > commandReadModel.snapshotSequence ||
            (yield* eventStore.hasEventAfter({
              aggregateKind: "thread",
              aggregateId: command.threadId,
              sequenceExclusive: command.expectedSnapshotSequence,
            })))
        )
          return yield* new OrchestrationThreadNotIdleError({
            commandId: command.commandId,
            threadId: command.threadId,
            noWrite: true,
            reason: "snapshot-changed",
          });
        // This checks native context inside the serialized command worker, not
        // during HTTP preflight.
        if (
          command.type === "thread.turn.start" &&
          command.expectedSnapshotSequence !== undefined &&
          (command.requireIdle !== true ||
            command.expectedSnapshotSequence > commandReadModel.snapshotSequence ||
            (command.expectedSnapshotSequence !== commandReadModel.snapshotSequence &&
              // A delivery turn only needs its own thread and project unchanged, not
              // the whole app: unrelated activity must not starve deliveries.
              (!isTurnlessDelivery(command.commandId) ||
                (yield* eventStore.hasEventAfter({
                  aggregateKind: "thread",
                  aggregateId: command.threadId,
                  sequenceExclusive: command.expectedSnapshotSequence,
                })) ||
                (yield* eventStore.hasEventAfter({
                  aggregateKind: "project",
                  aggregateId: command.expectedProjectId!,
                  sequenceExclusive: command.expectedSnapshotSequence,
                })))))
        ) {
          return yield* new OrchestrationThreadNotIdleError({
            commandId: command.commandId,
            threadId: command.threadId,
            noWrite: true,
            reason: "snapshot-changed",
          });
        }
        let recoveringStartFailure = false;
        let supersedingFailedStart = false;
        if (
          command.type === "thread.turn.start" ||
          (command.type === "thread.meta.update" &&
            command.modelSelection !== undefined &&
            (command.modelChangeGuard !== undefined ||
              command.quotaRecovery !== undefined ||
              modelWritePolicy("metadata", envelope.origin?.surface === "mobile", "missing") !==
                "keep"))
        ) {
          const thread = yield* projectionSnapshotQuery.getThreadShellById(command.threadId);
          if (Option.isSome(thread)) {
            const project = yield* projectionSnapshotQuery.getProjectShellById(
              thread.value.projectId,
            );
            const instanceId = resolveTurnProviderInstanceId(
              thread.value,
              command.type === "thread.turn.start" && command.quotaRecovery === undefined
                ? thread.value.modelSelection.instanceId
                : command.modelSelection?.instanceId,
            );
            if (command.type === "thread.turn.start" && isTurnlessDelivery(command.commandId)) {
              const readiness =
                Option.isSome(providerService) && providerService.value.getTurnlessToolReadiness
                  ? yield* providerService.value
                      .getTurnlessToolReadiness(command.threadId, instanceId)
                      .pipe(Effect.timeout("5 seconds"), Effect.option)
                  : Option.none();
              // A `t3-code` still connecting is waited for when the turn is sent.
              if (
                Option.isNone(readiness) ||
                (readiness.value.state === "unavailable" &&
                  !isTurnlessToolConnecting(readiness.value))
              )
                return yield* new OrchestrationThreadNotIdleError({
                  commandId: command.commandId,
                  threadId: command.threadId,
                  noWrite: true,
                  reason: "inbox-source-changed",
                });
            }
            const quotaSourceAllowed =
              command.quotaRecovery === undefined ||
              (Option.isSome(project) &&
                isProjectProviderInstanceAllowed(
                  project.value,
                  command.quotaRecovery.sourceModelSelection.instanceId,
                ));
            // A normal model request may outlive its old account's project
            // membership. Persist it for native pool admission; the reactor
            // must select and recheck an allowed account before any side effect.
            const poolSource =
              command.type === "thread.turn.start" &&
              Option.isSome(project) &&
              !isProjectProviderInstanceAllowed(project.value, instanceId) &&
              !command.quotaRecovery &&
              !command.message.text.trimStart().startsWith("/") &&
              !isSessionBusy(thread.value.session) &&
              Option.isSome(providerService)
                ? yield* providerService.value.getInstanceInfo(instanceId).pipe(Effect.option)
                : Option.none();
            let deferredPoolAdmission = false;
            if (
              Option.isSome(poolSource) &&
              Option.isSome(project) &&
              Option.isSome(providerService) &&
              isPooledDriver(poolSource.value.driverKind)
            ) {
              for (const allowedId of project.value.allowedProviderInstanceIds ?? []) {
                const target = yield* providerService.value
                  .getInstanceInfo(allowedId)
                  .pipe(Effect.option);
                if (
                  Option.isSome(target) &&
                  target.value.enabled &&
                  sameContinuation(target.value, poolSource.value)
                ) {
                  deferredPoolAdmission = true;
                  break;
                }
              }
            }
            if (
              Option.isNone(project) ||
              (!isProjectProviderInstanceAllowed(project.value, instanceId) &&
                !deferredPoolAdmission) ||
              !quotaSourceAllowed
            ) {
              return yield* new OrchestrationThreadNotIdleError({
                commandId: command.commandId,
                threadId: command.threadId,
                noWrite: true,
                reason: Option.isNone(project) ? "unknown" : "provider-not-allowed",
              });
            }
          }
        }
        if (command.type === "thread.turn.start" && command.startFailureRecovery !== undefined) {
          const reject = () =>
            new OrchestrationThreadNotIdleError({
              commandId: command.commandId,
              threadId: command.threadId,
              noWrite: true,
              reason: "unknown",
            });
          // Only preparation failures positively known to precede sendTurn are retryable.
          // A null native turn alone is not evidence that an external operation did not run.
          const failures = yield* sql<{ readonly payloadJson: string; readonly sequence: number }>`
            SELECT json_extract(payload_json, '$.activity.payload') AS "payloadJson", sequence
            FROM orchestration_events
            WHERE stream_id = ${command.threadId} AND aggregate_kind = 'thread'
              AND event_type = 'thread.activity-appended'
              AND json_extract(payload_json, '$.activity.id') = ${command.startFailureRecovery.activityId}
              AND json_extract(payload_json, '$.activity.kind') = 'provider.turn.start.failed'
              AND json_extract(payload_json, '$.activity.turnId') IS NULL
          `.pipe(
            Effect.mapError(toPersistenceSqlError("OrchestrationEngine.startFailureRecovery")),
          );
          const failure = failures[0];
          const starts = yield* sql<{ readonly payloadJson: string; readonly sequence: number }>`
            SELECT payload_json AS "payloadJson", sequence FROM orchestration_events
            WHERE stream_id = ${command.threadId} AND aggregate_kind = 'thread'
              AND event_type = 'thread.turn-start-requested'
              AND json_extract(payload_json, '$.messageId') = ${command.message.messageId}
              AND sequence < ${failure?.sequence ?? 0}
            ORDER BY sequence DESC LIMIT 1
          `.pipe(Effect.mapError(toPersistenceSqlError("OrchestrationEngine.originalFailedStart")));
          const start = starts[0];
          const originalStart =
            start && Option.getOrUndefined(decodeOriginalStart(start.payloadJson));
          const payload =
            failure && Option.getOrUndefined(decodeStartFailurePayload(failure.payloadJson));
          const original = yield* projectionSnapshotQuery.getTurnStartMessage({
            threadId: command.threadId,
            messageId: command.message.messageId,
          });
          const current = Option.getOrUndefined(
            yield* projectionSnapshotQuery.getThreadShellById(command.threadId),
          );
          if (
            !failure ||
            !payload ||
            !start ||
            !originalStart ||
            !(
              payload.safeToRetry === true ||
              legacyWriterStartFailure(command.threadId, payload.detail)
            ) ||
            payload.requestId !== command.message.messageId ||
            Option.isNone(original) ||
            original.value.message.role !== "user" ||
            original.value.message.turnId !== null ||
            original.value.message.text !== command.message.text ||
            !sameAttachments(
              command.message.attachments,
              original.value.message.attachments ?? [],
            ) ||
            !current ||
            (originalStart.modelSelection === undefined
              ? command.modelSelection !== undefined
              : command.modelSelection === undefined ||
                !modelSelectionsEqual(command.modelSelection, originalStart.modelSelection)) ||
            command.runtimeMode !== originalStart.runtimeMode ||
            current.runtimeMode !== originalStart.runtimeMode ||
            command.interactionMode !== originalStart.interactionMode ||
            current.interactionMode !== originalStart.interactionMode ||
            !["stopped", "error"].includes(current.session?.status ?? "") ||
            current.latestUserMessageAt !== original.value.message.createdAt ||
            idleOnlyStartState({ ...current, latestUserMessageAt: null }) !== "idle" ||
            threadBackgroundLiveness.getThreadBackgroundLiveness(command.threadId) === "working" ||
            command.bootstrap !== undefined ||
            command.sourceThreadMessage !== undefined ||
            command.sourceProposedPlan !== undefined ||
            command.quotaRecovery !== undefined
          ) {
            return yield* reject();
          }
          if (originalStart.modelSelection === undefined) {
            const changedModel = yield* sql<{ readonly present: number }>`
              SELECT 1 AS present FROM orchestration_events WHERE stream_id = ${command.threadId}
                AND aggregate_kind = 'thread' AND event_type = 'thread.meta-updated'
                AND sequence > ${start.sequence}
                AND json_type(payload_json, '$.modelSelection') IS NOT NULL LIMIT 1
            `.pipe(
              Effect.mapError(toPersistenceSqlError("OrchestrationEngine.failedStartModelChange")),
            );
            if (changedModel.length > 0) return yield* reject();
          }
          for (const type of ["thread.turn-start-requested", "thread.message-sent"] as const) {
            if (
              yield* eventStore.hasEventAfter({
                aggregateKind: "thread",
                aggregateId: command.threadId,
                sequenceExclusive: failure.sequence,
                type,
              })
            )
              return yield* reject();
          }
          const nativeStarts = yield* sql<{ readonly present: number }>`
            SELECT 1 AS present FROM orchestration_events
            WHERE stream_id = ${command.threadId} AND aggregate_kind = 'thread'
              AND sequence > ${failure.sequence} AND event_type = 'thread.session-set'
              AND json_extract(payload_json, '$.session.activeTurnId') IS NOT NULL LIMIT 1
          `.pipe(
            Effect.mapError(
              toPersistenceSqlError("OrchestrationEngine.startFailureNativeEvidence"),
            ),
          );
          if (nativeStarts.length > 0) return yield* reject();
          recoveringStartFailure = true;
        }
        if (command.type === "thread.turn.start" && command.failedStartSupersession !== undefined) {
          const reject = () =>
            new OrchestrationThreadNotIdleError({
              commandId: command.commandId,
              threadId: command.threadId,
              noWrite: true,
              reason: "unknown",
            });
          const old = command.failedStartSupersession;
          const shell = Option.getOrUndefined(
            yield* projectionSnapshotQuery.getThreadShellById(command.threadId),
          );
          const original = yield* projectionSnapshotQuery.getTurnStartMessage({
            threadId: command.threadId,
            messageId: old.messageId,
          });
          const starts = yield* sql<{ readonly sequence: number }>`
            SELECT sequence FROM orchestration_events
            WHERE aggregate_kind = 'thread' AND stream_id = ${command.threadId}
              AND event_type = 'thread.turn-start-requested'
              AND command_id = ${old.commandId}
              AND json_extract(payload_json, '$.messageId') = ${old.messageId}
          `.pipe(Effect.mapError(toPersistenceSqlError("OrchestrationEngine.supersededStart")));
          const messages = yield* sql<{ readonly sequence: number }>`
            SELECT sequence FROM orchestration_events
            WHERE aggregate_kind = 'thread' AND stream_id = ${command.threadId}
              AND event_type = 'thread.message-sent'
              AND command_id = ${old.commandId}
              AND json_extract(payload_json, '$.messageId') = ${old.messageId}
              AND json_extract(payload_json, '$.role') = 'user'
          `.pipe(Effect.mapError(toPersistenceSqlError("OrchestrationEngine.supersededMessage")));
          const failures = yield* sql<{ readonly sequence: number; readonly payloadJson: string }>`
            SELECT sequence, json_extract(payload_json, '$.activity.payload') AS "payloadJson"
            FROM orchestration_events
            WHERE aggregate_kind = 'thread' AND stream_id = ${command.threadId}
              AND event_type = 'thread.activity-appended'
              AND json_extract(payload_json, '$.activity.id') = ${old.activityId}
              AND json_extract(payload_json, '$.activity.kind') = 'provider.turn.start.failed'
              AND json_extract(payload_json, '$.activity.turnId') IS NULL
          `.pipe(Effect.mapError(toPersistenceSqlError("OrchestrationEngine.supersededFailure")));
          const receipt = yield* sql<{ readonly status: string }>`
            SELECT status FROM orchestration_command_receipts
            WHERE command_id = ${old.commandId} AND aggregate_kind = 'thread'
              AND aggregate_id = ${command.threadId}
          `.pipe(Effect.mapError(toPersistenceSqlError("OrchestrationEngine.supersededReceipt")));
          const failure = failures[0];
          const evidence =
            failure && Option.getOrUndefined(decodeStartFailurePayload(failure.payloadJson));
          if (
            command.requireIdle !== true ||
            command.expectedSnapshotSequence === undefined ||
            command.expectedProjectId === undefined ||
            command.startFailureRecovery !== undefined ||
            command.quotaRecovery !== undefined ||
            command.bootstrap !== undefined ||
            command.sourceThreadMessage !== undefined ||
            command.sourceProposedPlan !== undefined ||
            command.modelSelection !== undefined ||
            command.message.attachments.length !== 0 ||
            command.message.messageId === old.messageId ||
            command.commandId === old.commandId ||
            !shell ||
            (!shell.session
              ? !isTurnlessDelivery(old.commandId)
              : !["stopped", "error"].includes(shell.session.status)) ||
            idleOnlyStartState({ ...shell, latestUserMessageAt: null }) !== "idle" ||
            threadBackgroundLiveness.getThreadBackgroundLiveness(command.threadId) === "working" ||
            Option.isNone(original) ||
            original.value.message.role !== "user" ||
            original.value.message.turnId !== null ||
            shell.latestUserMessageAt !== original.value.message.createdAt ||
            command.createdAt <= original.value.message.createdAt ||
            starts.length !== 1 ||
            messages.length !== 1 ||
            messages[0]!.sequence >= starts[0]!.sequence ||
            failures.length !== 1 ||
            receipt.length !== 1 ||
            receipt[0]?.status !== "accepted" ||
            !failure ||
            failure.sequence <= starts[0]!.sequence ||
            evidence?.requestId !== old.messageId ||
            (evidence.safeToRetry !== true &&
              !(
                isTurnlessDelivery(old.commandId) &&
                shell.session?.status === "stopped"
              )) ||
            // Tool-readiness failures and other explicitly safe pre-send failures may
            // supersede any unadopted user message. Legacy delivery rows remain retryable
            // only when the session is stopped, so the next delivery can resend the task.
            (evidence.toolReadinessBlocked !== true &&
              evidence.safeToRetry !== true &&
              !isTurnlessDelivery(old.commandId))
          )
            return yield* reject();
          const priorInputOrTurn = yield* sql<{ readonly present: number }>`
            SELECT 1 AS present FROM projection_turns
            WHERE thread_id = ${command.threadId} AND pending_message_id = ${old.messageId}
            UNION ALL
            SELECT 1 AS present FROM orchestration_events
            WHERE aggregate_kind = 'thread' AND stream_id = ${command.threadId}
              AND event_type = 'thread.activity-appended'
              AND json_extract(payload_json, '$.activity.kind') = 'provider.turn.input.accepted'
              AND json_extract(payload_json, '$.activity.payload.requestId') = ${old.messageId}
            LIMIT 1
          `.pipe(Effect.mapError(toPersistenceSqlError("OrchestrationEngine.supersededInput")));
          if (priorInputOrTurn.length > 0) return yield* reject();
          const allFailures = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM orchestration_events
            WHERE aggregate_kind = 'thread' AND stream_id = ${command.threadId}
              AND event_type = 'thread.activity-appended'
              AND json_extract(payload_json, '$.activity.kind') = 'provider.turn.start.failed'
              AND json_extract(payload_json, '$.activity.payload.requestId') = ${old.messageId}
              AND sequence > ${starts[0]!.sequence}
          `.pipe(
            Effect.mapError(toPersistenceSqlError("OrchestrationEngine.supersededFailureCount")),
          );
          if (allFailures[0]?.count !== 1) return yield* reject();
          const newer = yield* sql<{ readonly present: number }>`
            SELECT 1 AS present FROM orchestration_events
            WHERE aggregate_kind = 'thread' AND stream_id = ${command.threadId}
              AND sequence > ${starts[0]!.sequence}
              AND (
                event_type IN ('thread.message-sent', 'thread.turn-start-requested',
                  'thread.turn-started')
                OR (event_type = 'thread.session-set'
                  AND json_extract(payload_json, '$.session.activeTurnId') IS NOT NULL)
              ) LIMIT 1
          `.pipe(Effect.mapError(toPersistenceSqlError("OrchestrationEngine.supersededNewerWork")));
          if (newer.length > 0) return yield* reject();
          supersedingFailedStart = true;
        }
        if (
          (command.type === "thread.turn.start" || command.type === "thread.meta.update") &&
          command.quotaRecovery !== undefined
        ) {
          const reject = (
            reason: OrchestrationQuotaRecoveryRejectedError["reason"],
          ): OrchestrationQuotaRecoveryRejectedError =>
            new OrchestrationQuotaRecoveryRejectedError({
              commandId: command.commandId,
              threadId: command.threadId,
              noWrite: true,
              reason,
            });
          const pending = yield* sql<{ readonly present: number }>`
            SELECT 1 AS present FROM projection_turns
            WHERE thread_id = ${command.threadId} AND state IN ('pending', 'running') LIMIT 1
          `.pipe(Effect.mapError(toPersistenceSqlError("OrchestrationEngine.quotaRecovery")));
          const shell = yield* projectionSnapshotQuery.getThreadShellById(command.threadId);
          const thread = Option.getOrUndefined(shell);
          const idleState =
            pending.length > 0 ||
            threadBackgroundLiveness.getThreadBackgroundLiveness(command.threadId) === "working"
              ? "busy"
              : idleOnlyStartState(thread);
          if (idleState !== "idle") return yield* reject(idleState);

          const targetModelSelection = command.modelSelection;
          if (
            thread === undefined ||
            !modelSelectionsEqual(thread.modelSelection, command.quotaRecovery.sourceModelSelection)
          ) {
            return yield* reject("source-changed");
          }
          if (
            targetModelSelection === undefined ||
            (command.quotaRecovery.expectedFailedTurnId === null &&
              targetModelSelection.instanceId ===
                command.quotaRecovery.sourceModelSelection.instanceId) ||
            !modelOptionsEqual(command.quotaRecovery.sourceModelSelection, targetModelSelection)
          ) {
            return yield* reject("target-incompatible");
          }
          const continuationPair = Option.isSome(providerService)
            ? yield* Effect.all([
                providerService.value.getInstanceInfo(
                  command.quotaRecovery.sourceModelSelection.instanceId,
                ),
                providerService.value.getInstanceInfo(targetModelSelection.instanceId),
              ]).pipe(Effect.option)
            : Option.none();
          if (Option.isNone(continuationPair)) return yield* reject("target-incompatible");
          const [sourceInstance, targetInstance] = continuationPair.value;
          // Codex accounts share a home; pooled Claude accounts bridge one another's
          // transcripts. Both continue only within one driver and continuation group.
          if (
            !sourceInstance.enabled ||
            !targetInstance.enabled ||
            !isPooledDriver(sourceInstance.driverKind) ||
            !sameContinuation(sourceInstance, targetInstance)
          ) {
            return yield* reject("target-incompatible");
          }

          const expectedFailedTurnId = command.quotaRecovery.expectedFailedTurnId;
          if (expectedFailedTurnId !== null) {
            if (
              thread.latestTurn?.turnId !== expectedFailedTurnId ||
              thread.latestTurn.state !== "error"
            ) {
              return yield* reject("failure-changed");
            }
            if (thread.session === null || thread.session.providerInstanceId === undefined) {
              return yield* reject("source-changed");
            }
            // Selection may already have moved while the failed native session
            // still belongs to the exhausted account. Verify its storage too.
            const failedInstance = Option.isSome(providerService)
              ? yield* providerService.value
                  .getInstanceInfo(thread.session.providerInstanceId)
                  .pipe(Effect.option)
              : Option.none();
            if (
              Option.isNone(failedInstance) ||
              !sameContinuation(failedInstance.value, targetInstance)
            )
              return yield* reject("target-incompatible");
            const cancellations = yield* sql<{ readonly present: number }>`
              SELECT 1 AS present FROM orchestration_events
              WHERE stream_id = ${command.threadId} AND aggregate_kind = 'thread'
                AND event_type IN ('thread.turn-interrupt-requested', 'thread.session-stop-requested')
                AND occurred_at >= ${thread.latestTurn.requestedAt}
              LIMIT 1
            `.pipe(
              Effect.mapError(
                toPersistenceSqlError("OrchestrationEngine.quotaRecoveryCancellation"),
              ),
            );
            if (cancellations.length > 0) return yield* reject("failure-changed");
            const evidenceRows = yield* sql<{ readonly payloadJson: string }>`
              SELECT payload_json AS "payloadJson"
              FROM projection_thread_activities
              WHERE thread_id = ${command.threadId}
                AND turn_id = ${expectedFailedTurnId}
                AND kind = 'runtime.error'
              ORDER BY sequence DESC, created_at DESC, activity_id DESC
              LIMIT 32
            `.pipe(
              Effect.mapError(toPersistenceSqlError("OrchestrationEngine.quotaRecoveryEvidence")),
            );
            const sessionPayload =
              (thread.session.status === "error" || thread.session.status === "stopped") &&
              thread.session.providerName !== null &&
              thread.session.lastError !== null &&
              thread.session.updatedAt >= thread.latestTurn.requestedAt
                ? encodeQuotaEvidence({
                    provider: thread.session.providerName,
                    message: thread.session.lastError,
                  })
                : null;
            // A signed-out account is an account failure too: move to another account.
            if (
              classifyQuotaEvidence(
                evidenceRows.map((row) => row.payloadJson),
                sessionPayload,
              ) !== 1 &&
              classifySignInEvidence(evidenceRows.map((row) => row.payloadJson)) !== 1
            ) {
              return yield* reject("quota-unconfirmed");
            }
          }
        }

        if (
          (command.type === "thread.turn.start" || command.type === "thread.archive") &&
          command.expectedProjectId !== undefined
        ) {
          const current = yield* projectionSnapshotQuery.getThreadShellById(command.threadId);
          if (Option.isNone(current) || current.value.projectId !== command.expectedProjectId) {
            return yield* new OrchestrationThreadNotIdleError({
              commandId: command.commandId,
              threadId: command.threadId,
              noWrite: true,
              reason: "project-changed",
            });
          }
        }
        if (command.type === "thread.archive" && command.requireIdle === true) {
          const pending = yield* sql<{ readonly present: number }>`
            SELECT 1 AS present FROM projection_turns
            WHERE thread_id = ${command.threadId} AND state IN ('pending', 'running') LIMIT 1
          `.pipe(Effect.mapError(toPersistenceSqlError("OrchestrationEngine.idleOnlyArchive")));
          const shell = yield* projectionSnapshotQuery.getThreadShellById(command.threadId);
          const state =
            pending.length > 0 ? "busy" : idleOnlyArchiveState(Option.getOrUndefined(shell));
          if (state !== "idle") {
            return yield* new OrchestrationThreadNotIdleError({
              commandId: command.commandId,
              threadId: command.threadId,
              noWrite: true,
              reason: state,
            });
          }
        }

        if (
          command.type === "thread.turn.start" &&
          (command.requireIdle === true || recoveringStartFailure || supersedingFailedStart)
        ) {
          const pending = yield* sql<{ readonly present: number }>`
            SELECT 1 AS present FROM projection_turns
            WHERE thread_id = ${command.threadId} AND state IN ('pending', 'running') LIMIT 1
          `.pipe(Effect.mapError(toPersistenceSqlError("OrchestrationEngine.idleOnlyStart")));
          // A person's queued messages run before automatic deliveries.
          const personQueued =
            command.quotaRecovery === undefined &&
            !recoveringStartFailure &&
            !supersedingFailedStart &&
            (commandReadModel.threads.find((thread) => thread.id === command.threadId)
              ?.queuedMessages?.length ?? 0) > 0;
          const shell = yield* projectionSnapshotQuery.getThreadShellById(command.threadId);
          const thread = Option.getOrUndefined(shell);
          let state: ReturnType<typeof idleOnlyStartState> =
            pending.length > 0 || personQueued
              ? "busy"
              : recoveringStartFailure || supersedingFailedStart
                ? "idle"
                : idleOnlyStartState(thread);
          // A latest message steered into a turn that then settled without recording it
          // (an error turn, say) was still adopted once the provider took it in; without
          // this the seat stayed busy for good.
          if (
            state === "busy" &&
            pending.length === 0 &&
            !personQueued &&
            latestMessageAdopted(thread, {
              messageAt: thread?.latestUserMessageAt ?? "",
              acceptedAt: "",
            })
          ) {
            const receipt = yield* sql<{ readonly messageAt: string; readonly acceptedAt: string }>`
              SELECT m.created_at AS "messageAt", a.created_at AS "acceptedAt"
              FROM (
                SELECT message_id, created_at FROM projection_thread_messages
                WHERE thread_id = ${command.threadId} AND role = 'user'
                ORDER BY created_at DESC, message_id DESC LIMIT 1
              ) m
              JOIN projection_thread_activities a ON a.thread_id = ${command.threadId}
                AND a.kind = 'provider.turn.input.accepted'
                AND a.created_at >= m.created_at
                AND json_extract(a.payload_json, '$.requestId') = m.message_id
              ORDER BY a.sequence DESC LIMIT 1
            `.pipe(Effect.mapError(toPersistenceSqlError("OrchestrationEngine.idleOnlyStart")));
            if (latestMessageAdopted(thread, receipt[0])) state = "idle";
          }
          if (state !== "idle") {
            return yield* new OrchestrationThreadNotIdleError({
              commandId: command.commandId,
              threadId: command.threadId,
              noWrite: true,
              reason: state,
            });
          }
        }

        if (
          envelope.command.type === "thread.auto-settle" &&
          (yield* eventStore.hasEventAfter({
            aggregateKind: "thread",
            aggregateId: envelope.command.threadId,
            sequenceExclusive: envelope.command.snapshotSequence,
          }))
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: envelope.command.type,
            detail: `thread ${envelope.command.threadId} changed before automatic settlement`,
          });
        }

        // The decider compares the lookup inputs. Only recreation needs an
        // event check, since it can reset a thread to the same field values.
        if (
          envelope.command.type === "thread.pull-request.sync" &&
          (yield* eventStore.hasEventAfter({
            aggregateKind: "thread",
            aggregateId: envelope.command.threadId,
            sequenceExclusive: envelope.command.snapshotSequence,
            type: "thread.created",
          }))
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: envelope.command.type,
            detail: `thread ${envelope.command.threadId} was recreated before pull request discovery`,
          });
        }

        if (
          envelope.command.type === "thread.auto-settle" &&
          threadBackgroundLiveness.getThreadBackgroundLiveness(envelope.command.threadId) !== null
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: envelope.command.type,
            detail: `thread ${envelope.command.threadId} has live background work`,
          });
        }

        // Command snapshots omit activities at startup and cap them while running.
        // Read this request's durable state before deciding how to send the answer.
        const userInputActivity =
          envelope.command.type === "thread.user-input.respond" ||
          envelope.command.type === "thread.user-input.dismiss"
            ? yield* projectionSnapshotQuery.getUserInputActivity(envelope.command)
            : Option.none();
        // Queue-by-default and drains need to know whether a turn is in
        // flight: a pending/running turn row or a starting/running session.
        const threadBusy =
          (command.type === "thread.turn.start" && isQueueableTurnStart(command)) ||
          command.type === "thread.queue.drain"
            ? yield* Effect.gen(function* () {
                const inFlight = yield* sql<{ readonly present: number }>`
                  SELECT 1 AS present FROM projection_turns
                  WHERE thread_id = ${command.threadId} AND state IN ('pending', 'running') LIMIT 1
                `.pipe(Effect.mapError(toPersistenceSqlError("OrchestrationEngine.threadBusy")));
                const session = commandReadModel.threads.find(
                  (thread) => thread.id === command.threadId,
                )?.session;
                return inFlight.length > 0 || isSessionBusy(session);
              })
            : false;
        const settings = yield* accountSettings.getSettings.pipe(Effect.orDie);
        const presets = settings.aiAccountPresets;
        const relaySource =
          envelope.command.type === "thread.turn.start"
            ? envelope.command.sourceThreadMessage?.threadId
            : undefined;
        const relaySourceProjectId =
          relaySource === undefined
            ? undefined
            : commandReadModel.threads.find((thread) => thread.id === relaySource)?.projectId;
        const relayTargetThreadId =
          envelope.command.type === "thread.turn.start" ? envelope.command.threadId : undefined;
        const relayTargetProjectId = commandReadModel.threads.find(
          (thread) => thread.id === relayTargetThreadId,
        )?.projectId;
        const eventBase = yield* decideOrchestrationCommand({
          command,
          ...(envelope.origin !== undefined ? { origin: envelope.origin } : {}),
          crossProjectThreadRelayAllowed:
            relaySourceProjectId !== undefined &&
            relayTargetProjectId !== undefined &&
            boardMessageProjects(environment.TURNLESS_EXPERIMENT_ROOT, relaySourceProjectId).has(
              relayTargetProjectId,
            ),
          readModel: {
            ...commandReadModel,
            projects: commandReadModel.projects.map((project) =>
              withAiAccountScope(project, presets),
            ),
          },
          ...(Option.isSome(userInputActivity)
            ? { userInputActivity: userInputActivity.value }
            : {}),
          threadBusy,
        }).pipe(
          Effect.provideService(Crypto.Crypto, crypto),
          Effect.mapError((cause) =>
            isOrchestrationCommandRejection(cause)
              ? cause
              : new OrchestrationCommandInvariantError({
                  commandType: envelope.command.type,
                  detail: "Failed to generate an event identifier.",
                  cause,
                }),
          ),
        );
        const directChat =
          envelope.directClient === true &&
          command.type === "thread.turn.start" &&
          command.requireIdle !== true &&
          command.quotaRecovery === undefined &&
          command.startFailureRecovery === undefined &&
          command.failedStartSupersession === undefined;
        const dispatchedQueuedMessage =
          command.type === "thread.queue.steer" || command.type === "thread.queue.drain"
            ? commandReadModel.threads
                .find((thread) => thread.id === command.threadId)
                ?.queuedMessages?.find((entry) =>
                  command.type === "thread.queue.steer"
                    ? entry.messageId === command.messageId
                    : true,
                )
            : undefined;
        const directQueuedStart =
          dispatchedQueuedMessage?.directChat === true ||
          (command.type === "thread.queue.steer" && envelope.directClient === true);
        const plannedEvents = (Array.isArray(eventBase) ? eventBase : [eventBase]).map(
          (rawEvent) => {
            // A conversation opened by the user is a chat with its company's configured access.
            if (rawEvent.type === "thread.created" && envelope.directClient === true) {
              return {
                ...rawEvent,
                payload: {
                  ...rawEvent.payload,
                  kind: "chat" as const,
                  ...(legacyProjects.has(rawEvent.payload.projectId)
                    ? { legacyAccess: true as const }
                    : {}),
                },
              };
            }
            if (rawEvent.type === "thread.message-queued" && directChat) {
              return { ...rawEvent, payload: { ...rawEvent.payload, directChat: true as const } };
            }
            const event =
              (directChat || directQueuedStart) && rawEvent.type === "thread.turn-start-requested"
                ? { ...rawEvent, metadata: { ...rawEvent.metadata, directChat: true as const } }
                : rawEvent;
            return event.type === "thread.turn-start-requested" &&
              command.type === "thread.turn.start" &&
              isTurnlessDelivery(command.commandId)
              ? { ...event, payload: { ...event.payload, requiresTurnlessTool: true as const } }
              : event;
          },
        );
        // Stamp the dispatching client's origin onto every event the command
        // produced. The decider stays pure; attribution is an engine concern.
        const eventBases =
          envelope.origin === undefined
            ? plannedEvents
            : plannedEvents.map((planned) => ({
                ...planned,
                metadata: { ...planned.metadata, origin: envelope.origin },
              }));
        const committedCommand = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const committedEvents: OrchestrationEvent[] = [];
              const attachmentCleanups: Effect.Effect<void>[] = [];
              let nextCommandReadModel = commandReadModel;
              const retainedHistoryIds = new Set<string>();
              if (command.type === "thread.history.reconcile") {
                const binding = yield* sql<{ readonly valid: number }>`
                  SELECT 1 AS valid FROM provider_session_runtime
                  WHERE thread_id = ${command.threadId} AND provider_name = 'codex'
                    AND provider_instance_id = ${command.expectedProviderInstanceId}
                    AND (status = 'stopped' OR (
                      status = 'running'
                      AND json_type(runtime_payload_json, '$.activeTurnId') = 'null'
                      AND EXISTS (
                        SELECT 1 FROM projection_thread_sessions s
                        WHERE s.thread_id = provider_session_runtime.thread_id
                          AND s.provider_name = 'codex'
                          AND s.provider_instance_id = provider_session_runtime.provider_instance_id
                          AND s.status = 'ready' AND s.active_turn_id IS NULL
                      )
                    ))
                    AND json_extract(resume_cursor_json, '$.threadId') = ${command.expectedProviderSessionId}
                `;
                const pending = yield* sql<{ readonly present: number }>`
                  SELECT 1 AS present FROM projection_turns
                  WHERE thread_id = ${command.threadId} AND state IN ('pending', 'running') LIMIT 1
                `;
                if (binding.length !== 1 || pending.length !== 0) {
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail:
                      "History refresh requires the same idle Codex binding and no pending turns.",
                  });
                }
                const retained = yield* sql<{
                  readonly messageId: string;
                  readonly threadId: string;
                  readonly role: string;
                  readonly text: string;
                  readonly createdAt: string;
                }>`
                  SELECT message_id AS "messageId", thread_id AS "threadId", role, text,
                    created_at AS "createdAt" FROM projection_thread_messages
                  WHERE message_id IN (SELECT value FROM json_each(${encodeHistoryIds(command.messages.map((message) => message.messageId))}))
                `;
                for (const existing of retained) {
                  const incoming = command.messages.find(
                    (message) => message.messageId === existing.messageId,
                  )!;
                  if (
                    existing.threadId !== command.threadId ||
                    existing.role !== incoming.role ||
                    existing.text !== incoming.text ||
                    existing.createdAt !== incoming.createdAt
                  ) {
                    return yield* new OrchestrationCommandInvariantError({
                      commandType: command.type,
                      detail:
                        "Imported message conflicts with durable history; nothing was changed.",
                    });
                  }
                  retainedHistoryIds.add(existing.messageId);
                }
              }

              for (const nextEvent of eventBases) {
                if (
                  command.type === "thread.history.reconcile" &&
                  nextEvent.type === "thread.message-sent" &&
                  retainedHistoryIds.has(nextEvent.payload.messageId)
                )
                  continue;
                const savedEvent = yield* eventStore.append(nextEvent);
                nextCommandReadModel = yield* projectEvent(nextCommandReadModel, savedEvent);
                const cleanup = yield* projectionPipeline.projectEventDeferred(savedEvent);
                attachmentCleanups.push(cleanup);
                committedEvents.push(savedEvent);
              }

              const lastSavedEvent = committedEvents.at(-1) ?? null;
              if (lastSavedEvent === null && command.type === "thread.history.reconcile") {
                yield* commandReceiptRepository.upsert({
                  commandId: command.commandId,
                  aggregateKind: "thread",
                  aggregateId: command.threadId,
                  acceptedAt: DateTime.formatIso(yield* DateTime.now),
                  resultSequence: commandReadModel.snapshotSequence,
                  status: "accepted",
                  error: null,
                });
                return {
                  committedEvents,
                  attachmentCleanups,
                  lastSequence: commandReadModel.snapshotSequence,
                  nextCommandReadModel,
                } as const;
              }
              if (lastSavedEvent === null) {
                return yield* new OrchestrationCommandInvariantError({
                  commandType: envelope.command.type,
                  detail: "Command produced no events.",
                });
              }

              yield* commandReceiptRepository.upsert({
                commandId: envelope.command.commandId,
                aggregateKind: lastSavedEvent.aggregateKind,
                aggregateId: lastSavedEvent.aggregateId,
                acceptedAt: lastSavedEvent.occurredAt,
                resultSequence: lastSavedEvent.sequence,
                status: "accepted",
                error: null,
              });
              // Failure rolls back the event and receipt together.
              return {
                committedEvents,
                attachmentCleanups,
                lastSequence: lastSavedEvent.sequence,
                nextCommandReadModel,
              } as const;
            }),
          )
          .pipe(
            Effect.catchTag("SqlError", (sqlError) =>
              Effect.fail(
                toPersistenceSqlError("OrchestrationEngine.processEnvelope:transaction")(sqlError),
              ),
            ),
          );

        const previousCommandReadModel = commandReadModel;
        commandReadModel = committedCommand.nextCommandReadModel;
        for (const cleanup of committedCommand.attachmentCleanups) {
          yield* cleanup;
        }
        for (const [index, event] of committedCommand.committedEvents.entries()) {
          if (
            event.type === "thread.session-set" &&
            event.payload.session.status !== "running" &&
            previousCommandReadModel.threads.some(
              (thread) =>
                thread.id === event.payload.threadId && thread.session?.status === "running",
            )
          ) {
            // Closing through the server manager is thread-scoped; its normal
            // closed event tears down the matching desktop webviews.
            if (Option.isSome(previewManager)) {
              yield* previewManager.value.close({ threadId: event.payload.threadId }).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("failed to close previews after turn end", {
                    threadId: event.payload.threadId,
                    cause,
                  }),
                ),
              );
            }
          }
          yield* PubSub.publish(eventPubSub, event);
          if (index === 0) {
            yield* Metric.update(
              Metric.withAttributes(
                orchestrationCommandAckDuration,
                metricAttributes({
                  ...baseMetricAttributes,
                  ackEventType: event.type,
                }),
              ),
              Duration.millis(Math.max(0, (yield* Clock.currentTimeMillis) - envelope.startedAtMs)),
            );
          }
        }
        return { sequence: committedCommand.lastSequence };
      }).pipe(Effect.withSpan(`orchestration.command.${envelope.command.type}`)),
    ).pipe(
      Effect.flatMap((exit) =>
        Effect.gen(function* () {
          const outcome = Exit.isSuccess(exit)
            ? "success"
            : Cause.hasInterruptsOnly(exit.cause)
              ? "interrupt"
              : "failure";
          yield* Metric.update(
            Metric.withAttributes(
              orchestrationCommandDuration,
              metricAttributes(baseMetricAttributes),
            ),
            Duration.millis(Math.max(0, (yield* Clock.currentTimeMillis) - processingStartedAtMs)),
          );
          yield* Metric.update(
            Metric.withAttributes(
              orchestrationCommandsTotal,
              metricAttributes({
                ...baseMetricAttributes,
                outcome,
              }),
            ),
            1,
          );

          if (Exit.isSuccess(exit)) {
            yield* Deferred.succeed(envelope.result, exit.value);
            return;
          }

          const error = Cause.squash(exit.cause) as OrchestrationDispatchError;
          if (
            !isOrchestrationCommandPreviouslyRejectedError(error) &&
            !isOrchestrationCommandIdConflictError(error) &&
            !isThreadNotIdleError(error) &&
            !isQuotaRecoveryRejectedError(error) &&
            !isAdmissionsPausedError(error)
          ) {
            yield* reconcileReadModelAfterDispatchFailure.pipe(
              Effect.catch(() =>
                Effect.logWarning(
                  "failed to reconcile orchestration read model after dispatch failure",
                ).pipe(
                  Effect.annotateLogs({
                    commandId: envelope.command.commandId,
                    snapshotSequence: commandReadModel.snapshotSequence,
                  }),
                ),
              ),
            );

            if (isOrchestrationCommandRejection(error)) {
              yield* commandReceiptRepository
                .upsert({
                  commandId: envelope.command.commandId,
                  aggregateKind: aggregateRef.aggregateKind,
                  aggregateId: aggregateRef.aggregateId,
                  acceptedAt: yield* nowIso,
                  resultSequence: commandReadModel.snapshotSequence,
                  status: "rejected",
                  error: error.message,
                })
                .pipe(Effect.catch(() => Effect.void));
            }
          }

          yield* Deferred.fail(envelope.result, error);
        }),
      ),
    );
  };

  yield* projectionPipeline.bootstrap;
  commandReadModel = yield* projectionSnapshotQuery.getCommandReadModel();
  const bootSequence = commandReadModel.snapshotSequence;

  const worker = Effect.forever(
    Queue.take(commandQueue).pipe(Effect.flatMap((operation) => operation)),
  );
  yield* Effect.forkScoped(worker);
  yield* Effect.logDebug("orchestration engine started").pipe(
    Effect.annotateLogs({ sequence: commandReadModel.snapshotSequence }),
  );

  const readEvents: OrchestrationEngineShape["readEvents"] = (fromSequenceExclusive, limit) =>
    eventStore.readFromSequence(fromSequenceExclusive, limit);

  const readThreadEvents: OrchestrationEngineShape["readThreadEvents"] = ({ threadId, ...range }) =>
    eventStore.readAggregateRange({ ...range, aggregateKind: "thread", aggregateId: threadId });

  const getThreadReplayStats: OrchestrationEngineShape["getThreadReplayStats"] = ({
    threadId,
    ...range
  }) =>
    eventStore.getAggregateReplayStats({
      ...range,
      aggregateKind: "thread",
      aggregateId: threadId,
    });

  const dispatch: OrchestrationEngineShape["dispatch"] = (command, options) => {
    const enqueue = Effect.gen(function* () {
      const result = yield* Deferred.make<{ sequence: number }, OrchestrationDispatchError>();
      yield* Queue.offer(
        commandQueue,
        processEnvelope({
          command,
          origin: options?.origin,
          directClient: options?.directClient === true,
          result,
          startedAtMs: yield* Clock.currentTimeMillis,
        }),
      );
      return result;
    });
    return enqueue.pipe(Effect.flatMap(Deferred.await));
  };

  const withTaskResolutionGuard: NonNullable<
    OrchestrationEngineShape["withTaskResolutionGuard"]
  > = <A, E>(operation: Effect.Effect<A, E>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const result = yield* Deferred.make<A, E>();
        let started = false;
        let cancelled = false;
        yield* Queue.offer(
          commandQueue,
          Effect.uninterruptibleMask((restoreOperation) =>
            Effect.gen(function* () {
              // Check and mark without yielding, so cancellation cannot race
              // between accepting this operation and beginning its proof read.
              if (cancelled) return;
              started = true;
              const exit = yield* Effect.exit(restoreOperation(operation));
              yield* Deferred.done(result, exit);
            }),
          ),
        );
        return yield* restore(Deferred.await(result)).pipe(
          Effect.onInterrupt(() =>
            Effect.suspend(() => {
              if (!started) {
                cancelled = true;
                return Effect.void;
              }
              // A started Board CAS may already have written. Settle it before
              // releasing the caller, rather than leaving a delayed mutation.
              return Effect.exit(Deferred.await(result)).pipe(Effect.asVoid);
            }),
          ),
        );
      }),
    );

  const readAdmissions: OrchestrationEngineShape["readAdmissions"] = Effect.gen(function* () {
    const result = yield* Deferred.make<AdmissionBarrierState>();
    yield* Queue.offer(
      commandQueue,
      Effect.sync(() => admissionBarrier).pipe(
        Effect.flatMap((state) => Deferred.succeed(result, state)),
        Effect.asVoid,
      ),
    );
    return yield* Deferred.await(result);
  });

  const pauseAdmissions: NonNullable<OrchestrationEngineShape["pauseAdmissions"]> = (
    ownerToken,
    expectedGeneration,
  ) =>
    Effect.gen(function* () {
      if (ownerToken.trim() === "")
        return yield* new AdmissionBarrierConflictError({
          expectedGeneration: admissionBarrier.generation,
          actualGeneration: admissionBarrier.generation,
          paused: admissionBarrier.paused,
        });
      const result = yield* Deferred.make<
        AdmissionBarrierState,
        AdmissionBarrierConflictError | PersistenceSqlError
      >();
      yield* Queue.offer(
        commandQueue,
        Effect.gen(function* () {
          const exit = yield* Effect.exit(
            Effect.gen(function* () {
              if (
                expectedGeneration !== undefined &&
                admissionBarrier.generation !== expectedGeneration
              )
                return yield* new AdmissionBarrierConflictError({
                  expectedGeneration,
                  actualGeneration: admissionBarrier.generation,
                  paused: admissionBarrier.paused,
                });
              if (admissionBarrier.paused) {
                if (admissionBarrier.ownerToken === ownerToken) return admissionBarrier;
                return yield* new AdmissionBarrierConflictError({
                  expectedGeneration: admissionBarrier.generation,
                  actualGeneration: admissionBarrier.generation,
                  paused: true,
                });
              }
              const next: AdmissionBarrierState = {
                generation: admissionBarrier.generation + 1,
                paused: true,
                ownerToken,
                lastAdmittedSequence: commandReadModel.snapshotSequence,
                changedAt: yield* nowIso,
              };
              const updated = yield* sql<{
                generation: number;
              }>`UPDATE orchestration_admission_barrier SET generation = ${next.generation}, paused = 1, owner_token = ${ownerToken}, last_admitted_sequence = ${next.lastAdmittedSequence}, changed_at = ${next.changedAt} WHERE id = 1 AND generation = ${admissionBarrier.generation} AND paused = 0 RETURNING generation`;
              if (updated.length !== 1)
                return yield* new AdmissionBarrierConflictError({
                  expectedGeneration: admissionBarrier.generation,
                  actualGeneration: admissionBarrier.generation,
                  paused: true,
                });
              admissionBarrier = next;
              resumeSignal = yield* Deferred.make<void>();
              if (ownerToken.startsWith("desktop-update:")) {
                // Owned by the engine, not the HTTP request: an abandoned caller
                // cannot leave admissions paused. Repeated begin returns above
                // without renewing this lease. CAS protects later pause owners.
                yield* Effect.forkIn(
                  Effect.sleep(DESKTOP_UPDATE_PAUSE_TTL).pipe(
                    Effect.andThen(
                      resumeAdmissions(next.generation, ownerToken).pipe(
                        Effect.catchIf(isAdmissionBarrierConflictError, () => Effect.void),
                        Effect.tapError((cause) =>
                          Effect.logWarning("Could not expire desktop update pause; retrying", {
                            cause,
                          }),
                        ),
                        Effect.retry({ schedule: Schedule.spaced("1 second") }),
                      ),
                    ),
                  ),
                  engineScope,
                );
              }
              return next;
            }).pipe(
              Effect.mapError((error) =>
                isAdmissionBarrierConflictError(error)
                  ? error
                  : toPersistenceSqlError("OrchestrationEngine.pauseAdmissions")(error),
              ),
            ),
          );
          yield* Deferred.done(result, exit);
        }),
      );
      return yield* Deferred.await(result);
    });

  const resumeAdmissions: NonNullable<OrchestrationEngineShape["resumeAdmissions"]> = (
    expectedGeneration,
    ownerToken,
  ) =>
    Effect.gen(function* () {
      const result = yield* Deferred.make<
        AdmissionBarrierState,
        AdmissionBarrierConflictError | PersistenceSqlError
      >();
      yield* Queue.offer(
        commandQueue,
        Effect.gen(function* () {
          const exit = yield* Effect.exit(
            Effect.gen(function* () {
              if (
                admissionBarrier.generation !== expectedGeneration ||
                !admissionBarrier.paused ||
                admissionBarrier.ownerToken !== ownerToken
              ) {
                return yield* new AdmissionBarrierConflictError({
                  expectedGeneration,
                  actualGeneration: admissionBarrier.generation,
                  paused: admissionBarrier.paused,
                });
              }
              const next: AdmissionBarrierState = {
                generation: admissionBarrier.generation,
                paused: false,
                ownerToken: null,
                lastAdmittedSequence: admissionBarrier.lastAdmittedSequence,
                changedAt: yield* nowIso,
              };
              const updated = yield* sql<{
                generation: number;
              }>`UPDATE orchestration_admission_barrier SET paused = 0, owner_token = NULL, changed_at = ${next.changedAt} WHERE id = 1 AND generation = ${expectedGeneration} AND owner_token = ${ownerToken} AND paused = 1 RETURNING generation`;
              if (updated.length !== 1)
                return yield* new AdmissionBarrierConflictError({
                  expectedGeneration,
                  actualGeneration: admissionBarrier.generation,
                  paused: admissionBarrier.paused,
                });
              admissionBarrier = next;
              const signal = resumeSignal;
              resumeSignal = null;
              if (signal !== null) yield* Deferred.succeed(signal, undefined);
              return next;
            }).pipe(
              Effect.mapError((error) =>
                isAdmissionBarrierConflictError(error)
                  ? error
                  : toPersistenceSqlError("OrchestrationEngine.resumeAdmissions")(error),
              ),
            ),
          );
          yield* Deferred.done(result, exit);
        }),
      );
      return yield* Deferred.await(result);
    });

  const awaitAdmissionsOpen: OrchestrationEngineShape["awaitAdmissionsOpen"] = Effect.gen(
    function* () {
      const signal = yield* Deferred.make<Deferred.Deferred<void> | null>();
      yield* Queue.offer(
        commandQueue,
        Effect.sync(() => resumeSignal).pipe(
          Effect.flatMap((pending) => Deferred.succeed(signal, pending)),
          Effect.asVoid,
        ),
      );
      const pending = yield* Deferred.await(signal);
      if (pending !== null) yield* Deferred.await(pending);
    },
  );

  return {
    withTaskResolutionGuard,
    pauseAdmissions,
    resumeAdmissions,
    readAdmissions,
    awaitAdmissionsOpen,
    readEvents,
    readThreadEvents,
    getThreadReplayStats,
    dispatch,
    subscribeDomainEvents: PubSub.subscribe(eventPubSub).pipe(Effect.map(Stream.fromSubscription)),
    // Each access creates a fresh PubSub subscription so that multiple
    // consumers (wsServer, ProviderRuntimeIngestion, CheckpointReactor, etc.)
    // each independently receive all domain events.
    get streamDomainEvents(): OrchestrationEngineShape["streamDomainEvents"] {
      return Stream.fromPubSub(eventPubSub);
    },
    // The command read model's snapshotSequence tracks the latest committed
    // event sequence (updated on the worker fiber). A plain property read is a
    // consistent, committed value — reassignment of `commandReadModel` is
    // atomic on the single-threaded event loop.
    bootSequence,
    latestSequence: Effect.sync(() => commandReadModel.snapshotSequence),
  } satisfies OrchestrationEngineShape;
});

export const OrchestrationEngineLive = Layer.effect(
  OrchestrationEngineService,
  makeOrchestrationEngine,
);
