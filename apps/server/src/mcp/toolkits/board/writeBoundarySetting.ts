import * as Effect from "effect/Effect";

import { setWriteBoundaryEnabled } from "../../../coordination/WriteBoundaries.ts";
import {
  ProjectBoardFailure,
  ProjectBoardService,
  type ProjectBoardScope,
} from "../../ProjectBoardService.ts";

type Request = { readonly command: "write-boundary.set"; readonly enabled: boolean; readonly key: string };

const fail = (code: ProjectBoardFailure["code"], detail: string) =>
  new ProjectBoardFailure({ code, detail });

/** Change the app's global write-boundary setting; only roster administrators may do so. */
export const writeBoundarySetting = Effect.fn("Turnless.writeBoundarySetting")(function* (
  scope: ProjectBoardScope,
  input: Request,
) {
  const board = yield* ProjectBoardService;
  const admins = (yield* board.admins(scope, { command: "admins" })) as {
    readonly administrators: ReadonlyArray<string>;
  };
  if (!admins.administrators.includes(scope.invokingThreadId))
    return yield* fail("permission_denied", "Only roster administrators can change the write boundary.");

  const dataRoot = process.env.TURNLESS_EXPERIMENT_ROOT;
  if (!dataRoot)
    return yield* fail("board_unavailable", "No Turnless data root is configured.");

  yield* Effect.try({
    try: () => setWriteBoundaryEnabled(dataRoot, input.enabled),
    catch: (cause) =>
      fail(
        "storage_failed",
        cause instanceof Error ? cause.message : "The write-boundary setting could not be saved.",
      ),
  });
  return { enabled: input.enabled, appliesOnNextSession: true };
});
