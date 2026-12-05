// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalTimers:off globalDate:off - standalone Boat-only browser fixture.
// Boat-only loopback probe of the real manager and bundled extension.
import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as child from "node:child_process";
import { AgentBrowserManager } from "../src/agentBrowser/AgentBrowserManager.ts";

const executable = process.env.BOAT_CHROME;
if (!executable) throw new Error("BOAT_CHROME is required");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "browser-capture-probe-"));
let longRequestSeen: (() => void) | undefined;
const longRequest = new Promise<void>((resolve) => { longRequestSeen = resolve; });
let secondLongRequestSeen: (() => void) | undefined;
const secondLongRequest = new Promise<void>((resolve) => { secondLongRequestSeen = resolve; });
let longRequests = 0;
const visibilityState = path.join(root, "visibility");
const visibilityHelper = path.join(root, "visibility-helper");
fs.writeFileSync(visibilityHelper, `#!/bin/sh
cat "${visibilityState}"
`, { mode: 0o700 });
const setOffScreen = (offScreen: boolean) =>
  fs.writeFileSync(visibilityState, JSON.stringify({ all: 1, onScreen: offScreen ? 0 : 1 }));
setOffScreen(false);
let updateResponse: http.ServerResponse | undefined;
let sawUpdate = false;
let sawAnimationFrame = false;
const server = http.createServer((req, res) => {
  if (req.url === "/slow" || req.url === "/long") {
    if (req.url === "/long") {
      longRequests += 1;
      if (longRequests === 1) longRequestSeen?.();
      if (longRequests === 2) secondLongRequestSeen?.();
    }
    setTimeout(
      () => {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<title>slow</title><h1>ready</h1>");
      },
      req.url === "/long" ? 10000 : 4000,
    );
  } else if (req.url === "/offscreen") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<!doctype html><title>Offscreen fixture</title>
      <style>
        body { background: #2471a6 }
        input { position: fixed; left: 32px; top: 40px; width: 96px; height: 30px;
          background: #d32424; border: 0; padding: 0 }
      </style>
      <input type="password" value="fixture-value">
      <script>
        fetch("/capture-update").then(() => {
          document.body.style.background = "#24a650";
          void fetch("/capture-updated");
          requestAnimationFrame(() => void fetch("/capture-animation-frame"));
        });
      </script>`);
  } else if (req.url === "/capture-update") {
    updateResponse = res;
  } else if (req.url === "/capture-updated" || req.url === "/capture-animation-frame") {
    if (req.url === "/capture-updated") sawUpdate = true;
    else sawAnimationFrame = true;
    res.end();
  } else if (req.url === "/redirect") {
    res.writeHead(302, { Location: "/slow" });
    res.end();
  } else if (req.url === "/escape") {
    res.writeHead(302, { Location: `http://127.0.0.2:${port}/` });
    res.end();
  } else {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<title>ready</title><h1>ready</h1>");
  }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
const origin = `http://127.0.0.1:${port}`;
const allow = [`^http://127\\.0\\.0\\.1:${port}([/?#]|$)`];
const company = "fixture";
const seat = "seat";
let manager = new AgentBrowserManager({ stateDir: root, executable, visibilityHelper });
let sentinel: ReturnType<typeof child.spawn> | undefined;
async function probe(name: string, url: string) {
  await manager.open(company, { seat, site: name, title: name, url, allow });
  try {
    const result = await manager.page<{ width: number; height: number }>(company, "screenshot", {
      seat,
      site: name,
    });
    console.log(name, "screenshot", result.width, result.height);
  } catch (error) {
    console.log(name, "error", String(error));
    throw error;
  }
  await new Promise((resolve) => setTimeout(resolve, 5000));
  try {
    const result = await manager.page<{ width: number; height: number }>(company, "screenshot", {
      seat,
      site: name,
    });
    console.log(name, "loaded-screenshot", result.width, result.height);
  } catch (error) {
    console.log(name, "loaded-error", String(error));
    throw error;
  }
}
try {
  await probe("slow", `${origin}/slow`);
  await probe("redirect", `${origin}/redirect`);
  await manager.open(company, { seat, site: "restore", title: "restore", url: `${origin}/slow`, allow });
  const restored = await manager.page<{ written: number }>(company, "restoreStorage", {
    seat, site: "restore", origin, localStorage: [{ name: "fixture", value: "restored" }],
  });
  if (restored.written !== 1) throw new Error("local storage was not restored after navigation");
  await manager.open(company, { seat: "other", site: "ready", title: "other", url: `${origin}/`, allow });
  await manager.page(company, "where", { seat: "other", site: "ready" });
  await manager.open(company, { seat, site: "long", title: "long", url: `${origin}/long`, allow });
  await longRequest;
  let screenshotFinished = false;
  const longScreenshot = manager.page(company, "screenshot", { seat, site: "long" }).then(
    () => ({ code: "success", detail: undefined }),
    (error: { code?: string; detail?: string }) => ({ code: error.code ?? "", detail: error.detail }),
  ).finally(() => { screenshotFinished = true; });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const loadingFeedStarted = Date.now();
  await manager.feed(company, { thumbnails: "small", focus: { seat, site: "long" } });
  await manager.page(company, "where", { seat: "other", site: "ready" });
  if (Date.now() - loadingFeedStarted > 3000) throw new Error("loading thumbnail stalled");
  if (screenshotFinished) throw new Error("slow screenshot did not remain pending");
  const timeoutResult = await longScreenshot;
  if (timeoutResult.code !== "browser_timeout" || timeoutResult.detail !== "navigation hung")
    throw new Error(`expected navigation timeout, got ${timeoutResult.code}: ${timeoutResult.detail}`);
  console.log("slow navigation timeout confirmed");
  await manager.shutdown();
  manager = new AgentBrowserManager({ stateDir: root, executable, visibilityHelper });
  await probe("after-restart", `${origin}/`);
  const visibleFeed = await manager.feed(company, {
    thumbnails: "small",
    focus: { seat, site: "after-restart" },
  });
  if (visibleFeed.sites.find((item) => item.site === "after-restart")?.view !== "shown")
    throw new Error("visible thumbnail positive control failed");
  const windows = child
    .execFileSync("xdotool", ["search", "--name", "ready"], { encoding: "utf8" })
    .trim()
    .split("\n");
  const browserWindow = windows[0];
  if (windows.length !== 1 || !browserWindow)
    throw new Error(`expected one ready window, got ${windows.length}`);
  child.execFileSync("xdotool", ["windowminimize", browserWindow]);
  await new Promise((resolve) => setTimeout(resolve, 3500));
  const windowState = child.execFileSync("xwininfo", ["-id", browserWindow], { encoding: "utf8" });
  if (!windowState.includes("Map State: IsUnMapped")) throw new Error("window did not minimize");
  console.log("window minimized confirmed");
  sentinel = child.spawn("xterm", ["-title", "Capture focus sentinel"], { stdio: "ignore" });
  const sentinelId = child
    .execFileSync("xdotool", ["search", "--sync", "--name", "Capture focus sentinel"], {
      encoding: "utf8",
      timeout: 10000,
    })
    .trim()
    .split("\n")[0];
  if (!sentinelId) throw new Error("focus sentinel window was not found");
  let focusBefore = "";
  const focusDeadline = Date.now() + 10_000;
  while (Date.now() < focusDeadline) {
    try {
      child.execFileSync("xdotool", ["windowactivate", "--sync", sentinelId], { stdio: "ignore" });
      focusBefore = child.execFileSync("xdotool", ["getwindowfocus"], { encoding: "utf8" }).trim();
      if (focusBefore === sentinelId) break;
    } catch { /* Wait for the window manager to adopt the sentinel. */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (focusBefore !== sentinelId) throw new Error("focus sentinel did not receive focus");
  const focusSamples: string[] = [];
  const focusPoll = setInterval(() => {
    focusSamples.push(
      child.execFileSync("xdotool", ["getwindowfocus"], { encoding: "utf8" }).trim(),
    );
  }, 25);
  try {
    const thumbnailStarted = Date.now();
    const minimizedFeed = await manager.feed(company, {
      thumbnails: "small",
      focus: { seat, site: "after-restart" },
    });
    if (Date.now() - thumbnailStarted > 3000) throw new Error("minimized thumbnail stalled");
    const minimizedSite = minimizedFeed.sites.find((item) => item.site === "after-restart");
    if (minimizedSite?.view !== "unavailable" || minimizedSite.thumbnail !== null)
      throw new Error("minimized thumbnail was not refused");
    console.log("minimized thumbnail returned promptly");
    const started = Date.now();
    let code = "";
    try {
      await manager.page(company, "screenshot", { seat, site: "after-restart" });
    } catch (error) {
      code = (error as { code?: string }).code ?? "";
    }
    if (code !== "window_minimized")
      throw new Error(`expected window_minimized, got ${code || "success"}`);
    if (Date.now() - started > 3000) throw new Error("minimized refusal was not immediate");
    console.log("minimized refusal confirmed");
    const restoredState = child.execFileSync("xwininfo", ["-id", browserWindow], { encoding: "utf8" });
    if (!restoredState.includes("Map State: IsUnMapped"))
      throw new Error("window was not re-minimized");
    console.log("window re-minimized confirmed");
    const focusAfter = child
      .execFileSync("xdotool", ["getwindowfocus"], { encoding: "utf8" })
      .trim();
    if (focusAfter !== focusBefore) throw new Error("screenshot changed the focused window");
    if (focusSamples.some((id) => id !== sentinelId))
      throw new Error("focus left the sentinel during capture");
    console.log("focus unchanged");
    await manager.open(company, { seat, site: "minimized-loading", title: "loading", url: `${origin}/long`, allow });
    await secondLongRequest;
    // Opening the tab can map the window on X11; minimize it again before testing.
    child.execFileSync("xdotool", ["windowminimize", browserWindow]);
    const loadingState = child.execFileSync("xwininfo", ["-id", browserWindow], { encoding: "utf8" });
    if (!loadingState.includes("Map State: IsUnMapped"))
      throw new Error("loading window did not minimize");
    const loadingStart = Date.now();
    const loadingRefusal = await manager.page(company, "screenshot", { seat, site: "minimized-loading" }).then(
      () => "success", (error: { code?: string }) => error.code ?? "",
    );
    if (loadingRefusal !== "window_minimized" || Date.now() - loadingStart > 3000)
      throw new Error(`minimized loading refusal failed: ${loadingRefusal}`);
  } catch (error) {
    console.log("minimized error", String(error));
    throw error;
  } finally {
    clearInterval(focusPoll);
  }
  child.execFileSync("xdotool", ["windowmap", browserWindow]);
  child.execFileSync("xdotool", ["windowactivate", "--sync", browserWindow]);
  const mappedState = child.execFileSync("xwininfo", ["-id", browserWindow], { encoding: "utf8" });
  if (!mappedState.includes("Map State: IsViewable")) throw new Error("escape window not mapped");
  await manager.open(company, {
    seat,
    site: "escape",
    title: "escape",
    url: `${origin}/escape`,
    allow,
  });
  await new Promise((resolve) => setTimeout(resolve, 2000));
  let refusal = "";
  try {
    await manager.page(company, "screenshot", { seat, site: "escape" });
  } catch (error) {
    const actual = error as { code?: string; message?: string; detail?: string };
    refusal = actual.code ?? "";
    if (actual.message !== "tab_off_site" || actual.detail !== undefined)
      throw new Error("off-site refusal message or detail changed");
  }
  if (refusal !== "tab_off_site")
    throw new Error(`expected tab_off_site, got ${refusal || "success"}`);
  console.log("off-site redirect refused");
  const site = "offscreen";
  await manager.open(company, { seat, site, title: site, url: `${origin}/offscreen`, allow });
  type Shot = { data: string; masked: boolean; blank: boolean; width: number; height: number };
  const capture = () => manager.page<Shot>(company, "screenshot", { seat, site });
  const pixel = (shot: Shot, x: number, y: number) =>
    child.execFileSync("convert", ["png:-", "-crop", `1x1+${x}+${y}`, "+repage", "-depth", "8", "rgb:-"], {
      input: Buffer.from(shot.data, "base64"),
    }).toString("hex");
  const visible = await capture();
  if (pixel(visible, 10, 10) !== "2471a6" || pixel(visible, 45, 52) !== "000000")
    throw new Error("visible capture pixel control failed");
  if (!updateResponse) throw new Error("renderer did not request the fixture update");

  // Openbox switches to another virtual desktop and unmaps the browser.
  // Chromium's window stays on the first desktop without being minimized.
  child.execFileSync("xdotool", ["set_num_desktops", "2"]);
  child.execFileSync("xdotool", ["set_desktop_for_window", browserWindow, "0"]);
  child.execFileSync("xdotool", ["set_desktop_for_window", sentinelId, "1"]);
  child.execFileSync("xdotool", ["set_desktop", "1"]);
  child.execFileSync("xdotool", ["windowactivate", "--sync", sentinelId], { timeout: 5000 });
  const staysOffScreen = () => {
    const info = child.execFileSync("xwininfo", ["-id", browserWindow], { encoding: "utf8" });
    const state = child.execFileSync("xprop", ["-id", browserWindow, "_NET_WM_STATE"], { encoding: "utf8" });
    const desktop = child.execFileSync("xdotool", ["get_desktop_for_window", browserWindow], { encoding: "utf8" }).trim();
    const focus = child.execFileSync("xdotool", ["getwindowfocus"], { encoding: "utf8" }).trim();
    const viewable = info.includes("Map State: IsViewable");
    const minimized = state.includes("_NET_WM_STATE_HIDDEN");
    if (viewable || minimized || desktop !== "0" || focus !== sentinelId)
      throw new Error(`other-desktop assertion: viewable=${viewable} minimized=${minimized} originalDesktop=${desktop === "0"} sentinelFocused=${focus === sentinelId}`);
  };
  staysOffScreen();
  console.log("Openbox other desktop: browser unmapped without _NET_WM_STATE_HIDDEN, sentinel focused");
  updateResponse.end("update");
  for (let tries = 0; tries < 50; tries++) {
    if (sawUpdate) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!sawUpdate) throw new Error("off-screen renderer did not receive the update");
  // With no off-screen claim from the test helper, use the ordinary visible capture.
  const regular = await capture().then(
    (shot) => `returned an image (fresh pixels: ${pixel(shot, 10, 10) === "24a650"})`,
    (error: { code?: string; detail?: string }) => `${error.code}: ${error.detail ?? ""}`,
  );
  console.log(`captureVisibleTab on other desktop: ${regular}; page rAF fired: ${sawAnimationFrame}`);
  staysOffScreen();
  setOffScreen(true);
  const offscreenOpen = await manager.open(company, { seat, site, title: site, url: `${origin}/offscreen`, allow });
  staysOffScreen();
  const offscreen = await capture();
  staysOffScreen();
  if (offscreenOpen.windowId < 1 || (await manager.windows(company)).windows !== 1)
    throw new Error("expected one browser window");
  if (offscreen.width !== visible.width || offscreen.height !== visible.height)
    throw new Error("off-screen screenshot CSS dimensions changed");
  if (offscreen.blank || !offscreen.masked || pixel(offscreen, 10, 10) !== "24a650" ||
      pixel(offscreen, 45, 52) !== "000000")
    throw new Error("off-screen screenshot did not contain fresh page pixels and the password mask");
  console.log(`Off-screen capture PASS: fresh pixels, black password rectangle, ${offscreen.width}x${offscreen.height} CSS pixels, same window and focus`);

  // Close the last window through the window manager. Chromium stays running
  // under --keep-alive-for-test, like the macOS process can after its last close.
  child.execFileSync("wmctrl", ["-ic", `0x${Number(browserWindow).toString(16)}`]);
  const closeDeadline = Date.now() + 5000;
  while ((await manager.windows(company)).windows !== 0) {
    if (Date.now() >= closeDeadline) throw new Error("last Chromium window did not close");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  manager.takeLaunches();
  const reopened = await manager.open(company, {
    seat, site: "reopened", title: "reopened", url: `${origin}/`, allow,
  });
  const reopenedPage = await manager.page<{ url: string }>(company, "screenshot", {
    seat, site: "reopened",
  });
  if (reopened.reused || reopenedPage.url !== `${origin}/` ||
      (await manager.windows(company)).windows !== 1 || manager.takeLaunches().length !== 0) {
    throw new Error("windowless open did not restore one window in the running browser");
  }
  console.log("Windowless Chromium PASS: first open restored one window and reached the site in the same process");
} finally {
  sentinel?.kill();
  await manager.shutdown();
  server.close();
  server.closeAllConnections();
  fs.rmSync(root, { recursive: true, force: true });
}
