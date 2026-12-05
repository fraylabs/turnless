// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { describe, expect, it } from "vite-plus/test";

import { secretSummary } from "./DeliveredSecrets.logic";

describe("57-A delivered secret summary", () => {
  it("shows length and classes, never characters", () => {
    expect(secretSummary({ length: 21, shape: ["digits", "lower", "symbols"] })).toBe(
      "21 characters: digits, lower, symbols",
    );
    expect(secretSummary({ length: 1, shape: [] })).toBe("1 character");
  });
});
