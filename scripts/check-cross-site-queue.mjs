// Test fixture only: run Chromium on Boat Linux, never on the Mac.
// Apple "queue wait hung": one seat's slow click on one site (its page's main
// thread is stuck, so every page step runs to its 8 s limit) must not time out
// another seat's select on a different site. Both go through the extension's
// real socket dispatch. Head selects; base (one queue for every seat and site)
// times out the select with "queue wait hung" and never runs it later.
// The click stops at its first timed-out page step on head (base starts fresh
// 8 s steps after it), so the clicking seat sends two clicks to hold its site.
// Then trusted input: with the slow seat's tab in front and its page stuck, the
// other seat's trusted click lands in its own tab only (head).
// Usage: node scripts/check-cross-site-queue.mjs <chromium> <expect: head|base>
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

const { spawn } = NodeChildProcess;
const { cpSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } = NodeFS;
const { join, dirname } = NodePath;

const [browser, expect = "head"] = NodeProcess.argv.slice(2);
const root = join(dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(NodeOS.tmpdir(), "cross-site-queue-"));
const ext = join(scratch, "ext");
cpSync(join(root, "apps/server/src/agentBrowser/extension"), ext, { recursive: true });
// A stand-in for the server's socket: the fixture hands requests to the real
// dispatch and reads what the extension answers.
const source = readFileSync(join(ext, "bg.js"), "utf8");
writeFileSync(join(ext, "bg.js"), `globalThis.__answers = [];
globalThis.WebSocket = class { static OPEN = 1; constructor() { this.readyState = 1; globalThis.__socket = this; setTimeout(() => this.onopen?.(), 0); }
  send(data) { globalThis.__answers.push(JSON.parse(data)); } close() {} };
${source}
globalThis.__nested = { serial, handlers };
`);
writeFileSync(join(ext, "config.json"), JSON.stringify({ port: 1, token: "fixture" }));

const COUNTRIES = ["Choose", "France", "Japan", "Singapore", "United States"];
const page = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#fff">
<select id="country" aria-label="Country" style="position:absolute;left:20px;top:40px;width:200px;height:32px">${COUNTRIES.map((t) => `<option>${t}</option>`).join("")}</select>
<button id="ok" style="position:absolute;left:20px;top:120px;width:200px;height:32px">OK</button>
<script>document.getElementById("ok").addEventListener("click", (e) => { document.body.dataset.okClicks = String(Number(document.body.dataset.okClicks ?? 0) + 1) + (e.isTrusted ? "" : ":untrusted"); });
document.getElementById("country").addEventListener("change", (e) => { document.body.dataset.country = e.target.value; });</script>
</body></html>`;
const slowPage = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#fff">
<button id="go" style="position:absolute;left:20px;top:40px;width:200px;height:32px">Continue</button>
<script>addEventListener("click", () => { document.body.dataset.clicks = String(Number(document.body.dataset.clicks ?? 0) + 1); }, true);</script>
</body></html>`;
const server = NodeHttp.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(req.url.startsWith("/button") ? slowPage : page);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
// Two sites, so the two tabs get separate page processes.
const selectBase = `http://localhost:${port}`;
const clickBase = `http://127.0.0.1:${port}`;
const selectAllow = [`^http://localhost:${port}([/?#]|$)`];
const clickAllow = [`^http://127\\.0\\.0\\.1:${port}([/?#]|$)`];

