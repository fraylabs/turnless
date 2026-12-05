import * as http from 'node:http';
import * as cp from 'node:child_process';
import { AgentBrowserManager } from '../src/agentBrowser/AgentBrowserManager.ts';
if (process.platform !== 'linux') throw Error('Boat Linux fixture only');
const state=process.argv[2], executable=process.argv[3];
if (!state || !executable) throw Error('usage: node check-browser-viewport.mjs <state-dir> <chromium>');
const events=[];
const server=http.createServer((req,res)=>{if(req.url?.startsWith('/event/')) {events.push(req.url);res.end('ok');return;}res.setHeader('content-type','text/html');res.end(`<!doctype html><title>Coder3 synthetic viewport</title><style>body{margin:0}.target,.other{position:fixed;left:100px;width:120px;height:20px}.target{top:calc(50vh + 100px)}.other{top:calc(50vh + 128px)}</style><button class=other onclick="fetch('/event/other')">other</button><button class=target onclick="fetch('/event/target')">target</button>`)});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;const url=`http://127.0.0.1:${port}/`;
const manager=new AgentBrowserManager({stateDir:state,executable});
try{
 await manager.open('test',{seat:'seat',site:'local',title:'Coder3 synthetic viewport',url,allow:[`^http://127\\.0\\.0\\.1:${port}([/?#]|$)`]});
 const args={seat:'seat',site:'local'};
 const screenshot=await manager.page('test','screenshot',args);
 const ids=cp.execFileSync('xdotool',['search','--name','Coder3 synthetic viewport'],{encoding:'utf8'}).trim().split('\n');
 if(ids.length!==1)throw Error('window ambiguous '+ids.length);
 const id=ids[0];const geometry=cp.execFileSync('xdotool',['getwindowgeometry','--shell',id],{encoding:'utf8'});const w=Number(geometry.match(/^WIDTH=(\d+)$/m)?.[1]), h=Number(geometry.match(/^HEIGHT=(\d+)$/m)?.[1]);if(!w||h<300)throw Error('invalid geometry');
 cp.execFileSync('xdotool',['windowsize',id,String(w),String(h-56)]);await new Promise(r=>setTimeout(r,500));
 const requested={x:160,y:Math.floor(screenshot.height/2+110)};
 let click;try{click=await manager.page('test','click',{...args,...requested,button:'left'})}catch(e){const err=e;click={code:err.code,message:err.message,detail:err.detail,mapping:err.mapping}}
 await new Promise(r=>setTimeout(r,300));console.log(JSON.stringify({screenshot:[screenshot.width,screenshot.height],requested,click,events}));
 if (click.code !== 'viewport_changed' || events.length !== 0 || !click.detail?.includes('screenshot=')) throw Error('stale screenshot was not refused before dispatch');
 const prepare=JSON.parse(click.detail.split(' prepare=')[1].split(' diagnostic=')[0]);
 const diagnostic=JSON.parse(click.detail.split(' diagnostic=')[1]);
 if (prepare.inner[1] !== screenshot.height-56 || !Array.isArray(prepare.outer) || typeof prepare.dpr !== 'number' || diagnostic.screenshot.viewport.inner[1] !== screenshot.height || !Array.isArray(diagnostic.screenshot.window.size) || !Array.isArray(diagnostic.prepareWindow.size) || !('debuggerAttached' in diagnostic.prepareWindow) || !('detachAgeMs' in diagnostic.prepareWindow) || !('tabChanged' in diagnostic.screenshot.activation) || click.mapping.dispatched !== null) throw Error('viewport diagnostics missing or inconsistent');
 const fresh=await manager.page('test','screenshot',args);
 const freshPoint={x:160,y:Math.floor(fresh.height/2+110)};
 let control;try{control=await manager.page('test','click',{...args,...freshPoint,button:'left'})}catch(e){const err=e;control={code:err.code,message:err.message,detail:err.detail,mapping:err.mapping}}
 console.log(JSON.stringify({mode:'no-resize',screenshot:[fresh.width,fresh.height],requested:freshPoint,click:control,events}));
 const post=await manager.page('test','screenshot',args);
 const postPoint={x:160,y:Math.floor(post.height/2+110)};
 let postClick;try{postClick=await manager.page('test','click',{...args,...postPoint,button:'left'})}catch(e){postClick={code:e.code,detail:e.detail,mapping:e.mapping}}
 for (let i=0; i<40 && events.length<2; i++) await new Promise(r=>setTimeout(r,50));
 console.log(JSON.stringify({mode:'immediate-post-click',screenshot:[post.width,post.height],requested:postPoint,click:postClick,events}));
 if (!control.clicked || !postClick.clicked || events.join(',') !== '/event/target,/event/target') throw Error('fresh or post-click screenshot did not hit target once');
 if (control.mapping.inner[0] !== fresh.width || control.mapping.inner[1] !== fresh.height || postClick.mapping.inner[0] !== post.width || postClick.mapping.inner[1] !== post.height) throw Error('viewport changed at debugger attach');
}finally{await manager.shutdown();server.close()}
