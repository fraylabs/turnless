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
const scratch = await mkdtemp(join(tmpdir(), 'trusted-select-'));
const server = spawn('python3', ['-u', '-c', 'import http.server,sys; s=http.server.ThreadingHTTPServer(("127.0.0.1",0),http.server.SimpleHTTPRequestHandler); open(sys.argv[1],"w").write(str(s.server_port)); s.serve_forever()', join(scratch,'port')], {stdio:'ignore'});
let browser;
try {
  let port;
  for (let i=0;i<100;i++) { try { port = await readFile(join(scratch,'port'),'utf8'); break; } catch { await delay(50); } }
  if (!port) throw Error('server unavailable');
  const executablePath = process.env.CHROMIUM_PATH || ['chromium','chromium-browser','google-chrome'].map(name => spawnSync('which',[name],{encoding:'utf8'})).find(result => result.status === 0)?.stdout.trim();
  if (!executablePath) throw Error('Chromium is required');
  browser = await chromium.launch({executablePath, args:['--no-sandbox']});
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/apps/server/src/agentBrowser/trusted-select.fixture.html`);
  await page.waitForFunction(() => !!window.fixtureHelpers);
  const box = await page.locator('#choice').boundingBox();
  const cdp = await page.context().newCDPSession(page);
  const api = {attach:async()=>{},detach:async()=>{},sendCommand:(_target, method, params)=>cdp.send(method,params)};
  const rules = await import('../apps/server/src/agentBrowser/extension/rules.js');
  const helpers = await import('../apps/server/src/agentBrowser/extension/page.js');
  const entry = {submitPending:false}, tab = {id:1,url:page.url()};
  const deps = {readySite:async()=>({entry,tab}), inTab:async (_id,fn,args=[])=>page.evaluate(({name,args})=>window.fixtureHelpers[name](...args),{name:fn.name,args}),chrome:{debugger:api}, ...helpers};
  await rules.runTrustedSelectWith(deps,'seat','site',box.x+box.width/2,box.y+box.height/2,'Gamma');
  const result = await page.evaluate(()=>({value:document.querySelector('select').value,events:window.fixtureEvents}));
  if (result.value !== 'Gamma' || !result.events.length || result.events.some(e=>!e.trusted)) throw Error('Trusted selection or readback failed');
  if (result.events.length !== 1) throw Error(`Selection emitted ${result.events.length} changes; intermediate changes could submit`);
  const submitted = await page.evaluate(()=>window.fixtureSubmitted);
  if (submitted) throw Error('Native select submitted its form');
  const longBox = await page.locator('#long').boundingBox();
  await page.evaluate(() => {
    const select = document.querySelector('#long');
    select.innerHTML = Array.from({length:200}, (_,i) => `<option>Option ${i}</option>`).join('');
    window.farEvents = [];
    for (const type of ['input', 'change']) select.addEventListener(type, e => window.farEvents.push({type, trusted:e.isTrusted}));
  });
  const sendOriginal = api.sendCommand;
  api.sendCommand = async (...args) => {
    const params = args[2];
    if (params?.type === 'rawKeyDown' && params.key === 'ArrowDown') {
      const state = await page.evaluate(() => ({open:document.querySelector('#long').matches(':open'), index:document.querySelector('#long').selectedIndex, events:window.farEvents.length}));
      if (!state.open || state.index !== 0 || state.events !== 0) throw Error('Native picker moved or emitted events before commit: '+JSON.stringify(state));
    }
    return sendOriginal(...args);
  };
  await rules.runSelectionWith(deps,'seat','site',longBox.x+4,longBox.y+4,'Option 39');
  api.sendCommand = sendOriginal;
  const far = await page.evaluate(() => ({index:document.querySelector('#long').selectedIndex, events:window.farEvents, submitted:window.fixtureSubmitted}));
  if (far.index !== 39 || far.submitted || JSON.stringify(far.events) !== JSON.stringify([{type:'input',trusted:true},{type:'change',trusted:true}])) throw Error('Far selection failed: '+JSON.stringify(far));
  console.log('Far native selection: zero events during move; one trusted input and change at commit');
  // If a picker closes before the next validation, no navigation/Enter is sent.
  await page.evaluate(() => { document.querySelector('#long').selectedIndex = 0; window.farEvents = []; });
  const inTabOriginal = deps.inTab;
  let closed = false, subsequentKey = false;
  deps.inTab = async (...args) => {
    const result = await inTabOriginal(...args);
    if (!closed && args[1].name === 'guardSelectionKeys' && args[2]?.[1] === true) {
      closed = true;
      await cdp.send('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27,nativeVirtualKeyCode:27});
      await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27,nativeVirtualKeyCode:27});
    }
    return result;
  };
  api.sendCommand = async (...args) => { if (closed && args[1] === 'Input.dispatchKeyEvent') subsequentKey = true; return sendOriginal(...args); };
  let closedError;
  try { await rules.runSelectionWith(deps,'seat','site',longBox.x+4,longBox.y+4,'Option 39'); } catch (error) { closedError = error.message; }
  deps.inTab = inTabOriginal; api.sendCommand = sendOriginal;
  if (!closed || closedError !== 'select_popup_closed' || subsequentKey || (await page.evaluate(()=>window.farEvents.length))) throw Error('Closed popup did not refuse before key: '+JSON.stringify({closed, closedError, subsequentKey}));
  console.log('Closed popup refused before navigation or Enter');
  // Mutations visible to the final pre-Enter check must refuse without Enter.
  for (const mutation of ['value', 'text', 'index']) {
    await page.evaluate(() => { const select=document.querySelector('#long'); select.innerHTML=Array.from({length:200}, (_,i)=>`<option value="value-${i}">Option ${i}</option>`).join(''); window.farEvents=[]; });
    let validations = 0, mutated = false, sentEnter = false;
    deps.inTab = async (...args) => {
      if (args[1].name === 'checkSelectionTarget' && args[2]?.[1] && args[2]?.[2] && ++validations === 41) {
        mutated = true;
        await page.evaluate((kind) => { const select=document.querySelector('#long'), option=select.options[39]; if(kind==='value') option.value='changed'; else if(kind==='text') option.textContent='Changed'; else select.insertBefore(option,select.options[38]); }, mutation);
      }
      return inTabOriginal(...args);
    };
    api.sendCommand = async (...args) => { if (args[2]?.type === 'keyDown' && args[2]?.key === 'Enter') sentEnter = true; return sendOriginal(...args); };
    let outcome;
    try { await rules.runSelectionWith(deps,'seat','site',longBox.x+4,longBox.y+4,'Option 39'); }
    catch (error) { outcome = error.message; }
    deps.inTab = inTabOriginal; api.sendCommand = sendOriginal;
    if (!mutated || sentEnter || outcome !== 'select_target_changed') throw Error('Precommit '+mutation+' mutation was not refused: '+JSON.stringify({validations,mutated,sentEnter,outcome}));
    await cdp.send('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27,nativeVirtualKeyCode:27});
    await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27,nativeVirtualKeyCode:27});
  }
  await page.evaluate(() => { const select=document.querySelector('#long'); select.innerHTML=Array.from({length:200}, (_,i)=>`<option>Option ${i}</option>`).join(''); });
  console.log('Precommit index, value and text mutations refused before Enter');
  // Change focus after the last validation but immediately before trusted input.
  await page.evaluate(() => {
    const select = document.querySelector('#long'); select.selectedIndex = 0;
    window.farEvents = []; window.wrongKeys = [];
    const button = document.querySelector('#sample-form button');
    for (const type of ['keydown', 'keyup']) button.addEventListener(type, e => window.wrongKeys.push(type));
  });
  let raced = false;
  api.sendCommand = async (...args) => {
    if (!raced && args[2]?.type === 'rawKeyDown' && args[2]?.key === 'ArrowDown') {
      raced = true; await page.evaluate(() => document.querySelector('#sample-form button').focus());
    }
    return sendOriginal(...args);
  };
  let raceError;
  try { await rules.runSelectionWith(deps,'seat','site',longBox.x+4,longBox.y+4,'Option 39'); }
  catch (error) { raceError = error.message; }
  api.sendCommand = sendOriginal;
  const racedState = await page.evaluate(() => ({events:window.farEvents, keys:window.wrongKeys, submitted:window.fixtureSubmitted, index:document.querySelector('#long').selectedIndex}));
  if (!raced || !raceError || racedState.events.length || racedState.keys.length || racedState.submitted || racedState.index !== 0) throw Error('Focus race leaked input: '+JSON.stringify({raceError,racedState}));
  console.log('Focus race refused without wrong-target key or selection events');
  // A single-step Home key must not reach another control after focus changes.
  await page.evaluate(() => { const select=document.querySelector('#choice'); select.selectedIndex=1; window.wrongKeys=[]; window.fixtureSubmitted=false; });
  let singleRaced=false;
  api.sendCommand=async (...args)=>{
    if(!singleRaced && args[2]?.type==='rawKeyDown' && args[2]?.key==='Home') {singleRaced=true; await page.evaluate(()=>document.querySelector('#sample-form button').focus());}
    return sendOriginal(...args);
  };
  let singleError;
  try {await rules.runSelectionWith(deps,'seat','site',box.x+box.width/2,box.y+box.height/2,'Alpha');} catch(error) {singleError=error.message;}
  api.sendCommand=sendOriginal;
  const singleState=await page.evaluate(()=>({keys:window.wrongKeys,submitted:window.fixtureSubmitted,index:document.querySelector('#choice').selectedIndex}));
  if(!singleRaced || !singleError || singleState.keys.length || singleState.submitted || singleState.index!==1) throw Error('Single-step focus race leaked input: '+JSON.stringify({singleRaced,singleError,singleState}));
  console.log('Single-step focus race blocked before wrong-target input');
  // Replace the intended option immediately before the commit key.
  await page.evaluate(() => { document.querySelector('#long').selectedIndex = 0; window.farEvents = []; window.fixtureSubmitted = false; });
  let replaced = false;
  api.sendCommand = async (...args) => {
    if (!replaced && args[2]?.type === 'keyDown' && args[2]?.key === 'Enter') {
      replaced = true;
      await page.evaluate(() => { const select=document.querySelector('#long'); const old=select.options[39]; const copy=old.cloneNode(true); old.replaceWith(copy); });
    }
    return sendOriginal(...args);
  };
  let replacementError;
  try { await rules.runSelectionWith(deps,'seat','site',longBox.x+4,longBox.y+4,'Option 39'); }
  catch (error) { replacementError = {code:error.message, detail:error.detail}; }
  api.sendCommand = sendOriginal;
  const replacedState = await page.evaluate(() => ({events:window.farEvents, submitted:window.fixtureSubmitted, index:document.querySelector('#long').selectedIndex}));
  console.log('Option replacement race: '+JSON.stringify({replacementError,replacedState}));
  const replacementFailed = !replaced || replacementError?.code !== "select_target_changed" || !replacementError?.detail?.includes("Option 39") || replacedState.submitted;
  await page.evaluate(() => { const select=document.querySelector('#long'); select.innerHTML=Array.from({length:200}, (_,i)=>`<option>Option ${i}</option>`).join(''); });
  // Close the picker just before Enter, after validation, while keeping focus.
  await page.evaluate(() => { document.querySelector('#long').selectedIndex = 0; window.farEvents = []; window.fixtureSubmitted = false; });
  let dismissed = false;
  api.sendCommand = async (...args) => {
    if (!dismissed && args[2]?.type === 'keyDown' && args[2]?.key === 'Enter') {
      dismissed = true;
      await cdp.send('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27,nativeVirtualKeyCode:27,modifiers:0});
      await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27,nativeVirtualKeyCode:27,modifiers:0});
      console.log('After injected escape: '+JSON.stringify(await page.evaluate(() => ({open:document.querySelector('#long').matches(':open'), index:document.querySelector('#long').selectedIndex, events:window.farEvents, submitted:window.fixtureSubmitted}))));
    }
    return sendOriginal(...args);
  };
  let dismissError;
  try { await rules.runSelectionWith(deps,'seat','site',longBox.x+4,longBox.y+4,'Option 39'); }
  catch (error) { dismissError = {code:error.message, detail:error.detail}; }
  api.sendCommand = sendOriginal;
  const dismissState = await page.evaluate(() => ({events:window.farEvents, submitted:window.fixtureSubmitted, index:document.querySelector('#long').selectedIndex}));
  if (!dismissed || dismissError?.code !== 'select_observed_after_interruption' || !dismissError?.detail?.includes('Option 39') || dismissState.submitted || dismissState.index !== 39) throw Error('Dismissal readback incorrect: '+JSON.stringify({dismissError,dismissState}));
  console.log('Popup dismissal committed a selection; interrupted result identifies the selected option and no form submitted');
  if (replacementFailed) throw Error('Option replacement race leaked selection or submit');


  const sizeBox = await page.locator('#size option').first().boundingBox();
  const sizeBefore = await page.locator('#size').inputValue();
  try { await rules.runSelectionWith(deps,'seat','site',sizeBox.x+4,sizeBox.y+4,'Size Three'); throw Error('Native list selection unexpectedly succeeded'); }
  catch (error) { if(error.message !== 'select_native_list_unsupported')throw error; }
  if (await page.locator('#size').inputValue() !== sizeBefore) throw Error('Native list refusal changed value');
  const shadowBox = await page.locator('#shadow').locator('select').boundingBox();
  await rules.runSelectionWith(deps,'seat','site',shadowBox.x+4,shadowBox.y+4,'Shadow pick');
  if (await page.locator('#shadow').locator('select').inputValue() !== 'Shadow pick') throw Error('Shadow select failed');
  // A cover outside a closed shadow tree must be stopped before it receives a press.
  await page.evaluate(() => {
    const host=document.createElement('div'); host.id='closed-race-host'; Object.assign(host.style,{position:'fixed',left:'450px',top:'50px',width:'160px',height:'40px'});
    document.body.append(host); const root=host.attachShadow({mode:'closed'}); root.innerHTML='<select><option>One</option><option>Two</option></select>';
    globalThis.chrome.dom={openOrClosedShadowRoot:el=>el===host?root:el.shadowRoot}; window.shadowWrong=[];
  });
  let covered=false;
  api.sendCommand=async (...args)=>{
    if(!covered && args[2]?.type==='mousePressed') {covered=true; await page.evaluate(()=>{const overlay=document.createElement('div');overlay.id='closed-cover';Object.assign(overlay.style,{position:'fixed',left:'450px',top:'50px',width:'160px',height:'40px',zIndex:'999999'});for(const t of ['pointerdown','mousedown','click'])overlay.addEventListener(t,e=>window.shadowWrong.push(t));document.body.append(overlay);});}
    return sendOriginal(...args);
  };
  let shadowError; try {await rules.runSelectionWith(deps,'seat','site',460,60,'Two');} catch(error){shadowError=error.message;}
  api.sendCommand=sendOriginal; const shadowWrong=await page.evaluate(()=>window.shadowWrong);
  if(!covered || !shadowError || shadowWrong.length) throw Error('Closed shadow cover received input: '+JSON.stringify({covered,shadowError,shadowWrong}));
  await page.evaluate(()=>{document.querySelector('#closed-cover').remove();document.querySelector('#closed-race-host').remove();});
  console.log('Closed-shadow external cover blocked');
  const listBox = await page.locator('#list').boundingBox();
  await rules.runSelectionWith(deps,'seat','site',listBox.x+4,listBox.y+4,'Two');
  const aria = await page.evaluate(()=>({selected:document.querySelectorAll('#list [role=option]')[1].getAttribute('aria-selected'),events:window.fixtureEvents}));
  if (aria.selected !== 'true' || aria.events.some(e=>!e.trusted)) throw Error('Trusted ARIA selection failed');
  const readbackChecks = await page.evaluate(() => {
    const h=window.fixtureHelpers, select=document.querySelector('#choice');
    select.selectedIndex=0; const rect=select.getBoundingClientRect();
    const held=h.prepareSelection(rect.left+rect.width/2,rect.top+rect.height/2,'Gamma');
    select.selectedIndex=1;
    const ordinary=h.readInterruptedSelection(held.nonce);
    select.setAttribute('autocomplete','cc-exp'); const card=h.readInterruptedSelection(held.nonce); select.removeAttribute('autocomplete');
    select.options[1].label='A'.repeat(48); const keylike=h.readInterruptedSelection(held.nonce);
    h.discardSelection(held.nonce);
    return {ordinary,card,keylike};
  });
  if (readbackChecks.ordinary.option !== 'Beta' || readbackChecks.card.available !== false || readbackChecks.keylike.available !== false) throw Error('Interrupted readback privacy failed: '+JSON.stringify(readbackChecks));
  const checks = await page.evaluate(() => {
    const h=window.fixtureHelpers;
    const at=(element, label) => { const rect=element.getBoundingClientRect(); return h.prepareSelection(rect.left+rect.width/2,rect.top+rect.height/2,label); };
    const result = [
      [at(document.querySelector('#extra'),'Hidden').reason,'option_not_found'],
      [at(document.querySelector('#extra'),'Disabled').reason,'option_disabled'],
      [at(document.querySelector('#duplicate'),'Same').reason,'option_ambiguous'],
      [at(document.querySelector('#groups'),'Hidden group').reason,'option_not_found'],
      [at(document.querySelector('#groups'),'Disabled group').reason,'option_disabled'],
      [at(document.querySelector('#multi'),'A').reason,'select_multiple'],
      [at(document.querySelector('#disabled'),'Disabled').reason,'select_disabled'],
      [at(document.querySelector('#ordinary'),'none').reason,'select_not_found'],
      [at(document.querySelector('#frame'),'none').reason,'select_target_unavailable'],
    ];
    const shadow = at(document.querySelector('#shadow').shadowRoot.querySelector('select'),'Shadow pick');
    result.push([shadow.ready,true]); if (shadow.nonce) h.discardSelection(shadow.nonce);
    return result;
  });
  if (checks.some(([actual, expected])=>actual!==expected)) throw Error('Native refusal fixture failed: '+JSON.stringify(checks));
  process.stdout.write('Trusted select fixture passed\n');
} finally { await browser?.close(); server.kill(); await rm(scratch,{recursive:true,force:true}); }
