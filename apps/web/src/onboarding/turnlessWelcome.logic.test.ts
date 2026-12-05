import { describe, expect, it } from "@effect/vitest";
import {
  pairRedirectTarget,
  shouldUseTurnlessWelcome,
  welcomeRedirectTarget,
} from "./turnlessWelcome.logic";

describe("shouldUseTurnlessWelcome", () => {
  it("selects Turnless onboarding for a local Turnless build regardless of candidate display name", () => {
    expect(shouldUseTurnlessWelcome({ isTurnlessBuild: true, localAvailable: true })).toBe(true);
  });

  it("keeps the generic wizard for hosted-only and non-Turnless builds", () => {
    expect(shouldUseTurnlessWelcome({ isTurnlessBuild: true, localAvailable: false })).toBe(false);
    expect(shouldUseTurnlessWelcome({ isTurnlessBuild: false, localAvailable: true })).toBe(false);
  });
});

describe("welcomeRedirectTarget", () => {
  it("sends /welcome with a company present to its Inbox", () => {
    expect(welcomeRedirectTarget({ companies: 1, pack: false })).toBe("/inbox");
  });

  it("keeps the first-run dialog for a box with no company, or while the read is pending or failed", () => {
    expect(welcomeRedirectTarget({ companies: 0, pack: false })).toBeNull();
    expect(welcomeRedirectTarget({ companies: "pending", pack: false })).toBeNull();
    expect(welcomeRedirectTarget({ companies: "failed", pack: false })).toBeNull();
  });

  it("keeps the explicit pack entry even when a company exists", () => {
    expect(welcomeRedirectTarget({ companies: 2, pack: true })).toBeNull();
  });
});

describe("pairRedirectTarget", () => {
  it("opens the phone-pairing screen in Turnless builds", () => {
    expect(pairRedirectTarget({ isTurnlessBuild: true })).toBe("/settings/connections");
  });

  it("keeps the existing redirect for other builds", () => {
    expect(pairRedirectTarget({ isTurnlessBuild: false })).toBe("/");
  });
});
