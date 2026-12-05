import { Effect } from "effect";

/** Hold a per-seat start lock until the effect succeeds, fails, or is interrupted. */
export function withComputerStartLock<A, E, R, E2>(
  locks: Set<string>,
  threadId: string,
  work: Effect.Effect<A, E, R>,
  conflict: () => E2,
): Effect.Effect<A, E | E2, R> {
  return Effect.suspend<A, E | E2, R>(() => {
    if (locks.has(threadId)) return Effect.fail(conflict());
    locks.add(threadId);
    return Effect.ensuring(work, Effect.sync(() => locks.delete(threadId)));
  });
}
