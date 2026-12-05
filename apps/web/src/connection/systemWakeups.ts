import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

/** Native resume is needed because macOS may leave an already-visible window visible across sleep. */
export function systemResumeWakeups(
  subscribe: ((listener: () => void) => () => void) | undefined,
): Stream.Stream<"application-active-reconnect"> {
  if (!subscribe) return Stream.empty;
  return Stream.callback((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => subscribe(() => Queue.offerUnsafe(queue, "application-active-reconnect"))),
      (unsubscribe) => Effect.sync(unsubscribe),
    ).pipe(Effect.asVoid),
  );
}
