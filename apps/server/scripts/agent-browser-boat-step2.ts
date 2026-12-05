// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalTimers:off globalDate:off preferSchemaOverJson:off - a standalone Boat test driver.
// Boat-only check of the seat tools in the bundled agent browser, through the
// real manager and extension, on local pages only (made-up hostnames, never a
// real site): a probe page, then a fake Stripe sign-in run end to end through
// browser_secret_fill and key capture against a fake local vault, with plain
// Chromium beside it. Fake values only. Run by scripts/agent-browser-boat-check.sh step2.
//
//   node apps/server/scripts/agent-browser-boat-step2.ts <chrome-linux dir> <work dir> <out dir>
import * as NodeChildProcess from "node:child_process";
import { createHash } from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import type { ThreadId } from "@t3tools/contracts";

import { AgentBrowserManager } from "../src/agentBrowser/AgentBrowserManager.ts";
import * as seatTools from "../src/agentBrowser/seatTools.ts";
import { setMcpProviderSession } from "../src/mcp/McpProviderSession.ts";
import type { SiteSignInConfig } from "../src/mcp/toolkits/board/computerUsePurposeConfig.ts";
import {
  assertLocalHosts,
  assertLocalUrl,
  type LocalHost,
  localHttps,
  requestHost,
} from "./agent-browser-boat-local.ts";

const [chromeArg, workArg, outArg] = process.argv.slice(2);
if (!chromeArg || !workArg || !outArg)
  throw new Error("usage: <chrome-linux dir> <work dir> <out dir>");
const executable = NodePath.join(NodePath.resolve(chromeArg), "chrome");
const workDir = NodePath.resolve(workArg);
const outDir = NodePath.resolve(outArg);
const company = "boat-step2";
const SEAT = "seat-one" as ThreadId;
NodeFS.mkdirSync(outDir, { recursive: true });

const results: Array<{ check: string; pass: boolean; detail?: unknown }> = [];
const record = (check: string, pass: boolean, detail?: unknown) => {
  results.push({ check, pass, ...(detail === undefined ? {} : { detail }) });
  console.log(
    `${pass ? "PASS" : "FAIL"} ${check}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`,
  );
  // Written after every check so a run cut off by the job timeout still leaves its results.
  NodeFS.writeFileSync(
    NodePath.join(outDir, "results-step2.json"),
    `${JSON.stringify(results, null, 2)}\n`,
  );
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => "none",
    (error: Error & { code?: string }) => error.code ?? error.message,
  );

// Fake values only, made up for this page.
const FAKE_EMAIL = "boat-check@example.invalid";
const FAKE_PASSWORD = "boat-fake-password-1";
const OLD_KEY = `boat_fake_old_${"0123456789".repeat(4)}`;
const NEW_KEY = `boat_fake_new_${"abcdefghij".repeat(4)}`;
const TWIN_A = `boat_fake_twa_${"klmnopqrst".repeat(4)}`;
const TWIN_B = `boat_fake_twb_${"uvwxyzABCD".repeat(4)}`;
const FAKE_CODE = "424242";
const FAKE_SECRET_KEY = `sk_test_boatfake${"QRSTUVWXYZ".repeat(4)}`;
const SVG_KEY = `boat_fake_svg_${"EFGHIJKLMN".repeat(4)}`;
const SHADOW_KEY = `boat_fake_shd_${"OPQRSTUVWX".repeat(4)}`;
const SRCDOC_KEY = `boat_fake_src_${"YZabcdefgh".repeat(4)}`;
const NESTED_KEY = `boat_fake_nst_${"ijklmnopqr".repeat(4)}`;
const BLANK_KEY = `boat_fake_blk_${"stuvwxyzAB".repeat(4)}`;
const FRAMED_SHADOW_KEY = `boat_fake_fsh_${"CDEFGHIJKL".repeat(4)}`;
const LOGIN_PATH = "/company/boat/fake-stripe-login";
const KEY_PATH = "/company/boat/fake-stripe-secret-key";

/** Fixed boxes on the test page, in CSS pixels. */
const BOX = {
  password: [40, 40, 300, 36],
  plain: [400, 40, 300, 36],
  email: [40, 100, 300, 36],
  name: [40, 160, 300, 36],
  oldKey: [40, 220, 640, 30],
  reveal: [40, 280, 160, 36],
  revealTwo: [400, 280, 160, 36],
  newKey: [40, 330, 640, 30],
  twinB: [40, 380, 640, 30],
  frameOk: [40, 440, 300, 120],
  frameBlocked: [400, 440, 300, 120],
} as const;
const center = ([x, y, w, h]: readonly number[]) => ({
  x: Math.round(x! + w! / 2),
  y: Math.round(y! + h! / 2),
});
/** The part of a key box the key's own text always covers: its first 300 px, inside the line. */
const keyText = ([x, y]: readonly number[]) => [x! + 2, y! + 2, 300, 14] as const;
const at = ([x, y, w, h]: readonly number[]) =>
  `position:absolute;left:${x}px;top:${y}px;width:${w}px;height:${h}px;box-sizing:border-box;margin:0`;

const events: Array<Record<string, string>> = [];
const frameRequests: Array<{ host: string; path: string }> = [];
const page = (
  frameOrigin: string,
  blockedOrigin: string,
) => `<!doctype html><title>step2 probe</title>
<style>body{margin:0;height:3000px;font:16px sans-serif;background:#fff}input,button,div{font-size:16px}</style>
<input id="password" type="password" value="${FAKE_PASSWORD}" style="${at(BOX.password)}">
<div id="plain" style="${at(BOX.plain)};background:#fff;color:#000">plain visible text</div>
<input id="email" type="email" style="${at(BOX.email)}">
<form id="form" onsubmit="event.preventDefault();report({submit:'1'})">
  <input id="name" type="text" style="${at(BOX.name)}">
  <button id="go" type="submit" style="position:absolute;left:400px;top:160px;width:160px;height:36px">Go</button>
</form>
<button id="trusted-test" style="position:absolute;left:750px;top:40px;width:160px;height:36px">Trusted test</button>
<button id="frame-reveal" style="position:absolute;left:750px;top:100px;width:160px;height:36px">Frame reveal</button>
<button id="shadow-reveal" style="position:absolute;left:750px;top:160px;width:160px;height:36px">Shadow reveal</button>
<a id="navigate" href="/probe?navproof=1" style="position:absolute;left:750px;top:220px;width:160px;height:36px">Navigate</a>
<iframe id="same-frame" srcdoc="<body></body>" style="position:absolute;left:950px;top:40px;width:400px;height:60px"></iframe>
<div id="closed-host" style="position:absolute;left:950px;top:110px"></div>
<div id="old-key" style="${at(BOX.oldKey)}">${OLD_KEY}</div>
<button id="reveal" style="${at(BOX.reveal)}" onclick="show('new-key','${NEW_KEY}',${BOX.newKey[1]})">Reveal</button>
<button id="reveal-two" style="${at(BOX.revealTwo)}" onclick="show('twin-a','${TWIN_A}',${BOX.newKey[1]});show('twin-b','${TWIN_B}',${BOX.twinB[1]})">Reveal two</button>
<iframe src="${frameOrigin}/frame-ok" style="${at(BOX.frameOk)}"></iframe>
<iframe src="${blockedOrigin}/frame-blocked" style="${at(BOX.frameBlocked)}"></iframe>
<script>
const report = (fields) => fetch('/event?' + new URLSearchParams(fields));
if (location.search === '?navproof=1') report({navProof:'true'});
const show = (id, text, top) => { document.getElementById(id)?.remove();
  const box = document.createElement('div'); box.id = id; box.tabIndex = 0; box.textContent = text;
  box.style.cssText = 'position:absolute;left:40px;top:' + top + 'px;width:640px;height:30px';
  document.body.append(box); };
document.getElementById('name').addEventListener('input', (e) => report({ name: e.target.value }));
// The filled value is compared here and never sent; only whether it matched.
document.getElementById('email').addEventListener('input', (e) =>
  report({ emailMatches: String(e.target.value === ${JSON.stringify(FAKE_EMAIL)}) }));
document.getElementById('password').addEventListener('input', (e) =>
  report({ passwordMatches: String(e.target.value === ${JSON.stringify(FAKE_PASSWORD)}) }));
addEventListener('scroll', () => report({ scrollY: String(Math.round(scrollY)) }));
document.getElementById('go').addEventListener('click', () => report({ goClicked: '1' }));
const closed = document.getElementById('closed-host').attachShadow({mode:'closed'});
document.getElementById('trusted-test').addEventListener('click', e => report({trustedClick:String(e.isTrusted && navigator.userActivation.isActive)}));
document.getElementById('frame-reveal').addEventListener('click', () => { report({frameReveal:'true'}); document.getElementById('same-frame').contentDocument.body.textContent = 'frame_fake_' + 'D'.repeat(48); report({frameWritten:'true'}); });
document.getElementById('shadow-reveal').addEventListener('click', () => { report({shadowReveal:'true'}); setTimeout(() => {closed.textContent = 'shadow_fake_' + 'E'.repeat(48); report({shadowWritten:'true'})}, 700); });
</script>`;