const profile = join(scratch, "profile");
const chrome = spawn(browser, [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run", "--site-per-process",
  `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--window-size=800,600",
  `--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--enable-unsafe-extension-debugging",
  "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });
const done = (code, message) => {
  console.log(message);
  chrome.kill("SIGKILL");
  server.close();
  rmSync(scratch, { recursive: true, force: true });
  NodeProcess.exit(code);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let step = "start";
setTimeout(() => done(2, `FAIL timed out at step ${step}`), 170_000).unref();
try {
  const portFile = join(profile, "DevToolsActivePort");
  const portLines = () => (existsSync(portFile) ? readFileSync(portFile, "utf8").trim().split("\n") : []);
  for (let i = 0; i < 100 && portLines().length < 2; i += 1) await sleep(100);
  const [devPort, path] = portLines();
  const ws = new WebSocket(`ws://127.0.0.1:${devPort}${path}`);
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
  const evaluate = async (body) => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression: `(async () => { ${body} })()` }, sessionId);
    if (exceptionDetails) done(2, `FAIL ${step} threw: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    return result.value;
  };
  step = "open";
  const open = (seat, site, url, allow) => evaluate(`return await globalThis.__nested.handlers.open({ seat: ${JSON.stringify(seat)}, site: ${JSON.stringify(site)}, title: ${JSON.stringify(site)}, url: ${JSON.stringify(url)}, allow: ${JSON.stringify(allow)} });`);
  // The clicking seat's tab first, so the selecting seat's tab is the one in front.
  const clicked = await open("video", "google", `${clickBase}/button`, clickAllow);
  const selecting = await open("infra", "apple", `${selectBase}/`, selectAllow);
  await sleep(2500);
  step = "request";
  const result = await evaluate(`
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // The clicking seat's page stops answering for 30 s.
    await chrome.scripting.executeScript({ target: { tabId: ${clicked.tabId} }, world: "MAIN", func: () => { setTimeout(() => { const end = Date.now() + 30000; while (Date.now() < end); }, 0); } });
    await sleep(300);
    const start = Date.now();
    globalThis.__socket.onmessage({ data: JSON.stringify({ id: 70, cmd: "click", args: { seat: "video", site: "google", x: 120, y: 56, allow: ${JSON.stringify(clickAllow)} } }) });
    globalThis.__socket.onmessage({ data: JSON.stringify({ id: 71, cmd: "click", args: { seat: "video", site: "google", x: 120, y: 56, allow: ${JSON.stringify(clickAllow)} } }) });
    await sleep(500);
    globalThis.__socket.onmessage({ data: JSON.stringify({ id: 77, cmd: "select", args: { seat: "infra", site: "apple", x: 120, y: 56, option: "Singapore", allow: ${JSON.stringify(selectAllow)} } }) });
    let answer, clickAnswer, clickElapsed = null, firstAnswer, firstElapsed = null;
    while ((!answer || !clickAnswer || !firstAnswer) && Date.now() - start < 60000) {
      answer ??= globalThis.__answers.find((a) => a.id === 77);
      if (!firstAnswer && (firstAnswer = globalThis.__answers.find((a) => a.id === 70))) firstElapsed = Date.now() - start;
      if (!clickAnswer && (clickAnswer = globalThis.__answers.find((a) => a.id === 71))) clickElapsed = Date.now() - start;
      if (answer && answer.elapsed === undefined) answer.elapsed = Date.now() - start - 500;
      await sleep(50);
    }
    // Long enough for a select that started late to show itself.
    await sleep(3000);
    const [page] = await chrome.scripting.executeScript({ target: { tabId: ${selecting.tabId} }, func: () => ({ country: document.body.dataset.country ?? null }) });
    return { firstElapsed, firstError: firstAnswer?.error ?? null, firstDetail: firstAnswer?.detail ?? null, selectElapsed: answer?.elapsed ?? null, clickElapsed, clickOk: clickAnswer?.ok ?? null, ok: answer?.ok ?? null, selected: answer?.result?.selected ?? null, error: answer?.error ?? null, detail: answer?.detail ?? null, ...page.result };
  `);
  console.log(JSON.stringify(result));
  step = "trusted";
  // Wait out the first stall, then stall the clicking seat's page again with its tab in front.
  await sleep(Math.max(0, 31_000 - (result.clickElapsed ?? 0)));
  const trusted = await evaluate(`
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    await chrome.tabs.update(${clicked.tabId}, { active: true });
    await chrome.scripting.executeScript({ target: { tabId: ${clicked.tabId} }, world: "MAIN", func: () => { setTimeout(() => { const end = Date.now() + 15000; while (Date.now() < end); }, 0); } });
    await sleep(300);
    const start = Date.now();
    globalThis.__socket.onmessage({ data: JSON.stringify({ id: 80, cmd: "click", args: { seat: "video", site: "google", x: 120, y: 56, allow: ${JSON.stringify(clickAllow)} } }) });
    await sleep(500);
    const [front] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    globalThis.__socket.onmessage({ data: JSON.stringify({ id: 88, cmd: "click", args: { seat: "infra", site: "apple", x: 120, y: 136, allow: ${JSON.stringify(selectAllow)} } }) });
    let answer, elapsed = null;
    while (!answer && Date.now() - start < 30000) {
      if ((answer = globalThis.__answers.find((a) => a.id === 88))) elapsed = Date.now() - start - 500;
      await sleep(50);
    }
    // Let the stalled page run any input that was queued for it.
    while (!globalThis.__answers.find((a) => a.id === 80) && Date.now() - start < 30000) await sleep(100);
    await sleep(Math.max(0, 16000 - (Date.now() - start)) + 1000);
    const read = async (tabId) => (await chrome.scripting.executeScript({ target: { tabId }, func: () => ({ ...document.body.dataset }) }))[0]?.result ?? {};
    return { frontWasSlowTab: front?.id === ${clicked.tabId}, ok: answer?.ok ?? null, clicked: answer?.result?.clicked ?? null, error: answer?.error ?? null, elapsed, own: (await read(${selecting.tabId})).okClicks ?? null, slowTabClicks: (await read(${clicked.tabId})).clicks ?? null };
  `);
  console.log(JSON.stringify(trusted));
  // The click held its site past the select's 10 s admission window.
  const slowClick = Math.max(result.firstElapsed ?? 0, result.clickElapsed ?? 0) > 11_000;
  const checks = expect === "head" ? {
    slowClick,
    firstClickStoppedAtItsTimeout: result.firstError === "browser_timeout" && result.firstElapsed < 9_500,
    trustedClickInOwnTab: trusted.frontWasSlowTab === true && trusted.ok === true && trusted.clicked === true && trusted.own === "1" && trusted.slowTabClicks === null && trusted.elapsed < 8_000,
    selectedWhileClickHeld: result.ok === true && result.selected === true && result.country === "Singapore" && result.selectElapsed < 10_000,
  } : {
    slowClick,
    queueWaitHung: result.ok === false && result.error === "browser_timeout" && /^queue wait hung/.test(result.detail ?? ""),
    neverRanLater: result.country === null,
  };
  console.log(JSON.stringify(checks));
  const pass = Object.values(checks).every((value) => value === true);
  done(pass ? 0 : 1, `${pass ? "PASS" : "FAIL"} cross-site queue ${expect}`);
} catch (error) {
  done(2, `FAIL at step ${step}: ${error?.stack ?? error}`);
}
