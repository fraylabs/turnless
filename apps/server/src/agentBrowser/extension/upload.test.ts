// @effect-diagnostics globalTimers:off - these tests exercise browser timers with a fake clock.
import { expect, it, vi } from "vite-plus/test";
// The browser extension is plain JavaScript and has no declaration file.
// @ts-expect-error extension module is exercised directly
import { uploadWith, withUploadDeadline, withUploadHold, observeUploadSelection, readUploadNames, clearUploadTarget, checkUnlistedChooserInput, verifyUnlistedChooserInput, finishUnlistedChooserInput } from "./upload.js";
// @ts-expect-error extension module is exercised directly
import { trackDebuggerCleanup } from "./page.js";

it.each(['success', 'refusal', 'unconfirmed'])('releases the input hold only after safe cleanup: %s', async (outcome) => {
  let held = false;
  const run = withUploadHold(async () => { held = true; }, async () => { held = false; }, async () => {
    expect(held).toBe(true);
    if (outcome === 'refusal') throw new Error('target_changed');
    if (outcome === 'unconfirmed') throw new Error('debugger_cleanup_unconfirmed');
    return 'ok';
  });
  if (outcome === 'success') await expect(run).resolves.toBe('ok');
  else await expect(run).rejects.toThrow(outcome === 'refusal' ? 'target_changed' : 'debugger_cleanup_unconfirmed');
  expect(held).toBe(outcome === 'unconfirmed');
});

it.each([false,true])("disables chooser interception after %s", async (fail) => {
  let listener: ((source:unknown, method:string, params:unknown)=>void) | undefined;
  const sendCommand = vi.fn(async (_target:unknown, cmd:string, params:{enabled?:boolean}) => {
    if (cmd === 'DOM.getDocument') return {root:{nodeId:1}};
    if (cmd === 'DOM.querySelectorAll') return {nodeIds:[2]};
    if (cmd === 'DOM.describeNode') return {node:{backendNodeId:7}};
    return {};
  });
  const inTab = async (_id:number, fn:{name:string}) => fn.name === 'prepareUploadAt' ? {reason:'chooser_candidate'} : fn.name === 'verifyUploadTarget' ? {verified:true} : fn.name === 'observeUploadSelection' ? {observing:true} : fn.name === 'readUploadNames' ? {names:['dummy']} : fn.name === 'watchUploadSelection' ? {watching:true} : {prepared:true};
  const api = {readySite:async()=>({tab:{id:994,url:'https://fixture.test'},entry:{}}),siteTab:async()=>({tab:{id:994,url:'https://fixture.test'}}),inTab,debuggerApi:{attach:vi.fn(async()=>{}),detach:vi.fn(async()=>{}),sendCommand,onEvent:{addListener:(fn:typeof listener)=>{listener=fn;},removeListener:()=>{listener=undefined;}}},closeUncertainTab:vi.fn(async()=>{}),chooserClick:async()=>{if(fail) throw new Error('target_changed'); listener?.({tabId:994},'Page.fileChooserOpened',{backendNodeId:7,mode:'selectSingle'});}};
  if(fail) await expect(uploadWith(api,'seat','site',1,2,['/dummy'],['dummy'])).rejects.toThrow('target_changed');
  else await expect(uploadWith(api,'seat','site',1,2,['/dummy'],['dummy'])).resolves.toMatchObject({names:['dummy'],count:1});
  expect(api.closeUncertainTab).not.toHaveBeenCalled();
  expect(sendCommand.mock.calls.filter((call)=>call[1] === 'Page.setInterceptFileChooserDialog').map((call)=>call[2])).toEqual([{enabled:true},{enabled:false}]);
  expect(sendCommand.mock.calls.filter((call)=>call[1] === 'Page.enable' || call[1] === 'Page.disable').map((call)=>call[1])).toEqual(['Page.enable','Page.disable']);
  expect(listener).toBeUndefined();
  expect(api.debuggerApi.detach).toHaveBeenCalledOnce();
}, 10000);

it('closes the tab after a chooser click was dispatched but its outcome is uncertain', async () => {
  const closeUncertainTab = vi.fn(async()=>{});
  const api = {readySite:async()=>({tab:{id:990,url:'https://fixture.test'},entry:{}}),siteTab:async()=>({tab:{id:990,url:'https://fixture.test'}}),inTab:async (_id:number, fn:{name:string}) => fn.name === 'prepareUploadAt' ? {reason:'chooser_candidate'} : {cleared:true},debuggerApi:{attach:vi.fn(async()=>{}),detach:vi.fn(async()=>{}),sendCommand:vi.fn(async()=>({})),onEvent:{addListener:vi.fn(),removeListener:vi.fn()}},chooserClick:async (_s:unknown,_site:unknown,_x:unknown,_y:unknown,_id:unknown, dispatch:()=>void)=>{dispatch();throw new Error('target_changed');},closeUncertainTab};
  await expect(uploadWith(api,'seat','site',1,2,['/dummy'],['dummy'])).rejects.toThrow('upload_tab_closed');
  expect(closeUncertainTab).toHaveBeenCalledExactlyOnceWith(990);
});

