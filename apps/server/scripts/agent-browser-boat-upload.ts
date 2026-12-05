// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalTimers:off - Boat-only local synthetic fixture.
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AgentBrowserError } from "../src/agentBrowser/AgentBrowserManager.ts";
import { agentBrowserFor, shutdownAgentBrowser } from "../src/agentBrowser/service.ts";
import * as seatTools from "../src/agentBrowser/seatTools.ts";
import { agentBrowserHandlers } from "../src/mcp/toolkits/board/agentBrowserHandlers.ts";
import * as McpInvocationContext from "../src/mcp/McpInvocationContext.ts";
import { ServerConfig } from "../src/config.ts";
import { ProjectionSnapshotQuery } from "../src/orchestration/Services/ProjectionSnapshotQuery.ts";
import { assertLocalHosts, localHttps } from "./agent-browser-boat-local.ts";

const [chromeArg, workArg] = process.argv.slice(2);
if (!chromeArg || !workArg) throw new Error("missing Boat fixture directories");
const chromeDir: string = chromeArg, workDir: string = workArg;
const events: string[] = [];
const html = `<!doctype html><title>Upload fixture</title><style>
body{margin:0} .box{position:absolute;left:30px;width:300px;height:35px} input[type=file].hidden{display:none}
</style>
<input class=box style="top:30px" id=direct type=file>
<input class=box style="top:80px" id=multiple type=file multiple>
<label class=box style="top:130px;background:#ddd" for=linked>Choose labelled<input id=linked class=hidden type=file></label>
<button class=box style="top:180px" id=button>Choose contained<input class=hidden id=contained type=file></button>
<div role=button class=box style="top:230px;background:#ddd" id=drop>Drop area<input class=hidden id=dropinput type=file></div>
<button class=box style="top:280px" id=empty>Not a file control</button>
<button class=box style="top:330px" id=readlater>Read selected fixture later</button>
<button class=box style="top:380px" id=clear>Replace selection</button>
<button class=box style="top:430px" id=silent>Replace with same name silently</button>
<button class=box style="top:480px" id=readboth>Read both files</button>
<div role=dialog><button class=box style="top:530px" id=avatar aria-label=Avatar><svg style="position:absolute;left:0;top:0;width:140px;height:35px" viewBox="0 0 140 35"><path d="M 0 0 L 140 0 L 0 35 Z" /></svg></button><input class=hidden id=avatarinput type=file><button class=box style="top:580px" id=header>Header</button><input class=hidden id=headerinput type=file></div>
<button class=box style="top:630px" id=media>Composer media</button><input class=hidden id=mediainput type=file>
<button class=box style="top:680px" id=nochooser>No chooser</button>
<script>
let savedDirect;
for(const [button,input] of [['avatar','avatarinput'],['header','headerinput'],['media','mediainput']]) document.getElementById(button).addEventListener('click',()=>{ fetch('/event?data=clicked:'+button); document.getElementById(input).click(); });
document.getElementById('nochooser').addEventListener('click',()=>fetch('/event?data=clicked:nochooser'));
for(const i of document.querySelectorAll('input[type=file]')) i.addEventListener('change',async()=>{
 if (i.id==='direct' && i.files.length) savedDirect=undefined;
 let contents; try { contents=await i.files[0].text() } catch { contents='READ_FAILED' }
 fetch('/event?data='+encodeURIComponent(i.id+':'+contents));
});
document.getElementById('readlater').addEventListener('click',async()=>{
 let contents; try { contents=await (savedDirect || document.getElementById('direct').files[0]).text() } catch { contents='READ_FAILED' }
 fetch('/event?data='+encodeURIComponent('late:'+contents));
});
document.getElementById('clear').addEventListener('click',()=>{ const input=document.getElementById('direct'); savedDirect=input.files[0]; input.value=''; input.dispatchEvent(new Event('change',{bubbles:true})); });
document.getElementById('silent').addEventListener('click',()=>{ const transfer=new DataTransfer(); transfer.items.add(new File(['synthetic'],'one.txt')); document.getElementById('direct').files=transfer.files; });
document.getElementById('readboth').addEventListener('click',async()=>{ try { const first=await document.getElementById('direct').files[0].text(); const second=await document.getElementById('multiple').files[1].text(); fetch('/event?data='+encodeURIComponent('both:'+first+':'+second)); } catch { fetch('/event?data=both:READ_FAILED'); } });
</script>`;

