// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off preferSchemaOverJson:off - supervises a private local browser and its recovery record.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { browserLaunchEnvironment, ownerBrowserArgv } from "./argv.ts";
import {
  browserExecutableFromCommand,
  readBrowserLockPid,
  readProcessField,
} from "./browserProcess.ts";

const fileName = "owner-browser-hold.json";
export function ownerHoldRefusal(hold?: OwnerHold, seat?: string): string {
  const reloaded = hold?.sites.some((site) => site.seat === seat);
  if (hold?.phase === "return-failed")
    return reloaded
      ? "Hand-back failed. Your page was reloaded. Check it again after the owner retries hand-back."
      : "Hand-back failed. Agent tools are paused until the owner retries.";
  return reloaded
    ? "The owner has the browser. Your page was reloaded. Check it again after hand-back before continuing."
    : "The owner has the browser. Agent tools are paused until hand-back.";
}

export interface HeldSite {
  readonly seat: string;
  readonly site: string;
  readonly title: string;
  readonly allow: ReadonlyArray<string>;
  readonly urls: ReadonlyArray<string>;
}

export interface OwnerHold {
  readonly browserId: string;
  readonly sites: ReadonlyArray<HeldSite>;
  readonly executable: string;
  readonly phase: "preparing" | "opening" | "active" | "returning" | "return-failed";
  readonly process?: OwnerBrowserProcess;
  readonly launcher?: OwnerBrowserProcess;
}

export interface OwnerBrowserProcess {
  readonly pid: number;
  readonly started: string;
}

const activeTools = new Map<string, number>();

function ownerHoldFile(stateDir: string) {
  return NodePath.join(stateDir, fileName);
}

export function clearOwnerHoldWrite(stateDir: string) {
  NodeFS.rmSync(`${ownerHoldFile(stateDir)}.writing`, { force: true });
}

/** This receipt is local to the install, shared by all company and site profiles. */
export function readOwnerHold(stateDir: string): OwnerHold | undefined {
  try {
    const value = JSON.parse(NodeFS.readFileSync(ownerHoldFile(stateDir), "utf8")) as OwnerHold;
    if (
      typeof value.browserId !== "string" ||
      !Array.isArray(value.sites) ||
      typeof value.executable !== "string" ||
      ![value.process, value.launcher].every(
        (identity) =>
          identity === undefined ||
          (Number.isSafeInteger(identity.pid) &&
            identity.pid > 1 &&
            typeof identity.started === "string" &&
            identity.started.length > 0),
      ) ||
      !["preparing", "opening", "active", "returning", "return-failed"].includes(value.phase)
    )
      throw new Error();
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    // A damaged receipt cannot establish that media access has ended.
    throw new Error("The owner browser hold could not be verified.", { cause: error });
  }
}

export function writeOwnerHold(stateDir: string, hold?: OwnerHold) {
  const file = ownerHoldFile(stateDir);
  if (!hold) {
    NodeFS.rmSync(file, { force: true });
    return;
  }
  const temporary = `${file}.writing`;
  try {
    NodeFS.writeFileSync(temporary, JSON.stringify(hold), { mode: 0o600, flag: "wx" });
    NodeFS.renameSync(temporary, file);
  } finally {
    NodeFS.rmSync(temporary, { force: true });
  }
}

export function assertOwnerHoldCanStart(stateDir: string): void {
  if (activeTools.has(stateDir))
    throw new Error("An agent is finishing a browser or desktop step. Try again in a moment.");
}

export function admitOwnerHoldTool(
  stateDir: string,
  seat: string,
): { readonly refusal: string } | { readonly release: () => void } {
  let hold;
  try {
    hold = readOwnerHold(stateDir);
  } catch {
    return { refusal: ownerHoldRefusal() };
  }
  if (hold) return { refusal: ownerHoldRefusal(hold, seat) };
  activeTools.set(stateDir, (activeTools.get(stateDir) ?? 0) + 1);
  return {
    release: () => {
      const remaining = (activeTools.get(stateDir) ?? 1) - 1;
      if (remaining) activeTools.set(stateDir, remaining);
      else activeTools.delete(stateDir);
    },
  };
}

