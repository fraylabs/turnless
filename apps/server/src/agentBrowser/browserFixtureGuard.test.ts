import { describe, expect, it } from "vite-plus/test";
import { mayRunBrowserFixture } from "./browserFixtureGuard.ts";

describe("browser fixture guard", () => {
  it("requires Linux and an explicit Boat opt-in", () => {
    expect(mayRunBrowserFixture("darwin", "1")).toBe(false);
    expect(mayRunBrowserFixture("darwin", undefined)).toBe(false);
    expect(mayRunBrowserFixture("linux", undefined)).toBe(false);
    expect(mayRunBrowserFixture("linux", "0")).toBe(false);
    expect(mayRunBrowserFixture("linux", "1")).toBe(true);
  });
});
