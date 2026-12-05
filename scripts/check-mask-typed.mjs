// Apple's name fields: loads the real extension in Chromium and drives the real
// type handler into first and last name inputs and a rich editor inside an allowed
// cross-origin frame. browser_type with mask true must hide each field in the mask walk
// right after typing and after the page re-renders it; without the flag the text shows.
// After a swap that replaces the elements, the new ones inherit the mask (same id, or the
// same place in the form); when the whole form is replaced, the frame is masked.
// Head: masked fields typed and hidden; plain field typed and visible; a second masked
// typing into the same field works; plain typing into it is refused (private_field).
// Before the fix: the flag is ignored, so the name fields show.
// Usage: node scripts/check-mask-typed.mjs <chromium> <expect: head|base>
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
const scratch = mkdtempSync(join(NodeOS.tmpdir(), "mask-typed-"));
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
// Apple-like name inputs, a plain field and a rich editor. The page records the field
// text in data attributes for the check, and re-renders on request like a framework would.
const frame = await serve(() => `<!doctype html><body style="margin:0;background:#fff">
<form id="names" style="position:absolute;left:0;top:10px;width:400px;height:200px">
<input id="first" name="firstName" type="text" style="position:absolute;left:10px;top:0;width:180px;height:30px">
<input id="last" name="lastName" type="text" style="position:absolute;left:210px;top:0;width:180px;height:30px">
<input id="note" type="text" style="position:absolute;left:10px;top:50px;width:380px;height:30px">
<div id="rich" contenteditable="true" style="position:absolute;left:10px;top:100px;width:380px;height:40px;border:1px solid #888"></div>
</form>
<script>
const record = () => { const d = document.body.dataset; const by = window.byId ?? ((id) => document.getElementById(id)); for (const id of ["first", "last", "note"]) d[id] = by(id)?.value ?? ""; d.rich = (by("rich")?.innerText ?? "").trim(); };
document.addEventListener("input", record);
window.rerender = () => { for (const id of ["first", "last", "note"]) { const el = document.getElementById(id); const v = el.value; el.className = "touched"; el.value = ""; el.value = v; el.style.top = (parseInt(el.style.top) + 4) + "px"; } document.getElementById("rich").className = "touched"; record(); };
// Swap: the framework replaces the elements. First and the editor keep their id; last
// comes back with no id, name or autocomplete, in the same place in the form.
window.swap = () => {
  const swapOne = (id, keep) => { const old = document.getElementById(id); const next = old.cloneNode(false); if (!keep) { next.removeAttribute("id"); next.removeAttribute("name"); next.dataset.was = id; } if ("value" in old) next.value = old.value; else next.textContent = old.textContent; next.className = "error"; old.replaceWith(next); };
  swapOne("first", true); swapOne("last", false); swapOne("rich", true);
  window.byId = (id) => document.getElementById(id) ?? document.querySelector('[data-was="' + id + '"]');
  record();
};
// Gone: an error view replaces the whole form, so nothing can match.
window.gone = () => { document.getElementById("names").remove(); const p = document.createElement("p"); p.id = "error"; p.textContent = "Something went wrong"; p.style.cssText = "position:absolute;left:10px;top:150px;margin:0"; document.body.append(p); };
window.byId = (id) => document.getElementById(id);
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
  const focus = (id) => evaluate(`await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [${fid}] }, world: "MAIN", func: (id) => { const el = window.byId(id); el.focus(); if (typeof el.setSelectionRange === "function") el.setSelectionRange(el.value.length, el.value.length); }, args: [${JSON.stringify(id)}] }); return true;`);
  const body = () => evaluate(`return (await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [${fid}] }, func: () => ({ ...document.body.dataset }) }))[0]?.result;`);
  const steps = {};
  const type = (text, mask) => evaluate(`${ready}
    try { const r = await globalThis.__nested.handlers.type({ seat: "s", site: "x", text: ${JSON.stringify(text)}${mask === undefined ? "" : `, mask: ${mask}`} }, serial); return { typed: r.typed === true }; }
    catch (error) { return { refused: code(error) }; }`);
  const inFrame = (name) => evaluate(`await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [${fid}] }, world: "MAIN", func: (name) => window[name](), args: [${JSON.stringify(name)}] }); return true;`);
  const fieldsMasked = () => evaluate(`const walk = await globalThis.__nested.mask(tab.id, ${JSON.stringify(allow)});
    const [frameBox] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => { const r = document.getElementById("widget").getBoundingClientRect(); return [r.left, r.top]; } });
    const [boxes] = await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [${fid}] }, world: "MAIN", func: () => Object.fromEntries([...["first", "last", "note", "rich"].map((id) => [id, window.byId(id)]), ["error", document.getElementById("error")]].filter(([, el]) => el).map(([id, el]) => { const r = el.getBoundingClientRect(); return [id, [r.left + Math.min(r.width / 2, 20), r.top + r.height / 2]]; })) });
    const [ox, oy] = frameBox.result;
    return Object.fromEntries(Object.entries(boxes.result).map(([id, [x, y]]) => [id, (walk.rects ?? []).some(([rx, ry, rw, rh]) => x + ox >= rx && x + ox <= rx + rw && y + oy >= ry && y + oy <= ry + rh)]));`);
  // Synthetic fixture names only.
  await focus("first");
  steps.first = await type("Ada", true);
  await focus("last");
  steps.last = await type("Lovelace", true);
  await focus("note");
  steps.note = await type("hello", undefined);
  await focus("rich");
  steps.rich = await type("Ada", true);
  await sleep(200);
  steps.maskedAfterTyping = await fieldsMasked();
  await inFrame("rerender");
  await sleep(200);
  steps.maskedAfterRerender = await fieldsMasked();
  await inFrame("swap");
  await sleep(200);
  steps.maskedAfterSwap = await fieldsMasked();
  await focus("first");
  steps.firstAgainMasked = await type(" B", true);
  await focus("last");
  steps.lastPlain = await type("x", undefined);
  steps.final = await body();
  steps.maskedEnd = await fieldsMasked();
  await inFrame("gone");
  await sleep(200);
  steps.maskedAfterGone = await fieldsMasked();
  console.log(JSON.stringify(steps));
  const f = steps.final ?? {};
  const a = steps.maskedAfterTyping ?? {}, b = steps.maskedAfterRerender ?? {}, e = steps.maskedEnd ?? {}, w = steps.maskedAfterSwap ?? {}, g = steps.maskedAfterGone ?? {};
  const typedAll = steps.first.typed === true && steps.last.typed === true && steps.note.typed === true && steps.rich.typed === true;
  const checks = expect === "head" ? {
    typedAll,
    namesMaskedAfterTyping: a.first === true && a.last === true && a.rich === true,
    namesMaskedAfterRerender: b.first === true && b.last === true && b.rich === true,
    namesMaskedAfterSwap: w.first === true && w.last === true && w.rich === true,
    plainShows: a.note === false && b.note === false && w.note === false && e.note === false,
    formGoneMasksFrame: g.error === true,
    retypeMasked: steps.firstAgainMasked.typed === true && e.first === true,
    plainIntoMaskedRefused: steps.lastPlain.refused === "private_field" && e.last === true,
    textLanded: f.first === "Ada B" && f.last === "Lovelace" && f.note === "hello" && f.rich === "Ada",
  } : {
    // Before the fix: mask is ignored, so the typed names stay visible.
    namesShow: !(a.first === true && a.last === true),
    namesShowAfterSwap: !(w.first === true && w.last === true),
  };
  console.log(JSON.stringify(checks));
  const pass = Object.values(checks).every((value) => value === true);
  done(pass ? 0 : 1, `${pass ? "PASS" : "FAIL"} mask typed ${expect}`);
} catch (error) {
  done(2, `FAIL at step ${step}: ${error?.stack ?? error}`);
}
