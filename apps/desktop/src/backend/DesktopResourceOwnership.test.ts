// @effect-diagnostics nodeBuiltinImport:off -- This test uses only scratch files and the host ownership adapter on Boat.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodePath from "@effect/platform-node/NodePath";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Clock from "effect/Clock";
import {
  admitHostResource,
  makeResourceActor,
  recordLegacyResourceTransfer,
  withHostResourceTransaction,
} from "@t3tools/shared/hostResourceOwnership";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as DesktopWslServerTree from "../wsl/DesktopWslServerTree.ts";
import * as DesktopServerExposure from "./DesktopServerExposure.ts";
import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";

// Pin the installed Candidate's plist/packaged-brand values, rather than the
// development brand checked into this source tree. No environment ID or
// copied settings field participates in install ownership.
vi.mock("../../../../turnless/modules/branding/brand.json", async (importOriginal) => {
  const original = await importOriginal<{
    default: typeof import("../../../../turnless/modules/branding/brand.json");
  }>();
  return {
    default: {
      ...original.default,
      id: "candidate",
      productName: "Turnless Candidate",
      appId: "dev.fray.turnless.candidate",
    },
  };
});

const exposure = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
  getState: Effect.die("unexpected getState"),
  backendConfig: Effect.succeed({
    port: 3773,
    bindHost: "127.0.0.1",
    httpBaseUrl: new URL("http://127.0.0.1:3773"),
  }),
  configureFromSettings: () => Effect.die("unexpected settings mutation"),
  setMode: () => Effect.die("unexpected mode mutation"),
  getAdvertisedEndpoints: Effect.succeed([]),
} satisfies DesktopServerExposure.DesktopServerExposure["Service"]);

it.effect(
  "Candidate bootstrap owner exactly matches the installer's plist/root receipt and can adopt once",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "candidate-owner-contract-" });
      const root = path.join(home, "Library", "Application Support", "Turnless Candidate");
      yield* fs.makeDirectory(path.join(root, "t3", "userdata"), { recursive: true });
      const canonicalRoot = yield* fs.realPath(root);
      const environment = DesktopEnvironment.layer({
        dirname: "/qa/apps/desktop/dist-electron",
        homeDirectory: home,
        platform: "darwin",
        processArch: "arm64",
        appVersion: "0.0.311",
        isPackaged: true,
        appPath: "/Applications/Turnless Candidate.app/Contents/Resources/app.asar",
        resourcesPath: "/Applications/Turnless Candidate.app/Contents/Resources",
        runningUnderArm64Translation: false,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodePath.layerPosix,
            DesktopConfig.layerTest({
              TURNLESS_EXPERIMENT_ROOT: root,
              T3CODE_HOME: path.join(root, "t3"),
              // There is deliberately no T3CODE_DESKTOP_APP_USER_MODEL_ID override.
            }),
          ),
        ),
      );
      const bootstrap = yield* Effect.gen(function* () {
        const config = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
        return (yield* config.resolvePrimary).bootstrap;
      }).pipe(
        Effect.provide(
          DesktopBackendConfiguration.layer.pipe(
            Layer.provideMerge(exposure),
            Layer.provideMerge(DesktopAppSettings.layerTest()),
            Layer.provideMerge(DesktopWslEnvironment.layerTest()),
            Layer.provideMerge(DesktopWslServerTree.layerTest()),
            Layer.provideMerge(environment),
          ),
        ),
      );
      const expected = { bundleId: "dev.fray.turnless.candidate", dataRoot: canonicalRoot };
      assert.deepEqual(bootstrap.installIdentity, { ...expected, dataRoot: root });
      assert.equal(bootstrap.t3Home, path.join(root, "t3"));
      const actor = makeResourceActor(bootstrap.installIdentity!);
      assert.equal(actor.bundleId, expected.bundleId);
      assert.equal(actor.dataRoot, expected.dataRoot);
      const options = {
        resource: "listening-port" as const,
        key: "listening-port:443",
        directory: path.join(home, "ledger"),
      };
      yield* Effect.promise(async () => {
        const fingerprint = "verified-live-Candidate-route";
        await recordLegacyResourceTransfer({
          ...options,
          receipt: {
            version: 1,
            id: "installer-0310-to-marked",
            resource: "listening-port",
            owner: expected,
            previousPids: [100, 200],
            expiresAt: Effect.runSync(Clock.currentTimeMillis) + 60_000,
            fingerprint,
          },
        });
        await withHostResourceTransaction(options, async (transaction) => {
          const decision = admitHostResource({
            resource: "listening-port",
            operation: "acquire",
            actor,
            transaction,
            observedFingerprint: fingerprint,
            processIsAlive: () => false,
          });
          assert.equal(decision.action, "adopt");
        });
        await withHostResourceTransaction(options, async (transaction) => {
          assert.equal(transaction.legacy, null);
        });
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
