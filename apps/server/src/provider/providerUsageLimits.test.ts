import { describe, expect, it } from "vite-plus/test";

import { applyUsageLimitsUpdate, resolveUsageLimitsAfterProbe } from "./providerUsageLimits.ts";

const checkedAt = "2026-09-03T12:00:00.000Z";
const session = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;
const weekly = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 20,
  windowDurationMins: 10_080,
} as const;
const published = { checkedAt, windows: [session, weekly] };

describe("applyUsageLimitsUpdate", () => {
  it("returns the published object itself when no window moved", () => {
    // Codex repeats the same numbers beside every token-usage tick; the
    // ingestion path relies on identity to skip the publish.
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [
          { ...weekly },
          { id: "five_hour", kind: "session", label: "Session", usedPercent: 40 },
        ],
      },
    });
    expect(next).toBe(published);
  });

  it("upserts by id and keeps the reset a percent-only update omits", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 55 }],
      },
    });
    expect(next).not.toBe(published);
    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [{ ...session, usedPercent: 55 }, weekly],
    });
  });

  it("leaves an unsupported account and an empty update alone", () => {
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(
      applyUsageLimitsUpdate({ previous: unsupported, checkedAt, update: { windows: [session] } }),
    ).toBe(unsupported);
    expect(
      applyUsageLimitsUpdate({ previous: published, checkedAt, update: { windows: [] } }),
    ).toBe(published);
  });

  it("preserves reset credits when a streamed window update changes usage", () => {
    const resetCredits = { availableCount: 2, nextExpiresAt: "2026-10-01T00:00:00.000Z" };
    const next = applyUsageLimitsUpdate({
      previous: { ...published, resetCredits },
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { windows: [{ ...session, usedPercent: 55 }] },
    });

    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [{ ...session, usedPercent: 55 }, weekly],
      resetCredits,
    });
  });
});

describe("resolveUsageLimitsAfterProbe", () => {
  it("keeps the last good windows through a failed probe but not an unsupported one", () => {
    const failed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } };
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(resolveUsageLimitsAfterProbe({ published, probed: failed })).toBe(published);
    expect(resolveUsageLimitsAfterProbe({ published, probed: unsupported })).toBe(unsupported);
    expect(resolveUsageLimitsAfterProbe({ published: undefined, probed: failed })).toBe(failed);
  });
});

describe("spending-credit snapshot updates", () => {
  const credits = { hasCredits: true, unlimited: false, balance: "10.01" };
  const previous = {
    ...published,
    credits,
    creditsCheckedAt: checkedAt,
    resetCredits: { availableCount: 1 },
  };
  const nextCheckedAt = "2026-09-03T12:00:05.000Z";

  it("publishes credit-only changes while preserving windows and reset credits", () => {
    const nextCredits = { hasCredits: false, unlimited: false, balance: "0" };
    expect(
      applyUsageLimitsUpdate({
        previous,
        checkedAt: nextCheckedAt,
        update: { windows: [], credits: nextCredits },
      }),
    ).toEqual({ ...previous, credits: nextCredits, creditsCheckedAt: nextCheckedAt });
  });

  it("creates a snapshot from a credit-only update", () => {
    expect(
      applyUsageLimitsUpdate({
        previous: undefined,
        checkedAt,
        update: { windows: [], credits },
      }),
    ).toEqual({ checkedAt, windows: [], credits, creditsCheckedAt: checkedAt });
  });

  it("preserves omitted credits and avoids publishing identical observations", () => {
    expect(
      applyUsageLimitsUpdate({
        previous,
        checkedAt,
        update: { windows: [session], credits: { ...credits } },
      }),
    ).toBe(previous);
    expect(
      applyUsageLimitsUpdate({
        previous,
        checkedAt: nextCheckedAt,
        update: { windows: [{ ...session, usedPercent: 55 }] },
      })?.credits,
    ).toEqual(credits);
  });

  it("clears explicit null credits without retaining stale permission or reset-credit changes", () => {
    const { credits: _credits, creditsCheckedAt: _creditsCheckedAt, ...withoutCredits } = previous;
    expect(
      applyUsageLimitsUpdate({
        previous,
        checkedAt: nextCheckedAt,
        update: { windows: [], credits: null },
      }),
    ).toEqual(withoutCredits);
  });

  it("replaces the whole credit snapshot, including an omitted balance", () => {
    expect(
      applyUsageLimitsUpdate({
        previous,
        checkedAt: nextCheckedAt,
        update: { windows: [], credits: { hasCredits: false, unlimited: false } },
      })?.credits,
    ).toEqual({ hasCredits: false, unlimited: false });
  });

  it("clears old credits on a successful full probe that omits them", () => {
    expect(resolveUsageLimitsAfterProbe({ published: previous, probed: published })).toBe(
      published,
    );
  });

  it("does not turn an unsupported account into a credit-bearing subscription", () => {
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(
      applyUsageLimitsUpdate({
        previous: unsupported,
        checkedAt,
        update: { windows: [], credits },
      }),
    ).toBe(unsupported);
  });
});

it("clears spending credits on a failed probe while retaining quota windows and reset credits", () => {
  const resetCredits = { availableCount: 2 };
  const failed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } };
  expect(
    resolveUsageLimitsAfterProbe({
      published: {
        ...published,
        resetCredits,
        credits: { hasCredits: true, unlimited: false },
        creditsCheckedAt: checkedAt,
      },
      probed: failed,
    }),
  ).toEqual({ ...published, resetCredits });
});

it("refreshes repeated credit observations without refreshing old quota windows", () => {
  const credits = { hasCredits: true, unlimited: false };
  const nextCheckedAt = "2026-09-03T12:05:00.000Z";
  const previous = { ...published, credits, creditsCheckedAt: checkedAt };
  expect(
    applyUsageLimitsUpdate({
      previous,
      checkedAt: nextCheckedAt,
      update: { windows: [], credits },
    }),
  ).toEqual({ ...previous, creditsCheckedAt: nextCheckedAt });
});

it("does not refresh old credits when a window-only event arrives", () => {
  const credits = { hasCredits: true, unlimited: false };
  const nextCheckedAt = "2026-09-03T12:05:00.000Z";
  const previous = { ...published, credits, creditsCheckedAt: checkedAt };
  expect(
    applyUsageLimitsUpdate({
      previous,
      checkedAt: nextCheckedAt,
      update: { windows: [{ ...session, usedPercent: 55 }] },
    }),
  ).toEqual({
    ...previous,
    checkedAt: nextCheckedAt,
    windows: [{ ...session, usedPercent: 55 }, weekly],
  });
});
