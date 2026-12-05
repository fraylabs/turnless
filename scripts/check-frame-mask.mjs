// Loads the real extension in Chromium, captures a page whose site allows one
// cross-origin child frame (B) and not another (C), and reads the masked pixels.
// First types into a plain field in B, privately fills a name, a tel and a text
// birthday field there and privately picks three birthday dropdowns, all through the
// real handlers; refuses both in C; then checks every private field is masked and
// the typed one shows. Only booleans about the values ever leave the page.
// Usage: node scripts/check-frame-mask.mjs <chromium> <expect: head|base>
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";

const { spawn } = NodeChildProcess;
const { cpSync, mkdtempSync, readFileSync, appendFileSync, existsSync, rmSync, writeFileSync } = NodeFS;
const { createServer } = NodeHttp;
const { tmpdir } = NodeOS;
const { join, dirname } = NodePath;
const { fileURLToPath } = NodeURL;
const { inflateSync } = NodeZlib;

const [browser, expect = "head"] = NodeProcess.argv.slice(2);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(tmpdir(), "frame-mask-"));
const ext = join(scratch, "ext");
cpSync(join(root, "apps/server/src/agentBrowser/extension"), ext, { recursive: true });
appendFileSync(join(ext, "bg.js"), "\nglobalThis.__frameMask = { maskedCapture, handlers, setReady: (fn) => { readySite = fn; } };\n");

