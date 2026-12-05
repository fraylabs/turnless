import { describe, expect, it } from "vite-plus/test";
import { updaterFailureReason } from "./updaterFailureReason.ts";
describe("updater failure cause", () => {
  it("retains disk exhaustion without exposing upstream paths", () => {
    expect(updaterFailureReason(new Error("ENOSPC: /private/user/token"))).toBe(
      "Insufficient disk space (ENOSPC).",
    );
    expect(updaterFailureReason({ cause: { code: "ENOSPC" } })).toBe(
      "Insufficient disk space (ENOSPC).",
    );
  });
  it("does not guess from bare numeric errno or leak unrecognized messages", () => {
    expect(updaterFailureReason({ code: 28, message: "secret https://private" })).toBeNull();
  });
  it("bounds cycles and recognizes safe permission causes", () => {
    const cause: { cause?: unknown } = {};
    cause.cause = cause;
    expect(updaterFailureReason(cause)).toBeNull();
    expect(updaterFailureReason({ code: "EACCES" })).toBe(
      "Permission denied while installing the update.",
    );
  });
});
