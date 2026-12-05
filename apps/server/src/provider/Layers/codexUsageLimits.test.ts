import * as Schema from "effect/Schema";
import * as CodexSchema from "effect-codex-app-server/schema";
import * as CodexErrors from "effect-codex-app-server/errors";
import { describe, expect, it } from "vite-plus/test";

import {
  codexRateLimitsFailureMessage,
  codexRateLimitsToLimits,
  codexRateLimitsToUpdate,
  codexResetCreditsToContract,
} from "./codexUsageLimits.ts";

const checkedAt = "2026-07-18T10:00:00.000Z";
const decodeCodexRead = Schema.decodeUnknownSync(CodexSchema.V2GetAccountRateLimitsResponse);
const decodeCodexUpdate = Schema.decodeUnknownSync(
  CodexSchema.V2AccountRateLimitsUpdatedNotification,
);

describe("codexRateLimitsToLimits", () => {
  it("maps primary and secondary onto the session and weekly windows", () => {
    expect(
      codexRateLimitsToLimits({
        checkedAt,
        snapshot: {
          planType: "plus",
          primary: { usedPercent: 12, resetsAt: 1_784_000_000, windowDurationMins: 300 },
          secondary: { usedPercent: 47, resetsAt: 1_784_500_000, windowDurationMins: 10080 },
        },
      }),
    ).toEqual({
      checkedAt,
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "Session",
          usedPercent: 12,
          windowDurationMins: 300,
          resetsAt: "2026-07-14T03:33:20.000Z",
        },
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 47,
          windowDurationMins: 10080,
          resetsAt: "2026-07-19T22:26:40.000Z",
        },
      ],
    });
  });

  it("treats a lone duration-less primary as monthly on Free and Go", () => {
    expect(
      codexRateLimitsToLimits({
        checkedAt,
        snapshot: { planType: "free", primary: { usedPercent: 80, resetsAt: null } },
      }).windows,
    ).toEqual([
      {
        id: "primary",
        kind: "monthly",
        label: "Monthly",
        usedPercent: 80,
        windowDurationMins: 43_200,
      },
    ]);
  });

  it("selects the main Codex allowance and leaves Spark out", () => {
    const spark = {
      limitId: "codex_bengalfox",
      primary: { usedPercent: 0, windowDurationMins: 300 },
      secondary: { usedPercent: 90, windowDurationMins: 10080 },
    };
    expect(
      codexRateLimitsToLimits({
        checkedAt,
        snapshot: spark,
        rateLimitsByLimitId: {
          codex_bengalfox: spark,
          codex: { secondary: { usedPercent: 42, windowDurationMins: 10080 } },
        },
      }).windows,
    ).toEqual([
      {
        id: "secondary",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 42,
        windowDurationMins: 10080,
      },
    ]);
  });

  it.each([undefined, null, {}])(
    "supports legacy reads with no bucket map: %j",
    (rateLimitsByLimitId) => {
      const snapshot = { primary: { usedPercent: 12, windowDurationMins: 300 } };
      expect(codexRateLimitsToLimits({ checkedAt, snapshot, rateLimitsByLimitId })).toEqual(
        codexRateLimitsToLimits({ checkedAt, snapshot }),
      );
    },
  );

  it("does not show a model-specific legacy snapshot as the main allowance", () => {
    expect(
      codexRateLimitsToLimits({
        checkedAt,
        snapshot: {
          limitId: "codex_bengalfox",
          secondary: { usedPercent: 90 },
        },
      }).windows,
    ).toEqual([]);
  });
});

describe("codexRateLimitsToUpdate", () => {
  it("carries only the windows the notification names", () => {
    expect(
      codexRateLimitsToUpdate({
        secondary: { usedPercent: 51, windowDurationMins: 10080 },
      }),
    ).toEqual({
      windows: [
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 51,
          windowDurationMins: 10080,
        },
      ],
    });
    expect(codexRateLimitsToUpdate({ planType: "plus" })).toBeUndefined();
  });

  it("ignores Spark notifications so they cannot overwrite the main allowance", () => {
    expect(
      codexRateLimitsToUpdate({
        limitId: "codex_bengalfox",
        primary: { usedPercent: 0, windowDurationMins: 300 },
        secondary: { usedPercent: 90, windowDurationMins: 10080 },
      }),
    ).toBeUndefined();
    expect(
      codexRateLimitsToUpdate({
        limitId: "codex",
        secondary: { usedPercent: 42, windowDurationMins: 10080 },
      })?.windows,
    ).toEqual([
      {
        id: "secondary",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 42,
        windowDurationMins: 10080,
      },
    ]);
  });
});

