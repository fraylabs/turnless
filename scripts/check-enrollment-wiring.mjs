// Exercise the production extension handlers with synthetic Chrome APIs and pixels.
// No browser, network, account, or secret is used by this test.
import assert from 'node:assert/strict';

const listeners = () => ({ handlers: [], addListener(fn) { this.handlers.push(fn); }, removeListener(fn) { this.handlers = this.handlers.filter(x => x !== fn); }, fire(value) { for (const fn of this.handlers) fn(value); } });
const committed = listeners();
let documentId = 'enrollment-document';
let tab = { id: 17, windowId: 1, active: true, url: 'https://example.test/enroll' };
const tabs = new Map([[17, tab]]);
let state = { windowId: 1, sites: { 'seat\nsite': { seat:'seat', site:'site', title:'test', allow:['^https://example\\.test/', '^https://x\\.com/'], groupId:1, tabIds:[17] } } };
const clone = x => structuredClone(x);
const extraSession = {};
let activeDebugger = false;
let debuggerCommands = [];
let capturePage = async () => ({ data: 'AA==' });
let flatCapture = false;
let maskWalk = () => ({ width:20, height:20, dpr:1, origin:new URL(tab.url).origin, rects:[], walked:1 });
globalThis.chrome = {
  storage: { session: { get: async key => ({ [key]: key === "turnless.agentBrowser.v2" ? clone(state) : clone(extraSession[key]) }), set: async value => { for (const [key, item] of Object.entries(value)) { if (key === "turnless.agentBrowser.v2") state = clone(item); else extraSession[key] = clone(item); } }, remove: async key => { delete extraSession[key]; } } },
  tabs: { onCreated:listeners(), onRemoved:listeners(), query:async()=>[...tabs.values()].map(clone), get:async(id)=>clone(tabs.get(id)), create:async(opts)=>{ tab={id:tab.id+1,windowId:1,...opts}; tabs.set(tab.id,tab); return clone(tab); }, group:async()=>1, update:async(id, patch)=>Object.assign(tabs.get(id),patch), captureVisibleTab:async()=> 'data:image/png;base64,AA==' },
  tabGroups: { update: async () => {} },
  debugger: {
    attach: async (target, version) => {
      assert.deepEqual(target, { tabId: tab.id });
      assert.equal(version, '1.3');
      debuggerCommands.push('attach');
      if (activeDebugger) throw new Error('another step owns the debugger');
      activeDebugger = true;
    },
    detach: async (target) => {
      assert.deepEqual(target, { tabId: tab.id });
      assert.equal(activeDebugger, true);
      activeDebugger = false;
      debuggerCommands.push('detach');
    },
    sendCommand: async (target, command) => {
      assert.deepEqual(target, { tabId: tab.id });
      assert.equal(activeDebugger, true);
      debuggerCommands.push(command);
      return capturePage();
    },
  },
  windows: { onCreated:listeners(), onRemoved:listeners(), get:async()=>({id:1,state:'normal'}), getAll:async()=>[{id:1,state:'normal'}] },
  webNavigation: { onCommitted:committed, onCompleted:listeners(), onErrorOccurred:listeners(), getFrame:async()=>({documentId}), getAllFrames:async()=>[] },
  webRequest: { onBeforeRequest:listeners(), onCompleted:listeners(), onErrorOccurred:listeners() },
  downloads: {onCreated:listeners()}, alarms:{create(){},onAlarm:listeners()},
  declarativeNetRequest:{getSessionRules:async()=>[],updateSessionRules:async()=>{}},
  cookies:{getAll:async()=>[]}, runtime:{onMessage:listeners(),getURL:()=> 'fixture-config',getManifest:()=>({version:'fixture'})},
  scripting:{executeScript:async({func})=>[{result: func.name === 'maskRects' ? maskWalk() : func.name === 'settle' ? {painted:false,quietMs:0} : func.name === 'scanEnrollment' ? {fingerprints:[]} : {}}]},
};
globalThis.fetch = async url => url === 'fixture-config' ? {json:async()=>({port:1,token:'fixture'})} : {blob:async()=>new Blob(['synthetic'])};
globalThis.createImageBitmap = async()=>({width:20,height:20});
let lastRects;
class Canvas {
  constructor(width,height) { this.width=width; this.height=height; this.black=false; this.rects=[]; }
  getContext() { const canvas=this; return {fillStyle:'',drawImage(image) { canvas.black = image instanceof Canvas ? image.black : false; },fillRect(...rect){ canvas.black=true; canvas.rects.push(rect); },getImageData(){ const data=new Uint8ClampedArray(20*20*4); data.fill(255); if (!flatCapture) data[388]=0; return {data}; }}; }
  async convertToBlob() { lastRects = this.rects; return new Blob([this.black?'black':'visible']); }
}
globalThis.OffscreenCanvas=Canvas;
let socket;
class Socket {
  constructor() { socket=this; this.responses=new Map(); queueMicrotask(()=>this.onopen?.()); }
  send(raw) { const msg=JSON.parse(raw); if (msg.id) this.responses.get(msg.id)?.(msg); }
  request(cmd,args) { const id=String(Math.random()); return new Promise(resolve=>{this.responses.set(id,resolve); this.onmessage({data:JSON.stringify({id,cmd,args})});}); }
}
globalThis.WebSocket=Socket;
await import('../apps/server/src/agentBrowser/extension/bg.js');
while (!socket) await new Promise(resolve=>setTimeout(resolve,1));
const args={seat:'seat',site:'site',allow:['^https://example\\.test/', '^https://x\\.com/']};
const call=async(cmd,extra={})=>{const res=await socket.request(cmd,{...args,...extra}); assert.equal(res.ok,true,JSON.stringify(res)); return res.result;};
const pixels=shot=>Buffer.from(shot.data,'base64').toString();
await call('scanEnrollment',{origin:'https://example.test',what:'totp',expiresAt:Date.now()+60_000});
assert.equal(pixels(await call('screenshot')),'black','active capture must black out screenshot');
assert.equal(pixels(await call('thumbnail')),'black','active capture must black out preview');
const duringArm = Date.now();
await call('finishEnrollment',{tabId:17});
committed.fire({tabId:17,frameId:0,documentId,timeStamp:duringArm - 1});
assert.equal(pixels(await call('screenshot')),'black','revealed document remains protected');
// Replace the worker while preserving session storage, as Chromium does.
for (const event of [chrome.tabs.onCreated, chrome.tabs.onRemoved, chrome.windows.onCreated,
  chrome.windows.onRemoved, chrome.webNavigation.onCommitted, chrome.webNavigation.onCompleted,
  chrome.webNavigation.onErrorOccurred, chrome.webRequest.onBeforeRequest, chrome.webRequest.onCompleted,
  chrome.webRequest.onErrorOccurred, chrome.downloads.onCreated, chrome.alarms.onAlarm, chrome.runtime.onMessage]) event.handlers=[];
