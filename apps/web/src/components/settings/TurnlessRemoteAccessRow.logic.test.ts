import type { TurnlessRemoteAccessStatus } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { remoteAccessDescription } from "./TurnlessRemoteAccessRow.logic";

const status = (
  state: TurnlessRemoteAccessStatus["state"],
  reason: string | null,
): TurnlessRemoteAccessStatus => ({ enabled: false, state, url: null, reason, linkedPhoneIds: [] });

describe("remoteAccessDescription", () => {
  it("shows why remote access stayed off, such as a build with no relay", () => {
    expect(remoteAccessDescription(status("off", "Remote access can't start: no relay."))).toBe(
      "Remote access can't start: no relay.",
    );
  });

  it("keeps the plain explanation when off for no reason, and the failure reason when failed", () => {
    expect(remoteAccessDescription(status("off", null))).toMatch(
      /^Sign in on your iPhone with the same account/,
    );
    expect(remoteAccessDescription(status("failed", null))).toBe("Couldn't start.");
    expect(remoteAccessDescription(status("failed", "Relay refused."))).toBe("Relay refused.");
  });

  it("says what a starting Mac is waiting on, such as a plan on its account", () => {
    expect(remoteAccessDescription(status("starting", null))).toBe(
      "Setting up this Mac's private address…",
    );
    expect(remoteAccessDescription(status("starting", "Needs Turnless Mobile."))).toBe(
      "Needs Turnless Mobile.",
    );
  });
});
