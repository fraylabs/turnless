import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import {
  type ActAsRosterKeepaliveOutcome,
  custodyInfrastructureSeat,
  custodyKeepaliveOutcome,
  type NativeActAsRoster,
  runActAsRosterKeepalive,
} from "./ActAsRosterKeepalive.ts";

const roster = (proof: string, seats = 2): NativeActAsRoster => ({
  activeThreadIds: Array.from({ length: seats }, (_, index) => "seat-" + index),
  nativeRosterProofDigest: proof.repeat(64),
});

/** Runs the keepalive against a mutable roster; every send lands in `sent`, answered by `outcomes` (then "refreshed"). */
const harness = Effect.fnUntraced(function* (options: { current?: NativeActAsRoster | undefined; outcomes?: Array<Effect.Effect<ActAsRosterKeepaliveOutcome>> } = {}) {
  const state = { current: "current" in options ? options.current : roster("a") };
  const outcomes = options.outcomes ?? [];
  const sent = yield* Queue.unbounded<NativeActAsRoster>();
  const wake = yield* Queue.dropping<void>(1);
  const fiber = yield* runActAsRosterKeepalive({
    roster: Effect.sync(() => state.current),
    send: (current) => Queue.offer(sent, current).pipe(Effect.andThen(outcomes.shift() ?? Effect.succeed("refreshed" as const))),
    changed: Queue.take(wake),
  }).pipe(Effect.forkChild);
  const sends = Queue.size(sent);
  // Let the keepalive settle into its next wait before each 30 s step, so each check runs at its own time.
  const settle = Effect.gen(function* () { for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow; });
  const advance = (seconds: number) => Effect.gen(function* () {
    for (let elapsed = 0; elapsed < seconds; elapsed += 30) yield* settle.pipe(Effect.andThen(TestClock.adjust("30 seconds")));
    yield* settle;
  });
  return { state, sent, wake, fiber, sends, settle, advance };
});

describe("ActAs roster keepalive", () => {
  it.effect("sends at start, then re-sends the unchanged roster every two minutes", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      assert.deepStrictEqual(yield* Queue.take(h.sent), roster("a"));
      yield* h.advance(90);
      assert.strictEqual(yield* h.sends, 0);
      yield* h.advance(30);
      assert.deepStrictEqual(yield* Queue.take(h.sent), roster("a"));
      yield* h.advance(90);
      assert.strictEqual(yield* h.sends, 0);
      yield* h.advance(30);
      yield* Queue.take(h.sent);
      yield* Fiber.interrupt(h.fiber);
    }));

  it.effect("sends at once when a roster event reports a changed roster", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      yield* Queue.take(h.sent);
      yield* Queue.offer(h.wake, undefined);
      while ((yield* Queue.size(h.wake)) > 0) yield* Effect.yieldNow;
      yield* h.settle;
      assert.strictEqual(yield* h.sends, 0, "an unchanged roster waits for its refresh");
      h.state.current = roster("b", 1);
      yield* Queue.offer(h.wake, undefined);
      assert.deepStrictEqual(yield* Queue.take(h.sent), roster("b", 1));
      h.state.current = roster("c", 3);
      yield* h.advance(30);
      assert.deepStrictEqual(yield* Queue.take(h.sent), roster("c", 3), "a change no event announced is caught by the check");
      yield* Fiber.interrupt(h.fiber);
    }));

  it.effect("backs off after failures, survives defects, and resumes the refresh after success", () =>
    Effect.gen(function* () {
      const h = yield* harness({ outcomes: [Effect.die("boom"), Effect.succeed<ActAsRosterKeepaliveOutcome>("custody-unavailable"),
        Effect.succeed<ActAsRosterKeepaliveOutcome>("custody-refused"), Effect.succeed<ActAsRosterKeepaliveOutcome>("refreshed")] });
      yield* Queue.take(h.sent); // dies: nothing recorded, the next check retries
      yield* h.advance(30);
      yield* Queue.take(h.sent); // 1st failure: retry in 30 s
      yield* h.advance(30);
      yield* Queue.take(h.sent); // 2nd failure: retry in 60 s
      yield* h.advance(30);
      assert.strictEqual(yield* h.sends, 0);
      yield* h.advance(30);
      yield* Queue.take(h.sent); // refreshed: back to every 2 minutes
      yield* h.advance(90);
      assert.strictEqual(yield* h.sends, 0);
      yield* h.advance(30);
      yield* Queue.take(h.sent);
      yield* Fiber.interrupt(h.fiber);
    }));

  it.effect("sends nothing while the native roster can't be read", () =>
    Effect.gen(function* () {
      const h = yield* harness({ current: undefined });
      yield* h.advance(300);
      assert.strictEqual(yield* h.sends, 0);
      h.state.current = roster("a");
      yield* h.advance(30);
      yield* Queue.take(h.sent);
      yield* Fiber.interrupt(h.fiber);
    }));
});

describe("custodyKeepaliveOutcome", () => {
  it("maps the custody reply to fixed outcome codes", () => {
    assert.strictEqual(custodyKeepaliveOutcome(200, { result: { refreshed: true, revision: 2, expiresAt: "2026-10-28T00:05:00.000Z" } }), "refreshed");
    for (const reason of ["not-loaded", "not-owner", "not-enrolled"] as const)
      assert.strictEqual(custodyKeepaliveOutcome(200, { result: { refreshed: false, reason } }), reason);
    assert.strictEqual(custodyKeepaliveOutcome(400, { error: "ActAs could not be reached." }), "custody-refused");
    assert.strictEqual(custodyKeepaliveOutcome(403, undefined), "custody-refused");
    assert.strictEqual(custodyKeepaliveOutcome(200, undefined), "invalid-response");
    assert.strictEqual(custodyKeepaliveOutcome(200, { result: { refreshed: true } }), "invalid-response");
    assert.strictEqual(custodyKeepaliveOutcome(200, { result: { refreshed: false, reason: "other" } }), "invalid-response");
  });
});

describe("custodyInfrastructureSeat", () => {
  it("reads the seat custody names as Infrastructure, and nothing before custody is loaded or on a refusal", () => {
    const named = "c0d414df-0000-4000-8000-00000000000a";
    assert.strictEqual(custodyInfrastructureSeat(200, { result: { seatId: named } }), named);
    assert.strictEqual(custodyInfrastructureSeat(200, { result: { seatId: "f0000009-0000-8000-8000-000000000009" } }),
      "f0000009-0000-8000-8000-000000000009");
    assert.strictEqual(custodyInfrastructureSeat(200, { result: { seatId: null } }), undefined);
    assert.strictEqual(custodyInfrastructureSeat(400, { error: "Use the host ActAs Infrastructure seat request." }), undefined);
    assert.strictEqual(custodyInfrastructureSeat(200, { result: { seatId: "x".repeat(201) } }), undefined);
    assert.strictEqual(custodyInfrastructureSeat(200, undefined), undefined);
  });
});
