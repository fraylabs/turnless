import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Fiber from "effect/Fiber";
import * as DateTime from "effect/DateTime";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import { ProviderInstanceId, ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";

import type { ProviderInstance } from "../provider/ProviderDriver.ts";
import * as ProviderInstanceRegistry from "../provider/Services/ProviderInstanceRegistry.ts";
import * as TextGeneration from "./TextGeneration.ts";

const makeStubTextGeneration = (
  overrides: Partial<TextGeneration.TextGeneration["Service"]>,
): TextGeneration.TextGeneration["Service"] =>
  TextGeneration.TextGeneration.of({
    generateCommitMessage: () =>
      Effect.die("generateCommitMessage stub not configured for this test"),
    generatePrContent: () => Effect.die("generatePrContent stub not configured for this test"),
    generateBranchName: () => Effect.die("generateBranchName stub not configured for this test"),
    generateThreadTitle: () => Effect.die("generateThreadTitle stub not configured for this test"),
    ...overrides,
  });

const makeStubInstance = (
  instanceId: ProviderInstanceId,
  textGeneration: TextGeneration.TextGeneration["Service"],
): ProviderInstance =>
  ({
    instanceId,
    driverKind: instanceId as unknown as ProviderInstance["driverKind"],
    continuationIdentity: {
      driverKind: instanceId as unknown as ProviderInstance["driverKind"],
      continuationKey: `${instanceId}:test`,
    },
    displayName: undefined,
    enabled: true,
    snapshot: {} as ProviderInstance["snapshot"],
    adapter: {} as ProviderInstance["adapter"],
    textGeneration,
  }) satisfies ProviderInstance;

const makeStubRegistry = (
  instances: ReadonlyArray<ProviderInstance>,
): ProviderInstanceRegistry.ProviderInstanceRegistry["Service"] => {
  const byId = new Map(instances.map((instance) => [instance.instanceId, instance] as const));
  return {
    getInstance: (id) => Effect.succeed(byId.get(id)),
    listInstances: Effect.succeed(instances),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    // Tests never drive changes through this stub; acquire a throwaway
    // subscription on an unused PubSub so the shape is satisfied.
    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
      PubSub.subscribe(pubsub),
    ),
  };
};

describe("makeTextGenerationFromRegistry", () => {
  it.effect("delegates to the matching instance's textGeneration closure", () =>
    Effect.gen(function* () {
      const personalId = ProviderInstanceId.make("codex_personal");
      const personalCalls: string[] = [];
      const personal = makeStubInstance(
        personalId,
        makeStubTextGeneration({
          generateBranchName: (input) => {
            personalCalls.push(input.message);
            return Effect.succeed({ branch: "personal-branch" });
          },
        }),
      );

      const workId = ProviderInstanceId.make("codex_work");
      const work = makeStubInstance(
        workId,
        makeStubTextGeneration({
          generateBranchName: () => Effect.succeed({ branch: "work-branch" }),
        }),
      );

      const tg = TextGeneration.makeTextGenerationFromRegistry(makeStubRegistry([personal, work]));

      const result = yield* tg.generateBranchName({
        cwd: process.cwd(),
        message: "Refactor the routing layer",
        modelSelection: createModelSelection(ProviderInstanceId.make("codex_personal"), "gpt-5"),
      });

      expect(result.branch).toBe("personal-branch");
      expect(personalCalls).toEqual(["Refactor the routing layer"]);
    }),
  );

  it.effect("fails with TextGenerationError when the instance is unknown", () =>
    Effect.gen(function* () {
      const tg = TextGeneration.makeTextGenerationFromRegistry(makeStubRegistry([]));

      const result = yield* tg
        .generateBranchName({
          cwd: process.cwd(),
          message: "anything",
          modelSelection: createModelSelection(
            ProviderInstanceId.make("missing_instance"),
            "gpt-5",
          ),
        })
        .pipe(Effect.result);

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure._tag).toBe("TextGenerationError");
        expect(result.failure.operation).toBe("generateBranchName");
        expect(result.failure.detail).toContain("missing_instance");
      }
    }),
  );
});

