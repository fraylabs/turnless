// #20 fixture: a payment page shaped like X's checkout, in real Chromium (Boat only).
// Top page (127.0.0.1) + a cross-site card frame (localhost, so Chromium puts it in its own process)
// with cc-number / cc-exp / cc-csc inputs; a control that appears after the CVC fill and shifts
// the layout; below it a role=group holding a country button and an Address text input.
// Sequence through the real manager: private hold+fill of each card field, click Address,
// hold, fill. All values are made up and never printed.
// Usage: node addressFocus.fixture.mjs <state-dir> <chromium> <mode>
//   mode normal  : the page leaves focus alone            -> fill works
//   mode steal   : page moves focus to the country button a tick after the input gets it
//   mode prevent : page cancels the pointer so the input never takes focus, button gets it
//   mode guard   : page swaps the input under the pointer  -> the click guard blocks the click
// The last two refusals must carry value-free facts about what the page did with focus.
import * as http from "node:http";
import { AgentBrowserManager } from "./AgentBrowserManager.ts";

if (process.platform !== "linux") throw Error("Boat Linux fixture only");
const [stateDir, executable, mode = "normal"] = process.argv.slice(2);
if (!stateDir || !executable)
  throw Error("usage: node addressFocus.fixture.mjs <state-dir> <chromium> <mode>");
if (!["normal", "steal", "prevent", "guard"].includes(mode)) throw Error("unknown mode");

