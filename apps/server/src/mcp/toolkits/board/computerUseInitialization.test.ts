// @effect-diagnostics nodeBuiltinImport:off - Validate the emitted remote Bash script with bash -n.
import { describe, expect, it } from "vite-plus/test";
import { execFileSync } from "node:child_process";
import { boundedDesktopDiagnosticTail, buildDesktopInitializationCommand, desktopInitializationFailure, desktopInitializationFailureDetail, keepFailedDesktopForDebug, requiresPrivateInputTransportVerification, verifyPrivateInputTransportForPurpose } from "./computerUseInitialization.ts";

describe("private desktop input initialization", () => {
  it("verifies Stripe stdin and records the receipt before private typing", async () => {
    const receipt: { privateStdinVerified?: boolean } = {};
    const calls: string[] = [];
    let transportVerified = false;
    await verifyPrivateInputTransportForPurpose({
      purpose: "stripe-dashboard",
      verify: async () => {
        calls.push("verify");
        transportVerified = true;
      },
      markVerified: () => {
        expect(transportVerified).toBe(true);
        receipt.privateStdinVerified = true;
        calls.push("receipt");
      },
    });

    expect(receipt.privateStdinVerified).toBe(true);
    if (!receipt.privateStdinVerified || !transportVerified) throw new Error("private input must remain fail-closed");
    calls.push("type");
    expect(calls).toEqual(["verify", "receipt", "type"]);
  });

  it("keeps public desktops outside the private-input probe", async () => {
    expect(requiresPrivateInputTransportVerification("apple-asc")).toBe(true);
    expect(requiresPrivateInputTransportVerification("stripe-dashboard")).toBe(true);
    expect(requiresPrivateInputTransportVerification("public")).toBe(false);
    let verifyCount = 0;
    let markCount = 0;
    const verify = async () => { verifyCount += 1; };
    const markVerified = () => { markCount += 1; };
    await verifyPrivateInputTransportForPurpose({ purpose: "public", verify, markVerified });
    expect(verifyCount).toBe(0);
    expect(markCount).toBe(0);
  });

  it("does not mark private stdin verified when its probe fails", async () => {
    let markCount = 0;
    await expect(verifyPrivateInputTransportForPurpose({
      purpose: "stripe-dashboard",
      verify: async () => { throw new Error("probe failed"); },
      markVerified: () => { markCount += 1; },
    })).rejects.toThrow("probe failed");
    expect(markCount).toBe(0);
  });
});

