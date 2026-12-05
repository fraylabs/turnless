import { assert, describe, expect, it } from "@effect/vitest";
import { DevicePollTransportError, waitForDeviceApproval, type DevicePollResult } from "./ActAsDevicePolling.ts";

describe("ActAs device consent polling", () => {
  it("honors pending intervals, persistent slow-down, and connection-failure backoff", async () => {
    let clock = 0;
    const waits: number[] = [];
    const replies: Array<DevicePollResult | Error> = ["pending", "slow_down", new DevicePollTransportError(), "pending", "approved"];
    await waitForDeviceApproval({ intervalSeconds: 5, expiresAt: 300000, signal: new AbortController().signal,
      now: () => clock, delay: async ms => { waits.push(ms); clock += ms; },
      poll: async () => { const next = replies.shift()!; if (next instanceof Error) throw next; return next; } });
    assert.deepEqual(waits, [5000, 5000, 10000, 20000, 20000]);
  });
  it("stops immediately on denial and never restarts consent", async () => {
    let clock = 0, calls = 0;
    await expect(waitForDeviceApproval({ intervalSeconds: 5, expiresAt: 300000, signal: new AbortController().signal,
      now: () => clock, delay: async ms => { clock += ms; }, poll: async () => { calls++; return "denied"; } })).rejects.toThrow(/denied/);
    assert.equal(calls, 1);
  });
  it("does not poll after expiry or cancellation", async () => {
    for (const cancel of [false, true]) {
      let clock = 0, calls = 0;
      const abort = new AbortController();
      await expect(waitForDeviceApproval({ intervalSeconds: 5, expiresAt: 4000, signal: abort.signal,
        now: () => clock, delay: async ms => { clock += ms; if (cancel) abort.abort(); }, poll: async () => { calls++; return "approved"; } })).rejects.toThrow(cancel ? /cancelled/ : /expired/);
      assert.equal(calls, 0);
    }
  });
});
