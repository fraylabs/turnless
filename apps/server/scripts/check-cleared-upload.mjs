import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AgentBrowserManager } from '../src/agentBrowser/AgentBrowserManager.ts';
import { stageBrowserUploadPaths } from '../src/mcp/toolkits/board/browserUploadPaths.ts';
const [stateDir, executable, project, mode = 'direct'] = process.argv.slice(2);
if (process.platform !== 'linux' || !stateDir || !executable || !project) throw Error('Boat fixture only');
fs.mkdirSync(project,{recursive:true}); fs.writeFileSync(path.join(project,'fixture.txt'),'a'.repeat(262144));
let accepted = false;
const server = http.createServer((req,res) => {
  if (req.url === '/accepted') { accepted = true; res.end('ok'); return; }
  res.setHeader('content-type','text/html'); res.end(`<!doctype html>${mode === 'chooser' ? '<button id=b style="position:fixed;left:50px;top:50px;width:220px;height:45px">Choose</button><input type=file id=f hidden>' : '<input type=file id=f style="position:fixed;left:50px;top:50px;width:220px;height:45px">'}<script>if(window.b)b.addEventListener('click',()=>f.click());f.addEventListener('change',()=>{const file=f.files[0];f.value='';if(file)(async()=>{let ok=file.size===262144;for(let i=0;i<4;i++){await new Promise(r=>setTimeout(r,2000));const v=await file.slice(i*65536,(i+1)*65536).text();ok=ok&&v.length===65536&&/^a+$/.test(v)}if(ok)fetch('/accepted')})()})</script>`);
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const port=server.address().port, manager=new AgentBrowserManager({stateDir,executable});
try {
  const args={seat:'fixture-seat',site:'fixture'};
  await manager.open('fixture-company',{...args,title:'Upload fixture',url:`http://127.0.0.1:${port}/`,allow:[`^http://127\\.0\\.0\\.1:${port}([/?#]|$)`]});
  await manager.page('fixture-company','screenshot',args);
  const {tabId}=await manager.page('fixture-company','where',args);
  const staged=await stageBrowserUploadPaths({paths:['fixture.txt'],projectRoot:project,threadId:args.seat,journal:manager.uploadJournal});
  const operationId=randomUUID(); await manager.retainUpload('fixture-company',tabId,{...staged,selectionId:operationId});
  let code='success';
  try { await manager.page('fixture-company','upload',{...args,x:100,y:70,files:staged.paths,names:staged.names,operationId,tabId}); }
  catch(error) { code=error.code ?? 'unexpected_error'; }
  await new Promise(resolve=>setTimeout(resolve,10000));
  console.log(JSON.stringify({mode,result:code,pageAcceptedFile:accepted}));
  if(code!=='success' || !accepted) process.exitCode=1;
} finally { await manager.shutdown(); await new Promise(resolve=>server.close(resolve)); }
