import * as http from 'node:http';
import * as path from 'node:path';
import { AgentBrowserManager } from '../src/agentBrowser/AgentBrowserManager.ts';
import * as seatTools from '../src/agentBrowser/seatTools.ts';
import { setMcpProviderSession } from '../src/mcp/McpProviderSession.ts';
import { localHttps } from './agent-browser-boat-local.ts';
const [chromeDir, workDir] = process.argv.slice(2); const stateDir=path.join(workDir,'slow-state-'+process.env.SLOW_EXPECTED);const executable=path.join(chromeDir,'chrome');const expected=process.env.SLOW_EXPECTED;
if (process.platform !== 'linux' || !stateDir || !executable || !['base','head'].includes(expected)) throw Error('Boat fixture only');
let armed=false, busy=false, clicked=false, puts=0, origin='';
const handler=(req,res)=>{
 if(req.url==='/arm'){res.end(armed?'yes':'no'); return;}
 if(req.url==='/busy'){busy=true;armed=false;res.end('ok');return;}
 if(req.url==='/clicked'){clicked=true;res.end('ok');return;}
 if(req.url==='/vault'){let body='';req.on('data',c=>body+=c);req.on('end',()=>{const call=JSON.parse(body);res.setHeader('content-type','application/json');if(call.operation==='session-get')res.end(JSON.stringify({result:{revision:1,value:{version:1,loginPath:'/fake/login',storageState:{cookies:[],origins:[{origin,localStorage:[{name:'fixture',value:'fake'}]}]}}}}));else if(call.operation==='session-put'){puts++;res.end(JSON.stringify({result:{saved:true,path:call.path,revision:2}}));}else {res.statusCode=404;res.end('{}');}});return;}
 res.setHeader('content-type','text/html');res.end(`<!doctype html><button style="position:fixed;left:50px;top:50px;width:200px;height:50px" onclick="fetch('/clicked')">Go</button><script>setInterval(async()=>{if(await (await fetch('/arm')).text()==='yes'){await fetch('/busy');const until=Date.now()+12000;while(Date.now()<until){} }},100)</script>`);
};
const local=await localHttps(handler);origin=local.origin('shapes.test');const server=http.createServer(handler);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const port=server.address().port;
setMcpProviderSession({environmentId:'boat',threadId:'fixture-seat',providerSessionId:'fixture',providerInstanceId:'boat',endpoint:'http://127.0.0.1:9/mcp',authorizationHeader:'Bearer fake',actasVault:{url:`http://127.0.0.1:${port}/vault`,token:'fake'}});
const config={accountRef:'fixture',runsOn:'turnless-browser',startUrl:origin+'/',allowedOrigins:[origin],vaultPaths:{login:'/fake/login'}};
const manager=new AgentBrowserManager({stateDir,executable});const browser={manager,companyId:'fixture-company',seat:'fixture-seat',seatName:'Fixture',siteConfig:()=>config};
try {
 const opened=await seatTools.openSite(browser,'fixture');if(!opened.sessionRestored)throw Error('synthetic session did not restore');
 await seatTools.screenshot(browser,'fixture');armed=true;
 const deadline=Date.now()+10000;while(!busy&&Date.now()<deadline)await new Promise(r=>setTimeout(r,50));if(!busy)throw Error('busy loop did not start');
 let outcome='success';try{await seatTools.click(browser,{site:'fixture',x:100,y:70});}catch(e){outcome=e.code||'error';}
 await new Promise(r=>setTimeout(r,1500));
 console.log(JSON.stringify({expected,outcome,clicked,saves:puts}));
 if(expected==='base' ? outcome!=='save_before_navigation_failed'||clicked : outcome!=='success'||!clicked||puts<1)process.exitCode=1;
} finally { await manager.shutdown();await new Promise(r=>server.close(r));await new Promise(r=>local.server.close(r)); }
