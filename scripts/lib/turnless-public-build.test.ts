// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - inspect actual targeted compiler output.
import { assert, it } from "vite-plus/test";
import { build } from "vite-plus";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertTurnlessBuildIdentity,
  devOpenMcpIncluded,
  internalToolsIncluded,
  subscriptionPoolingIncluded,
  turnlessDefinesForBrand,
  turnlessBuildStampPlugin,
} from "./turnless-build-features.ts";
import { readTurnlessBrand } from "./turnless-brand.ts";

it("only managed brands opt into compiled subscription pooling; QA stays public", () => {
  assert.equal(subscriptionPoolingIncluded({ subscriptionPoolingIncluded: true }), true);
  assert.equal(subscriptionPoolingIncluded({ subscriptionPoolingIncluded: true }, true), false);
  assert.equal(subscriptionPoolingIncluded({ subscriptionPoolingIncluded: false }), false);
  assert.equal(subscriptionPoolingIncluded({}), false);
});

it("open MCP requires an explicit build opt-in and is disabled for QA", () => {
  assert.equal(devOpenMcpIncluded({ devOpenMcp: true }), true);
  assert.equal(devOpenMcpIncluded({ devOpenMcp: true }, true), false);
  assert.equal(devOpenMcpIncluded({ devOpenMcp: false }), false);
  assert.equal(devOpenMcpIncluded({}), false);
  assert.deepEqual(
    turnlessDefinesForBrand({ devOpenMcp: true, subscriptionPoolingIncluded: true }),
    {
      __TURNLESS_SUBSCRIPTION_POOLING__: "true",
      __TURNLESS_DEV_OPEN_MCP__: "true",
      __TURNLESS_INTERNAL_TOOLS__: "true",
      __TURNLESS_GOOGLE_DESKTOP_CLIENT__: '""',
    },
  );
  assert.equal(turnlessDefinesForBrand({}, true).__TURNLESS_DEV_OPEN_MCP__, "false");
});

it("internal tools stay in our builds and are off in the public profile and QA", () => {
  assert.equal(internalToolsIncluded({}), true);
  assert.equal(internalToolsIncluded({ internalTools: true }), true);
  assert.equal(internalToolsIncluded({ internalTools: false }), false);
  assert.equal(internalToolsIncluded({}, true), false);
  const root = path.resolve(import.meta.dirname, "../..");
  const publicBrand = readTurnlessBrand(path.join(root, "turnless/brands/public.json"));
  assert.equal(internalToolsIncluded(publicBrand), false);
  assert.equal(turnlessDefinesForBrand(publicBrand).__TURNLESS_INTERNAL_TOOLS__, "false");
});

