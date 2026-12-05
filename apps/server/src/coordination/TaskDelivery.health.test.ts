// @effect-diagnostics nodeBuiltinImport:off - isolated app-data fixture.
// @effect-diagnostics globalDate:off - persisted health timestamps.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { OrchestrationShellSnapshot } from "@t3tools/contracts";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { expect, it } from "vite-plus/test";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { deliveryErrorMessage, make } from "./TaskDelivery.ts";

class FixtureSnapshotFailure extends Schema.TaggedErrorClass<FixtureSnapshotFailure>()(
  "FixtureSnapshotFailure",
  {},
) {}

it("never writes an undefined health cause for an error with a missing message", () => {
  const error = new Error();
  Object.defineProperty(error, "message", { value: undefined });
  expect(deliveryErrorMessage(error)).toBe("Error without a message");
  expect(deliveryErrorMessage(undefined)).toBe("undefined failure");
  expect(deliveryErrorMessage({})).toBe("non-Error failure ([object Object])");
});

const decodeHealth = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      state: Schema.String,
      reason: Schema.NullOr(Schema.String),
      updatedAt: Schema.String,
    }),
  ),
);

it.each(["empty", "catalog", "snapshot", "health-file"] as const)(
  "publishes zero-Board health and preserves a recoverable %s failure before delivery is enabled",
  async (variant) => {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tl-health-")),
    );
    NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "fixture");
    const catalog = NodePath.join(root, "board-view.json");
    const health = NodePath.join(root, "coordination-status.json");
    if (variant === "catalog") NodeFS.writeFileSync(catalog, "not JSON", { mode: 0o600 });
    if (variant === "health-file") NodeFS.mkdirSync(health);
    let snapshotFails = variant === "snapshot";
    const snapshot = {
      snapshotSequence: 1,
      projects: [],
      threads: [],
    } as unknown as OrchestrationShellSnapshot;
    const sql = Object.assign(() => Effect.succeed([]), { unsafe: () => Effect.succeed([]) });
    const logDetails: string[] = [];
    const logger = Logger.make(({ message }) => {
      for (const item of Array.isArray(message) ? message : [message]) {
        if (item && typeof item === "object" && "detail" in item && typeof item.detail === "string")
          logDetails.push(item.detail);
      }
    });
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const service = yield* make;
            yield* service.prepare;
            const prepared = yield* service.getStatus;
            expect(prepared.state).toBe(variant === "empty" ? "off" : "problem");
            if (variant !== "empty") {
              expect(prepared.problems).toContainEqual(
                expect.objectContaining({
                  cause: expect.any(String),
                  fix: { id: "reload:all", label: "Try again" },
                }),
              );
              expect((yield* service.fix("reload:all")).fixed).toBe(false);
            }
            if (variant === "catalog") {
              const damagedLoop = yield* Effect.forkScoped(service.start);
              yield* Effect.sleep("2200 millis");
              yield* Fiber.interrupt(damagedLoop);
              const damaged = yield* service.getStatus;
              expect(damaged.problems).toEqual([
                {
                  cause: "Turnless couldn't read its saved setup. Try again.",
                  fix: { id: "reload:all", label: "Try again" },
                },
              ]);
              expect(logDetails.some((detail) => detail.includes("JSON"))).toBe(true);
              expect(yield* service.fix("reload:all")).toEqual({
                fixed: false,
                message: "Turnless couldn't read its saved setup. Try again.",
              });
              // A catalog lookup used by a task Fix must fail, never report a
              // missing Board or successful retry against an empty list.
              expect(yield* service.fix("retry:project:task")).toEqual({
                fixed: false,
                message: "Turnless couldn't read its saved setup. Try again.",
              });
              expect((yield* service.getStatus).state).toBe("problem");
            }
            if (variant !== "health-file") {
              const saved = yield* decodeHealth(NodeFS.readFileSync(health, "utf8"));
              expect(saved.state).toBe(variant === "empty" ? "idle" : "stalled");
              if (variant !== "empty") expect(saved.reason).toEqual(expect.any(String));
              if (variant === "catalog")
                expect(saved.reason).toBe("Turnless couldn't read its saved setup. Try again.");
            }
            // Repair only this isolated fixture, then retry in the same service.
            snapshotFails = false;
            if (variant === "catalog")
              NodeFS.writeFileSync(catalog, '{"version":"turnless.board-view.v2","projects":[]}');
            if (variant === "health-file") NodeFS.rmdirSync(health);
            const retry = yield* service.fix("reload:all");
            expect(retry, retry.message).toMatchObject({ fixed: true });
            const resumed = yield* service.getStatus;
            expect(resumed.state).toBe("off");
            expect(resumed.problems).toEqual([]);
            expect(resumed.heartbeat).toBeGreaterThan(0);
            expect(yield* decodeHealth(NodeFS.readFileSync(health, "utf8"))).toMatchObject({
              state: "idle",
              reason: null,
            });
            // The actual repeating start keeps refreshing a healthy empty install.
            const loop = yield* Effect.forkScoped(service.start);
            yield* Effect.sleep("2200 millis");
            const alive = yield* service.getStatus;
            expect(alive.heartbeat).toBeGreaterThan(resumed.heartbeat + 1);
            expect(yield* decodeHealth(NodeFS.readFileSync(health, "utf8"))).toMatchObject({
              state: "idle",
              reason: null,
            });
            yield* Fiber.interrupt(loop);
          }),
        ).pipe(
          Effect.provideService(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: root }),
          Effect.provideService(ProjectionSnapshotQuery, {
            getShellSnapshot: () =>
              snapshotFails ? Effect.fail(new FixtureSnapshotFailure()) : Effect.succeed(snapshot),
          } as unknown as ProjectionSnapshotQuery["Service"]),
          Effect.provideService(
            OrchestrationEngineService,
            {} as OrchestrationEngineService["Service"],
          ),
          Effect.provideService(ProviderService, {
            listSessions: () => Effect.succeed([]),
          } as unknown as ProviderService["Service"]),
          Effect.provideService(ServerSettingsService, {} as ServerSettingsService["Service"]),
          Effect.provideService(SqlClient.SqlClient, sql as unknown as SqlClient.SqlClient),
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              Logger.layer([logger], { mergeWithExisting: false }),
            ),
          ),
        ),
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);
