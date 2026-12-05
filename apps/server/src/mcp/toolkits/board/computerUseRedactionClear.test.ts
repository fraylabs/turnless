import { describe, expect, it } from "vite-plus/test";
import { computerUseSafeGuardDetail } from "./computerUseErrors.ts";
import { decideSecretRedactionClear, type SecretRedactionClearState } from "./computerUseRedactionClear.ts";

const ready = (): SecretRedactionClearState => ({
  secretInputActive: false,
  secretInputFailed: false,
  pendingProviderHandleCount: 0,
  providerHandleInFlight: false,
  siteApiKeyCaptureArmed: false,
  clearSecretRedactions: true,
  confirmedNonSecretPage: true,
  hasSecretRedactions: true,
  lastScreenshotAt: 10_000,
  lastScreenshotActionCount: 7,
  actionCount: 7,
  now: 10_100,
  lastScreenshotWasMasked: true,
  lastScreenshotWindowFingerprint: "a".repeat(64),
  currentWindowFingerprint: "a".repeat(64),
});

describe("operator-confirmed screenshot mask clearing", () => {
  it("allows one fresh clear only after a normal masked screenshot of the same window", () => {
    expect(decideSecretRedactionClear(ready())).toEqual({ allowed: true });
  });

  it.each([
    ["active private input", { secretInputActive: true }],
    ["failed private input", { secretInputFailed: true }],
    ["pending provider handle", { pendingProviderHandleCount: 1 }],
    ["in-flight provider handle", { providerHandleInFlight: true }],
    ["armed API-key capture", { siteApiKeyCaptureArmed: true }],
  ] as const)("blocks clearing during %s", (_label, patch) => {
    expect(decideSecretRedactionClear({ ...ready(), ...patch })).toMatchObject({ allowed: false });
  });

  it("requires explicit confirmation of a known non-secret page", () => {
    expect(decideSecretRedactionClear({ ...ready(), confirmedNonSecretPage: false }))
      .toEqual({ allowed: false, reason: "operator_confirmation_required" });
  });

  it("rejects a repeat clear after the one-shot mask set has been consumed", () => {
    expect(decideSecretRedactionClear({ ...ready(), hasSecretRedactions: false }))
      .toEqual({ allowed: false, reason: "no_secret_redactions_to_clear" });
  });

  it("requires an earlier fresh normal masked screenshot with no intervening action", () => {
    expect(decideSecretRedactionClear({ ...ready(), lastScreenshotWasMasked: false })).toMatchObject({ allowed: false });
    const { lastScreenshotAt: _lastScreenshotAt, ...withoutScreenshot } = ready();
    expect(decideSecretRedactionClear(withoutScreenshot)).toMatchObject({ allowed: false });
    expect(decideSecretRedactionClear({ ...ready(), now: 70_001 })).toMatchObject({ allowed: false });
    expect(decideSecretRedactionClear({ ...ready(), actionCount: 8 })).toMatchObject({ allowed: false });
  });

  it("keeps the mask when the active window differs from the confirmed screenshot", () => {
    expect(decideSecretRedactionClear({ ...ready(), currentWindowFingerprint: "b".repeat(64) }))
      .toEqual({ allowed: false, reason: "active_window_changed_since_confirmation" });
  });

  it("shows the caller every refusal reason instead of a bare failure class", () => {
    const refusals: Array<Partial<SecretRedactionClearState>> = [
      { secretInputActive: true },
      { pendingProviderHandleCount: 1 },
      { siteApiKeyCaptureArmed: true },
      { confirmedNonSecretPage: false },
      { hasSecretRedactions: false },
      { lastScreenshotWasMasked: false },
      { currentWindowFingerprint: "b".repeat(64) },
    ];
    for (const change of refusals) {
      const decision = decideSecretRedactionClear({ ...ready(), ...change });
      if (decision.allowed) throw new Error("expected a refusal");
      const detail = `Private masks remain in place; ${decision.reason.replaceAll("_", " ")}.`;
      expect(computerUseSafeGuardDetail(detail)).toBe(detail);
    }
  });
});
