// Loads the real extension in Chromium and drives the real scroll handler over
// cross-origin frames. Top allows A, a tall form that scrolls inside its own frame
// (Apple's sign-up shape); C, on an origin the site does not allow, has the same form.
// Head: a wheel over A's form scrolls A, a wheel over C is refused
// scroll_target_unavailable and C stays put, and a wheel over the top page still
// scrolls the top. Before the fix: the wheel over A is refused scroll_target_unavailable.
// Usage: node scripts/check-frame-scroll.mjs <chromium> <expect: head|base>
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
const scratch = mkdtempSync(join(NodeOS.tmpdir(), "frame-scroll-"));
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
const rows = Array.from({ length: 40 }, (_, i) => `<div style="height:60px"><input id="f${i}" style="width:180px;height:24px"></div>`).join("");
const form = (bg) => `<!doctype html><body style="margin:0;background:${bg}"><form style="padding:10px">${rows}<input id="phone" type="tel" style="width:180px;height:24px"></form></body>`;
const a = await serve(() => form("#00c800"));
const c = await serve(() => form("#c8c8c8"));
const top = await serve(() => `<!doctype html><body style="margin:0;background:#ffffff;height:3000px">
<iframe id="a" src="http://127.0.0.1:${a.port}/" style="position:absolute;left:40px;top:40px;width:400px;height:300px;border:0"></iframe>
<iframe id="c" src="http://127.0.0.1:${c.port}/" style="position:absolute;left:500px;top:40px;width:400px;height:300px;border:0"></iframe>
<div id="plain" style="position:absolute;left:40px;top:400px;width:400px;height:200px;background:#eeeeee"></div></body>`);
const servers = [top, a, c];
const allow = [top.port, a.port].map((port) => `^http://127\\.0\\.0\\.1:${port}([/?#]|$)`);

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
setTimeout(() => done(2, `FAIL timed out at step ${step}`), 90_000).unref();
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
  step = "scroll";
  const run = (call) => evaluate(`
    const allow = ${JSON.stringify(allow)};
    globalThis.__nested.setReady(async () => ({ tab: await chrome.tabs.get(tab.id), entry: { allow, tabIds: [tab.id] } }));
    const code = (error) => (/^[a-z_]{1,40}$/.test(String(error?.message)) ? error.message : "other:" + String(error?.message).slice(0, 80));
    try {
      const r = await globalThis.__nested.handlers.${call}, (fn) => fn());
      return { done: true, result: Object.keys(r ?? {}).sort().join(",") };
    } catch (error) { return { refused: code(error) }; }`);
  const scroll = (x, y) => run(`scroll({ seat: "s", site: "x", x: ${x}, y: ${y}, dx: 0, dy: 600 }`);
  const read = () => evaluate(`
    const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
    const id = (port) => frames.find((f) => f.url.startsWith("http://127.0.0.1:" + port + "/"))?.frameId;
    const y = async (frameId) => (await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [frameId] }, func: () => Math.round(scrollY) }))[0]?.result;
    return { a: await y(id(${a.port})), c: await y(id(${c.port})), top: await y(0) };`);
  const steps = {};
  await sleep(500);
  steps.before = await read();
  steps.a = await scroll(40 + 200, 40 + 150);
  await sleep(600);
  steps.afterA = await read();
  steps.c = await scroll(500 + 200, 40 + 150);
  await sleep(600);
  steps.afterC = await read();
  steps.top = await scroll(40 + 200, 400 + 100);
  await sleep(600);
  steps.afterTop = await read();
  console.log(JSON.stringify(steps));
  const checks = {
    startedAtTop: steps.before.a === 0 && steps.before.c === 0 && steps.before.top === 0,
    cRefused: steps.c.refused === "scroll_target_unavailable" && steps.afterC.c === 0,
    topScrolled: steps.top.done === true && steps.afterTop.top > 0,
  };
  if (expect === "head") checks.aScrolled = steps.a.done === true && steps.afterA.a > 0 && steps.afterA.top === 0;
  else checks.aRefused = steps.a.refused === "scroll_target_unavailable" && steps.afterA.a === 0;
  console.log(JSON.stringify(checks));
  const pass = Object.values(checks).every(Boolean);
  done(pass ? 0 : 1, `${pass ? "PASS" : "FAIL"} frame scroll ${expect}`);
} catch (error) {
  done(2, `FAIL at step ${step}: ${error?.stack ?? error}`);
}
