// Loads the real extension in Chromium and drives the real handlers
// inside frames nested in an allowed cross-origin frame. Top A allows B; B holds
// E (allowed, a stand-in for a challenge provider's drag puzzle inside bsky.social),
// D (not allowed), two provider-shaped siblings H1 and H2 that load one URL apart
// from the fragment (H2 rewrites its hash after load, as hCaptcha's challenge does),
// a third sibling X on an unlisted origin, a 250-option native <select> and two text
// fields. Top A also holds C, not allowed, with its own <select>.
// Head: drags in E and H2 land, a click in H2 lands, the select in B picks its option
// by label and Tab moves focus inside B; D, X and C stay refused.
// A select in allowed F whose page moves focus to the top on click is refused with
// value-free detail naming the route level and the top's active tag.
// Before the fix: the same, except that F's refusal carries no detail.
// Usage: node scripts/check-nested-frame-drag.mjs <chromium> <expect: head|base>
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

const { spawn } = NodeChildProcess;
const { cpSync, mkdtempSync, readFileSync, appendFileSync, existsSync, rmSync } = NodeFS;
const { join, dirname } = NodePath;

const [browser, expect = "head"] = NodeProcess.argv.slice(2);
const root = join(dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(NodeOS.tmpdir(), "nested-drag-"));
const ext = join(scratch, "ext");
cpSync(join(root, "apps/server/src/agentBrowser/extension"), ext, { recursive: true });
appendFileSync(join(ext, "bg.js"), "\nglobalThis.__nested = { handlers, setReady: (fn) => { readySite = fn; siteTab = fn; } };\n");

