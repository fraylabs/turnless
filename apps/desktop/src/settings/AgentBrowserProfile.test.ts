// @effect-diagnostics nodeBuiltinImport:off -- Isolated Chrome profile-list fixtures; no real Chrome folder is read.
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const spawned = vi.hoisted(() => ({ calls: [] as unknown[][] }));
const execFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({
  execFile,
  spawn: (...args: unknown[]) => {
    spawned.calls.push(args);
    return {
      once: (event: string, listener: () => void) => {
        if (event === "spawn") queueMicrotask(listener);
      },
      unref: () => {},
    };
  },
}));
import { openAgentChromeWindow, openAgentProfileWindow, resolveAgentProfileDirectory } from "./AgentBrowserProfile.ts";

let home: string, stateDir: string, chrome: string;
const unavailable = { refusal: "chrome_profile_unavailable" };
const resolve = () => resolveAgentProfileDirectory(home, "linux", stateDir);
const listProfiles = (cache: Record<string, { name: string }>) =>
  writeFile(join(chrome, "Local State"), JSON.stringify({ profile: { info_cache: cache } }));
const saveSelection = (value: unknown) =>
  writeFile(join(stateDir, "agent-browser-profile.json"), JSON.stringify(value), { mode: 0o600 });
const savedSelection = () =>
  readFile(join(stateDir, "agent-browser-profile.json"), "utf8").then(JSON.parse, () => null);

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "agent-browser-home-"));
  stateDir = await mkdtemp(join(tmpdir(), "agent-browser-state-"));
  chrome = join(home, ".config/google-chrome");
  await mkdir(join(chrome, "Default"), { recursive: true });
  await mkdir(join(chrome, "Profile 3"));
  await mkdir(join(chrome, "Profile 4"));
  spawned.calls = [];
  execFile.mockReset();
});
afterEach(async () => {
  await chmod(chrome, 0o700).catch(() => undefined);
  await rm(home, { recursive: true, force: true });
  await rm(stateDir, { recursive: true, force: true });
});

it("finds the one profile named exactly Automation QA from a name-only setting and saves its directory", async () => {
  await listProfiles({
    Default: { name: "Personal" },
    "Profile 3": { name: "Automation QA" },
    "Profile 4": { name: "Automation QA copy" },
  });
  await saveSelection({ name: "Automation QA" });
  expect(await resolve()).toEqual({ directory: "Profile 3", name: "Automation QA" });
  expect(await savedSelection()).toEqual({ directory: "Profile 3", name: "Automation QA" });
  expect((await stat(join(stateDir, "agent-browser-profile.json"))).mode & 0o777).toBe(0o600);
});

it("refuses when no profile, or more than one, is named Automation QA, and saves nothing", async () => {
  await saveSelection({ name: "Automation QA" });
  await listProfiles({ Default: { name: "Personal" }, "Profile 3": { name: "automation qa" } });
  expect(await resolve()).toEqual(unavailable);
  await listProfiles({ "Profile 3": { name: "Automation QA" }, "Profile 4": { name: "Automation QA" } });
  expect(await resolve()).toEqual(unavailable);
  expect(await savedSelection()).toEqual({ name: "Automation QA" });
  // A saved selection picks between several Automation QA profiles.
  await saveSelection({ name: "Automation QA", directory: "Profile 4" });
  expect(await resolve()).toEqual({ directory: "Profile 4", name: "Automation QA" });
  // The list wins: a saved folder that is no longer named Automation QA is not used.
  await saveSelection({ name: "Automation QA" });
  await listProfiles({ Default: { name: "Personal" }, "Profile 4": { name: "Personal 2" } });
  expect(await resolve()).toEqual(unavailable);
});

