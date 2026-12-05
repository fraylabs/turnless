// @effect-diagnostics nodeBuiltinImport:off -- Native Chrome profile discovery and process launch at the Electron adapter boundary.
import { readFile, mkdir, writeFile, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { execFile, spawn } from "node:child_process";
import {
  agentBrowserProfileFile,
  profileDirectoryPattern,
  readSavedAgentProfile,
} from "@t3tools/shared/agentBrowserProfile";

function chromeRoot(home: string, platform: NodeJS.Platform): string {
  if (platform === "darwin") return join(home, "Library/Application Support/Google/Chrome");
  if (platform === "win32") return join(home, "AppData/Local/Google/Chrome/User Data");
  return join(home, ".config/google-chrome");
}

/** Chrome's profile list from Local State; a missing installation is an empty list, any other failure throws. */
async function readChromeProfiles(
  home: string,
  platform: NodeJS.Platform,
): Promise<readonly { directory: string; name: string }[]> {
  let state;
  try {
    state = JSON.parse(await readFile(join(chromeRoot(home, platform), "Local State"), "utf8"));
  } catch (cause) {
    if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT")
      return [];
    throw new Error("Could not read Chrome's profile list.", { cause });
  }
  const cache = state?.profile?.info_cache;
  if (!cache || typeof cache !== "object") return [];
  return Object.entries(cache).flatMap(([directory, metadata]) =>
    profileDirectoryPattern.test(directory) &&
    typeof metadata === "object" &&
    metadata !== null &&
    "name" in metadata &&
    typeof metadata.name === "string"
      ? [{ directory, name: metadata.name }]
      : [],
  );
}

let pendingWrite: Promise<void> = Promise.resolve();
async function saveAgentProfileDirectory(stateDir: string, name: string, directory: string, previous: string | null): Promise<void> {
  const write = pendingWrite
    .catch(() => undefined)
    .then(async () => {
      const selected = readSavedAgentProfile(stateDir);
      if (selected?.name !== name || selected.directory !== previous) return;
      await mkdir(stateDir, { recursive: true });
      const target = agentBrowserProfileFile(stateDir);
      const temporary = `${target}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify({ directory, name }), {
        mode: 0o600,
      });
      await rename(temporary, target);
    });
  pendingWrite = write;
  await write;
}

/** Why no agent window opened: the profile or its folder is unavailable. */
export type AgentProfileRefusal =
  | "chrome_profile_unavailable"
  | "chrome_profile_folder_missing"
  | "chrome_profile_folder_unreadable";
export type AgentProfileResolution =
  | { readonly directory: string; readonly name: string; readonly avatarLabel?: string }
  | { readonly refusal: AgentProfileRefusal };

/**
 * Resolve only the configured Chrome profile. A readable profile list must
 * confirm the pinned directory or resolve the name uniquely. An unreadable
 * list can use the saved directory, whose folder must still exist.
 */
export async function resolveAgentProfileDirectory(
  home: string,
  platform: NodeJS.Platform,
  stateDir: string,
): Promise<AgentProfileResolution> {
  const savedProfile = readSavedAgentProfile(stateDir);
  if (!savedProfile) return { refusal: "chrome_profile_unavailable" };
  const { name, directory: saved } = savedProfile;
  let directory: string | null = saved;
  const profiles = await readChromeProfiles(home, platform).catch(() => null);
  if (profiles) {
    const named = profiles.filter((profile) => profile.name === name);
    directory = named.some((profile) => profile.directory === saved)
      ? saved
      : named.length === 1
        ? named[0]!.directory
        : null;
    if (directory !== null && directory !== saved)
      await saveAgentProfileDirectory(stateDir, name, directory, saved).catch(() => undefined);
  }
  if (directory === null) return { refusal: "chrome_profile_unavailable" };
  // The saved avatar label belongs to the saved folder only.
  const avatarLabel = directory === saved ? savedProfile.avatarLabel : undefined;
  try {
    return (await stat(join(chromeRoot(home, platform), directory))).isDirectory()
      ? avatarLabel ? { directory, name, avatarLabel } : { directory, name }
      : { refusal: "chrome_profile_folder_missing" };
  } catch (cause) {
    const code =
      typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
    return {
      refusal:
        code === "ENOENT" || code === "ENOTDIR"
          ? "chrome_profile_folder_missing"
          : "chrome_profile_folder_unreadable",
    };
  }
}

const macChromeApp = "/Applications/Google Chrome.app";
const macCommandOptions = { timeout: 5_000 };

/**
 * Hand Chrome a page for a resolved profile. As a tab, Chrome puts it in the
 * profile's last active window, or opens the profile's first window if needed.
 */
export async function openAgentProfileWindow(
  platform: NodeJS.Platform,
  directory: string,
  rawUrl: string,
  as: "window" | "tab" = "window",
  options?: { readonly launchMacAppIfStopped: boolean },
): Promise<boolean> {
  const url = new URL(rawUrl);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !profileDirectoryPattern.test(directory)
  )
    return false;
  const args = [
    `--profile-directory=${directory}`,
    ...(as === "window" ? ["--new-window"] : []),
    url.href,
  ];
  if (platform === "darwin" && options?.launchMacAppIfStopped) {
    const running = await new Promise<boolean | null>((resolve) => {
      execFile("/usr/bin/pgrep", ["-x", "Google Chrome"], macCommandOptions, (error) => {
        resolve(error === null ? true : error.code === 1 ? false : null);
      });
    });
    if (running === null) return false;
    if (!running) {
      // LaunchServices starts Chrome as its own app for macOS privacy attribution.
      return new Promise((resolve) => {
        execFile(
          "/usr/bin/open",
          ["-a", macChromeApp, "--args", ...args],
          macCommandOptions,
          (error) => resolve(error === null),
        );
      });
    }
  }
  const command =
    platform === "darwin"
      ? join(macChromeApp, "Contents/MacOS/Google Chrome")
      : platform === "win32"
        ? join(
            process.env.PROGRAMFILES ?? "C:\\Program Files",
            "Google/Chrome/Application/chrome.exe",
          )
        : "google-chrome";
  return new Promise((resolve) => {
    // The running Chrome takes the URL and profile from this short-lived process.
    // LaunchServices passes --args to a new process only.
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
    });
    child.once("error", () => resolve(false));
    child.once("spawn", () => {
      child.unref();
      resolve(true);
    });
  });
}

// A second hand-over checks for Chrome after the first launch request completes.
let pendingMacHandoff = Promise.resolve(false);

/** Resolve the configured agent profile and open an HTTPS page as a tab in its window; a refusal opens nothing. */
export async function openAgentChromeWindow(
  home: string,
  platform: NodeJS.Platform,
  stateDir: string,
  rawUrl: string,
): Promise<true | AgentProfileRefusal> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return "chrome_profile_unavailable";
  }
  if (url.protocol !== "https:" || url.username || url.password)
    return "chrome_profile_unavailable";
  const resolved = await resolveAgentProfileDirectory(home, platform, stateDir);
  if ("refusal" in resolved) return resolved.refusal;
  const open = () =>
    openAgentProfileWindow(platform, resolved.directory, url.href, "tab", {
      launchMacAppIfStopped: true,
    });
  const opened =
    platform === "darwin"
      ? await (pendingMacHandoff = pendingMacHandoff.then(open, open))
      : await open();
  return opened ? true : "chrome_profile_unavailable";
}