async function main() {
  await assertLocalHosts();
  const local = await localHttps((req, res) => {
    const url = new URL(req.url || "/", "https://probe.test");
    if (url.pathname === "/event") { events.push(url.searchParams.get("data") || ""); res.end("ok"); return; }
    res.setHeader("content-type", "text/html"); res.end(html);
  }, 443);
  const stateDir = path.join(workDir, "upload-state");
  fs.mkdirSync(stateDir, {recursive:true});
  const config = {stateDir, agentBrowserDir:path.dirname(chromeDir)};
  const manager = agentBrowserFor(config);
  if (!manager) throw new Error("fixture browser unavailable");
  const seat = ThreadId.make("upload-seat");
  const site = "probe";
  const origin = new URL(local.origin("probe.test")).origin;
  const siteConfig = {accountRef:"fixture", runsOn:"turnless-browser" as const, startUrl:origin, allowedOrigins:[origin], vaultPaths:{login:"/fixture"}};
  fs.writeFileSync(path.join(stateDir, "computer-use.json"), JSON.stringify({sites:{probe:siteConfig}}));
  const company = "default";
  const browser: seatTools.SeatBrowser = { manager, companyId:company, seat, seatName:"Fixture", siteConfig: () => siteConfig };
  const checks: Array<[string, boolean]> = [];
  const check = (name:string, pass:boolean) => { checks.push([name, pass]); console.log(`${pass ? "PASS" : "FAIL"} ${name}`); };
  const pause = () => new Promise((resolve) => setTimeout(resolve, 500));
  const snapshotRoot = path.join(stateDir, "agent-browser-upload-files");
  const root = path.join(workDir, "upload-project"); fs.mkdirSync(root, {mode:0o700});
  fs.writeFileSync(path.join(root, "one.txt"), "validated bytes");
  fs.writeFileSync(path.join(root, "two.png"), "dummy png");
  fs.writeFileSync(path.join(root, "swap.txt"), "validated swap bytes");
  fs.writeFileSync(path.join(root, ".env"), "dummy");
  fs.writeFileSync(path.join(workDir, "outside.txt"), "dummy");
  fs.symlinkSync(path.join(workDir, "outside.txt"), path.join(root, "escape.txt"));
  try {
    await seatTools.openSite(browser, site);
    await seatTools.screenshot(browser, site);
    const {tabId} = await manager.page<{tabId:number}>(company, "where", {seat,site});
    const page = (y:number, files:string[], names:string[], operationId = randomUUID()) => manager.page<{names:string[];count:number;selectionId:string}>(company, "upload", {seat, site, x:100, y, files, names, operationId, tabId});
    if (process.env.UPLOAD_BASE === "1") {
      let refused = false;
      try { await page(45,[path.join(root,"one.txt")],["one.txt"]); } catch (error) { refused = error instanceof AgentBrowserError && error.code === "unknown_command"; }
      check("base has no upload command", refused);
    } else {
      const {stageBrowserUploadPaths} = await import("../src/mcp/toolkits/board/browserUploadPaths.ts");
      for (const [name, y, input] of [['avatar',545,'avatarinput'],['header',595,'headerinput'],['media',645,'mediainput']] as const) {
        const staged = await stageBrowserUploadPaths({paths:['one.txt'],projectRoot:root,threadId:seat,journal:manager.uploadJournal});
        const id = randomUUID(); await manager.retainUpload(company,tabId,{...staged,selectionId:id});
        try { await page(y,staged.paths,staged.names,id); await pause(); check(`chooser ${name}`,events.includes(`${input}:validated bytes`)); }
        catch (error) { console.log(`chooser ${name} refusal: ${error instanceof AgentBrowserError ? error.code : 'unexpected_error'}`); await pause(); console.log(`fixture button clicked: ${events.includes(`clicked:${name}`)}`); check(`chooser ${name}`,false); await manager.releaseUpload(company,tabId,id); }
      }
      const noChooser = await stageBrowserUploadPaths({paths:['one.txt'],projectRoot:root,threadId:seat,journal:manager.uploadJournal});
      const noChooserId = randomUUID(); await manager.retainUpload(company,tabId,{...noChooser,selectionId:noChooserId});
      let noChooserReason = '';
      try { await page(695,noChooser.paths,noChooser.names,noChooserId); } catch (error) { if(error instanceof AgentBrowserError) noChooserReason = error.code; }
      check('chooser absent refuses',noChooserReason === 'file_chooser_not_opened');
      await manager.releaseUpload(company,tabId,noChooserId);
      let previous = "";
      let firstDirect = "";
      for (const [name, y, paths] of [["direct",45,["one.txt"]],["multiple",95,["one.txt","two.png"]],["label",145,["one.txt"]],["contained",195,["one.txt"]],["dropzone",245,["one.txt"]]] as const) {
        const staged = await stageBrowserUploadPaths({paths,projectRoot:root,threadId:seat,journal:manager.uploadJournal});
        try {
          const operationId = randomUUID();
          await manager.retainUpload(company, tabId, {...staged, selectionId:operationId});
          const result = await page(y,staged.paths,staged.names,operationId);
          check(name, result.count === paths.length && JSON.stringify(result.names) === JSON.stringify(staged.names));
          if (previous) check(`different input preserves ${name}`, fs.existsSync(previous));
          if (name === "direct") firstDirect = staged.paths[0]!;
          previous = staged.paths[0]!;
        } catch (error) { await staged.cleanup(); throw error; }
      }
      await seatTools.click(browser,{site,x:100,y:495}); await pause();
      check("two inputs retain readable files", events.includes("both:validated bytes:dummy png"));
      for (const [source, code] of [[".env", "path_denied"], ["escape.txt", "path_symlink_escape"], [path.join(workDir, "outside.txt"), "path_outside_project"]]) {
        let refused = false;
        try { const wrong = await stageBrowserUploadPaths({paths:[source!],projectRoot:root,threadId:seat,journal:manager.uploadJournal}); await wrong.cleanup(); }
        catch (error) { refused = typeof error === "object" && error !== null && "code" in error && error.code === code; }
        check(code!, refused);
      }
      const changed = await stageBrowserUploadPaths({paths:["one.txt"],projectRoot:root,threadId:seat,journal:manager.uploadJournal});
      const changedId = randomUUID();
      await manager.retainUpload(company,tabId,{...changed,selectionId:changedId});
      fs.unlinkSync(changed.paths[0]!);
      fs.symlinkSync(path.join(root,"one.txt"),changed.paths[0]!);
      let changedRefused = false;
      try { await page(45,changed.paths,changed.names,changedId); } catch (error) { changedRefused = error instanceof AgentBrowserError && error.code === "upload_snapshot_changed"; }
      check("replaced snapshot is refused before Chrome sets files",changedRefused);
      await manager.releaseUpload(company,tabId,changedId);
      const staged = await stageBrowserUploadPaths({paths:["swap.txt"],projectRoot:root,threadId:seat,journal:manager.uploadJournal});
      await pause();
      events.length = 0;
      fs.renameSync(path.join(root,"swap.txt"),path.join(root,"old.txt"));
      fs.writeFileSync(path.join(root,"swap.txt"),"replacement bytes");
      try { const operationId = randomUUID(); await manager.retainUpload(company, tabId, {...staged,selectionId:operationId}); await page(45,staged.paths,staged.names,operationId); await pause(); check("Chrome gets validated bytes after path swap",events.includes("direct:validated swap bytes")); }
      catch (error) { await staged.cleanup(); throw error; }
      await pause(); check("same-input reselect removes its old snapshot", !fs.existsSync(firstDirect));
      await seatTools.click(browser,{site,x:100,y:345});
      await pause();
      check("selected file remains readable while retained", events.includes("late:validated swap bytes"));
      const invocation: McpInvocationContext.McpInvocationScope = {environmentId:EnvironmentId.make("boat"),threadId:seat,providerSessionId:"fixture",providerInstanceId:ProviderInstanceId.make("claude"),capabilities:new Set(),issuedAt:1};
      const uploaded = await Effect.runPromise(agentBrowserHandlers.browser_upload({site,x:100,y:45,paths:["one.txt"]}).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(ServerConfig, config as never),
        Effect.provideService(ProjectionSnapshotQuery, {getShellSnapshot:()=>Effect.succeed({threads:[{id:seat,projectId:"fixture",title:"Fixture"}],projects:[{id:"fixture",workspaceRoot:root}]})} as never)));
      check("real handler returns the selected names and count", uploaded.count === 1 && uploaded.names[0] === "one.txt");
      check("real handler replaces the previous snapshot", !fs.existsSync(staged.paths[0]!));
      await seatTools.click(browser,{site,x:100,y:345}); await pause();
      check("real handler retains readable bytes",events.includes("late:validated bytes"));
      await seatTools.click(browser,{site,x:100,y:395}); await pause();
      await seatTools.click(browser,{site,x:100,y:345}); await pause();
      check("cleared input keeps its saved file readable", events.includes("late:validated bytes"));
      const beforeSilent = new Set(fs.readdirSync(snapshotRoot).filter((name) => name.startsWith(".turnless-upload-")));
      await Effect.runPromise(agentBrowserHandlers.browser_upload({site,x:100,y:45,paths:["one.txt"]}).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation), Effect.provideService(ServerConfig, config as never),
        Effect.provideService(ProjectionSnapshotQuery, {getShellSnapshot:()=>Effect.succeed({threads:[{id:seat,projectId:"fixture",title:"Fixture"}],projects:[{id:"fixture",workspaceRoot:root}]})} as never)));
      const directSnapshot = fs.readdirSync(snapshotRoot).find((name) => name.startsWith(".turnless-upload-") && !beforeSilent.has(name));
      check("close check starts with a retained snapshot", !!directSnapshot);
      await seatTools.click(browser,{site,x:100,y:445});
      await new Promise((resolve) => setTimeout(resolve,1500));
      check("silent same-name replacement removes its own snapshot while retaining other inputs", !!directSnapshot && !fs.existsSync(path.join(snapshotRoot,directSnapshot)) && [...beforeSilent].some((name) => fs.existsSync(path.join(snapshotRoot,name))));
      await Effect.runPromise(agentBrowserHandlers.browser_upload({site,x:100,y:45,paths:["one.txt"]}).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation), Effect.provideService(ServerConfig, config as never),
        Effect.provideService(ProjectionSnapshotQuery, {getShellSnapshot:()=>Effect.succeed({threads:[{id:seat,projectId:"fixture",title:"Fixture"}],projects:[{id:"fixture",workspaceRoot:root}]})} as never)));
      check("tab close starts with a retained snapshot", fs.readdirSync(snapshotRoot).some((name) => name.startsWith(".turnless-upload-")));
      let refused = false;
      try { await page(295,[path.join(root,"one.txt")],["one.txt"]); } catch (error) { refused = String(error).includes("file_chooser_not_opened"); }
      check("unassociated button refused", refused);
      await seatTools.openSite(browser, 'other');
      const otherTab = await manager.page<{tabId:number}>(company, 'where', {seat,site:'other'});
      await seatTools.screenshot(browser, site);
      const cancellation = await stageBrowserUploadPaths({paths:['one.txt'],projectRoot:root,threadId:seat,journal:manager.uploadJournal});
      const cancellationId = randomUUID(); await manager.retainUpload(company,tabId,{...cancellation,selectionId:cancellationId});
      events.length = 0;
      const pending = page(695,cancellation.paths,cancellation.names,cancellationId).then(()=>'', error=>error instanceof AgentBrowserError ? error.code : 'unexpected_error');
      for (let i=0; i<50 && !events.includes('clicked:nochooser'); i++) await new Promise(resolve=>setTimeout(resolve,100));
      check('cancellation starts after the trusted click', events.includes('clicked:nochooser'));
      await manager.page(company,'cancelUpload',{seat,site,operationId:cancellationId});
      const cancelledReason = await pending;
      check('cancellation reports closed tab', cancelledReason === 'upload_tab_closed');
      let stillOpen = true;
      try { await manager.page(company,'where',{seat,site}); } catch { stillOpen = false; }
      check('cancelled tab is gone', !stillOpen);
      const otherAfter = await manager.page<{tabId:number}>(company, 'where', {seat,site:'other'});
      check('another site tab remains open', otherAfter.tabId === otherTab.tabId);
      await pause();
      check("closing the tab removes its snapshot", !fs.readdirSync(snapshotRoot).some((name) => name.startsWith(".turnless-upload-")));
    }
  } finally { await shutdownAgentBrowser(); await new Promise<void>((resolve) => local.server.close(() => resolve())); }
  console.log(`${checks.filter(([,pass])=>pass).length}/${checks.length} checks passed`);
  if (checks.some(([,pass])=>!pass)) process.exitCode=1;
}
main().catch((error) => { console.error(error); process.exitCode=1; });
