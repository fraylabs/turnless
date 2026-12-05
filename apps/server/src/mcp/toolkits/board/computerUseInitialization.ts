import * as crypto from "node:crypto";

/** Store a bounded stage and diagnostic tail from the fixed, no-secret desktop preflight. */
export type DesktopInitializationStage = "private_stdin" | "desktop_command";
export type DesktopPurpose = "public" | "apple-asc" | "stripe-dashboard" | "site-sign-in";

export function requiresPrivateInputTransportVerification(purpose: DesktopPurpose): boolean {
  return purpose !== "public";
}

/** Verify the stdin channel before private-purpose initialization can type any input. */
export async function verifyPrivateInputTransportForPurpose(input: {
  purpose: DesktopPurpose;
  verify: () => Promise<void>;
  markVerified: () => void;
}): Promise<void> {
  if (!requiresPrivateInputTransportVerification(input.purpose)) return;
  await input.verify();
  input.markVerified();
}

export function keepFailedDesktopForDebug(input: {
  purpose: DesktopPurpose;
  devOpenMcp: string | undefined;
  keepFailed: string | undefined;
}): boolean {
  return input.purpose === "apple-asc" && input.devOpenMcp === "1" && input.keepFailed === "1";
}

const shellWord = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** Builds the exact fixed-purpose script passed as the final `bash -lc` argument to Boat. */
export function buildDesktopInitializationCommand(input: {
  purpose: DesktopPurpose;
  siteId?: string;
  siteStartUrl?: string;
  siteAllowedOrigins?: readonly string[];
  siteUnpackedExtensionIds?: readonly string[];
  commandId?: string;
  appleSignInUrl: string;
  stripeDashboardUrl?: string;
  xwdCoderPreflight: string;
  /** Bash that blocks Mac-only sites on this machine before Chrome starts; exits non-zero if it can't. */
  macSiteBlock?: string;
}): string {
  const siteProfile = input.purpose === "site-sign-in" && input.siteId
    ? `turnless-cu-site-${crypto.createHash("sha256").update(input.siteId).digest("hex").slice(0, 24)}` : undefined;
  const siteValid = input.purpose !== "site-sign-in" || (!!siteProfile && !!input.siteStartUrl && !!input.siteAllowedOrigins?.length &&
    input.siteAllowedOrigins.every((origin) => { try { const url = new URL(origin); return url.protocol === "https:" && url.origin === origin && !url.port; } catch { return false; } }) &&
    input.siteAllowedOrigins.includes(new URL(input.siteStartUrl).origin));
  if (!siteValid) throw new Error("The configured site sign-in entry is incomplete.");
  const policy = JSON.stringify({
    URLBlocklist: ["*"],
    URLAllowlist: input.purpose === "apple-asc" ? ["https://apple.com"]
      : input.purpose === "stripe-dashboard" ? ["https://stripe.com"]
        : input.purpose === "site-sign-in" ? input.siteAllowedOrigins! : [],
    PasswordManagerEnabled: false,
    DeveloperToolsAvailability: 2,
    // DevTools stay off; Developer mode opens so the site's listed extensions can load unpacked. An install
    // blocklist would refuse every unpacked load before Chrome reads its ID; the URL allowlist already keeps the Web Store out.
    ...(input.purpose === "site-sign-in" && input.siteUnpackedExtensionIds?.length ? { ExtensionDeveloperModeSettings: 0 } : {}),
  });
  const privatePreferences = JSON.stringify({ credentials_enable_service: false, profile: { password_manager_enabled: false } });
  const privateProfile = input.purpose === "site-sign-in" ? siteProfile! : input.purpose === "apple-asc" ? "turnless-cu-apple-profile" : "turnless-cu-stripe-profile";
  const profileArgs = `--user-data-dir=/dev/shm/${privateProfile}`;
  const browserSetup = input.purpose !== "public"
    ? [
        `if ! sudo install -d -m 0755 /etc/chromium/policies/managed /etc/opt/chrome/policies/managed || ! printf %s ${shellWord(policy)} | sudo tee /etc/chromium/policies/managed/turnless-computer-use.json /etc/opt/chrome/policies/managed/turnless-computer-use.json >/dev/null; then echo preflight:purpose_policy_install_failed; exit 1; fi`,
        `policy_check_output=$(sudo cat /etc/chromium/policies/managed/turnless-computer-use.json 2>&1); policy_check_exit=$?; if [ "$policy_check_exit" -ne 0 ] || [ "$policy_check_output" != ${shellWord(policy)} ]; then printf 'TURNLESS_DIAGNOSTIC_EXIT=%s\\n' "$policy_check_exit"; printf '%s' "$policy_check_output" | tail -c 1024 | base64 | tr -d '\\n' | sed 's/^/TURNLESS_DIAGNOSTIC_STDERR_B64=/'; printf '\\n'; echo preflight:purpose_policy_verify_failed; exit 0; fi`,
        "pkill -KILL -x chrome >/dev/null 2>&1 || true; pkill -KILL -x google-chrome >/dev/null 2>&1 || true; for n in $(seq 1 20); do if ! pgrep -x chrome >/dev/null 2>&1 && ! pgrep -x google-chrome >/dev/null 2>&1; then break; fi; sleep 0.25; done; if pgrep -x chrome >/dev/null 2>&1 || pgrep -x google-chrome >/dev/null 2>&1; then echo preflight:old_chrome_still_running; exit 1; fi",
        `rm -rf /dev/shm/${privateProfile}`,
        `install -d -m 0700 /dev/shm/${privateProfile}/Default && umask 077 && printf %s ${shellWord(privatePreferences)} > /dev/shm/${privateProfile}/Default/Preferences && chmod 0600 /dev/shm/${privateProfile}/Default/Preferences && test "$(cat /dev/shm/${privateProfile}/Default/Preferences)" = ${shellWord(privatePreferences)} || { echo preflight:profile_preferences_failed; exit 1; }`,
        `nohup google-chrome ${profileArgs} --new-window ${shellWord(input.purpose === "apple-asc" ? input.appleSignInUrl : input.purpose === "site-sign-in" ? input.siteStartUrl! : (input.stripeDashboardUrl ?? "https://dashboard.stripe.com/"))} >/dev/null 2>&1 &`,
      ]
    : ["if ! pgrep -x chrome >/dev/null 2>&1 && ! pgrep -x google-chrome >/dev/null 2>&1; then nohup google-chrome --new-window about:blank >/tmp/computer-use-chrome.log 2>&1 & fi"];
  const commands = [
    `${input.commandId ? `printf 'TURNLESS_COMMAND_ID=%s\\n' ${shellWord(input.commandId)}; ` : ""}if [ -z \"$DISPLAY\" ]; then echo preflight:no_display; exit 1; fi`,
    "xdisplay=${DISPLAY#*:}; xdisplay=${xdisplay%%.*}; if [ ! -S \"/tmp/.X11-unix/X${xdisplay}\" ]; then echo preflight:no_x11_socket; exit 1; fi",
    "if ! command -v xdotool >/dev/null 2>&1; then echo preflight:no_xdotool; exit 1; fi",
    "if ! command -v xwd >/dev/null 2>&1; then if command -v apt-get >/dev/null 2>&1; then xwd_install_output=$(sudo DEBIAN_FRONTEND=noninteractive apt-get install -y x11-apps 2>&1 || { sudo apt-get update -qq >/dev/null 2>&1; sudo DEBIAN_FRONTEND=noninteractive apt-get install -y x11-apps 2>&1; }); xwd_install_exit=$?; if [ \"$xwd_install_exit\" -ne 0 ]; then printf 'TURNLESS_DIAGNOSTIC_EXIT=%s\\n' \"$xwd_install_exit\"; printf '%s' \"$xwd_install_output\" | tail -c 1024 | base64 | tr -d '\\n' | sed 's/^/TURNLESS_DIAGNOSTIC_STDERR_B64=/'; printf '\\n'; echo preflight:xwd_install_failed; exit 0; fi; else echo preflight:no_xwd; exit 1; fi; fi",
    "if ! command -v xwd >/dev/null 2>&1 || ! command -v convert >/dev/null 2>&1; then echo preflight:no_memory_only_screenshot_pipeline; exit 1; fi",
    input.xwdCoderPreflight,
    "if ! command -v google-chrome >/dev/null 2>&1; then echo preflight:no_chrome; exit 1; fi",
    ...(input.macSiteBlock === undefined ? [] : [`if ! (\n${input.macSiteBlock}\n) >/dev/null 2>&1; then echo preflight:mac_site_block_failed; exit 1; fi`]),
    ...browserSetup,
    "for n in $(seq 1 40); do if pgrep -x chrome >/dev/null 2>&1 || pgrep -x google-chrome >/dev/null 2>&1; then break; fi; sleep 0.5; done",
    "if ! pgrep -x chrome >/dev/null 2>&1 && ! pgrep -x google-chrome >/dev/null 2>&1; then echo preflight:chrome_not_started; exit 1; fi",
    "if ps -eo comm,args | awk '$1==\"chrome\" || $1==\"google-chrome\" {print}' | grep -Eq -- '--remote-debugging|--enable-automation|--headless|AutomationControlled'; then echo preflight:chrome_automation_flag; exit 1; fi",
    `geometry=$(xdotool getdisplaygeometry 2>/dev/null) || { echo preflight:display_query_failed; exit 1; }; printf 'geometry:%s\\n' "$geometry"`,
  ];
  const steps = ["display_environment", "x11_socket", "xdotool", "xwd_install", "screenshot_pipeline", "xwd_coder", "chrome_binary",
    ...(input.macSiteBlock === undefined ? [] : ["mac_site_block"]),
    ...(input.purpose !== "public" ? ["purpose_policy_install", "purpose_policy_verify", "old_chrome_shutdown", "profile_cleanup", "profile_preferences", "chrome_launch"] : ["chrome_launch"]),
    "chrome_start_wait", "chrome_start_verify", "chrome_flags", "display_geometry"];
  return commands.map((command, index) =>
    `printf 'TURNLESS_DESKTOP_STEP=${steps[index] ?? "desktop_command"}\\n'; ${command}`,
  ).join("\n");
}