/** Inline SVG and MathML (as real sign-in pages have), with key text in the SVG and in a closed shadow root. */
const SHAPES_BOX = {
  svg: [40, 40, 640, 40],
  math: [40, 100, 300, 40],
  shadow: [40, 160, 640, 30],
  plain: [40, 220, 300, 36],
} as const;
const shapesPage = `<!doctype html><title>shapes probe</title>
<style>body{margin:0;font:16px sans-serif;background:#fff}div{font-size:16px}</style>
<svg style="${at(SHAPES_BOX.svg)}" viewBox="0 0 640 40"><circle cx="10" cy="20" r="8"/><text x="24" y="26" font-size="16">${SVG_KEY}</text></svg>
<math style="${at(SHAPES_BOX.math)}"><mi>x</mi><mo>+</mo><mn>1</mn></math>
<div id="shadow-host" style="${at(SHAPES_BOX.shadow)}"></div>
<div id="plain" style="${at(SHAPES_BOX.plain)};background:#fff;color:#000">plain visible text</div>
<script>document.getElementById('shadow-host').attachShadow({ mode: 'closed' }).innerHTML = '<div>${SHADOW_KEY}</div>';</script>`;

/**
 * What a big sign-in app has that the probe pages don't: same-origin srcdoc and
 * about:blank frames (one nested, one with a closed shadow root made in the frame's
 * own realm), a frame inside a shadow root, a sandboxed frame, thousands of
 * elements, and big inline script, JSON, style, template and noscript text full of
 * key-like runs that never renders.
 */
const SPA_BOX = {
  srcdoc: [40, 40, 640, 60],
  nested: [40, 120, 640, 30],
  blank: [40, 170, 640, 60],
  framedShadow: [40, 250, 640, 30],
  sandboxed: [400, 300, 280, 40],
  plain: [40, 300, 300, 36],
} as const;
const frameDoc = (body: string) =>
  `<style>body{margin:0;font:16px sans-serif;background:#fff}div{height:30px}iframe{border:0;display:block}</style>${body}`;
const inlineRuns = Array.from(
  { length: 4000 },
  (_, i) => `boat_fake_blob_${i}_${"Zz9".repeat(20)}`,
).join(" ");
const spaPage = `<!doctype html><title>app probe</title>
<style>body{margin:0;font:16px sans-serif;background:#fff}div{font-size:16px}iframe{border:0;display:block}
.bg{background:url("data:image/png;base64,${"QUJD".repeat(600)}")}</style>
<script>window.__boatBlob = ${JSON.stringify(inlineRuns)};</script>
<script type="application/json" id="state">${JSON.stringify({ tokens: inlineRuns.split(" ").slice(0, 500) })}</script>
<template><div>${SRCDOC_KEY}</div></template>
<noscript><div>${NESTED_KEY}</div></noscript>
<iframe id="srcdoc" style="${at(SPA_BOX.srcdoc)}"></iframe>
<iframe id="nested" style="${at(SPA_BOX.nested)}"></iframe>
<iframe id="blank" style="${at(SPA_BOX.blank)}"></iframe>
<div id="framed-shadow" style="${at(SPA_BOX.framedShadow)}"></div>
<iframe id="sandboxed" sandbox="" style="${at(SPA_BOX.sandboxed)}"></iframe>
<div id="plain" style="${at(SPA_BOX.plain)};background:#fff;color:#000">plain visible text</div>
<div id="many" style="position:absolute;left:0;top:2000px"></div>
<script>
const doc = (body) => ${JSON.stringify(frameDoc("@@"))}.replace("@@", body);
document.getElementById('srcdoc').srcdoc = doc(${JSON.stringify(`<div>${SRCDOC_KEY}</div><div>plain frame text</div>`)});
document.getElementById('nested').srcdoc = doc('<iframe id="inner" style="width:640px;height:30px"></iframe>' +
  '<script>document.getElementById("inner").srcdoc = ' + ${JSON.stringify(JSON.stringify(frameDoc(`<div>${NESTED_KEY}</div>`)))} + ';<' + '/script>');
const blank = document.getElementById('blank').contentDocument;
blank.open(); blank.write(doc('<div id="host"></div><div>plain frame text</div>')); blank.close();
blank.getElementById('host').attachShadow({ mode: 'closed' }).innerHTML = ${JSON.stringify(`<div style="height:30px">${BLANK_KEY}</div>`)};
const inShadow = document.createElement('iframe');
inShadow.style.cssText = 'border:0;display:block;width:640px;height:30px';
inShadow.srcdoc = doc(${JSON.stringify(`<div>${FRAMED_SHADOW_KEY}</div>`)});
document.getElementById('framed-shadow').attachShadow({ mode: 'open' }).append(inShadow);
document.getElementById('sandboxed').srcdoc = doc('<div>sandboxed frame</div>');
const many = document.getElementById('many');
for (let i = 0; i < 3000; i++) { const d = document.createElement('span'); d.className = 'bg'; d.textContent = 'item ' + i; many.append(d); }
</script>`;

