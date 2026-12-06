// @effect-diagnostics nodeBuiltinImport:off - The optional boat CLI owns its account config.
import {
  INTERNAL_TOOLS_INCLUDED,
  REMOTE_ACCOUNT_REQUIRED as REMOTE_NOTE,
  VAULT_ACCOUNT_REQUIRED as VAULT_NOTE,
} from "@t3tools/contracts";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeTimersPromises from "node:timers/promises";

export interface BoatAvailability {
  readonly available: boolean;
  readonly reason: string;
  /** Which check failed, for logs only: no CLI output, paths or account details. */
  readonly failedCheck?: "home" | "binary" | "login" | "api" | "timeout" | "exit" | "output";
  readonly binary?: string;
  readonly home?: string;
}

export const BOAT_SETUP =
  "Optional remote computing is off. To enable it, install the boat.dev CLI and sign in to your own boat account, then ask for help again to check the connection. Your first team can work locally without boat.";
const BOAT_BINARY_MISSING =
  "Optional remote computing is off because the boat.dev CLI binary was not found. Install the CLI, then ask for help again to check the connection. Your first team can work locally without boat.";
const BOAT_LOGIN_INACTIVE =
  "Optional remote computing is off because the boat.dev CLI is not signed in to an active account. Sign in to your boat account, then ask for help again to check the connection. Your first team can work locally without boat.";
const exec = NodeUtil.promisify(NodeChildProcess.execFile);

// Builds without internal tools never look for the CLI and never point people at our setup.
const REMOTE_ACCOUNT_REQUIRED = INTERNAL_TOOLS_INCLUDED ? REMOTE_NOTE : "";
const VAULT_ACCOUNT_REQUIRED = INTERNAL_TOOLS_INCLUDED ? VAULT_NOTE : "";
const NO_REMOTE: BoatAvailability = { available: false, reason: "", failedCheck: "binary" };

/** Ask the CLI, never read or copy its credentials. No raw CLI output leaves this probe. */
export async function probeBoat(
  input: {
    readonly environment?: NodeJS.ProcessEnv;
    readonly timeout?: number;
    readonly allowUpdate?: boolean;
  } = {},
): Promise<BoatAvailability> {
  const environment = input.environment ?? process.env;
  const home = environment.TURNLESS_BOAT_HOME || environment.HOME || NodeOS.homedir();
  if (!NodePath.isAbsolute(home))
    return { available: false, reason: BOAT_SETUP, failedCheck: "home" };
  const candidates = [
    environment.TURNLESS_BOAT_BINARY,
    NodePath.join(home, ".ascii/bin/boat"),
    NodePath.join(home, ".local/bin/boat"),
    ...(environment.PATH ?? "")
      .split(NodePath.delimiter)
      .filter(NodePath.isAbsolute)
      .map((dir) => NodePath.join(dir, "boat")),
  ];
  const binary = candidates.find((file): file is string => {
    if (!file || !NodePath.isAbsolute(file)) return false;
    try {
      NodeFS.accessSync(file, NodeFS.constants.X_OK);
      return NodeFS.statSync(file).isFile();
    } catch {
      return false;
    }
  });
  if (!binary) return { available: false, reason: BOAT_BINARY_MISSING, failedCheck: "binary" };
  type Status = {
    account?: { loginState?: unknown; status?: unknown };
    api?: { healthy?: unknown };
  };
  const readStatus = async (args: readonly string[]): Promise<Status> => {
    const { stdout } = await exec(binary, args, {
      env: { ...environment, HOME: home },
      timeout: input.timeout ?? 30000,
      maxBuffer: 256 * 1024,
    });
    return JSON.parse(stdout) as Status;
  };
  const signedIn = (status: Status) =>
    status.account?.loginState === "active" && status.account?.status === "active";
  try {
    let status = await readStatus(["status", "--json", "--no-update"]);
    // A stale CLI can report a live account as signed out until it updates itself, so a
    // signed-out answer gets one retry that lets the CLI update.
    if (!signedIn(status) && input.allowUpdate !== false)
      status = await readStatus(["status", "--json"]);
    if (!signedIn(status))
      return { available: false, reason: BOAT_LOGIN_INACTIVE, failedCheck: "login" };
    if (status.api?.healthy !== true)
      return {
        available: false,
        reason:
          "Could not reach boat.dev. Check your connection, then ask for help again to try again. Your first team can work locally.",
        failedCheck: "api",
      };
    return {
      available: true,
      reason: "Remote computing is connected to your boat account.",
      binary,
      home,
    };
  } catch (cause) {
    const failure = cause as { killed?: unknown; code?: unknown } | undefined;
    return {
      available: false,
      reason:
        "Could not verify your boat connection. Check your connection and boat CLI sign-in, then ask for help again to try again. Your first team can work locally.",
      failedCheck:
        failure?.killed === true
          ? "timeout"
          : typeof failure?.code === "number"
            ? "exit"
            : "output",
    };
  }
}

