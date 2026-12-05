// Follow-up: Google's month list moves focus onto its first li[role=option] when
// the trigger is clicked; the list has no ARIA link to the trigger. Head holds the one
// list that opened after the click, with the clicked div as the control, and fills it
// with a trusted click, masked. An option focused inside a list that was already open
// before the click, or with two lists open, is still refused. Base refuses the Google shape with
// "tag=li role=option haspopup=no controls=no owns=no lists=1".
// Usage: node scripts/check-option-focus.mjs <chromium> <expect: head|base>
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
const scratch = mkdtempSync(join(NodeOS.tmpdir(), "option-focus-"));
const ext = join(scratch, "ext");
cpSync(join(root, "apps/server/src/agentBrowser/extension"), ext, { recursive: true });
// The snapshot check asks the server; this fixture has none, so it always agrees.
appendFileSync(join(ext, "bg.js"), "\nglobalThis.__nested = { handlers, setReady: (fn) => { readySite = fn; siteTab = fn; }, skipSnapshot: () => { verifySnapshot = async () => {}; }, mask: (tabId, allow) => maskWithFrames(tabId, allow) };\n");
const serve = (html) =>
  new Promise((resolve) => {
    const server = NodeHttp.createServer((_, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html());
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthSelect = (id, style, extra = "") => `<select id="${id}" aria-label="Birth month" ${extra} style="position:absolute;${style};width:150px;height:32px"><option value="">Month</option>${MONTHS.map((t, i) => `<option value="${i + 1}">${t}</option>`).join("")}</select>`;
const watchSelect = `for (const s of document.querySelectorAll("select")) {
  s.addEventListener("mousedown", () => { document.body.dataset[s.id + "Down"] = "1"; });
  s.addEventListener("change", () => { document.body.dataset[s.id] = s.value; });
}`;
const trigger = (id, left) => `<div id="${id}" tabindex="0" style="position:absolute;left:${left}px;top:40px;width:150px;height:36px;border:1px solid #888;line-height:36px">Month</div>`;
const gList = (id, left) => `<ul id="${id}" role="listbox" style="display:none;position:absolute;left:${left}px;top:82px;width:150px;margin:0;padding:0;list-style:none;background:#eef;z-index:5">
  ${MONTHS.map((t, i) => `<li role="option" tabindex="-1" data-value="${i + 1}" style="height:22px">${t}</li>`).join("")}
</ul>`;
const top = await serve(() => `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#fff">
<form aria-label="Birthday">${trigger("g4", 20)}${trigger("g5", 300)}${trigger("g6", 20).replace("top:40px", "top:400px")}</form>
<div id="portal">${gList("g4-list", 20)}${gList("g5-list", 300)}${gList("g6-a", 200)}${gList("g6-b", 400)}</div>
<script>
for (const [id, names] of [["g4", ["g4-list"]], ["g5", ["g5-list"]], ["g6", ["g6-a", "g6-b"]]]) {
  const control = document.getElementById(id);
  const boxes = names.map((name) => document.getElementById(name));
  // Like Google: the click opens the list and focus moves onto its first option.
  control.addEventListener("click", () => { for (const box of boxes) box.style.display = "block"; boxes[0].querySelector('[role="option"]').focus(); });
  for (const box of boxes) for (const option of box.querySelectorAll('[role="option"]')) option.addEventListener("click", (event) => {
    for (const other of box.querySelectorAll('[role="option"]')) other.setAttribute("aria-selected", "false");
    option.setAttribute("aria-selected", "true");
    control.textContent = option.textContent; box.style.display = "none";
    document.body.dataset[id] = option.dataset.value + (event.isTrusted ? "" : ":untrusted");
  });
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
    const code = (error) => (/^[a-z_]{1,40}$/.test(String(error?.message)) ? error.message : "other:" + String(error?.message).slice(0, 80));
    const why = (error) => (typeof error?.detail === "string" ? { detail: error.detail } : {});
    const serial = (fn) => fn(); serial.deadline = Date.now() + 60000;`;
  const click = (x, y) => evaluate(`${ready}
    try {
      const r = await globalThis.__nested.handlers.click({ seat: "s", site: "x", x: ${x}, y: ${y}, button: "left" }, serial);
      return { clicked: r.clicked === true, ...(typeof r.target === "string" ? { target: r.target.split(" ")[0] } : {}) };
    } catch (error) { return { refused: code(error) }; }`);
  // Synthetic fixture values only; the real values come from the vault on the server.
  const fill = (value, part) => evaluate(`${ready}
    let held;
    try { held = await globalThis.__nested.handlers.holdField({ seat: "s", site: "x" }, serial); } catch (error) { return { holdRefused: code(error), ...why(error) }; }
    try {
      const r = await globalThis.__nested.handlers.fillField({ seat: "s", site: "x", tabId: held.tabId, nonce: held.nonce, origin: held.origin, value: ${JSON.stringify(value)}, part: ${JSON.stringify(part)} }, serial);
      return { type: held.type, filled: r.filled === true };
    } catch (error) { return { type: held.type, refused: code(error) }; }`);
  const focus = (id) => evaluate(`await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: (id) => document.getElementById(id).focus(), args: [${JSON.stringify(id)}] }); return true;`);
  const body = () => evaluate(`return (await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => ({ ...document.body.dataset }) }))[0]?.result;`);
  // Which controls sit under a mask rect; only booleans leave the extension.
  const masked = () => evaluate(`const walk = await globalThis.__nested.mask(tab.id, ${JSON.stringify(allow)});
    const [boxes] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => Object.fromEntries(["g4"].map((id) => { const r = document.getElementById(id).getBoundingClientRect(); return [id, [r.left + r.width / 2, r.top + r.height / 2]]; })) });
    return Object.fromEntries(Object.entries(boxes.result).map(([id, [x, y]]) => [id, walk.rects.some(([rx, ry, rw, rh]) => x >= rx && x <= rx + rw && y >= ry && y <= ry + rh)]));`);
  const active = () => evaluate(`const results = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => ({ top: window === window.top, id: document.activeElement?.id || "", data: { ...document.body.dataset } }) });
    return results.map((r) => r.result);`);
  const show = (id) => evaluate(`await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: (id) => { document.getElementById(id).style.display = "block"; }, args: [${JSON.stringify(id)}] }); return true;`);
  const steps = {};
  steps.openG4 = await click(95, 58);
  steps.activeG4 = (await active()).find((r) => r.top)?.id;
  steps.g4 = await fill("7", "month");
  await sleep(300);
  steps.masked = await masked();
  // Already open before the click: focus lands in it, but it is not the list the click opened.
  // Base never picks from g4's list, so close it here; on head it is already closed.
  steps.g4Hidden = await evaluate(`await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => { document.getElementById("g4-list").style.display = "none"; } }); return true;`);
  steps.g5Shown = await show("g5-list");
  steps.openG5 = await click(375, 58);
  steps.g5 = await fill("7", "month");
  await sleep(300);
  // Two lists open after the click, focus on an option of one: refused.
  steps.hideG5 = await evaluate(`await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => { document.getElementById("g5-list").style.display = "none"; } }); return true;`);
  steps.openG6 = await click(95, 418);
  steps.g6 = await fill("7", "month");
  await sleep(300);
  steps.final = (await active()).find((r) => r.top)?.data ?? {};
  console.log(JSON.stringify(steps));
  const f = steps.final;
  const shape = "tag=li role=option haspopup=no controls=no owns=no lists=1";
  const g5Refused = steps.openG5.clicked === true && steps.g5.holdRefused === "focused_field_not_supported" && steps.g5.detail === shape && f.g5 === undefined;
  const g6Refused = steps.openG6.clicked === true && steps.g6.holdRefused === "focused_field_not_supported" && steps.g6.detail === shape.replace("lists=1", "lists=2") && f.g6 === undefined;
  const checks = expect === "head" ? {
    focusOnOption: steps.openG4.clicked === true && steps.activeG4 === "",
    googleFilled: steps.g4.type === "listbox" && steps.g4.filled === true && f.g4 === "7",
    masked: steps.masked?.g4 === true,
    g5Refused,
    g6Refused,
  } : {
    googleRefused: steps.openG4.clicked === true && steps.g4.holdRefused === "focused_field_not_supported" && steps.g4.detail === shape && f.g4 === undefined,
    g5Refused,
    g6Refused,
  };
  console.log(JSON.stringify(checks));
  const pass = Object.values(checks).every((value) => value === true);
  done(pass ? 0 : 1, `${pass ? "PASS" : "FAIL"} option focus ${expect}`);
} catch (error) {
  done(2, `FAIL at step ${step}: ${error?.stack ?? error}`);
}
