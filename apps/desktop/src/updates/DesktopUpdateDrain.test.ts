// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, expect, it, vi } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/unstable/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopUpdateDrain from "./DesktopUpdateDrain.ts";

const pool = {
  primary: Effect.succeed({
    currentConfig: Effect.succeed(Option.some({ httpBaseUrl: new URL("http://localhost:4141") })),
  }),
} as unknown as DesktopBackendPool.DesktopBackendPool["Service"];
const layer = DesktopUpdateDrain.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(DesktopBackendPool.DesktopBackendPool, pool),
      Layer.succeed(DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth, {
        getBearerToken: Effect.succeed("test-bearer"),
      }),
      NodeServices.layer,
      FetchHttpClient.layer,
    ),
  ),
);
const run = () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const drain = yield* DesktopUpdateDrain.DesktopUpdateDrain;
        yield* drain.wait;
      }),
    ).pipe(Effect.provide(layer), Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch)),
  );
const reply = (activeTurns: number) =>
  new Response(JSON.stringify({ activeTurns, generation: 1 }), {
    headers: { "content-type": "application/json" },
  });
afterEach(() => vi.unstubAllGlobals());
it("keeps the same drain token through polling and resumes admission on scope exit", async () => {
  const actions: { action: string; token: string }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url, init) => {
      const payload = JSON.parse(
        typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body),
      );
      actions.push(payload);
      return reply(payload.action === "begin" ? 1 : 0);
    }),
  );
  await run();
  expect(actions.map((a) => a.action)).toEqual(["begin", "status", "cancel"]);
  expect(new Set(actions.map((a) => a.token)).size).toBe(1);
});
it("cancels an uncertain begin and never treats its missing reply as a drained backend", async () => {
  const actions: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url, init) => {
      const payload = JSON.parse(
        typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body),
      );
      actions.push(payload.action);
      if (payload.action === "begin") throw new Error("Response lost");
      return reply(0);
    }),
  );
  await expect(run()).rejects.toThrow("not installed");
  expect(actions).toEqual(["begin", "cancel"]);
});

it("reuses its pause token after uncertain cleanup so retries reconcile the same operation", async () => {
  const begins: string[] = [];
  let failedCancels = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url, init) => {
      const payload = JSON.parse(
        typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body),
      );
      if (payload.action === "begin") {
        begins.push(payload.token);
        if (begins.length === 1) throw new Error("Begin response lost");
      }
      if (payload.action === "cancel" && failedCancels++ < 3)
        throw new Error("Cancel response lost");
      return reply(0);
    }),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const drain = yield* DesktopUpdateDrain.DesktopUpdateDrain;
      yield* Effect.scoped(drain.wait).pipe(Effect.exit);
      yield* Effect.scoped(drain.wait);
    }).pipe(Effect.provide(layer), Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch)),
  );
  expect(begins).toHaveLength(2);
  expect(begins[1]).toBe(begins[0]);
});

it("Cancel update releases its pause and leaves active turns untouched", async () => {
  const actions: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url, init) => {
      const payload = JSON.parse(
        typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body),
      );
      actions.push(payload.action);
      return reply(1);
    }),
  );
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const drain = yield* DesktopUpdateDrain.DesktopUpdateDrain;
        const waiting = yield* Effect.forkChild(Effect.scoped(drain.wait));
        yield* Effect.sleep("50 millis");
        expect(yield* drain.cancel).toBe(true);
        return yield* Effect.exit(Fiber.join(waiting));
      }),
    ).pipe(Effect.provide(layer), Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch)),
  );
  expect(result._tag).toBe("Failure");
  if (result._tag === "Failure") expect(Cause.pretty(result.cause)).toContain("Update cancelled.");
  expect(actions).toEqual(["begin", "cancel"]);
});
