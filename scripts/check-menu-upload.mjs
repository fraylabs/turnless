// Loads the real extension in Chromium and uploads through the real upload handler
// at menu items that have no file input of their own. Each menu item's handler calls
// input.click() on (a) a hidden input it appends to body, (b) a detached input, or
// (c) two inputs at once. A plain browser_click on item (a) must leave no chooser open.
// Head: the click returns file_chooser_cancelled and a later upload there still works;
// (a) and (b) get the files and the names read back; (c) never sets files on the second
// input. Base: the click reports clicked, and every upload is refused file_input_unresolved.
// Usage: node scripts/check-menu-upload.mjs <chromium> <expect: head|base>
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
const scratch = mkdtempSync(join(NodeOS.tmpdir(), "menu-upload-"));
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
const top = await serve(() => `<!doctype html><body style="margin:0;background:#fff">
<button id="open-a" style="position:absolute;left:20px;top:20px;width:140px;height:40px" onclick="openMenu('a',20)">Menu A</button>
<button id="open-b" style="position:absolute;left:220px;top:20px;width:140px;height:40px" onclick="openMenu('b',220)">Menu B</button>
<button id="open-c" style="position:absolute;left:420px;top:20px;width:140px;height:40px" onclick="openMenu('c',420)">Menu C</button>
<script>
const record = (key, input) => input.addEventListener("change", () => { document.body.dataset[key] = Array.from(input.files, f => f.name).join(",") || "empty"; });
const fileInput = () => { const input = document.createElement("input"); input.type = "file"; return input; };
function openMenu(kind, left) {
  document.getElementById("menu")?.remove();
  const menu = document.createElement("div");
  menu.id = "menu"; menu.setAttribute("role", "menu");
  menu.style.cssText = "position:absolute;top:80px;left:" + left + "px;width:200px;background:#eee";
  const item = document.createElement("div");
  item.id = "item-" + kind; item.setAttribute("role", "menuitem"); item.textContent = "Upload " + kind;
  item.style.cssText = "height:40px;line-height:40px;cursor:pointer";
  item.addEventListener("click", () => {
    menu.remove();
    document.body.dataset["opened" + kind] = String(+(document.body.dataset["opened" + kind] || 0) + 1);
    if (kind === "a") { const input = fileInput(); input.style.display = "none"; record("a", input); document.body.append(input); input.click(); }
    if (kind === "b") { const input = fileInput(); record("b", input); input.click(); }
    if (kind === "c") { const one = fileInput(), two = fileInput(); one.style.display = two.style.display = "none"; record("c1", one); record("c2", two); document.body.append(one, two); one.click(); two.click(); }
  });
  menu.append(item); document.body.append(menu);
}
</script></body>`);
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
  const itemY = 100;
  steps.openA = await click(90, 40);
  steps.plainClick = await click(120, itemY);
  steps.afterClick = await body();
  steps.openA2 = await click(90, 40);
  steps.uploadA = await upload(120, itemY, [fileA], ["alpha.txt"]);
  steps.openB = await click(290, 40);
  steps.uploadB = await upload(320, itemY, [fileB], ["bravo.png"]);
  steps.openC = await click(490, 40);
  steps.uploadC = await upload(520, itemY, [fileA], ["alpha.txt"]);
  await sleep(1000);
  steps.final = await body();
  console.log(JSON.stringify(steps));
  const f = steps.final ?? {};
  const opened = steps.openA.clicked && steps.openA2.clicked && steps.openB.clicked && steps.openC.clicked;
  const checks = expect === "head" ? {
    opened,
    clickCancelled: steps.plainClick.refused === "file_chooser_cancelled" && steps.afterClick?.openeda === "1" && steps.afterClick?.a === undefined,
    hiddenLanded: JSON.stringify(steps.uploadA.names) === '["alpha.txt"]' && f.a === "alpha.txt",
    detachedLanded: JSON.stringify(steps.uploadB.names) === '["bravo.png"]' && f.b === "bravo.png",
    secondNeverSet: f.c2 === undefined || f.c2 === "empty",
  } : {
    opened,
    clickPlain: steps.plainClick.clicked === true,
    hiddenRefused: steps.uploadA.refused === "file_input_unresolved" && f.a === undefined,
    detachedRefused: steps.uploadB.refused === "file_input_unresolved" && f.b === undefined,
    secondRefused: steps.uploadC.refused === "file_input_unresolved" && f.c1 === undefined && f.c2 === undefined,
  };
  console.log(JSON.stringify(checks));
  const pass = Object.values(checks).every((value) => value === true);
  done(pass ? 0 : 1, `${pass ? "PASS" : "FAIL"} menu upload ${expect}`);
} catch (error) {
  done(2, `FAIL at step ${step}: ${error?.stack ?? error}`);
}
