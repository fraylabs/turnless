import { describe, expect, it } from "vite-plus/test";
import {
  DAILY_SEAT_TURN_LIMIT,
  dailyUsageSummary,
  isDailySeatUsageOverLimit,
  nextDailyUsageSnapshot,
  observedTokensForDay,
} from "./DailySeatUsage.ts";

describe("daily seat usage", () => {
  it("counts only new cumulative token usage and handles a provider counter reset", () => {
    expect(
      observedTokensForDay(
        { totalProcessedTokens: 100 },
        [
          { totalProcessedTokens: 130, lastUsedTokens: 30 },
          { totalProcessedTokens: 130, lastUsedTokens: 30 },
          { totalProcessedTokens: 18, lastUsedTokens: 18 },
          { lastUsedTokens: 7 },
        ],
      ),
    ).toBe(55);
  });

  it("alerts only on turns; cached-context token totals never trip it", () => {
    expect(isDailySeatUsageOverLimit(dailyUsageSummary("2026-10-22", 499, 168_069_907))).toBe(false);
    expect(isDailySeatUsageOverLimit(dailyUsageSummary("2026-10-22", DAILY_SEAT_TURN_LIMIT, 0))).toBe(true);
  });

  it("alerts once per UTC day and resets on the next day", () => {
    const alerted = nextDailyUsageSnapshot(null, "2026-10-22", DAILY_SEAT_TURN_LIMIT, 0);
    expect(alerted.alerted).toBe(true);
    expect(nextDailyUsageSnapshot(alerted, "2026-10-22", 12, 500).alerted).toBe(true);
    expect(nextDailyUsageSnapshot(alerted, "2026-10-23", 0, 0).alerted).toBe(false);
  });
});
