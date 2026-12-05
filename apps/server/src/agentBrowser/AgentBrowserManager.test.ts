// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - temporary state folders; the "browser" is a missing file or a small Node script, never Chromium.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { AgentBrowserManager, OPEN_TABS_FILE } from "./AgentBrowserManager.ts";
import { AGENT_BROWSER_EXTENSION_ID } from "./extensionId.ts";
import { companyProfileDir, ensureCompanyProfile } from "./profile.ts";
import { admitOwnerHoldTool, writeOwnerHold } from "./ownerBrowserHold.ts";
import { mayRunBrowserFixture } from "./browserFixtureGuard.ts";
import { toolError } from "../mcp/toolkits/board/agentBrowserHandlers.ts";
import { UploadSnapshotJournal } from "./uploadSnapshotJournal.ts";
import { stageBrowserUploadPaths } from "../mcp/toolkits/board/browserUploadPaths.ts";

vi.mock("./socketPeer.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./socketPeer.ts")>();
  return {
    ...actual,
    // Test the macOS process lifecycle on Boat with Linux's real peer check.
    peerDescendsFrom: (pid: number, client: number, server: number) =>
      actual.peerDescendsFrom(pid, client, server, "linux"),
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const code = (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (error: { code?: string }) => error.code ?? "unknown",
  );

// This suite launches a long-lived fake browser. It must never launch on the
// Mac; Boat jobs explicitly opt in to the Linux-only fixture.
describe.skipIf(!mayRunBrowserFixture(process.platform, process.env.T3_BOAT_BROWSER_TESTS))("agent browser manager", () => {
  it("280 resets existing camera and microphone settings before starting the agent browser", async () => {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-browser-media-"));
    temporary.push(stateDir);
    const profile = companyProfileDir(stateDir, "company-a");
    ensureCompanyProfile(profile);
    const file = NodePath.join(profile, "Default", "Preferences");
    const prefs = JSON.parse(NodeFS.readFileSync(file, "utf8"));
    prefs.profile.default_content_setting_values.media_stream_camera = 3;
    prefs.profile.default_content_setting_values.media_stream_mic = 3;
    prefs.profile.content_settings = {
      exceptions: {
        media_stream_camera: { "https://fixture.test:443,*": { setting: 1 } },
        media_stream_mic: { "https://fixture.test:443,*": { setting: 1 } },
        geolocation: { "https://fixture.test:443,*": { setting: 2 } },
      },
    };
    NodeFS.writeFileSync(file, JSON.stringify(prefs));
    const manager = new AgentBrowserManager({
      stateDir,
      executable: NodePath.join(stateDir, "missing-browser"),
    });
    try {
      expect(
        await code(
          manager.open("company-a", {
            seat: "fixture-seat",
            site: "fixture",
            title: "Fixture",
            url: "https://fixture.test/",
            allow: [],
          }),
        ),
      ).toBe("browser_unavailable");
      const actual = JSON.parse(NodeFS.readFileSync(file, "utf8")).profile;
      expect(
        actual.default_content_setting_values.media_stream_camera,
        "existing profile must be Block before agent launch",
      ).toBe(2);
      expect(actual.default_content_setting_values.media_stream_mic).toBe(2);
      expect(actual.content_settings.exceptions).toEqual({
        media_stream_camera: {},
        media_stream_mic: {},
        geolocation: { "https://fixture.test:443,*": { setting: 2 } },
      });
    } finally {
      await manager.shutdown();
    }
  });

  it("cleans abandoned snapshots before any seat tool can run", async () => {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upload-startup-state-"));
    const project = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upload-startup-project-"));
    temporary.push(stateDir, project);
    const orphan = new UploadSnapshotJournal(stateDir).create(project);
    NodeFS.writeFileSync(NodePath.join(orphan.directory, "fixture.txt"), "dummy");
    const manager = new AgentBrowserManager({stateDir, executable:NodePath.join(stateDir,"not-chromium")});
    expect(NodeFS.existsSync(orphan.directory)).toBe(false);
    expect(await code(manager.page("company", "upload", {seat:"seat", site:"site"}))).toBe("site_not_open");
    await manager.shutdown();
  });
  it("keeps non-upload browser tools available if recovery is blocked", async () => {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upload-bad-state-"));
    const project = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upload-bad-project-"));
    temporary.push(stateDir, project);
    const orphan = new UploadSnapshotJournal(stateDir).create(project);
    NodeFS.unlinkSync(NodePath.join(orphan.directory,".owner"));
    NodeFS.writeFileSync(NodePath.join(orphan.directory,".owner"),"tampered");
    const manager = new AgentBrowserManager({stateDir, executable:NodePath.join(stateDir,"not-chromium")});
    expect(await manager.list("company", "seat")).toEqual([]);
    expect(await code(manager.page("company", "screenshot", {seat:"seat",site:"site"}))).toBe("site_not_open");
    expect(() => manager.uploadJournal.create(project)).toThrow("upload_recovery_failed");
    await expect(stageBrowserUploadPaths({paths:["dummy.txt"],projectRoot:project,threadId:"seat",journal:manager.uploadJournal})).rejects.toMatchObject({code:"upload_recovery_failed"});
    await manager.shutdown();
    NodeFS.writeFileSync(NodePath.join(orphan.directory,".owner"),NodePath.basename(orphan.directory).slice(".turnless-upload-".length));
    const restarted = new AgentBrowserManager({stateDir, executable:NodePath.join(stateDir,"not-chromium")});
    expect(NodeFS.existsSync(orphan.directory)).toBe(false);
    NodeFS.writeFileSync(NodePath.join(project,"dummy.txt"),"dummy");
    const fresh = await stageBrowserUploadPaths({paths:["dummy.txt"],projectRoot:project,threadId:"seat",journal:restarted.uploadJournal});
    await fresh.cleanup();
    await restarted.shutdown();
  });
  it("launches only for open; status and page calls with no browser answer without one", async () => {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-browser-manager-"));
    temporary.push(stateDir);
    const manager = new AgentBrowserManager({
      stateDir,
      executable: NodePath.join(stateDir, "no-such-chromium"),
    });
    const profile = companyProfileDir(stateDir, "company-a");
    const seat = { seat: "seat-one", site: "stripe" };
    const cancelled = new AbortController();
    cancelled.abort();
    expect(await code(manager.page("company-a", "upload", seat, cancelled.signal))).toBe("upload_cancelled");

    expect(await manager.list("company-a", "seat-one")).toEqual([]);
    expect(await code(manager.close("company-a", seat))).toBe("site_not_open");
    expect(await code(manager.windows("company-a"))).toBe("site_not_open");
    for (const cmd of [
      "screenshot",
      "click",
      "select",
      "drag",
      "type",
      "holdField",
      "fillField",
      "scanKeys",
    ])
      expect(await code(manager.page("company-a", cmd, seat))).toBe("site_not_open");
    // Launching makes the company's profile first; none of the calls above did.
    expect(NodeFS.existsSync(profile)).toBe(false);

    const opened = manager.open("company-a", {
      ...seat,
      title: "Seat · stripe",
      url: "https://dashboard.stripe.com/",
      allow: [],
    });
    expect(await code(opened)).toBe("browser_unavailable");
    expect(NodeFS.existsSync(profile)).toBe(true);
    // The failed launch leaves no browser behind for the next status call to use.
    expect(await manager.list("company-a", "seat-one")).toEqual([]);
    expect(await code(manager.page("company-a", "screenshot", seat))).toBe("site_not_open");
    await manager.shutdown();
  });

  // A stand-in for Chromium: connects as the extension, answers every call, and
  // records how it was stopped. With honourQuit false it ignores the quit. Its hello
  // reports the build stamped into bg.js, or an older one for the first `staleLaunches`.
  // `answers` replaces the reply for a command; `{ error }` makes it refuse;
  // `{ sequence }` gives one reply per call, its last one from then on. A `tabs.json`
  // in `dir` answers "tabs" while it exists (`{ error }` refuses); "tabs" (also asked on
  // a timer) isn't logged. A startup probe fixture reconnects to the successor's
  // listener and records when its request was handled.
  const fakeBrowser = (
    dir: string,
    honourQuit: boolean,
    staleLaunches = 0,
    answers: Record<string, unknown> = {},
    lifecycle?: "page" | "extension" | "none",
    startupProbe?: "ready" | "late window" | "late renderer" | "lost reply",
  ) => {
    const file = NodePath.join(dir, "fake-chromium");
    const script = `
      const fs = require("node:fs");
      const path = require("node:path");
      const marker = ${JSON.stringify(NodePath.join(dir, "stopped-by"))};
      const ext = process.argv.find((arg) => arg.startsWith("--load-extension=")).split("=")[1];
      const config = JSON.parse(fs.readFileSync(path.join(ext, "config.json"), "utf8"));
      const launches = path.join(${JSON.stringify(dir)}, "launches");
      const launch = (fs.existsSync(launches) ? Number(fs.readFileSync(launches, "utf8")) : 0) + 1;
      fs.writeFileSync(launches, String(launch));
      const stamped = /const BUILD = "([^"]+)"/.exec(fs.readFileSync(path.join(ext, "bg.js"), "utf8"))[1];
      const build = launch <= ${staleLaunches} ? "older" : stamped;
      const lifecycle = ${JSON.stringify(lifecycle)};
      const profile = path.dirname(ext);
      const renderer = lifecycle && lifecycle !== "none" ? require("node:child_process").spawn(process.execPath, [
        "-e", "setInterval(() => {}, 1000)", "--", "--type=renderer",
        ...(lifecycle === "extension" ? ["--extension-process"] : []),
      ], { stdio: "ignore" }) : undefined;
      const lock = path.join(profile, "SingletonLock");
      const stop = (reason) => {
        renderer?.kill();
        if (lifecycle) fs.unlinkSync(lock);
        fs.writeFileSync(marker, reason);
        process.exit(0);
      };
      if (lifecycle) fs.symlinkSync(require("node:os").hostname() + "-" + process.pid, lock);
      process.on("SIGTERM", () => stop("term"));
      const startupProbe = ${JSON.stringify(startupProbe)};
      let probed = false;
      if (startupProbe && renderer) fs.writeFileSync(path.join(profile, "renderer-pid"), String(renderer.pid));
      const connect = () => {
        const socket = new WebSocket("ws://127.0.0.1:" + config.port + "/?token=" + encodeURIComponent(config.token), {
          headers: { origin: "chrome-extension://${AGENT_BROWSER_EXTENSION_ID}" },
        });
        socket.onopen = () => socket.send(JSON.stringify({ event: "hello", version: "test", build }));
        const counts = {};
        socket.onmessage = (event) => {
          const request = JSON.parse(String(event.data));
          if (startupProbe && launch === 1 && request.cmd === "quitIfIdle") {
            probed = true;
            if (startupProbe === "ready" || startupProbe === "late renderer")
              fs.writeFileSync(path.join(profile, "native-count"), "0");
            if (startupProbe === "lost reply") socket.close();
            else socket.send(JSON.stringify({ id: request.id, ok: true, result: "windowless" }));
            fs.writeFileSync(path.join(profile, "startup-probed"), "");
            return;
          }
          if ((request.cmd === "quit" || request.cmd === "quitIfIdle") && ${honourQuit}) stop(request.cmd);
          if (request.cmd === "quit" && lifecycle) stop(request.cmd);
          const answers = ${JSON.stringify(answers)};
          const tabsFile = path.join(${JSON.stringify(dir)}, "tabs.json");
          if (request.cmd === "tabs" && fs.existsSync(tabsFile)) {
            const sites = JSON.parse(fs.readFileSync(tabsFile, "utf8"));
            if (sites === "disconnect") return socket.close();
            return socket.send(JSON.stringify(sites && sites.error
              ? { id: request.id, ok: false, error: sites.error }
              : { id: request.id, ok: true, result: sites }));
          }
          const attempt = request.cmd === "screenshot" && request.args?.offScreen
            ? "offScreenScreenshot" : request.cmd;
          if (attempt !== "tabs") fs.appendFileSync(path.join(${JSON.stringify(dir)}, "calls"), attempt + "\\n");
          if (attempt in answers) {
            const listed = answers[attempt];
            const count = (counts[attempt] = (counts[attempt] ?? 0) + 1);
            const answer = listed && Array.isArray(listed.sequence)
              ? listed.sequence[Math.min(count, listed.sequence.length) - 1] : listed;
            return socket.send(JSON.stringify(answer && answer.error
              ? { id: request.id, ok: false, error: answer.error, detail: answer.detail, mapping: answer.mapping }
              : { id: request.id, ok: true, result: answer }));
          }
          socket.send(JSON.stringify({ id: request.id, ok: true, result: { windowId: 1, tabId: 1, reused: false } }));
        };
        if (startupProbe) socket.onclose = () => {
          if (!probed) setTimeout(connect, 100);
        };
      };
      connect();
      setInterval(() => {}, 1000);
    `;
    NodeFS.writeFileSync(file, `#!${process.execPath}\n${script}`, { mode: 0o755 });
    return file;
  };

  it("280 pauses automatic hand-back after a failed launch and lets the owner retry", async () => {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hand-back-"));
    temporary.push(stateDir);
    const executable = fakeBrowser(stateDir, true);
    const resolveExecutable = vi
      .fn(async () => executable)
      .mockRejectedValueOnce(new Error("Synthetic launch failure."));
    const manager = new AgentBrowserManager({
      stateDir,
      executable: resolveExecutable,
      ownerTakeover: true,
      ownerProcess: {
        launch: vi.fn(),
        find: () => undefined,
        alive: () => false,
        quit: vi.fn(),
      },
    });
    writeOwnerHold(stateDir, {
      browserId: "company-a",
      executable,
      phase: "active",
      process: { pid: 12345, started: "fixture" },
      sites: [
        { seat: "seat-a", site: "site-a", title: "Fixture", allow: [], urls: ["https://fixture.test/"] },
      ],
    });
    try {
      await manager.checkOwnerQuit().catch(() => {});
      expect(
        manager.ownerStatus(),
        "failed hand-back must be visible while agents stay paused",
      ).toMatchObject({ held: true, handBackFailed: true });
      expect(admitOwnerHoldTool(stateDir, "seat-a")).toMatchObject({
        refusal: expect.stringContaining("Hand-back failed"),
      });
      await manager.checkOwnerQuit();
      expect(resolveExecutable).toHaveBeenCalledTimes(1);
      await manager.handBack();
      expect(resolveExecutable).toHaveBeenCalledTimes(2);
      expect(manager.ownerStatus()).toMatchObject({ held: false });
    } finally {
      await manager.shutdown();
    }
  });

  it("carries an extension geometry refusal through the socket to the tool message", async () => {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-browser-geometry-"));
    temporary.push(stateDir);
    const detail = "size_zero dx=2 dy=5 width=0 height=20 structure=" + JSON.stringify({stack:Array(8).fill(["button","other",10,20,300,48,0,0]),ancestors:Array(6).fill(["div","other",0,0,1200,900,0,0])});
    expect(detail.length).toBeGreaterThan(300);
    const manager = new AgentBrowserManager({stateDir,executable:fakeBrowser(stateDir,true,0,{click:{error:"target_geometry_invalid",detail}})});
    try {
      await manager.open("company-a", SITE);
      const error = await manager.page("company-a", "click", {seat:"seat-one",site:"stripe"}).catch(error => error);
      expect(toolError(error)).toMatchObject({code:"target_geometry_invalid",message:`The target's geometry is invalid. Inspect the page before any further action. (${detail})`});
    } finally { await manager.shutdown(); }
  });

  it("carries and sanitizes click refusal mapping across the socket", async () => {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-browser-mapping-"));
    temporary.push(stateDir);
    const mapping = {screen:[1200,953],inner:[800,635],dpr:1.5,visual:[1,0,0],zoom:1.5,requested:[225,560],dispatched:null,hit:{tag:"secret page text",role:"secret role"},extra:"private"};
    const manager = new AgentBrowserManager({stateDir,executable:fakeBrowser(stateDir,true,0,{click:{error:"target_shrank",mapping}})});
    try {
      await manager.open("company-a", SITE);
      const error = await manager.page("company-a", "click", {seat:"seat-one",site:"stripe"}).catch(error => error);
      const result = toolError(error);
      expect(result.mapping).toEqual({screen:[1200,953],inner:[800,635],dpr:1.5,visual:[1,0,0],zoom:1.5,requested:[225,560],dispatched:null,hit:{tag:"other",role:"other"}});
      expect(JSON.stringify(result)).not.toContain("secret page text");
      expect(JSON.stringify(result)).not.toContain("private");
    } finally { await manager.shutdown(); }
  });

  it("diagnoses capture timeouts only when the native process-wide check confirms off screen", async () => {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-browser-visibility-"));
    temporary.push(stateDir);
    const helper = NodePath.join(stateDir, "window-helper");
    const result = NodePath.join(stateDir, "window-result");
    NodeFS.writeFileSync(helper, `#!${process.execPath}\nprocess.stdout.write(require('node:fs').readFileSync(${JSON.stringify(result)}));\n`, { mode: 0o755 });
    const manager = new AgentBrowserManager({ stateDir, executable: fakeBrowser(stateDir, true, 0, {
      screenshot: { error: "browser_timeout", detail: "screenshot capture hung" },
      offScreenScreenshot: { error: "window_not_on_screen" },
      click: { error: "browser_timeout", detail: "screenshot capture hung" },
    }), visibilityHelper: helper });
    try {
      await manager.open("company-a", SITE);
      NodeFS.writeFileSync(helper, `#!${process.execPath}\nconst fs = require('node:fs'); const file = ${JSON.stringify(result)}; process.stdout.write(fs.readFileSync(file)); fs.writeFileSync(file, '{"all":1,"onScreen":0}');\n`, { mode: 0o755 });
      NodeFS.writeFileSync(result, JSON.stringify({ all: 1, onScreen: 1 }));
      expect(await code(manager.page("company-a", "screenshot", { seat: "seat-one", site: "stripe" }))).toBe("window_not_on_screen");
      expect(
        NodeFS.readFileSync(NodePath.join(stateDir, "calls"), "utf8").split("\n").slice(-3, -1),
      ).toEqual(["screenshot", "offScreenScreenshot"]);
      NodeFS.writeFileSync(helper, `#!${process.execPath}\nprocess.stdout.write(require('node:fs').readFileSync(${JSON.stringify(result)}));\n`, { mode: 0o755 });
      expect(await code(manager.page("company-a", "click", { seat: "seat-one", site: "stripe" }))).toBe("browser_timeout");
      NodeFS.writeFileSync(result, JSON.stringify({ all: 1, onScreen: 1 }));
      expect(await code(manager.page("company-a", "screenshot", { seat: "seat-one", site: "stripe" }))).toBe("browser_timeout");
      NodeFS.writeFileSync(result, JSON.stringify({ all: 0, onScreen: 0 }));
      expect(await code(manager.page("company-a", "screenshot", { seat: "seat-one", site: "stripe" }))).toBe("browser_timeout");
      NodeFS.writeFileSync(result, JSON.stringify({ all: 1, onScreen: 2 }));
      expect(await code(manager.page("company-a", "screenshot", { seat: "seat-one", site: "stripe" }))).toBe("browser_timeout");
      NodeFS.writeFileSync(result, "not-json");
      expect(await code(manager.page("company-a", "screenshot", { seat: "seat-one", site: "stripe" }))).toBe("browser_timeout");
      // The diagnosis belongs to the process that made the capture. If it exits
      // during the probe, the stale window count cannot describe its successor.
      NodeFS.writeFileSync(helper, `#!${process.execPath}\nprocess.kill(Number(process.argv[2]), 'SIGTERM'); setTimeout(() => process.stdout.write('{"all":1,"onScreen":0}'), 150);\n`, { mode: 0o755 });
      expect(await code(manager.page("company-a", "screenshot", { seat: "seat-one", site: "stripe" }))).toBe("browser_timeout");
    } finally { await manager.shutdown(); }
  }, 30_000);

  it("captures a known off-screen window without creating another window", async () => {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-browser-space-"));
    temporary.push(stateDir);
    const helper = NodePath.join(stateDir, "window-helper");
    const result = NodePath.join(stateDir, "window-result");
    NodeFS.writeFileSync(result, JSON.stringify({ all: 1, onScreen: 0 }));
    NodeFS.writeFileSync(
      helper,
      `#!${process.execPath}\nprocess.stdout.write(require('node:fs').readFileSync(${JSON.stringify(result)}));\n`,
      { mode: 0o755 },
    );
    const frame = {
      data: "ZnJhbWU=",
      width: 800,
      height: 600,
      origin: "https://dashboard.stripe.com",
      masked: false,
      blank: false,
    };
    const manager = new AgentBrowserManager({
      stateDir,
      executable: fakeBrowser(stateDir, true, 0, {
        open: { windowId: 1, tabId: 7, reused: false },
        screenshot: { error: "browser_timeout", detail: "screenshot capture hung" },
        offScreenScreenshot: frame,
      }),
      visibilityHelper: helper,
      ownerTakeover: true,
    });
    const calls = () =>
      NodeFS.readFileSync(NodePath.join(stateDir, "calls"), "utf8").split("\n").filter(Boolean);
    const seat = { seat: "seat-one", site: "stripe" };
    try {
      await manager.open("company-a", SITE);
      expect(calls()).toEqual(["open"]);
      expect(await manager.page("company-a", "screenshot", seat)).toEqual(frame);
      expect(calls()).toEqual(["open", "offScreenScreenshot"]);
      NodeFS.writeFileSync(result, JSON.stringify({ all: 2, onScreen: 1 }));
      await manager.open("company-a", SITE);
      expect(calls().at(-1)).toBe("open");
      await manager.openOwnerPreview("company-a", "https://example.test/preview");
      expect(calls().slice(-2)).toEqual(["open", "moveOwnerPreview"]);
    } finally {
      await manager.shutdown();
    }
  }, 30_000);

  for (const honourQuit of [true, false])
    it(`shutdown ${honourQuit ? "closes the windows so Chromium exits the normal way" : "falls back to TERM when the quit doesn't end the browser"}`, async () => {
      const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-browser-manager-"));
      temporary.push(stateDir);
      const manager = new AgentBrowserManager({
        stateDir,
        executable: fakeBrowser(stateDir, honourQuit),
      });
      await manager.open("company-a", {
        seat: "seat-one",
        site: "stripe",
        title: "Seat · stripe",
        url: "https://site.example.test/",
        allow: [],
      });
      await manager.shutdown();
      expect(NodeFS.readFileSync(NodePath.join(stateDir, "stopped-by"), "utf8")).toBe(
        honourQuit ? "quit" : "term",
      );
    }, 30_000);

  const SITE = {
    seat: "seat-one",
    site: "stripe",
    title: "Seat · stripe",
    url: "https://site.example.test/",
    allow: [],
  };
  for (const staleLaunches of [1, 2])
    it(
      staleLaunches === 1
        ? "clears the service worker store and relaunches once when an older extension worker answers"
        : "refuses with extension_stale when the older worker is still there after the relaunch",
      async () => {
        const stateDir = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "agent-browser-manager-"),
        );
        temporary.push(stateDir);
        const workers = NodePath.join(
          companyProfileDir(stateDir, "company-a"),
          "Default",
          "Service Worker",
        );
        NodeFS.mkdirSync(workers, { recursive: true });
        const manager = new AgentBrowserManager({
          stateDir,
          executable: fakeBrowser(stateDir, true, staleLaunches),
        });
        const opened = manager.open("company-a", SITE);
        if (staleLaunches === 1) await opened;
        else expect(await code(opened)).toBe("extension_stale");
        expect(manager.staleRelaunches).toBe(1);
        expect(
          manager
            .takeLaunches()
            .map(({ clearedStaleWorker, stale }) => ({ clearedStaleWorker, stale })),
        ).toEqual([{ clearedStaleWorker: true, stale: staleLaunches === 2 }]);
        expect(NodeFS.existsSync(workers)).toBe(false);
        expect(NodeFS.readFileSync(NodePath.join(stateDir, "launches"), "utf8")).toBe("2");
        await manager.shutdown();
      },
      30_000,
    );

  it("feeds the Browser page origin, path and event kinds only, and no picture when the mask fails", async () => {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-browser-manager-"));
    temporary.push(stateDir);
    const tabs = [
      {
        seat: "seat-one",
        site: "stripe",
        openedAt: 1_000,
        title: "Secret page title",
        tabs: [
          {
            tabId: 1,
            origin: "https://site.example.test",
            path: "/a?token=secret#frag",
            active: true,
          },
        ],
        events: [
          { at: 2_000, kind: "origin_blocked", detail: "https://blocked.example.test" },
          { at: 2_001, kind: "origin_blocked", detail: "page words" },
          { at: 2_002, kind: "page_text", detail: "secret page words" },
          { at: 2_003, kind: "popup_as_tab", detail: "secret" },
          { at: 2_004, kind: "click_refused", detail: "target_covered:span:button" },
          { at: 2_005, kind: "click_refused", detail: "secret page words" },
        ],
        value: "secret field value",
      },
      { seat: "seat-two", site: "docs", tabs: [{ tabId: 2, origin: "javascript:alert(1)" }] },
    ];
    const manager = new AgentBrowserManager({
      stateDir,
      executable: fakeBrowser(stateDir, true, 0, {
        tabs,
        thumbnail: { error: "page_changed" },
        close: { closedTabs: 1 },
      }),
    });
    expect(await manager.feed("company-a", { thumbnails: "small" })).toEqual({
      sites: [],
      closedToday: { tabs: 0, keysSaved: 0 },
    });
    await manager.open("company-a", SITE);
    manager.note("company-a", "seat-one", "stripe", "fill_done", "password");
    manager.note("company-a", "seat-one", "stripe", "key_saved", "/company/a/key");
    manager.note("company-a", "seat-one", "stripe", "mail_copy_revoke_unconfirmed");
    manager.note("company-a", "seat-one", "stripe", "mail_lookup_bug", "TypeError seatTools.ts:1:2");
    manager.note("company-a", "seat-one", "stripe", "page_text", "secret");
    await manager.page("company-a", "where", { seat: "seat-one", site: "stripe" });

    const feed = await manager.feed("company-a", { thumbnails: "small" });
    const [one, two] = feed.sites;
    expect(one).toMatchObject({
      seat: "seat-one",
      site: "stripe",
      origin: "https://site.example.test",
      path: "/a",
      tabs: 1,
      state: "working",
      openedAt: 1_000,
      thumbnail: null,
      view: "unavailable",
    });
    expect(one!.events.map(({ kind, detail }) => [kind, detail])).toEqual([
      ["origin_blocked", "https://blocked.example.test"],
      ["popup_as_tab", undefined],
      ["click_refused", "target_covered:span:button"],
      ["opened", undefined],
      ["fill_done", "password"],
      ["key_saved", "/company/a/key"],
      ["mail_copy_revoke_unconfirmed", undefined],
      ["mail_lookup_bug", "TypeError seatTools.ts:1:2"],
    ]);
    expect(two).toMatchObject({ seat: "seat-two", origin: null, path: null, events: [] });
    expect(feed.closedToday).toEqual({ tabs: 0, keysSaved: 1 });
    expect(JSON.stringify(feed)).not.toMatch(/secret|token|frag|title|value|javascript/i);

    // Within the few seconds, no second capture; with none, none at all.
    await manager.feed("company-a", { thumbnails: "small" });
    expect((await manager.feed("company-a", { thumbnails: "none" })).sites[0]?.view).toBe("off");
    const calls = NodeFS.readFileSync(NodePath.join(stateDir, "calls"), "utf8").split("\n");
    expect(calls.filter((cmd) => cmd === "thumbnail")).toHaveLength(2);

    await manager.close("company-a", { seat: "seat-one", site: "stripe" });
    expect((await manager.feed("company-a", { thumbnails: "none" })).closedToday.tabs).toBe(1);
    await manager.shutdown();
  }, 30_000);

  it("keeps a file of open tabs per seat, counts only, for an updater to wait on", async () => {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-browser-open-tabs-"));
    temporary.push(stateDir);
    const record = () =>
      JSON.parse(NodeFS.readFileSync(NodePath.join(stateDir, OPEN_TABS_FILE), "utf8")) as {
        updatedAt: number;
        seats: Record<string, number>;
      };
    const reported = (sites: unknown) =>
      NodeFS.writeFileSync(NodePath.join(stateDir, "tabs.json"), JSON.stringify(sites));
    // Counts from an earlier server are emptied before this server owns any tabs.
    NodeFS.writeFileSync(
      NodePath.join(stateDir, OPEN_TABS_FILE),
      JSON.stringify({ updatedAt: 1, seats: { "old-seat": 3 } }),
    );
    const before = Date.now();
    const manager = new AgentBrowserManager({
      stateDir,
      executable: fakeBrowser(stateDir, true, 0, { close: { closedTabs: 1 } }),
    });
    expect(record().seats).toEqual({});
    expect(record().updatedAt).toBeGreaterThanOrEqual(before);
    try {
      reported([
        {
          seat: "seat-one",
          site: "stripe",
          title: "Secret page title",
          tabs: [{ tabId: 1, origin: "https://site.example.test", path: "/qr?token=secret" }],
        },
        { seat: "seat-one", site: "docs", tabs: [{ tabId: 2 }, { tabId: 3 }] },
        { seat: "seat-two", site: "docs", tabs: [] },
      ]);
      await manager.open("company-a", SITE);
      await manager.recordOpenTabs();
      expect(record().seats).toEqual({ "seat-one": 3 });
      expect(NodeFS.readFileSync(NodePath.join(stateDir, OPEN_TABS_FILE), "utf8")).not.toMatch(
        /secret|token|title|example|stripe|docs|qr/i,
      );
      // A browser that doesn't answer keeps its last counts rather than reading as none.
      reported({ error: "browser_busy" });
      await manager.recordOpenTabs();
      expect(record().seats).toEqual({ "seat-one": 3 });
      reported([{ seat: "seat-one", site: "stripe", tabs: [{ tabId: 1 }] }]);
      await manager.recordOpenTabs();
      expect(record().seats).toEqual({ "seat-one": 1 });
      reported([]);
      await manager.close("company-a", { seat: "seat-one", site: "stripe" });
      await manager.recordOpenTabs();
      expect(record().seats).toEqual({});
      reported([{ seat: "seat-two", site: "docs", tabs: [{ tabId: 4 }] }]);
      await manager.recordOpenTabs();
      expect(record().seats).toEqual({ "seat-two": 1 });
    } finally {
      await manager.shutdown();
    }
    // Quitting closes every tab.
    expect(record().seats).toEqual({});
  }, 30_000);

  it("230 waits for empty reports and relaunches once after the worker quits", async () => {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-browser-idle-"));
    temporary.push(stateDir);
    const marker = NodePath.join(stateDir, "stopped-by");
    const tabs = NodePath.join(stateDir, "tabs.json");
    const manager = new AgentBrowserManager({
      stateDir,
      executable: fakeBrowser(stateDir, true),
    });
    const now = vi.spyOn(Date, "now");
    try {
      await manager.open("company-a", SITE);
      await manager.recordOpenTabs();

      now.mockReturnValue(1_000);
      NodeFS.writeFileSync(tabs, "[]");
      await manager.recordOpenTabs();
      expect(NodeFS.existsSync(marker)).toBe(false);

      now.mockReturnValue(31_000);
      NodeFS.writeFileSync(tabs, JSON.stringify([{ seat: SITE.seat, site: SITE.site, tabs: [{ tabId: 1 }] }]));
      await manager.recordOpenTabs();
      expect(NodeFS.existsSync(marker)).toBe(false);

      NodeFS.writeFileSync(tabs, "[]");
      await manager.recordOpenTabs();
      now.mockReturnValue(62_000);
      await manager.recordOpenTabs();
      expect(NodeFS.existsSync(marker), "the empty browser should have quit").toBe(true);
      expect(NodeFS.readFileSync(marker, "utf8")).toBe("quitIfIdle");

      await Promise.all([manager.open("company-a", SITE), manager.open("company-a", SITE)]);
      expect(NodeFS.readFileSync(NodePath.join(stateDir, "launches"), "utf8")).toBe("2");
    } finally {
      now.mockRestore();
      await manager.shutdown();
    }
  }, 30_000);

  const zeroWindows = '{"all":1,"onScreen":0,"excludingPlaceholder":0}';
  const lifecycleCases = [
    { label: "zero", output: zeroWindows, terminated: true },
    { label: "one", output: '{"all":1,"onScreen":0,"excludingPlaceholder":1}', terminated: false },
    { label: "helper error", output: null, terminated: false },
    { label: "timeout", output: null, timeout: true, terminated: false },
    { label: "bad output", output: "invalid", terminated: false },
    { label: "old helper", output: '{"all":1,"onScreen":0}', terminated: false },
    { label: "page renderer", output: zeroWindows, terminated: false, renderer: "page" },
    { label: "extension renderer", output: zeroWindows, terminated: true, renderer: "extension" },
    { label: "process-list error", output: zeroWindows, terminated: false, psError: true },
  ] as const;

  describe.each(["idle", "disconnected", "startup"] as const)("macOS %s", (path) => {
    it.each(lifecycleCases)("230 native lifecycle: $label", async (entry) => {
      const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-browser-windowless-"));
      temporary.push(stateDir);
      const marker = NodePath.join(stateDir, "stopped-by");
      const helper = NodePath.join(stateDir, "window-helper");
      NodeFS.writeFileSync(helper, `#!${process.execPath}\n${"timeout" in entry ? "setInterval(() => {}, 1000);" : entry.output === null
        ? "process.exit(1);"
        : `process.stdout.write(${JSON.stringify(entry.output)});`}\n`, { mode: 0o755 });
      const executable = fakeBrowser(stateDir, false, 0, { tabs: [], quitIfIdle: "windowless" },
        "renderer" in entry ? entry.renderer : "none");
      const ps = vi.mocked(NodeChildProcess.execFileSync);
      const originalPs = ps.getMockImplementation()!;
      ps.mockImplementation((file, args, options) => {
        if (file === "/bin/ps" && args?.includes("pid=,ppid=,command=") && "psError" in entry)
          throw new Error("synthetic process-list error");
        const output = originalPs(file, args, options);
        // On Boat the executable is a Node shebang script, unlike the macOS binary.
        if (file === "/bin/ps" && args?.includes("command=") && typeof output === "string")
          return output.replace(`${process.execPath} ${executable} `, `${executable} `);
        return output;
      });
      const first = new AgentBrowserManager({
        stateDir, executable, platform: path === "startup" ? "linux" : "darwin", visibilityHelper: helper,
      });
      let successor: AgentBrowserManager | undefined;
      const now = vi.spyOn(Date, "now");
      try {
        now.mockReturnValue(1_000);
        await first.open("company-a", SITE);
        await first.recordOpenTabs();
        expect(NodeFS.existsSync(marker)).toBe(false);
        if (path === "idle") {
          now.mockReturnValue(32_000);
          await first.recordOpenTabs();
        } else {
          const tabs = NodePath.join(stateDir, "tabs.json");
          NodeFS.writeFileSync(tabs, '"disconnect"');
          await first.recordOpenTabs();
          if (path === "startup") {
            successor = new AgentBrowserManager({ stateDir, executable, platform: "darwin", visibilityHelper: helper });
            if (entry.terminated) {
              await vi.waitFor(() => {
                expect(NodeFS.existsSync(marker), "startup did not terminate a verified windowless browser").toBe(true);
              }, { timeout: 1_500 });
            } else {
              await new Promise<void>((resolve) => setTimeout(resolve, 500));
              expect(await code(successor.open("company-a", SITE))).toBe("browser_unavailable");
            }
          }
          if (path === "disconnected" && !entry.terminated) {
            expect(await code(first.open("company-a", SITE))).toBe("browser_unavailable");
          }
          NodeFS.unlinkSync(tabs);
        }
        expect(NodeFS.existsSync(marker), `${path}: native count and process list must both permit TERM`).toBe(entry.terminated);
        if (entry.terminated) {
          expect(NodeFS.readFileSync(marker, "utf8")).toBe("term");
          await vi.waitFor(async () => {
            expect(await code((successor ?? first).open("company-a", SITE))).toBe("resolved");
          }, { timeout: 1_500 });
          expect(NodeFS.readFileSync(NodePath.join(stateDir, "launches"), "utf8")).toBe("2");
        }
      } finally {
        now.mockRestore();
        await successor?.shutdown();
        await first.shutdown();
        ps.mockImplementation(originalPs);
      }
    }, 15_000);
  });

  it.each(["ready", "late window", "late renderer", "lost reply"] as const)(
    "230 startup probe reclaims a leftover with %s",
    async (scenario) => {
      const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-browser-startup-retry-"));
      temporary.push(stateDir);
      const profile = companyProfileDir(stateDir, "company-a");
      const count = NodePath.join(profile, "native-count");
      const observations = NodePath.join(stateDir, "observed-counts");
      const marker = NodePath.join(stateDir, "stopped-by");
      const helper = NodePath.join(stateDir, "window-helper");
      NodeFS.writeFileSync(
        helper,
        `#!${process.execPath}
const fs = require("node:fs");
const count = Number(fs.readFileSync(${JSON.stringify(count)}, "utf8"));
fs.appendFileSync(${JSON.stringify(observations)}, String(count));
process.stdout.write(JSON.stringify({ all: count, onScreen: count, excludingPlaceholder: count }));
`,
        { mode: 0o755 },
      );
      const executable = fakeBrowser(
        stateDir,
        false,
        0,
        {},
        scenario === "late renderer" ? "page" : "none",
        scenario,
      );
      const ps = vi.mocked(NodeChildProcess.execFileSync);
      const originalPs = ps.getMockImplementation()!;
      let rendererPid: number | undefined;
      let rendererSeen = false;
      ps.mockImplementation((file, args, options) => {
        const output = originalPs(file, args, options);
        if (file !== "/bin/ps" || typeof output !== "string") return output;
        if (rendererPid && args?.includes("pid=,ppid=,command=")) {
          rendererSeen ||= output.split("\n").some((row) =>
            row.trimStart().startsWith(`${rendererPid} `) && row.includes("--type=renderer"),
          );
        }
        return args?.includes("command=")
          ? output.replace(`${process.execPath} ${executable} `, `${executable} `)
          : output;
      });
      const first = new AgentBrowserManager({ stateDir, executable, platform: "linux" });
      let successor: AgentBrowserManager | undefined;
      try {
        await first.open("company-a", SITE);
        NodeFS.writeFileSync(count, "1");
        if (scenario === "late renderer") {
          rendererPid = Number(NodeFS.readFileSync(NodePath.join(profile, "renderer-pid"), "utf8"));
        }
        // The old server is gone but its browser still owns the profile and can reconnect.
        const orphan = await first["instances"].get("company-a")!;
        await orphan.server.close();
        successor = new AgentBrowserManager({ stateDir, executable, platform: "darwin", visibilityHelper: helper });
        await vi.waitFor(() => {
          expect(NodeFS.existsSync(NodePath.join(profile, "startup-probed"))).toBe(true);
        }, { timeout: 2_000 });
        if (scenario !== "ready") {
          if (scenario === "late window") {
            await vi.waitFor(() => {
              expect(NodeFS.readFileSync(observations, "utf8")).toBe("11");
            });
          }
          if (rendererPid !== undefined) {
            const pid = rendererPid;
            await vi.waitFor(() => expect(rendererSeen).toBe(true));
            process.kill(pid, "SIGTERM");
            await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
          }
          expect(NodeFS.existsSync(marker)).toBe(false);
          NodeFS.writeFileSync(count, "0");
        }
        await vi.waitFor(async () => {
          if (scenario !== "ready") await successor?.recordOpenTabs();
          expect(NodeFS.existsSync(marker), "startup did not reclaim after the native gate cleared").toBe(true);
        }, { timeout: 2_000 });
        expect(NodeFS.readFileSync(marker, "utf8")).toBe("term");
        await orphan.exited;
        await successor.open("company-a", SITE);
        expect(NodeFS.readFileSync(NodePath.join(stateDir, "launches"), "utf8")).toBe("2");
      } finally {
        await successor?.shutdown();
        if (!NodeFS.existsSync(marker)) {
          // A failed regression leaves the original browser disconnected.
          const orphan = await first["instances"].get("company-a");
          orphan?.child.kill("SIGTERM");
        }
        await first.shutdown();
        ps.mockImplementation(originalPs);
      }
    },
    15_000,
  );

  it.each([false, { error: "unknown_command" }])("keeps a connected browser when idle quit is refused (%j)", async (answer) => {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-browser-idle-refused-"));
    temporary.push(stateDir);
    const helper = NodePath.join(stateDir, "window-helper");
    NodeFS.writeFileSync(helper, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(zeroWindows)});\n`, { mode: 0o755 });
    const manager = new AgentBrowserManager({
      stateDir, platform: "darwin", visibilityHelper: helper,
      executable: fakeBrowser(stateDir, false, 0, { tabs: [], quitIfIdle: answer }, "none"),
    });
    const now = vi.spyOn(Date, "now");
    try {
      now.mockReturnValue(1_000);
      await manager.open("company-a", SITE);
      await manager.recordOpenTabs();
      now.mockReturnValue(32_000);
      await manager.recordOpenTabs();
      expect(NodeFS.existsSync(NodePath.join(stateDir, "stopped-by"))).toBe(false);
    } finally {
      now.mockRestore();
      await manager.shutdown();
    }
  });

  it("takes a thumbnail only as a JPEG the extension says was on screen", async () => {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-browser-manager-"));
    temporary.push(stateDir);
    const manager = new AgentBrowserManager({
      stateDir,
      executable: fakeBrowser(stateDir, true, 0, {
        tabs: [{ seat: "seat-one", site: "stripe", tabs: [{ tabId: 1 }] }],
        thumbnail: { shown: true, data: "iVBORw0KGgo=", width: 320, height: 200 },
      }),
    });
    await manager.open("company-a", SITE);
    const feed = await manager.feed("company-a", { thumbnails: "large" });
    expect(feed.sites[0]).toMatchObject({ thumbnail: null, view: "unavailable", state: "idle" });
    await manager.shutdown();
  }, 30_000);
});
