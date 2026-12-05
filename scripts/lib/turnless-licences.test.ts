import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { stageTurnlessLicences } from "./turnless-licences.ts";

it("packages the Apache app licence and preserves upstream notices exactly", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const stage = path.join(root, "stage");
        yield* fs.makeDirectory(path.join(root, "turnless/legal"), { recursive: true });
        yield* fs.makeDirectory(stage);
        yield* fs.writeFileString(path.join(root, "LICENSE"), "inherited MIT licence");
        const files = {
          LICENSE: "Apache License 2.0\n",
          NOTICE: "Turnless attribution\n",
          "TRADEMARKS.md": "Trademark policy\n",
          "T3-LICENSE": "T3 MIT\n",
          "THIRD_PARTY_NOTICES.md": "Notices\n",
        };
        for (const [name, text] of Object.entries(files))
          yield* fs.writeFileString(path.join(root, name), text);
        yield* stageTurnlessLicences(root, stage);
        const licence = yield* fs.readFileString(path.join(stage, "LICENSE"));
        assert.equal(licence, files["LICENSE"]);
        for (const notice of ["T3-LICENSE", "THIRD_PARTY_NOTICES.md"] as const) {
          assert.equal(yield* fs.readFileString(path.join(stage, notice)), files[notice]);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  ));

it("all distributable notices exclude root MIT grants and include terminal licence texts", async () => {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const root = path.resolve(import.meta.dirname, "../..");
  const scan = async (dir: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await scan(file);
      else assert.notMatch(await fs.readFile(file, "utf8"), /root MIT/i, file);
    }
  };
  await scan(path.join(root, "turnless/notices"));
  assert.notMatch(
    await fs.readFile(path.join(root, "THIRD_PARTY_NOTICES.md"), "utf8"),
    /root MIT/i,
  );
  for (const [source, staged] of [
    ["native/libghostty-vt/LICENSE", "Ghostty-LICENSE"],
    ["apps/web/src/terminal/ghostty/fonts/LICENSE", "Nerd-Font-LICENSE"],
  ]) {
    assert.equal(
      await fs.readFile(path.join(root, source!), "utf8"),
      await fs.readFile(path.join(root, "turnless/notices", staged!), "utf8"),
    );
  }
});
