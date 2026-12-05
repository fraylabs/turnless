import { CommandId, ThreadId } from "@t3tools/contracts";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import { createHash } from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  idleOnlyStartState,
  isStartingWithoutActiveTurn,
  isStaleWaitingSession,
} from "../../../orchestration/IdleOnlyStart.ts";
import { TaskDelivery } from "../../../coordination/TaskDelivery.ts";
import { clearCapacityWaits } from "./clearCapacityWait.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { dismissOrphanedRequests } from "./dismissOrphanedRequests.ts";
import { ProviderService } from "../../../provider/Services/ProviderService.ts";
import {
  ProjectBoardFailure,
  ProjectBoardService,
  type ProjectBoardScope,
} from "../../ProjectBoardService.ts";

type Request = {
  readonly command: "agent.restart";
  readonly threadId: string;
  readonly key: string;
};

const fail = (code: ProjectBoardFailure["code"], detail: string) =>
  new ProjectBoardFailure({ code, detail });

const hungTurnThresholdMs = (minutes: string | undefined) => {
  const value = Number(minutes);
  return (minutes && Number.isFinite(value) && value > 0 ? value : 10) * 60_000;
};

/**
 * Administrators restart an idle member's provider session, so settings read at
 * session start (write boundaries, sandbox exceptions) apply without restarting
 * the whole app. The next delivery starts a fresh session and resumes its work.
 */
export const agentRestart = Effect.fn("Turnless.agentRestart")(function* (
  scope: ProjectBoardScope,
  input: Request,
) {
  const board = yield* ProjectBoardService;
  const admins = (yield* board.admins(scope, { command: "admins" })) as {
    readonly administrators: ReadonlyArray<string>;
  };
  if (!admins.administrators.includes(scope.invokingThreadId))
    return yield* fail("permission_denied", "Only roster administrators can restart sessions.");
  const query = yield* ProjectionSnapshotQuery;
  const target = Option.getOrUndefined(
    yield* query.getThreadShellById(ThreadId.make(input.threadId)).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectBoardFailure({
            code: "query_failed",
            detail: "Could not read the thread.",
            cause,
          }),
      ),
    ),
  );
  if (!target || target.archivedAt !== null)
    return yield* fail("source_unavailable", "Choose an active thread on the company Board.");
  if (target.session === null)
    return { threadId: target.id, restarted: false, reason: "no running session" };
  if (target.session.status === "stopped") {
    const delivery = yield* TaskDelivery;
    const wake = yield* delivery.wakeThread(target.id);
    return wake.started
      ? {
          threadId: target.id,
          restarted: true,
          reason: "queued work dispatched to start a fresh session",
        }
      : {
          threadId: target.id,
          restarted: false,
          reason: "already stopped; no queued work was started",
        };
  }
  const engine = yield* OrchestrationEngineService;
  let orphanedRequestsDismissed = 0;
  const safeToClearOrphans =
    !target.session.activeTurnId &&
    target.latestTurn?.state !== "running" &&
    target.session.status !== "running" &&
    target.session.status !== "starting" &&
    target.backgroundLiveness !== "working";
  if (safeToClearOrphans && (target.hasPendingUserInput || target.hasPendingApprovals)) {
    const key = createHash("sha256").update(`${scope.invokingThreadId}:${input.key}`).digest("hex");
    orphanedRequestsDismissed = yield* dismissOrphanedRequests(
      target.id,
      `mcp:agent-restart:${key}:orphan`,
    );
  }
  const projectedTurnId =
    target.session.activeTurnId ??
    (target.latestTurn?.state === "running" ? target.latestTurn.turnId : null);
  let staleTurnInterrupted = false;
  if (projectedTurnId) {
    const provider = yield* ProviderService;
    const liveProviderTurn = (yield* provider.listSessions()).some(
      (session) =>
        session.threadId === target.id &&
        (session.status === "running" || session.activeTurnId === projectedTurnId),
    );
    const environment = yield* HostProcessEnvironment;
    const latestTurnSince =
      target.latestTurn?.turnId === projectedTurnId
        ? (target.latestTurn.startedAt ?? target.latestTurn.requestedAt)
        : target.session.updatedAt;
    const progressAt = Math.max(
      Date.parse(latestTurnSince),
      Date.parse(target.updatedAt),
      Date.parse(target.session.updatedAt),
    );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const stale =
      Number.isFinite(progressAt) &&
      now - progressAt >= hungTurnThresholdMs(environment.TURNLESS_HUNG_TURN_MINUTES) &&
      !target.hasPendingApprovals &&
      !target.hasPendingUserInput &&
      target.backgroundLiveness == null;
    if (liveProviderTurn || !stale) {
      return yield* fail(
        "work_conflict",
        liveProviderTurn
          ? "That agent still has a live provider turn. Interrupt it first with agent.interrupt, or wait for the turn to end."
          : "That agent's turn has not been idle past the hung-turn limit. Retry after it has been idle longer.",
      );
    }
    const interruptKey = createHash("sha256")
      .update(`${scope.invokingThreadId}:${input.key}`)
      .digest("hex");
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* engine
      .dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make(`mcp:agent-restart:${interruptKey}:interrupt`),
        threadId: target.id,
        turnId: projectedTurnId,
        createdAt,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProjectBoardFailure({
              code: "work_conflict",
              detail: "The stale turn could not be marked interrupted. Retry with the same key.",
              cause,
            }),
        ),
      );
    staleTurnInterrupted = true;
  }
  const recoverStartingSession = isStartingWithoutActiveTurn(target);
  let capacityWaitsCleared = 0;
  if (
    idleOnlyStartState({ ...target, latestUserMessageAt: null }) !== "idle" &&
    !staleTurnInterrupted
  ) {
    // A proven capacity wait has no provider turn ID, so it cannot be interrupted
    // through the normal running-turn path. Clear only that exact pending request;
    // never use it to override a genuinely running provider turn.
    if (target.session?.activeTurnId || target.latestTurn?.state === "running")
      return yield* fail(
        "work_conflict",
        "That agent is mid-turn. Interrupt it first with agent.interrupt, or wait for the turn to end.",
      );
    capacityWaitsCleared = yield* clearCapacityWaits(
      target.id,
      `agent-restart:${scope.invokingThreadId}:${input.key}`,
    );
    if (
      capacityWaitsCleared === 0 &&
      orphanedRequestsDismissed === 0 &&
      !isStaleWaitingSession(target) &&
      !recoverStartingSession
    )
      return yield* fail(
        "work_conflict",
        "That agent is mid-turn. Interrupt it first with agent.interrupt, or wait for the turn to end.",
      );
  }
  const key = createHash("sha256").update(`${scope.invokingThreadId}:${input.key}`).digest("hex");
  yield* engine
    .dispatch({
      type: "thread.session.stop",
      commandId: CommandId.make(`mcp:agent-restart:${key}`),
      threadId: target.id,
      createdAt: DateTime.formatIso(yield* DateTime.now),
      ...(recoverStartingSession && capacityWaitsCleared === 0
        ? { onlyIfStartingWithoutTurn: true }
        : {}),
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new ProjectBoardFailure({
            code: "work_conflict",
            detail: "The restart was not confirmed. Retry with the same key.",
            cause,
          }),
      ),
    );
  return { threadId: target.id, restarted: true };
});
