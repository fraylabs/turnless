import { ApprovalRequestId, CommandId, ThreadId } from "@t3tools/contracts";
import { createHash } from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectBoardFailure } from "../../ProjectBoardService.ts";

const openRequests = Effect.fn("Turnless.openRequests")(function* (threadId: ThreadId) {
    const query = yield* ProjectionSnapshotQuery;
    const snapshot = Option.getOrUndefined(
      yield* query.getThreadDetailSnapshot(threadId).pipe(
        Effect.mapError((cause) =>
          new ProjectBoardFailure({
            code: "query_failed",
            detail: "Could not read pending requests for the agent.",
            cause,
          }),
        ),
      ),
    );
    const open = new Map<string, { kind: string; payload: Record<string, unknown> }>();
    if (!snapshot) return open;
    for (const activity of snapshot.thread.activities) {
      const payload =
        typeof activity.payload === "object" && activity.payload !== null
          ? (activity.payload as Record<string, unknown>)
          : {};
      const failedDetail = payload.detail;
      const requestId = typeof payload.requestId === "string" ? payload.requestId : null;
      if (!requestId) continue;
      if (activity.kind === "approval.requested" || activity.kind === "user-input.requested") {
        open.set(requestId, { kind: activity.kind, payload });
      } else if (activity.kind === "approval.resolved" || activity.kind === "user-input.resolved") {
        open.delete(requestId);
      } else if (
        (activity.kind === "provider.approval.respond.failed" ||
          activity.kind === "provider.user-input.respond.failed") &&
        typeof failedDetail === "string" &&
        [
          "stale pending approval request",
          "unknown pending approval request",
          "unknown pending permission request",
          "stale pending user-input request",
          "unknown pending user-input request",
          "unknown pending user input request",
          "unknown pending codex user input request",
        ].some((detail) => failedDetail.toLowerCase().includes(detail))
      ) {
        open.delete(requestId);
      }
    }
    return open;
});

const isMessageQuestion = (request: { kind: string; payload: Record<string, unknown> }) =>
  request.kind === "user-input.requested" && request.payload.responseMode === "message";

const dismissInput = Effect.fn("Turnless.dismissInput")(function* (
  threadId: ThreadId,
  requestId: string,
  commandId: string,
) {
  const engine = yield* OrchestrationEngineService;
  const suffix = createHash("sha256").update(requestId).digest("hex").slice(0, 32);
  yield* engine.dispatch({
    type: "thread.user-input.dismiss",
    commandId: CommandId.make(`${commandId}:dismiss-input:${suffix}`),
    threadId,
    requestId: ApprovalRequestId.make(requestId),
    createdAt: DateTime.formatIso(yield* DateTime.now),
  }).pipe(
    Effect.mapError((cause) =>
      new ProjectBoardFailure({
        code: "work_conflict",
        detail: "Could not dismiss an orphaned user-input request.",
        cause,
      }),
    ),
  );
});

/**
 * A message-mode question is answered by the seat's next message, and nobody watches
 * a seat's chat. When only such questions are open, dismiss them so a Board delivery
 * can start; returns 0 (and dismisses nothing) if any other request is open.
 * Callers must first prove the seat is otherwise idle.
 */
export const dismissMessageQuestions = Effect.fn("Turnless.dismissMessageQuestions")(
  function* (threadId: ThreadId, commandId: string) {
    const open = yield* openRequests(threadId);
    if (open.size === 0 || [...open.values()].some((request) => !isMessageQuestion(request)))
      return 0;
    for (const requestId of open.keys()) yield* dismissInput(threadId, requestId, commandId);
    return open.size;
  },
);

/**
 * Clear requests that can otherwise make an idle thread appear busy forever.
 * Callers must first prove there is no running/starting turn or background work.
 */
export const dismissOrphanedRequests = Effect.fn("Turnless.dismissOrphanedRequests")(
  function* (threadId: ThreadId, commandId: string) {
    const open = yield* openRequests(threadId);
    const engine = yield* OrchestrationEngineService;
    let dismissed = 0;
    for (const [requestId, request] of open) {
      const suffix = createHash("sha256").update(requestId).digest("hex").slice(0, 32);
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      if (request.kind === "user-input.requested") {
        // Native callback requests still have a provider waiting for an answer.
        if (!isMessageQuestion(request)) continue;
        yield* dismissInput(threadId, requestId, commandId);
      } else {
        yield* engine.dispatch({
          type: "thread.approval.respond",
          commandId: CommandId.make(`${commandId}:cancel-approval:${suffix}`),
          threadId,
          requestId: ApprovalRequestId.make(requestId),
          decision: "cancel",
          createdAt,
        }).pipe(
          Effect.mapError((cause) =>
            new ProjectBoardFailure({
              code: "work_conflict",
              detail: "Could not cancel an orphaned approval request.",
              cause,
            }),
          ),
        );
      }
      dismissed++;
    }
    return dismissed;
  },
);
