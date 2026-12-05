// Test fixture only: run Chromium on Boat Linux, never on the Mac.
// Models macOS, where the native select popup is an AppKit menu: navigation keys sent through CDP never reach it.
// Usage: node scripts/check-typeahead-select.mjs head|base
import * as NodeChildProcess from 'node:child_process';
import * as NodeFSP from 'node:fs/promises';
import * as NodeModule from 'node:module';
import * as NodeOS from 'node:os';
import * as NodePath from 'node:path';
import * as NodeProcess from 'node:process';
import * as NodeTimersPromises from 'node:timers/promises';
import * as NodeURL from 'node:url';

const { spawn, spawnSync } = NodeChildProcess;
const { mkdtemp, readFile, rm } = NodeFSP;
const { join, resolve } = NodePath;
const delay = NodeTimersPromises.setTimeout;
const fileURLToPath = NodeURL.fileURLToPath;
const createRequire = NodeModule.createRequire;
const tmpdir = NodeOS.tmpdir;
const mode = NodeProcess.argv[2] === 'base' ? 'base' : 'head';
NodeProcess.chdir(fileURLToPath(new URL('..', import.meta.url)));
const require = createRequire(resolve('apps/desktop/package.json'));
const { chromium } = require('playwright-core');
const scratch = await mkdtemp(join(tmpdir(), 'typeahead-select-'));
const server = spawn('python3', ['-u', '-c', 'import http.server,sys; s=http.server.ThreadingHTTPServer(("127.0.0.1",0),http.server.SimpleHTTPRequestHandler); open(sys.argv[1],"w").write(str(s.server_port)); s.serve_forever()', join(scratch, 'port')], { stdio: 'ignore' });
let browser;
const steps = {}, checks = {};
try {
  let port;
  for (let i = 0; i < 200; i++) { try { port = (await readFile(join(scratch, 'port'), 'utf8')).trim(); } catch {} if (port) break; await delay(50); }
  if (!port) throw Error('server unavailable');
  const executablePath = NodeProcess.env.CHROMIUM_PATH || ['chromium', 'chromium-browser', 'google-chrome'].map(name => spawnSync('which', [name], { encoding: 'utf8' })).find(result => result.status === 0)?.stdout.trim();
  if (!executablePath) throw Error('Chromium is required');
  browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/apps/server/src/agentBrowser/typeahead-select.fixture.html`);
  await page.waitForFunction(() => !!window.fixtureHelpers && document.querySelector('#country').options.length === 250);
  const cdp = await page.context().newCDPSession(page);
  const NAV = ['ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', 'Enter', 'Escape'];
  let swallow = 'nav', sawOpen = false, sent = [];
  const api = { attach: async () => {}, detach: async () => {}, sendCommand: async (_target, method, params) => {
    if (method === 'Input.dispatchKeyEvent') {
      sent.push(params.key);
      if (sawOpen === false) sawOpen = await page.evaluate(() => document.querySelector('#country').matches(':open'));
      if (swallow === 'all' || NAV.includes(params.key)) return {};
    }
    return cdp.send(method, params);
  } };
  const rules = await import('../apps/server/src/agentBrowser/extension/rules.js');
  const helpers = await import('../apps/server/src/agentBrowser/extension/page.js');
  const entry = { submitPending: false }, tab = { id: 1, url: page.url() };
  let holds = [];
  const deps = (typeAhead) => ({
    readySite: async () => ({ entry, tab }),
    inTab: async (_id, fn, args = []) => page.evaluate(({ name, args }) => window.fixtureHelpers[name](...args), { name: fn.name, args }),
    chrome: { debugger: api }, ...helpers, typeAhead, setClosed: typeAhead,
    beginInputHold: async () => holds.push('begin'), clearInputHold: async () => holds.push('clear'),
  });
  const state = () => page.evaluate(() => { const s = document.querySelector('#country'); return { value: s.value, open: s.matches(':open'), events: window.fixtureEvents, submitted: window.fixtureSubmitted }; });
  const reset = async () => {
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await page.evaluate(() => { const s = document.querySelector('#country'); s.value = 'United Kingdom'; s.blur(); window.fixtureEvents = []; });
    holds = []; sent = []; sawOpen = false; await delay(1200);
  };
  const box = await page.locator('#country').boundingBox();
  const select = async (label, typeAhead, how) => {
    swallow = how;
    let error = null;
    try { await rules.runSelectionWith(deps(typeAhead), 'seat', 'site', box.x + box.width / 2, box.y + box.height / 2, label); }
    catch (e) { error = e.message + (e.detail ? ` ${e.detail}` : ''); }
    const after = await state();
    const result = { label, typeAhead, swallow: how, error, ...after, sawOpen, keys: sent.length, holds: [...holds] };
    await reset();
    return result;
  };
  // 1. The Mac case: a far country on a 250-option list while the popup ignores keys.
  steps.mac = await select('Singapore', true, 'nav');
  steps.accent = await select('Åland Islands', true, 'nav');
  steps.arrowsOnMac = await select('Singapore', false, 'nav');
  checks.macPopupNeverOpened = steps.mac.sawOpen === false && steps.mac.open === false;
  checks.macHoldCleared = JSON.stringify(steps.mac.holds) === '["begin","clear"]';
  checks.openPopupHoldKept = steps.arrowsOnMac.error === 'select_value_unchanged' && steps.arrowsOnMac.value === 'United Kingdom' && JSON.stringify(steps.arrowsOnMac.holds) === '["begin"]';
  if (mode === 'head') {
    // Set closed once: no keys, one input and one change, and a shared prefix no longer matters.
    steps.shared = await select('United States', true, 'nav');
    const once = (s, value) => s.error === null && s.value === value && s.keys === 0 && JSON.stringify(s.events.map(e => e.type)) === '["input","change"]' && !s.submitted;
    checks.macLanded = once(steps.mac, 'Singapore');
    checks.accentLanded = once(steps.accent, 'Åland Islands');
    checks.sharedPrefixLanded = once(steps.shared, 'United States');
  } else {
    // 0.0.474: type-ahead lands by typing a unique prefix, and refuses a shared one.
    steps.ambiguous = await select('United States', true, 'nav');
    const trusted = (s) => s.events.length > 0 && s.events.every(e => e.trusted);
    checks.macLanded = steps.mac.error === null && steps.mac.value === 'Singapore' && trusted(steps.mac) && steps.mac.keys > 0;
    checks.accentLanded = steps.accent.error === null && steps.accent.value === 'Åland Islands' && trusted(steps.accent);
    checks.ambiguousRefused = steps.ambiguous.error === 'select_prefix_ambiguous' && steps.ambiguous.value === 'United Kingdom' && steps.ambiguous.keys === 0;
  }
} catch (error) {
  checks.crashed = String(error?.stack || error).slice(0, 600);
} finally { await browser?.close(); server.kill(); await rm(scratch, { recursive: true, force: true }); }
console.log(JSON.stringify(steps));
console.log(JSON.stringify(checks));
const ok = !checks.crashed && Object.values(checks).every(Boolean);
console.log(`${ok ? 'PASS' : 'FAIL'} typeahead select ${mode}`);
NodeProcess.exit(ok ? 0 : 1);