it("refuses an unreadable list without a saved selection, and uses only a saved Automation QA folder that exists", async () => {
  // A directory reads as EISDIR, like macOS's EPERM.
  await mkdir(join(chrome, "Local State"));
  expect(await resolve()).toEqual(unavailable);
  await saveSelection({ name: "Automation QA", directory: "Profile 3" });
  expect(await resolve()).toEqual({ directory: "Profile 3", name: "Automation QA" });
  await saveSelection({ name: "Automation QA", directory: "Profile 9" });
  expect(await resolve()).toEqual({ refusal: "chrome_profile_folder_missing" });
  await saveSelection({ name: "Automation QA" });
  expect(await resolve()).toEqual(unavailable);
  await saveSelection({ name: "Automation QA", directory: "../Profile 3" });
  expect(await resolve()).toEqual(unavailable);
  // A folder the app may not look into is reported apart from a missing one.
  await saveSelection({ name: "Automation QA", directory: "Profile 3" });
  await chmod(chrome, 0o600);
  // Where chmod hides nothing (root on Boat), the app still sees the folder: nothing to check.
  const stillReadable = await stat(join(chrome, "Profile 3")).then(
    () => true,
    () => false,
  );
  if (!stillReadable)
    expect(await resolve()).toEqual({ refusal: "chrome_profile_folder_unreadable" });
});

it("returns the saved avatar label with the saved folder only", async () => {
  await mkdir(join(chrome, "Local State"));
  await saveSelection({ name: "Automation QA", directory: "Profile 3", avatarLabel: "Work Account" });
  expect(await resolve()).toEqual({ directory: "Profile 3", name: "Automation QA", avatarLabel: "Work Account" });
  await saveSelection({ name: "Automation QA", directory: "Profile 3", avatarLabel: "bad\nlabel" });
  expect(await resolve()).toEqual({ directory: "Profile 3", name: "Automation QA" });
  // When the list names another folder, that folder's avatar is unknown: the profile name stands.
  await rm(join(chrome, "Local State"), { recursive: true });
  await listProfiles({ "Profile 4": { name: "Automation QA" } });
  await saveSelection({ name: "Automation QA", directory: "Profile 3", avatarLabel: "Work Account" });
  expect(await resolve()).toEqual({ directory: "Profile 4", name: "Automation QA" });
});

it("never creates a profile: a listed Automation QA whose folder is missing fails closed", async () => {
  await saveSelection({ name: "Automation QA" });
  await listProfiles({ "Profile 7": { name: "Automation QA" } });
  expect(await resolve()).toEqual({ refusal: "chrome_profile_folder_missing" });
  expect(await openAgentChromeWindow(home, "linux", stateDir, "https://example.com/")).toBe(
    "chrome_profile_folder_missing",
  );
  expect(spawned.calls).toEqual([]);
});

it("opens a tab only in the Automation QA profile, never a new window, and nothing on a refusal", async () => {
  await saveSelection({ name: "Automation QA" });
  await listProfiles({ Default: { name: "Personal" }, "Profile 4": { name: "Automation QA" } });
  expect(await openAgentChromeWindow(home, "linux", stateDir, "https://example.com/start")).toBe(
    true,
  );
  expect(spawned.calls.map((call) => call[1])).toEqual([
    ["--profile-directory=Profile 4", "https://example.com/start"],
  ]);
  for (const url of ["http://example.com/", "https://user:pass@example.com/", "not a url"])
    expect(await openAgentChromeWindow(home, "linux", stateDir, url)).toBe(
      "chrome_profile_unavailable",
    );
  await listProfiles({ Default: { name: "Personal" } });
  expect(await openAgentChromeWindow(home, "linux", stateDir, "https://example.com/")).toBe(
    "chrome_profile_unavailable",
  );
  expect(spawned.calls).toHaveLength(1);
  // As a tab, Chrome gets no --new-window and puts the page in the profile's open window.
  expect(await openAgentProfileWindow("linux", "Profile 4", "https://example.com/start", "tab")).toBe(true);
  expect(spawned.calls.at(-1)?.[1]).toEqual(["--profile-directory=Profile 4", "https://example.com/start"]);
});

it("hands the page to the running Chrome through its own binary on macOS, never `open --args`", async () => {
  // `open -a … --args` drops the arguments when Chrome is already running, so the page reached no profile.
  expect(await openAgentProfileWindow("darwin", "Profile 4", "https://example.com/start", "tab")).toBe(true);
  expect(spawned.calls.at(-1)?.slice(0, 2)).toEqual([
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ["--profile-directory=Profile 4", "https://example.com/start"],
  ]);
});

