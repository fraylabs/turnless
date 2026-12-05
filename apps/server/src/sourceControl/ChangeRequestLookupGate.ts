import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

/**
 * Per-repository gate for background change-request lookups.
 *
 * A hosting CLI that is broken for a repository (not signed in, no network,
 * hanging until the process timeout) fails every lookup for every branch of
 * that repository. Per-branch caches cannot see that: each branch, worktree
 * and cache epoch starts its own attempt and spawns its own CLI process. The
 * gate remembers the failure per repository and replays it, without calling
 * the CLI, until a backoff window passes. Callers therefore see the same
 * failure they already handle. A success clears the window.
 *
 * Identical lookups that overlap share one in-flight call. When a window
 * ends, the first lookup probes the repository and the other lookups for that
 * repository wait for its outcome instead of each spawning a process.
 */

export const CHANGE_REQUEST_LOOKUP_BACKOFF_BASE = Duration.minutes(2);
export const CHANGE_REQUEST_LOOKUP_BACKOFF_MAX = Duration.hours(1);
const MAX_TRACKED_REPOSITORIES = 2_048;

/** How long a repository's lookups are skipped after `consecutiveFailures` failures. */
export function changeRequestLookupBackoff(consecutiveFailures: number): Duration.Duration {
  const exponent = Math.max(0, consecutiveFailures - 1);
  const backoffMs = Duration.toMillis(CHANGE_REQUEST_LOOKUP_BACKOFF_BASE) * Math.pow(2, exponent);
  return Duration.min(Duration.millis(backoffMs), CHANGE_REQUEST_LOOKUP_BACKOFF_MAX);
}

export interface ChangeRequestLookupKey {
  /** Identifies the hosted repository, e.g. its normalized remote URL. */
  readonly repositoryKey: string;
  /** Identifies one request against that repository (selector, state, limit). */
  readonly requestKey: string;
}