it("public compiler output drops the setting and refuses subscription failover while API keys pool", async () => {
  const root = path.resolve(import.meta.dirname, "../..");
  // Under apps/server so the emitted module resolves `effect` from the server's dependencies.
  const dir = await fs.mkdtemp(path.join(root, "apps/server", ".vitest-public-build-"));
  try {
    const entry = path.join(dir, "entry.ts");
    const source = (file: string) => {
      const relative = path.relative(dir, path.join(root, file)).split(path.sep).join("/");
      return relative.startsWith(".") ? relative : `./${relative}`;
    };
    await fs.writeFile(
      entry,
      `export { selectPooledModel } from "${source("apps/server/src/provider/accountPool.ts")}";
      export { ServerSettings, ServerSettingsPatch } from "${source("packages/contracts/src/settings.ts")}";
      export { ExecutionEnvironmentCapabilities } from "${source("packages/contracts/src/environment.ts")}";`,
    );
    for (const included of [false, true]) {
      const output = await build({
        configFile: false,
        root,
        logLevel: "silent",
        define: turnlessDefinesForBrand({ subscriptionPoolingIncluded: included }),
        plugins: [turnlessBuildStampPlugin({ subscriptionPoolingIncluded: included })],
        build: {
          write: false,
          minify: true,
          lib: { entry, formats: ["es"], fileName: "public" },
          rolldownOptions: { external: (id) => id === "effect" || id.startsWith("effect/") },
        },
      });
      const outputs = (Array.isArray(output) ? output : [output]).flatMap((o) =>
        "output" in o ? o.output : [],
      );
      const stamp = outputs.find(
        (o) => o.type === "asset" && o.fileName === "turnless-build-features.json",
      );
      assert.ok(stamp && stamp.type === "asset");
      assertTurnlessBuildIdentity(String(stamp.source), {
        subscriptionPoolingIncluded: included,
        devOpenMcp: false,
        internalTools: true,
      });
      const code = outputs
        .filter((o) => o.type === "chunk")
        .map((o) => o.code)
        .join("\n");
      if (!included)
        assert.notMatch(code, /allowSubscriptionAccountPooling|subscriptionAccountPooling/);
      const modulePath = path.join(dir, `pool-${included}.mjs`);
      await fs.writeFile(modulePath, code);
      const compiled = await import(pathToFileURL(modulePath).href);
      const schema = await import("effect/Schema");
      assert.equal(
        "allowSubscriptionAccountPooling" in
          schema.decodeSync(compiled.ServerSettings)({ allowSubscriptionAccountPooling: true }),
        included,
      );
      assert.equal(
        "allowSubscriptionAccountPooling" in
          schema.decodeSync(compiled.ServerSettingsPatch)({
            allowSubscriptionAccountPooling: true,
          }),
        included,
      );
      assert.equal(
        "subscriptionAccountPooling" in
          schema.decodeSync(compiled.ExecutionEnvironmentCapabilities)({
            subscriptionAccountPooling: 1,
          }),
        included,
      );
      const now = Date.parse("2026-10-08T00:00:00Z");
      const provider = (instanceId: string, type: string, usedPercent: number) => ({
        instanceId,
        driver: "codex",
        enabled: true,
        installed: true,
        status: "ready",
        availability: "available",
        auth: { type, status: "authenticated" },
        models: [{ slug: "model" }],
        usageLimits: {
          checkedAt: "2026-10-08T00:00:00Z",
          windows: [{ usedPercent, resetsAt: "2026-10-08T00:01:00Z" }],
        },
      });
      const input = {
        providers: [provider("source", "subscription", 100), provider("spare", "subscription", 0)],
        selection: { instanceId: "source", model: "model" },
        allowed: () => true,
        now,
        hasHistory: false,
        allowSubscriptionAccountPooling: true,
        preferredInstanceId: "spare",
      };
      const result = compiled.selectPooledModel(input);
      assert.equal(result.kind, included ? "selected" : "waiting");
      if (included) assert.equal(result.selection.instanceId, "spare");
      const api = compiled.selectPooledModel({
        ...input,
        providers: [provider("source", "apiKey", 0), provider("spare", "apiKey", 0)],
        blockedUntil: new Map([["source", now + 60_000]]),
      });
      assert.equal(api.selection.instanceId, "spare");
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 60_000);

it("packaging rejects missing or mismatched compiled feature stamps", () => {
  const off = { subscriptionPoolingIncluded: false, devOpenMcp: false, internalTools: false };
  const on = { subscriptionPoolingIncluded: true, devOpenMcp: true, internalTools: true };
  assertTurnlessBuildIdentity(JSON.stringify(off), off);
  assertTurnlessBuildIdentity(JSON.stringify(on), on);
  assert.throws(() => assertTurnlessBuildIdentity("{}", off));
  assert.throws(() => assertTurnlessBuildIdentity(JSON.stringify(on), off));
  assert.throws(() => assertTurnlessBuildIdentity(JSON.stringify(off), on));
  // A stamp from before devOpenMcp existed is stale.
  assert.throws(() => assertTurnlessBuildIdentity('{"subscriptionPoolingIncluded":false}', off));
});

it("public renderer output contains no subscription pooling UI", async () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const dir = await fs.mkdtemp(path.join(root, ".vitest-public-renderer-"));
  try {
    const entry = path.join(dir, "entry.ts");
    await fs.writeFile(
      entry,
      'export { CodexSubscriptionSettings } from "../apps/web/src/components/settings/CodexSubscriptionSettings.tsx";',
    );
    for (const included of [false, true]) {
      const output = await build({
        configFile: false,
        root,
        logLevel: "silent",
        define: turnlessDefinesForBrand({ subscriptionPoolingIncluded: included }),
        plugins: [
          {
            name: "contracts-feature-entry",
            enforce: "pre",
            resolveId(id) {
              if (id === "@t3tools/contracts")
                return path.join(root, "packages/contracts/src/buildFeatures.ts");
            },
          },
        ],
        build: {
          write: false,
          minify: true,
          lib: { entry, formats: ["es"], fileName: "public-renderer" },
          rolldownOptions: {
            external: (id) =>
              id !== "@t3tools/contracts" &&
              !id.includes("contracts/src/") &&
              !id.includes("entry.ts") &&
              !id.includes("CodexSubscriptionSettings") &&
              !id.includes("buildFeatures.ts"),
          },
        },
      });
      const outputs = (Array.isArray(output) ? output : [output]).flatMap((o) =>
        "output" in o ? o.output : [],
      );
      const code = outputs
        .filter((o) => o.type === "chunk")
        .map((o) => o.code)
        .join("\n");
      if (included) assert.match(code, /allowSubscriptionAccountPooling/);
      else
        assert.notMatch(
          code,
          /allowSubscriptionAccountPooling|Subscription account pooling|Pool subscription accounts/,
        );
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 60_000);

it("Dev and public server bundles omit open MCP unless a build opts in", async () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const dir = await fs.mkdtemp(path.join(root, ".vitest-public-server-"));
  try {
    const entry = path.join(dir, "entry.ts");
    await fs.writeFile(
      entry,
      `export { makeMcpAuthMiddleware } from "../apps/server/src/mcp/McpHttpServer.ts";
      export { layer } from "../apps/server/src/mcp/McpSessionRegistry.ts";`,
    );
    const markers = ["x-turnless-thread", "resolveDevOpen", "TURNLESS_DEV_OPEN_MCP"];
    const dev = readTurnlessBrand(path.join(root, "turnless/brands/dev.json"));
    const publicBrand = readTurnlessBrand(path.join(root, "turnless/brands/public.json"));
    for (const { profile, expected } of [
      { profile: dev, expected: false },
      { profile: publicBrand, expected: false },
      { profile: { ...dev, devOpenMcp: true }, expected: true },
    ]) {
      const output = await build({
        configFile: false,
        root,
        logLevel: "silent",
        define: turnlessDefinesForBrand(profile),
        plugins: [
          {
            name: "contracts-entry",
            enforce: "pre",
            resolveId(source) {
              if (source === "@t3tools/contracts")
                return path.join(root, "packages/contracts/src/index.ts");
            },
          },
        ],
        build: {
          write: false,
          minify: true,
          lib: { entry, formats: ["es"], fileName: "server" },
          rolldownOptions: {
            external: (source) =>
              !source.startsWith(".") &&
              !path.isAbsolute(source) &&
              !source.startsWith("@t3tools/") &&
              !source.includes("/src/"),
          },
        },
      });
      const outputs = (Array.isArray(output) ? output : [output]).flatMap((o) =>
        "output" in o ? o.output : [],
      );
      const code = outputs
        .filter((o) => o.type === "chunk")
        .map((o) => o.code)
        .join("\n");
      // The opt-in bundle confirms the fixture exercises both open MCP paths.
      for (const marker of markers) {
        if (expected) assert.include(code, marker, `${profile.id} bundle lacks ${marker}`);
        else assert.notInclude(code, marker, `${profile.id} bundle contains ${marker}`);
      }
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 120_000);