socket=undefined;
await import('../apps/server/src/agentBrowser/extension/bg.js?restart');
while (!socket) await new Promise(resolve=>setTimeout(resolve,1));
assert.equal(pixels(await call('thumbnail')),'black','worker restart retains protection');
committed.fire({tabId:17,frameId:0,documentId:null,timeStamp:Date.now()+1});
assert.equal(pixels(await call('thumbnail')),'black','unknown document does not release protection');
committed.fire({tabId:17,frameId:0,documentId,timeStamp:Date.now()+1});
assert.equal(pixels(await call('thumbnail')),'black','same document does not release protection');
documentId='new-document'; // A same-URL reload must also release protection.
committed.fire({tabId:17,frameId:0,documentId,timeStamp:Date.now()+1});
assert.equal(pixels(await call('screenshot')),'visible','new document screenshot is usable');
assert.equal(pixels(await call('thumbnail')),'visible','new document preview is usable');
await call('goto', {url:'https://x.com/a/status/123?t=SECRET#frag'});
const pathShot = await call('screenshot');
assert.equal(pathShot.url, 'https://x.com/a/status/123');
assert(!JSON.stringify(pathShot).includes('SECRET'));
assert(!JSON.stringify(pathShot).includes('frag'));
await call('goto', {url:'https://x.com/reset/private-token?query=SECRET#frag', privateLink:true});
const privateShot = await call('screenshot');
assert.equal(privateShot.url, 'https://x.com');
assert(!JSON.stringify(privateShot).includes('private-token'));
tab.url = 'https://x.com/redirected/still-private?token=SECRET#frag';
const redirectedShot = await call('screenshot');
assert.equal(redirectedShot.url, 'https://x.com');
assert(!JSON.stringify(redirectedShot).includes('still-private'));
tab.url = 'https://outside.test/secret';
const offsite = await socket.request('screenshot', args);
assert.equal(offsite.ok, false);
assert.equal(offsite.error, 'tab_off_site');
tab.url = 'https://example.test/offscreen';
const offScreen = { ...args, offScreen: true };
const shotOffScreen = () => socket.request('screenshot', offScreen);
const checkOffScreenRefusal = async (code, label, detail) => {
  const result = await shotOffScreen();
  assert.equal(result.ok, false, label);
  assert.equal(result.error, code, label);
  if (detail !== undefined) assert.equal(result.detail, detail, label);
  assert.equal('result' in result, false);
};
const normalMask = maskWalk;
const beforeRect = [2, 2, 4, 4], afterRect = [8, 8, 4, 4];
let walked = 0;
maskWalk = () => ({ ...normalMask(), rects: [walked++ === 0 ? beforeRect : afterRect] });
chrome.tabs.captureVisibleTab = () => { throw new Error('unexpected visible capture'); };
const shot = await call('screenshot', { offScreen: true });
assert.equal(shot.masked, true, 'off-screen screenshot is masked');
assert.deepEqual(lastRects, [beforeRect, afterRect], 'composites both mask walks');
assert.deepEqual(debuggerCommands, ['attach', 'Page.captureScreenshot', 'detach']);
assert.equal(activeDebugger, false);
maskWalk = normalMask;

