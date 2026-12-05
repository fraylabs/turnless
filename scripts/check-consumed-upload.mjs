// Follow-up: loads the real extension in Chromium and uploads through the real upload
// handler to inputs whose page takes the file on its own input event and empties the input
// before the tool reads the names back, as Bluesky does. (d) a visible input cleared by a
// window capture listener; (e) a detached input a menu item opens, cleared by its own
// listener; (f) a visible input with an ordinary change handler that clears it afterwards.
// Head: (d) and (e) refuse upload_consumed_by_page and the page saw alpha.txt; (f) returns
// the names. Base: (d) and (e) refuse upload_mismatch; (f) returns the names.
// Usage: node scripts/check-consumed-upload.mjs <chromium> <expect: head|base>
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

const { spawn } = NodeChildProcess;
const { cpSync, mkdtempSync, readFileSync, appendFileSync, existsSync, rmSync, writeFileSync } = NodeFS;
const { join, dirname } = NodePath;

const [browser, expect = "head"] = NodeProcess.argv.slice(2);
const root = join(dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(NodeOS.tmpdir(), "consumed-upload-"));
const ext = join(scratch, "ext");
cpSync(join(root, "apps/server/src/agentBrowser/extension"), ext, { recursive: true });
// The snapshot check asks the server; this fixture has none, so it always agrees.
appendFileSync(join(ext, "bg.js"), "\nglobalThis.__nested = { handlers, setReady: (fn) => { readySite = fn; siteTab = fn; }, skipSnapshot: () => { verifySnapshot = async () => {}; } };\n");
const fileA = join(scratch, "alpha.txt"), fileB = join(scratch, "bravo.png");
writeFileSync(fileA, "alpha"); writeFileSync(fileB, "bravo");

const serve = (html) =>
  new Promise((resolve) => {
    const server = NodeHttp.createServer((_, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html());
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
// Results go on body data attributes, which every script world can read.
const top = await serve(() => `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#fff">
<input id="d" type="file" style="position:absolute;left:20px;top:20px;width:200px;height:40px">
<button id="open-e" style="position:absolute;left:260px;top:20px;width:140px;height:40px" onclick="openMenu()">Menu E</button>
<input id="f" type="file" style="position:absolute;left:460px;top:20px;width:200px;height:40px">
<script>
const take = (key, input) => { const names = Array.from(input.files, f => f.name).join(","); if (names) { document.body.dataset[key] = names; input.value = ""; } };
const d = document.getElementById("d");
window.addEventListener("input", (event) => { if (event.target === d) take("d", d); }, true);
const f = document.getElementById("f");
f.addEventListener("change", () => take("f", f));
function openMenu() {
  document.getElementById("menu")?.remove();
  const menu = document.createElement("div");
  menu.id = "menu"; menu.setAttribute("role", "menu");
  menu.style.cssText = "position:absolute;top:80px;left:260px;width:200px;background:#eee";
  const item = document.createElement("div");
  item.setAttribute("role", "menuitem"); item.textContent = "Upload e";
  item.style.cssText = "height:40px;line-height:40px;cursor:pointer";
  item.addEventListener("click", () => {
    menu.remove();
    const input = document.createElement("input"); input.type = "file";
    input.addEventListener("input", () => take("e", input), true);
    input.click();
  });
  menu.append(item); document.body.append(menu);
}
</script></body></html>`);
const servers = [top];
const allow = [`^http://127\\.0\\.0\\.1:${top.port}([/?#]|$)`];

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
  const portLines = () => (existsSync(portFile) ? readFileSync(portFile, "utf8").trim().split("\n") : []);
  for (let i = 0; i < 100 && portLines().length < 2; i += 1) await sleep(100);
  const [port, path] = portLines();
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
  step = "steps";
  const ready = `const allow = ${JSON.stringify(allow)};
    globalThis.__nested.setReady(async () => ({ tab: await chrome.tabs.get(tab.id), entry: { allow, tabIds: [tab.id] } }));
    globalThis.__nested.skipSnapshot();
    const code = (error) => (/^[a-z_]{1,40}$/.test(String(error?.message)) ? error.message : "other:" + String(error?.message).slice(0, 80));`;
  const click = (x, y) => evaluate(`${ready}
    try {
      const r = await globalThis.__nested.handlers.click({ seat: "s", site: "x", x: ${x}, y: ${y}, button: "left" }, (fn) => fn());
      return { clicked: r.clicked === true };
    } catch (error) { return { refused: code(error) }; }`);
  const upload = (x, y, files, names) => evaluate(`${ready}
    const serial = (fn) => fn(); serial.deadline = Date.now() + 90000;
    try {
      const r = await globalThis.__nested.handlers.upload({ seat: "s", site: "x", x: ${x}, y: ${y}, files: ${JSON.stringify(files)}, names: ${JSON.stringify(names)}, operationId: crypto.randomUUID(), tabId: tab.id }, serial);
      return { names: r.names, count: r.count };
    } catch (error) { return { refused: code(error) }; }`);
  const body = () => evaluate(`return (await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => ({ ...document.body.dataset }) }))[0]?.result;`);
  const steps = {};
  steps.uploadD = await upload(120, 40, [fileA], ["alpha.txt"]);
  steps.openE = await click(330, 40);
  steps.uploadE = await upload(360, 100, [fileA], ["alpha.txt"]);
  steps.uploadF = await upload(560, 40, [fileB], ["bravo.png"]);
  await sleep(500);
  steps.final = await body();
  console.log(JSON.stringify(steps));
  const p = steps.final ?? {};
  const code = expect === "head" ? "upload_consumed_by_page" : "upload_mismatch";
  const checks = {
    opened: steps.openE.clicked === true,
    directCleared: steps.uploadD.refused === code && p.d === "alpha.txt",
    detachedCleared: steps.uploadE.refused === code && p.e === "alpha.txt",
    laterClearKeepsNames: JSON.stringify(steps.uploadF.names) === '["bravo.png"]' && p.f === "bravo.png",
  };
  console.log(JSON.stringify(checks));
  const pass = Object.values(checks).every((value) => value === true);
  done(pass ? 0 : 1, `${pass ? "PASS" : "FAIL"} consumed upload ${expect}`);
} catch (error) {
  done(2, `FAIL at step ${step}: ${error?.stack ?? error}`);
}
