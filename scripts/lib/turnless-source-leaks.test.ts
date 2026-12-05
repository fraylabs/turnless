// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - Fixture trees are real directories on disk.
import { assert, it } from "vite-plus/test";
import * as Asar from "@electron/asar";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assertNoSourceLeaks } from "./turnless-source-leaks.ts";
import { turnlessSourcemapMode, turnlessViteSourcemap } from "./turnless-build-features.ts";

async function withFixture(
  files: Record<string, string>,
  run: (root: string) => Promise<void>,
): Promise<void> {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "turnless-source-leaks-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      const target = NodePath.join(root, name);
      await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
      await NodeFSP.writeFile(target, content);
    }
    await run(root);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
}

async function packAsar(srcDir: string, asarPath: string, unpack?: string) {
  const stream = await Asar.createPackageWithOptions(srcDir, asarPath, {
    unpack: unpack ?? "",
  });
  await new Promise<void>((resolve, reject) => {
    stream.once("finish", () => resolve());
    stream.once("error", reject);
  });
}

async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (cause) {
    return cause as Error;
  }
  throw new Error("expected the leak check to reject");
}

const CLEAN = {
  "app/main.cjs": 'console.log("hello");\n',
  "app/nested/view.mjs": "export const value = 1;\n",
  "app/readme.txt": "sourceMappingURL= is fine in non-script files\n",
};

it("accepts a directory without maps, source map comments, or sourcesContent", async () => {
  await withFixture(CLEAN, async (root) => {
    await assertNoSourceLeaks(root);
  });
});

it("rejects any .map entry, even when the map has no comment pointing at it", async () => {
  await withFixture({ ...CLEAN, "app/bin.mjs.map": "{}" }, async (root) => {
    assert.match(
      (await rejectionOf(assertNoSourceLeaks(root))).message,
      /bin\.mjs\.map is a source map/,
    );
  });
});

it("rejects a script that still points at a source map", async () => {
  await withFixture(
    { "app/main.cjs": "run();\n//# sourceMappingURL=main.cjs.map\n" },
    async (root) => {
      assert.match(
        (await rejectionOf(assertNoSourceLeaks(root))).message,
        /main\.cjs contains sourceMappingURL=/,
      );
    },
  );
});

it("leaves dependency map comments alone but still rejects dependency .map files", async () => {
  await withFixture(
    { ...CLEAN, "node_modules/effect/dist/index.js": "x();\n//# sourceMappingURL=index.js.map\n" },
    async (root) => {
      await assertNoSourceLeaks(root);
    },
  );
  await withFixture({ ...CLEAN, "node_modules/effect/dist/index.js.map": "{}" }, async (root) => {
    assert.match(
      (await rejectionOf(assertNoSourceLeaks(root))).message,
      /index\.js\.map is a source map/,
    );
  });
});

it("accepts bundled code that only mentions sourceMappingURL in a regex", async () => {
  await withFixture(
    { ...CLEAN, "app/pick.cjs": "const re = /(?:\\/\\/[@#][ \\t]+sourceMappingURL=([^\\s'\"]+?)[ \\t]*$)/;\n" },
    async (root) => {
      await assertNoSourceLeaks(root);
    },
  );
});

it("skips Electron's default_app.asar", async () => {
  await withFixture({ ...CLEAN, "Resources/default_app.asar": "not an archive" }, async (root) => {
    await assertNoSourceLeaks(root);
  });
});

it("rejects inline sourcemaps carrying sourcesContent", async () => {
  await withFixture(
    {
      "app/view.js":
        'x=1;\n//# sourceMappingURL=data:application/json;base64,e30=\n// {"sourcesContent":["src"]}\n',
    },
    async (root) => {
      assert.match(
        (await rejectionOf(assertNoSourceLeaks(root))).message,
        /view\.js contains sourceMappingURL=/,
      );
    },
  );
  await withFixture(
    { "app/view.cjs": 'module.exports = {"sourcesContent":["src"]};\n' },
    async (root) => {
      assert.match(
        (await rejectionOf(assertNoSourceLeaks(root))).message,
        /view\.cjs contains "sourcesContent"/,
      );
    },
  );
});

it("finds leaks inside an app.asar and its unpacked sibling", async () => {
  await withFixture({ ...CLEAN, "src/index.cjs": "module.exports = 1;\n" }, async (root) => {
    const asarPath = NodePath.join(root, "out", "app.asar");
    await NodeFSP.mkdir(NodePath.dirname(asarPath), { recursive: true });
    await packAsar(NodePath.join(root, "src"), asarPath);
    await assertNoSourceLeaks(asarPath);
  });

  await withFixture(
    { "src/index.cjs": "module.exports = 1;\n", "src/dist/bin.mjs.map": "{}" },
    async (root) => {
      const asarPath = NodePath.join(root, "app.asar");
      await packAsar(NodePath.join(root, "src"), asarPath);
      assert.match(
        (await rejectionOf(assertNoSourceLeaks(asarPath))).message,
        /dist\/bin\.mjs\.map is a source map/,
      );
    },
  );

  await withFixture(
    { "src/index.cjs": "module.exports = 1;\n", "src/native.node": "bin" },
    async (root) => {
      const asarPath = NodePath.join(root, "app.asar");
      await packAsar(NodePath.join(root, "src"), asarPath, "*.node");
      await NodeFSP.mkdir(`${asarPath}.unpacked`, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(`${asarPath}.unpacked`, "helper.js"),
        "//# sourceMappingURL=helper.js.map\n",
      );
      assert.match(
        (await rejectionOf(assertNoSourceLeaks(asarPath))).message,
        /helper\.js contains sourceMappingURL=/,
      );
    },
  );
});

it("finds leaks in an asar nested inside a packaged output directory", async () => {
  await withFixture(
    {
      "src/index.cjs": "module.exports = 1;\n",
      "src/leak.js": "//# sourceMappingURL=leak.js.map\n",
    },
    async (root) => {
      const resources = NodePath.join(root, "mac-arm64", "App.app", "Contents", "Resources");
      await NodeFSP.mkdir(resources, { recursive: true });
      await packAsar(NodePath.join(root, "src"), NodePath.join(resources, "app.asar"));
      assert.match(
        (await rejectionOf(assertNoSourceLeaks(root))).message,
        /leak\.js contains sourceMappingURL=/,
      );
    },
  );
});

it("reports every leak in one error, capped for readability", async () => {
  const files: Record<string, string> = {};
  for (let index = 0; index < 25; index += 1) files[`app/m${index}.map`] = "{}";
  await withFixture(files, async (root) => {
    const error = await rejectionOf(assertNoSourceLeaks(root));
    assert.match(error.message, /\.\.\.and 5 more/);
  });
});

it("maps the Turnless sourcemap flag to vite options and rejects unknown modes", () => {
  assert.equal(turnlessSourcemapMode({ TURNLESS_BUILD: "1" }), "hidden");
  assert.equal(turnlessSourcemapMode({}), undefined);
  assert.equal(turnlessSourcemapMode({ TURNLESS_SOURCEMAPS: "none", TURNLESS_BUILD: "1" }), "none");
  assert.equal(turnlessSourcemapMode({ TURNLESS_SOURCEMAPS: "inline" }), "inline");
  assert.throws(() => turnlessSourcemapMode({ TURNLESS_SOURCEMAPS: "public" }), /must be one of/);
  assert.equal(turnlessViteSourcemap("hidden"), "hidden");
  assert.equal(turnlessViteSourcemap("inline"), "inline");
  assert.equal(turnlessViteSourcemap("none"), false);
  assert.equal(turnlessViteSourcemap(undefined), undefined);
});