/** A fake Stripe sign-in: email and password, then a code, then a dashboard that reveals a key. */
const LOGIN_BOX = {
  email: [40, 40, 300, 36],
  password: [40, 100, 300, 36],
  submit: [40, 160, 160, 36],
  code: [40, 40, 300, 36],
  oldKey: [40, 40, 640, 30],
  reveal: [40, 100, 160, 36],
  newKey: [40, 160, 640, 30],
} as const;
const fakeStripePage = (path: string, origin: (host: LocalHost) => string) => {
  const report = `const report = (fields) => fetch('/event?' + new URLSearchParams({ page: ${JSON.stringify(path)}, ...fields }));`;
  if (path === "/login")
    return `<!doctype html><title>Fake Stripe sign in</title><style>body{margin:0;font:16px sans-serif}</style>
<form id="form" onsubmit="event.preventDefault();report({submit:'login'});location='/code'">
  <input id="email" type="email" style="${at(LOGIN_BOX.email)}">
  <input id="password" type="password" style="${at(LOGIN_BOX.password)}">
  <button id="go" type="submit" style="${at(LOGIN_BOX.submit)}">Continue</button>
</form>
<iframe src="${origin("js.fake-stripe.test")}/frame" style="${at([400, 40, 300, 100])}"></iframe>
<iframe src="${origin("captcha.fake-captcha.test")}/frame" style="${at([400, 160, 300, 100])}"></iframe>
<iframe src="${origin("blocked.test")}/tracker" style="${at([400, 280, 300, 100])}"></iframe>
<script>${report}
// Filled values are compared here and never sent; only whether they matched.
document.getElementById('email').addEventListener('input', (e) =>
  report({ emailMatches: String(e.target.value === ${JSON.stringify(FAKE_EMAIL)}) }));
document.getElementById('password').addEventListener('input', (e) =>
  report({ passwordMatches: String(e.target.value === ${JSON.stringify(FAKE_PASSWORD)}) }));
</script>`;
  if (path === "/code")
    return `<!doctype html><title>Fake Stripe code</title><style>body{margin:0;font:16px sans-serif}</style>
<form onsubmit="event.preventDefault();report({submit:'code'});location='/dashboard'">
  <input id="code" type="text" inputmode="numeric" autocomplete="one-time-code" style="${at(LOGIN_BOX.code)}">
</form>
<script>${report}
document.getElementById('code').addEventListener('input', (e) =>
  report({ codeMatches: String(e.target.value === ${JSON.stringify(FAKE_CODE)}) }));
</script>`;
  return `<!doctype html><title>Fake Stripe dashboard</title><style>body{margin:0;font:16px sans-serif}</style>
<div id="old-key" style="${at(LOGIN_BOX.oldKey)}">${OLD_KEY}</div>
<button id="reveal" style="${at(LOGIN_BOX.reveal)}" onpointerdown="const d=document.createElement('div');d.id='new-key';d.textContent='${FAKE_SECRET_KEY}';d.style.cssText='${at(LOGIN_BOX.newKey)}';this.replaceWith(d)">Reveal test key</button>`;
};

/**
 * A small look-alike of ActAs's public sign-in page, the one where a screenshot
 * hung live: a strict CSP, a muted looping video with a poster, an SVG filter,
 * and a captcha widget whose frame sits in a closed shadow root. Fake values only.
 */
const ACTAS_BOX = {
  email: [40, 80, 300, 30],
  password: [40, 120, 300, 30],
  widget: [40, 160, 300, 65],
  video: [40, 240, 320, 180],
} as const;
const actasCsp = (origin: (host: LocalHost) => string) =>
  `default-src 'self'; script-src 'self' 'unsafe-inline' ${origin("captcha.fake-captcha.test")}; frame-src ${origin("captcha.fake-captcha.test")}; style-src 'self' 'unsafe-inline' ${origin("fonts.fake-fonts.test")}; img-src 'self' data:; media-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`;
const actasPage = (
  origin: (host: LocalHost) => string,
) => `<!doctype html><title>Sign in (fake)</title>
<link rel="stylesheet" href="${origin("fonts.fake-fonts.test")}/css">
<style>body{margin:0;font:16px sans-serif;background:#fff}input{box-sizing:border-box}.glow{filter:url(#soft)}</style>
<svg width="0" height="0" style="position:absolute"><filter id="soft"><feGaussianBlur stdDeviation="2"/></filter></svg>
<h1 class="glow" style="margin:20px 40px">Sign in</h1>
<input type="email" value="fake@example.test" style="${at(ACTAS_BOX.email)}"><input type="password" value="fake-pass-actas" style="${at(ACTAS_BOX.password)}">
<div id="widget" style="${at(ACTAS_BOX.widget)}"></div>
<video muted loop autoplay playsinline controls preload="metadata" poster="/poster.svg" style="${at(ACTAS_BOX.video)}">
<source src="/demo.webm" type="video/webm"><source src="/demo.mp4" type="video/mp4"></video>
<script src="${origin("captcha.fake-captcha.test")}/api.js"></script>
<script>turnstile.render(document.getElementById('widget'))</script>`;
const fakeCaptchaApi = (origin: (host: LocalHost) => string) =>
  `window.turnstile={render(el){const h=document.createElement('div');const f=document.createElement('iframe');f.src=${JSON.stringify(`${origin("captcha.fake-captcha.test")}/widget`)};f.style.cssText='width:300px;height:65px;border:0';h.attachShadow({mode:'closed'}).append(f);el.append(h)}};`;

let local: Awaited<ReturnType<typeof localHttps>>;
// A dashboard shell that stays white until its script draws, like Stripe's
// dashboard booting after a restored session.
const slowPage = `<!doctype html><title>slow probe</title><body style="margin:0;background:#fff">
<script>setTimeout(() => { document.body.innerHTML = '<div style="position:fixed;inset:0;background:#123"><p style="color:#fff">dashboard</p></div>'; }, 900);</script>`;

// A dashboard behind a saved session, like Stripe's: it needs the restored cookie
// and localStorage, shows a loading mark while two data requests run (one more
// fails), then draws. Fake values only.
const BOOT_LOGIN_PATH = "/company/boat/boot/login";
const BOOT_SESSION_PATH = "/company/boat/boot/session";
const bootPage = `<!doctype html><title>boot probe</title>
<style>body{margin:0;background:#fff}@keyframes spin{to{transform:rotate(360deg)}}</style>
<body><div style="position:fixed;left:50%;top:50%;width:24px;height:24px;margin:-12px;border:3px solid #ccc;border-top-color:#555;border-radius:50%;animation:spin 1s linear infinite"></div>
<script>
if (localStorage.getItem('boot-fake') === 'fake-1' && document.cookie.includes('boot_fake=fake-2')) {
  fetch('/boot-missing').catch(() => {});
  fetch('/boot-api?ms=1500').then(() => fetch('/boot-api?ms=1000')).then(() => {
    document.body.innerHTML = '<div style="position:fixed;inset:0;background:#123">' + '<p style="color:#fff;margin:4px">row</p>'.repeat(60) + '</div>';
  });
} else document.body.innerHTML = '<p>signed out</p>';
</script>`;