const PREFLIGHT_CODE = /^preflight:[a-z0-9_]+(?:\s|$)/;
const PREFLIGHT_STEPS: Readonly<Record<string, string>> = {
  "preflight:no_display": "display_environment",
  "preflight:no_x11_socket": "x11_socket",
  "preflight:no_xdotool": "xdotool",
  "preflight:xwd_install_failed": "screenshot_pipeline",
  "preflight:no_xwd": "screenshot_pipeline",
  "preflight:no_memory_only_screenshot_pipeline": "screenshot_pipeline",
  "preflight:no_xwd_coder": "xwd_coder",
  "preflight:no_chrome": "chrome_binary",
  "preflight:mac_site_block_failed": "mac_site_block",
  "preflight:purpose_policy_install_failed": "purpose_policy_install",
  "preflight:purpose_policy_verify_failed": "purpose_policy_verify",
  "preflight:old_chrome_still_running": "old_chrome_shutdown",
  "preflight:chrome_not_started": "chrome_start_wait",
  "preflight:chrome_automation_flag": "chrome_flags",
  "preflight:display_query_failed": "display_geometry",
};

export type DesktopInitializationFailure = {
  detail: string;
  commandId?: string;
  step?: string;
  exitCode?: number;
  stderrTail?: string;
  stdoutTail?: string;
};