const serve = (html) =>
  new Promise((resolve) => {
    const server = NodeHttp.createServer((_, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html());
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
// A drop is counted on the body, which every script world can read: a press on the
// source followed by a release on the target.
const puzzle = (label, bg) => `<!doctype html><body style="margin:0;background:${bg}" data-drops="0">
<div id="source" style="position:absolute;left:0;top:0;width:60px;height:60px;background:#202020;user-select:none">${label}</div>
<div id="target" style="position:absolute;left:120px;top:0;width:60px;height:60px;background:#808080"></div>
<script>
let held = false;
source.addEventListener("mousedown", () => { held = true; });
target.addEventListener("mouseup", () => { if (held) document.body.dataset.drops = String(+document.body.dataset.drops + 1); });
addEventListener("mouseup", () => { held = false; });
</script></body>`;
const e = await serve(() => puzzle("E", "#00c8c8"));
const d = await serve(() => puzzle("D", "#c8c800"));
// Provider-shaped: one page for both siblings; clicks on the source are counted too, and
// the challenge sibling moves to a new hash after load so its URL no longer equals its src.
const h = await serve(() => puzzle("H", "#c800c8").replace("</script>", `source.addEventListener("click", () => { document.body.dataset.clicks = String(+(document.body.dataset.clicks || 0) + 1); });
if (location.hash === "#frame=challenge") setTimeout(() => location.replace("#frame=challenge&id=7"), 100);
</script>`));
const x = await serve(() => puzzle("X", "#c86400").replace("</script>", `source.addEventListener("click", () => { document.body.dataset.clicks = String(+(document.body.dataset.clicks || 0) + 1); });</script>`));
const countries = Array.from({ length: 250 }, (_, i) => `<option>Country ${i}</option>`).join("");
const b = await serve(() => `<!doctype html><body style="margin:0;background:#00c800">
<iframe id="e" src="http://127.0.0.1:${e.port}/" style="position:absolute;left:20px;top:20px;width:200px;height:100px;border:0"></iframe>
<iframe id="d" src="http://127.0.0.1:${d.port}/" style="position:absolute;left:20px;top:150px;width:200px;height:100px;border:0"></iframe>
<iframe id="h1" src="http://127.0.0.1:${h.port}/hcaptcha.html#frame=checkbox" style="position:absolute;left:260px;top:20px;width:200px;height:100px;border:0"></iframe>
<iframe id="h2" src="http://127.0.0.1:${h.port}/hcaptcha.html#frame=challenge" style="position:absolute;left:260px;top:150px;width:200px;height:100px;border:0"></iframe>
<iframe id="x" src="http://127.0.0.1:${x.port}/hcaptcha.html#frame=challenge" style="position:absolute;left:260px;top:280px;width:200px;height:100px;border:0"></iframe>
<select id="country" style="position:absolute;left:20px;top:300px;width:180px;height:24px">${countries}</select>
<input id="name" style="position:absolute;left:20px;top:340px;width:180px;height:24px">
<input id="other" style="position:absolute;left:20px;top:380px;width:180px;height:24px"></body>`);
const c = await serve(() => `<!doctype html><body style="margin:0;background:#c8c8c8"><select id="country" style="position:absolute;left:10px;top:10px;width:160px;height:24px">${countries}</select></body>`);
// F (allowed) asks the top page to take focus the moment its select gains it, so the
// top frame no longer shows focus in F after the click (focus refusal detail).
const f = await serve(() => `<!doctype html><body style="margin:0;background:#c8c8ff"><select id="country" style="position:absolute;left:10px;top:10px;width:160px;height:24px">${countries}</select>
<script>document.getElementById("country").addEventListener("focus", () => parent.postMessage("steal", "*"));</script></body>`);
const top = await serve(() => `<!doctype html><body style="margin:0;background:#ffffff">
<input id="trap" style="position:absolute;left:600px;top:400px;width:100px;height:24px">
<script>addEventListener("message", (event) => { if (event.data === "steal") document.getElementById("trap").focus(); });</script>
<iframe id="b" src="http://127.0.0.1:${b.port}/" style="position:absolute;left:40px;top:40px;width:500px;height:440px;border:0"></iframe>
<iframe id="c" src="http://127.0.0.1:${c.port}/" style="position:absolute;left:600px;top:40px;width:200px;height:100px;border:0"></iframe>
<iframe id="f" src="http://127.0.0.1:${f.port}/" style="position:absolute;left:600px;top:200px;width:200px;height:100px;border:0"></iframe></body>`);
const servers = [top, b, e, d, h, x, c, f];
const allow = [top.port, b.port, e.port, h.port, f.port].map((port) => `^http://127\\.0\\.0\\.1:${port}([/?#]|$)`);

const profile = join(scratch, "profile");
const chrome = spawn(browser, [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run",
  `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--window-size=1000,900",
  `--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--enable-unsafe-extension-debugging",
  `http://127.0.0.1:${top.port}/`,
], { stdio: ["ignore", "ignore", "pipe"] });
const done = (code, message) => {
  console.log(message);
  chrome.kill("SIGKILL");
  for (const { server } of servers) server.close();
  rmSync(scratch, { recursive: true, force: true });
  NodeProcess.exit(code);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let step = "start";
setTimeout(() => done(2, `FAIL timed out at step ${step}`), 120_000).unref();
try {
  const portFile = join(profile, "DevToolsActivePort");
  for (let i = 0; i < 100 && !existsSync(portFile); i += 1) await sleep(100);
  const [port, path] = readFileSync(portFile, "utf8").trim().split("\n");
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const waiting = new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      waiting.set(n, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
      ws.send(JSON.stringify({ id: n, method, params, sessionId }));
    });
  let worker;
  for (let i = 0; i < 100 && !worker; i += 1) {
    const { targetInfos } = await send("Target.getTargets");
    worker = targetInfos.find((t) => t.type === "service_worker" && t.url.endsWith("/bg.js"));
    if (!worker) await sleep(100);
  }
  if (!worker) done(2, "FAIL no extension service worker");
  const { sessionId } = await send("Target.attachToTarget", { targetId: worker.targetId, flatten: true });
  await sleep(1500);
  step = "allow rule";
  const evaluate = async (body) => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression: `(async () => {
      const [tab] = await chrome.tabs.query({ url: "http://127.0.0.1:${top.port}/*" });
      ${body}
    })()` }, sessionId);
    if (exceptionDetails) done(2, `FAIL ${step} threw: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    return result.value;
  };
  // The extension blocks pages a seat has not opened; allow the fixture origins, then reload.
  await evaluate(`await chrome.declarativeNetRequest.updateSessionRules({ addRules: [{ id: 9001, priority: 9,
      action: { type: "allow" }, condition: { regexFilter: "^http://127\\\\.0\\\\.0\\\\.1:", resourceTypes: ["main_frame", "sub_frame"] } }] });
    void chrome.tabs.reload(tab.id); return true;`);
  await sleep(2500);
  step = "drag";
  const run = (call) => evaluate(`
    const allow = ${JSON.stringify(allow)};
    globalThis.__nested.setReady(async () => ({ tab: await chrome.tabs.get(tab.id), entry: { allow, tabIds: [tab.id] } }));
    const code = (error) => (/^[a-z_]{1,40}$/.test(String(error?.message)) ? error.message : "other:" + String(error?.message).slice(0, 80));
    // Only fixed words and counts ever go in a detail; print it only in that shape.
    const detail = (error) => (/^[a-z_]+=[a-z_]+ candidates=[0-9]+$/.test(String(error?.detail)) || /^focus=[a-z]+( [a-z_]+=[a-z0-9-]+)*$/.test(String(error?.detail)) ? error.detail : undefined);
    try {
      const r = await globalThis.__nested.handlers.${call}, (fn) => fn());
      return { done: true, result: Object.keys(r ?? {}).sort().join(",") };
    } catch (error) { return { refused: code(error), detail: detail(error) }; }`);
  const drag = (x, y, toX, toY) => run(`drag({ seat: "s", site: "x", x: ${x}, y: ${y}, toX: ${toX}, toY: ${toY} }`);
  const click = (x, y) => run(`click({ seat: "s", site: "x", x: ${x}, y: ${y}, button: "left" }`);
  const steps = {};
  await sleep(500);
  steps.frames = await evaluate(`return (await chrome.webNavigation.getAllFrames({ tabId: tab.id })).map((f) => [f.frameId, f.parentFrameId, f.url.replace(/\\d+/g, "#")]);`);
  // Source centre (30,30) to target centre (150,30) in each inner frame; top = 40 + frame left/top + local.
  steps.e = await drag(40 + 20 + 30, 40 + 20 + 30, 40 + 20 + 150, 40 + 20 + 30);
  steps.d = await drag(40 + 20 + 30, 40 + 150 + 30, 40 + 20 + 150, 40 + 150 + 30);
  steps.h2Drag = await drag(40 + 260 + 30, 40 + 150 + 30, 40 + 260 + 150, 40 + 150 + 30);
  steps.h2Click = await click(40 + 260 + 30, 40 + 150 + 30);
  steps.xDrag = await drag(40 + 260 + 30, 40 + 280 + 30, 40 + 260 + 150, 40 + 280 + 30);
  steps.xClick = await click(40 + 260 + 30, 40 + 280 + 30);
  step = "select";
  steps.select = await run(`select({ seat: "s", site: "x", x: ${40 + 20 + 90}, y: ${40 + 300 + 12}, option: "Country 180" }`);
  steps.cSelect = await run(`select({ seat: "s", site: "x", x: ${600 + 10 + 80}, y: ${40 + 10 + 12}, option: "Country 180" }`);
  step = "key";
  steps.nameClick = await click(40 + 20 + 90, 40 + 340 + 12);
  steps.key = await run(`key({ seat: "s", site: "x", key: "Tab", shift: false }`);
  // Read B's focus now: the steal step below moves focus out of B.
  steps.bFocus = await evaluate(`
    const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
    const [b] = frames.filter((f) => f.url.startsWith("http://127.0.0.1:${b.port}/")).map((f) => f.frameId);
    return (await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [b] }, func: () => document.activeElement?.id ?? "" }))[0]?.result;`);
  // Last: a refusal after the click holds the tab, so nothing may follow it.
  step = "steal";
  steps.steal = await run(`select({ seat: "s", site: "x", x: ${600 + 10 + 80}, y: ${200 + 10 + 12}, option: "Country 180" }`);
  step = "read";
  steps.read = await evaluate(`
    const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
    const ids = (port) => frames.filter((f) => f.url.startsWith("http://127.0.0.1:" + port + "/")).map((f) => f.frameId);
    const read = async (frameId, func) => (await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [frameId] }, func }))[0]?.result;
    const drops = () => document.body.dataset.drops;
    const clicks = () => document.body.dataset.clicks ?? "0";
    const h = {};
    for (const id of ids(${h.port})) h[await read(id, () => location.hash)] = { drops: await read(id, drops), clicks: await read(id, clicks) };
    const [b] = ids(${b.port}), [c] = ids(${c.port}), [x] = ids(${x.port}), [f] = ids(${f.port});
    return {
      e: await read(ids(${e.port})[0], drops), d: await read(ids(${d.port})[0], drops), h,
      x: { drops: await read(x, drops), clicks: await read(x, clicks) },
      bCountry: await read(b, () => document.getElementById("country").selectedIndex),
      cCountry: await read(c, () => document.getElementById("country").selectedIndex),
      fCountry: await read(f, () => document.getElementById("country").selectedIndex),
    };`);
  console.log(JSON.stringify(steps));
  const r = steps.read;
  const h2 = r.h["#frame=challenge&id=7"] ?? {}, h1 = r.h["#frame=checkbox"] ?? {};
  const checks = {
    hashMoved: !!r.h["#frame=challenge&id=7"],
    dRefused: steps.d.refused === "drag_target_unavailable" && r.d === "0",
    xRefused: !!steps.xDrag.refused && !!steps.xClick.refused && r.x.drops === "0" && r.x.clicks === "0",
    cRefused: !!steps.cSelect.refused && r.cCountry === 0,
    h1Untouched: h1.drops === "0" && h1.clicks === "0",
  };
  // Base is 6d162e03, which already routes drag, select and key into allowed
  // frames; only the focus-refusal detail differs between head and base.
  Object.assign(checks, {
    eDragged: steps.e.done === true && r.e === "1",
    h2Dragged: steps.h2Drag.done === true && h2.drops === "1",
    h2Clicked: steps.h2Click.done === true && h2.clicks === "1",
    selected: steps.select.done === true && r.bCountry === 180,
    tabbed: steps.nameClick.done === true && steps.key.done === true && steps.bFocus === "other",
  });
  if (expect === "head") checks.stealDetailed = steps.steal.refused === "select_focus_changed" && /^focus=route level=0 state=none want=2 seen=none active=input$/.test(steps.steal.detail ?? "") && r.fCountry === 0;
  else checks.stealRefused = steps.steal.refused === "select_focus_changed" && steps.steal.detail === undefined && r.fCountry === 0;
  console.log(JSON.stringify(checks));
  const pass = Object.values(checks).every(Boolean);
  done(pass ? 0 : 1, `${pass ? "PASS" : "FAIL"} nested frame drag/click/select/key ${expect}`);
} catch (error) {
  done(2, `FAIL at step ${step}: ${error?.stack ?? error}`);
}