const localPages = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
  const host = requestHost(request);
  const url = new URL(request.url ?? "/", "https://x");
  if (url.pathname === "/event") {
    events.push({ host, ...Object.fromEntries(url.searchParams) });
    response.end("ok");
    return;
  }
  response.setHeader("Content-Type", "text/html");
  if (host === "probe.test") {
    response.end(page(local.origin("frames.test"), local.origin("blocked.test")));
    return;
  }
  if (host === "shapes.test" && url.pathname === "/boot-api") {
    setTimeout(() => response.end("ok"), Number(url.searchParams.get("ms")));
    return;
  }
  if (host === "shapes.test" && url.pathname === "/boot-missing") {
    response.statusCode = 404;
    response.end("missing");
    return;
  }
  if (host === "shapes.test" && url.pathname === "/boot") {
    response.end(bootPage);
    return;
  }
  if (host === "shapes.test") {
    response.end(
      url.pathname === "/spa" ? spaPage : url.pathname === "/slow" ? slowPage : shapesPage,
    );
    return;
  }
  if (host === "dashboard.fake-stripe.test") {
    response.end(fakeStripePage(url.pathname, local.origin));
    return;
  }
  if (host === "actas.fake-actas.test") {
    response.setHeader("Content-Security-Policy", actasCsp(local.origin));
    if (url.pathname === "/poster.svg") {
      response.setHeader("Content-Type", "image/svg+xml");
      response.end(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><rect width="16" height="9" fill="#ccc"/></svg>',
      );
      return;
    }
    // The video files are missing on purpose: the player stays on its poster.
    if (url.pathname.startsWith("/demo.")) {
      response.statusCode = 404;
      response.end();
      return;
    }
    response.end(actasPage(local.origin));
    return;
  }
  if (host === "captcha.fake-captcha.test" && url.pathname === "/api.js") {
    response.setHeader("Content-Type", "text/javascript");
    response.end(fakeCaptchaApi(local.origin));
    return;
  }
  if (host === "captcha.fake-captcha.test" && url.pathname === "/widget") {
    response.end("<title>widget</title><p style='margin:0'>Verifying (fake)</p>");
    return;
  }
  if (host === "fonts.fake-fonts.test") {
    response.setHeader("Content-Type", "text/css");
    response.end("/* fake fonts */");
    return;
  }
  frameRequests.push({ host, path: url.pathname });
  response.end(`<title>frame</title><p>frame ${host}${url.pathname}</p>`);
};

/** A fake ActAs vault on loopback: fake values for the fake login, and writes kept in memory. */
const VAULT_TOKEN = `boat-fake-vault-${process.pid}`;
const vaultReads: Array<{ path: string; action: string | undefined; field: string | undefined }> =
  [];
const vaultWrites: Array<{ path: string; value: string }> = [];
const vaultServer = NodeHttp.createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    response.setHeader("Content-Type", "application/json");
    if (request.headers.authorization !== `Bearer ${VAULT_TOKEN}`) {
      response.statusCode = 401;
      response.end(JSON.stringify({ reasonCategory: "auth" }));
      return;
    }
    const call = JSON.parse(body) as Record<string, string>;
    if (call.operation === "session-get" && call.path === BOOT_SESSION_PATH) {
      const shapes = local.origin("shapes.test");
      response.end(
        JSON.stringify({
          result: {
            revision: 1,
            value: {
              version: 1,
              loginPath: BOOT_LOGIN_PATH,
              storageState: {
                cookies: [
                  {
                    name: "boot_fake",
                    value: "fake-2",
                    domain: "shapes.test",
                    path: "/",
                    expires: -1,
                    httpOnly: false,
                    secure: true,
                    sameSite: "Lax",
                  },
                ],
                origins: [
                  { origin: shapes, localStorage: [{ name: "boot-fake", value: "fake-1" }] },
                ],
              },
            },
          },
        }),
      );
      return;
    }
    if (call.operation === "session-put") {
      response.end(JSON.stringify({ result: { saved: true, path: call.path, revision: 2 } }));
      return;
    }
    if (call.operation === "write") {
      vaultWrites.push({ path: call.path!, value: call.value! });
      response.end(JSON.stringify({ result: { saved: true, path: call.path } }));
      return;
    }
    vaultReads.push({ path: call.path!, action: call.action, field: call.field });
    if (call.path !== LOGIN_PATH) {
      response.statusCode = 404;
      response.end(JSON.stringify({ reasonCategory: "not_found" }));
      return;
    }
    const result =
      call.action === "totp:code"
        ? { code: FAKE_CODE }
        : call.field === "password"
          ? { field: "password", value: FAKE_PASSWORD }
          : { field: call.field, value: FAKE_EMAIL };
    response.end(JSON.stringify({ result }));
  });
});

/** Mean brightness (0 black to 1 white) of a box in a saved PNG. */
function mean(file: string, [x, y, w, h]: readonly number[]): number {
  const out = NodeChildProcess.execFileSync(
    "convert",
    [
      file,
      "-crop",
      `${w}x${h}+${x}+${y}`,
      "+repage",
      "-colorspace",
      "Gray",
      "-format",
      "%[fx:mean]",
      "info:",
    ],
    { encoding: "utf8" },
  );
  return Number(Number(out.trim()).toFixed(3));
}

async function shot(browser: seatTools.SeatBrowser, site: string, name: string) {
  const result = await seatTools.screenshot(browser, site);
  const file = NodePath.join(outDir, `${name}.png`);
  NodeFS.writeFileSync(file, Buffer.from(result.data, "base64"));
  const { data: _, ...meta } = result;
  return { file, meta };
}
const eventsWith = (key: string) => events.filter((entry) => key in entry);

