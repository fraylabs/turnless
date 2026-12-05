// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - a fake agent-desktop CLI in a temp folder.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

// Vitest's mutable wrappers allow deterministic delays and filesystem failures;
// real calls are retained except where a test explicitly intercepts them.
vi.mock("node:child_process", async (load) => {
  const actual = await load<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});
vi.mock("node:fs", async (load) => {
  const actual = await load<typeof import("node:fs")>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync) };
});

import {
  agentDesktopExecutable,
  agentDesktopSetup,
  CHROME,
  desktopAct,
  desktopApps,
  desktopCli,
  desktopRead,
  type DesktopTrace,
  hostTmpDir,
  neverListed,
  resetDesktopRefs,
  SEAT_REFS_CAP,
  SNAPSHOT_NODE_LIMIT,
  type SeatDesktop,
  stopDesktopHosts,
  turnlessBug,
} from "./agentDesktop.ts";

const SECRET_TEXT = "Quarterly numbers draft";

/**
 * A fake CLI: it appends its argv to calls.jsonl and answers from replies.json,
 * keyed by command, as agent-desktop's JSON envelope. A "seq:<key>" reply is a
 * list answered in turn, the last one repeating. A "host" reply forwards the step
 * the way v1.0.2 does: a host in its own process group holds an owner.lock under
 * $TMPDIR/agent-desktop-host-<uid>, writes "received", acts 1.5 s later and only
 * then answers.
 */
