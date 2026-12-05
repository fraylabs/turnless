// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as Effect from "effect/Effect";

import { requireRosterAdministrator } from "../../../../../../turnless/modules/coordination/roster.mjs";
import { claudeConfigDirsFromSettings } from "../../../provider/Drivers/ClaudeSessionStartup.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import {
  ProjectBoardFailure,
  ProjectBoardService,
  type ProjectBoardScope,
} from "../../ProjectBoardService.ts";

export type ImagePurgeRequest = {
  readonly command: "thread.images.purge";
  readonly threadId: string;
  readonly activityIds?: ReadonlyArray<string>;
  readonly since?: string;
  readonly until?: string;
  readonly dryRun?: boolean;
};

const fail = (code: ProjectBoardFailure["code"], detail: string) =>
  new ProjectBoardFailure({ code, detail });

/** Authorization only; no storage is changed by this function. */
export const authorizeImagePurge = Effect.fn("ProjectBoard.authorizeImagePurge")(function* (
  scope: ProjectBoardScope,
) {
  const board = yield* ProjectBoardService;
  return yield* board.roster(
    scope,
    (store, principal) => {
      try {
        requireRosterAdministrator(store, principal);
      } catch (cause) {
        if (
          cause instanceof Error &&
          cause.message === "Only configured roster administrators may change the roster"
        )
          throw new ProjectBoardFailure({
            code: "permission_denied",
            detail: "Only roster administrators can purge a thread's images.",
          });
        throw cause;
      }
      return true;
    },
    undefined,
    { readOnly: true },
  );
});

/**
 * Administrators remove the image blocks of chosen tool results from one thread's
 * event store and projection together, then rewrite the model transcripts that still
 * hold them (also after an earlier purge), refusing any file a session may append to.
 * Counts only.
 */
export const imagePurge = Effect.fn("Turnless.imagePurge")(function* (
  scope: ProjectBoardScope,
  input: ImagePurgeRequest,
) {
  yield* authorizeImagePurge(scope);
  const byIds = input.activityIds !== undefined;
  const byWindow = input.since !== undefined || input.until !== undefined;
  if (byIds === byWindow || (byWindow && (!input.since || !input.until)))
    return yield* fail(
      "work_conflict",
      "Give either activityIds, or both since and until, but not both.",
    );
  const board = yield* ProjectBoardService;
  if (!board.imagePurge)
    return yield* fail("board_unavailable", "The image purge isn't available here.");
  const settings = yield* (yield* ServerSettingsService).getSettings.pipe(
    Effect.mapError(
      (cause) =>
        new ProjectBoardFailure({
          code: "query_failed",
          detail: "Could not read the settings.",
          cause,
        }),
    ),
  );
  return yield* board.imagePurge({
    threadId: input.threadId,
    selection:
      input.activityIds !== undefined
        ? { activityIds: input.activityIds }
        : { since: input.since!, until: input.until! },
    dryRun: input.dryRun === true,
    configDirs: claudeConfigDirsFromSettings(settings),
  });
});
