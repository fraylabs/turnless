// Test fixture only: run Chromium on Boat Linux, never on the Mac.
// Apple: a page that syncs from a change late, or resets the value on a timer, must not get a false selected:true.
// Models macOS, where navigation keys sent through CDP never reach the native popup.
// Usage: node scripts/check-select-settle.mjs head|base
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
const scratch = await mkdtemp(join(tmpdir(), 'select-settle-'));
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
  await page.goto(`http://127.0.0.1:${port}/apps/server/src/agentBrowser/select-settle.fixture.html`);
  await page.waitForFunction(() => !!window.fixtureHelpers && document.querySelector('#mirror').options.length === 250);
  const cdp = await page.context().newCDPSession(page);
  const NAV = ['ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', 'Enter', 'Escape'];
  let sent = [];
  const api = { attach: async () => {}, detach: async () => {}, sendCommand: async (_target, method, params) => {
    if (method === 'Input.dispatchKeyEvent') { sent.push(params.key); if (NAV.includes(params.key)) return {}; }
    return cdp.send(method, params);
  } };
  const rules = await import('../apps/server/src/agentBrowser/extension/rules.js');
  const helpers = await import('../apps/server/src/agentBrowser/extension/page.js');
  const entry = { submitPending: false }, tab = { id: 1, url: page.url() };
  let holds = [];
  // The old build reads typeAhead, head reads setClosed: both say "this is a Mac".
  const deps = {
    readySite: async () => ({ entry, tab }),
    inTab: async (_id, fn, args = []) => page.evaluate(({ name, args }) => window.fixtureHelpers[name](...args), { name: fn.name, args }),
    chrome: { debugger: api }, ...helpers, typeAhead: true, setClosed: true,
    beginInputHold: async () => holds.push('begin'), clearInputHold: async () => holds.push('clear'),
  };
  const select = async (id) => {
    const box = await page.locator(`#${id}`).boundingBox();
    let error = null;
    try { await rules.runSelectionWith(deps, 'seat', 'site', box.x + box.width / 2, box.y + box.height / 2, 'Singapore'); }
    catch (e) { error = e.message + (e.detail ? ` ${e.detail}` : ''); }
    await delay(1500);
    const after = await page.evaluate((id) => ({ value: document.getElementById(id).value, label: document.getElementById(`${id}-label`).textContent, events: window.fixtureEvents[id], submitted: window.fixtureSubmitted }), id);
    const result = { id, error, ...after, keys: sent.length, holds: [...holds] };
    await page.evaluate(() => { document.activeElement?.blur(); window.fixtureSetup(); });
    holds = []; sent = []; await delay(1200);
    return result;
  };
  steps.mirror = await select('mirror');
  steps.reset = await select('reset');
  if (mode === 'head') {
    checks.mirrorLanded = steps.mirror.error === null && steps.mirror.value === 'Singapore' && steps.mirror.label === 'Singapore' && steps.mirror.events.length === 1 && steps.mirror.keys === 0 && !steps.mirror.submitted;
    checks.mirrorHoldCleared = JSON.stringify(steps.mirror.holds) === '["begin","clear"]';
    checks.resetRefused = steps.reset.error === 'select_target_changed moved=yes changes=1' && steps.reset.value === 'United Kingdom' && JSON.stringify(steps.reset.holds) === '["begin"]';
  } else {
    // The bug: selected:true reported while the page ends on another option.
    checks.mirrorFalseSuccess = steps.mirror.error === null && steps.mirror.value !== 'Singapore' && steps.mirror.label !== 'Singapore';
    checks.resetFalseSuccess = steps.reset.error === null && steps.reset.value === 'United Kingdom';
  }
} catch (error) {
  checks.crashed = String(error?.stack || error).slice(0, 600);
} finally { await browser?.close(); server.kill(); await rm(scratch, { recursive: true, force: true }); }
console.log(JSON.stringify(steps));
console.log(JSON.stringify(checks));
const ok = !checks.crashed && Object.values(checks).every(Boolean);
console.log(`${ok ? 'PASS' : 'FAIL'} select settle ${mode}`);
NodeProcess.exit(ok ? 0 : 1);
