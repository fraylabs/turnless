import { describe, expect, it } from "vite-plus/test";
import { codexSubscriptionStatus } from "./CodexSubscriptionUsage";
const now = Date.parse("2026-09-30T00:00:00Z");
const policy = { thresholdPercent: 95, allowCredits: false };
const limits = {
  checkedAt: new Date(now).toISOString(),
  windows: [{ id: "primary", kind: "session" as const, label: "Session", usedPercent: 95 }],
  credits: { hasCredits: true, unlimited: false, balance: "1000" },
  creditsCheckedAt: new Date(now).toISOString(),
};
describe("Codex usage status", () => {
  it("shows near-limit account and credits without calling credits subscription capacity", () => {
    const status = codexSubscriptionStatus(limits, policy, now);
    expect(status.quota).toContain("Near limit");
    expect(status.credits).toBe("Credits available · balance 1000");
    expect(status.routing).toContain("credits disabled");
  });
  it("labels exhausted subscription separately from opt-in", () => {
    const status = codexSubscriptionStatus(
      { ...limits, windows: [{ ...limits.windows[0]!, usedPercent: 100 }] },
      { ...policy, allowCredits: true },
      now,
    );
    expect(status.quota).toBe("Subscription quota exhausted");
    expect(status.routing).toContain("Credit fallback enabled");
  });
  it("does not claim stale or missing credit evidence is spendable", () => {
    expect(codexSubscriptionStatus(limits, policy, now + 120_001).credits).toContain("unknown");
    expect(codexSubscriptionStatus(undefined, policy, now).quota).toContain("fresh check");
  });
});
