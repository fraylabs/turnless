import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** Stage the app licence and all attribution notices without rewriting them. */
export const stageTurnlessLicences = Effect.fn("stageTurnlessLicences")(function* (
  repoRoot: string,
  stageAppDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const notice of [
    "LICENSE",
    "NOTICE",
    "TRADEMARKS.md",
    "T3-LICENSE",
    "THIRD_PARTY_NOTICES.md",
  ]) {
    yield* fs.copyFile(path.join(repoRoot, notice), path.join(stageAppDir, notice));
  }
});
