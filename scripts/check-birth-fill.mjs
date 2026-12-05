// Google birthday: loads the real extension in Chromium and drives the real
// holdField/fillField handlers. The page has a Google-like Month control (a div that
// opens an ARIA listbox), Day and Year plain inputs, an Apple-like native Month select,
// a list with two "March" options and a list missing July, and a Month control left closed.
// Head: the open list, day and year fill; the native select fills; the ambiguous and the
// short list are refused option_not_found with nothing changed; the closed one list_not_open;
// every filled control is in the mask walk. Base: list, day and year are refused; the select fills.
// Usage: node scripts/check-birth-fill.mjs <chromium> <expect: head|base>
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
const scratch = mkdtempSync(join(NodeOS.tmpdir(), "birth-fill-"));
const ext = join(scratch, "ext");
cpSync(join(root, "apps/server/src/agentBrowser/extension"), ext, { recursive: true });
// The snapshot check asks the server; this fixture has none, so it always agrees.
appendFileSync(join(ext, "bg.js"), "\nglobalThis.__nested = { handlers, setReady: (fn) => { readySite = fn; siteTab = fn; }, skipSnapshot: () => { verifySnapshot = async () => {}; }, mask: (tabId, allow) => maskWithFrames(tabId, allow) };\n");
const serve = (html) =>
  new Promise((resolve) => {
    const server = NodeHttp.createServer((_, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html());
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const list = (id, top, left, months) => `
<div id="${id}" role="combobox" tabindex="0" aria-haspopup="listbox" aria-expanded="false" aria-controls="${id}-list" aria-label="Month"
  style="position:absolute;left:${left}px;top:${top}px;width:150px;height:36px;border:1px solid #888;line-height:36px">Month</div>
<ul id="${id}-list" role="listbox" style="display:none;position:absolute;left:${left}px;top:${top + 40}px;width:150px;margin:0;padding:0;list-style:none;background:#eef;z-index:5">
  <li role="option" data-value="" style="height:22px">Month</li>
  ${months.map(([v, t]) => `<li role="option" data-value="${v}" style="height:22px">${t}</li>`).join("")}
</ul>`;
const top = await serve(() => `<!doctype html><body style="margin:0;background:#fff">
<form aria-label="Birthday"><h3 style="margin:0">Your birthday</h3>
${list("m1", 30, 20, MONTHS.map((t, i) => [i + 1, t]))}
<input id="day" type="text" aria-label="Day" style="position:absolute;left:200px;top:30px;width:80px;height:32px">
<input id="year" type="number" aria-label="Year" style="position:absolute;left:300px;top:30px;width:100px;height:32px">
<select id="nmonth" aria-label="Birth month" style="position:absolute;left:420px;top:30px;width:150px;height:32px"><option value="">Month</option>${MONTHS.map((t, i) => `<option value="${i + 1}">${t}</option>`).join("")}</select>
${list("m2", 400, 20, MONTHS.map((t, i) => [i + 1, t]).concat([[3, "March"]]))}
${list("m3", 400, 200, MONTHS.map((t, i) => [i + 1, t]).filter(([v]) => v !== 7))}
${list("m4", 400, 380, MONTHS.map((t, i) => [i + 1, t]))}
</form>
<script>
for (const control of document.querySelectorAll('[role="combobox"]')) {
  const box = document.getElementById(control.getAttribute("aria-controls"));
  control.addEventListener("click", () => { const open = box.style.display === "none"; box.style.display = open ? "block" : "none"; control.setAttribute("aria-expanded", String(open)); });
  for (const option of box.querySelectorAll('[role="option"]')) option.addEventListener("click", (event) => {
    for (const other of box.querySelectorAll('[role="option"]')) other.setAttribute("aria-selected", "false");
    option.setAttribute("aria-selected", "true");
    control.textContent = option.textContent; box.style.display = "none"; control.setAttribute("aria-expanded", "false");
    document.body.dataset[control.id] = option.dataset.value + (event.isTrusted ? "" : ":untrusted");
  });
}
for (const id of ["day", "year", "nmonth"]) document.getElementById(id).addEventListener("input", (event) => { document.body.dataset[id] = event.target.value; });
document.getElementById("nmonth").addEventListener("change", (event) => { document.body.dataset.nmonth = event.target.value; });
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
    const code = (error) => (/^[a-z_]{1,40}$/.test(String(error?.message)) ? error.message : "other:" + String(error?.message).slice(0, 80));
    const serial = (fn) => fn(); serial.deadline = Date.now() + 60000;`;
  const click = (x, y) => evaluate(`${ready}
    try {
      const r = await globalThis.__nested.handlers.click({ seat: "s", site: "x", x: ${x}, y: ${y}, button: "left" }, serial);
      return { clicked: r.clicked === true };
    } catch (error) { return { refused: code(error) }; }`);
  // Synthetic fixture values only; the real values come from the vault on the server.
  const fill = (value, part) => evaluate(`${ready}
    let held;
    try { held = await globalThis.__nested.handlers.holdField({ seat: "s", site: "x" }, serial); } catch (error) { return { holdRefused: code(error) }; }
    try {
      const r = await globalThis.__nested.handlers.fillField({ seat: "s", site: "x", tabId: held.tabId, nonce: held.nonce, origin: held.origin, value: ${JSON.stringify(value)}, part: ${JSON.stringify(part)} }, serial);
      return { type: held.type, filled: r.filled === true };
    } catch (error) { return { type: held.type, refused: code(error) }; }`);
  const focus = (id) => evaluate(`await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: (id) => document.getElementById(id).focus(), args: [${JSON.stringify(id)}] }); return true;`);
  const body = () => evaluate(`return (await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => ({ ...document.body.dataset }) }))[0]?.result;`);
  // Which controls sit under a mask rect; only booleans leave the extension.
  const masked = () => evaluate(`const walk = await globalThis.__nested.mask(tab.id, ${JSON.stringify(allow)});
    const [boxes] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => Object.fromEntries(["m1", "day", "year", "nmonth"].map((id) => { const r = document.getElementById(id).getBoundingClientRect(); return [id, [r.left + r.width / 2, r.top + r.height / 2]]; })) });
    return Object.fromEntries(Object.entries(boxes.result).map(([id, [x, y]]) => [id, walk.rects.some(([rx, ry, rw, rh]) => x >= rx && x <= rx + rw && y >= ry && y <= ry + rh)]));`);
  const steps = {};
  steps.openM1 = await click(95, 48);
  steps.m1 = await fill("7", "month");
  steps.dayClick = await click(240, 46);
  steps.day = await fill("4", "day");
  steps.yearClick = await click(350, 46);
  steps.year = await fill("1990", "year");
  steps.nmonthFocus = await focus("nmonth");
  steps.nmonth = await fill("7", "month");
  steps.openM2 = await click(95, 418);
  steps.m2 = await fill("3", "month");
  steps.openM3 = await click(275, 418);
  steps.m3 = await fill("7", "month");
  steps.m4Focus = await focus("m4");
  steps.m4 = await fill("7", "month");
  await sleep(300);
  steps.final = await body();
  steps.masked = await masked();
  console.log(JSON.stringify(steps));
  const f = steps.final ?? {};
  const untouched = f.m2 === undefined && f.m3 === undefined && f.m4 === undefined;
  const checks = expect === "head" ? {
    listFilled: steps.m1.type === "listbox" && steps.m1.filled === true && f.m1 === "7",
    dayFilled: steps.day.filled === true && f.day === "4",
    yearFilled: steps.year.filled === true && f.year === "1990",
    selectFilled: steps.nmonth.type === "select" && steps.nmonth.filled === true && f.nmonth === "7",
    ambiguousRefused: steps.m2.refused === "option_not_found",
    shortRefused: steps.m3.refused === "option_not_found",
    closedRefused: steps.m4.holdRefused === "list_not_open",
    untouched,
    allMasked: Object.values(steps.masked ?? {}).length === 4 && Object.values(steps.masked).every(Boolean),
  } : {
    listRefused: steps.m1.holdRefused === "focused_field_not_supported" && f.m1 === undefined,
    dayRefused: steps.day.refused === "focused_field_not_supported" && f.day === undefined,
    yearRefused: steps.year.refused === "focused_field_not_supported" && f.year === undefined,
    selectFilled: steps.nmonth.type === "select" && steps.nmonth.filled === true && f.nmonth === "7",
    untouched,
  };
  console.log(JSON.stringify(checks));
  const pass = Object.values(checks).every((value) => value === true);
  done(pass ? 0 : 1, `${pass ? "PASS" : "FAIL"} birth fill ${expect}`);
} catch (error) {
  done(2, `FAIL at step ${step}: ${error?.stack ?? error}`);
}
