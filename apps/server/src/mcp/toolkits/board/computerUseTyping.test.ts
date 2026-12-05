import { describe, expect, it } from "vite-plus/test";
import { appleOrdinaryTypeFailure, buildAppWindowCheckCommand, buildDesktopPointerCommand, buildDesktopWindowFingerprintCommand, computerScrollButton, computerStopFailureSummary, computerUseFailureText, desktopWindowFingerprint, privateFieldRedaction, privateFieldRedactionsForNewInput, typedFieldRedactionsAfterInput, privateInputDisplayFromAppWindowCheck, privateInputDisplayFromWindowCheck, privateInputScreenshotIsFresh, privateMaskRequiresClearBeforeViewportMotion, privateRedactionsForWindow, recordComputerActionFailure, recordComputerTypeFailure } from "./computerUseTyping.ts";

describe("Apple ordinary typing", () => {
  it("allows the account email identifier and only the authorized app literals", () => {
    expect(appleOrdinaryTypeFailure("ops@example.com")).toBeUndefined();
    expect(appleOrdinaryTypeFailure("Turnless")).toBeUndefined();
    expect(appleOrdinaryTypeFailure("sh.turnless.mobile")).toBeUndefined();
    expect(appleOrdinaryTypeFailure("turnless-mobile")).toBeUndefined();
  });

  it("rejects non-email text and controls so Return cannot be injected through typing", () => {
    expect(appleOrdinaryTypeFailure("not an identifier")).toContain("email-form account identifier");
    expect(appleOrdinaryTypeFailure("ops@example.com\nReturn")).toBeDefined();
    expect(appleOrdinaryTypeFailure("@example.com")).toBeDefined();
    expect(appleOrdinaryTypeFailure(`${"a".repeat(65)}@example.com`)).toBeDefined();
  });

  it("records a rejected type request without recording its text", () => {
    const receipt = { failures: [] as Array<{ at: string; operation: "type"; detail: string }> };
    const reason = appleOrdinaryTypeFailure("unapproved text")!;
    recordComputerTypeFailure(receipt, "2026-10-11T00:00:00.000Z", reason);
    expect(receipt.failures).toEqual([{
      at: "2026-10-11T00:00:00.000Z",
      operation: "type",
      detail: reason,
    }]);
    expect(JSON.stringify(receipt)).not.toContain("unapproved text");
  });

  it("surfaces safe computer_type causes while keeping other computer tool failures private", () => {
    expect(computerUseFailureText("computer_type", "desktop command exited 23 step=xdotool_type exit=23"))
      .toBe("desktop command exited 23 step=xdotool_type exit=23");
    expect(computerUseFailureText("computer_secret_type", "private input failed"))
      .toBe("Computer-use action failed; details are in its private receipt.");
  });

  it("records the command cause, step, exit and sanitized stderr without retaining the identifier", () => {
    const receipt = { failures: [] as Array<{ at: string; operation: string; detail: string; step?: string; exitCode?: number; stderrTail?: string }> };
    recordComputerActionFailure(
      receipt,
      "type",
      "2026-10-11T00:00:00.000Z",
      Object.assign(new Error("desktop command exited 23"), {
        step: "xdotool_type",
        exitCode: 23,
        stderrTail: "xdotool: cannot type ops@example.com\u001b[31m\n",
        stdoutTail: "attempted input: ops@example.com\n",
      }),
      "ops@example.com",
    );
    expect(receipt.failures[0]).toMatchObject({
      at: "2026-10-11T00:00:00.000Z",
      operation: "type",
      step: "xdotool_type",
      exitCode: 23,
      stderrTail: "xdotool: cannot type [redacted]",
      stdoutTail: "attempted input: [redacted]",
    });
    expect(receipt.failures[0]?.detail).toContain("exit=23");
    expect(receipt.failures[0]?.detail).toContain("stdout=attempted input: [redacted]");
    expect(JSON.stringify(receipt)).not.toContain("ops@example.com");
    expect(JSON.stringify(receipt)).not.toMatch(/[\u0000-\u001f\u007f]/);
  });

  it("bounds captured command stdout before storing it in an action failure receipt", () => {
    const receipt = { failures: [] as Array<{ at: string; operation: string; detail: string; stdoutTail?: string }> };
    recordComputerActionFailure(
      receipt,
      "click",
      "2026-10-18T00:00:00.000Z",
      Object.assign(new Error("desktop command exited 1"), { stdoutTail: `${"x".repeat(400)}\n` }),
    );
    expect(receipt.failures[0]?.stdoutTail).toBe("x".repeat(240));
    expect(receipt.failures[0]?.stdoutTail?.length).toBe(240);
  });
});

