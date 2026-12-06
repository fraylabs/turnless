import * as http from 'node:http';
import { AgentBrowserManager } from '../src/agentBrowser/AgentBrowserManager.ts';
if (process.platform !== 'linux') throw Error('Boat Linux fixture only');
const [stateDir, executable] = process.argv.slice(2);
if (!stateDir || !executable) throw Error('usage: node check-browser-native-select.mjs <state-dir> <chromium>');
const events = [];
const server = http.createServer((req, res) => {
  if (req.url?.startsWith('/event/')) { events.push(req.url); res.end('ok'); return; }
  res.setHeader('content-type', 'text/html');
  res.end(`<!doctype html><title>Native select manager test</title><style>select{position:fixed;top:100px;left:100px;width:240px;height:40px}#drag{position:fixed;left:100px;top:220px;width:80px;height:60px;background:blue}#destination{position:fixed;left:350px;top:220px;width:80px;height:60px;background:green}#aria{position:fixed;left:100px;top:320px;width:160px;height:50px;background:lightblue}#name{position:fixed;left:100px;top:420px;width:160px;height:30px}#send{position:fixed;left:300px;top:420px}#closed{position:fixed;left:100px;top:520px;width:160px;height:40px}</style><div id="closed"></div><div id="drag"></div><div id="destination"></div><div id="aria" role="listbox"><div role="option">Choice</div></div><form id="submit-test"><input id="name"><button id="send" type="submit">Send</button></form><form><select>${Array.from({length:200}, (_, i) => `<option>Option ${i}</option>`).join('')}</select><button>Submit</button></form><script>
const select=document.querySelector('select');
const closed=document.querySelector('#closed').attachShadow({mode:'closed'}); closed.innerHTML='<select>'+Array.from({length:50},(_,i)=>'<option>Closed '+i+'</option>').join('')+'</select>'; closed.querySelector('select').addEventListener('change',e=>fetch('/event/closed/'+e.isTrusted+'/'+e.target.selectedIndex));
document.querySelector('#aria [role=option]').addEventListener('click',e=>{fetch('/event/aria/'+e.isTrusted);document.querySelector('#aria').remove()});
document.querySelector('#submit-test').addEventListener('submit',e=>{e.preventDefault();fetch('/event/space-submit')});
const drag=document.querySelector('#drag'); drag.addEventListener('pointerdown',e=>{drag.setPointerCapture(e.pointerId);fetch('/event/drag-start/'+e.isTrusted)}); drag.addEventListener('pointerup',e=>fetch('/event/drag-end/'+e.isTrusted));
for (const type of ['input','change']) select.addEventListener(type,e=>fetch('/event/'+type+'/'+e.isTrusted+'/'+select.matches(':open')+'/'+select.selectedIndex));
document.querySelector('form:not(#submit-test)').addEventListener('submit',e=>{e.preventDefault();fetch('/event/submit')});
</script>`);
});
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
const port = server.address().port, url = `http://127.0.0.1:${port}/`;
const manager = new AgentBrowserManager({stateDir, executable});
try {
  await manager.open('test',{seat:'seat',site:'local',title:'Native select manager test',url,allow:[`^http://127\\.0\\.0\\.1:${port}([/?#]|$)`]});
  const args = {seat:'seat',site:'local'};
  await manager.page('test','screenshot',args);
  let result;
  try { result = await manager.page('test','select',{...args,x:200,y:120,option:'Option 39'}); }
  catch (error) { console.log(JSON.stringify({error:error.code, detail:error.detail, message:error.message,events})); throw error; }
  await new Promise(resolve=>setTimeout(resolve,500));
  console.log(JSON.stringify({result,events}));
  if (!result.selected || events.length !== 2 || !events.includes('/event/input/true/false/39') || !events.includes('/event/change/true/false/39')) throw Error('Unexpected native selection outcome');
  await manager.page('test','screenshot',args);
  const dragged = await manager.page('test','drag',{...args,x:140,y:250,toX:390,toY:250});
  await new Promise(resolve=>setTimeout(resolve,500));
  console.log(JSON.stringify({dragged,events}));
  if (!dragged.dragged || events.filter(e=>e==='/event/drag-start/true').length!==1 || events.filter(e=>e==='/event/drag-end/true').length!==1) throw Error('Manager pointer-capture drag failed');
  await manager.page('test','screenshot',args);
  try { await manager.page('test','select',{...args,x:140,y:345,option:'Choice'}); throw Error('Expected unverified selection'); }
  catch (error) { if (error.code !== 'select_observed_unverified') throw error; }
  await new Promise(resolve=>setTimeout(resolve,250));
  if (events.filter(e=>e==='/event/aria/true').length!==1) throw Error('ARIA selection not delivered once');
  await manager.page('test','screenshot',args);
  const closed=await manager.page('test','select',{...args,x:110,y:530,option:'Closed 39'});
  for(let i=0;i<40 && !events.includes('/event/closed/true/39');i++) await new Promise(resolve=>setTimeout(resolve,50));
  if(!closed.selected || events.filter(e=>e==='/event/closed/true/39').length!==1) throw Error('Closed shadow selection failed');
  await manager.page('test','screenshot',args);
  await manager.page('test','click',{...args,x:150,y:435,button:'left'});
  await manager.page('test','key',{...args,key:'Tab'});
  const submitted=await manager.page('test','key',{...args,key:' '});
  if (!submitted.submitted) throw Error('Space submit not marked submitted');
  await new Promise(resolve=>setTimeout(resolve,250));
  const again=await manager.page('test','key',{...args,key:' '});
  if (!again.submitted) throw Error('Second Space submit was not sent');
  await new Promise(resolve=>setTimeout(resolve,250));
  console.log(JSON.stringify({submitted,events}));
  if(events.filter(e=>e==='/event/space-submit').length!==2) throw Error('Space submit count is not two');
} finally { await manager.shutdown(); server.close(); }