export function ownerHoldTool(name: unknown, input: unknown) {
  if (typeof name !== "string") return false;
  if (name === "turnless" && typeof input === "object" && input !== null && "request" in input) {
    const request = input.request;
    return (
      typeof request === "object" &&
      request !== null &&
      "command" in request &&
      typeof request.command === "string" &&
      /^(browser\.|computer\.)/.test(request.command)
    );
  }
  return /^(browser_|computer_|desktop_(read|act)$|preview_(snapshot$|recording_))/.test(name);
}

export const ownerBrowserLaunch = (
  executable: string,
  profile: string,
  urls: ReadonlyArray<string>,
) => ({
  command: "/usr/bin/open",
  args: [
    "-W",
    "-n",
    "-a",
    NodePath.resolve(executable, "../../.."),
    "--args",
    ...ownerBrowserArgv(profile),
    ...urls,
  ],
});

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw new Error("The owner browser process could not be verified.", { cause: error });
  }
}

export function ownerBrowserAlive(identity: OwnerBrowserProcess): boolean {
  if (!processExists(identity.pid)) return false;
  try {
    return readProcessField(identity.pid, "lstart") === identity.started;
  } catch (error) {
    if (!processExists(identity.pid)) return false;
    throw error;
  }
}

/** Positive identification is required before signalling. An uncertain read keeps the hold. */
export function ownerBrowserProcess(
  profile: string,
  executable: string,
): OwnerBrowserProcess | undefined {
  let pid: number | undefined;
  try {
    pid = readBrowserLockPid(profile);
  } catch (error) {
    throw new Error("The owner browser process could not be verified.", { cause: error });
  }
  if (pid === undefined || !processExists(pid)) return undefined;
  const started = readProcessField(pid, "lstart");
  const command = readProcessField(pid, "command");
  if (!started || browserExecutableFromCommand(command, profile) !== executable)
    throw new Error("The owner browser process could not be verified.");
  // A recovered hand-back may already have brought up the agent extension.
  if (command.includes(` --load-extension=${NodePath.join(profile, "turnless-extension")} `))
    return undefined;
  return { pid, started };
}

export async function launchOwnerBrowser(
  executable: string,
  profile: string,
  urls: ReadonlyArray<string>,
  remember: (launcher: OwnerBrowserProcess) => void,
): Promise<OwnerBrowserProcess> {
  const { command, args } = ownerBrowserLaunch(executable, profile, urls);
  // The launcher waits for the receipt before it can call LaunchServices.
  // If this server dies first, stdin closes and nothing opens. Once started,
  // open -W can outlive this server and is observable until the browser quits.
  const launcher = NodeChildProcess.spawn(
    "/bin/sh",
    [
      "-c",
      'IFS= read -r start && [ "$start" = start ] && exec "$@"',
      "owner-browser",
      command,
      ...args,
    ],
    { detached: true, stdio: ["pipe", "ignore", "ignore"], env: browserLaunchEnvironment() },
  );
  let exited = false;
  launcher.once("error", () => {
    exited = true;
  });
  launcher.once("exit", () => {
    exited = true;
  });
  launcher.stdin.on("error", () => {});
  launcher.unref();
  try {
    if (launcher.pid === undefined) throw new Error("Could not open the owner browser.");
    remember({ pid: launcher.pid, started: readProcessField(launcher.pid, "lstart") });
    launcher.stdin.end("start\n");
  } catch (error) {
    launcher.stdin.destroy();
    throw error;
  }
  for (let attempt = 0; attempt < 100; attempt++) {
    const owner = ownerBrowserProcess(profile, executable);
    if (owner) return owner;
    if (exited) throw new Error("Could not open the owner browser.");
    await NodeTimersPromises.setTimeout(100);
  }
  throw new Error("The owner browser did not confirm it started.");
}

export async function quitOwnerBrowser(owner: OwnerBrowserProcess): Promise<void> {
  if (ownerBrowserAlive(owner)) {
    // Chromium handles SIGTERM with its normal browser shutdown path. No Apple
    // Events, Accessibility or screen-capture grant is needed to send it.
    process.kill(owner.pid, "SIGTERM");
    for (let attempt = 0; attempt < 100; attempt++) {
      if (!ownerBrowserAlive(owner)) return;
      await NodeTimersPromises.setTimeout(100);
    }
    throw new Error("Quit the Turnless browser to hand it back.");
  }
}
