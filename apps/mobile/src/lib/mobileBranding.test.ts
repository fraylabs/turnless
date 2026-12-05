import { describe, expect, it } from "vite-plus/test";
import { resolveMobileLinkPrefixes } from "./mobileBranding";

describe("mobile link isolation", () => {
  it("registers only Turnless links in our build", () => {
    expect(resolveMobileLinkPrefixes("exp://local", true)).toEqual(["exp://local", "turnless://"]);
  });
  it("retains upstream links otherwise", () => {
    expect(resolveMobileLinkPrefixes("exp://local", undefined)).toEqual([
      "exp://local",
      "t3code://",
      "t3code-dev://",
      "t3code-preview://",
    ]);
  });
});
