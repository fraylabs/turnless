import { createHash } from "node:crypto";
import { CommandId, EventId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectBoardFailure } from "../../ProjectBoardService.ts";

/** Clear only accepted, unclaimed capacity waits proven by one detail snapshot. */
export const clearCapacityWaits = Effect.fn("Turnless.clearCapacityWaits")(
  function* (threadId: ThreadId, operationKey: string) {
    const query = yield* ProjectionSnapshotQuery;
    const snapshot = Option.getOrUndefined(
      yield* query.getThreadDetailSnapshot(threadId).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectBoardFailure({
              code: "query_failed",
              detail: "Could not check whether the agent is held on provider capacity.",
              cause,
            }),
        ),
      ),
    );
    const waits = snapshot?.capacityWaits ?? [];
    if (waits.length === 0) return 0;

    const engine = yield* OrchestrationEngineService;
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    for (const wait of waits) {
      const suffix = createHash("sha256")
        .update(`${operationKey}:${wait.commandId}:${wait.messageId}:${wait.eventId}`)
        .digest("hex");
      const detail = "Capacity wait cleared by an administrator; the queued message may retry.";
      yield* engine
        .dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`capacity-wait-clear:${suffix}`),
          threadId,
          createdAt,
          activity: {
            id: EventId.make(`capacity-wait-clear:${suffix}`),
            kind: "provider.turn.start.failed",
            tone: "info",
            summary: "Capacity wait cleared by administrator",
            turnId: null,
            createdAt,
            payload: { requestId: wait.messageId, detail, safeToRetry: true },
          },
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectBoardFailure({
                code: "query_failed",
                detail: "The capacity wait could not be cleared; retry the same operation.",
                cause,
              }),
          ),
        );
    }
    return waits.length;
  },
);
