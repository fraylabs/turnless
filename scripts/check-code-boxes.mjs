// Apple's split code boxes: loads the real extension in Chromium and drives the real
// holdField/fillField handlers on a code fill into six one-character boxes inside a
// cross-origin frame. Variant auto: each box moves focus to the next on input. Variant paste:
// no auto-advance; a paste handler spreads pasted text over the boxes.
// Head: all six hold their digit and all six are in the mask walk; a five-box group is
// refused with check=boxes found=5 want=6 and stays empty.
// Before the fix: boxes 2-6 stay empty or are not masked.
// Usage: node scripts/check-code-boxes.mjs <chromium> <expect: head|base> [variant: auto|paste]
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

const [browser, expect = "head", variant = "auto"] = NodeProcess.argv.slice(2);
const root = join(dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(NodeOS.tmpdir(), "code-boxes-"));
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
// Six boxes like Apple's (maxlength 1, numeric, one-time-code on the first), and a separate
// five-box group. The page records the boxes' text in data attributes for the check.
const group = (prefix, count) => Array.from({ length: count }, (_, i) =>
  `<input id="${prefix}${i}" type="text" maxlength="1" inputmode="numeric" ${i === 0 ? 'autocomplete="one-time-code"' : ""} style="position:absolute;left:${10 + i * 50}px;top:0;width:40px;height:40px;font-size:24px;text-align:center">`).join("");
const frame = await serve(() => `<!doctype html><body style="margin:0;background:#fff">
<form id="six" style="position:absolute;left:0;top:10px;width:400px;height:50px"><div>${group("c", 6)}</div></form>
<form id="five" style="position:absolute;left:0;top:90px;width:400px;height:50px"><div>${group("f", 5)}</div></form>
<script>
const variant = ${JSON.stringify(variant)};
const record = () => { for (const form of document.forms) document.body.dataset[form.id] = [...form.querySelectorAll("input")].map((i) => i.value).join(","); };
for (const form of document.forms) {
  const boxes = [...form.querySelectorAll("input")];
  boxes.forEach((box, i) => {
    box.addEventListener("input", () => {
      if (box.value.length > 1) box.value = box.value.slice(-1);
      if (variant === "auto" && box.value && boxes[i + 1]) boxes[i + 1].focus();
      record();
    });
    box.addEventListener("paste", (event) => {
      if (variant !== "paste") return;
      event.preventDefault();
      const text = (event.clipboardData?.getData("text") || "").replace(/\\D/g, "");
      [...text].forEach((ch, j) => { if (boxes[i + j]) boxes[i + j].value = ch; });
      record();
    });
  });
}
record();
</script></body>`);
const top = await serve(() => `<!doctype html><body style="margin:0;background:#fff"><h3 style="margin:0">Verify your email</h3>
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
  const fill = (value) => evaluate(`${ready}
    let held;
    try { held = await globalThis.__nested.handlers.holdField({ seat: "s", site: "x" }, serial); } catch (error) { return { holdRefused: code(error) }; }
    try {
      const r = await globalThis.__nested.handlers.fillField({ seat: "s", site: "x", tabId: held.tabId, nonce: held.nonce, origin: held.origin, value: ${JSON.stringify(value)}, code: true }, serial);
      return { type: held.type, filled: r.filled === true };
    } catch (error) { return { type: held.type, refused: code(error), detail: typeof error?.detail === "string" ? error.detail : null }; }`);
  const focus = (id) => evaluate(`await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [${fid}] }, func: (id) => document.getElementById(id).focus(), args: [${JSON.stringify(id)}] }); return true;`);
  const body = () => evaluate(`return (await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [${fid}] }, func: () => ({ ...document.body.dataset }) }))[0]?.result;`);
  // Which dropdowns sit under a mask rect, in top-page coordinates; only booleans leave.
  const masked = () => evaluate(`const walk = await globalThis.__nested.mask(tab.id, ${JSON.stringify(allow)});
    const [frameBox] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => { const r = document.getElementById("widget").getBoundingClientRect(); return [r.left, r.top]; } });
    const [boxes] = await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [${fid}] }, func: () => Object.fromEntries([...document.querySelectorAll("input")].map((input) => input.id).map((id) => { const r = document.getElementById(id).getBoundingClientRect(); return [id, [r.left + r.width / 2, r.top + r.height / 2]]; })) });
    const [ox, oy] = frameBox.result;
    return Object.fromEntries(Object.entries(boxes.result).map(([id, [x, y]]) => [id, (walk.rects ?? []).some(([rx, ry, rw, rh]) => x + ox >= rx && x + ox <= rx + rw && y + oy >= ry && y + oy <= ry + rh)]));`);
  const steps = {};
  // Synthetic code; only the fixture's own boxes ever hold it.
  const CODE = "314159";
  await focus("f0");
  steps.five = await fill(CODE);
  await focus("c0");
  steps.six = await fill(CODE);
  await sleep(300);
  steps.final = await body();
  steps.masked = await masked();
  console.log(JSON.stringify(steps));
  const f = steps.final ?? {};
  const six = Object.entries(steps.masked ?? {}).filter(([id]) => id.startsWith("c"));
  const allSix = f.six === [...CODE].join(",");
  const sixMasked = six.length === 6 && six.every(([, m]) => m === true);
  const checks = expect === "head" ? {
    sixFilled: steps.six.filled === true && allSix,
    sixMasked,
    fiveRefused: steps.five.refused === "code_boxes_mismatch" && steps.five.detail === "check=boxes found=5 want=6" && f.five === ",,,,",
  } : {
    // Before the fix: the whole code goes at the first box only.
    notAllSixFilledAndMasked: !(allSix && sixMasked),
  };
  console.log(JSON.stringify(checks));
  const pass = Object.values(checks).every((value) => value === true);
  done(pass ? 0 : 1, `${pass ? "PASS" : "FAIL"} code boxes ${expect} ${variant}`);
} catch (error) {
  done(2, `FAIL at step ${step}: ${error?.stack ?? error}`);
}
