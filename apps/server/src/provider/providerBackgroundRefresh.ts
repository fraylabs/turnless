import * as Effect from "effect/Effect";
import type { ProviderRegistryShape } from "./Services/ProviderRegistry.ts";

// Config subscriptions share a registry across connections. Keep at most one
// reconnect refresh in flight per registry, independent of any client scope.
const refreshing = new WeakSet<ProviderRegistryShape>();

export const refreshProvidersOnSubscribe = (registry: ProviderRegistryShape) =>
  Effect.uninterruptible(
    Effect.gen(function* () {
      const claimed = yield* Effect.sync(() => {
        if (refreshing.has(registry)) return false;
        refreshing.add(registry);
        return true;
      });
      if (!claimed) return;
      yield* registry
        .refresh()
        .pipe(
          Effect.timeoutOption("120 seconds"),
          Effect.ignoreCause({ log: true }),
          Effect.ensuring(Effect.sync(() => refreshing.delete(registry))),
          Effect.interruptible,
          Effect.forkDetach,
        );
    }),
  );
