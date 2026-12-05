// Test fixture only: run Chromium on Boat Linux, never on the Mac.
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
if (process.platform !== 'linux') throw Error('Linux fixture only');
process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const require = createRequire(resolve('apps/desktop/package.json'));
const { chromium } = require('playwright-core');
const scratch = await mkdtemp(join(tmpdir(), 'date-input-'));
const server = spawn('python3', ['-u', '-c', 'import http.server,sys; s=http.server.ThreadingHTTPServer(("127.0.0.1",0),http.server.SimpleHTTPRequestHandler); open(sys.argv[1],"w").write(str(s.server_port)); s.serve_forever()', join(scratch,'port')], {stdio:'ignore'});
let browser;
try {
  let port;
  for (let i=0;i<100;i++) { try { port = await readFile(join(scratch,'port'),'utf8'); break; } catch { await delay(50); } }
  if (!port) throw Error('server unavailable');
  const executablePath = process.env.CHROMIUM_PATH || ['chromium','chromium-browser','google-chrome'].map(name => spawnSync('which',[name],{encoding:'utf8'})).find(result => result.status === 0)?.stdout.trim();
  if (!executablePath) throw Error('Chromium is required');
  browser = await chromium.launch({executablePath, args:['--no-sandbox']});
  const page = await browser.newPage({viewport:{width:1200,height:900}});
  await page.goto(`http://127.0.0.1:${port}/apps/server/src/agentBrowser/date-input.fixture.html`);
  await page.waitForFunction(() => !!window.fixtureHelpers);
  const cdp = await page.context().newCDPSession(page);
  const api = {attach:async()=>{},detach:async()=>{},sendCommand:(_target, method, params)=>cdp.send(method,params)};
  const rules = await import('../apps/server/src/agentBrowser/extension/rules.js');
  const helpers = await import('../apps/server/src/agentBrowser/extension/page.js');
  const entry = {submitPending:false, allow:[]}, tab = {id:1,url:page.url()};
  const inTab = async (_id,fn,args=[])=>page.evaluate(({name,args})=>window.fixtureHelpers[name](...args),{name:fn.name,args});
  const deps = {readySite:async()=>({entry,tab}), siteTab:async()=>({entry,tab}), inTab, updateEntry:async()=>{}, chrome:{debugger:api, webNavigation:{getAllFrames:async()=>[]}}, debuggerApi:api, pickChallengeFrame:()=>undefined, ...helpers};
  const centre = async (selector) => { const box = await page.locator(selector).boundingBox(); return [box.x + box.width/2, box.y + box.height/2]; };
  const value = '1990-01-31';
  // Click the date input: focused, no picker, no mouse events on the page.
  const [x, y] = await centre('#birth');
  const clicked = await rules.guardedTrustedClickWith(deps, 'seat', 'site', x, y, 'left');
  const state = await page.evaluate(() => { const el = document.querySelector('#birth'); let open = false; try { open = el.matches(':open'); } catch {} return {focused: document.activeElement === el, open, mouse: window.events.filter(e => e.name === 'mousedown' || e.name === 'click').length}; });
  if (!clicked.clicked || clicked.submitted || !state.focused || state.open || state.mouse) throw Error('Date click did not focus without a picker: '+JSON.stringify({clicked, state}));
  console.log('Date input click: focused, picker not opened, no mouse events');
  // A locale-ordered value is refused before anything changes.
  let formatError;
  try { await rules.guardedTrustedTypeWith(deps, 'seat', 'site', '01311990', tab); } catch (error) { formatError = error.message; }
  if (formatError !== 'picker_value_format' || await page.evaluate(() => document.querySelector('#birth').value !== '' || window.events.length)) throw Error('Non-ISO value not refused cleanly: '+formatError);
  console.log('Non-ISO date refused: picker_value_format, field untouched');
  // browser_type sets the ISO value; the result never carries it.
  const typed = await rules.guardedTrustedTypeWith(deps, 'seat', 'site', value, tab);
  const after = await page.evaluate(() => ({value: document.querySelector('#birth').value, events: window.events.filter(e => e.id === 'birth').map(e => e.name), submitted: window.submitted}));
  if (JSON.stringify(typed) !== '{"typed":true}' || after.value !== value || JSON.stringify(after.events) !== '["input","change"]' || after.submitted) throw Error('Date typing failed: '+JSON.stringify({typed, events: after.events, valueMatches: after.value === value}));
  console.log('Date input typed: value matches, one input and one change, result {typed:true} only, no submit');
  // An impossible date is reported without echoing it.
  await page.evaluate(() => { document.querySelector('#birth').value = ''; });
  let rejected;
  try { await rules.guardedTrustedTypeWith(deps, 'seat', 'site', '1990-02-31', tab); } catch (error) { rejected = error; }
  if (rejected?.message !== 'picker_value_rejected' || String(rejected.detail ?? '').includes('1990')) throw Error('Impossible date not rejected: '+rejected?.message);
  console.log('Impossible date rejected: picker_value_rejected, no value echoed');
  // Time and month inputs take their ISO forms too.
  for (const [selector, iso] of [['#at','14:30'],['#month','1990-01']]) {
    const [tx, ty] = await centre(selector);
    await rules.guardedTrustedClickWith(deps, 'seat', 'site', tx, ty, 'left');
    await rules.guardedTrustedTypeWith(deps, 'seat', 'site', iso, tab);
    if (await page.evaluate(([s, v]) => document.querySelector(s).value !== v, [selector, iso])) throw Error(`${selector} typing failed`);
  }
  console.log('Time and month inputs typed');
  // A select keeps its refusal.
  const [sx, sy] = await centre('#pick');
  let selectError;
  try { await rules.guardedTrustedClickWith(deps, 'seat', 'site', sx, sy, 'left'); } catch (error) { selectError = error.message; }
  if (selectError !== 'native_picker_refused') throw Error('Select click not refused: '+selectError);
  console.log('Select click still refused: native_picker_refused');
  console.log('DATE INPUT FIXTURE PASS');
} finally {
  await browser?.close();
  server.kill();
  await rm(scratch, {recursive:true, force:true});
}