function fakeCli(replies: Record<string, unknown>) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-desktop-test-"));
  NodeFS.writeFileSync(NodePath.join(dir, "replies.json"), JSON.stringify(replies));
  const executable = NodePath.join(dir, "agent-desktop");
  NodeFS.writeFileSync(
    executable,
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const key = args[0] + " " + (args[0] === "get" && args[2] === "--property" ? args[3] : (args[2] ?? ""));
const earlier = fs.existsSync(path.join(${JSON.stringify(dir)}, "calls.jsonl"))
  ? fs.readFileSync(path.join(${JSON.stringify(dir)}, "calls.jsonl"), "utf8").trim().split("\\n").filter((line) => { const a = JSON.parse(line).args; return a[0] + " " + (a[2] ?? "") === key; }).length
  : 0;
fs.appendFileSync(path.join(${JSON.stringify(dir)}, "calls.jsonl"), JSON.stringify({ args, home: process.env.AGENT_DESKTOP_HOME, tmp: process.env.TMPDIR, env: Object.keys(process.env) }) + "\\n");
const replies = JSON.parse(fs.readFileSync(path.join(${JSON.stringify(dir)}, "replies.json"), "utf8"));
const seq = replies["seq:" + key];
const reply = seq ? seq[Math.min(earlier, seq.length - 1)] : (replies[key] ?? replies[args[0]]);
if (args[0] === "--host") {
  const lock = path.join(process.env.TMPDIR, "agent-desktop-host-" + process.getuid());
  fs.mkdirSync(lock, { recursive: true, mode: 0o700 });
  const held = fs.openSync(path.join(lock, "fake.owner.lock"), "w");
  fs.writeFileSync(path.join(${JSON.stringify(dir)}, "host.pid"), String(process.pid));
  fs.writeFileSync(path.join(${JSON.stringify(dir)}, "received"), "");
  setTimeout(() => { fs.writeFileSync(path.join(${JSON.stringify(dir)}, "acted"), ""); fs.closeSync(held); }, 1500);
} else if (reply === "host") {
  const host = require("node:child_process").spawn(process.execPath, [__filename, "--host"], { detached: true, stdio: "ignore", env: process.env });
  host.unref();
  const answer = setInterval(() => { if (fs.existsSync(path.join(${JSON.stringify(dir)}, "acted"))) { clearInterval(answer); process.stdout.write(JSON.stringify({ version: "2.5", ok: true, command: args[0], data: [] })); } }, 50);
} else if (reply === "slow") setTimeout(() => { fs.writeFileSync(path.join(${JSON.stringify(dir)}, "acted"), ""); process.stdout.write(JSON.stringify({ version: "2.5", ok: true, command: args[0], data: [] })); }, 1500);
else if (args[0] === "get" && (args.length !== 4 || args[2] !== "--property")) process.stdout.write(JSON.stringify({ version: "2.5", ok: false, command: "get", error: { code: "INVALID_ARGS" } }));
else process.stdout.write(reply === "huge" ? "x".repeat(5 * 1024 * 1024) : JSON.stringify(reply ?? { version: "2.5", ok: false, command: args[0], error: { code: "UNKNOWN_COMMAND", message: "secret detail " + args.join(" ") } }));
`,
    { mode: 0o755 },
  );
  const calls = () =>
    NodeFS.existsSync(NodePath.join(dir, "calls.jsonl"))
      ? NodeFS.readFileSync(NodePath.join(dir, "calls.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as { args: string[]; home: string; tmp: string; env: string[] },
          )
      : [];
  return { dir, executable, calls };
}

const ok = (command: string, data: unknown) => ({ version: "2.5", ok: true, command, data });

const APPS = ok("list-apps", [
  { name: "Notes", pid: 10, bundle_id: "com.apple.Notes" },
  { name: "Google Chrome", pid: 11, bundle_id: "com.google.Chrome" },
  { name: "Mail", pid: 12, bundle_id: "com.apple.mail" },
  { name: "TextEdit", pid: 13, bundle_id: "com.apple.TextEdit" },
]);
const CHROME_WINDOWS = [
  { id: "w3", title: "Checkout - agent profile", app_name: "Google Chrome", pid: 11, visible: true, process_instance: "chrome-1" },
  { id: "w4", title: "Bank - Alex", app_name: "Google Chrome", pid: 11, visible: true, process_instance: "chrome-1" },
  { id: "w5", title: "agent profile notes", app_name: "Google Chrome", pid: 11, visible: true, process_instance: "chrome-1" },
];
const WINDOWS = ok("list-windows", [
  { id: "w1", title: "Notes", app_name: "Notes", pid: 10, visible: true, process_instance: "notes-1" },
  { id: "w2", title: "Inbox", app_name: "Mail", pid: 12 },
  ...CHROME_WINDOWS,
]);
const CHROME_TREE = ok("snapshot", {
  app: "Google Chrome",
  window: { id: "w3", title: "Checkout - agent profile" },
  tree: {
    role: "window",
    children: [
      { ref_id: "@snap3:e1", role: "button", name: "Pay", states: [] },
      { ref_id: "@snap3:e2", role: "button", name: "New Tab", states: [] },
      { ref_id: "@snap3:e3", role: "menuitem", name: "New Incognito Window", states: [] },
    ],
  },
});
const TREE = ok("snapshot", {
  app: "Notes",
  window: { id: "w1", title: "Notes" },
  ref_count: 3,
  tree: {
    role: "window",
    name: "Notes",
    children: [
      { ref_id: "@snap1:e1", role: "button", name: "New Note", states: [], children: [] },
      { ref_id: "@snap1:e2", role: "textfield", name: "Title", value: SECRET_TEXT, states: [] },
      {
        ref_id: "@snap1:e3",
        role: "textfield",
        name: "Password",
        value: "hunter2",
        states: ["secure"],
      },
    ],
  },
});

const traces: DesktopTrace[] = [];

function seat(replies: Record<string, unknown>) {
  const cli = fakeCli({ "list-apps": APPS, "list-windows": WINDOWS, snapshot: TREE, ...replies });
  const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-desktop-state-"));
  stateDirs.push(stateDir);
  const desktop: SeatDesktop = {
    cli: desktopCli(cli.executable, stateDir),
    seat: "seatA",
    trace: (event) => traces.push(event),
    confirmedChromeWindow: async () => "w3",
  };
  return { desktop, cli, stateDir };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(done: () => boolean) {
  for (let tries = 0; !done(); tries++) {
    if (tries > 200) throw new Error("timed out waiting");
    await sleep(25);
  }
}

/** Fake hosts' pid files and state folders a test leaves; each is stopped and removed after it. */
const fakeHosts: string[] = [];
const stateDirs: string[] = [];

const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (error: { code?: string }) => error.code,
  );

afterEach(() => {
  resetDesktopRefs();
  traces.length = 0;
  for (const file of fakeHosts.splice(0)) {
    const pid = NodeFS.existsSync(file) ? Number(NodeFS.readFileSync(file, "utf8")) : 0;
    try {
      if (pid > 1) process.kill(pid, "SIGKILL");
    } catch {
      // Already stopped.
    }
  }
  for (const dir of stateDirs.splice(0))
    NodeFS.rmSync(hostTmpDir(dir), { recursive: true, force: true });
});

describe("agent desktop", () => {
  it("kills the CLI child when the call is cancelled, so a cancelled step never acts", async () => {
    const cli = fakeCli({ "list-apps": "slow" });
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-desktop-state-"));
    const controller = new AbortController();
    const running = desktopCli(cli.executable, stateDir, controller.signal)(["list-apps"]);
    setTimeout(() => controller.abort(), 300);
    expect(await codeOf(running)).toBe("desktop_interrupted");
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(NodeFS.existsSync(NodePath.join(cli.dir, "acted"))).toBe(false);
  });

  it("stops the command host when the call is cancelled, so a forwarded step never lands", async () => {
    const cli = fakeCli({ click: "host" });
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-desktop-state-"));
    stateDirs.push(stateDir);
    fakeHosts.push(NodePath.join(cli.dir, "host.pid"));
    const controller = new AbortController();
    const running = desktopCli(cli.executable, stateDir, controller.signal)(["click", "@snap1:e1"]);
    // Cancel once the host holds the step, after the CLI handed it over.
    await until(() => NodeFS.existsSync(NodePath.join(cli.dir, "received")));
    controller.abort();
    expect(await codeOf(running)).toBe("desktop_interrupted");
    await sleep(2000);
    expect(NodeFS.existsSync(NodePath.join(cli.dir, "acted"))).toBe(false);
  });

  it("stops only hosts under this install's own folder", async () => {
    const [mine, theirs] = [fakeCli({ click: "host" }), fakeCli({ click: "host" })];
    const [ours, other] = [0, 1].map(() =>
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-desktop-state-")),
    );
    stateDirs.push(ours!, other!);
    for (const cli of [mine!, theirs!]) fakeHosts.push(NodePath.join(cli.dir, "host.pid"));
    void desktopCli(mine!.executable, ours!)(["click", "@snap1:e1"]).catch(() => undefined);
    void desktopCli(theirs!.executable, other!)(["click", "@snap1:e1"]).catch(() => undefined);
    for (const cli of [mine!, theirs!])
      await until(() => NodeFS.existsSync(NodePath.join(cli.dir, "received")));
    await stopDesktopHosts(ours!);
    await until(() => NodeFS.existsSync(NodePath.join(theirs!.dir, "acted")));
    await sleep(500);
    expect(NodeFS.existsSync(NodePath.join(mine!.dir, "acted"))).toBe(false);
  });

  it("stops only the cancelled seat's host; another seat's step still lands", async () => {
    const [a, b] = [fakeCli({ click: "host" }), fakeCli({ click: "host" })];
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-desktop-state-"));
    stateDirs.push(stateDir);
    for (const cli of [a!, b!]) fakeHosts.push(NodePath.join(cli.dir, "host.pid"));
    const controller = new AbortController();
    const cancelled = desktopCli(
      a!.executable,
      stateDir,
      controller.signal,
      "seatA",
    )(["click", "@snap1:e1"]);
    const kept = desktopCli(b!.executable, stateDir, undefined, "seatB")(["click", "@snap1:e1"]);
    for (const cli of [a!, b!])
      await until(() => NodeFS.existsSync(NodePath.join(cli.dir, "received")));
    controller.abort();
    expect(await codeOf(cancelled)).toBe("desktop_interrupted");
    expect(await codeOf(kept)).toBe("resolved");
    expect(NodeFS.existsSync(NodePath.join(a!.dir, "acted"))).toBe(false);
  });

  it("lets a seat's next call wait for its cancelled call's stop, so the new host lives", async () => {
    const [a, b] = [fakeCli({ click: "host" }), fakeCli({ click: "host" })];
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-desktop-state-"));
    stateDirs.push(stateDir);
    for (const cli of [a!, b!]) fakeHosts.push(NodePath.join(cli.dir, "host.pid"));
    const originalExecFile = (
      await vi.importActual<typeof import("node:child_process")>("node:child_process")
    ).execFile;
    let releaseStop: (() => void) | undefined;
    let passThrough = false;
    const intercepted = vi.mocked(NodeChildProcess.execFile);
    intercepted.mockImplementation(((
      file: string,
      args: string[],
      options: object,
      callback: (...args: unknown[]) => void,
    ) => {
      if (file.endsWith("/lsof")) {
        return originalExecFile(file, args, options, ((...result: unknown[]) => {
          if (passThrough) callback(...result);
          else releaseStop = () => callback(...result);
        }) as never);
      }
      return originalExecFile(file, args, options, callback as never);
    }) as typeof NodeChildProcess.execFile);
    const controller = new AbortController();
    const nextController = new AbortController();
    let cancelled: Promise<unknown> | undefined;
    let next: Promise<unknown> | undefined;
    let cancelledResult: Promise<string | undefined> | undefined;
    let nextResult: Promise<string | undefined> | undefined;
    try {
      cancelled = desktopCli(
        a!.executable,
        stateDir,
        controller.signal,
        "seatA",
      )(["click", "@snap1:e1"]);
      cancelledResult = codeOf(cancelled);
      await until(() => NodeFS.existsSync(NodePath.join(a!.dir, "received")));
      controller.abort();
      await until(() => releaseStop !== undefined);
      next = desktopCli(
        b!.executable,
        stateDir,
        nextController.signal,
        "seatA",
      )(["click", "@snap1:e1"]);
      nextResult = codeOf(next);
      // Check the actual spawn boundary while the stop callback is held.
      await sleep(0);
      expect(intercepted.mock.calls.some((call) => call[0] === b!.executable)).toBe(false);
      const release = releaseStop!;
      releaseStop = undefined;
      release();
      expect(await cancelledResult).toBe("desktop_interrupted");
      expect(await nextResult).toBe("resolved");
    } finally {
      // Late lsof completions must pass through after cleanup begins.
      passThrough = true;
      intercepted.mockImplementation(originalExecFile);
      releaseStop?.();
      controller.abort();
      nextController.abort();
      if (cancelledResult) await cancelledResult;
      if (nextResult) await nextResult;
    }
  });

  it("leaves a planted folder or a linked lock file alone", async () => {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-desktop-state-"));
    stateDirs.push(stateDir);
    const uid = process.getuid?.();
    // A bystander holding a file open, and two lock paths that lead to it.
    const bystander = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "agent-desktop-bystander-"),
    );
    const held = NodePath.join(bystander, "held");
    NodeFS.writeFileSync(held, "");
    const holder = NodeChildProcess.spawn(
      process.execPath,
      [
        "-e",
        `require("node:fs").openSync(${JSON.stringify(held)}, "r"); require("node:fs").writeFileSync(${JSON.stringify(held + ".ready")}, ""); setInterval(() => {}, 1000);`,
      ],
      { detached: true, stdio: "ignore" },
    );
    holder.unref();
    NodeFS.writeFileSync(NodePath.join(bystander, "host.pid"), String(holder.pid));
    fakeHosts.push(NodePath.join(bystander, "host.pid"));
    await until(() => NodeFS.existsSync(`${held}.ready`));
    const linked = NodePath.join(hostTmpDir(stateDir, "seatA"), `agent-desktop-host-${uid}`);
    NodeFS.mkdirSync(linked, { recursive: true, mode: 0o700 });
    NodeFS.symlinkSync(held, NodePath.join(linked, "x.owner.lock"));
    const loose = NodePath.join(hostTmpDir(stateDir, "seatB"), `agent-desktop-host-${uid}`);
    NodeFS.mkdirSync(loose, { recursive: true, mode: 0o700 });
    NodeFS.chmodSync(hostTmpDir(stateDir, "seatB"), 0o755);
    NodeFS.linkSync(held, NodePath.join(loose, "x.owner.lock"));
    const own = fakeCli({ click: "host" });
    fakeHosts.push(NodePath.join(own.dir, "host.pid"));
    const controller = new AbortController();
    const running = desktopCli(
      own.executable,
      stateDir,
      controller.signal,
      "seatC",
    )(["click", "@snap1:e1"]);
    const outcome = codeOf(running);
    try {
      await until(() => NodeFS.existsSync(NodePath.join(own.dir, "received")));
      const ownPid = Number(NodeFS.readFileSync(NodePath.join(own.dir, "host.pid"), "utf8"));
      await stopDesktopHosts(stateDir);
      await until(() => {
        try {
          process.kill(ownPid, 0);
          return false;
        } catch {
          return true;
        }
      });
      expect(NodeFS.existsSync(NodePath.join(own.dir, "acted"))).toBe(false);
      await sleep(200);
      expect(holder.exitCode).toBeNull();
      expect(holder.signalCode).toBeNull();
    } finally {
      controller.abort();
      await outcome;
    }
  });

  it("settles a cancelled call even when the host folder can't be read", async () => {
    const cli = fakeCli({ "list-apps": "slow" });
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-desktop-state-"));
    stateDirs.push(stateDir);
    const controller = new AbortController();
    const running = desktopCli(cli.executable, stateDir, controller.signal)(["list-apps"]);
    await until(() => cli.calls().length > 0);
    const seatDir = hostTmpDir(stateDir, "");
    NodeFS.chmodSync(seatDir, 0o000);
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const readdir = vi.mocked(NodeFS.readdirSync);
    readdir.mockImplementation(((path: NodeFS.PathLike, ...args: unknown[]) => {
      if (path === seatDir) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      return (actual.readdirSync as (...args: unknown[]) => unknown)(path, ...args);
    }) as typeof NodeFS.readdirSync);
    try {
      controller.abort();
      expect(await codeOf(running)).toBe("desktop_interrupted");
      await expect(stopDesktopHosts(stateDir)).resolves.toBeUndefined();
      expect(readdir.mock.calls.some(([path]) => path === seatDir)).toBe(true);
    } finally {
      readdir.mockImplementation(actual.readdirSync);
      NodeFS.chmodSync(seatDir, 0o700);
    }
  });

  it("never starts the next step once the call is cancelled", async () => {
    const cli = fakeCli({ "list-apps": APPS });
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-desktop-state-"));
    const controller = new AbortController();
    controller.abort();
    expect(
      await codeOf(desktopCli(cli.executable, stateDir, controller.signal)(["list-apps"])),
    ).toBe("desktop_interrupted");
    expect(cli.calls()).toEqual([]);
    // The CLI's home is made just before the spawn, so its absence shows the spawn was skipped.
    expect(NodeFS.existsSync(NodePath.join(stateDir, "agent-desktop"))).toBe(false);
  });

  it("finds the bundled CLI only on the Mac", () => {
    const { dir } = fakeCli({});
    expect(agentDesktopExecutable(dir, "darwin")).toBe(NodePath.join(dir, "agent-desktop"));
    expect(agentDesktopExecutable(dir, "linux")).toBeUndefined();
    expect(agentDesktopExecutable(undefined, "darwin")).toBeUndefined();
  });

  it("offers desktop tools only when the build also knows its own app", () => {
    const { dir } = fakeCli({});
    const installIdentity = { bundleId: "com.example.brand" };
    expect(agentDesktopSetup({ agentDesktopDir: dir, installIdentity }, "darwin")).toEqual({
      executable: NodePath.join(dir, "agent-desktop"),
      ownBundleId: "com.example.brand",
    });
    expect(agentDesktopSetup({ agentDesktopDir: dir }, "darwin")).toBeUndefined();
    expect(agentDesktopSetup({ agentDesktopDir: dir, installIdentity }, "linux")).toBeUndefined();
  });

  it("names an unexpected error by class and top frame, never by its message", () => {
    const error = new TypeError(`${SECRET_TEXT}\n    at secret line`);
    error.stack = `TypeError: ${error.message}\n    at capTree (agentDesktop.ts:1:1)\n    at next`;
    expect(turnlessBug(error)).toEqual({
      name: "TypeError",
      frame: "at capTree (agentDesktop.ts:1:1)",
    });
    expect(turnlessBug("thrown text")).toEqual({ name: "string", frame: "with no frame" });
  });

  it("lists every running app except the never-list, and Chrome only in agent profile windows", async () => {
    const { desktop } = seat({});
    expect(await desktopApps(desktop)).toEqual({
      apps: [
        { bundleId: "com.apple.Notes", name: "Notes", windows: [{ id: "w1", title: "Notes" }] },
        {
          bundleId: CHROME,
          name: "Google Chrome",
          windows: [{ id: "w3", title: "agent profile" }],
        },
        { bundleId: "com.apple.TextEdit", name: "TextEdit", windows: [] },
      ],
    });
  });

  it("refuses the never-list", async () => {
    for (const id of [
      "com.google.Chrome.beta",
      "com.google.Chrome.canary",
      "com.google.Chrome.app.abcdef",
      "com.google.chrome.for.testing",
      "org.chromium.Chromium",
      "dev.fray.turnless.candidate",
      "sh.turnless.dev",
      "com.apple.mail",
      "com.apple.MobileSMS",
      "com.apple.keychainaccess",
      "com.apple.Passwords",
      "com.1password.1password",
      "com.agilebits.onepassword7",
      "2BUA8C4S2C.com.1password.browser-helper",
      "com.bitwarden.desktop",
      "com.lastpass.LastPass",
      "com.dashlane.Dashlane",
      "org.keepassxc.keepassxc",
      "com.keepersecurity.passwordmanager",
      "me.proton.pass.electron",
      "in.sinew.Enpass-Desktop",
      "com.nordsec.nordpass",
      "com.markmcguill.strongbox.mac",
      "com.hicknhacksoftware.MacPass",
      "net.antelle.keeweb",
      "com.outercorner.Secrets",
      "pw.buttercup.desktop",
      "com.siber.roboform",
      "com.apple.SecurityAgent",
      "com.apple.UserNotificationCenter",
      "com.apple.coreservices.uiagent",
      "com.apple.LocalAuthentication.UIAgent",
      "com.apple.systempreferences",
      "com.apple.Settings",
      "com.apple.settings.PrivacySecurity.extension",
    ])
      expect(neverListed(id)).toBe(true);
    for (const id of ["com.apple.Notes", "com.apple.dt.Xcode", CHROME, "com.google.Chromeish"])
      expect(neverListed(id)).toBe(false);

    const { desktop } = seat({});
    expect(await codeOf(desktopRead(desktop, { app: "com.apple.mail", window: "w2" }))).toBe(
      "app_not_allowed",
    );
  });

  it("refuses a custom-brand build's own bundle ID and its helpers", async () => {
    expect(neverListed("com.example.brand", "com.example.brand")).toBe(true);
    expect(neverListed("com.example.brand.helper", "com.example.brand")).toBe(true);
    expect(neverListed("com.example.brand")).toBe(false);
    // A dev or headless build refuses the live app beside it, and the reverse.
    expect(neverListed("com.example.brand", "com.example.brand.dev")).toBe(true);
    expect(neverListed("com.example.brand.dev", "com.example.brand")).toBe(true);
    expect(neverListed("com.example.brand", "com.example.brand.headless")).toBe(true);
    expect(neverListed("com.example.brandother", "com.example.brand")).toBe(false);
    const { desktop } = seat({});
    const branded: SeatDesktop = { ...desktop, ownBundleId: "com.apple.Notes" };
    expect(await codeOf(desktopRead(branded, { app: "com.apple.Notes" }))).toBe("app_not_allowed");
    const listed = await desktopApps(branded);
    expect(listed.apps.map((app) => app.bundleId)).not.toContain("com.apple.Notes");
  });

  it("snapshots Chrome only in an open agent profile window", async () => {
    const { desktop, cli } = seat({ snapshot: CHROME_TREE });
    expect(await codeOf(desktopRead(desktop, { app: CHROME }))).toBe("window_required");
    for (const window of ["w4", "w5", "w1"])
      expect(await codeOf(desktopRead(desktop, { app: CHROME, window }))).toBe("window_not_found");
    expect(cli.calls().some((call) => call.args[0] === "snapshot")).toBe(false);
    const snapshot = await desktopRead(desktop, { app: CHROME, window: "w3" });
    expect(snapshot.refs).toBe(3);
    const other = seat({
      snapshot: ok("snapshot", { ...(CHROME_TREE.data as object), window: { id: "w4" } }),
    });
    expect(await codeOf(desktopRead(other.desktop, { app: CHROME, window: "w3" }))).toBe(
      "app_changed",
    );
  });

  it("uses the seat's host-confirmed window even when window listing omits it", async () => {
    const { desktop, cli } = seat({
      "list-windows": ok("list-windows", [{ id: "w4", title: "Fake - agent profile", pid: 11 }]),
      snapshot: CHROME_TREE,
      click: ok("click", {}),
    });
    const apps = await desktopApps(desktop);
    expect(apps.apps.find(app => app.bundleId === CHROME)?.windows).toEqual([{ id: "w3", title: "agent profile" }]);
    expect(await codeOf(desktopRead(desktop, { app: CHROME, window: "w4" }))).toBe("window_not_found");
    expect(await codeOf(desktopRead(desktop, { app: CHROME, window: "w3" }))).toBe("window_visibility_unavailable");
    const unconfirmed = { ...desktop, confirmedChromeWindow: async () => null };
    expect(await codeOf(desktopAct(unconfirmed, { ref: "@snap3:e1", action: "click" }))).toBe("ref_unknown");
    expect(cli.calls().some(call => call.args[0] === "click")).toBe(false);
  });

  it("never opens a Chrome window or tab", async () => {
    const { desktop, cli } = seat({ snapshot: CHROME_TREE, click: ok("click", {}) });
    await desktopRead(desktop, { app: CHROME, window: "w3" });
    for (const ref of ["@snap3:e2", "@snap3:e3"])
      expect(await codeOf(desktopAct(desktop, { ref, action: "click" }))).toBe(
        "new_window_refused",
      );
    expect(cli.calls().some((call) => call.args[0] === "click")).toBe(false);
    expect(await desktopAct(desktop, { ref: "@snap3:e1", action: "click" })).toEqual({
      ref: "@snap3:e1",
      action: "click",
      done: true,
    });

    const opened = seat({
      snapshot: CHROME_TREE,
      click: ok("click", {}),
      [`seq:list-windows ${CHROME}`]: [
        ok("list-windows", CHROME_WINDOWS),
        ok("list-windows", [
          ...CHROME_WINDOWS,
          { id: "w9", title: "New Tab - agent profile", app_name: "Google Chrome", pid: 11 },
        ]),
      ],
    });
    await desktopRead(opened.desktop, { app: CHROME, window: "w3" });
    expect(await codeOf(desktopAct(opened.desktop, { ref: "@snap3:e1", action: "click" }))).toBe(
      "new_window_opened",
    );

    const closed = seat({
      snapshot: CHROME_TREE,
      click: ok("click", {}),
    });
    const confirmed = vi.fn().mockResolvedValueOnce("w3").mockResolvedValueOnce("w3").mockResolvedValue(null);
    const closedDesktop = { ...closed.desktop, confirmedChromeWindow: confirmed };
    await desktopRead(closedDesktop, { app: CHROME, window: "w3" });
    expect(await codeOf(desktopAct(closedDesktop, { ref: "@snap3:e1", action: "click" }))).toBe(
      "window_not_found",
    );
    expect(closed.cli.calls().some((call) => call.args[0] === "click")).toBe(false);
  });

  it("does not return a Chrome snapshot if window confirmation is lost during the read", async () => {
    const { desktop } = seat({ snapshot: CHROME_TREE });
    const confirmedChromeWindow = vi.fn().mockResolvedValueOnce("w3").mockResolvedValue(null);
    expect(await codeOf(desktopRead({ ...desktop, confirmedChromeWindow }, { app: CHROME, window: "w3" })))
      .toBe("window_not_found");
  });

  it("snapshots an app, hides secure values and records refs", async () => {
    const { desktop, cli, stateDir } = seat({});
    const snapshot = await desktopRead(desktop, { app: "com.apple.Notes", window: "w1" });
    expect(snapshot.refs).toBe(3);
    const password = snapshot.tree?.children?.find((node) => node.name === "Password");
    expect(password).toEqual({
      ref: "@snap1:e3",
      role: "textfield",
      name: "Password",
      states: ["secure"],
    });
    expect(cli.calls().map((call) => call.args)).toContainEqual([
      "snapshot",
      "--window-id",
      "w1",
      "--compact",
    ]);
    // The CLI gets a plain environment, with its state under Turnless's state folder.
    const call = cli.calls()[0]!;
    expect(call.home).toBe(NodePath.join(stateDir, "agent-desktop"));
    // Its command host lives in a TMPDIR only this install uses, private to this user.
    expect(call.tmp).toBe(hostTmpDir(stateDir, ""));
    expect(NodeFS.statSync(call.tmp).mode & 0o077).toBe(0);
    // macOS adds __CF_USER_TEXT_ENCODING to every process.
    expect(call.env.filter((key) => !key.startsWith("__CF")).sort()).toEqual(
      ["AGENT_DESKTOP_HOME", "HOME", "PATH", "TMPDIR"].sort(),
    );
  });

  it("refuses a window from another app, and an app that changed under the snapshot", async () => {
    const { desktop } = seat({});
    expect(await codeOf(desktopRead(desktop, { app: "com.apple.Notes", window: "w2" }))).toBe(
      "window_not_found",
    );
    const changed = seat({ snapshot: ok("snapshot", { app: "Mail", tree: { role: "window" } }) });
    expect(await codeOf(desktopRead(changed.desktop, { app: "com.apple.Notes" }))).toBe(
      "app_changed",
    );
    const missing = seat({});
    expect(await codeOf(desktopRead(missing.desktop, { app: "com.example.Gone" }))).toBe(
      "app_not_running",
    );
  });

  it("reads on-screen global Slack windows and refuses off-screen windows", async () => {
    const app = "com.tinyspeck.slackmacgap";
    const slack = { name: "Slack", pid: 42, bundle_id: app };
    const row = { id: "w-4047", title: "Slack", pid: 42, visible: true, process_instance: "start-42" };
    const off = { id: "w-4067", title: "Slack", pid: 42, visible: false, process_instance: "start-42" };
    const { desktop, cli } = seat({
      "list-apps": ok("list-apps", [slack]),
      "list-windows": ok("list-windows", [row, off]),
      [`list-windows ${app}`]: ok("list-windows", []),
      snapshot: ok("snapshot", { app: "Slack", window: { id: row.id }, tree: { role: "window" } }),
    });
    expect((await desktopApps(desktop)).apps[0]?.windows[0]?.id).toBe("w-4047");
    expect((await desktopRead(desktop, { app, window: row.id })).window.id).toBe(row.id);
    expect((await desktopRead(desktop, { app })).window.id).toBe(row.id);
    expect(await codeOf(desktopRead(desktop, { app, window: off.id }))).toBe("app_changed");
    expect(cli.calls().some((call) => JSON.stringify(call.args) === JSON.stringify(["snapshot", "--window-id", row.id, "--compact"]))).toBe(true);
    expect(cli.calls().some((call) => call.args.includes("--headed"))).toBe(false);
  });

  it("keeps the global Chrome snapshot bound to the confirmed profile and rechecks the window", async () => {
    const visible = { id: "w3", title: "Agent", pid: 11, visible: true, process_instance: "chrome-1" };
    const other = { id: "w4", title: "Other", pid: 11, visible: false, process_instance: "chrome-1" };
    const { desktop, cli } = seat({ "list-windows": ok("list-windows", [visible, other]), [`list-windows ${CHROME}`]: ok("list-windows", []), snapshot: CHROME_TREE });
    expect((await desktopRead(desktop, { app: CHROME, window: "w3" })).window.id).toBe("w3");
    expect(await codeOf(desktopRead(desktop, { app: CHROME, window: "w4" }))).toBe("window_not_found");
    expect(cli.calls().some((call) => JSON.stringify(call.args) === JSON.stringify(["snapshot", "--window-id", "w3", "--compact"]))).toBe(true);
    const vanished = seat({ [`seq:list-windows `]: [ok("list-windows", [visible]), ok("list-windows", [])], snapshot: CHROME_TREE });
    expect(await codeOf(desktopRead(vanished.desktop, { app: CHROME, window: "w3" }))).toBe("window_not_found");
  });

  it("does not act on a global window that leaves the screen after reading", async () => {
    const app = "com.tinyspeck.slackmacgap";
    const visible = { id: "w-4047", pid: 42, visible: true, process_instance: "start-42" };
    const hidden = { ...visible, visible: false };
    const { desktop, cli } = seat({
      "list-apps": ok("list-apps", [{ name: "Slack", pid: 42, bundle_id: app }]),
      [`list-windows ${app}`]: ok("list-windows", []),
      "seq:list-windows ": [ok("list-windows", [visible]), ok("list-windows", [visible]), ok("list-windows", [hidden])],
      snapshot: ok("snapshot", { app: "Slack", window: { id: visible.id }, tree: { role: "button", ref_id: "@snap1:e1" } }),
    });
    await desktopRead(desktop, { app, window: visible.id });
    expect(await codeOf(desktopAct(desktop, { ref: "@snap1:e1", action: "click" }))).toBe("window_not_on_screen");
    expect(cli.calls().some((call) => call.args[0] === "click")).toBe(false);
  });

  it("fails closed if global window ownership or process identity cannot be established", async () => {
    const app = "com.tinyspeck.slackmacgap";
    const apps = ok("list-apps", [{ name: "Slack", pid: 42, bundle_id: app }]);
    const missingIdentity = { id: "w-4047", pid: 42, visible: true };
    const missing = seat({ "list-apps": apps, "list-windows": ok("list-windows", [missingIdentity]), [`list-windows ${app}`]: ok("list-windows", []) });
    expect(await codeOf(desktopRead(missing.desktop, { app, window: "w-4047" }))).toBe("window_identity_unavailable");
    expect(missing.cli.calls().some((call) => call.args[0] === "snapshot")).toBe(false);
    const otherPid = seat({ "list-apps": apps, "list-windows": ok("list-windows", [{ ...missingIdentity, pid: 43, process_instance: "other" }]), [`list-windows ${app}`]: ok("list-windows", []) });
    expect(await codeOf(desktopRead(otherPid.desktop, { app, window: "w-4047" }))).toBe("window_not_found");
    const first = { ...missingIdentity, process_instance: "start-a" };
    const replaced = { ...first, process_instance: "start-b" };
    const reuse = seat({ "list-apps": apps, [`list-windows ${app}`]: ok("list-windows", []), "seq:list-windows ": [ok("list-windows", [first]), ok("list-windows", [replaced])], snapshot: ok("snapshot", { app: "Slack", window: { id: first.id }, tree: { role: "window", ref_id: "@snap1:e1" } }) });
    expect(await codeOf(desktopRead(reuse.desktop, { app, window: first.id }))).toBe("window_not_found");
    expect(await codeOf(desktopAct(reuse.desktop, { ref: "@snap1:e1", action: "click" }))).toBe("ref_unknown");
  });

  it("reports an evidenced off-screen window for explicit and implicit reads", async () => {
    const app = "com.example.notes";
    const off = { id: "w-4067", pid: 42, visible: false, process_instance: "start-42" };
    const { desktop, cli } = seat({ "list-apps": ok("list-apps", [{ name: "Notes", pid: 42, bundle_id: app }]), "list-windows": ok("list-windows", [off]), [`list-windows ${app}`]: ok("list-windows", [off]) });
    expect(await codeOf(desktopRead(desktop, { app, window: off.id }))).toBe("window_not_on_screen");
    expect(await codeOf(desktopRead(desktop, { app }))).toBe("window_not_on_screen");
    expect(cli.calls().some((call) => call.args[0] === "snapshot")).toBe(false);
  });

  it("reads the explicitly identified background Slack window and sets a value without activation", async () => {
    const app = "com.tinyspeck.slackmacgap";
    const target = { id: "w-4047", pid: 42, visible: false, process_instance: "start-42" };
    const { desktop, cli } = seat({
      "list-apps": ok("list-apps", [{ name: "Slack", pid: 42, bundle_id: app }]),
      "list-windows": ok("list-windows", [target]),
      [`list-windows ${app}`]: ok("list-windows", []),
      snapshot: ok("snapshot", { app: "Slack", window: { id: target.id }, tree: { role: "textfield", ref_id: "@snap1:e1" } }),
      "get states": ok("get", { value: [] }),
      "set-value": ok("set-value", {}),
    });
    expect((await desktopRead(desktop, { app, window: target.id })).window.id).toBe(target.id);
    await desktopAct(desktop, { ref: "@snap1:e1", action: "set-value", value: "Draft" });
    expect(await codeOf(desktopAct(desktop, { ref: "@snap1:e1", action: "click" }))).toBe("window_not_on_screen");
    expect(cli.calls().map((call) => call.args)).toContainEqual(["snapshot", "--window-id", target.id, "--compact"]);
    expect(cli.calls().map((call) => call.args)).toContainEqual(["set-value", "@snap1:e1", "Draft"]);
    expect(cli.calls().some((call) => call.args.includes("--headed") || call.args[0] === "click")).toBe(false);
  });

  it("reports bounded click evidence without claiming a selected row opened a conversation", async () => {
    const app = "com.tinyspeck.slackmacgap";
    const target = { id: "w-4047", pid: 42, visible: true, process_instance: "start-42" };
    const { desktop } = seat({
      "list-apps": ok("list-apps", [{ name: "Slack", pid: 42, bundle_id: app }]),
      "list-windows": ok("list-windows", [target]),
      [`list-windows ${app}`]: ok("list-windows", [target]),
      snapshot: ok("snapshot", { app: "Slack", window: { id: target.id }, tree: { role: "treeitem", ref_id: "@snap1:e1", available_actions: ["Click", "not-safe-page-text"] } }),
      click: ok("click", { steps: [{ label: "AXPress", outcome: "skipped" }, { label: "select_within_container", outcome: "succeeded", verified: true }, { label: "secret-page-text", outcome: "succeeded" }] }),
    });
    const read = await desktopRead(desktop, { app, window: target.id });
    expect(read.tree?.availableActions).toEqual(["Click"]);
    expect(await desktopAct(desktop, { ref: "@snap1:e1", action: "click" })).toEqual({ ref: "@snap1:e1", action: "click", done: true, steps: [{ label: "select_within_container", verified: true }] });
  });

  it("uses the CLI states option before setting a Slack composer without submitting", async () => {
    const app = "com.tinyspeck.slackmacgap";
    const target = { id: "w-4047", pid: 42, visible: true, process_instance: "start-42" };
    const { desktop, cli } = seat({
      "list-apps": ok("list-apps", [{ name: "Slack", pid: 42, bundle_id: app }]),
      "list-windows": ok("list-windows", [target]),
      [`list-windows ${app}`]: ok("list-windows", [target]),
      snapshot: ok("snapshot", { app: "Slack", window: { id: target.id }, tree: { role: "textfield", name: "Message to Alex", ref_id: "@snap1:e1" } }),
      "get states": ok("get", { value: [] }),
      "set-value": ok("set-value", {}),
    });
    await desktopRead(desktop, { app, window: target.id });
    await desktopAct(desktop, { ref: "@snap1:e1", action: "set-value", value: "Draft message" });
    const calls = cli.calls().map((call) => call.args);
    expect(calls).toContainEqual(["get", "@snap1:e1", "--property", "states"]);
    expect(calls).toContainEqual(["set-value", "@snap1:e1", "Draft message"]);
    expect(calls.some((args) => args.includes("--headed") || ["click", "key", "type"].includes(args[0]!))).toBe(false);
  });

  it("refuses background Slack actions if the window identity changes or the field is secure", async () => {
    const app = "com.tinyspeck.slackmacgap";
    const target = { id: "w-4047", pid: 42, visible: false, process_instance: "start-42" };
    const apps = ok("list-apps", [{ name: "Slack", pid: 42, bundle_id: app }]);
    const snapshot = ok("snapshot", { app: "Slack", window: { id: target.id }, tree: { role: "textfield", ref_id: "@snap1:e1", states: ["secure"] } });
    const secure = seat({ "list-apps": apps, "list-windows": ok("list-windows", [target]), [`list-windows ${app}`]: ok("list-windows", []), snapshot, "get states": ok("get", { value: [] }) });
    await desktopRead(secure.desktop, { app, window: target.id });
    expect(await codeOf(desktopAct(secure.desktop, { ref: "@snap1:e1", action: "set-value", value: "draft" }))).toBe("secure_field");
    expect(secure.cli.calls().some((call) => call.args[0] === "set-value")).toBe(false);
    const replaced = { ...target, process_instance: "different-process" };
    const changed = seat({ "list-apps": apps, [`list-windows ${app}`]: ok("list-windows", []), "seq:list-windows ": [ok("list-windows", [target]), ok("list-windows", [replaced])], snapshot });
    expect(await codeOf(desktopRead(changed.desktop, { app, window: target.id }))).toBe("window_not_found");
    expect(await codeOf(desktopAct(changed.desktop, { ref: "@snap1:e1", action: "set-value", value: "draft" }))).toBe("ref_unknown");
  });

  it("does not set a non-text control in a background Slack window", async () => {
    const app = "com.tinyspeck.slackmacgap";
    const target = { id: "w-4047", pid: 42, visible: false, process_instance: "start-42" };
    const { desktop, cli } = seat({ "list-apps": ok("list-apps", [{ name: "Slack", pid: 42, bundle_id: app }]), "list-windows": ok("list-windows", [target]), [`list-windows ${app}`]: ok("list-windows", []), snapshot: ok("snapshot", { app: "Slack", window: { id: target.id }, tree: { role: "slider", ref_id: "@snap1:e1" } }) });
    await desktopRead(desktop, { app, window: target.id });
    expect(await codeOf(desktopAct(desktop, { ref: "@snap1:e1", action: "set-value", value: "1" }))).toBe("window_not_on_screen");
    expect(cli.calls().some((call) => call.args[0] === "set-value")).toBe(false);
  });

  it("does not retain refs when Accessibility cannot resolve the background window", async () => {
    const app = "com.tinyspeck.slackmacgap";
    const target = { id: "w-4047", pid: 42, visible: false, process_instance: "start-42" };
    const { desktop, cli } = seat({ "list-apps": ok("list-apps", [{ name: "Slack", pid: 42, bundle_id: app }]), "list-windows": ok("list-windows", [target]), [`list-windows ${app}`]: ok("list-windows", []), snapshot: { version: "2.5", ok: false, command: "snapshot", error: { code: "WINDOW_NOT_FOUND" } } });
    expect(await codeOf(desktopRead(desktop, { app, window: target.id }))).toBe("desktop_failed");
    expect(await codeOf(desktopAct(desktop, { ref: "@snap1:e1", action: "set-value", value: "draft" }))).toBe("ref_unknown");
    expect(cli.calls().some((call) => call.args[0] === "set-value")).toBe(false);
  });

  it("does not pick an implicit window when visibility is unknown or multiple windows are on screen", async () => {
    const app = "com.tinyspeck.slackmacgap";
    const apps = ok("list-apps", [{ name: "Slack", pid: 42, bundle_id: app }]);
    const visible = { id: "w-4047", pid: 42, visible: true, process_instance: "start-42" };
    const unknown = { id: "w-4067", pid: 42, process_instance: "start-42" };
    const missing = seat({ "list-apps": apps, "list-windows": ok("list-windows", [visible, unknown]) });
    expect(await codeOf(desktopRead(missing.desktop, { app }))).toBe("window_visibility_unavailable");
    expect(await codeOf(desktopRead(missing.desktop, { app, window: unknown.id }))).toBe("window_visibility_unavailable");
    expect(missing.cli.calls().some((call) => call.args[0] === "snapshot")).toBe(false);
    const multiple = seat({ "list-apps": apps, "list-windows": ok("list-windows", [visible, { ...unknown, visible: true }]) });
    expect(await codeOf(desktopRead(multiple.desktop, { app }))).toBe("window_required");
    expect(multiple.cli.calls().some((call) => call.args[0] === "snapshot")).toBe(false);
  });

  it("caps the tree and each text", async () => {
    const children = Array.from({ length: SNAPSHOT_NODE_LIMIT + 50 }, (_, index) => ({
      ref_id: `@snap2:e${index + 1}`,
      role: "row",
      name: "y".repeat(1000),
    }));
    const { desktop } = seat({
      snapshot: ok("snapshot", {
        app: "Notes",
        window: { id: "w1" },
        tree: { role: "window", children },
      }),
    });
    const snapshot = await desktopRead(desktop, { app: "com.apple.Notes" });
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.tree?.children?.length).toBe(SNAPSHOT_NODE_LIMIT - 1);
    expect(snapshot.tree?.children?.[0]?.name?.length).toBeLessThanOrEqual(301);
  });

  it("fits a large Slack read while retaining sidebar refs and reporting truncation", async () => {
    const app = "com.tinyspeck.slackmacgap";
    const target = { id: "w-4047", pid: 42, visible: true, process_instance: "start-42" };
    const messages = Array.from({ length: 350 }, (_, i) => ({ ref_id: `@snap1:e${i + 1}`, role: "article", name: "m".repeat(300), available_actions: ["Click"] }));
    const { desktop, cli } = seat({
      "list-apps": ok("list-apps", [{ name: "Slack", pid: 42, bundle_id: app }]),
      "list-windows": ok("list-windows", [target]),
      [`list-windows ${app}`]: ok("list-windows", [target]),
      snapshot: ok("snapshot", { app: "Slack", window: { id: target.id }, tree: { role: "window", children: [
        { role: "group", name: "Conversation", children: messages },
        { role: "group", name: "Sidebar", children: [{ role: "treeitem", ref_id: "@snap1:e1000", name: "Alex Rivera you", states: ["offscreen"], available_actions: ["Click"] }] },
      ] } }),
      click: ok("click", {}),
    });
    const result = await desktopRead(desktop, { app, window: target.id });
    const text = JSON.stringify(result);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThan(20_048);
    expect(result.truncated).toBe(true);
    expect(text).toContain("Alex Rivera you");
    expect(text).toContain('"availableActions":["Click"]');
    expect(text).toContain("@snap1:e1000");
    expect(await desktopAct(desktop, { ref: "@snap1:e1000", action: "click" })).toMatchObject({ done: true });
    const omitted = messages.find((node) => !text.includes(`"ref":"${node.ref_id}"`));
    expect(omitted).toBeDefined();
    expect(await codeOf(desktopAct(desktop, { ref: omitted!.ref_id, action: "click" }))).toBe("ref_unknown");
    expect(cli.calls().filter((call) => call.args[0] === "click")).toHaveLength(1);
  });

  it("bounds Slack output with escaped and multibyte text without trimming a small read", async () => {
    const app = "com.tinyspeck.slackmacgap";
    const target = { id: "w-4047", pid: 42, visible: true, process_instance: "start-42" };
    const base = { "list-apps": ok("list-apps", [{ name: "Slack", pid: 42, bundle_id: app }]), "list-windows": ok("list-windows", [target]), [`list-windows ${app}`]: ok("list-windows", [target]) };
    const small = seat({ ...base, snapshot: ok("snapshot", { app: "Slack", window: { id: target.id }, tree: { role: "treeitem", name: "Alex Rivera you", ref_id: "@snap1:e1", available_actions: ["Click"] } }) });
    const unchanged = await desktopRead(small.desktop, { app, window: target.id });
    expect(unchanged.truncated).toBe(false);
    expect(unchanged.tree).toMatchObject({ name: "Alex Rivera you", ref: "@snap1:e1", availableActions: ["Click"] });
    const children = Array.from({ length: 300 }, (_, i) => ({ ref_id: `@snap2:e${i + 1}`, role: "article", name: ('"\\😀').repeat(75) }));
    const large = seat({ ...base, snapshot: ok("snapshot", { app: "Slack", window: { id: target.id }, tree: { role: "window", children } }) });
    const result = await desktopRead(large.desktop, { app, window: target.id });
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThan(20_048);
  });

  it("refuses an oversized CLI reply", async () => {
    const { desktop } = seat({ snapshot: "huge" });
    expect(await codeOf(desktopRead(desktop, { app: "com.apple.Notes" }))).toBe("output_too_large");
  });

  it("acts only on refs from the seat's own latest snapshot", async () => {
    const { desktop, cli } = seat({
      click: ok("click", {}),
      "get states": ok("get", { value: [] }),
      "set-value": ok("set-value", {}),
      scroll: ok("scroll", {}),
    });
    expect(await codeOf(desktopAct(desktop, { ref: "@snap1:e1", action: "click" }))).toBe(
      "ref_unknown",
    );
    await desktopRead(desktop, { app: "com.apple.Notes" });
    expect(await desktopAct(desktop, { ref: "@snap1:e1", action: "click" })).toEqual({
      ref: "@snap1:e1",
      action: "click",
      done: true,
    });
    expect(
      await codeOf(
        desktopAct({ ...desktop, seat: "seatB" }, { ref: "@snap1:e1", action: "click" }),
      ),
    ).toBe("ref_unknown");
    await desktopAct(desktop, { ref: "@snap1:e2", action: "set-value", value: "Shopping list" });
    await desktopAct(desktop, {
      ref: "@snap1:e1",
      action: "scroll",
      direction: "up",
      amount: 2,
    });
    const args = cli.calls().map((call) => call.args);
    expect(args).toContainEqual(["click", "@snap1:e1"]);
    expect(args).toContainEqual(["set-value", "@snap1:e2", "Shopping list"]);
    expect(args).toContainEqual(["scroll", "@snap1:e1", "--direction", "up", "--amount", "2"]);
  });

  it("keeps refs for the latest seats only, dropping the seat that read longest ago", async () => {
    const { desktop } = seat({ click: ok("click", {}), "get states": ok("get", { value: [] }) });
    const as = (n: number) => ({ ...desktop, seat: `seat${n}` });
    const click = (n: number) => codeOf(desktopAct(as(n), { ref: "@snap1:e1", action: "click" }));
    await desktopRead(as(0), { app: "com.apple.Notes" });
    await desktopRead(as(1), { app: "com.apple.Notes" });
    // Reading again makes seat 0 the newest, so seat 1 is the oldest from here on.
    await desktopRead(as(0), { app: "com.apple.Notes" });
    for (let n = 2; n <= SEAT_REFS_CAP; n++) await desktopRead(as(n), { app: "com.apple.Notes" });
    expect(await click(1)).toBe("ref_unknown");
    expect(await click(0)).toBe("resolved");
    expect(await click(SEAT_REFS_CAP)).toBe("resolved");
  }, 60_000);

  it("never sets a secure field, recorded or live", async () => {
    const { desktop, cli } = seat({
      "get states": ok("get", { value: ["secure"] }),
      "set-value": ok("set-value", {}),
    });
    await desktopRead(desktop, { app: "com.apple.Notes" });
    expect(
      await codeOf(desktopAct(desktop, { ref: "@snap1:e3", action: "set-value", value: "abc" })),
    ).toBe("secure_field");
    // The snapshot said plain, but the field is secure now.
    expect(
      await codeOf(desktopAct(desktop, { ref: "@snap1:e2", action: "set-value", value: "abc" })),
    ).toBe("secure_field");
    expect(cli.calls().some((call) => call.args[0] === "set-value")).toBe(false);
  });

  it("sets ordinary text, but never a value that would reach the CLI as a flag", async () => {
    const { desktop, cli } = seat({
      "get states": ok("get", { value: [] }),
      "set-value": ok("set-value", {}),
      select: ok("select", {}),
    });
    await desktopRead(desktop, { app: "com.apple.Notes" });
    const text = "Hi team, it's ready: https://example.test/a?b=1 (see @sam's note)";
    await desktopAct(desktop, { ref: "@snap1:e2", action: "set-value", value: text });
    await desktopAct(desktop, { ref: "@snap1:e2", action: "select", value: "Option, with comma" });
    for (const value of ["--headed", "-h"])
      expect(
        await codeOf(desktopAct(desktop, { ref: "@snap1:e2", action: "set-value", value })),
      ).toBe("invalid_input");
    expect(await codeOf(desktopAct(desktop, { ref: "@snap1:e2", action: "set-value" }))).toBe(
      "invalid_input",
    );
    const args = cli.calls().map((call) => call.args);
    expect(args).toContainEqual(["set-value", "@snap1:e2", text]);
    expect(args).toContainEqual(["select", "@snap1:e2", "Option, with comma"]);
    expect(args.filter((call) => ["set-value", "select"].includes(call[0]!))).toHaveLength(2);
  });

  it("refuses commands Turnless doesn't offer, and --headed", async () => {
    const { desktop, cli } = seat({});
    for (const args of [
      ["screenshot"],
      ["clipboard-get"],
      ["launch", "com.apple.Notes"],
      ["close-app", "Notes"],
      ["permissions", "--request"],
      ["snapshot", "--app", "Notes", "--headed"],
      ["click", "@snap1:e1", "--headed=true"],
    ])
      expect(await codeOf(desktop.cli(args))).toBe("command_refused");
    expect(cli.calls()).toEqual([]);
  });

  it("passes on only a CLI error code, never its message", async () => {
    const { desktop } = seat({
      snapshot: { ok: false, error: { code: "ELEMENT_NOT_FOUND", message: SECRET_TEXT } },
    });
    const error = await desktopRead(desktop, { app: "com.apple.Notes" }).catch(
      (failure: Error) => failure,
    );
    expect((error as Error).message).toContain("ELEMENT_NOT_FOUND");
    expect((error as Error).message).not.toContain(SECRET_TEXT);
    const denied = seat({ snapshot: { ok: false, error: { code: "PERM_DENIED" } } });
    expect(await codeOf(desktopRead(denied.desktop, { app: "com.apple.Notes" }))).toBe(
      "accessibility_unavailable",
    );
  });

  it("traces commands, bundle IDs and counts, never snapshot text", async () => {
    const { desktop } = seat({ click: ok("click", {}) });
    await desktopApps(desktop);
    await desktopRead(desktop, { app: "com.apple.Notes" });
    await desktopAct(desktop, { ref: "@snap1:e1", action: "click" });
    expect(traces).toEqual([
      { command: "desktop_apps", count: 3 },
      { command: "desktop_read", bundleId: "com.apple.Notes", count: 4 },
      { command: "desktop_act:click", bundleId: "com.apple.Notes" },
    ]);
    const text = JSON.stringify(traces);
    for (const secret of [SECRET_TEXT, "hunter2", "New Note", "Title"])
      expect(text).not.toContain(secret);
  });
});
