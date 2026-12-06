import { describe, expect, it } from "vite-plus/test";

import {
  accountButtonShown,
  accountButtonView,
  reachLine,
  SIGN_IN_PROMISE,
  emailSignInStep,
} from "./SidebarAccountButton.logic";

const reach = (state: "off" | "starting" | "running" | "failed", reason: string | null = null) => ({
  enabled: state !== "off",
  state,
  url: null,
  reason,
  linkedPhoneIds: [],
});

describe("accountButtonShown", () => {
  it("is hidden in a build with no accounts host", () => {
    expect(accountButtonShown({ accountsConfigured: false, desktop: true, scopes: null })).toBe(
      false,
    );
  });

  it("shows in the Mac's own window", () => {
    expect(accountButtonShown({ accountsConfigured: true, desktop: true, scopes: null })).toBe(
      true,
    );
  });

  it("shows in a browser only for a session that may manage Reach", () => {
    const shown = (scopes: ReadonlyArray<string> | null) =>
      accountButtonShown({ accountsConfigured: true, desktop: false, scopes });
    expect(shown(["relay:read", "relay:write"])).toBe(true);
    expect(shown(["relay:read"])).toBe(false);
    expect(shown(null)).toBe(false);
  });
});

describe("accountButtonView", () => {
  it("offers sign-in when no account is stored", () => {
    const view = accountButtonView({
      account: { signedIn: false, email: null },
      signingIn: false,
      note: null,
      reach: null,
    });
    expect(view).toEqual({
      label: "Sign in",
      icon: "signed-out",
      heading: "Not signed in",
      detail: SIGN_IN_PROMISE,
      action: "sign-in",
    });
  });

  it("looks different once signed in: the initial, the address and sign-out", () => {
    const view = accountButtonView({
      account: { signedIn: true, email: "scout@example.com" },
      signingIn: false,
      note: null,
      reach: reach("running"),
    });
    expect(view.icon).toEqual({ initial: "S" });
    expect(view.label).toBe("Signed in as scout@example.com");
    expect(view.heading).toBe("scout@example.com");
    expect(view.action).toBe("sign-out");
  });

  it("shows signed in even when Google gave no address", () => {
    const view = accountButtonView({
      account: { signedIn: true, email: null },
      signingIn: false,
      note: null,
      reach: null,
    });
    expect(view.heading).toBe("Signed in to Turnless");
    expect(view.icon).toEqual({ initial: "T" });
  });

  it("says the browser is waiting while a sign-in runs, with nothing to press", () => {
    const view = accountButtonView({
      account: { signedIn: false, email: null },
      signingIn: true,
      note: null,
      reach: null,
    });
    expect(view.icon).toBe("signing-in");
    expect(view.action).toBeNull();
  });

  it("a stored account wins over a sign-in still marked as running", () => {
    const view = accountButtonView({
      account: { signedIn: true, email: null },
      signingIn: true,
      note: null,
      reach: null,
    });
    expect(view.action).toBe("sign-out");
  });

  it("keeps the reason a sign-in failed where the sign-in is offered", () => {
    const view = accountButtonView({
      account: null,
      signingIn: false,
      note: "Sign-in was cancelled.",
      reach: null,
    });
    expect(view.detail).toBe("Sign-in was cancelled.");
    expect(view.action).toBe("sign-in");
  });
});

describe("reachLine", () => {
  it("names why a signed-in Mac can't be reached", () => {
    expect(reachLine(reach("failed", "The relay refused the request."))).toBe(
      "The relay refused the request.",
    );
    expect(reachLine(reach("starting", "Needs Turnless Mobile on your account."))).toBe(
      "Needs Turnless Mobile on your account.",
    );
    expect(reachLine(reach("starting"))).toBe("Setting up this Mac's private address…");
    expect(reachLine(reach("off"))).toContain("off in Settings");
    expect(reachLine(reach("running"))).toBe("Your iPhone on this account reaches this Mac.");
  });
});

describe("emailSignInStep", () => {
  it("asks for the address first and sends a code once it reads as an address", () => {
    expect(emailSignInStep({ email: "pat", code: "", codeSent: false, busy: false })).toEqual({
      description: "Use the address you sign in with on your iPhone. We'll email you a code.",
      action: "Send code",
      canSubmit: false,
    });
    expect(
      emailSignInStep({ email: "pat@example.com", code: "", codeSent: false, busy: false })
        .canSubmit,
    ).toBe(true);
  });

  it("then asks for the six digits it sent, and waits while a call runs", () => {
    const step = emailSignInStep({
      email: " pat@example.com ",
      code: "12345",
      codeSent: true,
      busy: false,
    });
    expect(step.description).toBe("Enter the 6-digit code we sent to pat@example.com.");
    expect(step.canSubmit).toBe(false);
    expect(
      emailSignInStep({ email: "pat@example.com", code: "123 456", codeSent: true, busy: false })
        .canSubmit,
    ).toBe(true);
    expect(
      emailSignInStep({ email: "pat@example.com", code: "123456", codeSent: true, busy: true }),
    ).toMatchObject({
      action: "Signing in…",
      canSubmit: false,
    });
  });
});
