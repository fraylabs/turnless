import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as ChangeRequestLookupGate from "./ChangeRequestLookupGate.ts";

class LookupFailed {
  readonly _tag = "LookupFailed";
  readonly attempt: number;
  constructor(attempt: number) {
    this.attempt = attempt;
  }
}

const repo = (requestKey: string) => ({ repositoryKey: "remote\u0000example/repo", requestKey });

/** A lookup that records each call and answers from `outcome`. */
const makeLookup = (outcome: { fail: boolean }) => {
  let calls = 0;
  const lookup = Effect.suspend((): Effect.Effect<ReadonlyArray<string>, LookupFailed> => {
    calls += 1;
    return outcome.fail
      ? Effect.fail(new LookupFailed(calls))
      : Effect.succeed<ReadonlyArray<string>>([`answer-${calls}`]);
  });
  return { lookup, calls: () => calls };
};

/** A lookup that records each call and waits for `release` before answering. */
const makeHeldLookup = (release: Deferred.Deferred<boolean>) => {
  let calls = 0;
  const lookup = Effect.suspend((): Effect.Effect<ReadonlyArray<string>, LookupFailed> => {
    calls += 1;
    const attempt = calls;
    return Deferred.await(release).pipe(
      Effect.flatMap((fail): Effect.Effect<ReadonlyArray<string>, LookupFailed> =>
        fail
          ? Effect.fail(new LookupFailed(attempt))
          : Effect.succeed<ReadonlyArray<string>>([`answer-${attempt}`]),
      ),
    );
  });
  return { lookup, calls: () => calls };
};

it("grows the backoff from minutes up to an hour", () => {
  assert.equal(Duration.toMillis(ChangeRequestLookupGate.changeRequestLookupBackoff(1)), 120_000);
  assert.equal(Duration.toMillis(ChangeRequestLookupGate.changeRequestLookupBackoff(2)), 240_000);
  assert.equal(Duration.toMillis(ChangeRequestLookupGate.changeRequestLookupBackoff(3)), 480_000);
  assert.equal(
    Duration.toMillis(ChangeRequestLookupGate.changeRequestLookupBackoff(30)),
    3_600_000,
  );
});

it.effect("replays a failure for the whole repository until the window passes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(0);
    const gate = yield* ChangeRequestLookupGate.make<ReadonlyArray<string>, LookupFailed>();
    const outcome = { fail: true };
    const { lookup, calls } = makeLookup(outcome);

    const first = yield* Effect.flip(gate.run(repo("branch-a"), lookup));
    assert.equal(first.attempt, 1);
    // A different request against the same repository does not run.
    const replayed = yield* Effect.flip(gate.run(repo("branch-b"), lookup));
    assert.strictEqual(replayed, first);
    assert.equal(calls(), 1);

    // Another repository is unaffected.
    const other = yield* Effect.flip(
      gate.run({ repositoryKey: "remote\u0000example/other", requestKey: "branch-a" }, lookup),
    );
    assert.equal(other.attempt, 2);

    yield* TestClock.adjust(Duration.minutes(1));
    yield* Effect.flip(gate.run(repo("branch-a"), lookup));
    assert.equal(calls(), 2);

    // The window doubles after a second consecutive failure.
    yield* TestClock.adjust(Duration.minutes(1));
    const second = yield* Effect.flip(gate.run(repo("branch-a"), lookup));
    assert.equal(second.attempt, 3);
    yield* TestClock.adjust(Duration.minutes(3));
    yield* Effect.flip(gate.run(repo("branch-b"), lookup));
    assert.equal(calls(), 3);
    yield* TestClock.adjust(Duration.minutes(1));

    // A success clears the window: the next failure starts over at the base.
    outcome.fail = false;
    assert.deepEqual(yield* gate.run(repo("branch-a"), lookup), ["answer-4"]);
    outcome.fail = true;
    yield* Effect.flip(gate.run(repo("branch-a"), lookup));
    assert.equal(calls(), 5);
    yield* TestClock.adjust(Duration.minutes(2));
    yield* Effect.flip(gate.run(repo("branch-a"), lookup));
    assert.equal(calls(), 6);
  }),
);

it.effect("leaves healthy repositories alone", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(0);
    const gate = yield* ChangeRequestLookupGate.make<ReadonlyArray<string>, LookupFailed>();
    const { lookup, calls } = makeLookup({ fail: false });

    assert.deepEqual(yield* gate.run(repo("branch-a"), lookup), ["answer-1"]);
    assert.deepEqual(yield* gate.run(repo("branch-a"), lookup), ["answer-2"]);
    assert.deepEqual(yield* gate.run(repo("branch-b"), lookup), ["answer-3"]);
    assert.equal(calls(), 3);
  }),
);

