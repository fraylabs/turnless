import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { ProviderRegistryShape } from "./Services/ProviderRegistry.ts";
import { refreshProvidersOnSubscribe } from "./providerBackgroundRefresh.ts";

it.effect("coalesces overlapping subscriptions and allows another refresh after completion", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const finished = yield* Deferred.make<void>();
    const calls = yield* Ref.make(0);
    const registry = {
      refresh: () =>
        Ref.updateAndGet(calls, (n) => n + 1).pipe(
          Effect.tap(() => Deferred.succeed(started, undefined)),
          Effect.andThen(Deferred.await(release)),
          Effect.tap(() => Deferred.succeed(finished, undefined)),
          Effect.as([]),
        ),
    } as unknown as ProviderRegistryShape;
    yield* refreshProvidersOnSubscribe(registry);
    yield* Deferred.await(started);
    yield* Effect.all([
      refreshProvidersOnSubscribe(registry),
      refreshProvidersOnSubscribe(registry),
    ]);
    expect(yield* Ref.get(calls)).toBe(1);
    yield* Deferred.succeed(release, undefined);
    yield* Deferred.await(finished);
    // The finalizer clears the in-flight marker after the refresh completes.
    yield* Effect.yieldNow;
    yield* refreshProvidersOnSubscribe(registry);
    yield* Effect.yieldNow;
    expect(yield* Ref.get(calls)).toBe(2);
  }),
);