/** Share concurrent probes, but never make a startup failure permanent. */
export const createBoatAvailability = (
  probe: (allowUpdate: boolean) => Promise<BoatAvailability> = (allowUpdate) =>
    INTERNAL_TOOLS_INCLUDED ? probeBoat({ allowUpdate }) : Promise.resolve(NO_REMOTE),
  now: () => number = Date.now,
  cacheMs = 5_000,
) => {
  let cached: BoatAvailability | undefined;
  let checkedForUpdates = false;
  let expires = 0;
  let pending: Promise<BoatAvailability> | undefined;
  const check = (allowUpdate = true): Promise<BoatAvailability> => {
    const needsUpdateCheck = allowUpdate && !checkedForUpdates;
    if (pending)
      return needsUpdateCheck ? pending.then(() => check(true)) : pending;
    if (cached && now() < expires && !(needsUpdateCheck && cached.failedCheck === "login"))
      return Promise.resolve(cached);
    return (pending = probe(allowUpdate)
      .then((result) => {
        cached = result;
        checkedForUpdates = allowUpdate;
        expires = now() + cacheMs;
        return result;
      })
      .finally(() => {
        pending = undefined;
      }));
  };
  return Object.assign(check, { cached: () => cached });
};
const sharedBoatAvailability = createBoatAvailability();

/** Explicit help and actual remote operations keep the CLI's normal recovery behavior. */
export const boatAvailability = () => sharedBoatAvailability();
export const refreshBoatAvailability = () => sharedBoatAvailability(false);
export const cachedBoatAvailability = sharedBoatAvailability.cached;

export const boatAccountPresent = (status: BoatAvailability): boolean =>
  status.available ||
  (status.failedCheck !== undefined && !["home", "binary", "login"].includes(status.failedCheck));

/** Start a refresh without making discovery wait for the CLI or remote API. */
export async function advertisedBoatAccount(): Promise<boolean> {
  const refresh = refreshBoatAvailability();
  const cached = cachedBoatAvailability();
  if (cached) return boatAccountPresent(cached);

  // Give a cold local check a brief chance to report missing account setup.
  const deadline = new AbortController();
  try {
    return await Promise.race([
      refresh.then(boatAccountPresent),
      NodeTimersPromises.setTimeout(200, true, { signal: deadline.signal }),
    ]);
  } finally {
    deadline.abort();
  }
}

/** Hide the remote command variants in the advertised JSON schema, keeping others intact. */
export function remoteCommandSchema<T>(schema: T, available: boolean): T {
  // review.run runs its checks on Boat too.
  return available ? schema : withoutCommands(withoutCommands(schema, "remote."), "review.");
}

/** Hide every command variant whose name starts with this prefix in an advertised JSON schema. */
export function withoutCommands<T>(schema: T, prefix: string): T {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value))
      return value
        .filter((entry) => {
          const command = (
            entry as { properties?: { command?: { const?: unknown; enum?: unknown[] } } }
          )?.properties?.command;
          const values = command?.enum ?? [command?.const];
          return !values.some((name) => typeof name === "string" && name.startsWith(prefix));
        })
        .map(walk);
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)]));
    return value;
  };
  return walk(schema) as T;
}