it.effect("recordSuccess clears the window", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(0);
    const gate = yield* ChangeRequestLookupGate.make<ReadonlyArray<string>, LookupFailed>();
    const outcome = { fail: true };
    const { lookup, calls } = makeLookup(outcome);

    yield* Effect.flip(gate.run(repo("branch-a"), lookup));
    yield* gate.recordSuccess(repo("branch-a").repositoryKey);
    outcome.fail = false;
    assert.deepEqual(yield* gate.run(repo("branch-b"), lookup), ["answer-2"]);
    assert.equal(calls(), 2);
  }),
);

it.effect("overlapping identical lookups share one call", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(0);
    const gate = yield* ChangeRequestLookupGate.make<ReadonlyArray<string>, LookupFailed>();
    const release = yield* Deferred.make<boolean>();
    const { lookup, calls } = makeHeldLookup(release);

    const leader = yield* Effect.forkChild(gate.run(repo("branch-a"), lookup), {
      startImmediately: true,
    });
    const follower = yield* Effect.forkChild(gate.run(repo("branch-a"), lookup), {
      startImmediately: true,
    });
    assert.equal(calls(), 1);

    yield* Deferred.succeed(release, false);
    assert.deepEqual(yield* Fiber.join(leader), ["answer-1"]);
    assert.deepEqual(yield* Fiber.join(follower), ["answer-1"]);
    assert.equal(calls(), 1);

    // Once settled, the next lookup runs on its own.
    assert.deepEqual(yield* gate.run(repo("branch-a"), lookup), ["answer-2"]);
  }),
);

it.effect("after a window, one probe answers for the repository", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(0);
    const gate = yield* ChangeRequestLookupGate.make<ReadonlyArray<string>, LookupFailed>();
    const release = yield* Deferred.make<boolean>();
    const { lookup, calls } = makeHeldLookup(release);

    yield* Effect.flip(gate.run(repo("branch-a"), makeLookup({ fail: true }).lookup));
    yield* TestClock.adjust(Duration.minutes(3));

    const probe = yield* Effect.forkChild(gate.run(repo("branch-a"), lookup), {
      startImmediately: true,
    });
    const waiting = yield* Effect.forkChild(gate.run(repo("branch-b"), lookup), {
      startImmediately: true,
    });
    assert.equal(calls(), 1);

    // The probe fails: the waiting lookup gets the same failure, no call.
    yield* Deferred.succeed(release, true);
    const probeExit = yield* Fiber.await(probe);
    const waitingExit = yield* Fiber.await(waiting);
    assert.isTrue(Exit.isFailure(probeExit));
    assert.isTrue(Exit.isFailure(waitingExit));
    assert.equal(calls(), 1);
  }),
);

it.effect("waiters retry on their own when the shared call is interrupted", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(0);
    const gate = yield* ChangeRequestLookupGate.make<ReadonlyArray<string>, LookupFailed>();
    const release = yield* Deferred.make<boolean>();
    const { lookup, calls } = makeHeldLookup(release);

    const leader = yield* Effect.forkChild(gate.run(repo("branch-a"), lookup), {
      startImmediately: true,
    });
    const follower = yield* Effect.forkChild(gate.run(repo("branch-a"), lookup), {
      startImmediately: true,
    });
    yield* Fiber.interrupt(leader);

    yield* Deferred.succeed(release, false);
    // The follower ran its own call after the leader's was interrupted.
    assert.deepEqual(yield* Fiber.join(follower), ["answer-2"]);
    assert.equal(calls(), 2);
    // An interruption is not a failure: no window was opened.
    assert.deepEqual(yield* gate.run(repo("branch-b"), lookup), ["answer-3"]);
  }),
);

it.effect("a probe that ends inside a newer window does not block later lookups", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(0);
    const gate = yield* ChangeRequestLookupGate.make<ReadonlyArray<string>, LookupFailed>();
    const releaseOld = yield* Deferred.make<boolean>();
    const releaseProbe = yield* Deferred.make<boolean>();
    const old = makeHeldLookup(releaseOld);
    const probeLookup = makeHeldLookup(releaseProbe);

    // A lookup starts while the repository is healthy and stays in flight.
    const oldFiber = yield* Effect.forkChild(gate.run(repo("branch-old"), old.lookup), {
      startImmediately: true,
    });
    // Another lookup fails and opens a window; after it a probe starts.
    yield* Effect.flip(gate.run(repo("branch-z"), makeLookup({ fail: true }).lookup));
    yield* TestClock.adjust(Duration.minutes(3));
    const probeFiber = yield* Effect.forkChild(gate.run(repo("branch-b"), probeLookup.lookup), {
      startImmediately: true,
    });

    // The older lookup fails first and opens a new window; then the probe fails.
    yield* Deferred.succeed(releaseOld, true);
    yield* Fiber.await(oldFiber);
    yield* Deferred.succeed(releaseProbe, true);
    yield* Fiber.await(probeFiber);

    yield* TestClock.adjust(Duration.minutes(5));
    const later = makeLookup({ fail: false });
    assert.deepEqual(yield* gate.run(repo("branch-c"), later.lookup), ["answer-1"]);
    assert.equal(later.calls(), 1);
  }),
);