debuggerCommands = [];
activeDebugger = true;
await checkOffScreenRefusal('window_not_on_screen', 'debugger already in use', 'screenshot debugger attach failed');
assert.deepEqual(debuggerCommands, ['attach'], 'refused attach leaves trusted input attached');
assert.equal(activeDebugger, true);
activeDebugger = false;

capturePage = async () => {
  documentId = 'navigation-during-capture';
  return { data: 'AA==' };
};
await checkOffScreenRefusal('page_changed', 'document changed during capture');
assert.equal(activeDebugger, false, 'document change detaches the debugger');

capturePage = async () => {
  maskWalk = () => ({ failed: { phase: 'fixture', error: 'TypeError' } });
  return { data: 'AA==' };
};
await checkOffScreenRefusal('page_unavailable', 'second mask walk failed');
assert.equal(activeDebugger, false, 'failed mask walk detaches the debugger');
maskWalk = normalMask;

capturePage = async () => ({ data: 'AA==' });
globalThis.createImageBitmap = async () => ({ width: 16, height: 20 });
await checkOffScreenRefusal('page_changed', 'image width differs from the viewport');
assert.equal(activeDebugger, false, 'size mismatch detaches the debugger');
globalThis.createImageBitmap = async () => ({ width: 20, height: 16 });
await checkOffScreenRefusal('page_changed', 'image height differs from the viewport');
globalThis.createImageBitmap = async () => ({ width: 20, height: 20 });

walked = 0;
maskWalk = () => ({ ...normalMask(), width: walked++ === 0 ? 16 : 20 });
await checkOffScreenRefusal('page_changed', 'viewport width changed between mask walks');
maskWalk = normalMask;

documentId = null;
capturePage = async () => {
  documentId = 'document-after-missing-id';
  return { data: 'AA==' };
};
debuggerCommands = [];
await checkOffScreenRefusal('page_changed', 'document ID missing before capture');
assert.deepEqual(debuggerCommands, [], 'missing document ID refuses before acquiring the debugger');
documentId = 'document-before-capture';

debuggerCommands = [];
flatCapture = true;
capturePage = async () => {
  if (debuggerCommands.filter(command => command === 'Page.captureScreenshot').length === 2) flatCapture = false;
  return { data: 'AA==' };
};
const retaken = await call('screenshot', { offScreen: true });
assert.equal(retaken.blank, false, 'off-screen blank image retake uses compositor capture');
assert.deepEqual(debuggerCommands, ['attach', 'Page.captureScreenshot', 'detach', 'attach', 'Page.captureScreenshot', 'detach']);