const SECRET = "hunter2-known-fixture-value";
// Fixture stand-ins for ActAs values; never personal data.
const TYPED = "Fixture Name";
const FILLS = { name: "Fixture Owner", tel: "5550100", bday: "01/02/2000" };
const PICKS = { month: ["7", "month"], day: ["4", "day"], year: ["1990", "year"] };
const options = (values, label = (v) => v) => `<option value="">-</option>${values.map((v) => `<option value="${v}">${label(v)}</option>`).join("")}`;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => String(from + i));
const serve = (html) =>
  new Promise((resolve) => {
    const server = createServer((_, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html());
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
const frameB = () => `<!doctype html><body style="margin:0;background:#00c800">
<button id="go" style="position:absolute;left:20px;top:20px;width:120px;height:60px;background:#0000c8;border:0">Go</button>
<input id="pw" type="password" style="position:absolute;left:20px;top:120px;width:200px;height:40px;background:#c80000;border:0;color:#c80000">
<input id="name" type="text" autocomplete="name" style="position:absolute;left:20px;top:168px;width:70px;height:24px;padding:0;background:#ff8800;border:0;color:#ff8800">
<input id="nick" type="text" style="position:absolute;left:20px;top:204px;width:70px;height:24px;padding:0;background:#ff8800;border:0;color:#ff8800">
<select id="month" aria-label="Birth month" style="position:absolute;left:20px;top:240px;width:70px;height:24px;appearance:none;background:#ff8800;border:0;color:#ff8800">${options(range(1, 12), (v) => MONTHS[v - 1])}</select>
<select id="d" style="position:absolute;left:100px;top:240px;width:70px;height:24px;appearance:none;background:#ff8800;border:0;color:#ff8800">${options(range(1, 31))}</select>
<select id="y" style="position:absolute;left:180px;top:240px;width:70px;height:24px;appearance:none;background:#ff8800;border:0;color:#ff8800">${options(range(1950, 2010))}</select>
<input id="tel" type="tel" autocomplete="tel" style="position:absolute;left:100px;top:168px;width:70px;height:24px;padding:0;background:#ff8800;border:0;color:#ff8800">
<input id="bday" type="text" autocomplete="bday" style="position:absolute;left:180px;top:168px;width:70px;height:24px;padding:0;background:#ff8800;border:0;color:#ff8800">
<script>document.getElementById("pw").value=${JSON.stringify(SECRET)}</script></body>`;
const frameC = () => `<!doctype html><body style="margin:0;background:#c8c800"><button style="width:120px;height:60px">C</button>
<input id="cfield" type="tel" style="position:absolute;left:20px;top:100px;width:120px;height:30px"></body>`;
const b = await serve(frameB);
const c = await serve(frameC);
const top = await serve(() => `<!doctype html><body style="margin:0;background:#ffffff">
<iframe id="b" width="300" height="300" src="http://127.0.0.1:${b.port}/" style="position:absolute;left:40px;top:40px;width:300px;height:300px;border:0"></iframe>
<iframe id="c" width="300" height="200" src="http://127.0.0.1:${c.port}/" style="position:absolute;left:400px;top:40px;width:300px;height:200px;border:0"></iframe>
<input id="topfield" type="text" style="position:absolute;left:40px;top:360px;width:200px;height:30px"></body>`);
const servers = [top, b, c];
const allow = [top.port, b.port].map((port) => `^http://127\\.0\\.0\\.1:${port}([/?#]|$)`);

const profile = join(scratch, "profile");
const chrome = spawn(browser, [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run",
  `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--window-size=800,600",
  `--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--enable-unsafe-extension-debugging",
  `http://127.0.0.1:${top.port}/`,
], { stdio: ["ignore", "ignore", "pipe"] });
let stderr = "";
chrome.stderr.on("data", (d) => (stderr += d));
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
  // The extension blocks every page a seat has not opened, and Chrome collapses blocked
  // frames. Allow the three fixture origins for this test, then reload.
  await sleep(1500); // the worker settles after attach
  step = "allow rule";
  const open = await send("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression: `(async () => {
    await chrome.declarativeNetRequest.updateSessionRules({ addRules: [{ id: 9001, priority: 9,
      action: { type: "allow" }, condition: { regexFilter: "^http://127\\\\.0\\\\.0\\\\.1:", resourceTypes: ["main_frame", "sub_frame"] } }] });
    const [tab] = await chrome.tabs.query({ url: "http://127.0.0.1:${top.port}/*" });
    void chrome.tabs.reload(tab.id);
    return true;
  })()` }, sessionId);
  if (open.exceptionDetails) done(2, `FAIL allow rule: ${open.exceptionDetails.exception?.description ?? open.exceptionDetails.text}`);
  await sleep(2000); // frames load
  step = "typing";
  // Trusted clicks focus each field, as a seat's browser_click would.
  const { targetInfos } = await send("Target.getTargets");
  const pageTarget = targetInfos.find((t) => t.type === "page" && t.url.startsWith(`http://127.0.0.1:${top.port}/`));
  if (!pageTarget) done(2, "FAIL no page target");
  const { sessionId: pageSession } = await send("Target.attachToTarget", { targetId: pageTarget.targetId, flatten: true });
  const clickAtPoint = async (x, y) => {
    for (const type of ["mousePressed", "mouseReleased"])
      await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, pageSession);
    await sleep(300);
  };
  const run = async (body) => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression: `(async () => {
      const [tab] = await chrome.tabs.query({ url: "http://127.0.0.1:${top.port}/*" });
      const allow = ${JSON.stringify(allow)};
      globalThis.__frameMask.setReady(async () => ({ tab: await chrome.tabs.get(tab.id), entry: { allow } }));
      const h = globalThis.__frameMask.handlers, serial = (fn) => fn(), seat = { seat: "s", site: "x" };
      const code = (error) => (/^[a-z_]{1,40}$/.test(String(error?.message)) ? error.message : "other");
      const fill = async (value, part) => {
        try {
          const held = await h.holdField(seat, serial);
          await h.fillField({ ...seat, tabId: held.tabId, nonce: held.nonce, origin: held.origin, value, ...(part ? { part } : {}) }, serial);
          return { filled: true, origin: held.origin };
        } catch (error) { return { refused: code(error) }; }
      };
      const type = async (text) => { try { await h.type({ ...seat, text }, serial); return { typed: true }; } catch (error) { return { refused: code(error) }; } };
      ${body}
    })()` }, sessionId);
    if (exceptionDetails) done(2, `FAIL typing threw: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    return result.value;
  };
  const steps = {};
  await clickAtPoint(40 + 55, 40 + 216);
  steps.nick = await run(`return type(${JSON.stringify(TYPED)});`);
  await clickAtPoint(40 + 55, 40 + 180);
  steps.name = await run(`return fill(${JSON.stringify(FILLS.name)});`);
  await clickAtPoint(40 + 135, 40 + 180);
  steps.tel = await run(`return fill(${JSON.stringify(FILLS.tel)});`);
  await clickAtPoint(40 + 215, 40 + 180);
  steps.bday = await run(`return fill(${JSON.stringify(FILLS.bday)});`);
  // Focus each dropdown from the field before it with Tab, so no popup opens.
  for (const [key, from] of [["month", [40 + 55, 40 + 216]], ["day", null], ["year", null]]) {
    if (from) await clickAtPoint(...from);
    for (const type of ["keyDown", "keyUp"])
      await send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 }, pageSession);
    await sleep(200);
    steps[key] = await run(`return fill(${JSON.stringify(PICKS[key][0])}, ${JSON.stringify(PICKS[key][1])});`);
  }
  await clickAtPoint(400 + 80, 40 + 115);
  steps.cType = await run(`return type(${JSON.stringify(TYPED)});`);
  steps.cFill = await run(`return fill(${JSON.stringify(FILLS.tel)});`);
  // Compare in the page; only whether each value landed comes back.
  steps.landed = await run(`
    const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
    const idOf = (port) => frames.find((f) => f.url.startsWith("http://127.0.0.1:" + port + "/"))?.frameId;
    const read = async (frameId, func, args) => (await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [frameId] }, func, args }))[0]?.result;
    const same = (id, want) => document.getElementById(id).value === want;
    const picked = (id, want) => document.getElementById(id).value === want;
    const empty = (id) => document.getElementById(id).value === "";
    return {
      nick: await read(idOf(${b.port}), same, ["nick", ${JSON.stringify(TYPED)}]),
      name: await read(idOf(${b.port}), same, ["name", ${JSON.stringify(FILLS.name)}]),
      month: await read(idOf(${b.port}), picked, ["month", "7"]),
      day: await read(idOf(${b.port}), picked, ["d", "4"]),
      year: await read(idOf(${b.port}), picked, ["y", "1990"]),
      tel: await read(idOf(${b.port}), same, ["tel", ${JSON.stringify(FILLS.tel)}]),
      bday: await read(idOf(${b.port}), same, ["bday", ${JSON.stringify(FILLS.bday)}]),
      cEmpty: await read(idOf(${c.port}), empty, ["cfield"]),
      topEmpty: await read(0, empty, ["topfield"]),
    };`);
  const stripOrigin = ({ origin, ...rest }) => ({ ...rest, ...(origin ? { frameOrigin: origin === `http://127.0.0.1:${b.port}` } : {}) });
  for (const key of ["nick", "name", "tel", "bday", "month", "day", "year", "cType", "cFill"]) steps[key] = stripOrigin(steps[key]);
  console.log(JSON.stringify({ typing: steps }));
  step = "capture";
  const expression = `(async () => {
    const [tab] = await chrome.tabs.query({ url: "http://127.0.0.1:${top.port}/*" });
    const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
    const [probe] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => ({
      href: location.href, visibility: document.visibilityState, ready: document.readyState, inner: [innerWidth, innerHeight],
      boxes: [...document.querySelectorAll("iframe")].map((f) => { const r = f.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; }),
      bodyBg: getComputedStyle(document.body).backgroundColor,
      html: document.documentElement.outerHTML.slice(0, 600),
      css: [...document.querySelectorAll("iframe")].map((f) => { const s = getComputedStyle(f); return [s.display, s.position, s.width, s.height, s.visibility, f.offsetWidth, f.offsetHeight, f.getClientRects().length]; }),
      bodyBox: [document.body.offsetWidth, document.body.offsetHeight],
    }) });
    const info = { tab: { id: tab.id, active: tab.active, windowId: tab.windowId, status: tab.status }, probe: probe?.result, frameUrls: frames.map((f) => [f.frameId, f.parentFrameId, f.url]) };
    const shot = await globalThis.__frameMask.maskedCapture({ allow: ${JSON.stringify(allow)} }, tab);
    const bytes = new Uint8Array(await (await shot.canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
    let binary = ""; for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
    return JSON.stringify({ info, png: btoa(binary), frames: frames.length, blackedOutFrames: shot.after.blackedOutFrames, shown: shot.after.shownFrames?.length ?? null, afterJson: JSON.stringify(shot.after) });
  })()`;
  const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (exceptionDetails) done(2, `FAIL capture threw: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
  const out = JSON.parse(result.value);
  if (out.afterJson.includes(SECRET)) done(1, "FAIL walk result carries the password value");
  if (Object.values(FILLS).some((value) => out.afterJson.includes(value))) done(1, "FAIL walk result carries a filled value");
  const png = Buffer.from(out.png, "base64");
  if (NodeProcess.env.FRAME_MASK_SHOT) writeFileSync(NodeProcess.env.FRAME_MASK_SHOT, png);
  console.log(JSON.stringify(out.info));
  const walk = JSON.parse(out.afterJson);
  console.log(JSON.stringify({ walked: walk.walked, rects: walk.rects, openFrames: walk.openFrames, shownFrames: walk.shownFrames, width: walk.width, height: walk.height, dpr: walk.dpr }));
  // Minimal PNG decode (8-bit RGB/RGBA).
  let p = 8, data = [], w, h, color;
  while (p < png.length) {
    const n = png.readUInt32BE(p), kind = png.toString("latin1", p + 4, p + 8), v = png.subarray(p + 8, p + 8 + n);
    if (kind === "IHDR") { w = v.readUInt32BE(0); h = v.readUInt32BE(4); color = v[9]; }
    if (kind === "IDAT") data.push(v);
    p += 12 + n;
  }
  const ch = color === 6 ? 4 : 3, stride = w * ch, raw = inflateSync(Buffer.concat(data));
  const px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y += 1) {
    const f = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i += 1) {
      const x = raw[y * (stride + 1) + 1 + i];
      const a = i >= ch ? px[y * stride + i - ch] : 0, u = y ? px[(y - 1) * stride + i] : 0, ul = y && i >= ch ? px[(y - 1) * stride + i - ch] : 0;
      const pa = Math.abs(u - ul), pb = Math.abs(a - ul), pc = Math.abs(a + u - 2 * ul);
      px[y * stride + i] = (x + [0, a, u, (a + u) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? u : ul][f]) & 255;
    }
  }
  let blacks = 0;
  for (let i = 0; i < px.length; i += ch) if (px[i] === 0 && px[i + 1] === 0 && px[i + 2] === 0) blacks += 1;
  console.log(JSON.stringify({ color, blacks, total: w * h }));
  const at = (x, y) => [...px.subarray(y * stride + x * ch, y * stride + x * ch + 3)];
  const black = (x, y) => at(x, y).every((v) => v === 0);
  const looks = {
    page: at(20, 20), // top page background
    bBackground: at(40 + 250, 40 + 100), // frame B background
    bButton: at(40 + 80, 40 + 50), // frame B button
    bPassword: at(40 + 120, 40 + 140), // frame B password field
    cFrame: at(400 + 150, 40 + 150), // frame C
    bNick: at(40 + 55, 40 + 216), // frame B typed plain field
    bName: at(40 + 55, 40 + 180), // frame B filled name field
    bTel: at(40 + 135, 40 + 180), // frame B filled tel field
    bBday: at(40 + 215, 40 + 180), // frame B filled birthday field
  };
  console.log(JSON.stringify({ expect, width: w, height: h, frames: out.frames, blackedOutFrames: out.blackedOutFrames, shown: out.shown, looks }));
  const checks = {
    pageShows: !black(20, 20),
    passwordBlack: black(40 + 120, 40 + 140) && black(40 + 25, 40 + 125) && black(40 + 215, 40 + 155),
    cBlack: black(400 + 150, 40 + 150) && black(400 + 60, 40 + 30) && black(400 + 5, 40 + 5) && black(400 + 295, 40 + 195),
    bButtonShows: !black(40 + 80, 40 + 50),
    bBackgroundShows: !black(40 + 250, 40 + 100),
    nickShows: !black(40 + 55, 40 + 216),
    nameBlack: black(40 + 55, 40 + 180) && black(40 + 22, 40 + 170) && black(40 + 88, 40 + 190),
    picksBlack: [20, 100, 180].every((left) => black(40 + left + 35, 40 + 252) && black(40 + left + 2, 40 + 242) && black(40 + left + 68, 40 + 262)),
    telBlack: black(40 + 135, 40 + 180) && black(40 + 102, 40 + 170) && black(40 + 168, 40 + 190),
    bdayBlack: black(40 + 215, 40 + 180) && black(40 + 182, 40 + 170) && black(40 + 248, 40 + 190),
  };
  console.log(JSON.stringify(checks));
  // The frame case is in both: B shows with its secrets masked, C stays black.
  const frames31 = checks.pageShows && checks.passwordBlack && checks.cBlack && checks.bButtonShows && checks.bBackgroundShows && out.blackedOutFrames === 1;
  const t = steps, landed = t.landed ?? {};
  const refusedInC = t.cType.refused === "inside_frame" && t.cFill.refused === "inside_frame" && landed.cEmpty === true && landed.topEmpty === true;
  const want = expect === "head"
    ? frames31 && t.nick.typed === true && ["name", "tel", "bday", "month", "day", "year"].every((key) => t[key].filled === true && t[key].frameOrigin === true) &&
      ["nick", "name", "tel", "bday", "month", "day", "year"].every((key) => landed[key] === true) && refusedInC &&
      checks.nickShows && checks.nameBlack && checks.telBlack && checks.bdayBlack && checks.picksBlack
    : frames31 && ["nick", "name", "tel", "bday", "month", "day", "year"].every((key) => t[key].refused !== undefined && landed[key] === false) &&
      landed.cEmpty === true && landed.topEmpty === true;
  done(want ? 0 : 1, `${want ? "PASS" : "FAIL"} frame mask ${expect}`);
} catch (error) {
  done(2, `FAIL harness: ${error?.message}\n${stderr.slice(-2000)}`);
}