describe("desktop pointer commands", () => {
  it("uses asynchronous pointer movement so clicks do not wait for pointer motion", () => {
    expect(buildDesktopPointerCommand("click", 10, 20, 1)).toBe("xdotool mousemove 10 20 click 1");
    expect(buildDesktopPointerCommand("move", 10, 20)).toBe("xdotool mousemove 10 20");
    expect(buildDesktopPointerCommand("scroll", 10, 20, 5, 3)).toBe("xdotool mousemove --sync 10 20; xdotool click --delay 80 --repeat 3 5");
    expect(buildDesktopPointerCommand("click", 10, 20, 1)).not.toContain("--sync");
  });

  it("maps positive page scroll down to the X11 down-wheel button and never emits a window title", () => {
    expect(computerScrollButton(650)).toBe(5);
    expect(computerScrollButton(-650)).toBe(4);
    expect(desktopWindowFingerprint(`${"a".repeat(64)}\n`)).toBe("a".repeat(64));
    expect(desktopWindowFingerprint("ExampleGames - user@example.com")).toBeUndefined();
    expect(buildDesktopWindowFingerprintCommand()).toContain("sha256sum");
    expect(buildDesktopWindowFingerprintCommand()).not.toContain("echo \"$title\"");
  });

  it("keeps private-field masks on the same page and clears stale coordinates when the window changes", () => {
    const redactions = [{ x: 10, y: 20, width: 300, height: 40 }];
    expect(privateRedactionsForWindow({ redactions, storedFingerprint: "a", currentFingerprint: "a" })).toEqual({ redactions, clear: false });
    expect(privateRedactionsForWindow({ redactions, storedFingerprint: "a", currentFingerprint: "b" })).toEqual({ redactions: [], clear: true });
    expect(privateRedactionsForWindow({ redactions, storedFingerprint: "a" })).toEqual({ redactions, clear: false });
  });

  it("bounds private masks to one visible field and drops them before a changed page can hide a challenge", () => {
    const field = privateFieldRedaction({ x: 420, y: 360, width: 520, height: 52 });
    expect(field).toEqual({ x: 420, y: 360, width: 520, height: 52 });
    expect(privateFieldRedactionsForNewInput({ x: 600, y: 500, width: 300, height: 48 })).toEqual([{ x: 600, y: 500, width: 300, height: 48 }]);
    const email = { x: 600, y: 400, width: 300, height: 48 };
    const password = { x: 600, y: 500, width: 300, height: 48 };
    expect(typedFieldRedactionsAfterInput([email], [password])).toEqual([email, password]);
    expect(typedFieldRedactionsAfterInput([email, password], [email])).toEqual([email, password]);
    expect(() => privateFieldRedaction({ x: 0, y: 0, width: 1920, height: 160 })).toThrow("private-field mask");
    expect(() => privateFieldRedaction({ x: 1800, y: 400, width: 200, height: 48 })).toThrow("private-field mask");
    expect(privateRedactionsForWindow({ redactions: [field], storedFingerprint: "signup-page", currentFingerprint: "challenge-page" }))
      .toEqual({ redactions: [], clear: true });
    expect(privateMaskRequiresClearBeforeViewportMotion([field])).toBe(true);
    expect(privateMaskRequiresClearBeforeViewportMotion([])).toBe(false);
  });

  it("does not expose window titles while identifying the active window", () => {
    expect(buildDesktopWindowFingerprintCommand()).toContain("sha256sum");
    expect(buildDesktopWindowFingerprintCommand()).not.toContain('echo "$title"');
  });
});