describe("desktopInitializationFailureDetail", () => {
  it("keeps a failed desktop only for the explicit isolated Apple Dev debug mode", () => {
    expect(keepFailedDesktopForDebug({ purpose: "apple-asc", devOpenMcp: "1", keepFailed: "1" })).toBe(true);
    expect(keepFailedDesktopForDebug({ purpose: "public", devOpenMcp: "1", keepFailed: "1" })).toBe(false);
    expect(keepFailedDesktopForDebug({ purpose: "apple-asc", devOpenMcp: undefined, keepFailed: "1" })).toBe(false);
    expect(keepFailedDesktopForDebug({ purpose: "apple-asc", devOpenMcp: "1", keepFailed: undefined })).toBe(false);
  });

  it("builds a syntactically valid exact bash -lc preflight command", () => {
    const command = buildDesktopInitializationCommand({
      purpose: "apple-asc",
      commandId: "e72b8a6e-134e-4c19-a73c-3f4eb945f8ad",
      appleSignInUrl: "https://appstoreconnect.apple.com/",
      xwdCoderPreflight: "if ! convert -list format 2>/dev/null | grep -Eq '^[[:space:]]*XWD\\*?[[:space:]]'; then echo preflight:no_xwd_coder; exit 1; fi",
    });
    expect(() => execFileSync("bash", ["-n", "-c", command])).not.toThrow();
    expect(command).toContain("apt-get install -y x11-apps");
    expect(command).toContain("sudo apt-get update");
    expect(command).toContain("policy_check_output=$(sudo cat /etc/chromium/policies/managed/turnless-computer-use.json");
    expect(command).toContain("/etc/opt/chrome/policies/managed/turnless-computer-use.json");
    expect(command).toContain('"DeveloperToolsAvailability":2');
    expect(command).not.toContain("sudo python3 -c '");
    expect(command).toContain("TURNLESS_DESKTOP_STEP=purpose_policy_verify");
    expect(command).toContain("TURNLESS_COMMAND_ID=%s\\n");
    expect(command).toContain("TURNLESS_DIAGNOSTIC_STDERR_B64=");
    expect(command).not.toContain("managed Chrome policy check: ok");
    expect(command).toContain('"credentials_enable_service":false');
    expect(command).toContain('"password_manager_enabled":false');
    expect(command).toContain("/Default/Preferences");
    expect(command).toContain('"URLAllowlist":["https://apple.com"]');
    expect(command).not.toContain("[*.]");
    expect(command).not.toContain("apple.com/*");
    expect(command.indexOf("profile_preferences")).toBeLessThan(command.indexOf("chrome_launch"));
  });

  it("blocks Mac-only sites as its own step before Chrome starts", () => {
    const block = "echo Mac-only sites blocked: 1 hosts, 0 browser-only";
    for (const purpose of ["public", "stripe-dashboard"] as const) {
      const command = buildDesktopInitializationCommand({
        purpose, macSiteBlock: block,
        appleSignInUrl: "https://appstoreconnect.apple.com/", xwdCoderPreflight: "true",
      });
      expect(() => execFileSync("bash", ["-n", "-c", command])).not.toThrow();
      const lines = command.split("\n");
      const step = (name: string) => lines.findIndex((line) => line.includes(`TURNLESS_DESKTOP_STEP=${name}\\n`));
      // Each step's marker still names its own command.
      expect(lines[step("mac_site_block")]).toContain("if ! (");
      expect(lines[step("chrome_binary")]).toContain("preflight:no_chrome");
      expect(lines[step("chrome_launch")]).toContain("google-chrome");
      expect(step("chrome_binary")).toBeLessThan(step("mac_site_block"));
      expect(step("mac_site_block")).toBeLessThan(step("chrome_launch"));
    }
    expect(desktopInitializationFailure("desktop_command", { stdoutTail: "TURNLESS_DESKTOP_STEP=mac_site_block\npreflight:mac_site_block_failed\n" }).step).toBe("mac_site_block");
    expect(buildDesktopInitializationCommand({ purpose: "public", appleSignInUrl: "https://appstoreconnect.apple.com/", xwdCoderPreflight: "true" })).not.toContain("mac_site_block");
  });

  it("uses origin allowlist entries without rejected path globs for sites and Stripe", () => {
    const siteCommand = buildDesktopInitializationCommand({
      purpose: "site-sign-in", siteId: "render", siteStartUrl: "https://dashboard.render.com/register",
      siteAllowedOrigins: ["https://dashboard.render.com", "https://render.com"],
      appleSignInUrl: "https://appstoreconnect.apple.com/", xwdCoderPreflight: "true",
    });
    const stripeCommand = buildDesktopInitializationCommand({
      purpose: "stripe-dashboard", stripeDashboardUrl: "https://dashboard.stripe.com/login",
      appleSignInUrl: "https://appstoreconnect.apple.com/", xwdCoderPreflight: "true",
    });
    expect(siteCommand).toContain('"URLAllowlist":["https://dashboard.render.com","https://render.com"]');
    expect(stripeCommand).toContain('"URLAllowlist":["https://stripe.com"]');
    expect(siteCommand).not.toContain("render.com/*");
    expect(stripeCommand).not.toContain("stripe.com/*");
  });

  it("builds a generic site policy from exact configured origins and a hashed profile name", () => {
    const command = buildDesktopInitializationCommand({
      purpose: "site-sign-in", siteId: "synthetic-portal", siteStartUrl: "https://portal.example.invalid/login",
      siteAllowedOrigins: ["https://portal.example.invalid", "https://auth.example.invalid"],
      appleSignInUrl: "https://appstoreconnect.apple.com/",
      xwdCoderPreflight: "true",
    });
    expect(() => execFileSync("bash", ["-n", "-c", command])).not.toThrow();
    expect(command).toContain('"URLAllowlist":["https://portal.example.invalid","https://auth.example.invalid"]');
    expect(command).not.toContain("example.invalid/*");
    expect(command).toContain("--user-data-dir=/dev/shm/turnless-cu-site-");
    expect(command).not.toContain("synthetic-portal");
    expect(command).toContain("https://portal.example.invalid/login");
    expect(command).not.toContain("https://dashboard.stripe.com/");
    expect(() => buildDesktopInitializationCommand({ purpose: "site-sign-in", siteId: "synthetic-portal",
      siteStartUrl: "https://outside.example.invalid/", siteAllowedOrigins: ["https://portal.example.invalid"],
      appleSignInUrl: "https://appstoreconnect.apple.com/", xwdCoderPreflight: "true" })).toThrow("incomplete");
  });

  it("opens Developer mode only for sites that list extensions and keeps DevTools off", () => {
    const base = { purpose: "site-sign-in" as const, siteId: "synthetic-portal", siteStartUrl: "https://portal.example.invalid/login",
      siteAllowedOrigins: ["https://portal.example.invalid"], appleSignInUrl: "https://appstoreconnect.apple.com/", xwdCoderPreflight: "true" };
    const command = buildDesktopInitializationCommand({ ...base, siteUnpackedExtensionIds: ["gbdeaknplhpabmkbmaoacnfmjcjmcfja"] });
    expect(() => execFileSync("bash", ["-n", "-c", command])).not.toThrow();
    expect(command).toContain('"DeveloperToolsAvailability":2,"ExtensionDeveloperModeSettings":0}');
    expect(command).not.toContain("ExtensionInstallBlocklist");
    expect(buildDesktopInitializationCommand(base)).not.toContain("ExtensionDeveloperModeSettings");
  });

  it("preserves a known bounded preflight code", () => {
    expect(desktopInitializationFailureDetail("desktop_command", new Error("preflight:no_chrome")))
      .toBe("preflight:no_chrome");
    expect(desktopInitializationFailureDetail("desktop_command", new Error("preflight:no_chrome step=chrome_binary")))
      .toBe("preflight:no_chrome step=chrome_binary");
  });

  it("records step, exit status, and only a bounded sanitized stderr tail", () => {
    const failure = Object.assign(new Error("desktop command exited 23"), {
      exitCode: 2,
      stdoutTail: "TURNLESS_DESKTOP_STEP=old_chrome_shutdown\npreflight:purpose_policy_verify_failed\n",
      stderrTail: `\u001b[31m${"x".repeat(400)}secret tail\u001b[0m\n`,
    });
    const detail = desktopInitializationFailureDetail("desktop_command", failure);
    expect(detail).toContain("step=purpose_policy_verify");
    expect(detail).toContain("exit=2");
    expect(detail).toContain("stderr=");
    expect(detail.length).toBeLessThanOrEqual(420);
    expect(detail).not.toMatch(/[\u0000-\u001f\u007f]/);
    const receiptFailure = desktopInitializationFailure("desktop_command", failure);
    expect(receiptFailure).toMatchObject({ step: "purpose_policy_verify", exitCode: 2 });
    expect(receiptFailure.stderrTail).toBeTruthy();
  });

  it("records an empty stderr tail for a named preflight failure", () => {
    expect(desktopInitializationFailure("desktop_command", Object.assign(new Error("desktop command exited 1"), {
      exitCode: 1,
      stdoutTail: "TURNLESS_DESKTOP_STEP=chrome_binary\npreflight:no_chrome\n",
      stderrTail: "",
    }))).toEqual({
      detail: "preflight:no_chrome step=chrome_binary exit=1",
      stdoutTail: "TURNLESS_DESKTOP_STEP=chrome_binary preflight:no_chrome",
      step: "chrome_binary",
      exitCode: 1,
      stderrTail: "",
    });
  });

  it("decodes inner command diagnostics carried through Boat's stdout error", () => {
    const encoded = Buffer.from("managed Chrome policy mismatch").toString("base64");
    const failure = Object.assign(new Error("desktop command exited 1"), {
      exitCode: 1,
      stdoutTail: `TURNLESS_DESKTOP_STEP=purpose_policy_verify\nTURNLESS_DIAGNOSTIC_EXIT=2\nTURNLESS_DIAGNOSTIC_STDERR_B64=${encoded}\npreflight:purpose_policy_verify_failed\n`,
      stderrTail: "",
    });
    expect(desktopInitializationFailure("desktop_command", failure, "e72b8a6e-134e-4c19-a73c-3f4eb945f8ad")).toEqual({
      detail: "preflight:purpose_policy_verify_failed step=purpose_policy_verify exit=2 stderr=managed Chrome policy mismatch",
      commandId: "e72b8a6e-134e-4c19-a73c-3f4eb945f8ad",
      stdoutTail: "TURNLESS_DESKTOP_STEP=purpose_policy_verify preflight:purpose_policy_verify_failed",
      step: "purpose_policy_verify",
      exitCode: 2,
      stderrTail: "managed Chrome policy mismatch",
    });
  });

  it("keeps diagnostic tails bounded and sanitizes control characters", () => {
    expect(boundedDesktopDiagnosticTail(`prefix\n${"x".repeat(40)}\u001b[31m`, 16)).toBe("xxxxxxxxxxx [31m");
    expect(boundedDesktopDiagnosticTail(undefined)).toBeUndefined();
  });

  it("limits a Stripe desktop to HTTPS Stripe dashboard hosts with DevTools and password saving disabled", () => {
    const command = buildDesktopInitializationCommand({
      purpose: "stripe-dashboard",
      appleSignInUrl: "https://appstoreconnect.apple.com/",
      stripeDashboardUrl: "https://dashboard.stripe.com/",
      xwdCoderPreflight: "true",
    });
    expect(() => execFileSync("bash", ["-n", "-c", command])).not.toThrow();
    expect(command).toContain('"URLAllowlist":["https://stripe.com"]');
    expect(command).not.toContain("stripe.com/*");
    expect(command).not.toContain("[*.]");
    expect(command).toContain('"PasswordManagerEnabled":false');
    expect(command).toContain('"credentials_enable_service":false');
    expect(command).toContain('"password_manager_enabled":false');
    expect(command).toContain('"DeveloperToolsAvailability":2');
    expect(command).toContain("turnless-cu-stripe-profile");
  });

  it("handles non-error failures without stringifying them", () => {
    expect(desktopInitializationFailureDetail("desktop_command", { token: "not persisted" }))
      .toBe("preflight:desktop_command_failed step=desktop_initialization");
  });
});
