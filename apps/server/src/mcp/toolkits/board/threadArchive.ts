import { CommandId, OrchestrationThreadNotIdleError, ThreadId } from "@t3tools/contracts";
import { createHash } from "node:crypto";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  ProjectBoardFailure,
  ProjectBoardService,
  type ProjectBoardScope,
} from "../../ProjectBoardService.ts";

type Request = {
  readonly command: "thread.archive";
  readonly threadId: string;
  readonly key: string;
};

const fail = (code: ProjectBoardFailure["code"], detail: string) =>
  new ProjectBoardFailure({ code, detail });
const queryFailed = (detail: string) => (cause: unknown) =>
  new ProjectBoardFailure({ code: "query_failed", detail, cause });

/**
 * Administrators archive a plain thread in any project, as the sidebar's Archive does: the
 * native archive keeps its history and the sidebar can undo it. Only an idle thread is
 * archived; nothing is interrupted, restarted or messaged. Board members go through agent.archive.
 */
export const threadArchive = Effect.fn("Turnless.threadArchive")(function* (
  scope: ProjectBoardScope,
  input: Request,
) {
  const board = yield* ProjectBoardService;
  const admins = (yield* board.admins(scope, { command: "admins" })) as {
    readonly administrators: ReadonlyArray<string>;
  };
  if (!admins.administrators.includes(scope.invokingThreadId))
    return yield* fail("permission_denied", "Only roster administrators can archive threads.");
  const threadId = ThreadId.make(input.threadId);
  if (threadId === scope.invokingThreadId)
    return yield* fail("work_conflict", "A thread can't archive itself.");
  const query = yield* ProjectionSnapshotQuery;
  const target = Option.getOrUndefined(
    yield* query
      .getThreadShellById(threadId)
      .pipe(Effect.mapError(queryFailed("Could not read the thread."))),
  );
  if (!target) {
    // The active shell omits archived threads, so a repeat reports the archive it already made.
    const archived = yield* query
      .getArchivedShellSnapshot()
      .pipe(Effect.mapError(queryFailed("Could not read the archived threads.")));
    if (archived.threads.some((thread) => thread.id === threadId))
      return { threadId, archived: true, changed: false };
    return yield* fail("source_unavailable", "No active or archived thread has that ID.");
  }
  const member = yield* board.roster(
    scope,
    (store) =>
      store.db
        .prepare(
          "SELECT 1 FROM turnless_agent_roster WHERE native_thread_id=? AND lifecycle='active' LIMIT 1",
        )
        .get(threadId) !== undefined,
    undefined,
    { readOnly: true },
  );
  if (member)
    return yield* fail(
      "work_conflict",
      "That thread is a Board member; archive it with agent.archive so the roster follows.",
    );
  const key = createHash("sha256").update(`${scope.invokingThreadId}:${input.key}`).digest("hex");
  const engine = yield* OrchestrationEngineService;
  const exit = yield* engine
    .dispatch({
      type: "thread.archive",
      commandId: CommandId.make(`mcp:thread-archive:${key}`),
      threadId,
      requireIdle: true,
      expectedProjectId: target.projectId,
    })
    .pipe(Effect.exit);
  if (Exit.isFailure(exit)) {
    const refused = exit.cause.reasons
      .filter(Cause.isFailReason)
      .map((reason) => reason.error)
      .find(Schema.is(OrchestrationThreadNotIdleError));
    if (refused?.noWrite)
      return yield* new ProjectBoardFailure({
        code: "work_conflict",
        detail: `The thread wasn't archived: it is ${refused.reason} (a running turn, approval, question or background work). Nothing was changed; retry with the same key once it's idle.`,
        cause: exit.cause,
      });
    // Archived threads leave the active shell; reconcile against the archive list.
    const archived = yield* query
      .getArchivedShellSnapshot()
      .pipe(Effect.mapError(queryFailed("Could not confirm the archive.")));
    if (!archived.threads.some((thread) => thread.id === threadId))
      return yield* new ProjectBoardFailure({
        code: "work_conflict",
        detail: "The archive was not confirmed. Retry with the same key.",
        cause: exit.cause,
      });
  }
  return { threadId, archived: true, changed: true };
});
