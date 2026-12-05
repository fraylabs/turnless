import type { TurnlessServiceAvailability } from "@t3tools/contracts";

export interface SafeSeatGrantProjection {
  readonly connections: ReadonlyArray<string>;
  readonly vaultRead: ReadonlyArray<string>;
  readonly vaultWrite: ReadonlyArray<string>;
}

export interface CachedAgentPermissionSources extends TurnlessServiceAvailability {
  readonly seats: Readonly<Record<string, SafeSeatGrantProjection>>;
  readonly boatAvailable: boolean;
}

/** Stale-while-refresh cache: a slow or failed host probe never blocks a human snapshot. */
export function createAgentPermissionProjectionCache<T>(
  ttlMs = 60_000,
  now: () => number = Date.now,
) {
  const values = new Map<string, { value: T; updatedAt: number }>();
  const pending = new Map<string, Promise<void>>();
  return {
    get(key: string, load: () => Promise<T>): T | undefined {
      const cached = values.get(key);
      if (!cached || now() - cached.updatedAt >= ttlMs) {
        if (!pending.has(key)) {
          const refresh = load()
            .then((value) => { values.set(key, { value, updatedAt: now() }); })
            .catch(() => {})
            .finally(() => { pending.delete(key); });
          pending.set(key, refresh);
        }
      }
      return cached?.value;
    },
  };
}
