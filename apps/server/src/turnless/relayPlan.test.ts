// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { describe, expect, it } from "@effect/vitest";

import { liveRemoteState, PLAN_NEEDED, PLAN_NEEDED_SIGNED_OUT, RECONNECTING } from "./relayPlan.ts";

const running = {
  enabled: true,
  state: "running",
  url: "https://abcdefghjkmn-m.example.invalid",
  reason: null,
} as const;

describe("liveRemoteState", () => {
  it("says a plan is needed while the relay won't carry this Mac, and stops saying it once connected", () => {
    const refused = liveRemoteState({
      current: running,
      connector: { state: "retrying", inMs: 60_000 },
      planNeeded: true,
      signedIn: true,
    });
    expect(refused).toEqual({ ...running, state: "starting", reason: PLAN_NEEDED });
    expect(
      liveRemoteState({
        current: running,
        connector: { state: "connecting" },
        planNeeded: true,
        signedIn: false,
      }).reason,
    ).toBe(PLAN_NEEDED_SIGNED_OUT);
    expect(
      liveRemoteState({
        current: running,
        connector: { state: "connected" },
        planNeeded: false,
        signedIn: true,
      }),
    ).toEqual(running);
  });

  it("says reconnecting for any other gap, and leaves off and failed states alone", () => {
    expect(
      liveRemoteState({
        current: running,
        connector: { state: "retrying", inMs: 1_000 },
        planNeeded: false,
        signedIn: true,
      }).reason,
    ).toBe(RECONNECTING);
    const off = { enabled: false, state: "off", url: null, reason: null } as const;
    expect(
      liveRemoteState({ current: off, connector: null, planNeeded: true, signedIn: true }),
    ).toEqual(off);
    const failed = { ...running, state: "failed", reason: "x" } as const;
    expect(
      liveRemoteState({
        current: failed,
        connector: { state: "retrying", inMs: 1 },
        planNeeded: true,
        signedIn: true,
      }),
    ).toEqual(failed);
  });
});