/** The help's remote computing section, between `<!-- if:remoteRun -->` and `<!-- endif -->`. */
const REMOTE_SECTION = /<!-- if:remoteRun -->\n([\s\S]*?)<!-- endif -->\n/;

const ACTAS_SECTION = /<!-- if:actas -->\n([\s\S]*?)<!-- endif:actas -->\n/;
const VAULT_SECTIONS = /<!-- if:vault -->\n([\s\S]*?)<!-- endif:vault -->\n/g;
const REMOTE_COMPUTER_SECTIONS = /<!-- if:computerRemote -->\n([\s\S]*?)<!-- endif:computerRemote -->\n/g;
const REMOTE_GUIDANCE = /<!-- if:remote -->\n([\s\S]*?)<!-- endif:remote -->\n/g;
const PRIVATE_REMOTE_COMPUTER_SECTIONS =
  /<!-- if:computerPrivateRemote -->\n([\s\S]*?)<!-- endif:computerPrivateRemote -->\n/g;

/** The help's agent browser section, between `<!-- if:browser -->` and `<!-- endif:browser -->`. */
const BROWSER_SECTION = /<!-- if:browser -->\n([\s\S]*?)<!-- endif:browser -->\n/;
export const guideForAgentBrowser = (guide: string, bundled: boolean): string =>
  guide.replace(BROWSER_SECTION, (_match, section: string) => (bundled ? section : ""));

export const guideForActAs = (guide: string, connected: boolean): string =>
  guide
    .replace(ACTAS_SECTION, (_match, section: string) =>
      connected ? section : VAULT_ACCOUNT_REQUIRED && `${VAULT_ACCOUNT_REQUIRED}\n\n`,
    )
    .replace(VAULT_SECTIONS, (_match, section: string) => (connected ? section : ""))
    .replace(/<!-- if:vault-inline -->(.*?)<!-- endif:vault-inline -->/g, (_match, text: string) =>
      connected ? text : "",
    )
    .replace("## actas: ActAs", connected ? "## actas: ActAs" : "## actas: Vault");

export const guideForBoat = (
  guide: string,
  status: BoatAvailability,
  actasConnected = false,
  agentBrowserBundled = false,
): string => {
  const remoteConnected = boatAccountPresent(status);
  const remoteHelp = remoteConnected ? status.reason : REMOTE_ACCOUNT_REQUIRED;
  return guideForAgentBrowser(guideForActAs(guide, actasConnected), agentBrowserBundled)
    .replace(REMOTE_GUIDANCE, (_match, section: string) =>
      remoteConnected ? section : "",
    )
    .replace(
      "<!-- browserAvailability -->",
      actasConnected || !VAULT_ACCOUNT_REQUIRED ? "" : `${VAULT_ACCOUNT_REQUIRED}\n`,
    )
    .replace("<!-- computerAvailability -->", [
      ...(!remoteConnected && REMOTE_ACCOUNT_REQUIRED ? [REMOTE_ACCOUNT_REQUIRED] : []),
      ...(!actasConnected && VAULT_ACCOUNT_REQUIRED ? [VAULT_ACCOUNT_REQUIRED] : []),
    ].join("\n\n"))
    .replace(REMOTE_SECTION, (_match, section: string) =>
      status.available ? section : remoteHelp && `${remoteHelp}\n\n`,
    )
    .replace(REMOTE_COMPUTER_SECTIONS, (_match, section: string) =>
      remoteConnected ? section : "",
    )
    .replace(PRIVATE_REMOTE_COMPUTER_SECTIONS, (_match, section: string) =>
      remoteConnected && actasConnected ? section : "",
    )
    .replace(
      "## boat: Remote jobs on Boat",
      status.available ? "## boat: Remote jobs on Boat" : "## boat: Remote computing",
    );
};
