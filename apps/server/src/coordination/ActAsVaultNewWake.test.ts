import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import {
  custodyVaultNewOutcome,
  runActAsVaultNewWake,
  type VaultNewEvent,
  vaultNewWakeBody,
  type VaultNewWaitOutcome,
} from "./ActAsVaultNewWake.ts";

const event = (n: number): VaultNewEvent => ({ path: "/new/2026-11-02-000" + n, note: "Synthetic key " + n, occurredAt: "2026-11-02T00:00:0" + n + ".000Z" });

/** Each wait records its cursor and takes the next outcome; once they run out it waits forever. */
const harness = Effect.fnUntraced(function* (outcomes: Array<VaultNewWaitOutcome>, failWakes = 0) {
  const cursors = yield* Queue.unbounded<number | undefined>();
  const woke = yield* Queue.unbounded<VaultNewEvent>();
  let failures = failWakes;
  const fiber = yield* runActAsVaultNewWake({
    wait: (cursor) => Queue.offer(cursors, cursor).pipe(Effect.andThen(() => {
      const next = outcomes.shift();
      return next ? Effect.succeed(next) : Effect.never;
    })),
    wake: (sent) => failures-- > 0 ? Effect.fail(new Error("board unavailable")) : Queue.offer(woke, sent),
  }).pipe(Effect.forkChild);
  const settle = Effect.gen(function* () { for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow; });
  return { cursors, woke, fiber, settle };
});

describe("ActAs vault new-key wake", () => {
  it.effect("starts with no cursor, wakes once per matched event and always sends the returned cursor back", () =>
    Effect.gen(function* () {
      const h = yield* harness([
        { kind: "matched", cursor: 7, events: [event(1)] },
        { kind: "pending", cursor: 7, events: [] },
        { kind: "matched", cursor: 9, events: [event(2), event(3)] },
      ]);
      yield* h.settle;
      assert.deepStrictEqual(yield* Queue.takeAll(h.cursors), [undefined, 7, 7, 9]);
      assert.deepStrictEqual(yield* Queue.takeAll(h.woke), [event(1), event(2), event(3)]);
      yield* Fiber.interrupt(h.fiber);
    }));

  it.effect("sends no message while pending", () =>
    Effect.gen(function* () {
      const h = yield* harness([{ kind: "pending", cursor: 3, events: [] }, { kind: "pending", cursor: 3, events: [] }]);
      yield* h.settle;
      assert.deepStrictEqual(yield* Queue.takeAll(h.cursors), [undefined, 3, 3]);
      assert.strictEqual(yield* Queue.size(h.woke), 0);
      yield* Fiber.interrupt(h.fiber);
    }));

  it.effect("backs off three minutes on 403 or a network failure, never stops, and keeps its cursor", () =>
    Effect.gen(function* () {
      const h = yield* harness([
        { kind: "pending", cursor: 4, events: [] },
        { kind: "denied", status: 403 },
        { kind: "unavailable" },
        { kind: "matched", cursor: 5, events: [event(1)] },
      ]);
      yield* h.settle;
      assert.deepStrictEqual(yield* Queue.takeAll(h.cursors), [undefined, 4]);
      yield* TestClock.adjust("179 seconds");
      yield* h.settle;
      assert.strictEqual(yield* Queue.size(h.cursors), 0, "no retry inside the backoff");
      yield* TestClock.adjust("1 second");
      yield* h.settle;
      assert.deepStrictEqual(yield* Queue.takeAll(h.cursors), [4]);
      yield* TestClock.adjust("3 minutes");
      yield* h.settle;
      assert.deepStrictEqual(yield* Queue.takeAll(h.cursors), [4, 5]);
      assert.deepStrictEqual(yield* Queue.takeAll(h.woke), [event(1)]);
      yield* Fiber.interrupt(h.fiber);
    }));

  it.effect("waits for custody to load without backing off for long", () =>
    Effect.gen(function* () {
      const h = yield* harness([{ kind: "not-loaded" }, { kind: "pending", cursor: 1, events: [] }]);
      yield* h.settle;
      yield* TestClock.adjust("30 seconds");
      yield* h.settle;
      assert.deepStrictEqual(yield* Queue.takeAll(h.cursors), [undefined, undefined, 1]);
      yield* Fiber.interrupt(h.fiber);
    }));

  it.effect("keeps the cursor when a wake can't be queued, so the event is offered again", () =>
    Effect.gen(function* () {
      const h = yield* harness([{ kind: "matched", cursor: 2, events: [event(1)] }, { kind: "matched", cursor: 2, events: [event(1)] }], 1);
      yield* h.settle;
      assert.strictEqual(yield* Queue.size(h.woke), 0);
      yield* TestClock.adjust("3 minutes");
      yield* h.settle;
      assert.deepStrictEqual(yield* Queue.takeAll(h.cursors), [undefined, undefined, 2]);
      assert.deepStrictEqual(yield* Queue.takeAll(h.woke), [event(1)]);
      yield* Fiber.interrupt(h.fiber);
    }));
});