export interface ChangeRequestLookupGate<A, E> {
  readonly run: <R>(
    key: ChangeRequestLookupKey,
    lookup: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /** Clears any backoff for a repository after a lookup outside the gate worked. */
  readonly recordSuccess: (repositoryKey: string) => Effect.Effect<void>;
}

interface RepositoryState<E> {
  readonly failures: number;
  readonly retryAt: number;
  readonly cause: Cause.Cause<E>;
  readonly probe: Deferred.Deferred<void> | null;
}

type Decision<A, E> =
  | { readonly _tag: "share"; readonly shared: Deferred.Deferred<Option.Option<Exit.Exit<A, E>>> }
  | { readonly _tag: "replay"; readonly cause: Cause.Cause<E> }
  | { readonly _tag: "awaitProbe"; readonly probe: Deferred.Deferred<void> }
  | {
      readonly _tag: "lead";
      readonly shared: Deferred.Deferred<Option.Option<Exit.Exit<A, E>>>;
      readonly probe: Deferred.Deferred<void> | null;
    };

export const make = <A, E>(): Effect.Effect<ChangeRequestLookupGate<A, E>> =>
  Effect.sync(() => {
    const repositories = new Map<string, RepositoryState<E>>();
    const inFlight = new Map<string, Deferred.Deferred<Option.Option<Exit.Exit<A, E>>>>();

    const setRepository = (repositoryKey: string, state: RepositoryState<E>) => {
      if (!repositories.has(repositoryKey) && repositories.size >= MAX_TRACKED_REPOSITORIES) {
        const oldestKey = repositories.keys().next().value;
        if (oldestKey !== undefined) repositories.delete(oldestKey);
      }
      repositories.set(repositoryKey, state);
    };

    // Decide and register in one synchronous step so overlapping fibers
    // cannot both become the leader for the same request.
    const decide = (
      key: ChangeRequestLookupKey,
      inFlightKey: string,
      now: number,
    ): Decision<A, E> => {
      const shared = inFlight.get(inFlightKey);
      if (shared !== undefined) return { _tag: "share", shared };
      const state = repositories.get(key.repositoryKey);
      if (state !== undefined) {
        if (now < state.retryAt) return { _tag: "replay", cause: state.cause };
        if (state.probe !== null) return { _tag: "awaitProbe", probe: state.probe };
      }
      const lead = Deferred.makeUnsafe<Option.Option<Exit.Exit<A, E>>>();
      inFlight.set(inFlightKey, lead);
      let probe: Deferred.Deferred<void> | null = null;
      if (state !== undefined) {
        probe = Deferred.makeUnsafe<void>();
        setRepository(key.repositoryKey, { ...state, probe });
      }
      return { _tag: "lead", shared: lead, probe };
    };

    const settle = (
      key: ChangeRequestLookupKey,
      inFlightKey: string,
      decision: Extract<Decision<A, E>, { _tag: "lead" }>,
      exit: Exit.Exit<A, E>,
      finishedAt: number,
    ): Option.Option<Exit.Exit<A, E>> => {
      if (inFlight.get(inFlightKey) === decision.shared) inFlight.delete(inFlightKey);
      const current = repositories.get(key.repositoryKey);
      const ownsProbe =
        current !== undefined && decision.probe !== null && current.probe === decision.probe;
      // Any probe still recorded that this lookup does not own stays in place.
      const otherProbe = current !== undefined && !ownsProbe ? current.probe : null;
      if (Exit.isSuccess(exit)) {
        if (otherProbe === null) {
          repositories.delete(key.repositoryKey);
        } else if (current !== undefined) {
          // Another fiber is probing; let it finish, but drop the window.
          setRepository(key.repositoryKey, { ...current, failures: 0, retryAt: 0 });
        }
        return Option.some(exit);
      }
      if (Cause.hasInterruptsOnly(exit.cause)) {
        if (current !== undefined && ownsProbe) {
          setRepository(key.repositoryKey, { ...current, probe: null });
        }
        return Option.none();
      }
      // A concurrent lookup already opened a window for this outage: keep it
      // rather than counting one outage as several consecutive failures.
      if (current !== undefined && current.retryAt > finishedAt) {
        if (ownsProbe) setRepository(key.repositoryKey, { ...current, probe: null });
        return Option.some(exit);
      }
      const failures = (current?.failures ?? 0) + 1;
      setRepository(key.repositoryKey, {
        failures,
        retryAt: finishedAt + Duration.toMillis(changeRequestLookupBackoff(failures)),
        cause: exit.cause,
        probe: otherProbe,
      });
      return Option.some(exit);
    };

    const fromExit = (exit: Exit.Exit<A, E>): Effect.Effect<A, E> =>
      Exit.isSuccess(exit) ? Effect.succeed(exit.value) : Effect.failCause(exit.cause);

    const run = <R>(
      key: ChangeRequestLookupKey,
      lookup: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> =>
      Effect.gen(function* () {
        const inFlightKey = `${key.repositoryKey}\u0000${key.requestKey}`;
        const now = yield* Clock.currentTimeMillis;
        const decision = decide(key, inFlightKey, now);
        switch (decision._tag) {
          case "replay":
            return yield* Effect.failCause(decision.cause);
          case "share": {
            const outcome = yield* Deferred.await(decision.shared);
            // The leader was interrupted: try again, possibly as the leader.
            if (Option.isNone(outcome)) return yield* run(key, lookup);
            return yield* fromExit(outcome.value);
          }
          case "awaitProbe":
            yield* Deferred.await(decision.probe);
            return yield* run(key, lookup);
          case "lead":
            return yield* lookup.pipe(
              Effect.onExit((exit) =>
                Effect.gen(function* () {
                  const finishedAt = yield* Clock.currentTimeMillis;
                  const outcome = settle(key, inFlightKey, decision, exit, finishedAt);
                  yield* Deferred.succeed(decision.shared, outcome);
                  if (decision.probe !== null) yield* Deferred.succeed(decision.probe, undefined);
                }),
              ),
            );
        }
      });

    const recordSuccess = (repositoryKey: string) =>
      Effect.sync(() => {
        const current = repositories.get(repositoryKey);
        if (current === undefined) return;
        if (current.probe === null) {
          repositories.delete(repositoryKey);
        } else {
          setRepository(repositoryKey, { ...current, failures: 0, retryAt: 0 });
        }
      });

    return { run, recordSuccess } satisfies ChangeRequestLookupGate<A, E>;
  });
