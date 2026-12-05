import { describe, expect, it } from "vite-plus/test";
import type { Thread } from "../../types";
import { subscriptionWait, subscriptionWaitProviderInstanceId } from "./SubscriptionWaitBanner";
const wait = {
  kind: "provider.capacity.waiting",
  payload: {
    eventId: "event1",
    requestId: "request1",
    reason: "waiting-for-subscription-quota",
    nextCheckAt: 1_800_000_000_000,
  },
};
const thread = {
  messages: [{ role: "user", id: "request1" }],
  activities: [wait],
  session: null,
  latestTurn: null,
} as unknown as Thread;
describe("subscription wait banner", () => {
  it("shows a visible wait with a reset time for the current request", () => {
    expect(subscriptionWait(thread)?.sentence).toContain(
      "Waiting for subscription quota — resets at",
    );
  });
  it("clears only when the exact wait is claimed and ignores unrelated claims", () => {
    const claim = {
      ...wait,
      kind: "provider.capacity.claimed",
    } as unknown as Thread["activities"][number];
    expect(subscriptionWait({ ...thread, activities: [...thread.activities, claim] })).toBeNull();
    expect(
      subscriptionWait({
        ...thread,
        activities: [...thread.activities, { ...claim, payload: { eventId: "other" } }],
      }),
    ).not.toBeNull();
  });
  it("says what keeps the wait from clearing, with the probe's error behind Details", () => {
    const blocked = {
      ...wait,
      payload: {
        ...wait.payload,
        reason: "capacity-unknown",
        nextCheckAt: null,
        blocker: { kind: "probe-failed", detail: "workspace routing discovery failed" },
      },
    };
    expect(subscriptionWait({ ...thread, activities: [blocked] } as unknown as Thread)).toEqual({
      sentence:
        "Waiting for fresh subscription quota information. Work is queued. Turnless couldn't check an account's usage and keeps trying.",
      tone: "info",
      raw: "workspace routing discovery failed",
    });
    const signedOut = {
      ...blocked,
      payload: {
        ...blocked.payload,
        blocker: { kind: "signed-out", providerInstanceId: "claudeAgent_work" },
      },
    };
    expect(
      subscriptionWait({ ...thread, activities: [signedOut] } as unknown as Thread)?.action,
    ).toBe("open-accounts");
    expect(
      subscriptionWaitProviderInstanceId({
        ...thread,
        activities: [signedOut],
      } as unknown as Thread),
    ).toBe("claudeAgent_work");
  });
  it("does not describe stopped work as queued", () => {
    expect(
      subscriptionWait({ ...thread, session: { status: "stopped" } as Thread["session"] }),
    ).toBeNull();
  });
  it("does not show old waits for later messages or a running turn", () => {
    expect(
      subscriptionWait({
        ...thread,
        messages: [{ ...thread.messages[0]!, id: "new" as (typeof thread.messages)[number]["id"] }],
      }),
    ).toBeNull();
    expect(
      subscriptionWait({ ...thread, session: { status: "running" } as Thread["session"] }),
    ).toBeNull();
  });
});
