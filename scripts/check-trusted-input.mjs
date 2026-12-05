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
  await page.goto(`http://127.0.0.1:${port}/apps/server/src/agentBrowser/trusted-input.fixture.html`);
  await page.waitForFunction(() => !!window.fixtureHelpers);
  const cdp = await page.context().newCDPSession(page);
  const api = {attach:async()=>{},detach:async()=>{},sendCommand:(_target, method, params)=>cdp.send(method,params)};
  const rules = await import('../apps/server/src/agentBrowser/extension/rules.js');
  const helpers = await import('../apps/server/src/agentBrowser/extension/page.js');
  const entry = {submitPending:false}, tab = {id:1,url:page.url()};
  const inTab=async (_id,fn,args=[])=>page.evaluate(({name,args})=>window.fixtureHelpers[name](...args),{name:fn.name,args});
  const deps = {readySite:async()=>({entry,tab}),inTab,debuggerApi:api,...helpers};
  for (const [selector, text] of [['#plain','alpha'],['#area','one\ntwo'],['#editor','rich text']]) {
    await page.focus(selector);
    await rules.guardedTrustedTypeWith(deps,'seat','site',text,tab);
  }
  await page.focus('#password');
  try { await rules.guardedTrustedTypeWith(deps,'seat','site','refused',tab); throw Error('password accepted'); }
  catch (error) { if (error.message !== 'password_field') throw error; }
  await page.focus('#plain');
  for (const key of ['Home','End','Backspace','Tab','PageDown','PageUp']) {
    const prepared=await inTab(1,helpers.pressKey,[key,false,true]);
    if (!prepared.ready) throw Error(prepared.reason);
    await helpers.trustedKeyInput(api,1,key,false,async()=>{const result=await inTab(1,helpers.checkKeyTarget,[prepared.nonce]);if (!result.ready) throw Error(result.reason);});
    await inTab(1,helpers.discardKeyTarget,[prepared.nonce]);
  }
  await page.focus('#area');
  const enter=await inTab(1,helpers.pressKey,['Enter',false,true]);
  await helpers.trustedKeyInput(api,1,'Enter',false,async()=>{const r=await inTab(1,helpers.checkKeyTarget,[enter.nonce]);if(!r.ready)throw Error(r.reason);});
  await inTab(1,helpers.discardKeyTarget,[enter.nonce]);
  await delay(600);
  await page.evaluate(() => window.scrollTo({top:0, behavior:"instant"}));
  await delay(200);
  const scroll=await page.locator('#scroll').boundingBox();
  const wheel=await inTab(1,helpers.scrollAt,[scroll.x+10,scroll.y+10,0,90]);
  await helpers.trustedWheelInput(api,1,scroll.x+10,scroll.y+10,0,90,async()=>{const r=await inTab(1,helpers.checkScrollTarget,[wheel.nonce]);if(!r.ready)throw Error(r.reason);});
  await page.waitForFunction(() => document.querySelector('#scroll').scrollTop > 0, null, {timeout:3000});
  await inTab(1,helpers.discardScrollTarget,[wheel.nonce]);
  const src=await page.locator('#drag').boundingBox(), dst=await page.locator('#drop').boundingBox();
  const x=src.x+src.width/2,y=src.y+src.height/2,toX=dst.x+dst.width/2,toY=dst.y+dst.height/2;
  const held=await inTab(1,helpers.prepareDrag,[x,y,toX,toY]); if(!held.ready)throw Error(held.reason);
  const validate=fn=>async()=>{const r=await inTab(1,fn,[held.nonce]);if(!r.ready)throw Error(r.reason);};
  await helpers.trustedDragInput(api,1,x,y,toX,toY,async()=>{await validate(helpers.checkDragTarget)();const r=await inTab(1,helpers.guardDragInput,[held.nonce,true]);if(!r.armed)throw Error(r.reason);},validate(helpers.checkDragDestination));
  const dragGuard=await inTab(1,helpers.guardDragInput,[held.nonce,false]);
  if(dragGuard.blocked!==false)throw Error('drag guard blocked');
  await inTab(1,helpers.discardDragTarget,[held.nonce]);
  // Replace the hit target after validation but immediately before trusted input.
  for (const mode of ['source','destination'].filter(mode=>!process.env.DRAG_RACE_CASE || process.env.DRAG_RACE_CASE===mode)) {
    const race=await inTab(1,helpers.prepareDrag,[x,y,toX,toY]); if(!race.ready)throw Error(race.reason);
    const check=fn=>async()=>{const r=await inTab(1,fn,[race.nonce]);if(!r.ready)throw Error(r.reason);};
    const raceApi={...api,sendCommand:async(target,method,params)=>{
      if ((mode==='source' && params.type==='mousePressed') || (mode==='destination' && params.type==='mouseReleased')) {
        const point=mode==='source'?{x,y}:{x:toX,y:toY};
        await page.evaluate(({x,y})=>{const overlay=document.createElement('div');overlay.id='race-overlay';Object.assign(overlay.style,{position:'fixed',left:`${x-10}px`,top:`${y-10}px`,width:'20px',height:'20px',zIndex:'999999'});window.raceEvents=[];for(const type of ['pointerdown','mousedown','pointerup','mouseup','drop'])overlay.addEventListener(type,e=>window.raceEvents.push(type));overlay.addEventListener('dragover',e=>e.preventDefault());document.body.append(overlay);},point);
        if(mode==='destination'){
          await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:toX-2,y:toY,button:'left',buttons:1});
          await delay(50);
          await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:toX,y:toY,button:'left',buttons:1});
          await delay(50);
        }
      }
      return api.sendCommand(target,method,params);
    }};
    let raceError;
    try { await helpers.trustedDragInput(raceApi,1,x,y,toX,toY,async()=>{await check(helpers.checkDragTarget)();if(!process.env.DRAG_RACE_UNGUARDED){const r=await inTab(1,helpers.guardDragInput,[race.nonce,true]);if(!r.armed)throw Error(r.reason);}},check(helpers.checkDragDestination)); }
    catch(error) { raceError=error.message; }
    const verdict=process.env.DRAG_RACE_UNGUARDED ? {blocked:false} : await inTab(1,helpers.guardDragInput,[race.nonce,false]);
    const wrongEvents=await page.evaluate(()=>{const events=window.raceEvents;document.querySelector('#race-overlay')?.remove();return events;});
    await inTab(1,helpers.discardDragTarget,[race.nonce]);
    if (raceError && raceError!=='drag_may_have_landed') throw Error(`unexpected drag ${mode} error ${raceError}`);
    if (!verdict.blocked || wrongEvents.length) throw Error(`drag ${mode} race was not blocked: ${wrongEvents.join(',')}`);
    process.stdout.write(`Trusted drag ${mode} race blocked\n`);
  }
  // A failed drop validation must end the held mouse gesture before another action.
  const failed=await inTab(1,helpers.prepareDrag,[x,y,toX,toY]); if(!failed.ready)throw Error(failed.reason);
  const beforeDrops=await page.evaluate(()=>window.events.filter(e=>e.name==='drop').length);
  let failedError;
  try { await helpers.trustedDragInput(api,1,x,y,toX,toY,async()=>{const r=await inTab(1,helpers.guardDragInput,[failed.nonce,true]);if(!r.armed)throw Error(r.reason);},async()=>{throw Error('drag_target_changed');},8000,()=>inTab(1,helpers.guardDragInput,[failed.nonce,'cancel'])); } catch(error) {failedError=error.message;}
  await inTab(1,helpers.guardDragInput,[failed.nonce,false]); await inTab(1,helpers.discardDragTarget,[failed.nonce]);
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:toX,y:toY});
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:toX,y:toY,button:'left',buttons:0,clickCount:1});
  await delay(100);
  const afterDrops=await page.evaluate(()=>window.events.filter(e=>e.name==='drop').length);
  if(failedError!=='drag_may_have_landed' || beforeDrops!==afterDrops) throw Error('Failed drag remained active: '+JSON.stringify({failedError,beforeDrops,afterDrops}));
  console.log('Failed drag released without a later drop');
  const pageScroll=await inTab(1,helpers.scrollAt,[750,200,0,220]);
  if(!pageScroll.ready) throw Error(pageScroll.reason);
  await helpers.trustedWheelInput(api,1,750,200,0,220,async()=>{const r=await inTab(1,helpers.checkScrollTarget,[pageScroll.nonce]);if(!r.ready)throw Error(r.reason);});
  await page.waitForFunction(() => window.scrollY > 0, null, {timeout:3000});
  await inTab(1,helpers.discardScrollTarget,[pageScroll.nonce]);
  const events=await page.evaluate(()=>window.events);
  if (!events.some(e=>e.name==='drop') || events.some(e=>!e.trusted)) throw Error('Input was not trusted or drop did not occur');
  process.stdout.write('Trusted input fixture passed\n');

} finally { await browser?.close(); server.kill(); await rm(scratch,{recursive:true,force:true}); }
