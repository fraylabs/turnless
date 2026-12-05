import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ensureBrowserInstalled } from '../src/agentBrowser/browserInstall.ts';
import { browserPin, BROWSER_VERSION } from '../src/agentBrowser/browserPins.ts';
import { execFileSync } from 'node:child_process';
import { AgentBrowserManager } from '../src/agentBrowser/AgentBrowserManager.ts';
import { stageBrowserUploadPaths } from '../src/mcp/toolkits/board/browserUploadPaths.ts';
const [stateDir, executable, project, mode = 'direct'] = process.argv.slice(2);
if (process.platform !== 'linux' || !stateDir || !executable || !project) throw Error('Boat fixture only');
fs.mkdirSync(project,{recursive:true}); void 0;
let accepted = false; let decode = 'pending'; let profile = 'pending';
const server = http.createServer((req,res) => {
  if (req.url?.startsWith('/profile?')) {profile=req.url.slice(9);res.end('ok');return;}
  if (req.url?.startsWith('/decode?')) {decode=req.url.slice(8); accepted=decode==='ok';res.end('ok');return;}
  res.setHeader('content-type','text/html'); res.end(`<!doctype html>${mode === 'chooser' ? '<button id=b style="position:fixed;left:50px;top:50px;width:220px;height:45px">Choose</button><input type=file id=f hidden>' : '<input type=file id=f style="position:fixed;left:50px;top:50px;width:220px;height:45px">'}<script>fetch('/profile?'+(localStorage.getItem('fixture-profile')||'fresh')+'-'+(document.cookie.includes('fixture_cookie=kept')?'cookie':'none'));localStorage.setItem('fixture-profile','persisted');document.cookie='fixture_cookie=kept; Path=/; Max-Age=86400';if(window.b)b.addEventListener('click',()=>f.click());f.addEventListener('change',()=>{const file=f.files[0];f.value='';if(file){const v=document.createElement('video');v.onloadeddata=()=>fetch('/decode?ok');v.onerror=()=>fetch('/decode?error-'+(v.error?.code||0));v.src=URL.createObjectURL(file);v.load()}})</script>`);
});
await new Promise(resolve=>server.listen(Number(process.env.ISSUE17_PORT || 0),'127.0.0.1',resolve));
const port=server.address().port;
const launch = process.env.ISSUE17_FIRST_USE ? async () => {
  const pin=browserPin('linux','x64'); if(!pin) throw Error('missing pin');
  const binary=await ensureBrowserInstalled(path.join(project,'browser-cache'),BROWSER_VERSION,pin,'linux');
  // The disposable Boat VM requires its sandbox helper to be root-owned.
  const helper=path.join(path.dirname(binary),'chrome-sandbox');
  if (!fs.existsSync(helper)) fs.copyFileSync(path.join(path.dirname(binary),'chrome_sandbox'),helper);
  execFileSync('sudo',['-n','chown','root:root',helper]);
  execFileSync('sudo',['-n','chmod','4755',helper]);
  return binary;
} : executable;
const manager=new AgentBrowserManager({stateDir,executable:launch});
try {
  const args={seat:'fixture-seat',site:'fixture'};
  await manager.open('fixture-company',{...args,title:'Upload fixture',url:`http://127.0.0.1:${port}/`,allow:[`^http://127\\.0\\.0\\.1:${port}([/?#]|$)`]});
  await manager.page('fixture-company','screenshot',args);
  const {tabId}=await manager.page('fixture-company','where',args);
  const staged=await stageBrowserUploadPaths({paths:[process.env.ISSUE17_VIDEO ?? 'fixture.mp4'],projectRoot:project,threadId:args.seat,journal:manager.uploadJournal});
  const operationId=randomUUID(); await manager.retainUpload('fixture-company',tabId,{...staged,selectionId:operationId});
  let code='success';
  try { await manager.page('fixture-company','upload',{...args,x:100,y:70,files:staged.paths,names:staged.names,operationId,tabId}); }
  catch(error) { code=error.code ?? 'unexpected_error'; }
  await new Promise(resolve=>setTimeout(resolve,10000));
  console.log(JSON.stringify({mode,result:code,pageAcceptedFile:accepted,decode,profile}));
  if(process.env.ISSUE17_PROFILE_EXPECT && profile !== process.env.ISSUE17_PROFILE_EXPECT) throw Error('profile continuity failed');
  if(code!=='success' || !accepted) process.exitCode=1;
} finally { await manager.shutdown(); await new Promise(resolve=>server.close(resolve)); }
