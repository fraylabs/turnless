// Test fixture only: run Chromium on Boat Linux, never on the Mac.
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
  for (const mode of ['normal','covered','moved','submit','late-move','late-cover','late-pseudo','late-type']) {
    await page.setContent(`<style>.row{position:absolute;left:716px;top:440px;width:348px;height:18px}.row button{display:block;margin-left:348px;margin-top:16px;width:0;height:0;padding:0;border:0}.row button::after{content:'';position:absolute;inset:0;background:#ddd}.cover{position:absolute;left:760px;top:440px;width:100px;height:18px;z-index:5}</style><form><div class="row"><button type="${mode==='submit'?'submit':'button'}"></button></div></form>`);
    const state=await page.evaluate(async mode=>{
      const api=await import('/apps/server/src/agentBrowser/extension/page.js');
      const x=792,y=449, target=document.querySelector('button');
      window.clicks=0;window.submits=0;target.addEventListener('click',e=>{if(e.isTrusted)window.clicks++});document.querySelector('form').addEventListener('submit',e=>{e.preventDefault();window.submits++});
      const prepared=api.clickAt(x,y,'left',true,[],true);
      if(mode==='covered'){const e=document.createElement('div');e.className='cover';document.body.append(e)}
      if(mode==='moved')target.style.marginLeft='349px';
      const resolved=api.resolvePreparedClick();
      if(resolved.reason)return {prepared,resolved};
      const again=api.clickAt(resolved.x,resolved.y,'left',true,[],true,false,true);
      if(!again.clicked)return {prepared,resolved,again};
      window.disarm=()=>api.guardPreparedInput(false);
      const armed=api.guardPreparedInput(true);
      if(mode==='late-move')target.style.marginLeft='349px';
      if(mode==='late-cover'){const e=document.createElement('div');e.className='cover';document.body.append(e)}
      if(mode==='late-pseudo')document.querySelector('.row').style.width='349px';
      if(mode==='late-type')target.type='submit';
      return {prepared,resolved,again,armed};
    },mode);
    process.stdout.write(JSON.stringify({mode,...state})+'\n');
    if(process.env.EXPECT_BASE==='1') {
      if(mode==='normal' && (state.resolved.reason!=='target_geometry_invalid' || !state.resolved.detail.includes('offset_negative dx=-272 dy=-7 width=0 height=0'))) throw Error('base did not reproduce');
      continue;
    }
    if(mode==='covered'||mode==='moved') {if(!state.resolved.reason) throw Error(mode+' accepted');continue;}
    if(state.resolved.reason || !state.again?.clicked || !state.armed?.armed) throw Error(mode+' refused');
    await page.mouse.click(state.resolved.x,state.resolved.y);
    const result=await page.evaluate(()=>({guard:window.disarm(),clicks:window.clicks,submits:window.submits}));
    if(mode.startsWith('late-')) {
      if(!result.guard.blocked || result.clicks!==0 || result.submits!==0) throw Error(mode+' guard failed '+JSON.stringify(result));
    } else if(result.guard.blocked || result.clicks!==1 || result.submits!==(mode==='submit'?1:0)) throw Error(mode+' dispatch failed '+JSON.stringify(result));
  }

  await page.setContent(`<style>.row{position:absolute;left:716px;top:440px;width:348px;height:18px}.row button{display:block;margin-left:348px;margin-top:16px;width:0;height:0;padding:0;border:0}.row button::after{content:'';position:absolute;inset:0;background:#ddd}</style><div class="row"><button type="button"></button></div>`);
  await page.evaluate(()=>{window.pipelineClicks=0;document.querySelector('button').addEventListener('click', e => {if(e.isTrusted)window.pipelineClicks++})});
  const {guardedTrustedClickWith}=await import(pathToFileURL(resolve('apps/server/src/agentBrowser/extension/rules.js')).href);
  const names=['clickAt','resolvePreparedClick','waitForPreparedLayout','centerPreparedClick','guardPreparedInput'];
  const funcs=Object.fromEntries(names.map(name=>[name,{[name]:()=>{}}[name]]));
  const {guardVerdict}=await import(pathToFileURL(resolve('apps/server/src/agentBrowser/extension/page.js')).href);
  const tab={id:1,url:'http://127.0.0.1/fixture'},entry={allow:[]};
  const inTab=async (_id,fn,args=[])=>page.evaluate(async ({name,args})=>{const m=await import('/apps/server/src/agentBrowser/extension/page.js');return m[name](...args)}, {name:fn.name,args});
  const deps={readySite:async()=>({entry,tab}),siteTab:async()=>({entry,tab}),inTab,updateEntry:async()=>{},chrome:{debugger:{},webNavigation:{getAllFrames:async()=>[]}},...funcs,guardVerdict,pickChallengeFrame:()=>undefined,trustedMouse:async (_api,_tab,point,_button,_timeout,mark)=>{const p=await point();mark?.(p.x,p.y);await page.mouse.click(p.x,p.y)}};
  let outcome; try {outcome=await guardedTrustedClickWith(deps,'seat','site',792,449,'left')} catch(e) {outcome={reason:e.message,detail:e.detail}};
  const clicks=await page.evaluate(()=>window.pipelineClicks);
  process.stdout.write(JSON.stringify({mode:'pipeline',outcome,clicks})+'\n');
  if(process.env.EXPECT_BASE==='1' ? outcome.reason!=='target_geometry_invalid' || clicks!==0 : !outcome.clicked || clicks!==1) throw Error('guarded click pipeline failure');

} finally { await browser?.close();server.kill();await rm(scratch,{recursive:true,force:true}); }