it('closes the tab if Page.enable times out and may complete after cleanup', async () => {
  vi.useFakeTimers();
  try {
    let finishEnable!: () => void;
    const enable = new Promise<void>(resolve => { finishEnable = resolve; });
    const closeUncertainTab = vi.fn(async()=>{});
    const sendCommand = vi.fn(async (_target:unknown, cmd:string) => cmd === 'Page.enable' ? enable : {});
    const api = {readySite:async()=>({tab:{id:989,url:'https://fixture.test'},entry:{}}),siteTab:async()=>({tab:{id:989,url:'https://fixture.test'}}),inTab:async (_id:number,fn:{name:string})=>fn.name === 'prepareUploadAt' ? {reason:'chooser_candidate'} : {cleared:true},debuggerApi:{attach:vi.fn(async()=>{}),detach:vi.fn(async()=>{}),sendCommand,onEvent:{addListener:vi.fn(),removeListener:vi.fn()}},chooserClick:vi.fn(),closeUncertainTab};
    const result = uploadWith(api,'seat','site',1,2,['/dummy'],['dummy']);
    const assertion = expect(result).rejects.toThrow('upload_tab_closed');
    await vi.advanceTimersByTimeAsync(8000);
    await assertion;
    expect(closeUncertainTab).toHaveBeenCalledExactlyOnceWith(989);
    finishEnable();
  } finally { vi.useRealTimers(); }
});

it('closes the tab if interception enabling times out and may complete late', async () => {
  vi.useFakeTimers();
  try {
    let finishEnable!: () => void;
    const enable = new Promise<void>(resolve => { finishEnable = resolve; });
    const closeUncertainTab = vi.fn(async()=>{});
    const sendCommand = vi.fn(async (_target:unknown, cmd:string, params?:{enabled?:boolean}) => cmd === 'Page.setInterceptFileChooserDialog' && params?.enabled === true ? enable : {});
    const api = {readySite:async()=>({tab:{id:987,url:'https://fixture.test'},entry:{}}),siteTab:async()=>({tab:{id:987,url:'https://fixture.test'}}),inTab:async (_id:number,fn:{name:string})=>fn.name === 'prepareUploadAt' ? {reason:'chooser_candidate'} : {cleared:true},debuggerApi:{attach:vi.fn(async()=>{}),detach:vi.fn(async()=>{}),sendCommand,onEvent:{addListener:vi.fn(),removeListener:vi.fn()}},chooserClick:vi.fn(),closeUncertainTab};
    const result = uploadWith(api,'seat','site',1,2,['/dummy'],['dummy']);
    const assertion = expect(result).rejects.toThrow('upload_tab_closed');
    await vi.advanceTimersByTimeAsync(8000);
    await assertion;
    expect(closeUncertainTab).toHaveBeenCalledExactlyOnceWith(987);
    expect(sendCommand.mock.calls.some(call => call[1] === 'Page.setInterceptFileChooserDialog' && call[2]?.enabled === false)).toBe(true);
    expect(sendCommand.mock.calls.some(call => call[1] === 'Page.disable')).toBe(true);
    finishEnable();
  } finally { vi.useRealTimers(); }
});

it('keeps the tab when the guarded chooser click times out before dispatch', async () => {
  const closeUncertainTab = vi.fn(async()=>{});
  const api = {readySite:async()=>({tab:{id:988,url:'https://fixture.test'},entry:{}}),siteTab:async()=>({tab:{id:988,url:'https://fixture.test'}}),inTab:async (_id:number,fn:{name:string})=>fn.name === 'prepareUploadAt' ? {reason:'chooser_candidate'} : {cleared:true},debuggerApi:{attach:vi.fn(async()=>{}),detach:vi.fn(async()=>{}),sendCommand:vi.fn(async()=>({})),onEvent:{addListener:vi.fn(),removeListener:vi.fn()}},chooserClick:async()=>{throw new Error('browser_timeout');},closeUncertainTab};
  await expect(uploadWith(api,'seat','site',1,2,['/dummy'],['dummy'])).rejects.toThrow('browser_timeout');
  expect(closeUncertainTab).not.toHaveBeenCalled();
});

