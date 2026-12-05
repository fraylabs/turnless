// Hidden tab: adapted from the existing select fixture.
// Scope: a click on a native SELECT (or its label), in the top frame or an
// allowed iframe, focuses it closed (picker_field_focused) and a birth fill picks the
// option, masked. A Google-shape month trigger (a div with no ARIA link; its
// ul[role=listbox] rendered elsewhere, shown on click) holds the one list that opened
// after the click. Two open lists and a closed list are refused with value-free detail.
// Base: the select clicks are refused native_picker_refused; the Google list
// focused_field_not_supported with no detail.
// Usage: node scripts/check-select-focus.mjs <chromium> <expect: head|base>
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
const scratch = mkdtempSync(join(NodeOS.tmpdir(), "select-focus-"));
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
const frame = await serve(() => `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#fff">
${monthSelect("fmonth", "left:10px;top:10px")}
${monthSelect("fdisabled", "left:180px;top:10px", "disabled")}
<input id="fdate" type="date" style="position:absolute;left:10px;top:50px;width:150px;height:32px">
<input id="ffile" type="file" style="position:absolute;left:180px;top:50px;width:150px;height:32px">
<input id="fcolor" type="color" style="position:absolute;left:180px;top:90px;width:150px;height:32px">
<script>${watchSelect}</script></body></html>`);
// Google's shape: the trigger is a plain focusable div; its list is a sibling elsewhere in the page.
const trigger = (id, left) => `<div id="${id}" tabindex="0" style="position:absolute;left:${left}px;top:220px;width:150px;height:36px;border:1px solid #888;line-height:36px">Month</div>`;
const gList = (id, left) => `<ul id="${id}" role="listbox" style="display:none;position:absolute;left:${left}px;top:262px;width:150px;margin:0;padding:0;list-style:none;background:#eef;z-index:5">
  ${MONTHS.map((t, i) => `<li role="option" data-value="${i + 1}" style="height:22px">${t}</li>`).join("")}
</ul>`;
const top = await serve(() => `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#fff">
<form aria-label="Birthday">
${monthSelect("nmonth", "left:20px;top:30px")}
${monthSelect("dmonth", "left:200px;top:30px", "disabled")}
<label id="lbl" for="nday" style="position:absolute;left:380px;top:30px;width:100px;height:32px;line-height:32px;background:#eee">Birth day</label>
<select id="nday" aria-label="Birth day" style="position:absolute;left:500px;top:30px;width:100px;height:32px"><option value="">Day</option>${Array.from({ length: 31 }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join("")}</select>
<iframe id="fr" src="http://127.0.0.1:${frame.port}/" style="position:absolute;left:20px;top:100px;width:350px;height:180px;border:0"></iframe>
${trigger("g1", 20)}${trigger("g3", 200)}${trigger("g2", 380)}
</form>
<div id="portal">${gList("g1-list", 20)}${gList("g3-list", 200)}${gList("g2-a", 380)}${gList("g2-b", 560)}</div>
<script>
${watchSelect}
const lists = { g1: ["g1-list"], g3: ["g3-list"], g2: ["g2-a", "g2-b"] };
for (const [id, boxes] of Object.entries(lists)) {
  const control = document.getElementById(id);
  control.addEventListener("click", () => { for (const box of boxes) document.getElementById(box).style.display = "block"; });
  for (const box of boxes.map((b) => document.getElementById(b))) for (const option of box.querySelectorAll('[role="option"]')) option.addEventListener("click", (event) => {
    for (const other of box.querySelectorAll('[role="option"]')) other.setAttribute("aria-selected", "false");
    option.setAttribute("aria-selected", "true");
    control.textContent = option.textContent; box.style.display = "none";
    document.body.dataset[id] = option.dataset.value + (event.isTrusted ? "" : ":untrusted");
  });
}
</script></body></html>`);
const servers = [top, frame];
const allow = [`^http://127\\.0\\.0\\.1:${top.port}([/?#]|$)`, `^http://127\\.0\\.0\\.1:${frame.port}([/?#]|$)`];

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
  step = "hide tab";
  await evaluate(`await chrome.tabs.create({ url: "about:blank", active: true }); return true;`);
  await sleep(1000);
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
    const [boxes] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => Object.fromEntries(["nmonth", "nday", "g1", "fr"].map((id) => { const r = document.getElementById(id).getBoundingClientRect(); return [id, id === "fr" ? [r.left + 85, r.top + 26] : [r.left + r.width / 2, r.top + r.height / 2]]; })) });
    return Object.fromEntries(Object.entries(boxes.result).map(([id, [x, y]]) => [id, walk.rects.some(([rx, ry, rw, rh]) => x >= rx && x <= rx + rw && y >= ry && y <= ry + rh)]));`);
  const active = () => evaluate(`const results = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => ({ top: window === window.top, id: document.activeElement?.id || "", data: { ...document.body.dataset } }) });
    return results.map((r) => r.result);`);
  const select = (x, y, option) => evaluate(`${ready}
    const original = chrome.runtime.getPlatformInfo;
    try { chrome.runtime.getPlatformInfo = async () => ({ os: "mac" }); const result = await globalThis.__nested.handlers.select({ seat: "s", site: "x", x: ${x}, y: ${y}, option: ${JSON.stringify(option)} }, serial); return { selected: result.selected === true }; }
    catch (error) { return { refused: code(error) }; } finally { chrome.runtime.getPlatformInfo = original; }`);
  const hidden = await evaluate(`return (await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => document.visibilityState }))[0]?.result;`);
  const steps = {};
  steps.selectClick = await click(105, 126);
  const focusedFrame = (await active()).find((r) => !r.top);
  steps.selectFocus = focusedFrame?.id;
  steps.clickOpenedPopup = focusedFrame?.data?.fmonthDown !== undefined;
  if (expect === "head") {
    steps.select = await select(105, 126, "July");
    steps.afterSelect = (await active()).find((r) => !r.top)?.data?.fmonth === "7";
  }
  steps.dateClick = await click(105, 166);
  steps.dateFocus = (await active()).find((r) => !r.top)?.id;
  if (expect === "head") {
    steps.birthClick = await click(105, 126);
    steps.birth = await fill("8", "month");
  }
  steps.disabled = await click(275, 126);
  steps.file = await click(275, 166);
  steps.color = await click(275, 206);
  const frames = await active();
  const frameData = frames.find((r) => !r.top)?.data ?? {};
  const checks = {
    hidden: hidden === "hidden",
    disabled: steps.disabled.refused === "field_read_only",
    file: steps.file.refused === "native_picker_refused",
    color: steps.color.refused === "native_picker_refused",
    ...(expect === "head" ? {
      selectFocused: steps.selectClick.clicked === true && steps.selectFocus === "fmonth" && !steps.clickOpenedPopup,
      selected: steps.select?.selected === true && steps.afterSelect === true,
      dateFocused: steps.dateClick.clicked === true && steps.dateFocus === "fdate",
      birthFilled: steps.birthClick?.clicked === true && steps.birth?.filled === true && frameData.fmonth === "8",
    } : {
      selectRefused: steps.selectClick.refused === "native_picker_refused",
      dateRefused: steps.dateClick.refused === "native_picker_refused",
    }),
  };
  console.log(JSON.stringify({ hidden, steps, checks }));
  const pass = Object.values(checks).every(Boolean);
  done(pass ? 0 : 1, `${pass ? "PASS" : "FAIL"} hidden-frame picker ${expect}`);

} catch (error) {
  done(2, `FAIL at step ${step}: ${error?.stack ?? error}`);
}