async function main() {
  await assertLocalHosts();
  local = await localHttps(localPages);
  const pageOrigin = local.origin("probe.test");
  const frameOrigin = local.origin("frames.test");
  const blockedOrigin = local.origin("blocked.test");
  const stripeOrigin = local.origin("dashboard.fake-stripe.test");
  const vaultPort = await new Promise<number>((resolve) =>
    vaultServer.listen(0, "127.0.0.1", () =>
      resolve((vaultServer.address() as { port: number }).port),
    ),
  );
  // The seat's vault capability, as the server hands it to a seat, pointing at the fake vault.
  setMcpProviderSession({
    environmentId: "boat" as never,
    threadId: SEAT,
    providerSessionId: "boat-session",
    providerInstanceId: "boat" as never,
    endpoint: "http://127.0.0.1:9/mcp",
    authorizationHeader: "Bearer boat-unused",
    actasVault: { url: `http://127.0.0.1:${vaultPort}/vault`, token: VAULT_TOKEN },
  });
  const sites: Record<string, SiteSignInConfig> = {
    probe: {
      accountRef: "boat-probe",
      runsOn: "turnless-browser",
      startUrl: `${pageOrigin}/probe`,
      allowedOrigins: [pageOrigin, frameOrigin],
      vaultPaths: {},
    },
    shapes: {
      accountRef: "boat-shapes",
      runsOn: "turnless-browser",
      startUrl: `${local.origin("shapes.test")}/shapes`,
      allowedOrigins: [local.origin("shapes.test")],
      vaultPaths: {},
    },
    spa: {
      accountRef: "boat-spa",
      runsOn: "turnless-browser",
      startUrl: `${local.origin("shapes.test")}/spa`,
      allowedOrigins: [local.origin("shapes.test")],
      vaultPaths: {},
    },
    slow: {
      accountRef: "boat-slow",
      runsOn: "turnless-browser",
      startUrl: `${local.origin("shapes.test")}/slow`,
      allowedOrigins: [local.origin("shapes.test")],
      vaultPaths: {},
    },
    boot: {
      accountRef: "boat-boot",
      runsOn: "turnless-browser",
      startUrl: `${local.origin("shapes.test")}/boot`,
      allowedOrigins: [local.origin("shapes.test")],
      vaultPaths: { login: BOOT_LOGIN_PATH },
    },
    actas: {
      accountRef: "boat-actas",
      runsOn: "turnless-browser",
      startUrl: `${local.origin("actas.fake-actas.test")}/sign-in`,
      allowedOrigins: [
        local.origin("actas.fake-actas.test"),
        local.origin("captcha.fake-captcha.test"),
        local.origin("fonts.fake-fonts.test"),
      ],
      vaultPaths: {},
    },
    "fake-stripe": {
      accountRef: "boat-fake-stripe",
      runsOn: "turnless-browser",
      startUrl: `${stripeOrigin}/login`,
      allowedOrigins: [
        stripeOrigin,
        local.origin("js.fake-stripe.test"),
        local.origin("captcha.fake-captcha.test"),
      ],
      vaultPaths: { login: LOGIN_PATH, identifierField: "email" },
    },
  };
  for (const config of Object.values(sites)) assertLocalUrl(config.startUrl);

  const manager = new AgentBrowserManager({
    stateDir: NodePath.join(workDir, "state"),
    executable,
  });
  const browser: seatTools.SeatBrowser = {
    manager,
    companyId: company,
    seat: SEAT,
    seatName: "Seat one",
    siteConfig: (site) => sites[site],
  };
  await seatTools.openSite(browser, "probe");
  await sleep(4000);

  // --- Frames: an allowed frame loads, another origin's is blocked and reported.
  const first = await shot(browser, "probe", "s2-1-probe");
  record(
    "frame lock: allowed frame loads, other origin never requested",
    frameRequests.some((entry) => entry.path === "/frame-ok") &&
      !frameRequests.some((entry) => entry.path === "/frame-blocked"),
    frameRequests,
  );
  record(
    "frame lock: blocked origin reported with a count",
    (first.meta.blocked[blockedOrigin] ?? 0) >= 1,
    first.meta.blocked,
  );
  const listed = (await manager.list(company, SEAT)).find((entry) => entry.site === "probe");
  record(
    "browser.list carries the same blocked counts",
    (listed?.blocked[blockedOrigin] ?? 0) >= 1,
    listed,
  );

  // --- Screenshot masking.
  record(
    "screenshot is the tab's CSS size with its origin",
    first.meta.origin === pageOrigin && first.meta.width > 700,
    first.meta,
  );
  const masks = {
    password: mean(first.file, BOX.password),
    oldKey: mean(first.file, keyText(BOX.oldKey)),
    plain: mean(first.file, BOX.plain),
  };
  record(
    "password field and key text are blacked out; plain text is not",
    first.meta.masked && masks.password < 0.05 && masks.oldKey < 0.05 && masks.plain > 0.6,
    masks,
  );

  // --- A page with inline SVG and MathML still screenshots, and still masks.
  await seatTools.openSite(browser, "shapes");
  await sleep(3000);
  const shapes = await shot(browser, "shapes", "s2-1b-shapes").catch((error: Error) => error);
  if (shapes instanceof Error) {
    record("screenshot works on a page with inline SVG and MathML", false, shapes.message);
  } else {
    record(
      "screenshot works on a page with inline SVG and MathML",
      shapes.meta.masked,
      shapes.meta,
    );
    const shapeMasks = {
      svgKey: mean(shapes.file, [66, 52, 300, 14]),
      shadowKey: mean(shapes.file, keyText(SHAPES_BOX.shadow)),
      plain: mean(shapes.file, SHAPES_BOX.plain),
    };
    record(
      "key text in SVG and a closed shadow root is blacked out; plain text is not",
      shapeMasks.svgKey < 0.05 && shapeMasks.shadowKey < 0.05 && shapeMasks.plain > 0.6,
      shapeMasks,
    );
  }

  // --- A page shaped like a big sign-in app still screenshots, and masks inside its frames.
  await seatTools.openSite(browser, "spa");
  await sleep(3000);
  const spa = await shot(browser, "spa", "s2-1c-spa").catch((error: Error) => error);
  if (spa instanceof Error) {
    record(
      "screenshot works with same-origin srcdoc and about:blank frames and big inline scripts",
      false,
      spa.message,
    );
  } else {
    record(
      "screenshot works with same-origin srcdoc and about:blank frames and big inline scripts",
      spa.meta.masked,
      spa.meta,
    );
    const frameMasks = {
      srcdocKey: mean(spa.file, keyText(SPA_BOX.srcdoc)),
      nestedKey: mean(spa.file, keyText(SPA_BOX.nested)),
      blankShadowKey: mean(spa.file, keyText(SPA_BOX.blank)),
      framedShadowKey: mean(spa.file, keyText(SPA_BOX.framedShadow)),
      sandboxed: mean(spa.file, SPA_BOX.sandboxed),
      srcdocPlain: mean(spa.file, [SPA_BOX.srcdoc[0], SPA_BOX.srcdoc[1] + 30, 300, 30]),
      blankPlain: mean(spa.file, [SPA_BOX.blank[0], SPA_BOX.blank[1] + 30, 300, 30]),
      plain: mean(spa.file, SPA_BOX.plain),
    };
    record(
      "key text in nested, about:blank (closed shadow) and shadow-hosted frames is blacked out; a sandboxed frame is blacked out whole; plain text in frames is not",
      frameMasks.srcdocKey < 0.05 &&
        frameMasks.nestedKey < 0.05 &&
        frameMasks.blankShadowKey < 0.05 &&
        frameMasks.framedShadowKey < 0.05 &&
        frameMasks.sandboxed < 0.05 &&
        frameMasks.srcdocPlain > 0.6 &&
        frameMasks.blankPlain > 0.6 &&
        frameMasks.plain > 0.6,
      frameMasks,
    );
  }

  // --- A second site shaped like ActAs's sign-in page: a screenshot straight after
  // the open answers or fails with a named reason, never the 30 s "didn't answer";
  // once loaded it screenshots; and screenshots of two sites back to back all work.
  await seatTools.openSite(browser, "actas");
  const early = Date.now();
  const right = await shot(browser, "actas", "s2-1d-actas-early").catch((error: Error) => error);
  const earlyMs = Date.now() - early;
  record(
    "a screenshot straight after opening the ActAs-like page answers in time",
    earlyMs < 10_000 &&
      !(right instanceof Error && (right as Error & { code?: string }).code === "browser_timeout"),
    { ms: earlyMs, result: right instanceof Error ? right.message : right.meta },
  );
  await sleep(3000);
  const actas = await shot(browser, "actas", "s2-1e-actas").catch((error: Error) => error);
  record(
    "screenshot works on the ActAs-like page (CSP, looping video, SVG filter, captcha in a closed shadow root)",
    !(actas instanceof Error) && actas.meta.masked,
    actas instanceof Error ? actas.message : actas.meta,
  );
  if (!(actas instanceof Error))
    record(
      "the ActAs-like page's password field is blacked out",
      mean(actas.file, ACTAS_BOX.password) < 0.05,
      { password: mean(actas.file, ACTAS_BOX.password) },
    );
  const backToBack: Array<string> = [];
  for (const [index, site] of ["probe", "actas", "probe", "actas"].entries())
    backToBack.push(
      await shot(browser, site, `s2-1f-back-to-back-${index}`).then(
        () => "ok",
        (error: Error) => error.message,
      ),
    );
  record(
    "screenshots of two sites back to back all work",
    backToBack.every((result) => result === "ok"),
    backToBack,
  );

  // --- A page still booting when the screenshot is asked for: Turnless waits for
  // it to paint and retakes a flat image once, so the shot shows the dashboard.
  await seatTools.openSite(browser, "slow");
  const slow = await shot(browser, "slow", "s2-1g-slow").catch((error: Error) => error);
  record(
    "a screenshot of a page still booting shows it drawn, not blank",
    !(slow instanceof Error) &&
      slow.meta.blank === false &&
      mean(slow.file, [0, 200, 400, 200]) < 0.3,
    slow instanceof Error
      ? slow.message
      : { ...slow.meta, mean: mean(slow.file, [0, 200, 400, 200]) },
  );

  // --- A dashboard opened from a saved session, still loading its data when the
  // screenshot is asked for: the shot waits for its requests and shows it drawn,
  // with the page's counts (no values) beside it.
  const bootOpened = await seatTools.openSite(browser, "boot");
  const boot = await shot(browser, "boot", "s2-1h-boot").catch((error: Error) => error);
  const bootPageState = boot instanceof Error ? undefined : (boot.meta.page as Record<string, any>);
  const shapesOrigin = local.origin("shapes.test");
  record(
    "a dashboard restored from a saved session is shown drawn, not on its loading mark",
    bootOpened.sessionRestored === true &&
      !(boot instanceof Error) &&
      mean(boot.file, [0, 200, 400, 200]) < 0.3,
    boot instanceof Error
      ? boot.message
      : { opened: bootOpened, ...boot.meta, mean: mean(boot.file, [0, 200, 400, 200]) },
  );
  record(
    "the screenshot carries the page's boot counts: requests and failures by origin, storage, cookies",
    bootPageState?.readyState === "complete" &&
      bootPageState?.settled === true &&
      bootPageState?.openRequests === 0 &&
      bootPageState?.requests?.[shapesOrigin]?.requests >= 3 &&
      bootPageState?.requests?.[shapesOrigin]?.failed === 1 &&
      bootPageState?.localStorageKeys === 1 &&
      bootPageState?.cookies === 1 &&
      bootPageState?.serviceWorker === false &&
      !JSON.stringify(bootPageState).includes("fake-"),
    bootPageState,
  );

  // --- Click, literal typing, the password refusal.
  await seatTools.click(browser, { site: "probe", ...center(BOX.name) });
  await seatTools.type(browser, { site: "probe", text: "hello boat" });
  await sleep(500);
  record(
    "click focuses and type types literal text",
    eventsWith("name").at(-1)?.name === "hello boat",
    eventsWith("name"),
  );
  await seatTools.click(browser, { site: "probe", ...center(BOX.password) });
  record(
    "literal typing into a password field is refused",
    (await refusal(seatTools.type(browser, { site: "probe", text: "nope" }))) === "password_field",
  );

  // --- One submit at a time.
  await seatTools.click(browser, { site: "probe", ...center(BOX.name) });
  const firstEnter = await seatTools.key(browser, { site: "probe", key: "Enter" });
  const secondEnter = await refusal(seatTools.key(browser, { site: "probe", key: "Enter" }));
  const clickSubmit = await refusal(seatTools.click(browser, { site: "probe", x: 480, y: 178 }));
  await sleep(500);
  const submitsBefore = eventsWith("submit").length;
  await shot(browser, "probe", "s2-2-after-submit");
  const thirdEnter = await seatTools.key(browser, { site: "probe", key: "Enter" });
  await sleep(500);
  record(
    "a submit locks further submits until a screenshot",
    firstEnter.submitted &&
      secondEnter === "submit_pending" &&
      clickSubmit === "submit_pending" &&
      submitsBefore === 1 &&
      thirdEnter.submitted &&
      eventsWith("submit").length === 2,
    {
      firstEnter,
      secondEnter,
      clickSubmit,
      submitsBefore,
      thirdEnter,
      submits: eventsWith("submit").length,
    },
  );
  await shot(browser, "probe", "s2-3-reset");

  // --- Scroll.
  await seatTools.scroll(browser, { site: "probe", x: 720, y: 700, dx: 0, dy: 600 });
  await sleep(500);
  const scrolled = Number(eventsWith("scrollY").at(-1)?.scrollY ?? 0);
  await seatTools.scroll(browser, { site: "probe", x: 720, y: 700, dx: 0, dy: -600 });
  await sleep(500);
  record(
    "scroll moves the page and back",
    scrolled >= 500 && eventsWith("scrollY").at(-1)?.scrollY === "0",
    {
      scrolled,
      back: eventsWith("scrollY").at(-1),
    },
  );

  // --- Private fill, as browser_secret_fill does it after its vault read (fake value).
  const page2 = (cmd: string, args: Record<string, unknown> = {}) =>
    manager.page<Record<string, unknown>>(company, cmd, { seat: SEAT, site: "probe", ...args });
  await seatTools.click(browser, { site: "probe", ...center(BOX.email) });
  const held = (await page2("holdField")) as {
    tabId: number;
    nonce: string;
    type: string;
    origin: string;
  };
  record(
    "hold reports the focused field's type and origin",
    held.type === "email" && held.origin === pageOrigin,
    {
      type: held.type,
      origin: held.origin,
    },
  );
  const filled = await page2("fillField", {
    tabId: held.tabId,
    nonce: held.nonce,
    origin: held.origin,
    value: FAKE_EMAIL,
  });
  await sleep(500);
  record(
    "fill sets the held field (checked in the page)",
    filled.filled === true && eventsWith("emailMatches").at(-1)?.emailMatches === "true",
    eventsWith("emailMatches"),
  );
  const afterFill = await shot(browser, "probe", "s2-4-after-fill");
  record("the filled field is blacked out", mean(afterFill.file, BOX.email) < 0.05, {
    email: mean(afterFill.file, BOX.email),
  });

  await seatTools.click(browser, { site: "probe", ...center(BOX.email) });
  const stale = (await page2("holdField")) as { tabId: number; nonce: string; origin: string };
  await seatTools.click(browser, { site: "probe", ...center(BOX.name) });
  record(
    "fill refuses once the focus moved",
    (await refusal(
      page2("fillField", {
        tabId: stale.tabId,
        nonce: stale.nonce,
        origin: stale.origin,
        value: FAKE_EMAIL,
      }),
    )) === "focus_changed",
  );
  await seatTools.click(browser, { site: "probe", ...center(BOX.email) });
  const wrongNonce = (await page2("holdField")) as { tabId: number; origin: string };
  record(
    "fill refuses a nonce that isn't the held one",
    (await refusal(
      page2("fillField", {
        tabId: wrongNonce.tabId,
        nonce: "not-the-nonce",
        origin: wrongNonce.origin,
        value: FAKE_EMAIL,
      }),
    )) !== "none",
  );
  await seatTools.click(browser, { site: "probe", ...center(BOX.password) });
  const pw = (await page2("holdField")) as {
    tabId: number;
    nonce: string;
    type: string;
    origin: string;
  };
  await page2("fillField", {
    tabId: pw.tabId,
    nonce: pw.nonce,
    origin: pw.origin,
    value: FAKE_PASSWORD,
  });
  await sleep(500);
  record(
    "a password field holds as password and fills",
    pw.type === "password" && eventsWith("passwordMatches").at(-1)?.passwordMatches === "true",
  );

  await seatTools.click(browser, { site: "probe", x: 830, y: 58 });
  await sleep(300);
  record("click is trusted and grants user activation", eventsWith("trustedClick").at(-1)?.trustedClick === "true");
  const frameBaseline = (await page2("scanKeys", {origin: pageOrigin})) as {fingerprints:string[]};
  await seatTools.click(browser, {site:"probe", x:830, y:118});
  const frameCapture = (await page2("scanKeys", {origin:pageOrigin, baseline:frameBaseline.fingerprints}).catch((error) => ({reason: String(error?.message ?? error)}))) as {key?:string; reason?:string};
  record("capture finds a same-origin frame key", frameCapture.key === `frame_fake_${"D".repeat(48)}` && !frameBaseline.fingerprints.includes(createHash("sha256").update(`frame_fake_${"D".repeat(48)}`).digest("hex")), {reason: frameCapture.reason, clicked: eventsWith("frameReveal").at(-1)?.frameReveal, written: eventsWith("frameWritten").at(-1)?.frameWritten});
  const shadowBaseline = (await page2("scanKeys", {origin:pageOrigin})) as {fingerprints:string[]};
  await seatTools.click(browser, {site:"probe", x:830, y:178});
  const shadowCapture = (await page2("scanKeys", {origin:pageOrigin, baseline:shadowBaseline.fingerprints}).catch((error) => ({reason: String(error?.message ?? error)}))) as {key?:string; reason?:string};
  record("capture waits for a delayed closed-shadow key", shadowCapture.key === `shadow_fake_${"E".repeat(48)}` && !shadowBaseline.fingerprints.includes(createHash("sha256").update(`shadow_fake_${"E".repeat(48)}`).digest("hex")), {reason: shadowCapture.reason, clicked: eventsWith("shadowReveal").at(-1)?.shadowReveal, written: eventsWith("shadowWritten").at(-1)?.shadowWritten});

  // --- Key capture, as browser_key_capture_arm and browser_key_capture do it.
  const armed = (await page2("scanKeys", { origin: pageOrigin })) as { fingerprints: string[] };
  await seatTools.click(browser, { site: "probe", ...center(BOX.reveal) });
  await sleep(300);
  const captured = (await page2("scanKeys", {
    origin: pageOrigin,
    baseline: armed.fingerprints,
  })) as { key?: string };
  record("capture takes only the key shown after arming", captured.key === NEW_KEY, {
    baseline: armed.fingerprints.length,
    matchedNew: captured.key === NEW_KEY,
    matchedOld: captured.key === OLD_KEY,
  });
  const keyShot = await shot(browser, "probe", "s2-5-key-shown");
  record("a shown key is blacked out", mean(keyShot.file, keyText(BOX.newKey)) < 0.05, {
    newKey: mean(keyShot.file, keyText(BOX.newKey)),
  });
  const rearmed = (await page2("scanKeys", { origin: pageOrigin })) as { fingerprints: string[] };
  record(
    "nothing new after arming is page_key_not_found",
    (await refusal(page2("scanKeys", { origin: pageOrigin, baseline: rearmed.fingerprints }))) ===
      "page_key_not_found",
  );
  await seatTools.click(browser, { site: "probe", ...center(BOX.revealTwo) });
  await sleep(300);
  const twins = await refusal(
    page2("scanKeys", { origin: pageOrigin, baseline: rearmed.fingerprints }),
  );
  await seatTools.click(browser, { site: "probe", ...center(BOX.twinB) });
  const focused = (await page2("scanKeys", {
    origin: pageOrigin,
    baseline: rearmed.fingerprints,
  })) as { key?: string };
  record(
    "two new keys are ambiguous until one is focused",
    twins === "page_key_ambiguous" && focused.key === TWIN_B,
    {
      twins,
      focusedMatches: focused.key === TWIN_B,
    },
  );
  record(
    "a scan for another origin is refused",
    (await refusal(page2("scanKeys", { origin: stripeOrigin }))) === "origin_not_allowed",
  );

  // A real navigation may replace the guard's document. An uncertain result must
  // explicitly tell the caller not to repeat an action that may have landed.
  const navigating = await seatTools.click(browser, { site: "probe", x: 830, y: 238 }).then(() => "clicked").catch((error) => String(error?.code ?? error?.message ?? error));
  await sleep(1000);
  record("a navigating click lands without a retryable refusal", eventsWith("navProof").at(-1)?.navProof === "true" && ["clicked", "click_may_have_landed"].includes(navigating), {result: navigating});

  // --- The fake Stripe sign-in, end to end through the seat tools and the fake vault.
  await seatTools.openSite(browser, "fake-stripe");
  await sleep(4000);
  const login = await shot(browser, "fake-stripe", "s2-6-fake-stripe-login");
  record(
    "fake stripe: allowed frames load, the other origin is blocked and reported",
    frameRequests.some((entry) => entry.host === "js.fake-stripe.test") &&
      frameRequests.some((entry) => entry.host === "captcha.fake-captcha.test") &&
      !frameRequests.some((entry) => entry.path === "/tracker") &&
      (login.meta.blocked[blockedOrigin] ?? 0) >= 1,
    { frames: frameRequests, blocked: login.meta.blocked, origin: login.meta.origin },
  );
  NodeFS.writeFileSync(
    NodePath.join(outDir, "fake-stripe-blocked.json"),
    `${JSON.stringify(login.meta.blocked, null, 2)}\n`,
  );
  const fill = async (kind: seatTools.SecretKind, box: readonly number[]) => {
    await seatTools.click(browser, { site: "fake-stripe", ...center(box) });
    const { handle } = seatTools.secretCreate(browser, { site: "fake-stripe", kind });
    const result = await seatTools.secretFill(browser, handle);
    await sleep(500);
    return result;
  };
  const emailFill = await fill("email", LOGIN_BOX.email);
  const readsBefore = vaultReads.length;
  await seatTools.click(browser, { site: "fake-stripe", ...center(LOGIN_BOX.password) });
  const wrongKind = await refusal(
    seatTools.secretFill(
      browser,
      seatTools.secretCreate(browser, { site: "fake-stripe", kind: "email" }).handle,
    ),
  );
  record(
    "fake stripe: an email handle into the password field is refused before any vault read",
    wrongKind === "focused_field_not_supported" && vaultReads.length === readsBefore,
    { wrongKind },
  );
  const passwordFill = await fill("password", LOGIN_BOX.password);
  const filledShot = await shot(browser, "fake-stripe", "s2-7-fake-stripe-filled");
  record(
    "fake stripe: email and password filled from the vault, the page saw both, no value returned",
    JSON.stringify([emailFill, passwordFill]) ===
      JSON.stringify([{ filled: true }, { filled: true }]) &&
      events.some((entry) => entry.emailMatches === "true") &&
      events.some((entry) => entry.passwordMatches === "true") &&
      !JSON.stringify(filledShot.meta).includes(FAKE_EMAIL),
    {
      emailFill,
      passwordFill,
      reads: vaultReads,
      seen: events.filter((entry) => "emailMatches" in entry || "passwordMatches" in entry),
    },
  );
  record(
    "fake stripe: the filled fields are blacked out",
    mean(filledShot.file, LOGIN_BOX.password) < 0.05 &&
      mean(filledShot.file, LOGIN_BOX.email) < 0.05,
    {
      email: mean(filledShot.file, LOGIN_BOX.email),
      password: mean(filledShot.file, LOGIN_BOX.password),
    },
  );
  const continued = await seatTools.click(browser, {
    site: "fake-stripe",
    ...center(LOGIN_BOX.submit),
  }).catch((error) => ({ uncertain: String(error?.code ?? error?.message ?? error) }));
  await sleep(2000);
  await shot(browser, "fake-stripe", "s2-8-fake-stripe-code");
  const codeFill = await fill("code", LOGIN_BOX.code);
  const verified = await seatTools.key(browser, { site: "fake-stripe", key: "Enter" });
  await sleep(2000);
  record(
    "fake stripe: Continue, then the code from the vault's TOTP, then Enter",
    events.some((entry) => entry.submit === "login") &&
      (!("uncertain" in continued) || continued.uncertain === "click_may_have_landed") &&
      codeFill.filled === true &&
      events.some((entry) => entry.codeMatches === "true") &&
      verified.submitted &&
      events.some((entry) => entry.submit === "code"),
    { continued, codeFill, verified, reads: vaultReads.length },
  );
  await shot(browser, "fake-stripe", "s2-9-fake-stripe-dashboard");
  const armedKey = await seatTools.keyCaptureArm(browser, { site: "fake-stripe", path: KEY_PATH });
  const revealOutcome = await seatTools.click(browser, { site: "fake-stripe", ...center(LOGIN_BOX.reveal) }).then(() => "clicked").catch((error) => String(error?.code ?? error?.message ?? error));
  const keyShown = await shot(browser, "fake-stripe", "s2-10-fake-stripe-key");
  const stored = await seatTools.keyCapture(browser, "fake-stripe");
  record(
    "fake stripe: key capture stores only the new key, at the path, and returns only the path",
    armedKey.armed && revealOutcome === "click_may_have_landed" &&
      JSON.stringify(stored) === JSON.stringify({ stored: true, path: KEY_PATH }) &&
      vaultWrites.length === 1 &&
      vaultWrites[0]!.path === KEY_PATH &&
      vaultWrites[0]!.value === FAKE_SECRET_KEY,
    {
      revealOutcome, stored,
      writes: vaultWrites.map((entry) => ({
        path: entry.path,
        isNewKey: entry.value === FAKE_SECRET_KEY,
        isOldKey: entry.value === OLD_KEY,
      })),
    },
  );
  record(
    "fake stripe: the revealed key is blacked out",
    mean(keyShown.file, keyText(LOGIN_BOX.newKey)) < 0.05 &&
      mean(keyShown.file, keyText(LOGIN_BOX.oldKey)) < 0.05,
    {
      newKey: mean(keyShown.file, keyText(LOGIN_BOX.newKey)),
      oldKey: mean(keyShown.file, keyText(LOGIN_BOX.oldKey)),
    },
  );

  // --- Browser page feed: both seats' sites, a masked picture, history without values.
  const SEAT_TWO = "seat-two" as ThreadId;
  await seatTools.openSite({ ...browser, seat: SEAT_TWO, seatName: "Seat two" }, "probe");
  await sleep(3000);
  const feed = await manager.feed(company, {
    thumbnails: "large",
    focus: { seat: SEAT_TWO, site: "probe" },
  });
  const listedSites = feed.sites.map(({ seat, site, origin, path, tabs, state, view }) => ({
    seat,
    site,
    origin,
    path,
    tabs,
    state,
    view,
  }));
  record(
    "browser feed: both seats' sites are listed with origin and path",
    listedSites.some((entry) => entry.seat === SEAT && entry.site === "fake-stripe") &&
      listedSites.some(
        (entry) => entry.seat === SEAT_TWO && entry.site === "probe" && entry.origin === pageOrigin,
      ),
    listedSites,
  );
  const seatTwoProbe = feed.sites.find(
    (entry) => entry.seat === SEAT_TWO && entry.site === "probe",
  );
  if (seatTwoProbe?.thumbnail) {
    const file = NodePath.join(outDir, "s2-feed-thumbnail.jpg");
    NodeFS.writeFileSync(file, Buffer.from(seatTwoProbe.thumbnail.data, "base64"));
    const scale = seatTwoProbe.thumbnail.width / first.meta.width;
    const scaled = (box: readonly number[]) => box.map((n) => Math.round(n * scale));
    const thumbMasks = {
      password: mean(file, scaled(BOX.password)),
      plain: mean(file, scaled(BOX.plain)),
      width: seatTwoProbe.thumbnail.width,
    };
    record(
      "browser feed: the on-screen tab's picture has its password field blacked out",
      seatTwoProbe.view === "shown" && thumbMasks.password < 0.1 && thumbMasks.plain > 0.55,
      thumbMasks,
    );
  } else {
    record("browser feed: the on-screen tab's picture has its password field blacked out", false, {
      view: seatTwoProbe?.view,
    });
  }
  const stripeSite = feed.sites.find(
    (entry) => entry.seat === SEAT && entry.site === "fake-stripe",
  );
  const history = stripeSite?.events.map(({ kind, detail }) => ({ kind, detail })) ?? [];
  record(
    "browser feed: history lists the fill and the saved key by kind and vault path",
    history.some((entry) => entry.kind === "fill_done") &&
      history.some((entry) => entry.kind === "key_saved" && entry.detail === KEY_PATH),
    history,
  );
  const feedText = JSON.stringify(feed, (key, value) =>
    key === "data" || typeof value === "number" ? undefined : value,
  );
  record(
    "browser feed: no field values, codes or key bytes",
    ![FAKE_EMAIL, FAKE_PASSWORD, FAKE_CODE, FAKE_SECRET_KEY, OLD_KEY, NEW_KEY].some((value) =>
      feedText.includes(value),
    ),
  );
  await manager.close(company, { seat: SEAT_TWO, site: "probe" });
  const afterClose = await manager.feed(company, { thumbnails: "none" });
  record(
    "browser feed: Close tab removes the site and counts it",
    !afterClose.sites.some((entry) => entry.seat === SEAT_TWO) && afterClose.closedToday.tabs >= 1,
    afterClose.closedToday,
  );

  await manager.shutdown();

  // --- Plain Chromium beside it: the same pages load the frames the lock blocks.
  const plainFrames = frameRequests.length;
  await plainChromium("probe", [`${pageOrigin}/probe`], 8000);
  await plainChromium("fake-stripe", [`${stripeOrigin}/login`], 8000);
  const plainSeen = frameRequests.slice(plainFrames);
  record(
    "control: plain Chromium loads the other-origin frames",
    plainSeen.some((entry) => entry.path === "/frame-blocked") &&
      plainSeen.some((entry) => entry.path === "/tracker"),
    plainSeen,
  );

  local.server.close();
  vaultServer.close();
  NodeFS.writeFileSync(
    NodePath.join(outDir, "results-step2.json"),
    `${JSON.stringify(results, null, 2)}\n`,
  );
  const failed = results.filter((entry) => !entry.pass).length;
  console.log(`${results.length - failed}/${results.length} checks passed`);
  process.exitCode = failed > 0 ? 1 : 0;
}