describe("ActAs vault new-key wake target", () => {
  it.effect("wakes the seat custody reported as Infrastructure", () =>
    Effect.gen(function* () {
      const named = "c0d414df-0000-4000-8000-00000000000a";
      const woke = yield* Queue.unbounded<[VaultNewEvent, string | undefined]>();
      const outcomes: VaultNewWaitOutcome[] = [{ kind: "matched", cursor: 5, events: [event(1)], seatId: named }];
      const fiber = yield* runActAsVaultNewWake({
        wait: () => { const next = outcomes.shift(); return next ? Effect.succeed(next) : Effect.never; },
        wake: (sent, seatId) => Queue.offer(woke, [sent, seatId]),
      }).pipe(Effect.forkChild);
      assert.deepStrictEqual(yield* Queue.take(woke), [event(1), named]);
      yield* Fiber.interrupt(fiber);
    }));
});

describe("custodyVaultNewOutcome", () => {
  it("forwards only path, note and time; no value or other field goes through", () => {
    const outcome = custodyVaultNewOutcome(200, { result: { waited: true, status: "matched", cursor: 8, value: "synthetic-value",
      events: [{ path: "/new/a", note: "Synthetic note", occurredAt: "2026-11-02T00:00:00.000Z", value: "synthetic-value", resourceId: "r1", extra: 1 },
        { path: "/new/b", note: "", occurredAt: "2026-11-02T00:00:01.000Z" }, { note: "no path" }] } });
    assert.deepStrictEqual(outcome, { kind: "matched", cursor: 8, events: [
      { path: "/new/a", note: "Synthetic note", occurredAt: "2026-11-02T00:00:00.000Z" },
      { path: "/new/b", occurredAt: "2026-11-02T00:00:01.000Z" }] });
    assert.strictEqual(JSON.stringify(outcome).includes("synthetic-value"), false);
  });

  it("passes on the seat that waited, so the wake goes to the named Infrastructure seat", () => {
    const named = "c0d414df-0000-4000-8000-00000000000a";
    assert.deepStrictEqual(custodyVaultNewOutcome(200, { result: { waited: true, status: "pending", cursor: 2, events: [], seatId: named } }),
      { kind: "pending", cursor: 2, events: [], seatId: named });
    assert.deepStrictEqual(custodyVaultNewOutcome(200, { result: { waited: true, status: "pending", cursor: 2, events: [], seatId: 7 } }),
      { kind: "pending", cursor: 2, events: [] });
  });

  it("maps refusals to fixed kinds", () => {
    assert.deepStrictEqual(custodyVaultNewOutcome(200, { result: { waited: false, reason: "denied", status: 403 } }), { kind: "denied", status: 403 });
    assert.deepStrictEqual(custodyVaultNewOutcome(200, { result: { waited: false, reason: "not-loaded" } }), { kind: "not-loaded" });
    assert.deepStrictEqual(custodyVaultNewOutcome(200, { result: { waited: false, reason: "unavailable", status: 503 } }), { kind: "unavailable", status: 503 });
    assert.deepStrictEqual(custodyVaultNewOutcome(400, { error: "ActAs custody could not complete this request." }), { kind: "unavailable" });
    assert.deepStrictEqual(custodyVaultNewOutcome(200, { result: { waited: true, status: "matched" } }), { kind: "unavailable" });
  });

  it("words the wake with path, note and time only", () => {
    assert.strictEqual(vaultNewWakeBody(event(1)),
      "The user added /new/2026-11-02-0001: Synthetic key 1; file it using your company’s vault rules and the vault move command.\nSaved 2026-11-02T00:00:01.000Z.");
    assert.strictEqual(vaultNewWakeBody({ path: "/new/x", occurredAt: "t" }),
      "The user added /new/x; file it using your company’s vault rules and the vault move command.\nSaved t.");
  });
});
