import { CommandId, type RuntimeMode, type ThreadId } from "@t3tools/contracts";
import { createHash } from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectBoardFailure, ProjectBoardService, type ProjectBoardScope } from "../../ProjectBoardService.ts";

/** Set metadata for the next turn; the running turn is never interrupted here. */
export const threadRuntime = Effect.fn("Turnless.threadRuntime")(function* (
  scope: ProjectBoardScope,
  input: { readonly command: "thread.runtime.set"; readonly threadId: ThreadId; readonly key: string; readonly runtimeMode: RuntimeMode },
) {
  const board = yield* ProjectBoardService;
  const admins = (yield* board.admins(scope, {command:"admins"})) as {readonly administrators: ReadonlyArray<string>};
  if (!admins.administrators.includes(scope.invokingThreadId))
    return yield* new ProjectBoardFailure({code:"permission_denied", detail:"Only roster administrators can set a thread's runtime mode."});
  const query = yield* ProjectionSnapshotQuery;
  const target = Option.getOrUndefined(yield* query.getThreadShellById(input.threadId).pipe(
    Effect.mapError(cause => new ProjectBoardFailure({code:"query_failed",detail:"Could not read the thread.",cause})),
  ));
  if (!target || target.archivedAt !== null)
    return yield* new ProjectBoardFailure({code:"source_unavailable",detail:"Choose an active app thread."});
  const digest = createHash("sha256").update(`${scope.invokingThreadId.length}:${scope.invokingThreadId}:${input.key}`).digest("hex");
  const engine = yield* OrchestrationEngineService;
  const receipt = yield* engine.dispatch({
    type:"thread.runtime-mode.set", commandId:CommandId.make(`mcp:thread-runtime:${digest}`),
    threadId:target.id, runtimeMode:input.runtimeMode, createdAt:DateTime.formatIso(yield* DateTime.now),
  }).pipe(Effect.mapError(cause => new ProjectBoardFailure({code:"work_conflict",detail:"The runtime update was not confirmed. Reuse the same key only for the identical request.",cause})));
  // Receipts are keyed by command ID, not by the full payload. Verify the event so
  // reusing a key for a different mode cannot report a change that never happened.
  const events = yield* Stream.runCollect(engine.readEvents(Math.max(0, receipt.sequence - 1), 1)).pipe(
    Effect.mapError(cause => new ProjectBoardFailure({code:"work_conflict",detail:"The runtime update could not be verified. Retry the identical request with the same key.",cause})),
  );
  const event = events[0];
  if (!event || event.sequence !== receipt.sequence || event.type !== "thread.runtime-mode-set" || event.payload.threadId !== target.id || event.payload.runtimeMode !== input.runtimeMode)
    return yield* new ProjectBoardFailure({code:"work_conflict",detail:"This key belongs to a different runtime update. Use a new key for a different request."});
  return {threadId:target.id, runtimeMode:input.runtimeMode, sequence:receipt.sequence};
});
