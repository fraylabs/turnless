import { BoardMessageId, CommandId, ThreadId, TurnId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  ProjectBoardFailure,
  ProjectBoardService,
  type ProjectBoardScope,
} from "../../ProjectBoardService.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import {
  recordAgentInterrupt,
  readyAgentInterrupt,
} from "../../../../../../turnless/modules/coordination/agent-interrupt.mjs";
import { clearCapacityWaits } from "./clearCapacityWait.ts";
import {
  isStartingWithoutActiveTurn,
  isStaleWaitingSession,
} from "../../../orchestration/IdleOnlyStart.ts";
import { dismissOrphanedRequests } from "./dismissOrphanedRequests.ts";

export const agentInterrupt = Effect.fn("Turnless.agentInterrupt")(function* (
  scope: ProjectBoardScope,
  request: {
    readonly command: "agent.interrupt";
    readonly key: string;
    readonly threadId: ThreadId;
    readonly message?: string;
  },
) {
  const board = yield* ProjectBoardService;
  const query = yield* ProjectionSnapshotQuery;
  const target = yield* query.getThreadShellById(request.threadId).pipe(
    Effect.mapError(
      (cause) =>
        new ProjectBoardFailure({
          code: "query_failed",
          detail: "Could not read the agent's running turn.",
          cause,
        }),
    ),
  );
  const thread = Option.getOrUndefined(target);
  const turnId =
    thread?.session?.activeTurnId ??
    (thread?.latestTurn?.state === "running" ? thread.latestTurn.turnId : null);
  const input = {
    key: request.key,
    threadId: request.threadId,
    ...(request.message === undefined ? {} : { message: request.message }),
  };
  const operation = yield* board.roster(scope, (store, principal) =>
    recordAgentInterrupt(store, principal, input, turnId),
  );
  if (request.message !== undefined) {
    yield* board.execute(scope, {
      command: "message",
      id: BoardMessageId.make(`${operation.commandId}:message`),
      to: request.threadId,
      body: request.message,
    });
  }
  if (!operation.turnId) {
    const startingSession = isStartingWithoutActiveTurn(thread);
    const safeToClearOrphans =
      thread?.session?.status !== "running" &&
      thread?.session?.status !== "starting" &&
      thread?.backgroundLiveness !== "working";
    if (safeToClearOrphans && (thread?.hasPendingUserInput || thread?.hasPendingApprovals)) {
      const dismissed = yield* dismissOrphanedRequests(
        request.threadId,
        `${operation.commandId}:orphan`,
      );
      if (dismissed > 0) {
        return {
          content: "Orphaned requests dismissed; queued work can now start.",
          threadId: request.threadId,
        };
      }
    }
    const cleared = yield* clearCapacityWaits(request.threadId, operation.commandId);
    const recoverStartingSession = startingSession && cleared === 0;
    const staleWaiting = isStaleWaitingSession(thread);
    if (cleared === 0 && !staleWaiting && !recoverStartingSession)
      return { content: "nothing to interrupt" };
    const engine = yield* OrchestrationEngineService;
    yield* engine
      .dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make(
          `${operation.commandId}:${
            recoverStartingSession
              ? "starting-stop"
              : staleWaiting
                ? "stale-wait-stop"
                : "capacity-stop"
          }`,
        ),
        threadId: request.threadId,
        createdAt: DateTime.formatIso(yield* DateTime.now),
        ...(recoverStartingSession ? { onlyIfStartingWithoutTurn: true } : {}),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProjectBoardFailure({
              code: "query_failed",
              detail:
                "The capacity wait was cleared but stopping the stuck session was not confirmed; retry with the same key.",
              cause,
            }),
        ),
      );

    return {
      content: recoverStartingSession
        ? "Starting session stopped so queued work can retry."
        : staleWaiting
          ? "Stale waiting session stopped so queued work can retry."
          : "Capacity wait cleared; the session stopped so queued work can retry.",
      threadId: request.threadId,
    };
  }
  yield* board.roster(scope, (store) => readyAgentInterrupt(store, operation));
  if (!operation.settled) {
    const engine = yield* OrchestrationEngineService;
    yield* engine
      .dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make(operation.commandId),
        threadId: request.threadId,
        turnId: TurnId.make(operation.turnId),
        createdAt: operation.createdAt,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProjectBoardFailure({
              code: "query_failed",
              detail:
                "Interrupt delivery was not confirmed; retry the identical request with the same key.",
              cause,
            }),
        ),
      );
  }
  return {
    content: "Interrupt requested; running work returns to the queue without a retry charge.",
    threadId: request.threadId,
    turnId: operation.turnId,
  };
});