describe("codexRateLimitsFailureMessage", () => {
  it("keeps the JSON-RPC code and nothing else from a request failure", () => {
    expect(
      codexRateLimitsFailureMessage(
        new CodexErrors.CodexAppServerRequestError({
          code: -32603,
          errorMessage:
            "failed to fetch codex rate limits: GET https://chatgpt.com/backend-api/wham/usage failed: 401 Unauthorized",
        }),
      ),
    ).toBe("Codex could not read usage (JSON-RPC -32603).");
  });

  it("phrases a dead process differently from a bad answer", () => {
    expect(
      codexRateLimitsFailureMessage(new CodexErrors.CodexAppServerProcessExitedError({ code: 1 })),
    ).toBe("Codex exited before it could report usage.");
  });
});

describe("codexResetCreditsToContract", () => {
  it("counts available credits and reports the soonest expiry", () => {
    expect(
      codexResetCreditsToContract({
        availableCount: 2,
        credits: [
          { status: "available", expiresAt: 1_784_500_000 },
          { status: "redeemed", expiresAt: 1_700_000_000 },
          { status: "available", expiresAt: 1_784_000_000 },
        ],
      }),
    ).toEqual({ availableCount: 2, nextExpiresAt: "2026-07-14T03:33:20.000Z" });
    expect(codexResetCreditsToContract({ availableCount: 0 })).toEqual({ availableCount: 0 });
    expect(codexResetCreditsToContract(null)).toBeUndefined();
  });

  it("rides along on the probe's limits", () => {
    expect(
      codexRateLimitsToLimits({
        checkedAt,
        snapshot: { primary: { usedPercent: 5, windowDurationMins: 300 } },
        resetCredits: { availableCount: 1 },
      }).resetCredits,
    ).toEqual({ availableCount: 1 });
  });
});

describe("Codex spending credits", () => {
  const credits = { hasCredits: true, unlimited: false, balance: "12.34567890123456789" };

  it("preserves the generated read and notification snapshot without rounding balance", () => {
    const read = decodeCodexRead({
      rateLimits: { credits },
    });
    expect(codexRateLimitsToLimits({ checkedAt, snapshot: read.rateLimits }).credits).toEqual(
      credits,
    );
    const update = decodeCodexUpdate({
      rateLimits: { credits },
    });
    expect(codexRateLimitsToUpdate(update.rateLimits)).toEqual({ windows: [], credits });
  });

  it("keeps spending credits and reset credits separate", () => {
    expect(
      codexRateLimitsToLimits({
        checkedAt,
        snapshot: { credits },
        resetCredits: { availableCount: 2 },
      }),
    ).toEqual({
      checkedAt,
      windows: [],
      credits,
      creditsCheckedAt: checkedAt,
      resetCredits: { availableCount: 2 },
    });
  });

  it("replaces a null balance with an absent balance without losing unlimited status", () => {
    expect(
      codexRateLimitsToUpdate({
        credits: { hasCredits: false, unlimited: true, balance: null },
      }),
    ).toEqual({ windows: [], credits: { hasCredits: false, unlimited: true } });
  });

  it("distinguishes explicit credit clearing from an omitted sparse update", () => {
    expect(codexRateLimitsToUpdate({ credits: null })).toEqual({ windows: [], credits: null });
    expect(codexRateLimitsToUpdate({})).toBeUndefined();
    expect(
      codexRateLimitsToLimits({ checkedAt, snapshot: { credits: null } }).credits,
    ).toBeUndefined();
    expect(codexRateLimitsToLimits({ checkedAt, snapshot: {} }).credits).toBeUndefined();
  });

  it("never takes credits from a model-specific bucket", () => {
    const spark = { limitId: "codex_bengalfox", credits };
    expect(codexRateLimitsToUpdate(spark)).toBeUndefined();
    expect(codexRateLimitsToUpdate({ ...spark, credits: null })).toBeUndefined();
    expect(codexRateLimitsToLimits({ checkedAt, snapshot: spark }).credits).toBeUndefined();
    expect(
      codexRateLimitsToLimits({
        checkedAt,
        snapshot: spark,
        rateLimitsByLimitId: {
          codex: { credits: { hasCredits: false, unlimited: false, balance: "0" } },
        },
      }).credits,
    ).toEqual({ hasCredits: false, unlimited: false, balance: "0" });
    expect(
      codexRateLimitsToLimits({
        checkedAt,
        snapshot: { credits },
        rateLimitsByLimitId: { codex: {} },
      }).credits,
    ).toBeUndefined();
  });
});
