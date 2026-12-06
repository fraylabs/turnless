import { describe, expect, it } from "vite-plus/test";
import { settingsPathOffered } from "./settingsSearch";
import { pairRedirectTarget } from "../../onboarding/turnlessWelcome.logic";

describe("the public app's settings", () => {
  it("leave out account pools and Devices & remote access", () => {
    expect(settingsPathOffered("/settings/ai-accounts", false)).toBe(false);
    expect(settingsPathOffered("/settings/connections", false)).toBe(false);
    expect(settingsPathOffered("/settings/providers", false)).toBe(true);
    expect(settingsPathOffered("/settings/general", false)).toBe(true);
    expect(settingsPathOffered("/settings/connections", true)).toBe(true);
  });

  it("send a pairing link home instead of to phone pairing", () => {
    expect(pairRedirectTarget({ isTurnlessBuild: true, internalTools: false })).toBe("/");
    expect(pairRedirectTarget({ isTurnlessBuild: true, internalTools: true })).toBe(
      "/settings/connections",
    );
  });
});