const events = [];
const frameServer = http.createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end(`<!doctype html><body style="margin:0;padding:10px;font:14px sans-serif"><form>
<input autocomplete="cc-number" style="display:block;box-sizing:border-box;width:220px;height:35px;margin:0 0 5px">
<input autocomplete="cc-exp" style="display:block;box-sizing:border-box;width:220px;height:35px;margin:0 0 5px">
<input autocomplete="cc-csc" style="display:block;box-sizing:border-box;width:220px;height:35px;margin:0">
</form><script>document.querySelector('[autocomplete=cc-csc]').addEventListener('input',()=>parent.postMessage('show-extra','*'))</script></body>`);
});
await new Promise((resolve) => frameServer.listen(0, "127.0.0.1", resolve));
const framePort = frameServer.address().port;
const topServer = http.createServer((req, res) => {
  if (req.url?.startsWith("/event/")) {
    events.push(req.url.slice(7));
    res.end("ok");
    return;
  }
  res.setHeader("content-type", "text/html");
  res.end(`<!doctype html><title>Address focus fixture</title><body style="margin:0;padding:20px;font:14px sans-serif"><form onsubmit="return false">
<iframe src="http://localhost:${framePort}/" style="display:block;width:400px;height:170px;border:0;margin:0"></iframe>
<div id="extra" style="display:none;height:45px"><label><input type="checkbox"> Save my information</label></div>
<div role="group" style="width:300px"><button id="country" type="button" style="display:block;box-sizing:border-box;width:250px;height:40px">Country</button><input id="address" autocomplete="street-address" style="display:block;box-sizing:border-box;width:250px;height:40px"></div>
</form><script>
const log = (s) => fetch('/event/' + s);
window.addEventListener('message', (e) => { if (e.data === 'show-extra') document.getElementById('extra').style.display = 'block'; });
const address = document.getElementById('address'), country = document.getElementById('country');
let gainedAt = 0;
address.addEventListener('focus', () => { gainedAt = performance.now(); log('address-focus'); });
address.addEventListener('blur', () => log('address-blur-' + Math.round(performance.now() - gainedAt)));
const mode = ${JSON.stringify(mode)};
if (mode === 'steal') address.addEventListener('focus', () => setTimeout(() => country.focus(), 0));
if (mode === 'prevent') for (const type of ['pointerdown', 'mousedown']) address.addEventListener(type, (e) => { e.preventDefault(); country.focus(); });
if (mode === 'guard') address.addEventListener('pointerdown', (e) => { if (!e.isTrusted) return; const copy = address.cloneNode(); copy.id = 'address-copy'; address.replaceWith(copy); });
</script></body>`);
});
await new Promise((resolve) => topServer.listen(0, "127.0.0.1", resolve));
const port = topServer.address().port;
const manager = new AgentBrowserManager({ stateDir, executable });
const args = { seat: "seat", site: "local" };
const code = (error) => ({
  code: error?.code ?? "other",
  ...(typeof error?.detail === "string" ? { detail: error.detail } : {}),
});
const out = { mode, cards: [], click: null, hold: null, fill: null };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const allow = [
  `^http://127\\.0\\.0\\.1:${port}([/?#]|$)`,
  `^http://localhost:${framePort}([/?#]|$)`,
];
try {
  await manager.open("test", {
    ...args,
    title: "Address focus fixture",
    url: `http://127.0.0.1:${port}/`,
    allow,
  });
  await sleep(1000);
  await manager.page("test", "screenshot", args);
  const privateFill = async (x, y, value, kind) => {
    try {
      await manager.page("test", "click", { ...args, x, y, button: "left" });
      const held = await manager.page("test", "holdField", args);
      if (held.cardField !== kind) return { ok: false, kind: held.cardField ?? null };
      await manager.page("test", "fillField", {
        ...args,
        tabId: held.tabId,
        nonce: held.nonce,
        origin: held.origin,
        value,
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, ...code(error) };
    }
  };
  // The first click into a fresh cross-process frame can land before it takes focus; a warm-up click
  // (no value) settles that so the card fills below are deterministic.
  await manager.page("test", "click", { ...args, x: 140, y: 47, button: "left" }).catch(() => {});
  await sleep(500);
  for (const [y, value, kind] of [
    [47, "4242424242424242", "cc-number"],
    [87, "1229", "cc-exp"],
    [127, "123", "cc-csc"],
  ])
    out.cards.push(await privateFill(140, y, value, kind));
  await sleep(500);
  await manager.page("test", "screenshot", args);
  // The country button is at y 235..275 after the shift (190 + 45); Address 275..315.
  try {
    const clicked = await manager.page("test", "click", {
      ...args,
      x: 145,
      y: 295,
      button: "left",
    });
    out.click = {
      target: clicked.target,
      hit: clicked.mapping?.hit ?? null,
      clickObserved: clicked.mapping?.clickObserved ?? null,
    };
  } catch (error) {
    out.click = code(error);
  }
  if (out.click?.target) {
    try {
      const held = await manager.page("test", "holdField", args);
      out.hold = { held: true, cardField: held.cardField ?? null };
      try {
        await manager.page("test", "fillField", {
          ...args,
          tabId: held.tabId,
          nonce: held.nonce,
          origin: held.origin,
          value: "fixture-address",
        });
        out.fill = { ok: true };
      } catch (error) {
        out.fill = { ok: false, ...code(error) };
      }
    } catch (error) {
      out.hold = { held: false, ...code(error) };
    }
  }
  await sleep(300);
  out.events = events.slice();
} finally {
  await manager.shutdown();
  topServer.close();
  frameServer.close();
}
console.log(JSON.stringify(out));
const cardsOk = out.cards.length === 3 && out.cards.every((card) => card.ok === true);
// Value-free facts the refusal must carry once the page moved or refused focus (#20).
const FACTS =
  /^tag=button role=none haspopup=no controls=no owns=no lists=0 click=field got=(yes|no) lost=(yes|no) ms=(\d+|none) group=(yes|no) form=(yes|no) guard=(blocked|clear)$/;
const facts = out.hold?.detail ? FACTS.exec(out.hold.detail) : null;
const refused =
  cardsOk && out.click?.target && out.hold?.held === false && out.hold?.code === "list_not_open";
const passed =
  mode === "normal"
    ? cardsOk && out.click?.target && out.fill?.ok === true && out.events.length === 1
    : mode === "guard"
      ? cardsOk && out.click?.code === "click_may_have_landed"
      : mode === "steal"
        ? refused &&
          facts?.[1] === "yes" &&
          facts[2] === "yes" &&
          facts[3] !== "none" &&
          Number(facts[3]) < 5000 &&
          facts[4] === "yes" &&
          facts[5] === "yes" &&
          facts[6] === "clear"
        : refused &&
          facts?.[1] === "no" &&
          facts[2] === "no" &&
          facts[3] === "none" &&
          facts[4] === "yes" &&
          facts[5] === "yes" &&
          facts[6] === "clear";
console.log(passed ? `PASS ${mode}` : `FAIL ${mode}`);
process.exit(passed ? 0 : 1);
