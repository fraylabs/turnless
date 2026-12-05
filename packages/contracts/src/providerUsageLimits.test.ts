import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ProviderUsageLimitsUpdate, ServerProviderUsageLimits } from "./providerUsageLimits.ts";

const decodeLimits = Schema.decodeUnknownSync(ServerProviderUsageLimits);
const decodeUpdate = Schema.decodeUnknownSync(ProviderUsageLimitsUpdate);

const credits = { hasCredits: true, unlimited: false, balance: "1.0000000000000001" };

describe("provider spending credit contracts", () => {
  it("preserves spending credits separately from reset credits on published snapshots", () => {
    const snapshot = {
      checkedAt: "2026-09-30T00:00:00.000Z",
      windows: [],
      credits,
      creditsCheckedAt: "2026-09-30T00:00:00.000Z",
      resetCredits: { availableCount: 2 },
    };
    expect(decodeLimits(snapshot)).toEqual(snapshot);
  });

  it("preserves sparse omission, explicit clear and credit-only runtime updates", () => {
    for (const update of [
      { windows: [] },
      { windows: [], credits: null },
      { windows: [], credits },
    ]) {
      expect(decodeUpdate(update)).toEqual(update);
    }
  });

  it("requires explicit boolean credit state rather than inferring it from a balance", () => {
    expect(() => decodeUpdate({ windows: [], credits: { balance: "10" } })).toThrow();
    expect(() =>
      decodeUpdate({ windows: [], credits: { hasCredits: "true", unlimited: false } }),
    ).toThrow();
  });
});
