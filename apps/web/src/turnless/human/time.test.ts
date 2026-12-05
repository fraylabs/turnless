import { describe, expect, it } from "vite-plus/test";
import { formatWhen } from "./time";

describe("formatWhen", () => {
  const now = Date.parse("2026-10-08T10:00:00Z");
  it("reads a few seconds of clock skew as just now", () => {
    expect(formatWhen("2026-10-08T10:00:03Z", now)).toBe("Just now");
    expect(formatWhen("2026-10-08T09:43:00Z", now)).toBe("17m ago");
  });
});
