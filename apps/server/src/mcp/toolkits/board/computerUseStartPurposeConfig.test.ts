import { describe, expect, it } from "vite-plus/test";
import {
  computerUseApiKeyConfigurationError,
  computerUsePurposeConfigurationError,
} from "./computerUse.ts";

describe("computerUsePurposeConfigurationError", () => {
  it("allows a configured purpose when its provider reports no error", () => {
    const provider = { configurationErrorFor: () => undefined };

    expect(computerUsePurposeConfigurationError(provider, "apple-asc")).toBeUndefined();
    expect(computerUsePurposeConfigurationError(provider, "stripe-dashboard")).toBeUndefined();
  });

  it("returns a provider's safe purpose configuration error", () => {
    const provider = { configurationErrorFor: () => "computer-use.json is invalid." };

    expect(computerUsePurposeConfigurationError(provider, "stripe-dashboard")).toBe(
      "computer-use.json is invalid.",
    );
  });

  it("fails closed when the host provider is absent", () => {
    expect(computerUsePurposeConfigurationError(undefined, "apple-asc")).toBe(
      "The host computer-use purpose configuration is unavailable; private dashboard actions are disabled.",
    );
  });
});

describe("computerUseApiKeyConfigurationError", () => {
  it("treats a provider's undefined error as success for a configured key", () => {
    const provider = {
      apiKeyConfigurationErrorFor: (id: string) =>
        id === "configured-key" ? undefined : "Entry is missing.",
    };

    expect(computerUseApiKeyConfigurationError(provider, "configured-key")).toBeUndefined();
    expect(computerUseApiKeyConfigurationError(provider, "missing-key")).toBe("Entry is missing.");
  });

  it("fails closed when the host provider is absent", () => {
    expect(computerUseApiKeyConfigurationError(undefined, "configured-key")).toBe(
      "The host API-key configuration is unavailable; private app input is disabled.",
    );
  });
});
