// Loads the real extension in Chromium and clicks through the real click handler
// into frames nested inside an allowed cross-origin frame. Top A allows B and E; B holds
// E (allowed, the stand-in for a challenge provider such as hCaptcha inside bsky.social)
// and D (not allowed). Head: E's button is clicked; D is refused inside_frame. Base:
// both refused. Usage: node scripts/check-nested-frame-click.mjs <chromium> <expect: head|base>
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
const scratch = mkdtempSync(join(NodeOS.tmpdir(), "nested-click-"));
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
// Each click is counted on the body, which every script world can read.
const button = (label, bg) => `<!doctype html><body style="margin:0;background:${bg}" data-clicks="0">
<button id="hit" style="position:absolute;left:0;top:0;width:120px;height:60px;border:0" onclick="document.body.dataset.clicks=String(+document.body.dataset.clicks+1)">${label}</button></body>`;
const e = await serve(() => button("E", "#00c8c8"));
const d = await serve(() => button("D", "#c8c800"));
const b = await serve(() => `<!doctype html><body style="margin:0;background:#00c800">
<iframe id="e" src="http://127.0.0.1:${e.port}/" style="position:absolute;left:20px;top:20px;width:200px;height:100px;border:0"></iframe>
<iframe id="d" src="http://127.0.0.1:${d.port}/" style="position:absolute;left:20px;top:150px;width:200px;height:100px;border:0"></iframe></body>`);
const top = await serve(() => `<!doctype html><body style="margin:0;background:#ffffff">
<iframe id="b" src="http://127.0.0.1:${b.port}/" style="position:absolute;left:40px;top:40px;width:300px;height:300px;border:0"></iframe></body>`);
const servers = [top, b, e, d];
const allow = [top.port, b.port, e.port].map((port) => `^http://127\\.0\\.0\\.1:${port}([/?#]|$)`);

const profile = join(scratch, "profile");
const chrome = spawn(browser, [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run",
  `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--window-size=800,600",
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
  step = "click";
  const click = (x, y) => evaluate(`
    const allow = ${JSON.stringify(allow)};
    globalThis.__nested.setReady(async () => ({ tab: await chrome.tabs.get(tab.id), entry: { allow, tabIds: [tab.id] } }));
    const code = (error) => (/^[a-z_]{1,40}$/.test(String(error?.message)) ? error.message : "other:" + String(error?.message).slice(0, 80));
    try {
      const r = await globalThis.__nested.handlers.click({ seat: "s", site: "x", x: ${x}, y: ${y}, button: "left" }, (fn) => fn());
      return { clicked: r.clicked === true, target: String(r.target).slice(0, 40), dispatched: r.mapping?.dispatched ?? null };
    } catch (error) { return { refused: code(error) }; }`);
  const steps = {};
  steps.frames = await evaluate(`return (await chrome.webNavigation.getAllFrames({ tabId: tab.id })).map((f) => [f.frameId, f.parentFrameId, f.url.replace(/\\d+/g, "#")]);`);
  steps.e = await click(40 + 20 + 60, 40 + 20 + 30);
  steps.d = await click(40 + 20 + 60, 40 + 150 + 30);
  steps.counts = await evaluate(`
    const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
    const idOf = (port) => frames.find((f) => f.url.startsWith("http://127.0.0.1:" + port + "/"))?.frameId;
    const read = async (frameId) => (await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [frameId] }, func: () => document.body.dataset.clicks }))[0]?.result;
    return { e: await read(idOf(${e.port})), d: await read(idOf(${d.port})) };`);
  console.log(JSON.stringify(steps));
  const dRefused = steps.d.refused === "inside_frame" && steps.counts.d === "0";
  const pass = expect === "head"
    ? steps.e.clicked === true && steps.counts.e === "1" && dRefused
    : steps.e.refused === "inside_frame" && steps.counts.e === "0" && dRefused;
  done(pass ? 0 : 1, `${pass ? "PASS" : "FAIL"} nested frame click ${expect}`);
} catch (error) {
  done(2, `FAIL at step ${step}: ${error?.stack ?? error}`);
}