describe("private X display handoff", () => {
  it("accepts only a local display returned by the focused-profile check", () => {
    expect(privateInputDisplayFromWindowCheck("chrome-profile|:0")).toBe(":0");
    expect(privateInputDisplayFromWindowCheck("chrome-profile|:12.0")).toBe(":12.0");
    expect(privateInputDisplayFromWindowCheck("chrome-profile| (null)")).toBeUndefined();
    expect(privateInputDisplayFromWindowCheck("chrome-profile|:0; touch /tmp/untrusted")).toBeUndefined();
    expect(privateInputDisplayFromWindowCheck("Warning: something\nchrome-profile|:1\n")).toBe(":1");
    expect(privateInputDisplayFromWindowCheck("chrome-profile|:1\nchrome-profile|:2")).toBeUndefined();
    expect(privateInputDisplayFromWindowCheck("chrome-profile|:0\x1b[3J")).toBe(":0");
    expect(privateInputDisplayFromWindowCheck("chrome-profile|:0\x1b[3J\x1b[H\x1b[2J")).toBe(":0");
    expect(privateInputDisplayFromWindowCheck("chrome-profile|:0\x1b[3J; x")).toBeUndefined();
    expect(privateInputDisplayFromWindowCheck("other-profile|:0")).toBeUndefined();
  });
});

describe("private-input screenshot freshness", () => {
  it("requires a screenshot after the field click and accepts the immediate post-click screenshot", () => {
    const afterClick = { lastScreenshotAt: 10_000, lastScreenshotActionCount: 4, actionCount: 5, now: 10_100 };
    expect(privateInputScreenshotIsFresh(afterClick)).toBe(false);
    expect(privateInputScreenshotIsFresh({ ...afterClick, lastScreenshotAt: 10_050, lastScreenshotActionCount: 5, actionCount: 5 }))
      .toBe(true);
  });

  it("rejects missing and expired screenshots", () => {
    expect(privateInputScreenshotIsFresh({ lastScreenshotAt: undefined, lastScreenshotActionCount: undefined, actionCount: 0, now: 1 }))
      .toBe(false);
    expect(privateInputScreenshotIsFresh({ lastScreenshotAt: 1, lastScreenshotActionCount: 0, actionCount: 0, now: 60_002 }))
      .toBe(false);
    expect(privateInputScreenshotIsFresh({ lastScreenshotAt: 10_000, lastScreenshotActionCount: 0, actionCount: 0, now: 9_999 }))
      .toBe(false);
  });
});

describe("computer stop failure summary", () => {
  it("reports removal without claiming terminal stop, disk erasure or billing cutoff", () => {
    expect(computerStopFailureSummary({ removalConfirmed: true, stopVerified: false })).toEqual({
      stopped: false,
      cleanupPending: true,
      removalConfirmed: true,
      stopVerified: false,
      terminalStopCompletion: "unknown",
      diskErasure: "unknown",
      finalBillingCutoff: "unknown",
      reason: "removal_confirmed_terminal_status_unavailable",
    });
  });

  it("keeps an unconfirmed removal distinct", () => {
    expect(computerStopFailureSummary({ machineId: "bx-test", removalConfirmed: false })).toMatchObject({
      stopped: false,
      machineId: "bx-test",
      removalConfirmed: false,
      reason: "cleanup_unconfirmed",
      diskErasure: "unknown",
      finalBillingCutoff: "unknown",
    });
  });
});

describe("private app-window typing target", () => {
  it("checks the configured process in the foreground window ancestry and accepts only its X display", () => {
    expect(buildAppWindowCheckCommand("Turnless")).toContain("xdotool getactivewindow");
    expect(privateInputDisplayFromAppWindowCheck("app-window|:7|Turnless", "Turnless")).toBe(":7");
    expect(privateInputDisplayFromAppWindowCheck("app-window|:7|google-chrome", "Turnless")).toBeUndefined();
    expect(privateInputDisplayFromAppWindowCheck("app-window|(null)|Turnless", "Turnless")).toBeUndefined();
    expect(() => buildAppWindowCheckCommand("Turnless;whoami")).toThrow();
  });
});