export function boundedDesktopDiagnosticTail(value: unknown, limit = 1024): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(-limit);
}

export function desktopInitializationFailure(
  stage: DesktopInitializationStage,
  cause: unknown,
  commandId?: string,
): DesktopInitializationFailure {
  const failure = typeof cause === "object" && cause !== null ? cause as Record<string, unknown> : {};
  const stdout = typeof failure.stdoutTail === "string" ? failure.stdoutTail : "";
  const message = cause instanceof Error ? cause.message : "";
  const preflightCode = stdout.match(/(preflight:[a-z0-9_]+)/)?.[1];
  const diagnosticExitCode = stdout.match(/(?:^|\n)TURNLESS_DIAGNOSTIC_EXIT=(\d+)(?:\n|$)/)?.[1];
  const diagnosticStderrB64 = stdout.match(/(?:^|\n)TURNLESS_DIAGNOSTIC_STDERR_B64=([A-Za-z0-9+/=]*)(?:\n|$)/)?.[1];
  const diagnosticCommandId = stdout.match(/(?:^|\n)TURNLESS_COMMAND_ID=([A-Za-z0-9-]+)(?:\n|$)/)?.[1];
  const decodedDiagnosticStderr = diagnosticStderrB64 !== undefined
    ? Buffer.from(diagnosticStderrB64, "base64").toString("utf8")
    : undefined;
  const commandStep = (preflightCode ? PREFLIGHT_STEPS[preflightCode] : undefined)
    ?? stdout.match(/TURNLESS_DESKTOP_STEP=([a-z0-9_]+)/)?.[1]
    ?? message.match(/\bstep=([a-z0-9_]+)/)?.[1];
  const numericExitCode = diagnosticExitCode !== undefined
    ? Number(diagnosticExitCode)
    : typeof failure.exitCode === "number" && Number.isInteger(failure.exitCode) ? failure.exitCode : undefined;
  const rawStderrTail = decodedDiagnosticStderr ?? failure.stderrTail;
  const stderrTail = boundedDesktopDiagnosticTail(rawStderrTail, 240);
  const stdoutTail = boundedDesktopDiagnosticTail(stdout
    .replace(/(?:^|\n)TURNLESS_COMMAND_ID=[A-Za-z0-9-]+\n?/g, "\n")
    .replace(/(?:^|\n)TURNLESS_DIAGNOSTIC_EXIT=\d+\n?/g, "\n")
    .replace(/(?:^|\n)TURNLESS_DIAGNOSTIC_STDERR_B64=[A-Za-z0-9+/=]*\n?/g, "\n"));
  const resolvedCommandId = commandId ?? diagnosticCommandId;
  const diagnostics = {
    ...(resolvedCommandId !== undefined ? { commandId: resolvedCommandId } : {}),
    ...(stdoutTail !== undefined ? { stdoutTail } : {}),
  };
  if (PREFLIGHT_CODE.test(message)) return {
    detail: message.slice(0, 420),
    ...diagnostics,
    ...(commandStep ? { step: commandStep } : {}),
    ...(numericExitCode !== undefined ? { exitCode: numericExitCode } : {}),
    ...(stderrTail !== undefined ? { stderrTail } : {}),
  };
  const code = preflightCode ?? (stage === "private_stdin" ? "preflight:private_stdin_failed" : "preflight:desktop_command_failed");
  const details = [
    `step=${commandStep ?? "desktop_initialization"}`,
    numericExitCode === undefined ? "" : `exit=${numericExitCode}`,
    stderrTail ? `stderr=${stderrTail}` : "",
  ].filter(Boolean).join(" ");
  return {
    detail: `${code} ${details}`.slice(0, 420),
    ...diagnostics,
    ...(commandStep ? { step: commandStep } : {}),
    ...(numericExitCode !== undefined ? { exitCode: numericExitCode } : {}),
    ...(stderrTail !== undefined ? { stderrTail } : {}),
  };
}

export function desktopInitializationFailureDetail(stage: DesktopInitializationStage, cause: unknown): string {
  return desktopInitializationFailure(stage, cause).detail;
}