/** Plain Chromium with a throwaway profile and no extension; a whole-screen grab, then TERM. */
async function plainChromium(name: string, urls: string[], waitMs: number) {
  const dir = NodePath.join(workDir, `plain-${name}`);
  NodeFS.mkdirSync(dir, { recursive: true });
  for (const url of urls) assertLocalUrl(url);
  const child = NodeChildProcess.spawn(
    executable,
    [
      `--user-data-dir=${dir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--password-store=basic",
      ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
      ...urls,
    ],
    {
      stdio: "ignore",
      detached: true,
      env: {
        HOME: process.env.HOME ?? workDir,
        PATH: process.env.PATH ?? "",
        DISPLAY: process.env.DISPLAY ?? "",
      },
    },
  );
  await sleep(waitMs);
  try {
    NodeChildProcess.execFileSync("import", [
      "-window",
      "root",
      NodePath.join(outDir, `s2-plain-${name}.png`),
    ]);
  } catch {}
  child.kill("SIGTERM");
  await sleep(3000);
  try {
    process.kill(-child.pid!, "SIGKILL");
  } catch {}
}

main().catch((error) => {
  record("driver finished", false, String(error?.stack ?? error));
  NodeFS.writeFileSync(
    NodePath.join(outDir, "results-step2.json"),
    `${JSON.stringify(results, null, 2)}\n`,
  );
  process.exit(1);
});
