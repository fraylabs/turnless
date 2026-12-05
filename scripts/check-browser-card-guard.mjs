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
const { chromium } = createRequire(resolve('apps/desktop/package.json'))('playwright-core');
const scratch = await mkdtemp(join(tmpdir(), 'card-guard-'));
const server = spawn('python3', ['-u','-c','import http.server,sys; s=http.server.ThreadingHTTPServer(("127.0.0.1",0),http.server.SimpleHTTPRequestHandler); open(sys.argv[1],"w").write(str(s.server_port)); s.serve_forever()',join(scratch,'port')],{stdio:'ignore'});
let serverError; server.on('error', error => { serverError = error; });
let browser;
try {
  let port; for(let i=0;i<100;i++){if(serverError) throw Error(`server unavailable: ${serverError.message}`); try {const candidate=await readFile(join(scratch,'port'),'utf8'); if(/^\d+$/.test(candidate)) {port=candidate;break;}} catch {} await delay(50);}
  if(!port) throw Error('server unavailable');
  const executablePath=['chromium','chromium-browser','google-chrome'].map(n=>spawnSync('which',[n],{encoding:'utf8'})).find(r=>r.status===0)?.stdout.trim();
  if(!executablePath) throw Error('Chromium missing');
  browser=await chromium.launch({executablePath,args:['--no-sandbox']});
  const page=await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/apps/server/src/agentBrowser/stripe-card-choice.fixture.html`);
  let casesRun=0;
  for (const mode of ['sibling','wrapped','no-owner','sibling-swap','sibling-type','sibling-form','sibling-link','sibling-role','shadow'].filter(mode => !process.env.CARD_CASE || process.env.CARD_CASE === mode)) {
    casesRun++;
    await page.setContent(`<style>.row{display:block;position:relative;width:300px;height:48px}.radio{position:absolute;z-index:2;left:0;top:0;width:300px;height:48px;opacity:.01}</style>${mode==='wrapped' ? '<label class="row"><input class="radio" id="radio" type="radio">Card</label>' : '<input class="radio" id="radio" type="radio"><label class="row" for="radio">Card</label>'}`);
    if(mode==='sibling-role') await page.evaluate(()=>{const wrapper=document.createElement('div');wrapper.setAttribute('role','button');const row=document.querySelector('.row');row.before(wrapper);wrapper.append(row);});
    if(mode==='shadow') await page.evaluate(()=>{const host=document.createElement('div'); document.body.append(host);const root=host.attachShadow({mode:'open'}); root.innerHTML='<style>.row{display:block;position:relative;width:300px;height:48px}.radio{position:absolute;z-index:2;left:0;top:0;width:300px;height:48px;opacity:.01}</style><input class="radio" id="radio" type="radio"><label class="row" for="radio">Card</label>'; document.body.querySelector('#radio').remove();document.body.querySelector('.row').remove();});
    const first=await page.evaluate(async mode=>{
      const api=await import('/apps/server/src/agentBrowser/extension/page.js');
      window.inputTrusted=false;
      const root=mode==='shadow' ? document.querySelector('div').shadowRoot : document;
      const input=root.querySelector('#radio'), row=root.querySelector('.row'), rect=row.getBoundingClientRect();
      const x=rect.left+100,y=rect.top+20; const first=api.clickAt(x,y,'left',false,[],true);
      Object.assign(input.style,{width:'0px',height:'0px',left:'400px'});
      if(mode==='no-owner') row.style.left='500px';
      const resolved=api.resolvePreparedClick();
      const again=resolved.reason ? null : api.clickAt(resolved.x,resolved.y,'left',false,[],true,false,true);
      if(again?.clicked) {
        window.stopGuard=()=>api.guardPreparedInput(false);
        if(!api.guardPreparedInput(true).armed) throw Error('guard not armed');
        if(mode==='sibling-swap') { const other=document.createElement('input'); other.type='radio'; other.id='other'; document.body.append(other); row.htmlFor='other'; }
        if(mode==='sibling-type') input.type='submit';
        if(mode==='sibling-form') {const form=document.createElement('form'); form.id='otherForm'; document.body.append(form); input.setAttribute('form','otherForm');}
        if(mode==='sibling-link') {const link=document.createElement('a'); link.href='#other'; link.textContent='Other'; Object.assign(link.style,{position:'absolute',left:'90px',top:'0',width:'80px',height:'40px'}); row.append(link);}
        input.addEventListener('change',event=>window.inputTrusted=event.isTrusted);
      }
      return {first,resolved,again};
    },mode);
    if(!first.first.clicked || first.first.target!=='input') throw Error(`initial radio hit failed: ${mode}`);
    if(mode==='no-owner') {if(first.resolved.reason!=='target_geometry_invalid') throw Error('no-owner accepted');}
    else if(!Number.isFinite(first.resolved.x) || !first.again?.clicked || first.again.target!=='label') throw Error(`collapsed radio failed: ${mode} ${JSON.stringify(first)}`);
    if(mode!=='no-owner') {
      await page.mouse.click(first.resolved.x,first.resolved.y);
      const result=await page.evaluate(mode=>{const root=mode==='shadow' ? document.querySelector('div').shadowRoot : document;return {guard:window.stopGuard(),checked:root.querySelector('#radio').checked,trusted:window.inputTrusted,other:document.querySelector('#other')?.checked,hash:location.hash};},mode);
      if(['sibling-swap','sibling-type','sibling-form','sibling-link'].includes(mode) ? !result.guard.blocked || result.other || result.checked || result.trusted || (mode==='sibling-link' && result.hash==='#other') : result.guard.blocked || !result.checked || !result.trusted) throw Error(`radio trusted click failed: ${mode} ${JSON.stringify(result)}`);
    }
  }
  for (const mode of ['inside','outside'].filter(mode => !process.env.CARD_CASE || process.env.CARD_CASE === mode)) {
    casesRun++;
    await page.setContent('<button type="button" style="position:absolute;left:10px;top:20px;width:120px;height:48px"><div id="target" style="position:absolute;left:0;top:0;width:100px;height:40px">Continue</div></button>');
    const result=await page.evaluate(async mode=>{
      const api=await import('/apps/server/src/agentBrowser/extension/page.js');
      const target=document.querySelector('#target'), box=target.getBoundingClientRect(), x=box.left+80,y=box.top+10;
      const first=api.clickAt(x,y,'left',false,[],true);
      target.style.left=mode==='inside' ? '60px' : '0px'; target.style.width='40px';
      const resolved=api.resolvePreparedClick();
      return {first,resolved,x,y};
    },mode);
    if(!result.first.clicked || result.first.target!=='div') throw Error(`continue prepare failed: ${mode}`);
    if(mode==='inside' ? result.resolved.x!==result.x || result.resolved.y!==result.y : result.resolved.reason!=='target_shrank') throw Error(`continue shrink failed: ${mode} ${JSON.stringify(result)}`);
  }
  for (const mode of ['reparent','type'].filter(() => !process.env.CARD_CASE)) {
    casesRun++;
    await page.setContent('<form id="form"><button type="button" id="original"><b id="target">Continue</b></button><button type="submit" id="other">Other</button></form>');
    const result=await page.evaluate(async mode=>{
      const api=await import('/apps/server/src/agentBrowser/extension/page.js');
      const target=document.querySelector('#target'), original=document.querySelector('#original');
      const box=target.getBoundingClientRect(); const first=api.clickAt(box.x+2,box.y+2,'left',false,[],true);
      if(mode==='reparent') document.querySelector('#other').append(target); else original.type='submit';
      const after=target.getBoundingClientRect();
      return {first,second:api.clickAt(after.x+2,after.y+2,'left',true,[],true,false,true)};
    },mode);
    if(!result.first.clicked || result.second.reason!=='target_replaced') throw Error(`pre-arm guard failed: ${mode}`);
  }
  for (const mode of ['reparent','type'].filter(() => !process.env.CARD_CASE)) {
    casesRun++;
    await page.setContent('<form id="form"><button type="button" id="original"><span id="target">Continue</span></button><button type="submit" id="other">Other</button></form>');
    const outcome=await page.evaluate(async mode=>{
      const api=await import('/apps/server/src/agentBrowser/extension/page.js');
      const target=document.querySelector('#target'), original=document.querySelector('#original'), form=document.querySelector('#form');
      window.submitted=0; form.addEventListener('submit',event=>{event.preventDefault();window.submitted++});
      const box=target.getBoundingClientRect(); const prepared=api.clickAt(box.x+2,box.y+2,'left',false,[],true);
      if(!prepared.clicked || !api.guardPreparedInput(true).armed) throw Error('prepare failed');
      if(mode==='reparent') document.querySelector('#other').append(target); else original.type='submit';
      const after=target.getBoundingClientRect(); window.stopGuard=()=>api.guardPreparedInput(false);
      return {x:after.x+2,y:after.y+2};
    },mode);
    await page.mouse.click(outcome.x,outcome.y);
    const result=await page.evaluate(()=>({guard:window.stopGuard(),submitted:window.submitted}));
    if(!result.guard.blocked || result.submitted!==0) throw Error(`guard failed: ${mode}`);
  }
  if(!casesRun) throw Error(`CARD_CASE matched no cases: ${process.env.CARD_CASE}`);
  process.stdout.write('Trusted card guard fixture passed.\n');
} finally { await browser?.close();server.kill();await rm(scratch,{recursive:true,force:true}); }