async function prepareMacHandoff() {
  chrome = join(home, "Library/Application Support/Google/Chrome");
  await mkdir(join(chrome, "Profile 4"), { recursive: true });
  await listProfiles({ "Profile 4": { name: "Automation QA" } });
  await saveSelection({ name: "Automation QA", directory: "Profile 4" });
}

it("cold To-do hand-over launches Google Chrome through LaunchServices with the selected profile and URL", async () => {
  await prepareMacHandoff();
  execFile
    .mockImplementationOnce((_command, _args, _options, callback) =>
      callback(Object.assign(new Error("No Chrome process"), { code: 1 })),
    )
    .mockImplementationOnce((_command, _args, _options, callback) => callback(null));

  expect(await openAgentChromeWindow(home, "darwin", stateDir, "https://example.com/start")).toBe(
    true,
  );
  expect(execFile.mock.calls.map((call) => call.slice(0, 2))).toEqual([
    ["/usr/bin/pgrep", ["-x", "Google Chrome"]],
    [
      "/usr/bin/open",
      [
        "-a",
        "/Applications/Google Chrome.app",
        "--args",
        "--profile-directory=Profile 4",
        "https://example.com/start",
      ],
    ],
  ]);
  expect(spawned.calls).toEqual([]);
});

it("opens a To-do hand-over as a tab in Chrome the person already started", async () => {
  await prepareMacHandoff();
  execFile.mockImplementationOnce((_command, _args, _options, callback) => callback(null));

  expect(await openAgentChromeWindow(home, "darwin", stateDir, "https://example.com/start")).toBe(
    true,
  );
  expect(execFile.mock.calls.map((call) => call.slice(0, 2))).toEqual([
    ["/usr/bin/pgrep", ["-x", "Google Chrome"]],
  ]);
  expect(spawned.calls.map((call) => call.slice(0, 2))).toEqual([
    [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      ["--profile-directory=Profile 4", "https://example.com/start"],
    ],
  ]);
});

it("uses the running Chrome for the next To-do after a cold hand-over", async () => {
  await prepareMacHandoff();
  execFile
    .mockImplementationOnce((_command, _args, _options, callback) =>
      callback(Object.assign(new Error("No Chrome process"), { code: 1 })),
    )
    .mockImplementationOnce((_command, _args, _options, callback) => callback(null))
    .mockImplementationOnce((_command, _args, _options, callback) => callback(null));

  expect(await openAgentChromeWindow(home, "darwin", stateDir, "https://example.com/first")).toBe(
    true,
  );
  expect(await openAgentChromeWindow(home, "darwin", stateDir, "https://example.com/next")).toBe(
    true,
  );
  expect(execFile.mock.calls.map(([command]) => command)).toEqual([
    "/usr/bin/pgrep",
    "/usr/bin/open",
    "/usr/bin/pgrep",
  ]);
  expect(spawned.calls.map((call) => call.slice(0, 2))).toEqual([
    [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      ["--profile-directory=Profile 4", "https://example.com/next"],
    ],
  ]);
});

it("refuses a macOS hand-over if the Chrome process check fails", async () => {
  await prepareMacHandoff();
  execFile.mockImplementationOnce((_command, _args, _options, callback) =>
    callback(Object.assign(new Error("Could not check for Chrome"), { code: 2 })),
  );

  expect(await openAgentChromeWindow(home, "darwin", stateDir, "https://example.com/start")).toBe(
    "chrome_profile_unavailable",
  );
  expect(execFile.mock.calls.map(([command]) => command)).toEqual(["/usr/bin/pgrep"]);
  expect(spawned.calls).toEqual([]);
});

it("refuses a macOS hand-over if LaunchServices cannot open Chrome", async () => {
  await prepareMacHandoff();
  execFile
    .mockImplementationOnce((_command, _args, _options, callback) =>
      callback(Object.assign(new Error("No Chrome process"), { code: 1 })),
    )
    .mockImplementationOnce((_command, _args, _options, callback) =>
      callback(Object.assign(new Error("Could not open Chrome"), { code: 1 })),
    );

  expect(await openAgentChromeWindow(home, "darwin", stateDir, "https://example.com/start")).toBe(
    "chrome_profile_unavailable",
  );
  expect(spawned.calls).toEqual([]);
});
