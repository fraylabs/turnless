// @effect-diagnostics nodeBuiltinImport:off - temporary transcript roots only.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ServerSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { resolveUsageTranscriptDirs } from "./usageTranscriptDirs.ts";

describe("usage transcript roots", () => {
  it.effect(
    "uses only configured instances, deduplicates canonical roots, and retains missing roots",
    () =>
      Effect.gen(function* () {
        const home = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "usage-roots-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
        );
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(home, "account", "projects"), { recursive: true });
          await NodeFSP.mkdir(NodePath.join(home, "unconfigured", "projects"), { recursive: true });
          await NodeFSP.symlink(NodePath.join(home, "account"), NodePath.join(home, "alias"));
        });
        const settings = yield* Schema.decodeUnknownEffect(ServerSettings)({
          providers: { claudeAgent: { homePath: NodePath.join(home, "unconfigured") } },
          providerInstances: {
            account: {
              driver: "claudeAgent",
              config: { homePath: NodePath.join(home, "account") },
            },
            alias: {
              driver: "claudeAgent",
              enabled: false,
              config: { homePath: NodePath.join(home, "alias") },
            },
            missing: {
              driver: "claudeAgent",
              config: { homePath: NodePath.join(home, "missing") },
            },
            unknown: { driver: "future", config: {} },
            invalid: { driver: "claudeAgent", config: { homePath: 123 } },
          },
        });
        const dirs = yield* resolveUsageTranscriptDirs(settings, {});
        assert.strictEqual(dirs.length, 2);
        assert.deepEqual(dirs[0]?.instanceIds, ["account", "alias"]);
        assert.isTrue(dirs[1]!.dir.endsWith("/missing/projects"));
        assert.isFalse(dirs.some((dir) => dir.dir.includes("unconfigured")));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "uses Claude shadow/config dirs and Codex shared homes with per-instance environment overrides",
    () =>
      Effect.gen(function* () {
        const settings = yield* Schema.decodeUnknownEffect(ServerSettings)({
          providerInstances: {
            shadow: {
              driver: "claudeAgent",
              config: { homePath: "/base", shadowHomePath: "/account" },
            },
            environment: {
              driver: "claudeAgent",
              environment: [{ name: "CLAUDE_CONFIG_DIR", value: "/env-account" }],
            },
            codex: { driver: "codex", config: { homePath: "/shared", shadowHomePath: "/login" } },
            codexAlias: {
              driver: "codex",
              environment: [{ name: "CODEX_HOME", value: "/shared" }],
            },
            grok: { driver: "grok", environment: [{ name: "GROK_HOME", value: "/grok-account" }] },
          },
        });
        const dirs = yield* resolveUsageTranscriptDirs(settings, {});
        assert.deepEqual(
          dirs.map(({ dir }) => dir),
          [
            "/account/projects",
            "/env-account/projects",
            "/shared/sessions",
            "/grok-account/sessions",
          ],
        );
        assert.deepEqual(dirs[2]?.instanceIds, ["codex", "codexAlias"]);
        assert.strictEqual(dirs[3]?.fileName, "updates.jsonl");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves legacy settings when there is no instance map", () =>
    Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(ServerSettings)({
        providers: { claudeAgent: { homePath: "/legacy" }, codex: { homePath: "/codex" } },
      });
      const dirs = yield* resolveUsageTranscriptDirs(settings, { GROK_HOME: "/grok" });
      assert.deepEqual(
        dirs.map(({ dir }) => dir),
        ["/codex/sessions", "/legacy/projects", "/grok/sessions"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
