import * as http from 'node:http';
import { AgentBrowserManager } from '../src/agentBrowser/AgentBrowserManager.ts';
if (process.platform !== 'linux') throw Error('Boat Linux only');
const [stateDir, executable, mode] = process.argv.slice(2);
if (!stateDir || !executable || !['drag','picker'].includes(mode)) throw Error('usage: state chromium drag|picker');
const events=[];
const server=http.createServer((req,res)=>{if(req.url?.startsWith('/event/')){events.push(req.url);res.end('ok');return;}res.setHeader('content-type','text/html');res.end(`<!doctype html><title>Recovery fixture</title><style>#source,#dest{position:fixed;top:160px;width:80px;height:60px;background:#ddd}#source{left:100px}#dest{left:300px}select{position:fixed;top:60px;left:100px}</style><select>${Array.from({length:60},(_,i)=>`<option>Option ${i}</option>`).join('')}</select><div id="source" draggable="true">source</div><div id="dest">dest</div><script>document.querySelector('#dest').addEventListener('dragover',e=>e.preventDefault());document.querySelector('#dest').addEventListener('drop',()=>fetch('/event/drop'));</script>`)});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const port=server.address().port,url=`http://127.0.0.1:${port}/`,args={seat:'seat',site:'local'};
const manager=new AgentBrowserManager({stateDir,executable});
try {
  await manager.open('test',{...args,title:'Recovery fixture',url,allow:[`^http://127\\.0\\.0\\.1:${port}([/?#]|$)`]});
  await manager.page('test','screenshot',args);
  let failure, detail;
  try { if(mode==='drag') await manager.page('test','drag',{...args,x:140,y:190,toX:340,toY:190}); else await manager.page('test','select',{...args,x:120,y:70,option:'Option 39'}); }
  catch(error) {failure=error.code;detail=error.detail;}
  if (!['drag_may_have_landed','select_may_have_landed'].includes(failure)) throw Error(`expected uncertain operation, got ${failure}`);
  let refused;
  try { await manager.page('test','key',{...args,key:'Enter'}); } catch(error) {refused=error.code;}
  if(refused!=='input_recovery_required') throw Error(`subsequent input was not held: ${refused}`);
  let screenshotRefused, otherSeatOpened = false;
  try { await manager.page('test','screenshot',args); } catch(error) {screenshotRefused=error.code;}
  try { await manager.open('test',{seat:'other',site:'local',title:'Other',url,allow:[`^http://127\\.0\\.0\\.1:${port}([/?#]|$)`]}); await manager.page('test','key',{seat:'other',site:'local',key:'Escape'}); otherSeatOpened=true; } catch(error) {throw error;}
  if(screenshotRefused!=='input_recovery_required' || !otherSeatOpened || !detail?.includes('Input for this tab is held')) throw Error(`hold not applied or described: ${JSON.stringify({detail,screenshotRefused,otherSeatOpened})}`);
  console.log(JSON.stringify({mode,failure,refused,screenshotRefused,otherSeatOpened,events}));
} finally {await manager.shutdown();server.close();}
