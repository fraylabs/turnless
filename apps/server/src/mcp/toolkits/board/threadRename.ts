import { CommandId, ThreadId } from "@t3tools/contracts";
import { createHash } from "node:crypto";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  ProjectBoardFailure,
  ProjectBoardService,
  type ProjectBoardScope,
} from "../../ProjectBoardService.ts";

type Request = {
  readonly command: "thread.rename";
  readonly threadId: string;
  readonly key: string;
  readonly title: string;
};

const fail = (code: ProjectBoardFailure["code"], detail: string) =>
  new ProjectBoardFailure({ code, detail });

/** Administrators rename a member's native thread (sidebar, roster and team views), on any side of the one Board view. */
export const threadRename = Effect.fn("Turnless.threadRename")(function* (
  scope: ProjectBoardScope,
  input: Request,
) {
  const board = yield* ProjectBoardService;
  const admins = (yield* board.admins(scope, { command: "admins" })) as {
    readonly administrators: ReadonlyArray<string>;
  };
  if (!admins.administrators.includes(scope.invokingThreadId))
    return yield* fail("permission_denied", "Only roster administrators can rename threads.");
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
  const onBoard =
    target.projectId === scope.projectId ||
    (yield* board.roster(
      scope,
      (_store, principal) => new Set(principal.attachedProjectIds ?? []).has(target.projectId),
      target.projectId,
      { readOnly: true },
    ));
  // One Board view: administrators also rename characters on the other sides
  // (title only; model, account, notes, memory and access stay as they are).
  const otherSide =
    onBoard || !board.otherSideOf ? undefined : yield* board.otherSideOf(scope, target.id);
  if (!onBoard && otherSide === undefined)
    return yield* fail("cross_project", "Choose an active thread on the company Board.");
  const title = input.title.trim();
  const side = otherSide === undefined ? {} : { side: otherSide };
  if (target.title === title) return { threadId: target.id, title, changed: false, ...side };
  const key = createHash("sha256").update(`${scope.invokingThreadId}:${input.key}`).digest("hex");
  const engine = yield* OrchestrationEngineService;
  yield* engine
    .dispatch({
      type: "thread.meta.update",
      commandId: CommandId.make(`mcp:thread-rename:${key}`),
      threadId: target.id,
      title,
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new ProjectBoardFailure({
            code: "work_conflict",
            detail: "The rename was not confirmed. Read the roster and retry with the same key.",
            cause,
          }),
      ),
    );
  return { threadId: target.id, title, changed: true, ...side };
});