describe("background Codex subscription protection", () => {
  it.effect(
    "blocks helper generation at the threshold and permits only explicit fresh credit opt-in",
    () =>
      Effect.gen(function* () {
        const id = ProviderInstanceId.make("codex_personal");
        const now = yield* Clock.currentTimeMillis;
        let calls = 0;
        const instance = makeStubInstance(
          id,
          makeStubTextGeneration({
            generateThreadTitle: () => {
              calls++;
              return Effect.succeed({ title: "A title" });
            },
          }),
        );
        const provider = {
          instanceId: id,
          driver: "codex",
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "authenticated", type: "chatgpt" },
          models: [{ slug: "model" }],
          usageLimits: {
            checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
            windows: [
              {
                id: "primary",
                kind: "session",
                label: "Session",
                usedPercent: 95,
                resetsAt: DateTime.formatIso(DateTime.makeUnsafe(now + 60_000)),
              },
            ],
            credits: { hasCredits: true, unlimited: false, balance: "1000" },
            creditsCheckedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
          },
        } as unknown as ServerProvider;
        const liveInstance = {
          ...instance,
          driverKind: ProviderDriverKind.make("codex"),
          snapshot: { ...instance.snapshot, getSnapshot: Effect.succeed(provider) },
        };
        const registry = makeStubRegistry([liveInstance]);
        const input = {
          cwd: "/synthetic",
          message: "Hello",
          modelSelection: createModelSelection(id, "model"),
        };
        const held = yield* TextGeneration.makeTextGenerationFromRegistry(registry)
          .generateThreadTitle(input)
          .pipe(Effect.result);
        expect(Result.isFailure(held)).toBe(true);
        expect(calls).toBe(0);
        if (Result.isFailure(held))
          expect(held.failure.detail).toContain("Waiting for subscription quota");
        const optedIn = TextGeneration.makeTextGenerationFromRegistry(
          registry,
          Effect.succeed({ thresholdPercent: 95, allowCredits: true }),
        );
        expect(yield* optedIn.generateThreadTitle(input)).toEqual({ title: "A title" });
        expect(calls).toBe(1);
      }),
  );
});

describe("on-demand helper quota freshness", () => {
  for (const outcome of [
    "ready",
    "still-stale",
    "exhausted",
    "failed",
    "unavailable",
    "timed-out",
    "fresh",
  ] as const) {
    it.effect(`starts with stale usage without waiting for a ${outcome} refresh`, () =>
      Effect.gen(function* () {
        const id = ProviderInstanceId.make("codex_personal");
        const now = yield* Clock.currentTimeMillis;
        let calls = 0;
        let refreshes = 0;
        const snapshot = (checkedAt: number, usedPercent = 20) =>
          ({
            instanceId: id,
            driver: "codex",
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated", type: "chatgpt" },
            models: [{ slug: "model" }],
            usageLimits: {
              checkedAt: DateTime.formatIso(DateTime.makeUnsafe(checkedAt)),
              windows: [
                {
                  id: "primary",
                  kind: "session",
                  label: "Session",
                  usedPercent,
                  resetsAt: DateTime.formatIso(DateTime.makeUnsafe(now + 3_600_000)),
                },
              ],
            },
          }) as unknown as ServerProvider;
        const stale = snapshot(outcome === "fresh" ? now : now - 180_000);
        const instance = makeStubInstance(
          id,
          makeStubTextGeneration({
            generateThreadTitle: () => {
              calls++;
              return Effect.succeed({ title: "Fresh title" });
            },
          }),
        );
        const refreshed =
          outcome === "still-stale" ? stale : snapshot(now, outcome === "exhausted" ? 100 : 20);
        const unavailable = {
          ...refreshed,
          usageLimits: {
            ...refreshed.usageLimits,
            unavailable: { reason: "probe-failed", message: "Synthetic failure" },
          },
        } as unknown as ServerProvider;
        const liveInstance: ProviderInstance = {
          ...instance,
          driverKind: ProviderDriverKind.make("codex"),
          snapshot: {
            ...instance.snapshot,
            getSnapshot: Effect.succeed(stale),
            refresh: Effect.suspend(() => {
              refreshes++;
              return outcome === "timed-out"
                ? Effect.never
                : outcome === "failed"
                  ? Effect.die("Synthetic refresh failure")
                  : Effect.succeed(outcome === "unavailable" ? unavailable : refreshed);
            }),
          },
        };
        const tg = TextGeneration.makeTextGenerationFromRegistry(makeStubRegistry([liveInstance]));
        const generation = tg
          .generateThreadTitle({
            cwd: process.cwd(),
            message: "Title",
            modelSelection: createModelSelection(id, "model"),
          })
          .pipe(Effect.result);
        const fiber = yield* Effect.forkChild(generation);
        const result = yield* Fiber.join(fiber);
        yield* Effect.yieldNow;
        expect(refreshes).toBe(outcome === "fresh" ? 0 : 1);
        expect(calls).toBe(1);
        expect(Result.isSuccess(result)).toBe(true);
      }),
    );
  }
});