it('waits for confirmed closure after a deadline, even if the operation finishes late', async () => {
  vi.useFakeTimers();
  try {
    let finish!: () => void, closed!: () => void;
    const operation = new Promise<void>(resolve => { finish = resolve; });
    const close = new Promise<void>(resolve => { closed = resolve; });
    const cancel = vi.fn();
    const result = withUploadDeadline(operation, cancel, () => close, 100);
    const assertion = expect(result).rejects.toThrow('upload_tab_closed');
    await vi.advanceTimersByTimeAsync(100);
    expect(cancel).toHaveBeenCalledOnce();
    finish();
    let settled = false;
    void result.catch(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    closed();
    await assertion;
  } finally { vi.useRealTimers(); }
});

it('does not claim the tab closed when closure cannot be confirmed', async () => {
  vi.useFakeTimers();
  try {
    const result = withUploadDeadline(new Promise(() => {}), () => {}, () => new Promise(() => {}), 100);
    const assertion = expect(result).rejects.toThrow('debugger_cleanup_unconfirmed');
    await vi.advanceTimersByTimeAsync(8100);
    await assertion;
  } finally { vi.useRealTimers(); }
});

it('does not close a direct upload on the chooser deadline', async () => {
  vi.useFakeTimers();
  try {
    let finish!: (value:string) => void;
    const operation = new Promise<string>(resolve => { finish = resolve; });
    const close = vi.fn(async()=>{});
    const result = withUploadDeadline(operation, vi.fn(), close, 100, new Promise(()=>{}));
    await vi.advanceTimersByTimeAsync(200);
    expect(close).not.toHaveBeenCalled();
    finish('ok');
    await expect(result).resolves.toBe('ok');
  } finally { vi.useRealTimers(); }
});

it('reports a possibly sent file when the chooser deadline closes its tab', async () => {
  vi.useFakeTimers();
  try {
    const result = withUploadDeadline(new Promise(()=>{}), () => {}, async()=>{}, 100, Promise.resolve(), () => true);
    const assertion = expect(result).rejects.toThrow('upload_may_have_landed');
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
  } finally { vi.useRealTimers(); }
});

it('keeps interception armed for a delayed second chooser and refuses it', async () => {
  vi.useFakeTimers();
  try {
    let listener: ((source:unknown, method:string, params:unknown)=>void) | undefined;
    const sendCommand = vi.fn(async (_target:unknown, _command:string, _params?:unknown) => ({}));
    const api = {
      readySite:async()=>({tab:{id:996,url:'https://fixture.test'},entry:{}}),
      siteTab:async()=>({tab:{id:996,url:'https://fixture.test'}}),
      inTab:async (_id:number, fn:{name:string}) => fn.name === 'prepareUploadAt' ? {reason:'chooser_candidate'} : {cleared:true},
      debuggerApi:{attach:vi.fn(async()=>{}),detach:vi.fn(async()=>{}),sendCommand,onEvent:{addListener:(fn:typeof listener)=>{listener=fn;},removeListener:()=>{listener=undefined;}}},
      chooserClick:async()=>{ listener?.({tabId:996},'Page.fileChooserOpened',{backendNodeId:7,mode:'selectSingle'}); setTimeout(()=>listener?.({tabId:996},'Page.fileChooserOpened',{backendNodeId:8,mode:'selectSingle'}),4000); },
      closeUncertainTab:vi.fn(async()=>{}),
    };
    const result = uploadWith(api,'seat','site',1,2,['/dummy'],['dummy']);
    const assertion = expect(result).rejects.toThrow('file_chooser_not_opened');
    await vi.advanceTimersByTimeAsync(4000);
    expect(sendCommand.mock.calls.some((call:unknown[])=>call[1] === 'Page.disable')).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    await assertion;
    expect(sendCommand.mock.calls.some((call:unknown[])=>call[1] === 'Page.disable')).toBe(true);
  } finally { vi.useRealTimers(); }
});

it.each(['missing', 'multiple', 'unmatched', 'duplicate', 'marker'])('never sets files when chooser binding is invalid: %s', async (variant) => {
  vi.useFakeTimers();
  try {
    let listener: ((source:unknown, method:string, params:unknown)=>void) | undefined;
    const sendCommand = vi.fn(async (_target:unknown, command:string, params?:{selector?:string;nodeId?:number}) => {
      if (command === 'DOM.getDocument') return {root:{nodeId:1}};
      if (command === 'DOM.querySelectorAll') return {nodeIds:params?.selector?.startsWith('[data-') ? [4] : variant === 'duplicate' ? [2,3] : [2]};
      if (command === 'DOM.describeNode') return {node:{backendNodeId:variant === 'unmatched' || (variant === 'marker' && params?.nodeId === 4) ? 8 : 7}};
      return {};
    });
    const inTab = async (_id:number, fn:{name:string}) => fn.name === 'prepareUploadAt' ? {reason:'chooser_candidate'} : {prepared:true};
    const api = {readySite:async()=>({tab:{id:998,url:'https://fixture.test'},entry:{}}),siteTab:async()=>({tab:{id:998,url:'https://fixture.test'}}),inTab,debuggerApi:{attach:vi.fn(async()=>{}),detach:vi.fn(async()=>{}),sendCommand,onEvent:{addListener:(fn:typeof listener)=>{listener=fn;},removeListener:()=>{listener=undefined;}}},chooserClick:async()=>{listener?.({tabId:998},'Page.fileChooserOpened',{backendNodeId:variant === 'missing' ? undefined : 7,mode:'selectSingle'});},closeUncertainTab:vi.fn(async()=>{})};
    const result = uploadWith(api,'seat','site',1,2,variant === 'multiple' ? ['/a','/b'] : ['/a'],variant === 'multiple' ? ['a','b'] : ['a']);
    const expected = variant === 'missing' ? 'file_chooser_not_opened' : variant === 'multiple' ? 'file_input_single' : variant === 'unmatched' ? 'chooser_input_unsupported' : 'target_changed';
    const assertion = expect(result).rejects.toThrow(expected);
    await vi.advanceTimersByTimeAsync(5500);
    await assertion;
    expect(sendCommand.mock.calls.some(call => call[1] === 'DOM.setFileInputFiles')).toBe(false);
  } finally { vi.useRealTimers(); }
});

it('detaches a late attach without closing the tab before interception', async () => {
  vi.useFakeTimers();
  try {
    let attached!: () => void;
    const attaching = new Promise<void>(resolve => { attached = resolve; });
    const close = vi.fn(async()=>{});
    const debuggerApi = {attach:vi.fn(()=>attaching),detach:vi.fn(async()=>{}),sendCommand:vi.fn(),onEvent:{addListener:vi.fn(),removeListener:vi.fn()}};
    const inTab = async (_id:number, fn:{name:string}) => fn.name === 'prepareUploadAt' ? {reason:'chooser_candidate'} : {cleared:true};
    const result = uploadWith({readySite:async()=>({tab:{id:997,url:'https://fixture.test'},entry:{}}),siteTab:async()=>({tab:{id:997,url:'https://fixture.test'}}),inTab,debuggerApi,chooserClick:vi.fn(),closeUncertainTab:close},'seat','site',1,2,['/dummy'],['dummy']);
    const assertion = expect(result).rejects.toThrow('debugger_busy');
    await vi.advanceTimersByTimeAsync(8000);
    await assertion;
    expect(close).not.toHaveBeenCalled();
    attached();
    await Promise.resolve();
    expect(debuggerApi.detach).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it("closes the affected tab and names the refusal when chooser cleanup fails", async () => {
  let listener: ((source:unknown, method:string, params:unknown)=>void) | undefined;
  const sendCommand = vi.fn(async (_target:unknown, cmd:string, params?:{enabled?:boolean}) => {
    if (cmd === 'Page.setInterceptFileChooserDialog' && params?.enabled === false) throw new Error('detach failure');
    return {};
  });
  const closeUncertainTab = vi.fn(async (_id:number) => {});
  const inTab = async (_id:number, fn:{name:string}) => fn.name === 'prepareUploadAt' ? {reason:'chooser_candidate'} : {cleared:true};
  const api = {readySite:async()=>({tab:{id:995,url:'https://fixture.test'},entry:{}}),siteTab:async()=>({tab:{id:995,url:'https://fixture.test'}}),inTab,debuggerApi:{attach:vi.fn(async()=>{}),detach:vi.fn(async()=>{}),sendCommand,onEvent:{addListener:(fn:typeof listener)=>{listener=fn;},removeListener:()=>{listener=undefined;}}},chooserClick:async()=>{throw new Error('target_changed');},closeUncertainTab};
  await expect(uploadWith(api,'seat','site',1,2,['/dummy'],['dummy'])).rejects.toThrow('upload_tab_closed');
  expect(closeUncertainTab).toHaveBeenCalledExactlyOnceWith(995);
  expect(sendCommand.mock.calls.map(call=>call[1])).toContain('Page.disable');
  expect(api.debuggerApi.detach).toHaveBeenCalledOnce();
  expect(listener).toBeUndefined();
});

it("waits for a previous action's debugger cleanup before attaching", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  trackDebuggerCleanup({tabId:991}, pending);
  const attach = vi.fn(async () => {});
  const inTab = vi.fn(async (_id:number, fn:{name:string})=>fn.name === "prepareUploadAt" ? {prepared:true} : fn.name === "verifyUploadTarget" ? {reason:"target_changed"} : {cleared:true});
  const api = {readySite:async()=>({tab:{id:991,url:"https://fixture.test"},entry:{}}),siteTab:async()=>({tab:{id:991,url:"https://fixture.test"}}),inTab,debuggerApi:{attach,detach:vi.fn(async()=>{}),sendCommand:vi.fn()}};
  const attempt = uploadWith(api,"seat","site",1,2,["/dummy"],["dummy"]);
  await vi.waitFor(() => expect(inTab).toHaveBeenCalled());
  expect(attach).not.toHaveBeenCalled();
  release();
  await expect(attempt).rejects.toThrow("target_changed");
  expect(attach).toHaveBeenCalledOnce();
});

it("reports an uncertain result when detach fails after files are set", async () => {
  const sendCommand = vi.fn(async (_target:unknown, cmd:string) => cmd === "DOM.getDocument" ? {root:{nodeId:1}} : cmd === "DOM.querySelectorAll" ? {nodeIds:[2]} : {});
  const inTab = async (_id:number, fn:{name:string}) => fn.name === "prepareUploadAt" ? {prepared:true} : fn.name === "verifyUploadTarget" ? {verified:true} : fn.name === "observeUploadSelection" ? {observing:true} : fn.name === "readUploadNames" ? {names:["dummy"]} : fn.name === "watchUploadSelection" ? {watching:true} : {cleared:true};
  const api = {readySite:async()=>({tab:{id:992,url:"https://fixture.test"},entry:{}}),siteTab:async()=>({tab:{id:992,url:"https://fixture.test"}}),inTab,debuggerApi:{attach:vi.fn(async()=>{}),detach:vi.fn(async (): Promise<void> => {throw new Error("detach failed");}),sendCommand}};
  await expect(uploadWith(api,"seat","site",1,2,["/dummy"],["dummy"])).rejects.toThrow("upload_may_have_landed");
  api.debuggerApi.detach.mockResolvedValueOnce(undefined);
  await expect(uploadWith(api,"seat","site",1,2,["/dummy"],["dummy"])).resolves.toMatchObject({names:["dummy"],count:1});
});

it("preserves a target refusal when debugger detach also fails", async () => {
  const inTab = async (_id:number, fn:{name:string}) => fn.name === "prepareUploadAt" ? {prepared:true} : fn.name === "verifyUploadTarget" ? {reason:"target_changed"} : {cleared:true};
  const api = {readySite:async()=>({tab:{id:993,url:"https://fixture.test"},entry:{}}),siteTab:async()=>({tab:{id:993,url:"https://fixture.test"}}),inTab,debuggerApi:{attach:vi.fn(async()=>{}),detach:vi.fn(async()=>{throw new Error("detach failed");}),sendCommand:vi.fn()}};
  await expect(uploadWith(api,"seat","site",1,2,["/dummy"],["dummy"])).rejects.toThrow("target_changed");
});

it("does not send files when the final snapshot recheck fails", async () => {
  const sendCommand = vi.fn(async (_target: unknown, command: string) => {
    if (command === "DOM.getDocument") return {root:{nodeId:1}};
    if (command === "DOM.querySelectorAll") return {nodeIds:[2]};
    return {};
  });
  const inTab = vi.fn(async (_id: number, fn: {name:string}) => fn.name === "prepareUploadAt" ? {prepared:true} : fn.name === "verifyUploadTarget" ? {verified:true} : fn.name === "observeUploadSelection" ? {observing:true} : {cleared:true});
  const api = {readySite:async()=>({tab:{id:1,url:"https://fixture.test"},entry:{}}),siteTab:async()=>({tab:{id:1,url:"https://fixture.test"}}),inTab,debuggerApi:{attach:vi.fn(),detach:vi.fn(),sendCommand},verifySnapshot:async()=>{throw new Error("upload_snapshot_changed");}};
  await expect(uploadWith(api,"seat","site",1,2,["/private/one.txt"],["one.txt"])).rejects.toThrow("upload_snapshot_changed");
  expect(sendCommand.mock.calls.some((call) => call[1] === "DOM.setFileInputFiles")).toBe(false);
});

it("refuses a changed target before writing any files", async () => {
  const sendCommand = vi.fn(async (_target: unknown, command: string) => command === "DOM.getDocument" ? {root:{nodeId:1}} : {nodeIds:[2]});
  let checks = 0;
  const inTab = vi.fn(async (_id: number, fn: {name:string}) => {
    if (fn.name === "prepareUploadAt") return {prepared:true};
    if (fn.name === "verifyUploadTarget") return ++checks === 1 ? {verified:true} : {reason:"target_changed"};
    return {cleared:true};
  });
  const api = {readySite:async()=>({tab:{id:1,url:"https://fixture.test"},entry:{}}),siteTab:async()=>({tab:{id:1,url:"https://fixture.test"}}),inTab,debuggerApi:{attach:vi.fn(),detach:vi.fn(),sendCommand}};
  await expect(uploadWith(api, "seat", "site", 1, 2, ["/project/one.txt"], ["one.txt"])).rejects.toThrow("target_changed");
  expect(sendCommand.mock.calls.map((call) => call[1])).toEqual(["DOM.getDocument", "DOM.querySelectorAll"]);
  expect(api.debuggerApi.detach).toHaveBeenCalledOnce();
});

it("reports an uncertain write without retrying when the debugger fails", async () => {
  const sendCommand = vi.fn(async (_target: unknown, command: string) => {
    if (command === "DOM.getDocument") return {root:{nodeId:1}};
    if (command === "DOM.querySelectorAll") return {nodeIds:[2]};
    throw new Error("backend failure containing a path");
  });
  const inTab = vi.fn(async (_id: number, fn: {name:string}) => fn.name === "prepareUploadAt" ? {prepared:true} : fn.name === "verifyUploadTarget" ? {verified:true} : fn.name === "observeUploadSelection" ? {observing:true} : {cleared:true});
  const api = {readySite:async()=>({tab:{id:1,url:"https://fixture.test"},entry:{}}),siteTab:async()=>({tab:{id:1,url:"https://fixture.test"}}),inTab,debuggerApi:{attach:vi.fn(),detach:vi.fn(),sendCommand}};
  await expect(uploadWith(api, "seat", "site", 1, 2, ["/project/one.txt"], ["one.txt"])).rejects.toThrow("upload_may_have_landed");
  expect(sendCommand.mock.calls.map((call) => call[1])).toEqual(["DOM.getDocument", "DOM.querySelectorAll", "DOM.setFileInputFiles"]);
});

it("records only trusted selection events and removes the observer", () => {
  const listeners = new Map<string, (event: unknown) => void>();
  const document = {addEventListener:(name:string, fn:(event:unknown)=>void)=>listeners.set(name,fn),removeEventListener:(name:string)=>listeners.delete(name)};
  const input = {isConnected:true, files:[{name:"fixture.txt"}], getAttribute:()=>"nonce", removeAttribute:vi.fn()};
  vi.stubGlobal("document",document); vi.stubGlobal("location",{href:"https://fixture.test"});
  vi.stubGlobal("__turnlessUpload",{nonce:"nonce",input,root:document,href:"https://fixture.test"});
  try {
    expect(observeUploadSelection("nonce")).toEqual({observing:true});
    listeners.get("change")?.({isTrusted:false,composedPath:()=>[input]});
    listeners.get("change")?.({isTrusted:true,composedPath:()=>[{}]});
    input.files=[];
    expect(readUploadNames("nonce")).toEqual({names:[]});
    input.files=[{name:"fixture.txt"}];
    listeners.get("change")?.({isTrusted:true,composedPath:()=>[input]});
    input.files=[];
    expect(readUploadNames("nonce")).toEqual({names:["fixture.txt"]});
    input.files=[{name:"other.txt"}];
    listeners.get("change")?.({isTrusted:true,composedPath:()=>[input]});
    input.files=[];
    expect(readUploadNames("nonce")).toEqual({names:["other.txt"]});
    clearUploadTarget("nonce");
    expect(listeners.size).toBe(0);
  } finally { vi.unstubAllGlobals(); }
});

it("reports an input the page emptied on its own selection event as consumed (#40)", () => {
  const listeners = new Map<string, (event: unknown) => void>();
  const document = {addEventListener:(name:string, fn:(event:unknown)=>void)=>listeners.set(name,fn),removeEventListener:(name:string)=>listeners.delete(name)};
  const input = {isConnected:true, files:[] as {name:string}[], getAttribute:()=>"nonce", removeAttribute:vi.fn()};
  vi.stubGlobal("document",document); vi.stubGlobal("location",{href:"https://fixture.test"});
  vi.stubGlobal("__turnlessUpload",{nonce:"nonce",input,root:document,href:"https://fixture.test"});
  try {
    expect(observeUploadSelection("nonce")).toEqual({observing:true});
    // No event on the input: still a plain mismatch.
    listeners.get("change")?.({isTrusted:false,composedPath:()=>[input]});
    listeners.get("change")?.({isTrusted:true,composedPath:()=>[{}]});
    expect(readUploadNames("nonce")).toEqual({names:[]});
    // A trusted event reached the input after the page had already emptied it.
    listeners.get("input")?.({isTrusted:true,composedPath:()=>[input]});
    expect(readUploadNames("nonce")).toEqual({consumed:true});
    // Files still present, or captured earlier, are read back as before.
    input.files=[{name:"kept.txt"}];
    expect(readUploadNames("nonce")).toEqual({names:["kept.txt"]});
    listeners.get("change")?.({isTrusted:true,composedPath:()=>[input]});
    input.files=[];
    expect(readUploadNames("nonce")).toEqual({names:["kept.txt"]});
    clearUploadTarget("nonce");
  } finally { vi.unstubAllGlobals(); }
});

it("returns target_changed when the debugger cannot hit the prepared shadow input", async () => {
  const documentPoint = { x: 45, y: 3030 };
  const inTab = async (_id: number, fn: { name: string }) =>
    fn.name === "prepareUploadAt"
      ? { prepared: true, shadowRootOffset: 0, documentPoint }
      : { verified: true };
  const sendCommand = vi.fn(async (_target: unknown, _method: string, _params: unknown) => {
    throw new Error(JSON.stringify({ code: -32000, message: "No node found at given location" }));
  });
  const api = {
    readySite: async () => ({ tab: { id: 1, url: "https://fixture.test" }, entry: {} }),
    siteTab: async () => ({ tab: { id: 1, url: "https://fixture.test" } }),
    inTab,
    debuggerApi: { attach: vi.fn(), detach: vi.fn(), sendCommand },
  };
  await expect(uploadWith(api, "seat", "site", 45, 30, ["/dummy"], ["dummy"])).rejects.toThrow(
    /^target_changed$/,
  );
  expect(sendCommand.mock.calls).toEqual([[{ tabId: 1 }, "DOM.getNodeForLocation", documentPoint]]);
});

it.each([false, true])("checks, observes and cleans up an unlisted chooser input (shadow: %s)", (shadow) => {
  class FakeShadowRoot { readonly mode = "open"; }
  class FakeInput {
    type = "file";
    disabled = false;
    multiple = false;
    isConnected = shadow;
    ownerDocument: unknown;
    root: unknown = shadow ? new FakeShadowRoot() : this;
    files: {name:string}[] = [];
    listeners = new Map<string, (event: unknown) => void>();
    getRootNode() { return this.root; }
    addEventListener(name: string, fn: (event: unknown) => void) { this.listeners.set(name, fn); }
    removeEventListener(name: string) { this.listeners.delete(name); }
  }
  const document = {};
  vi.stubGlobal("HTMLInputElement", FakeInput);
  vi.stubGlobal("ShadowRoot", FakeShadowRoot);
  vi.stubGlobal("document", document);
  vi.stubGlobal("location", {href:"https://fixture.test"});
  try {
    const input = new FakeInput();
    expect(checkUnlistedChooserInput(input, 1)).toEqual({reason:"target_changed"});
    input.ownerDocument = document;
    expect(checkUnlistedChooserInput(input, 2)).toEqual({reason:"target_changed"});
    expect(checkUnlistedChooserInput(input, 1)).toEqual({prepared:true});
    expect(verifyUnlistedChooserInput(input)).toBe(true);
    input.root = document;
    expect(verifyUnlistedChooserInput(input)).toBe(false);
    input.listeners.get("change")?.({isTrusted:false,target:input});
    input.listeners.get("change")?.({isTrusted:true,target:input});
    expect(finishUnlistedChooserInput(input, true)).toEqual({consumed:true});
    expect(input.listeners.size).toBe(0);

    const kept = new FakeInput();
    kept.ownerDocument = document;
    expect(checkUnlistedChooserInput(kept, 1)).toEqual({prepared:true});
    kept.files = [{name:"kept.png"}];
    kept.listeners.get("change")?.({isTrusted:true,target:kept});
    kept.files = [];
    expect(finishUnlistedChooserInput(kept, true)).toEqual({names:["kept.png"]});
    expect(kept.listeners.size).toBe(0);

    expect(checkUnlistedChooserInput(kept, 1)).toEqual({prepared:true});
    finishUnlistedChooserInput(kept, false);
    expect(kept.listeners.size).toBe(0);
    expect(verifyUnlistedChooserInput(kept)).toBe(false);
  } finally { vi.unstubAllGlobals(); }
});

it("refuses upload_consumed_by_page when the page emptied the input after the files were set", async () => {
  const sendCommand = vi.fn(async (_target: unknown, command: string) => command === "DOM.getDocument" ? {root:{nodeId:1}} : command === "DOM.querySelectorAll" ? {nodeIds:[2]} : {});
  const inTab = vi.fn(async (_id: number, fn: {name:string}) => fn.name === "prepareUploadAt" ? {prepared:true} : fn.name === "verifyUploadTarget" ? {verified:true} : fn.name === "observeUploadSelection" ? {observing:true} : fn.name === "readUploadNames" ? {consumed:true} : fn.name === "watchUploadSelection" ? {watching:true} : {cleared:true});
  const api = {readySite:async()=>({tab:{id:1,url:"https://fixture.test"},entry:{}}),siteTab:async()=>({tab:{id:1,url:"https://fixture.test"}}),inTab,debuggerApi:{attach:vi.fn(),detach:vi.fn(),sendCommand},verifySnapshot:async()=>{}};
  await expect(uploadWith(api, "seat", "site", 1, 2, ["/project/one.txt"], ["one.txt"])).rejects.toThrow("upload_consumed_by_page");
  expect(inTab.mock.calls.map((call) => call[1].name)).not.toContain("watchUploadSelection");
});

it("stops before setting files if cancellation arrives during lookup", async () => {
  let cancelled = false;
  const sendCommand = vi.fn(async (_target: unknown, command: string) => {
    if (command === "DOM.getDocument") { cancelled = true; return {root:{nodeId:1}}; }
    return {nodeIds:[2]};
  });
  const inTab = vi.fn(async (_id: number, fn: {name:string}) => fn.name === "prepareUploadAt" ? {prepared:true} : fn.name === "verifyUploadTarget" ? {verified:true} : {cleared:true});
  const onChooser = vi.fn(), closeUncertainTab = vi.fn();
  const api = {readySite:async()=>({tab:{id:1,url:"https://fixture.test"},entry:{}}),siteTab:async()=>({tab:{id:1,url:"https://fixture.test"}}),inTab,debuggerApi:{attach:vi.fn(),detach:vi.fn(),sendCommand},isCancelled:()=>cancelled,onChooser,closeUncertainTab};
  await expect(uploadWith(api, "seat", "site", 1, 2, ["/project/one.txt"], ["one.txt"])).rejects.toThrow("upload_cancelled");
  expect(sendCommand.mock.calls.map((call) => call[1])).toEqual(["DOM.getDocument"]);
  expect(api.debuggerApi.detach).toHaveBeenCalledOnce();
  expect(onChooser).not.toHaveBeenCalled();
  expect(closeUncertainTab).not.toHaveBeenCalled();
});

it.each(['detached', 'connected', 'shadow', 'changed'])('sets files on an unlisted chooser input only by its verified event backendNodeId: %s', async (variant) => {
  vi.useFakeTimers();
  try {
    let listener: ((source:unknown, method:string, params:unknown)=>void) | undefined;
    const sendCommand = vi.fn(async (_target:unknown, command:string, params?:{functionDeclaration?:string}) => {
      if (command === 'DOM.getDocument') return {root:{nodeId:1}};
      if (command === 'DOM.querySelectorAll') return {nodeIds:[2]};
      if (command === 'DOM.describeNode') return {node:{backendNodeId:8}};
      if (command === 'Page.getFrameTree') return {frameTree:{frame:{id:'main'}}};
      if (command === 'Page.createIsolatedWorld') return {executionContextId:41};
      if (command === 'DOM.resolveNode') return {object:{objectId:'obj-7'}};
      if (command === 'Runtime.callFunctionOn') {
        const fn = params?.functionDeclaration ?? "";
        if (fn.includes("checkUnlistedChooserInput")) return {result:{value:variant === "connected" ? {reason:"chooser_input_unsupported"} : {prepared:true}}};
        if (fn.includes("verifyUnlistedChooserInput")) return {result:{value:variant !== "changed"}};
        return {result:{value:{names:["a.png"]}}};
      }
      return {};
    });
    const inTab = vi.fn(async (_id:number, fn:{name:string}) => fn.name === 'prepareUploadAt' ? {reason:'chooser_candidate'} : {cleared:true});
    const api = {readySite:async()=>({tab:{id:996,url:'https://fixture.test'},entry:{}}),siteTab:async()=>({tab:{id:996,url:'https://fixture.test'}}),inTab,debuggerApi:{attach:vi.fn(async()=>{}),detach:vi.fn(async()=>{}),sendCommand,onEvent:{addListener:(fn:typeof listener)=>{listener=fn;},removeListener:()=>{listener=undefined;}}},chooserClick:async()=>{listener?.({tabId:996},'Page.fileChooserOpened',{backendNodeId:7,mode:'selectSingle'});},closeUncertainTab:vi.fn(async()=>{}),verifySnapshot:vi.fn(async()=>{})};
    const result = uploadWith(api,'seat','site',1,2,['/a.png'],['a.png']);
    const assertion = variant === "connected" ? expect(result).rejects.toThrow("chooser_input_unsupported")
      : variant === "changed" ? expect(result).rejects.toThrow("target_changed")
      : expect(result).resolves.toMatchObject({names:["a.png"],count:1});
    await vi.advanceTimersByTimeAsync(5500);
    await assertion;
    const resolves = sendCommand.mock.calls.filter(call => call[1] === 'DOM.resolveNode');
    expect(resolves).toEqual([[expect.anything(), 'DOM.resolveNode', expect.objectContaining({backendNodeId:7, executionContextId:41})]]);
    const sets = sendCommand.mock.calls.filter(call => call[1] === 'DOM.setFileInputFiles');
    if (variant === 'connected' || variant === 'changed') expect(sets).toEqual([]);
    else {
      expect(sets).toEqual([[expect.anything(), 'DOM.setFileInputFiles', {backendNodeId:7, files:['/a.png']}]]);
      expect(api.verifySnapshot).toHaveBeenCalledTimes(1);
    }
    expect(inTab.mock.calls.some(call => call[1].name === 'bindChooserInput')).toBe(false);
  } finally { vi.useRealTimers(); }
});
