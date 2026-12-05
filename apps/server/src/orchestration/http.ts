import { SUBSCRIPTION_POOLING_INCLUDED } from "@t3tools/contracts";
import { withoutAgentRuns } from "../mcp/agentRunSeats.ts";
import { withConversationKinds } from "../board/ConversationKind.ts";
import { ProviderCommandReactor } from "./Services/ProviderCommandReactor.ts";
import { handleDesktopUpdateDrain } from "../desktopUpdate/updateDrain.ts";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentHttpApi,
  EventId,
  OrchestrationQuotaRecoveryRejectedError,
  OrchestrationThreadNotIdleError,
  OrchestrationAdmissionsPausedError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";

import { projectThreadDetailSnapshot } from "./ActivityPayloadProjection.ts";
import { cleanupFailedUploadedAttachments, normalizeDispatchCommand } from "./Normalizer.ts";
import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  failEnvironmentNotFound,
  requireEnvironmentScope,
} from "../auth/http.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import {
  isProjectProviderInstanceAllowed,
  resolveTurnProviderInstanceId,
} from "./ProjectProviderPolicy.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";

const isThreadNotIdleError = Schema.is(OrchestrationThreadNotIdleError);
const isAdmissionsPausedError = Schema.is(OrchestrationAdmissionsPausedError);
const isQuotaRecoveryRejectedError = Schema.is(OrchestrationQuotaRecoveryRejectedError);

