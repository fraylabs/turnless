// Apple birthday: loads the real extension in Chromium and drives the real
// holdField/fillField handlers on Apple's shape: month, day and year native selects inside a
// cross-origin frame, each starting with a placeholder whose value is not empty (0, -1, text).
// Head: all three fill and are in the mask walk; a month sent into the day dropdown is refused.
// Before the fix: that month lands in the day dropdown.
// Usage: node scripts/check-apple-birth.mjs <chromium> <expect: head|base> [order: mdy|dmy]
// dmy is Apple with Singapore selected: Day, Month, Year in page and visual order.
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

const [browser, expect = "head", order = "mdy"] = NodeProcess.argv.slice(2);
const ORDER = order === "dmy" ? ["day", "month", "year"] : ["month", "day", "year"];
const root = join(dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(NodeOS.tmpdir(), "apple-birth-"));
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
// Apple's shape, read from its public sign-up form on Boat: unlabeled selects, each led by a
// disabled placeholder whose value is not empty ("00" Month, "00" Day, "0000" Year), then
// zero-padded months 01-12 named, days 01-31, years 2026 down to 1876.
const PLACEHOLDER = { month: ["00", "Month"], day: ["00", "Day"], year: ["0000", "Year"] };
const pad = (n) => String(n).padStart(2, "0");
const opts = (part, list) => [`<option value="${PLACEHOLDER[part][0]}" disabled selected>${PLACEHOLDER[part][1]}</option>`, ...list.map(([v, t]) => `<option value="${v}">${t}</option>`)].join("");
const YEARS = Array.from({ length: 151 }, (_, i) => 2026 - i);
const SELECT = { month: () => opts("month", MONTHS.map((t, i) => [pad(i + 1), t])), day: () => opts("day", Array.from({ length: 31 }, (_, i) => [pad(i + 1), i + 1])), year: () => opts("year", YEARS.map((y) => [y, y])) };
const frame = await serve(() => `<!doctype html><body style="margin:0;background:#fff">
<form aria-label="Birthday"><h3 style="margin:0">Birthday</h3>
${ORDER.map((id, i) => `<select id="${id}" style="position:absolute;left:${[10, 140, 270][i]}px;top:40px;width:${id === "month" ? 120 : id === "day" ? 80 : 100}px;height:30px">${SELECT[id]()}</select>`).join("\n")}
</form>
<script>for (const id of ["month", "day", "year"]) document.getElementById(id).addEventListener("change", (event) => { document.body.dataset[id] = event.target.value; });</script></body>`);
const top = await serve(() => `<!doctype html><body style="margin:0;background:#fff"><h3 style="margin:0">Create your account</h3>
<iframe id="widget" src="http://localhost:${frame.port}/" style="position:absolute;left:20px;top:60px;width:400px;height:200px;border:0"></iframe></body>`);
const servers = [top, frame];
const allow = [`^http://127\\.0\\.0\\.1:${top.port}([/?#]|$)`, `^http://localhost:${frame.port}([/?#]|$)`];
const profile = join(scratch, "profile");
const chrome = spawn(browser, [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run", "--site-per-process",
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
      action: { type: "allow" }, condition: { regexFilter: "^http://(127\\\\.0\\\\.0\\\\.1|localhost):", resourceTypes: ["main_frame", "sub_frame"] } }] });
    void chrome.tabs.reload(tab.id); return true;`);
  await sleep(2500);
  step = "steps";
  const ready = `const allow = ${JSON.stringify(allow)};
    globalThis.__nested.setReady(async () => ({ tab: await chrome.tabs.get(tab.id), entry: { allow, tabIds: [tab.id] } }));
    globalThis.__nested.skipSnapshot();
    const code = (error) => (/^[a-z_]{1,40}$/.test(String(error?.message)) ? error.message : "other:" + String(error?.message).slice(0, 80));
    const serial = (fn) => fn(); serial.deadline = Date.now() + 60000;`;
  const frameId = () => evaluate(`const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
    return frames.find((f) => f.url.startsWith("http://localhost:${frame.port}/"))?.frameId ?? null;`);
  const fid = await frameId();
  if (fid === null) done(2, "FAIL the cross-origin frame did not load");
  // Synthetic fixture values only; the real values come from the vault on the server.
  const fill = (value, part) => evaluate(`${ready}
    let held;
    try { held = await globalThis.__nested.handlers.holdField({ seat: "s", site: "x" }, serial); } catch (error) { return { holdRefused: code(error) }; }
    try {
      const r = await globalThis.__nested.handlers.fillField({ seat: "s", site: "x", tabId: held.tabId, nonce: held.nonce, origin: held.origin, value: ${JSON.stringify(value)}, part: ${JSON.stringify(part)} }, serial);
      return { type: held.type, filled: r.filled === true };
    } catch (error) { return { type: held.type, refused: code(error), detail: typeof error?.detail === "string" ? error.detail : null }; }`);
  const focus = (id) => evaluate(`await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [${fid}] }, func: (id) => document.getElementById(id).focus(), args: [${JSON.stringify(id)}] }); return true;`);
  const body = () => evaluate(`return (await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [${fid}] }, func: () => ({ ...document.body.dataset }) }))[0]?.result;`);
  // Which dropdowns sit under a mask rect, in top-page coordinates; only booleans leave.
  const masked = () => evaluate(`const walk = await globalThis.__nested.mask(tab.id, ${JSON.stringify(allow)});
    const [frameBox] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => { const r = document.getElementById("widget").getBoundingClientRect(); return [r.left, r.top]; } });
    const [boxes] = await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [${fid}] }, func: () => Object.fromEntries(["month", "day", "year"].map((id) => { const r = document.getElementById(id).getBoundingClientRect(); return [id, [r.left + r.width / 2, r.top + r.height / 2]]; })) });
    const [ox, oy] = frameBox.result;
    return Object.fromEntries(Object.entries(boxes.result).map(([id, [x, y]]) => [id, (walk.rects ?? []).some(([rx, ry, rw, rh]) => x + ox >= rx && x + ox <= rx + rw && y + oy >= ry && y + oy <= ry + rh)]));`);
  const steps = {};
  // Singapore puts the day first, so a month went into the day dropdown.
  await focus("day");
  steps.monthIntoDay = await fill("7", "month");
  steps.afterMonthIntoDay = await body();
  // Fill in the page's own order, as a seat walking the form would.
  const VALUES = { month: "7", day: "4", year: "1990" };
  for (const id of ORDER) {
    await focus(id);
    steps[id] = await fill(VALUES[id], id);
  }
  // a year sent while the month dropdown holds focus.
  await focus("month");
  steps.yearIntoMonth = await fill("1990", "year");
  await sleep(300);
  steps.final = await body();
  steps.masked = await masked();
  console.log(JSON.stringify(steps));
  const f = steps.final ?? {};
  const checks = expect === "head" ? {
    monthFilled: steps.month.type === "select" && steps.month.filled === true && f.month === "07",
    dayFilled: steps.day.type === "select" && steps.day.filled === true && f.day === "04",
    yearFilled: steps.year.type === "select" && steps.year.filled === true && f.year === "1990",
    yearIntoMonthRefused: steps.yearIntoMonth.refused === "option_not_found" && steps.yearIntoMonth.detail === "check=match matched=0",
    monthIntoDayRefused: steps.monthIntoDay.refused === "option_not_found" && steps.monthIntoDay.detail === "check=shape counted=12 stray=19" && steps.afterMonthIntoDay?.day === undefined,
    allMasked: Object.values(steps.masked ?? {}).length === 3 && Object.values(steps.masked).every(Boolean),
  } : {
    // Before the fix: the month lands in the day dropdown as day 07.
    monthIntoDayLanded: steps.monthIntoDay.filled === true && steps.afterMonthIntoDay?.day === "07",
  };
  console.log(JSON.stringify(checks));
  const pass = Object.values(checks).every((value) => value === true);
  done(pass ? 0 : 1, `${pass ? "PASS" : "FAIL"} apple birth ${expect} ${order}`);
} catch (error) {
  done(2, `FAIL at step ${step}: ${error?.stack ?? error}`);
}
