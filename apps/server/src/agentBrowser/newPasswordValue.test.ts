import { describe, expect, it } from "vite-plus/test";

import { generateNewPassword, NEW_PASSWORD_MAX_LENGTH } from "./newPasswordValue.ts";

describe("generateNewPassword", () => {
  it("18-C is at most 20 characters and has all four classes, every time", () => {
    for (let run = 0; run < 500; run++) {
      const value = generateNewPassword();
      expect(value.length).toBeLessThanOrEqual(NEW_PASSWORD_MAX_LENGTH);
      expect(value.length).toBeGreaterThanOrEqual(8);
      expect(value).toMatch(/[A-Z]/);
      expect(value).toMatch(/[a-z]/);
      expect(value).toMatch(/[0-9]/);
      expect(value).toMatch(/[!#%+=?@]/);
      expect(value).toMatch(/^[A-Za-z0-9_\-!#%+=?@]+$/);
    }
  });

  it("18-C differs between calls", () => {
    expect(new Set(Array.from({ length: 50 }, () => generateNewPassword())).size).toBe(50);
  });
});