capturePage = async () => ({});
await checkOffScreenRefusal('window_not_on_screen', 'capture returns no image', 'off-screen screenshot data failed');
assert.equal(activeDebugger, false, 'missing image data detaches the debugger');

// Shorten API deadlines so the simulated hangs do not slow down the wiring check.
const shortDeadlines = async (run) => {
  const setTimer = globalThis.setTimeout;
  globalThis.setTimeout = (callback, ms, ...args) => setTimer(callback, ms === 8000 || ms === 2000 ? 20 : ms, ...args);
  try { return await run(); }
  finally { globalThis.setTimeout = setTimer; }
};
const stalledCapture = () => new Promise(() => {});
chrome.tabs.captureVisibleTab = stalledCapture;
const visibleTimeout = await shortDeadlines(() => socket.request('screenshot', args));
assert.equal(visibleTimeout.ok, false);
assert.equal(visibleTimeout.error, 'browser_timeout');
assert.equal(visibleTimeout.detail, 'screenshot capture hung');
capturePage = stalledCapture;
debuggerCommands = [];
await shortDeadlines(() => checkOffScreenRefusal('window_not_on_screen', 'capture timed out', 'off-screen screenshot capture hung'));
assert.deepEqual(debuggerCommands, ['attach', 'Page.captureScreenshot', 'detach']);
assert.equal(activeDebugger, false, 'capture timeout detaches the debugger');

const { attach, detach } = chrome.debugger;
const lateAttach = Promise.withResolvers();
chrome.debugger.attach = async (...args) => {
  await lateAttach.promise;
  return attach(...args);
};
await shortDeadlines(() => checkOffScreenRefusal('window_not_on_screen', 'attachment timed out', 'screenshot debugger attach hung'));
debuggerCommands = [];
lateAttach.resolve();
await new Promise(resolve => setImmediate(resolve));
assert.deepEqual(debuggerCommands, ['attach', 'detach'], 'an attachment arriving after timeout is detached');
assert.equal(activeDebugger, false);
chrome.debugger.attach = attach;

capturePage = async () => ({ data: 'AA==' });
const lateDetach = Promise.withResolvers();
chrome.debugger.detach = async (...args) => {
  await lateDetach.promise;
  return detach(...args);
};
await shortDeadlines(() => checkOffScreenRefusal('window_not_on_screen', 'detachment timed out', 'screenshot debugger detach hung'));
assert.equal(activeDebugger, true, 'the attachment still belongs to the timed-out capture');
debuggerCommands = [];
await shortDeadlines(() => checkOffScreenRefusal('window_not_on_screen', 'previous cleanup still pending', 'debugger cleanup hung'));
assert.deepEqual(debuggerCommands, [], 'another request waits without attaching or detaching');
lateDetach.resolve();
await new Promise(resolve => setImmediate(resolve));
assert.deepEqual(debuggerCommands, ['detach'], 'the pending cleanup completed');
chrome.debugger.detach = detach;
await call('screenshot', { offScreen: true });
assert.equal(activeDebugger, false, 'capture resumed after cleanup');

tabs.clear();
chrome.windows.get = async () => { throw new Error('window closed'); };
chrome.windows.getAll = async () => [];
const createdWindows = [];
chrome.windows.create = async options => {
  createdWindows.push(options);
  return { id: 1 };
};
const reopened = await socket.request('open', { ...args, title: 'Fixture', url: 'https://example.test/reopened' });
assert.equal(reopened.ok, true, `windowless open should succeed, got ${reopened.error ?? 'success'}`);
assert.deepEqual(createdWindows, [{ focused: false, type: 'normal' }], 'restore the only window without focusing it');
assert.equal(reopened.result.reused, false);
assert.equal(tabs.get(reopened.result.tabId).url, 'https://example.test/reopened');
console.log('Windowless open PASS: restored the only window and navigated on the first call.');
console.log('Off-screen handler PASS: both masks, viewport and document refusals, compositor retake, safe failure details, and late debugger cleanup.');
console.log('Production screenshot and preview handlers passed with synthetic Chrome APIs.');