export const orchestrationHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "orchestration",
  Effect.fnUntraced(function* (handlers) {
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const orchestrationEngine = yield* OrchestrationEngineService;
    const providerService = yield* Effect.serviceOption(ProviderService);
    const providerReactor = yield* Effect.serviceOption(ProviderCommandReactor);

    return handlers
      .handle(
        "desktopUpdateDrain",
        Effect.fn("environment.orchestration.desktopUpdateDrain")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          // Maintenance control requires the administrative access-management scope.
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          if (Option.isNone(providerReactor) || Option.isNone(providerService))
            return yield* failEnvironmentInvalidRequest("invalid_command");
          return yield* handleDesktopUpdateDrain(
            orchestrationEngine,
            args.payload,
            providerReactor.value,
            providerService.value,
          ).pipe(Effect.catch(() => failEnvironmentInvalidRequest("invalid_command")));
        }),
      )
      .handle(
        "capabilities",
        Effect.fn("environment.orchestration.capabilities")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return {
            idleOnlyTurnStart: 1 as const,
            projectBoundTurnStart: 1 as const,
            snapshotBoundTurnStart: 1 as const,
            startFailureRecovery: 1 as const,
            quotaRecovery: 1 as const,
            pendingQuotaRecovery: 1 as const,
            nativeAccountPooling: 1 as const,
            taskBoardAdmission: 1 as const,
            boardProjectAdmission: 1 as const,
            boardToolAdmission: 1 as const,
            codexCrossInstanceResume: 1 as const,
            projectAccountScope: 1 as const,
            codexSubscriptionPolicy: 1 as const,
            ...(SUBSCRIPTION_POOLING_INCLUDED &&
            process.env.TURNLESS_SUBSCRIPTION_POOLING_DEFAULT === "true"
              ? { subscriptionAccountPooling: 1 as const }
              : {}),
            projectAccountPresets: 1 as const,
            skillInventory: 1 as const,
            skillRoleDelivery: 1 as const,
          };
        }),
      )
      .handle(
        "toolReadiness",
        Effect.fn("environment.orchestration.toolReadiness")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const threads = yield* Effect.forEach(
            [...new Set(args.payload.threadIds)],
            (threadId) =>
              Effect.gen(function* () {
                const found = yield* projectionSnapshotQuery.getThreadShellById(threadId);
                if (Option.isNone(found) || found.value.archivedAt !== null)
                  return { threadId, state: "unavailable" as const, reason: "thread-unavailable" };
                const thread = found.value;
                const providerInstanceId = resolveTurnProviderInstanceId(thread, undefined);
                const binding = {
                  threadId,
                  projectId: thread.projectId,
                  providerInstanceId,
                };
                const project = yield* projectionSnapshotQuery.getProjectShellById(
                  thread.projectId,
                );
                if (Option.isNone(project))
                  return {
                    ...binding,
                    state: "unavailable" as const,
                    reason: "project-unavailable",
                  };
                if (!isProjectProviderInstanceAllowed(project.value, providerInstanceId))
                  return {
                    ...binding,
                    state: "unavailable" as const,
                    reason: "provider-not-allowed",
                  };
                if (
                  Option.isNone(providerService) ||
                  !providerService.value.getTurnlessToolReadiness
                )
                  return {
                    ...binding,
                    state: "unavailable" as const,
                    reason: "readiness-unavailable",
                  };
                const readiness = yield* providerService.value
                  .getTurnlessToolReadiness(threadId, providerInstanceId)
                  .pipe(
                    Effect.catch(() =>
                      Effect.succeed({ state: "unavailable" as const, reason: "readiness-failed" }),
                    ),
                  );
                return { ...binding, ...readiness };
              }).pipe(
                Effect.catch(() =>
                  Effect.succeed({
                    threadId,
                    state: "unavailable" as const,
                    reason: "readiness-failed",
                  }),
                ),
              ),
            { concurrency: 4 },
          );
          return { threads };
        }),
      )
      .handle(
        "snapshot",
        Effect.fn("environment.orchestration.snapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          // Serve the lightweight command read model (thread bodies empty)
          // instead of the fully hydrated snapshot. Hydrating every message
          // and activity payload in the database has OOM-killed servers, and
          // the route's only consumer (the project CLI) reads projects alone —
          // UI clients load the shell and per-thread snapshots instead.
          return yield* projectionSnapshotQuery
            .getCommandReadModel()
            .pipe(
              Effect.catch((cause) =>
                failEnvironmentInternal("orchestration_snapshot_failed", cause),
              ),
            );
        }),
      )
      .handle(
        "shellSnapshot",
        Effect.fn("environment.orchestration.shellSnapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* projectionSnapshotQuery
            .getShellSnapshot()
            .pipe(
              Effect.map((snapshot) => withConversationKinds(withoutAgentRuns(snapshot))),
              Effect.catch((cause) =>
                failEnvironmentInternal("orchestration_snapshot_failed", cause),
              ),
            );
        }),
      )
      .handle(
        "threadSnapshot",
        Effect.fn("environment.orchestration.threadSnapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const snapshot = yield* projectionSnapshotQuery
            .getThreadDetailSnapshot(
              args.params.threadId,
              args.payload.turnLimit === undefined
                ? undefined
                : {
                    turnLimit: args.payload.turnLimit,
                    ...(args.payload.beforeCursor !== undefined
                      ? { beforeCursor: args.payload.beforeCursor }
                      : {}),
                  },
            )
            .pipe(
              Effect.catch((cause) =>
                failEnvironmentInternal("orchestration_thread_snapshot_failed", cause),
              ),
            );
          if (Option.isNone(snapshot)) {
            return yield* failEnvironmentNotFound("thread_not_found");
          }
          return projectThreadDetailSnapshot(snapshot.value);
        }),
      )
      .handle(
        "dispatchIdle",
        Effect.fn("environment.orchestration.dispatchIdle")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          const command = args.payload;
          // A distinct endpoint fails closed even if the server is downgraded
          // after capability discovery. No bootstrap or attachment side effects.
          if (
            command.type !== "thread.turn.start" ||
            command.requireIdle !== true ||
            command.bootstrap !== undefined ||
            command.message.attachments.length > 0
          ) {
            return yield* failEnvironmentInvalidRequest("invalid_command");
          }
          const normalizedCommand = yield* normalizeDispatchCommand(command).pipe(
            Effect.catch(() => failEnvironmentInvalidRequest("invalid_command")),
          );
          return yield* orchestrationEngine.dispatch(normalizedCommand).pipe(
            Effect.catch((cause) =>
              Effect.gen(function* () {
                if (isThreadNotIdleError(cause) || isAdmissionsPausedError(cause))
                  return yield* cause;
                return yield* failEnvironmentInternal("orchestration_dispatch_failed", cause);
              }),
            ),
          );
        }),
      )
      .handle(
        "dispatchQuotaRecovery",
        Effect.fn("environment.orchestration.dispatchQuotaRecovery")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          const command = args.payload;
          if (
            command.quotaRecovery === undefined ||
            (command.type === "thread.turn.start" &&
              (command.requireIdle !== true ||
                command.bootstrap !== undefined ||
                command.message.attachments.length > 0))
          ) {
            return yield* failEnvironmentInvalidRequest("invalid_command");
          }
          const normalizedCommand = yield* normalizeDispatchCommand(command).pipe(
            Effect.catch(() => failEnvironmentInvalidRequest("invalid_command")),
          );
          return yield* orchestrationEngine.dispatch(normalizedCommand).pipe(
            Effect.catch((cause) =>
              Effect.gen(function* () {
                if (
                  isThreadNotIdleError(cause) ||
                  isQuotaRecoveryRejectedError(cause) ||
                  isAdmissionsPausedError(cause)
                ) {
                  return yield* cause;
                }
                return yield* failEnvironmentInternal("orchestration_dispatch_failed", cause);
              }),
            ),
          );
        }),
      )
      .handle(
        "quotaRecoveryStatus",
        Effect.fn("environment.orchestration.quotaRecoveryStatus")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          const status = args.payload;
          return yield* orchestrationEngine
            .dispatch({
              type: "thread.activity.append",
              commandId: status.commandId,
              threadId: status.threadId,
              activity: {
                id: EventId.make(status.commandId),
                tone: status.status === "selected" ? "info" : "error",
                kind: "quota.recovery",
                summary: status.summary,
                payload: { status: status.status },
                turnId: null,
                createdAt: status.createdAt,
              },
              createdAt: status.createdAt,
            })
            .pipe(
              Effect.catch((cause) =>
                failEnvironmentInternal("orchestration_dispatch_failed", cause),
              ),
            );
        }),
      )
      .handle(
        "dispatch",
        Effect.fn("environment.orchestration.dispatch")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          const normalizedCommand = yield* normalizeDispatchCommand(args.payload).pipe(
            Effect.catch(() => failEnvironmentInvalidRequest("invalid_command")),
          );
          return yield* orchestrationEngine.dispatch(normalizedCommand).pipe(
            Effect.tapError(() =>
              cleanupFailedUploadedAttachments(args.payload, normalizedCommand),
            ),
            Effect.catch((cause) =>
              Effect.gen(function* () {
                if (isThreadNotIdleError(cause) || isAdmissionsPausedError(cause))
                  return yield* cause;
                return yield* failEnvironmentInternal("orchestration_dispatch_failed", cause);
              }),
            ),
          );
        }),
      );
  }),
);
