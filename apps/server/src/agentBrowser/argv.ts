/**
 * The agent browser's command line. It is honest Chromium: a private profile,
 * our extension, and the switches that keep it from prompting on the Mac.
 * Nothing that drives it from outside or disguises it.
 */

interface BrowserArgvInput {
  readonly profileDir: string;
  readonly platform: NodeJS.Platform;
  /** Only Linux as root (Boat) may run Chromium without its sandbox. */
  readonly root: boolean;
}

export interface AgentBrowserArgvInput extends BrowserArgvInput {
  readonly extensionDir: string;
}

export function browserProfileArgv(profileDir: string): string[] {
  return [`--user-data-dir=${profileDir}`, "--no-first-run"];
}

function browserArgv(input: BrowserArgvInput, extensionDir?: string): string[] {
  const features = [
    // No Cast discovery prompt.
    "MediaRouter",
    ...(extensionDir === undefined ? [] : ["CalculateNativeWinOcclusion"]),
    ...(input.platform === "darwin" ? ["MacAppCodeSignClone"] : []),
  ];
  return [
    ...browserProfileArgv(input.profileDir),
    "--no-default-browser-check",
    `--disable-features=${features.join(",")}`,
    ...(extensionDir === undefined
      ? []
      : [
          // Avoid moving the viewport when trusted input attaches the extension debugger.
          "--silent-debugger-extension-api",
          // A window behind other apps still paints, so a seat's screenshot is current.
          "--disable-backgrounding-occluded-windows",
          `--load-extension=${extensionDir}`,
          `--disable-extensions-except=${extensionDir}`,
        ]),
    // Chromium never touches the Keychain on the Mac, so it can never prompt.
    ...(input.platform === "darwin" ? ["--use-mock-keychain"] : []),
    ...(input.platform === "linux" ? ["--password-store=basic"] : []),
    ...(input.platform === "linux" && input.root ? ["--no-sandbox"] : []),
  ];
}

export function agentBrowserArgv(input: AgentBrowserArgvInput): string[] {
  return browserArgv(input, input.extensionDir);
}

export function ownerBrowserArgv(profileDir: string): string[] {
  return browserArgv({ profileDir, platform: "darwin", root: false });
}

/** The browser inherits display and locale, never Turnless's own credentials or settings. */
export function browserLaunchEnvironment(): NodeJS.ProcessEnv {
  const names = [
    "HOME",
    "PATH",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XDG_RUNTIME_DIR",
    "XAUTHORITY",
  ];
  return Object.fromEntries(
    names.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])),
  );
}

const FORBIDDEN: ReadonlyArray<RegExp> = [
  /^--remote-debugging/i,
  /^--remote-allow-origins/i,
  /^--enable-automation/i,
  /^--headless/i,
  /AutomationControlled/i,
  /^--(enable|disable)-blink-features/i,
  /^--blink-settings/i,
  /^--user-agent/i,
  /^--auto-open-devtools/i,
  /^--load-extension=.*,/i,
];

/** Every switch the agent browser must never start with. `--no-sandbox` counts unless allowed. */
export function forbiddenAgentBrowserFlags(
  argv: ReadonlyArray<string>,
  options: { readonly allowNoSandbox: boolean },
): string[] {
  return argv.filter(
    (arg) =>
      FORBIDDEN.some((pattern) => pattern.test(arg)) ||
      (!options.allowNoSandbox && /^--no-sandbox/i.test(arg)),
  );
}
