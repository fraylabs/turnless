// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - real queue timing, temporary profiles and loopback sockets outside Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { agentBrowserArgv, forbiddenAgentBrowserFlags } from "./argv.ts";
import { AGENT_BROWSER_EXTENSION_ID } from "./extensionId.ts";
import { listenLocalSocket, refusesUpgrade } from "./localSocket.ts";
import { descendantsIn, lsofOwners, peerDescendsFrom, procTcpInode } from "./socketPeer.ts";
import {
  browserDownloadsDir,
  companyProfileDir,
  configureBrowserMedia,
  ensureCompanyProfile,
  originPatterns,
  SEEDED_PREFERENCES,
  siteBrowserId,
  writeExtensionCopy,
} from "./profile.ts";
import { AGENT_BROWSER_EXTENSION_FILES } from "./extensionSource.ts";
// @ts-expect-error The extension's plain JS module has no types.
import { clickAt, resolvePreparedClick, waitForPreparedLayout, centerPreparedClick, guardPreparedInput, guardVerdict } from "./extension/page.js";
import {
  allowedUrl,
  blankUrl,
  queueBefore,
  keyedQueues,
  pollKeyScan,
  guardedTrustedClickWith,
  guardedTrustedTypeWith,
  clickAfterKey,
  blankPixels,
  buildSessionRules,
  capturesSeatTab,
  chromeCookie,
  pickChallengeFrame,
  pickFrameAt,
  framePickError,
  resolveDragFrames,
  sameDragRoute,
  pickFocusedFrame,
  routeFocusDetail,
  controlFocusDetail,
  showAllowedFrames,
  runSelect,
  sessionCookieAllowed,
  storageCookie,
  tabPlace,
  tabReadiness,
  exportReadiness,
  requireCaptureWindow,
  movePreviewToNewWindow,
  maskEnrollment,
  protectEnrollmentTab,
  noteEnrollmentNavigation,
  diagShot,
  diagWindow,
  diagnosticRead,
  diagnosticWindow,
  matchingScreenshot,
  // @ts-expect-error The extension's plain JS module has no types.
} from "./extension/rules.js";

describe("viewport diagnostic privacy", () => {
  it("drops unexpected fields and limits values to numbers and flags", () => {
    const hostile = {viewport:{inner:[10000000,"secret"],outer:[-3,700],dpr:Infinity,url:"secret"},window:{state:"secret",focused:"secret",size:[1200,900],debuggerAttached:true,detachAgeMs:99999999,title:"secret"},activation:{tabChanged:true,windowChanged:false,focusChanged:"secret"},pageText:"secret"};
    const result = diagShot(hostile);
    expect(result).toEqual({viewport:{inner:[100000,null],outer:[0,700],dpr:null},window:{state:null,focused:null,size:[1200,900],debuggerAttached:true,detachAgeMs:3600000},activation:{tabChanged:true,windowChanged:false,focusChanged:null}});
    expect(diagWindow(null)).toEqual({state:null,focused:null,size:[null,null],debuggerAttached:null,detachAgeMs:null});
  });
  it("limits diagnostics to the selected screenshot tab", () => {
    const screenshot={tabId:17,width:1200,height:897,diagnostic:{viewport:{inner:[1200,897]}}};
    expect(matchingScreenshot({lastScreenshot:screenshot},{id:17})).toBe(screenshot);
    expect(matchingScreenshot({lastScreenshot:screenshot},{id:18})).toBeNull();
    expect(matchingScreenshot({}, {id:17})).toBeNull();
    expect(matchingScreenshot({lastScreenshot:{}}, {})).toBeNull();
  });
  it("handles missing or stalled APIs and reports debugger state only in the selected window", async () => {
    const tab={windowId:7};
    expect(await diagnosticWindow({},tab,()=>null)).toEqual(diagWindow(null));
    expect(await diagnosticRead(()=>new Promise(() => {}),1)).toBeNull();
    const chrome={windows:{get:async()=>({state:"normal",focused:true,width:1200,height:953,title:"secret"})},tabs:{query:async()=>[{id:1},{id:2}]},debugger:{getTargets:async()=>[{tabId:2,attached:true},{tabId:3,attached:true}]}};
    expect(await diagnosticWindow(chrome,tab,(id:number)=>id===1?350:null)).toEqual({state:"normal",focused:true,size:[1200,953],debuggerAttached:true,detachAgeMs:350});
    chrome.debugger.getTargets=async()=>[{tabId:3,attached:true}];
    expect((await diagnosticWindow(chrome,tab,()=>null)).debuggerAttached).toBe(false);
  });
});

describe("trusted typing guard", () => {
  it("uses trusted insertion and checks ordinary field readback", async () => {
    const tab = { id: 17, url: "https://example.test/" };
    const prepare = () => {}; const check = () => {}; const discard = () => {};
    const input = vi.fn(async (_api: unknown, _id: number, _text: string, validate: () => Promise<void>) => { await validate(); });
    const deps = {
      readySite: async () => ({ tab }), debuggerApi: {}, prepareRichTyping: prepare,
      checkRichTyping: check, discardRichTyping: discard, trustedRichInput: input,
      inTab: async (_id: number, fn: unknown, args: unknown[] = []) =>
        fn === prepare ? { mode: "ordinary", nonce: "n" } :
        fn === check ? (args[1] ? { typed: true } : { ready: true }) : {},
    };
    expect(await guardedTrustedTypeWith(deps, "seat", "site", "hello", tab)).toEqual({ typed: true });
    expect(input).toHaveBeenCalledWith({}, 17, "hello", expect.any(Function), 8000, true);
  });
  it("sets a focused date input through the page, never trusted typing (#25)", async () => {
    const tab = { id: 17, url: "https://example.test/" };
    const prepare = () => {}; const setPicker = () => {}; const discard = vi.fn();
    const input = vi.fn();
    const calls: unknown[] = [];
    const deps = {
      readySite: async () => ({ tab }), debuggerApi: {}, prepareRichTyping: prepare,
      checkRichTyping: () => {}, discardRichTyping: discard, trustedRichInput: input, setPickerValue: setPicker,
      inTab: async (_id: number, fn: unknown, args: unknown[] = []) => {
        calls.push(fn);
        if (fn === prepare) return { mode: "picker", nonce: "n" };
        if (fn === setPicker) return args[0] === "n" ? { typed: true } : { reason: "focus_changed" };
        return {};
      },
    };
    expect(await guardedTrustedTypeWith(deps, "seat", "site", "1990-01-31", tab)).toEqual({ typed: true });
    expect(input).not.toHaveBeenCalled();
    expect(calls).toEqual([prepare, setPicker, discard]);
    deps.inTab = async (_id: number, fn: unknown) => fn === prepare ? { mode: "picker", nonce: "n" } : fn === setPicker ? { reason: "picker_value_rejected" } : {};
    await expect(guardedTrustedTypeWith(deps, "seat", "site", "1990-02-31", tab)).rejects.toThrow("picker_value_rejected");
  });
  it("refuses a password before debugger attachment", async () => {
    const tab = { id: 17, url: "https://example.test/" };
    const prepare = () => {};
    const trusted = vi.fn();
    const deps = { readySite: async () => ({ tab }), inTab: async (_id: number, fn: unknown) => fn === prepare ? { reason: "password_field" } : {}, debuggerApi: {}, prepareRichTyping: prepare, checkRichTyping: () => {}, discardRichTyping: () => {}, trustedRichInput: trusted, typeText: () => {} };
    await expect(guardedTrustedTypeWith(deps, "seat", "site", "test", tab)).rejects.toThrow("password_field");
    expect(trusted).not.toHaveBeenCalled();
  });
  it("does not type after the authorized tab changes", async () => {
    const tab = { id: 17, url: "https://example.test/" };
    const deps = { readySite: async () => ({ tab: { ...tab, url: "https://other.test/" } }), inTab: vi.fn(), debuggerApi: {}, prepareRichTyping: () => {}, checkRichTyping: () => {}, discardRichTyping: () => {}, trustedRichInput: vi.fn(), typeText: () => {} };
    await expect(guardedTrustedTypeWith(deps, "seat", "site", "test", tab)).rejects.toThrow("page_changed");
    expect(deps.inTab).not.toHaveBeenCalled();
  });
  it("types into the focused allowed frame and stops when focus leaves it (#39)", async () => {
    const tab = { id: 17, url: "https://account.example.test/" };
    const prepare = () => {}; const check = () => {}; const discard = () => {};
    const frames: number[] = [];
    let target: { frameId: number; documentId?: string } | null = { frameId: 6, documentId: "D6" };
    const input = vi.fn(async (_api: unknown, _id: number, _text: string, validate: () => Promise<void>) => { await validate(); });
    const deps = {
      readySite: async () => ({ tab, entry: { allow: [] } }), debuggerApi: {}, prepareRichTyping: prepare,
      checkRichTyping: check, discardRichTyping: discard, trustedRichInput: input,
      focusTarget: async () => { if (!target) throw new Error("inside_frame"); return target; },
      inTab: async (_id: number, fn: unknown, args: unknown[] = [], frameId = 0) => {
        frames.push(frameId);
        return fn === prepare ? { mode: "ordinary", nonce: "n" } : fn === check ? (args[1] ? { typed: true } : { ready: true }) : {};
      },
    };
    expect(await guardedTrustedTypeWith(deps, "seat", "site", "hello", tab)).toEqual({ typed: true });
    expect(new Set(frames)).toEqual(new Set([6]));
    target = null;
    await expect(guardedTrustedTypeWith(deps, "seat", "site", "hello", tab)).rejects.toThrow("inside_frame");
    let calls = 0;
    deps.focusTarget = async () => (calls++ === 0 ? { frameId: 6, documentId: "D6" } : { frameId: 0 });
    input.mockClear();
    await expect(guardedTrustedTypeWith(deps, "seat", "site", "hello", tab)).rejects.toThrow("focus_changed");
  });
});

describe("select focus refusal detail (#39)", () => {
  it("names the route level, a fixed state and the frame indices only", () => {
    expect(routeFocusDetail(0, null, { frameIndex: 0 })).toBe("focus=route level=0 state=unreadable want=0 seen=none");
    expect(routeFocusDetail(0, { inFrame: false }, { frameIndex: 0 })).toBe("focus=route level=0 state=none want=0 seen=none");
    expect(routeFocusDetail(0, { inFrame: false, active: "input" }, { frameIndex: 0 })).toBe("focus=route level=0 state=none want=0 seen=none active=input");
    expect(routeFocusDetail(0, { inFrame: false, active: "Free Text" }, { frameIndex: 0 })).toBe("focus=route level=0 state=none want=0 seen=none");
    expect(routeFocusDetail(1, { inFrame: true, frameIndex: 2 }, { frameIndex: 0 })).toBe("focus=route level=1 state=index_mismatch want=0 seen=2");
    expect(routeFocusDetail(0, { inFrame: true, frameIndex: null }, { frameIndex: -1 })).toBe("focus=route level=0 state=index_mismatch want=-1 seen=none");
  });
  it("names the control's active tag and fixed flags, never free text", () => {
    expect(controlFocusDetail({ active: "body", frameFocused: false, open: true })).toBe("focus=control active=body frame_focused=no open=yes");
    expect(controlFocusDetail({ active: "Secret Value!" })).toBe("focus=control active=unknown frame_focused=unknown open=unknown");
    expect(controlFocusDetail(null)).toBe("focus=control active=unknown frame_focused=unknown open=unknown");
  });
});

describe("pickFocusedFrame (#39)", () => {
  const allow = originPatterns(["https://account.example.test", "https://appleid.example.test"]);
  const frame = { frameId: 6, parentFrameId: 0, documentId: "D6", url: "https://appleid.example.test/widget" };
  const probe = { frameIndex: 1, origin: "https://appleid.example.test" };
  it("accepts one allowed child with the focused index and its origin", () => {
    expect(pickFocusedFrame({ inFrame: true, frameIndex: 1 }, [{ frame, probe }], allow)).toEqual({ frameId: 6, documentId: "D6", origin: "https://appleid.example.test" });
  });
  it("refuses a missing, ambiguous, disallowed or mismatched frame", () => {
    expect(pickFocusedFrame({ inFrame: true, frameIndex: 1 }, [], allow)).toBeUndefined();
    expect(pickFocusedFrame({ inFrame: true, frameIndex: -1 }, [{ frame, probe }], allow)).toBeUndefined();
    expect(pickFocusedFrame({ inFrame: true, frameIndex: null }, [{ frame, probe }], allow)).toBeUndefined();
    expect(pickFocusedFrame({ inFrame: false }, [{ frame, probe }], allow)).toBeUndefined();
    expect(pickFocusedFrame({ inFrame: true, frameIndex: 1 }, [{ frame, probe }, { frame: { ...frame, frameId: 7 }, probe }], allow)).toBeUndefined();
    expect(pickFocusedFrame({ inFrame: true, frameIndex: 1 }, [{ frame: { ...frame, url: "https://ads.example.test/" }, probe: { ...probe, origin: "https://ads.example.test" } }], allow)).toBeUndefined();
    expect(pickFocusedFrame({ inFrame: true, frameIndex: 1 }, [{ frame, probe: { ...probe, origin: "https://ads.example.test" } }], allow)).toBeUndefined();
    expect(pickFocusedFrame({ inFrame: true, frameIndex: 1 }, [{ frame: { ...frame, parentFrameId: 3 }, probe }], allow)).toBeUndefined();
    expect(pickFocusedFrame({ inFrame: true, frameIndex: 1 }, [{ frame, probe: null }], allow)).toBeUndefined();
  });
});

describe("key scan polling", () => {
  it("stops before the queue deadline and does not poll without a deadline", async () => {
    let clock = 1000;
    const attempt = vi.fn().mockResolvedValue({reason: "page_key_not_found"});
    const sleep = async (ms: number) => { clock += ms; };
    expect(await pollKeyScan(attempt, ["old"], 1500, () => clock, sleep)).toEqual({reason:"page_key_not_found"});
    expect(clock).toBe(1250);
    expect(attempt).toHaveBeenCalledTimes(3);
    attempt.mockClear();
    await pollKeyScan(attempt, ["old"], undefined, () => clock, sleep);
    expect(attempt).toHaveBeenCalledOnce();
  });
  it("returns as soon as a key is found", async () => {
    const attempt = vi.fn().mockResolvedValueOnce({reason:"page_key_not_found"}).mockResolvedValueOnce({key:"synthetic"});
    let clock = 1000;
    expect(await pollKeyScan(attempt, ["old"], 5000, () => clock, async (ms: number) => {clock += ms;})).toEqual({key:"synthetic"});
    expect(attempt).toHaveBeenCalledTimes(2);
  });
  it("keeps the last not-found result when a later queue attempt times out", async () => {
    const attempt = vi.fn().mockResolvedValueOnce({ reason: "page_key_not_found" }).mockRejectedValueOnce(new Error("browser_timeout"));
    let clock = 1000;
    expect(await pollKeyScan(attempt, ["old"], 5000, () => clock, async (ms: number) => { clock += ms; })).toEqual({ reason: "page_key_not_found" });
    expect(attempt).toHaveBeenCalledTimes(2);
  });
});

describe("date input click (#25)", () => {
  it("reports a focused date input as clicked without dispatching a mouse click", async () => {
    const entry = { allow: [] }, tab = { id: 17, url: "https://example.test/" };
    const trustedMouse = vi.fn();
    const deps = { readySite: async () => ({ entry, tab }), siteTab: async () => ({ entry, tab }), inTab: async () => ({ clicked: false, reason: "picker_field_focused" }), updateEntry: async () => {}, chrome: { debugger: {}, webNavigation: { getAllFrames: async () => [] } }, clickAt: () => {}, resolvePreparedClick: () => {}, waitForPreparedLayout: () => {}, centerPreparedClick: () => {}, guardPreparedInput: () => {}, guardVerdict: () => null, trustedMouse, pickChallengeFrame: () => undefined };
    expect(await guardedTrustedClickWith(deps, "seat", "site", 10, 10, "left")).toEqual({ clicked: true, submitted: false, target: "input (focused for browser_type; picker not opened)" });
    expect(trustedMouse).not.toHaveBeenCalled();
  });
});

describe("trusted challenge frame orchestration", () => {
  it.each([undefined, 99, 17])("passes only the matching tab screenshot to initial preparation (%s)", async shotTab => {
    const entry={allow:[],lastScreenshot:shotTab===undefined ? undefined : {tabId:shotTab,width:1200,height:897}},tab={id:17,url:"https://example.test/"};
    let passed:unknown;
    const deps={readySite:async()=>({entry,tab}),siteTab:async()=>({entry,tab}),inTab:async (_id:number,_fn:unknown,args:any[])=>{passed=args[8];return {reason:"nothing_at_point"}},updateEntry:async()=>{},chrome:{debugger:{},webNavigation:{getAllFrames:async()=>[]}},clickAt:()=>{},resolvePreparedClick:()=>{},waitForPreparedLayout:()=>{},centerPreparedClick:()=>{},guardPreparedInput:()=>{},guardVerdict:()=>{},trustedMouse:()=>{},pickChallengeFrame:()=>{}};
    await expect(guardedTrustedClickWith(deps,"seat","site",10,10,"left")).rejects.toThrow("nothing_at_point");
    expect(passed).toEqual(shotTab===17 ? entry.lastScreenshot : null);
  });
  it("carries geometry details through the click refusal before dispatch", async () => {
    const detail = "size_zero dx=2 dy=5 width=0 height=20";
    const entry = {allow:[]}, tab = {id:17,url:"https://example.test/"};
    const prepare = () => ({clicked:true,submits:false,target:"button"});
    const resolve = () => ({reason:"target_geometry_invalid",detail});
    let sent = false;
    const deps = {readySite:async () => ({entry,tab}),siteTab:async () => ({entry,tab}),
      inTab:async (_id:number,fn:(...args:any[])=>any,args:any[]=[]) => fn(...args),updateEntry:async () => {},
      chrome:{debugger:{},webNavigation:{getAllFrames:async () => []}},clickAt:prepare,resolvePreparedClick:resolve,
      waitForPreparedLayout:async () => ({stable:true}),centerPreparedClick:() => {},guardPreparedInput:() => {},guardVerdict:() => null,
      trustedMouse:async (_a:unknown,_b:number,point:()=>Promise<unknown>) => {await point();sent=true;},pickChallengeFrame:() => undefined};
    await expect(guardedTrustedClickWith(deps,"seat","site",15,15,"left")).rejects.toMatchObject({message:"target_geometry_invalid",detail});
    expect(sent).toBe(false);
  });
  it.each(["covered", "replaced"])("does not dispatch if the original target remains %s after scrolling", async mode => {
    let resized = false;
    const root = {addEventListener: vi.fn(), removeEventListener: vi.fn()};
    const target = {tagName:"DIV", isConnected:true, closest:() => null, getRootNode:() => root,
      getBoundingClientRect:() => ({left:10,top:10,width:30,height:30}),
      scrollIntoView:() => {if (mode === "replaced") target.isConnected = false;}};
    vi.stubGlobal("innerWidth",100); vi.stubGlobal("innerHeight",100);
    vi.stubGlobal("document", {elementFromPoint:() => resized ? {} : target});
    const entry = {allow:[]}, tab = {id:17,url:"https://example.test/"};
    let sent = false;
    const deps = {readySite:async () => ({entry,tab}),siteTab:async () => ({entry,tab}),
      inTab:async (_id:number,fn:(...args:any[])=>any,args:any[]=[]) => fn(...args), updateEntry:async () => {},
      chrome:{debugger:{},webNavigation:{getAllFrames:async () => []}}, clickAt, resolvePreparedClick, waitForPreparedLayout,
      centerPreparedClick,guardPreparedInput,guardVerdict, trustedMouse:async (_a:unknown,_b:number,point:()=>Promise<unknown>) => {resized=true; await point(); sent=true;},pickChallengeFrame:() => undefined};
    try {
      await expect(guardedTrustedClickWith(deps,"seat","site",15,15,"left")).rejects.toThrow(mode === "replaced" ? "target_detached" : "target_covered");
      expect(sent).toBe(false);
    } finally {vi.unstubAllGlobals();}
  });
  it("repositions the original target after viewport shrink hides it behind a fixed footer", async () => {
    let top = 800;
    const root = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
    const target = { tagName: "DIV", isConnected: true, closest: () => null, getRootNode: () => root,
      getBoundingClientRect: () => ({left: 800, top, width: 80, height: 30}),
      scrollIntoView: vi.fn(() => { top = 600; }) };
    const footer = {};
    let resized = false;
    vi.stubGlobal("innerWidth", 1200); vi.stubGlobal("innerHeight", 953);
    vi.stubGlobal("document", { elementFromPoint: (_x: number, y: number) => resized && y > 750 ? footer : target });
    const entry = { allow: [] }, tab = { id: 17, url: "https://example.test/" };
    const inTab = async (_id: number, fn: (...args: any[]) => any, args: any[] = []) => fn(...args);
    const dispatch = vi.fn(async (_api: unknown, _id: number, point: () => Promise<{x:number,y:number}>) => {
      resized = true; vi.stubGlobal("innerHeight", 880);
      expect(await point()).toEqual({x:805,y:606});
    });
    const deps = { readySite: async () => ({entry,tab}), siteTab: async () => ({entry,tab}), inTab,
      updateEntry: async () => {}, chrome:{debugger:{},webNavigation:{getAllFrames:async () => []}},
      clickAt, resolvePreparedClick, waitForPreparedLayout, centerPreparedClick, guardPreparedInput, guardVerdict, trustedMouse:dispatch, pickChallengeFrame:() => undefined };
    expect(await guardedTrustedClickWith(deps, "seat", "site", 805, 806, "left")).toMatchObject({clicked:true});
    expect(target.scrollIntoView).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });
  it.each(["right","middle"])("refuses %s before selecting or dispatching a target", async (button) => {
    const inTab=vi.fn(), trustedMouse=vi.fn();
    const deps={readySite:async()=>({entry:{},tab:{id:17}}),inTab,trustedMouse};
    await expect(guardedTrustedClickWith(deps,"seat","site",10,10,button)).rejects.toThrow("target_button_unsupported");
    expect(inTab).not.toHaveBeenCalled();
    expect(trustedMouse).not.toHaveBeenCalled();
  });
  it.each((["left"] as const).flatMap(button => ([[false, false, false], [true, false, false], [true, true, false], [false, false, true]] as const).map(([submits, blocked, expired]) => [button, submits, blocked, expired] as const)))("translates and guards both frames, button=%s submit=%s blocked=%s expired=%s", async (button, submits, blocked, expired) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const entry = { allow: ["allowed"] };
    const tab = { id: 17, url: "https://example.test/" };
    const clickAt = () => {};
    const resolve = () => {};
    const stable = () => {};
    const guard = () => {};
    const calls: Array<[number, boolean]> = [];
    const frame = { src: "https://widget.hcaptcha.com/", x: 10, y: 12 };
    const inTab = vi.fn(async (_tab: number, fn: unknown, args: unknown[] = [], id = 0) => {
      if (fn === clickAt) return id === 0 ? {reason:"challenge_frame", frame} : {clicked:true, submits, target:"button"};
      if (fn === stable) return {stable:true};
      if (fn === resolve) return id === 0 ? {x:110,y:112,frameOffsetX:100,frameOffsetY:100} : {x:10,y:12};
      if (fn === guard) { const arm = args[0] === true; calls.push([id, arm]); return arm ? {armed:true} : {blocked:blocked && id === 8}; }
      throw new Error("unexpected operation");
    });
    const dispatch = vi.fn(async (_api: unknown, _tab: number, point: () => Promise<unknown>, _button: string) => { if (expired) clock.mockReturnValue(36_000); expect(await point()).toEqual({x:110,y:112}); });
    const updateEntry = vi.fn(async (_seat: string, _site: string, change: (item: { allow: string[] }) => void) => change(entry));
    const deps = {readySite: async () => ({entry,tab}), siteTab: async () => ({entry,tab}), inTab, updateEntry, chrome:{debugger:{},webNavigation:{getAllFrames:async () => []}}, clickAt, resolvePreparedClick:resolve, waitForPreparedLayout:stable, guardPreparedInput:guard, guardVerdict:(results: Array<{blocked:boolean}>) => results.some(r => r.blocked) ? "click_may_have_landed" : null, trustedMouse:dispatch, pickChallengeFrame:() => 8};
    const action = guardedTrustedClickWith(deps, "seat", "site", 110, 112, button);
    if (expired) await expect(action).rejects.toThrow("browser_timeout");
    else if (blocked) await expect(action).rejects.toThrow("click_may_have_landed");
    else expect(await action).toEqual({clicked:true, submitted:submits, target:"frame button"});
    expect(dispatch.mock.calls[0]?.[3]).toBe(button);
    expect(calls).toEqual([[0,true],[8,true],[0,false],[8,false]]);
    expect(updateEntry).not.toHaveBeenCalled();
    clock.mockRestore();
  });
});

describe("keyboard activation after page events", () => {
  it.each([["debugger_busy", "key_sent_debugger_busy"], ["target_changed", "key_sent_not_activated"], ["click_may_have_landed", "click_may_have_landed"]])("does not invite a duplicate after %s", async (reason, expected) => {
    await expect(clickAfterKey(async () => { throw new Error(reason); })).rejects.toThrow(expected);
  });
  it("reports a successful submission", async () => {
    expect(await clickAfterKey(async () => ({submitted:true}))).toEqual({pressed:true, submitted:true});
  });
});

const temporary: string[] = [];
const tempDir = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-browser-"));
  temporary.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temporary.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const REQUIRED = ["--no-first-run", "--no-default-browser-check", "--disable-backgrounding-occluded-windows"];

describe("capture window", () => {
  it("maps a disappeared window to page_unavailable", async () => {
    const windows = {
      get: async () => {
        throw new Error("Chrome private detail");
      },
    };
    await expect(requireCaptureWindow(windows, 3)).rejects.toThrow("page_unavailable");
  });
  it("refuses a minimized window without changing it", async () => {
    const windows = { get: async () => ({ state: "minimized" }) };
    await expect(requireCaptureWindow(windows, 3)).rejects.toThrow("window_minimized");
  });
  it("allows an ordinary window", async () => {
    const windows = { get: async () => ({ state: "normal" }) };
    await expect(requireCaptureWindow(windows, 3)).resolves.toBeUndefined();
  });
});

describe("moving the owner preview to the current Space", () => {
  // A stand-in for chrome.windows, chrome.tabs and chrome.tabGroups that records every call.
  const fakeChrome = (oldTabs: number[], liveGroups: number[]) => {
    const calls: Array<[string, unknown[]]> = [];
    const record =
      <R>(name: string, answer: (...args: any[]) => R) =>
      async (...args: unknown[]) => {
        calls.push([name, args]);
        return answer(...args);
      };
    const left = [...oldTabs];
    const api = {
      windows: {
        create: record("windows.create", () => ({ id: 2 })),
        get: record("windows.get", () => ({ id: 1, tabs: left.map((id) => ({ id })) })),
        remove: record("windows.remove", () => undefined),
      },
      tabs: {
        query: record("tabs.query", () => left.map((id) => ({ id }))),
        move: record("tabs.move", (id: number) => void left.splice(left.indexOf(id), 1)),
        group: record("tabs.group", (options: { groupId?: number }) => options.groupId ?? 9),
      },
      tabGroups: {
        move: record("tabGroups.move", (id: number) => {
          if (!liveGroups.includes(id)) throw new Error("No group with id");
        }),
        update: record("tabGroups.update", () => undefined),
      },
    };
    return { api, calls };
  };
  const state = () => ({
    windowId: 1,
    sites: {
      "a\nstripe": { title: "A · stripe", groupId: 5, tabIds: [11] },
      "b\nx": { title: "B · x", groupId: 6, tabIds: [12, 13] },
    },
  });

  it("opens the preview tab in a new unfocused window and brings every site's tabs along", async () => {
    const { api, calls } = fakeChrome([14], [6]);
    const moved = state();
    expect(await movePreviewToNewWindow(api, moved, 11)).toEqual({ windowId: 2, reused: false });
    expect(calls[0]).toEqual(["windows.create", [{ tabId: 11, focused: false, type: "normal" }]]);
    expect(moved.windowId).toBe(2);
    // Group 5 went with its only tab, so the tab gets a new group; group 6 moved whole.
    expect(moved.sites["a\nstripe"].groupId).toBe(9);
    expect(calls).toContainEqual([
      "tabs.group",
      [{ tabIds: [11], createProperties: { windowId: 2 } }],
    ]);
    expect(calls).toContainEqual(["tabGroups.move", [6, { windowId: 2, index: -1 }]]);
    // A tab no site owns follows too, and the emptied old window is closed.
    expect(calls).toContainEqual(["tabs.move", [14, { windowId: 2, index: -1 }]]);
    expect(calls.at(-1)).toEqual(["windows.remove", [1]]);
  });

  it("keeps an old window that still has a tab, and never focuses or changes a window", async () => {
    const { api, calls } = fakeChrome([14], [5, 6]);
    api.tabs.move = async (...args: unknown[]) => {
      calls.push(["tabs.move", args]);
      throw new Error("Tabs cannot be moved");
    };
    await movePreviewToNewWindow(api, state(), 11);
    expect(calls.map(([name]) => name)).not.toContain("windows.remove");
    expect(JSON.stringify(calls)).not.toMatch(/"(focused|drawAttention)":true|"state":/);
    for (const [name] of calls) expect(name).not.toMatch(/^windows\.update$|activate|focus/i);
  });

  it("reuses the existing window for subsequent previews", async () => {
    const { api, calls } = fakeChrome([], [5, 6]);
    const moved = state();
    await movePreviewToNewWindow(api, moved, 11);
    expect(await movePreviewToNewWindow(api, moved, 11)).toEqual({ windowId: 2, reused: true });
    // A preview for another URL also reuses the window.
    Object.assign(moved.sites, { "a\nlinear": { title: "A · linear", groupId: 7, tabIds: [15] } });
    expect(await movePreviewToNewWindow(api, moved, 15)).toEqual({ windowId: 2, reused: true });
    expect(calls.filter(([name]) => name === "windows.create")).toHaveLength(1);
  });

  it("the extension never focuses, raises or changes the state of a window", () => {
    for (const file of ["bg.js", "rules.js"]) {
      const source = AGENT_BROWSER_EXTENSION_FILES[file]!;
      expect(source).not.toMatch(/focused:\s*true|drawAttention|windows\.update/);
    }
  });
});

describe("tab readiness", () => {
  it("uses the same blank URL rules for readiness", () => {
    for (const url of [undefined, "about:blank", "chrome://newtab/", "chrome://new-tab-page/"]) {
      expect(blankUrl(url)).toBe(true);
      expect(tabReadiness({ url }, [])).toBe("wait");
    }
  });
  it("waits for allowed navigation and refuses off-site or expired states", () => {
    const allow = ["^https://allowed\\.test([/?#]|$)"];
    expect(tabReadiness({ url: "about:blank", pendingUrl: "https://allowed.test/" }, allow)).toBe("wait");
    expect(tabReadiness({ url: "about:blank", pendingUrl: "https://allowed.test/" }, allow, true)).toBe("timeout");
    expect(tabReadiness({ url: "about:blank" }, allow, true)).toBe("timeout");
    expect(tabReadiness({ url: "https://allowed.test/", pendingUrl: "https://other.test/" }, allow)).toBe("offsite");
    expect(tabReadiness({ url: "https://other.test/" }, allow)).toBe("offsite");
    expect(tabReadiness({ url: "https://allowed.test/" }, allow)).toBe("ready");
  });
  it("saves a session from a tab that left the allowed origins: cookies, never its storage (#5)", () => {
    const allow = [
      "^https://app\\.allowed\\.test([/?#]|$)",
      "^https://pay\\.allowed\\.test([/?#]|$)",
    ];
    const start = "https://app.allowed.test";
    // Off the allowed origins, committed or pending: cookies only, so the close still saves.
    expect(exportReadiness({ url: "https://billing.other.test/p" }, allow, start)).toBe("cookies");
    expect(
      exportReadiness(
        { url: "https://app.allowed.test/", pendingUrl: "https://other.test/" },
        allow,
        start,
      ),
    ).toBe("cookies");
    // Another allowed origin: cookies only; the start origin: its storage too.
    expect(exportReadiness({ url: "https://pay.allowed.test/" }, allow, start)).toBe("cookies");
    expect(exportReadiness({ url: "https://app.allowed.test/home" }, allow, start)).toBe("storage");
    // A navigation still in flight waits, then times out, as every page step does.
    expect(
      exportReadiness(
        { url: "about:blank", pendingUrl: "https://app.allowed.test/" },
        allow,
        start,
      ),
    ).toBe("wait");
    expect(exportReadiness({ url: "about:blank" }, allow, start, true)).toBe("timeout");
    // The export and its wait use this, not the readiness that refuses an off-site tab.
    const bg = AGENT_BROWSER_EXTENSION_FILES["bg.js"];
    expect(bg).toMatch(
      /exportSession: \(\{ seat, site, url \}, pageSerial\) =>[\s\S]*?siteTab\(seat, site, \{ exportOrigin: start\.origin \}\)[\s\S]*?if \(current\.storage && origin\(tab\.url\) === start\.origin\)/,
    );
    expect(bg).toMatch(
      /waitForSite\(seat, site, request\.cmd === "screenshot", pageSerial, exportOrigin\)/,
    );
  });
  it("checks the minimized window before activating the tab", () => {
    expect(AGENT_BROWSER_EXTENSION_FILES["bg.js"]).toMatch(
      /screenshot: [\s\S]*?await requireCaptureWindow\(chrome.windows, tab.windowId\);[\s\S]*?await chrome.tabs.update\(tab.id, \{ active: true \}\)/,
    );
  });
});

describe("page queue deadlines", () => {
  it("rejects a stalled queue entry and never runs it after the queue clears", async () => {
    let release: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let ran = false;
    const pending = queueBefore((work: () => unknown) => blocked.then(work), () => { ran = true; }, Date.now() + 30);
    await expect(pending).rejects.toMatchObject({
      message: "browser_timeout",
      detail: expect.stringMatching(/^queue wait hung: waited \d+\.\ds behind another step$/),
    });
    release?.();
    await blocked;
    await Promise.resolve();
    expect(ran).toBe(false);
  });

  it("queues page steps per seat site, so one site's slow step never times out another's (#39)", async () => {
    const queueFor = keyedQueues();
    let release: (() => void) | undefined;
    const slow = queueFor("video\ngoogle")(() => new Promise<void>((resolve) => { release = resolve; }));
    const other = await queueBefore(queueFor("infra\napple"), async () => "selected", Date.now() + 30);
    expect(other).toBe("selected");
    let ran = false;
    const behind = queueBefore(queueFor("video\ngoogle"), () => { ran = true; }, Date.now() + 30);
    await expect(behind).rejects.toMatchObject({ detail: expect.stringMatching(/behind another step$/) });
    release?.();
    await slow;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ran).toBe(false);
  });

  it("runs one site's steps in order and drops the idle queue", async () => {
    const queueFor = keyedQueues();
    const order: string[] = [];
    const first = queueFor("s\nx")(async () => { await new Promise((r) => setTimeout(r, 5)); order.push("first"); });
    const second = queueFor("s\nx")(async () => { order.push("second"); });
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "second"]);
  });

  it("keeps state writes, activation and tab creation on the shared queue", () => {
    const bg = AGENT_BROWSER_EXTENSION_FILES["bg.js"];
    expect(bg).toMatch(/const pageSerial = \(work\) => queueBefore\(ownQueue,/);
    expect(bg).toMatch(/function updateEntry\(seat, site, change\) \{\n  return serial\(/);
    expect(bg).toMatch(/screenshot: [\s\S]*?pageSerial\.shared\(async \(\) => \{[\s\S]*?chrome\.tabs\.update\(tab\.id, \{ active: true \}\)[\s\S]*?maskedCapture/);
    expect(bg).toMatch(/goto: [\s\S]*?pageSerial\(\(\) => pageSerial\.shared\(/);
  });

  it("stops a click whose mapping snapshot ran out of time instead of starting fresh page steps", () => {
    const bg = AGENT_BROWSER_EXTENSION_FILES["bg.js"];
    expect(bg).not.toMatch(/inTab\([^)]*clickMappingSnapshot[^)]*\)\.catch\(\(\) => null\)/);
    expect(bg).toMatch(/clickMappingSnapshot, args\)\.catch\(\(error\) => \{\n\s*if \(error\?\.message === "browser_timeout"\) throw error;/);
  });
});

describe("select submission guard", () => {
  it("runs the selection and preserves refusal codes", async () => {
    let calls = 0;
    const perform = async () => {
      calls++;
      return { selected: true };
    };
    expect(await runSelect({}, perform)).toEqual({ selected: true });
    expect(calls).toBe(1);
    await expect(runSelect({}, async () => ({ reason: "option_ambiguous" }))).rejects.toThrow(
      "option_ambiguous",
    );
  });

  it("wires the select handler's stored entry through the guard", () => {
    expect(AGENT_BROWSER_EXTENSION_FILES["bg.js"]).toMatch(
      /select: \(\{ seat, site, x, y, option \}, pageSerial\)[\s\S]*?runSelectionWith\(/,
    );
  });
});

const hasSelectBrowser =
  process.platform === "linux" && ["chromium", "chromium-browser", "google-chrome"].some(
    (name) => NodeChildProcess.spawnSync("which", [name]).status === 0,
  ) &&
  NodeChildProcess.spawnSync("python3", ["-c", "pass"]).status === 0;
describe("native select fixture", () => {
  it.skipIf(!hasSelectBrowser)("exercises real browser selection and refusals", () => {
    const result = NodeChildProcess.spawnSync(
      "node", [fileURLToPath(new URL("../../../../scripts/check-trusted-selection.mjs", import.meta.url))],
      { encoding: "utf8", timeout: 90_000 },
    );
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stdout).toContain("Trusted select fixture passed");
  }, 100_000);
});

describe("review regression fixtures", () => {
  it("stops an expired selection and reports an unmounted ARIA option", () => {
    const script = fileURLToPath(new URL("../../scripts/check-input-review.mjs", import.meta.url));
    const result = NodeChildProcess.spawnSync("node", [script], {encoding:"utf8", timeout:10_000});
    expect(result.status, result.stderr || result.stdout).toBe(0);
  });
  it.skipIf(!(process.platform === "linux" && process.env.T3_BOAT_BROWSER_TESTS === "1" && process.env.CHROMIUM_PATH))("runs native selection and drag through the manager", () => {
    const state = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "input-manager-"));
    try {
      const script = fileURLToPath(new URL("../../scripts/check-browser-native-select.mjs", import.meta.url));
      const result = NodeChildProcess.spawnSync("node", [script, state, process.env.CHROMIUM_PATH!], {encoding:"utf8", timeout:120_000});
      expect(result.status, result.stderr || result.stdout).toBe(0);
    } finally { NodeFS.rmSync(state, {recursive:true, force:true}); }
  }, 130_000);
});

describe("framework typing fixture", () => {
  it.skipIf(!(hasSelectBrowser && process.env.T3_BOAT_BROWSER_TESTS === "1"))("checks trusted typing in Draft.js", () => {
    const script = fileURLToPath(new URL("../../../../scripts/check-draft-typing.sh", import.meta.url));
    const result = NodeChildProcess.spawnSync("bash", [script], {encoding:"utf8", timeout:180_000});
    expect(result.status, result.stderr || result.stdout).toBe(0);
  }, 190_000);
  it.skipIf(!(hasSelectBrowser && process.env.T3_BOAT_BROWSER_TESTS === "1"))("checks trusted typing in Lexical and ProseMirror", () => {
    const script = fileURLToPath(new URL("../../../../scripts/check-framework-typing.sh", import.meta.url));
    const result = NodeChildProcess.spawnSync("bash", [script], {encoding:"utf8", timeout:180_000});
    expect(result.status, result.stderr || result.stdout).toBe(0);
  }, 190_000);
});

describe("trusted input fixture", () => {
  it.skipIf(!hasSelectBrowser)("uses real input for typing, keys, scrolling and dragging", () => {
    const result = NodeChildProcess.spawnSync("node", [fileURLToPath(new URL("../../../../scripts/check-trusted-input.mjs", import.meta.url))], {encoding:"utf8", timeout:90_000});
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stdout).toContain("Trusted input fixture passed");
  }, 100_000);
});

describe("click resize fixture", () => {
  it.skipIf(!hasSelectBrowser)("keeps the original target across a viewport shrink and refuses coverage or replacement", () => {
    const result = NodeChildProcess.spawnSync("bash", [fileURLToPath(new URL("../../../../scripts/check-browser-click-resize.sh", import.meta.url))], {encoding:"utf8", timeout:90_000});
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stdout).toContain("Click resize fixture passed.");
  }, 100_000);
});

const hasResponsiveBrowser = process.platform === "linux" && hasSelectBrowser &&
  NodeChildProcess.spawnSync("which", ["timeout"]).status === 0;
describe("responsive click fixture", () => {
  it.skipIf(!hasResponsiveBrowser)("keeps the shrunken button and refuses coverage or replacement", () => {
    const result = NodeChildProcess.spawnSync("bash", [fileURLToPath(new URL("../../../../scripts/check-browser-click-responsive.sh", import.meta.url))], { encoding: "utf8", timeout: 90_000 });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stdout).toContain("Stripe-style sticky footer fixture passed.");
  }, 100_000);
});

describe("Stripe card choice fixture", () => {
  it.skipIf(!hasResponsiveBrowser)("checks original target, coverage, reparenting and submit protection", () => {
    const result = NodeChildProcess.spawnSync("bash", [fileURLToPath(new URL("../../../../scripts/check-browser-card-choice.sh", import.meta.url))], { encoding: "utf8", timeout: 90_000 });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stdout).toContain("Stripe card choice fixture passed.");
  }, 100_000);
  it.skipIf(!hasResponsiveBrowser)("blocks trusted clicks after submit state changes", () => {
    const result = NodeChildProcess.spawnSync("node", [fileURLToPath(new URL("../../../../scripts/check-browser-card-guard.mjs", import.meta.url))], { encoding: "utf8", timeout: 90_000, env: { ...process.env, CARD_CASE: undefined } });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stdout).toContain("Trusted card guard fixture passed.");
  }, 100_000);
});

describe("agent browser argv", () => {
  it("disables macOS code-sign clones without losing other disabled features", () => {
    const args = agentBrowserArgv({ profileDir: "/p", extensionDir: "/e", platform: "darwin", root: false });
    const features = args.filter((arg) => arg.startsWith("--disable-features="));
    expect(features).toEqual(["--disable-features=MediaRouter,CalculateNativeWinOcclusion,MacAppCodeSignClone"]);
    const linux = agentBrowserArgv({ profileDir: "/p", extensionDir: "/e", platform: "linux", root: false });
    expect(linux.filter((arg) => arg.startsWith("--disable-features="))).toEqual(["--disable-features=MediaRouter,CalculateNativeWinOcclusion"]);
  });
  for (const platform of ["darwin", "linux"] as const) {
    it(`has the required flags and no forbidden one on ${platform}`, () => {
      const argv = agentBrowserArgv({
        profileDir: "/p",
        extensionDir: "/p/ext",
        platform,
        root: false,
      });
      for (const flag of REQUIRED) expect(argv).toContain(flag);
      expect(argv).toContain("--silent-debugger-extension-api");
      expect(argv.filter((arg) => arg.startsWith("--disable-features="))).toHaveLength(1);
      expect(argv).toContain("--user-data-dir=/p");
      expect(argv).toContain("--load-extension=/p/ext");
      expect(argv).toContain("--disable-extensions-except=/p/ext");
      expect(argv.includes("--use-mock-keychain")).toBe(platform === "darwin");
      expect(argv.includes("--password-store=basic")).toBe(platform === "linux");
      expect(argv).not.toContain("--no-sandbox");
      expect(forbiddenAgentBrowserFlags(argv, { allowNoSandbox: false })).toEqual([]);
      for (const arg of argv) {
        expect(arg).not.toMatch(
          /remote-debugging|enable-automation|headless|AutomationControlled|blink-features|user-agent/i,
        );
      }
    });
  }

  it("drops the sandbox only for root on Linux", () => {
    expect(
      agentBrowserArgv({ profileDir: "/p", extensionDir: "/e", platform: "linux", root: true }),
    ).toContain("--no-sandbox");
    expect(
      agentBrowserArgv({ profileDir: "/p", extensionDir: "/e", platform: "darwin", root: true }),
    ).not.toContain("--no-sandbox");
    expect(forbiddenAgentBrowserFlags(["--no-sandbox"], { allowNoSandbox: false })).toEqual([
      "--no-sandbox",
    ]);
    expect(forbiddenAgentBrowserFlags(["--no-sandbox"], { allowNoSandbox: true })).toEqual([]);
  });

  it("names every forbidden switch", () => {
    const forbidden = [
      "--remote-debugging-port=9222",
      "--remote-debugging-pipe",
      "--remote-allow-origins=*",
      "--enable-automation",
      "--headless=new",
      "--disable-blink-features=AutomationControlled",
      "--enable-blink-features=Foo",
      "--blink-settings=x",
      "--user-agent=Mozilla/5.0",
      "--auto-open-devtools-for-tabs",
      "--load-extension=/a,/b",
    ];
    expect(forbiddenAgentBrowserFlags(forbidden, { allowNoSandbox: true })).toEqual(forbidden);
  });
});

describe("company profiles", () => {
  it("gives each company its own 700 folder under browsers/", () => {
    const state = tempDir();
    const first = companyProfileDir(state, "acme");
    const second = companyProfileDir(state, "northwind");
    expect(first).toBe(NodePath.join(state, "browsers", "acme"));
    expect(second).not.toBe(first);
    expect(ensureCompanyProfile(first).created).toBe(true);
    expect(ensureCompanyProfile(second).created).toBe(true);
    expect(NodeFS.statSync(first).mode & 0o777).toBe(0o700);
    expect(NodeFS.statSync(second).mode & 0o777).toBe(0o700);
  });

  it("refuses ids that leave the browsers folder", () => {
    for (const id of ["..", "../x", "a/b", "", ".hidden", "a..b", "acme+", "acme+..", "acme+a/b", "acme+A", "acme+a+b", "+a"])
      expect(() => companyProfileDir("/s", id)).toThrow();
  });

  it("gives a site's own session its own folder beside the company's", () => {
    const state = tempDir();
    expect(siteBrowserId("acme")).toBe("acme");
    expect(siteBrowserId("acme", "jobs")).toBe("acme+jobs");
    expect(() => siteBrowserId("acme", "../x")).toThrow();
    expect(companyProfileDir(state, siteBrowserId("acme", "jobs"))).toBe(NodePath.join(state, "browsers", "acme+jobs"));
  });

  it("seeds blocked permissions and no password saving once", () => {
    const profile = companyProfileDir(tempDir(), "acme");
    ensureCompanyProfile(profile);
    const preferences = NodePath.join(profile, "Default", "Preferences");
    const seeded = JSON.parse(NodeFS.readFileSync(preferences, "utf8"));
    expect(seeded).toEqual(SEEDED_PREFERENCES);
    for (const name of [
      "notifications",
      "geolocation",
      "media_stream_camera",
      "media_stream_mic",
      "usb_guard",
      "hid_guard",
      "serial_guard",
      "bluetooth_guard",
    ])
      expect(seeded.profile.default_content_setting_values[name]).toBe(2);
    expect(seeded.profile.password_manager_enabled).toBe(false);
    expect(seeded.credentials_enable_service).toBe(false);
    // Chromium owns the file after the first launch.
    NodeFS.writeFileSync(preferences, '{"changed":true}');
    expect(ensureCompanyProfile(profile).created).toBe(false);
    expect(NodeFS.readFileSync(preferences, "utf8")).toBe('{"changed":true}');
  });

  it("saves downloads without a prompt to a private folder in the profile", () => {
    const profile = companyProfileDir(tempDir(), "acme");
    configureBrowserMedia(profile, "block");
    const downloads = browserDownloadsDir(profile);
    expect(downloads).toBe(NodePath.join(profile, "Downloads"));
    expect(NodeFS.statSync(downloads).mode & 0o777).toBe(0o700);
    const preferences = JSON.parse(
      NodeFS.readFileSync(NodePath.join(profile, "Default", "Preferences"), "utf8"),
    );
    expect(preferences.download).toMatchObject({
      default_directory: downloads,
      prompt_for_download: false,
    });
    expect(AGENT_BROWSER_EXTENSION_FILES["bg.js"]).not.toMatch(/downloads\.cancel/);
  });

  it("writes this launch's extension copy privately with its port and token", () => {
    const profile = companyProfileDir(tempDir(), "acme");
    ensureCompanyProfile(profile);
    const { dir, build } = writeExtensionCopy(profile, { port: 4321, token: "t" });
    expect(NodeFS.statSync(dir).mode & 0o777).toBe(0o700);
    expect(JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "config.json"), "utf8"))).toEqual({
      port: 4321,
      token: "t",
    });
    expect(NodeFS.statSync(NodePath.join(dir, "config.json")).mode & 0o777).toBe(0o600);
    expect(NodeFS.readFileSync(NodePath.join(dir, "bg.js"), "utf8")).toContain(
      `const BUILD = "${build}";`,
    );
  });

  it("stamps the manifest version and bg.js with a hash that changes with any file", () => {
    const profile = companyProfileDir(tempDir(), "acme");
    ensureCompanyProfile(profile);
    const first = writeExtensionCopy(profile, { port: 1, token: "t" });
    const version = () =>
      JSON.parse(NodeFS.readFileSync(NodePath.join(first.dir, "manifest.json"), "utf8")).version;
    const firstVersion = version();
    expect(firstVersion).toMatch(/^1\.\d{1,5}\.\d{1,5}\.\d{1,5}$/);
    expect(firstVersion.split(".").every((part: string) => Number(part) <= 65535)).toBe(true);
    // Same files, new port and token: same build.
    expect(writeExtensionCopy(profile, { port: 2, token: "u" }).build).toBe(first.build);
    const changed = writeExtensionCopy(
      profile,
      { port: 1, token: "t" },
      {
        ...AGENT_BROWSER_EXTENSION_FILES,
        "page.js": `${AGENT_BROWSER_EXTENSION_FILES["page.js"]}\n`,
      },
    );
    expect(changed.build).not.toBe(first.build);
    expect(version()).not.toBe(firstVersion);
  });
});

describe("extension", () => {
  const manifest = JSON.parse(
    NodeFS.readFileSync(new URL("./extension/manifest.json", import.meta.url), "utf8"),
  );

  it("has a fixed key whose ID matches the constant", () => {
    const digest = NodeCrypto.createHash("sha256")
      .update(Buffer.from(manifest.key, "base64"))
      .digest("hex");
    const id = [...digest.slice(0, 32)]
      .map((nibble) => String.fromCharCode(97 + Number.parseInt(nibble, 16)))
      .join("");
    expect(id).toBe(AGENT_BROWSER_EXTENSION_ID);
  });

  it("permits scoped debugger input but not native messaging", () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.permissions).toEqual([
      "tabs",
      "debugger",
      "tabGroups",
      "declarativeNetRequest",
      "downloads",
      "storage",
      "scripting",
      "webNavigation",
      "webRequest",
      "alarms",
      "cookies",
    ]);
    // Host access is for screenshots and page input in the seat's own tab.
    expect(manifest.host_permissions).toEqual(["<all_urls>"]);
    expect(JSON.stringify(manifest)).not.toMatch(
      /nativeMessaging|"proxy"|webRequestBlocking/,
    );
  });
});

describe("origin lock", () => {
  const cloudflare = originPatterns(["https://dash.cloudflare.com"]);
  const render = originPatterns(["https://dashboard.render.com", "https://render.com"]);

  it("matches only the exact https origins", () => {
    expect(allowedUrl("https://dash.cloudflare.com/login", cloudflare)).toBe(true);
    expect(allowedUrl("https://dash.cloudflare.com", cloudflare)).toBe(true);
    expect(allowedUrl("https://dash.cloudflare.com?x=1", cloudflare)).toBe(true);
    expect(allowedUrl("https://dash.cloudflare.com.evil.test/", cloudflare)).toBe(false);
    expect(allowedUrl("https://evil.test/https://dash.cloudflare.com/", cloudflare)).toBe(false);
    expect(allowedUrl("http://dash.cloudflare.com/", cloudflare)).toBe(false);
    expect(allowedUrl("https://dash.cloudflare.com:8443/", cloudflare)).toBe(false);
    expect(allowedUrl("https://dashXcloudflare.com/", cloudflare)).toBe(false);
    expect(allowedUrl("chrome://settings", cloudflare)).toBe(false);
    expect(() => originPatterns(["http://dash.cloudflare.com"])).toThrow();
    expect(() => originPatterns(["https://dash.cloudflare.com/login"])).toThrow();
  });

  it("routes a click only to the one allowed challenge frame under the top page", () => {
    const challengeSite = originPatterns(["https://www.example.com", "https://newassets.hcaptcha.com"]);
    const checkbox =
      "https://newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha.html#frame=checkbox";
    const challenge =
      "https://newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha.html#frame=challenge";
    const frames = [
      { frameId: 0, parentFrameId: -1, url: "https://www.example.com/register" },
      { frameId: 7, parentFrameId: 0, url: checkbox },
      { frameId: 8, parentFrameId: 0, url: challenge },
      { frameId: 9, parentFrameId: 0, url: "https://ads.example.test/slot" },
    ];
    expect(pickChallengeFrame(frames, checkbox, challengeSite)).toBe(7);
    // Same page, two frames: without the exact fragment it's ambiguous, so no frame.
    expect(pickChallengeFrame(frames, checkbox.split("#")[0], challengeSite)).toBeUndefined();
    expect(pickChallengeFrame(frames.slice(0, 2), checkbox.split("#")[0], challengeSite)).toBe(7);
    // Not allowed by the site, not a provider, or nested deeper: no frame.
    const siteOnly = originPatterns(["https://www.example.com"]);
    expect(pickChallengeFrame(frames, checkbox, siteOnly)).toBeUndefined();
    expect(pickChallengeFrame(frames, "https://ads.example.test/slot", challengeSite)).toBeUndefined();
    expect(
      pickChallengeFrame([{ frameId: 7, parentFrameId: 3, url: checkbox }], checkbox, challengeSite),
    ).toBeUndefined();
  });

  it("routes a click to a frame on an origin the site allows (#31)", () => {
    const bsky = originPatterns(["https://bsky.app", "https://bsky.social"]);
    const frames = [
      { frameId: 0, parentFrameId: -1, url: "https://bsky.app/" },
      { frameId: 4, parentFrameId: 0, url: "https://bsky.social/challenge" },
      { frameId: 5, parentFrameId: 0, url: "https://ads.example.test/slot" },
    ];
    expect(pickChallengeFrame(frames, "https://bsky.social/challenge", bsky)).toBe(4);
    expect(pickChallengeFrame(frames, "https://ads.example.test/slot", bsky)).toBeUndefined();
    expect(pickChallengeFrame(frames, "https://bsky.social/challenge", originPatterns(["https://bsky.app"]))).toBeUndefined();
  });

  it("routes a click one level into a challenge frame nested in an allowed frame (#31)", () => {
    const bsky = originPatterns(["https://bsky.app", "https://bsky.social", "https://newassets.hcaptcha.com"]);
    const checkbox = "https://newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha.html#frame=checkbox";
    const frames = [
      { frameId: 0, parentFrameId: -1, url: "https://bsky.app/" },
      { frameId: 4, parentFrameId: 0, url: "https://bsky.social/challenge" },
      { frameId: 6, parentFrameId: 4, url: checkbox },
      { frameId: 7, parentFrameId: 4, url: "https://ads.example.test/slot" },
      { frameId: 8, parentFrameId: 6, url: checkbox },
    ];
    expect(pickChallengeFrame(frames, checkbox, bsky, 4)).toBe(6);
    // Not a direct child of the given frame, or not on an allowed origin: no frame.
    expect(pickChallengeFrame(frames, checkbox, bsky)).toBeUndefined();
    expect(pickChallengeFrame(frames, "https://ads.example.test/slot", bsky, 4)).toBeUndefined();
    expect(pickChallengeFrame(frames, checkbox, originPatterns(["https://bsky.app", "https://bsky.social"]), 4)).toBeUndefined();
  });

  it("picks the sibling challenge frame under the point by its index, and says why it refuses (#31)", async () => {
    const bsky = originPatterns(["https://bsky.app", "https://bsky.social", "https://newassets.hcaptcha.com"]);
    const page = "https://newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha.html";
    // Checkbox and challenge share one URL; the challenge rewrote its hash after load.
    const frames = [
      { frameId: 0, parentFrameId: -1, url: "https://bsky.app/" },
      { frameId: 4, parentFrameId: 0, url: "https://bsky.social/challenge" },
      { frameId: 6, parentFrameId: 4, url: `${page}#frame=checkbox` },
      { frameId: 9, parentFrameId: 4, url: `${page}#frame=challenge&id=2` },
      { frameId: 11, parentFrameId: 4, url: "https://ads.example.test/slot" },
    ];
    const self: Record<number, { frameIndex: number; origin: string }> = {
      6: { frameIndex: 0, origin: "https://newassets.hcaptcha.com" },
      9: { frameIndex: 1, origin: "https://newassets.hcaptcha.com" },
      11: { frameIndex: 2, origin: "https://ads.example.test" },
    };
    const frameSelfIndex = () => {};
    const probed: number[] = [];
    const deps = { frameSelfIndex, inTab: async (_t: number, _f: unknown, _a: unknown[], id = 0) => { probed.push(id); return self[id]; } };
    const src = `${page}#frame=challenge`;
    // The old pick cannot tell the siblings apart once the hash changed.
    expect(pickChallengeFrame(frames, src, bsky, 4)).toBeUndefined();
    expect(await pickFrameAt(deps, 1, frames, { src, frameIndex: 1 }, bsky, 4)).toEqual({ frameId: 9 });
    expect(await pickFrameAt(deps, 1, frames, { src, frameIndex: 0 }, bsky, 4)).toEqual({ frameId: 6 });
    // Only same-origin allowed children are probed: never the unlisted sibling.
    expect(probed).not.toContain(11);
    // No index from the walk: the old exact-or-unique rule, with a reason when it fails.
    expect(await pickFrameAt(deps, 1, frames, { src }, bsky, 4)).toEqual({ reason: "ambiguous", candidates: 2 });
    expect(await pickFrameAt(deps, 1, frames, { src: `${page}#frame=checkbox` }, bsky, 4)).toEqual({ frameId: 6 });
    // An index nobody reports, or two frames reporting it: refused.
    expect(await pickFrameAt(deps, 1, frames, { src, frameIndex: 5 }, bsky, 4)).toEqual({ reason: "no_match", candidates: 2 });
    const twice = { ...deps, inTab: async () => ({ frameIndex: 1, origin: "https://newassets.hcaptcha.com" }) };
    expect(await pickFrameAt(twice, 1, frames, { src, frameIndex: 1 }, bsky, 4)).toEqual({ reason: "ambiguous", candidates: 2 });
    // A probe that fails or reports another origin does not count.
    const failing = { ...deps, inTab: async (_t: number, _f: unknown, _a: unknown[], id = 0) => { if (id === 9) throw new Error("gone"); return { frameIndex: 1, origin: "https://evil.test" }; } };
    expect(await pickFrameAt(failing, 1, frames, { src, frameIndex: 1 }, bsky, 4)).toEqual({ reason: "no_match", candidates: 2 });
    // The frame's origin is not on the site's list.
    expect(await pickFrameAt(deps, 1, frames, { src: "https://ads.example.test/slot", frameIndex: 2 }, bsky, 4)).toEqual({ reason: "origin_not_allowed", candidates: 0 });
    expect(await pickFrameAt(deps, 1, frames, { src, frameIndex: 1 }, originPatterns(["https://bsky.app", "https://bsky.social"]), 4)).toEqual({ reason: "origin_not_allowed", candidates: 0 });
    expect(await pickFrameAt(deps, 1, frames, { src: "https://nowhere.test/", frameIndex: 0 }, bsky, 4)).toEqual({ reason: "no_match", candidates: 0 });
    expect(await pickFrameAt(deps, 1, frames, { src: "not a url", frameIndex: 0 }, bsky, 4)).toEqual({ reason: "no_match", candidates: 0 });
    const error = framePickError("inside_frame", { reason: "ambiguous", candidates: 2 });
    expect([error.message, (error as Error & { detail?: string }).detail]).toEqual(["inside_frame", "frame=ambiguous candidates=2"]);
  });

  it("routes a drag into a challenge frame nested in an allowed frame, and refuses anything unsure (#31)", async () => {
    const bsky = originPatterns(["https://bsky.app", "https://bsky.social", "https://newassets.hcaptcha.com"]);
    const puzzle = "https://newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha.html#frame=challenge";
    const frames = [
      { frameId: 0, parentFrameId: -1, url: "https://bsky.app/" },
      { frameId: 4, parentFrameId: 0, url: "https://bsky.social/challenge" },
      { frameId: 6, parentFrameId: 4, url: puzzle },
    ];
    const frame = (src: string, offsetX: number, offsetY: number, x: number, y: number, toX: number, toY: number) => ({ frame: { src, offsetX, offsetY, x, y, toX, toY } });
    const probes = (byFrame: Record<number, unknown>) => {
      const calls: Array<[number, unknown[]]> = [];
      return { calls, deps: { inTab: async (_t: number, _f: unknown, args: unknown[], id = 0) => { calls.push([id, args]); return byFrame[id]; }, getAllFrames: async () => frames, dragFramePoint: () => {}, pickChallengeFrame } };
    };
    const nested = probes({ 0: frame("https://bsky.social/challenge", 100, 50, 60, 70, 160, 90), 4: frame(puzzle, 20, 10, 40, 60, 140, 80), 6: { top: true } });
    const route = await resolveDragFrames(nested.deps, 1, bsky, 160, 120, 260, 140);
    expect(route).toEqual({ frameId: 6, x: 40, y: 60, toX: 140, toY: 80, path: [
      { frameId: 4, src: "https://bsky.social/challenge", offsetX: 100, offsetY: 50 },
      { frameId: 6, src: puzzle, offsetX: 20, offsetY: 10 },
    ] });
    // The last level gets no allow list, so a frame inside the challenge frame is refused there.
    expect(nested.calls.map(([id, args]) => [id, args[4]])).toEqual([[0, bsky], [4, bsky], [6, []]]);
    expect(sameDragRoute(route, structuredClone(route))).toBe(true);
    expect(sameDragRoute(route, { ...route, path: [route.path[0]!, { ...route.path[1]!, offsetX: 21 }] })).toBe(false);
    expect(sameDragRoute(route, null)).toBe(false);
    // Top page: no frame lookup at all.
    const top = probes({ 0: { top: true } });
    expect(await resolveDragFrames(top.deps, 1, bsky, 1, 2, 3, 4)).toEqual({ frameId: 0, x: 1, y: 2, toX: 3, toY: 4, path: [] });
    // A frame that is not the unique allowed child, a refusal inside, or a third level: refused.
    await expect(resolveDragFrames(probes({ 0: frame("https://ads.example.test/slot", 0, 0, 1, 1, 2, 2) }).deps, 1, bsky, 1, 1, 2, 2)).rejects.toThrow("drag_target_unavailable");
    await expect(resolveDragFrames(probes({ 0: frame("https://bsky.social/challenge", 0, 0, 1, 1, 2, 2), 4: { reason: "drag_target_unavailable" } }).deps, 1, bsky, 1, 1, 2, 2)).rejects.toThrow("drag_target_unavailable");
    await expect(resolveDragFrames(probes({ 0: frame("https://bsky.social/challenge", 0, 0, 1, 1, 2, 2), 4: frame(puzzle, 0, 0, 1, 1, 2, 2), 6: frame(puzzle, 0, 0, 1, 1, 2, 2) }).deps, 1, bsky, 1, 1, 2, 2)).rejects.toThrow("drag_target_unavailable");
    await expect(resolveDragFrames(probes({ 0: { reason: "viewport_changed" } }).deps, 1, bsky, 1, 1, 2, 2)).rejects.toThrow("viewport_changed");
  });

  describe("showAllowedFrames (#31)", () => {
    const allow = originPatterns(["https://site.test", "https://frames.test"]);
    const top = {
      rects: [[8, 8, 104, 104], [5, 5, 10, 10], [198, 8, 104, 104]],
      blackedOutFrames: 2,
      openFrames: [
        { index: 0, rect: 0, content: [10, 10, 100, 100] },
        { index: 1, rect: 2, content: [200, 10, 100, 100] },
      ],
      width: 800,
      height: 600,
      origin: "https://site.test",
    };
    const walk = (frameIndex: number, more: object = {}) => ({
      rects: [[3, 4, 20, 10]],
      frameIndex,
      width: 100,
      height: 100,
      origin: "https://frames.test",
      ...more,
    });
    const child = (frameId: number, url: string, w: object) => ({
      frame: { frameId, parentFrameId: 0, url, documentId: `doc${frameId}` },
      walk: w,
    });

    it("shows an allowed frame with its own masks moved into place; others stay black", () => {
      const result = showAllowedFrames(
        top,
        [child(3, "https://frames.test/a", walk(0)), child(4, "https://ads.test/", { ...walk(1), origin: "https://ads.test" })],
        allow,
      );
      expect(result.rects).toEqual([[5, 5, 10, 10], [198, 8, 104, 104], [13, 14, 20, 10]]);
      expect(result.blackedOutFrames).toBe(1);
      expect(result.shownFrames).toEqual([
        { frameId: 3, documentId: "doc3", content: [10, 10, 100, 100], box: [8, 8, 104, 104] },
      ]);
    });

    it("keeps the frame black when anything about the match is unsure", () => {
      const unsure = [
        [child(3, "https://frames.test/a", walk(0, { origin: "https://other.test" }))], // walked elsewhere
        [child(3, "https://frames.test/a", walk(0, { width: 90 }))], // viewport isn't the frame box
        [child(3, "https://frames.test/a", walk(0, { rects: undefined }))], // walk failed
        [child(3, "https://frames.test/a", null as never)], // no walk at all
        [child(3, "https://frames.test/a", walk(0)), child(5, "https://frames.test/b", walk(0))], // two claim index 0
        [{ ...child(3, "https://frames.test/a", walk(0)), frame: { frameId: 3, parentFrameId: 2, url: "https://frames.test/a" } }],
        [child(3, "https://nope.test/a", walk(0, { origin: "https://nope.test" }))], // not allowed
      ];
      for (const children of unsure) {
        const result = showAllowedFrames(top, children, allow);
        expect(result.rects).toEqual(top.rects);
        expect(result.blackedOutFrames).toBe(2);
        expect(result.shownFrames).toEqual([]);
      }
    });
  });

  it("blocks every top-level page except each seat's own tabs on its own site", () => {
    const rules = buildSessionRules([
      { seat: "a", site: "cloudflare", allow: cloudflare, tabIds: [11, 12] },
      { seat: "b", site: "render", allow: render, tabIds: [21] },
      { seat: "c", site: "closed", allow: cloudflare, tabIds: [] },
    ]);
    const block = rules.filter(
      (rule: { action: { type: string } }) => rule.action.type === "block",
    );
    expect(block).toEqual([
      {
        id: 1,
        priority: 1,
        action: { type: "block" },
        condition: { regexFilter: "^https?://", resourceTypes: ["main_frame", "sub_frame"] },
      },
    ]);
    const allow = rules.filter(
      (rule: { action: { type: string } }) => rule.action.type === "allow",
    );
    expect(
      allow.map((rule: { condition: { tabIds: number[]; regexFilter: string } }) => [
        rule.condition.tabIds,
        rule.condition.regexFilter,
      ]),
    ).toEqual([
      [[11, 12], cloudflare[0]],
      [[21], render[0]],
      [[21], render[1]],
    ]);
    for (const rule of rules) {
      // Frames (CAPTCHA widgets) load only from the site's own origins too.
      expect(rule.condition.resourceTypes).toEqual(["main_frame", "sub_frame"]);
      expect(rule.priority).toBe(rule.action.type === "allow" ? 2 : 1);
    }
    expect(new Set(rules.map((rule: { id: number }) => rule.id)).size).toBe(rules.length);
  });
});

describe("Browser page tab place", () => {
  it("keeps the origin and path only: no query, fragment or credentials", () => {
    expect(tabPlace("https://user:pw@dash.example.test:8443/keys/new?token=abc#frag")).toEqual({
      origin: "https://dash.example.test:8443",
      path: "/keys/new",
    });
    expect(tabPlace(`https://a.test/${"p".repeat(300)}`).path).toHaveLength(200);
    for (const url of ["about:blank", "chrome://settings", "data:text/html,hi", "javascript:1", ""])
      expect(tabPlace(url), url).toBeNull();
  });
});

describe("saved session cookies", () => {
  const cookie = (domain: string, extra: Record<string, unknown> = {}) => ({
    name: "sid",
    value: "fake-session-0000",
    domain,
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "lax",
    session: false,
    expirationDate: 2_000_000_000,
    ...extra,
  });

  it("keeps cookies on the start host or a parent domain, never other sites or partitions", () => {
    const host = "dashboard.example.test";
    for (const domain of ["dashboard.example.test", ".dashboard.example.test", ".example.test"])
      expect(sessionCookieAllowed(cookie(domain), host), domain).toBe(true);
    for (const domain of [".test", "other.test", "ample.test", "app.dashboard.example.test"])
      expect(sessionCookieAllowed(cookie(domain), host), domain).toBe(false);
    expect(sessionCookieAllowed(cookie(".example.test", { partitionKey: {} }), host)).toBe(false);
  });

  it("round-trips a cookie through storageState and drops expired ones", () => {
    const saved = storageCookie(cookie(".example.test"));
    expect(saved).toEqual({
      name: "sid",
      value: "fake-session-0000",
      domain: ".example.test",
      path: "/",
      expires: 2_000_000_000,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    });
    expect(chromeCookie(saved, "dashboard.example.test", 1_000)).toEqual({
      url: "https://example.test/",
      name: "sid",
      value: "fake-session-0000",
      domain: ".example.test",
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "lax",
      expirationDate: 2_000_000_000,
    });
    expect(storageCookie(cookie("dashboard.example.test", { session: true })).expires).toBe(-1);
    // A host-only cookie stays host-only and a session cookie gets no expiry.
    const hostOnly = chromeCookie(
      storageCookie(cookie("dashboard.example.test", { session: true })),
      "dashboard.example.test",
    );
    expect(hostOnly).not.toHaveProperty("domain");
    expect(hostOnly).not.toHaveProperty("expirationDate");
    expect(chromeCookie(saved, "dashboard.example.test", 2_000_000_001)).toBeUndefined();
    expect(chromeCookie(saved, "other.test", 1_000)).toBeUndefined();
  });
});

describe("local socket", () => {
  const origin = `chrome-extension://${AGENT_BROWSER_EXTENSION_ID}`;
  const upgradeHeaders = {
    upgrade: "websocket",
    "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    origin,
  };

  it("refuses a missing or wrong token and another origin", () => {
    const options = { token: "right-token", origin };
    expect(refusesUpgrade({ url: "/", headers: upgradeHeaders }, options)).toBe("401 Unauthorized");
    expect(refusesUpgrade({ url: "/?token=wrong-token", headers: upgradeHeaders }, options)).toBe(
      "401 Unauthorized",
    );
    expect(refusesUpgrade({ url: "/?token=right", headers: upgradeHeaders }, options)).toBe(
      "401 Unauthorized",
    );
    expect(
      refusesUpgrade(
        { url: "/?token=right-token", headers: { ...upgradeHeaders, origin: "https://evil.test" } },
        options,
      ),
    ).toBe("403 Forbidden");
    expect(
      refusesUpgrade(
        { url: "/?token=right-token", headers: { ...upgradeHeaders, origin: undefined } },
        options,
      ),
    ).toBe("403 Forbidden");
    expect(
      refusesUpgrade({ url: "/?token=right-token", headers: upgradeHeaders }, options),
    ).toBeUndefined();
  });

  const upgrade = (port: number, path: string, headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const request = NodeHttp.request({
        host: "127.0.0.1",
        port,
        path,
        headers: { connection: "Upgrade", ...headers },
      });
      request.on("upgrade", (response, socket) => {
        socket.destroy();
        resolve(response.statusCode ?? 0);
      });
      request.on("response", (response) => resolve(response.statusCode ?? 0));
      request.on("error", reject);
      request.end();
    });

  it("listens on loopback, refuses a bad token and talks to the right one", async () => {
    const received: string[] = [];
    const server = await listenLocalSocket({
      token: "launch-token",
      origin,
      peerAllowed: async () => true,
      onConnection: (connection, events) =>
        events.onMessage((text) => {
          received.push(text);
          connection.send(`echo:${text}`);
        }),
    });
    try {
      expect(await upgrade(server.port, "/?token=nope", upgradeHeaders)).toBe(401);
      expect(
        await upgrade(server.port, "/?token=launch-token", {
          ...upgradeHeaders,
          origin: "https://evil.test",
        }),
      ).toBe(403);
      expect(received).toEqual([]);

      const socket = new WebSocket(`ws://127.0.0.1:${server.port}/?token=launch-token`, {
        headers: { origin },
      } as never);
      const reply = await new Promise<string>((resolve, reject) => {
        socket.onopen = () => socket.send("hello ".repeat(30_000));
        socket.onmessage = (event) => resolve(String(event.data));
        socket.onerror = () => reject(new Error("socket failed"));
      });
      expect(reply).toBe(`echo:${"hello ".repeat(30_000)}`);
      socket.close();
    } finally {
      await server.close();
    }
  });

  it("refuses the right token and origin from a process it doesn't vouch for", async () => {
    const connected: string[] = [];
    const asked: Array<{ clientPort: number; serverPort: number }> = [];
    const server = await listenLocalSocket({
      token: "launch-token",
      origin,
      peerAllowed: async (peer) => {
        asked.push(peer);
        return false;
      },
      onConnection: () => void connected.push("taken over"),
    });
    try {
      expect(await upgrade(server.port, "/?token=launch-token", upgradeHeaders)).toBe(403);
      expect(connected).toEqual([]);
      expect(asked).toHaveLength(1);
      expect(asked[0]!.serverPort).toBe(server.port);
      expect(asked[0]!.clientPort).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });
});

describe("socket peer", () => {
  it("walks the process table below one pid", () => {
    const table = "1 0\n100 1\n101 100\n102 101\n200 1\n 103   100 \n";
    expect([...descendantsIn(table, 100)].sort()).toEqual([100, 101, 102, 103]);
    expect([...descendantsIn(table, 200)]).toEqual([200]);
  });

  it("finds only the exact client end in lsof output", () => {
    const output = [
      "p500",
      "f12",
      "n127.0.0.1:9000->127.0.0.1:51000",
      "p600",
      "f30",
      "n127.0.0.1:51000->127.0.0.1:9000",
      "p700",
      "f8",
      "n127.0.0.1:51000->127.0.0.1:9001",
    ].join("\n");
    expect(lsofOwners(output, 51000, 9000)).toEqual([600]);
    expect(lsofOwners(output, 51001, 9000)).toEqual([]);
  });

  it("finds the client end's inode in /proc/net/tcp", () => {
    const table = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:2328 0100007F:C738 01 00000000:00000000 00:00000000 00000000  1000        0 4242 1",
      "   1: 0100007F:C738 0100007F:2328 01 00000000:00000000 00:00000000 00000000  1000        0 4343 1",
    ].join("\n");
    expect(procTcpInode(table, 0xc738, 9000)).toBe("4343");
    expect(procTcpInode(table, 9000, 0xc738)).toBe("4242");
    expect(procTcpInode(table, 0xc739, 9000)).toBeUndefined();
  });

  it("vouches for a child's connection and not for another process's", async () => {
    const clients: number[] = [];
    const server = NodeNet.createServer((socket) => void clients.push(socket.remotePort ?? 0));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as NodeNet.AddressInfo).port;
    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        "-e",
        `require("net").connect(${port}, "127.0.0.1", () => process.stdout.write("up")); setInterval(() => {}, 1000);`,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const own = new NodeNet.Socket();
    try {
      await new Promise<void>((resolve) => child.stdout!.once("data", () => resolve()));
      await new Promise<void>((resolve) => own.connect(port, "127.0.0.1", resolve));
      while (clients.length < 2) await new Promise((resolve) => setTimeout(resolve, 20));
      const ownPort = own.localPort!;
      const childPort = clients.find((client) => client !== ownPort)!;
      expect(await peerDescendsFrom(child.pid!, childPort, port)).toBe(true);
      expect(await peerDescendsFrom(child.pid!, ownPort, port)).toBe(false);
      // The test process is the child's parent, so it vouches for both.
      expect(await peerDescendsFrom(process.pid, ownPort, port)).toBe(true);
    } finally {
      own.destroy();
      child.kill("SIGKILL");
      server.close();
    }
  }, 30_000);
});

describe("screenshot capture", () => {
  const allow = originPatterns(["https://dash.example.test"]);
  it("keeps screenshot and preview masking through a worker restart and releases on reload", () => {
    const script = fileURLToPath(new URL("../../../../scripts/check-enrollment-wiring.mjs", import.meta.url));
    const result = NodeChildProcess.spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 15_000 });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stdout).toContain("Production screenshot and preview handlers passed");
  }, 20_000);
  it.skipIf(!hasResponsiveBrowser)("renders the protected and later page mask in Chromium", () => {
    const result = NodeChildProcess.spawnSync("bash", [fileURLToPath(new URL("../../../../scripts/check-enrollment-mask.sh", import.meta.url))], { encoding: "utf8", timeout: 90_000 });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stdout).toContain("Enrollment canvas mask fixture passed.");
  }, 100_000);
  it("blacks the entire capture for a protected enrollment site, including its other tabs", () => {
    const rectangles: Array<[number, number, number, number]> = [];
    const context = { fillStyle: "white", fillRect: (x: number, y: number, w: number, h: number) => rectangles.push([x, y, w, h]) };
    const entry = { enrollmentPrivate: true, tabIds: [7, 8] };
    expect(maskEnrollment(entry, context, 1200, 953)).toBe(true);
    expect(context.fillStyle).toBe("#000");
    expect(rectangles).toEqual([[0, 0, 1200, 953]]);
    expect(maskEnrollment({ enrollmentPrivate: false }, context, 1200, 953)).toBe(false);
    expect(rectangles).toHaveLength(1);
  });
  it("keeps the revealed document private but permits other tabs and a new document after completion or expiry", () => {
    const context = { fillStyle: "white", fillRect: vi.fn() };
    const entry = { enrollmentPrivate: { tabId: 7, documentId: "old-document", until: 1000 } };
    expect(maskEnrollment(entry, context, 100, 100, 8, "other", 999)).toBe(true);
    expect(maskEnrollment(entry, context, 100, 100, 7, "old-document", 1000)).toBe(true);
    expect(maskEnrollment(entry, context, 100, 100, 7, "new-document", 1000)).toBe(true);
    expect(maskEnrollment(entry, context, 100, 100, 8, "other", 1000)).toBe(false);
    expect(maskEnrollment(entry, context, 100, 100, 7, undefined, 1000)).toBe(true);
    entry.enrollmentPrivate.until = 0;
    expect(maskEnrollment(entry, context, 100, 100, 7, "old-document", 500)).toBe(true);
    expect(maskEnrollment(entry, context, 100, 100, 7, "new-document", 500)).toBe(true);
    const rearmed = { enrollmentPrivate: { tabId: 8, documentId: "second", until: 0, protectedDocs: [{ tabId: 7, documentId: "old-document" }, { tabId: 8, documentId: "second" }] } };
    expect(maskEnrollment(rearmed, context, 100, 100, 7, "old-document", 500)).toBe(true);
    expect(maskEnrollment(rearmed, context, 100, 100, 8, "second", 500)).toBe(true);
    expect(maskEnrollment(rearmed, context, 100, 100, 7, "reloaded", 500)).toBe(true);
    rearmed.enrollmentPrivate.protectedDocs = rearmed.enrollmentPrivate.protectedDocs.filter(item => item.tabId !== 7);
    expect(maskEnrollment(rearmed, context, 100, 100, 7, "reloaded", 500)).toBe(false);
  });
  it("protects a popup created while armed even when its event is processed after finishing", () => {
    const entry = { enrollmentPrivate: { tabId: 7, until: 0, deadline: 1000, finishedAt: 900, protectedDocs: [] as Array<{tabId:number; documentId:null}> } };
    protectEnrollmentTab(entry, 8, 899);
    protectEnrollmentTab(entry, 9, 901);
    expect(entry.enrollmentPrivate.protectedDocs).toEqual([{tabId:8,documentId:null}]);
    const context = {fillStyle:"white", fillRect:vi.fn()};
    expect(maskEnrollment(entry, context, 100, 100, 8, "new-page", 1001)).toBe(true);
    expect(maskEnrollment(entry, context, 100, 100, 9, "new-page", 1001)).toBe(false);
  });
  it("does not unmask a delayed armed navigation or an unknown replacement", () => {
    const entry = { enrollmentPrivate: { tabId: 7, until: 0, deadline: 1000, finishedAt: 900, protectedDocs: [{tabId:7, documentId:"first"}] } };
    expect(noteEnrollmentNavigation(entry, {tabId:7, documentId:"reveal", timeStamp:899})).toBe(true);
    expect(entry.enrollmentPrivate.protectedDocs).toEqual([{tabId:7, documentId:"reveal"}]);
    expect(noteEnrollmentNavigation(entry, {tabId:7, documentId:null, timeStamp:901})).toBe(false);
    expect(noteEnrollmentNavigation(entry, {tabId:7, documentId:"reveal", timeStamp:901})).toBe(false);
    expect(noteEnrollmentNavigation(entry, {tabId:7, documentId:"next", timeStamp:901})).toBe(true);
    expect(entry.enrollmentPrivate.protectedDocs).toEqual([]);
  });
  it("holds only while the seat's tab is the active one on its site", () => {
    const tab = { id: 7, active: true, url: "https://dash.example.test/keys" };
    expect(capturesSeatTab(tab, 7, allow)).toBe(true);
    expect(capturesSeatTab({ ...tab, active: false }, 7, allow)).toBe(false);
    expect(capturesSeatTab(tab, 8, allow)).toBe(false);
    expect(capturesSeatTab({ ...tab, url: "https://evil.test/" }, 7, allow)).toBe(false);
    expect(capturesSeatTab(undefined, 7, allow)).toBe(false);
  });

  it("tells a capture that is still one flat colour from a drawn page", () => {
    const white = new Uint8ClampedArray(1200 * 953 * 4).fill(255);
    expect(blankPixels(white)).toBe(true);
    const drawn = white.slice();
    drawn.fill(0, 4 * 97 * 500, 4 * 97 * 500 + 4);
    expect(blankPixels(drawn)).toBe(false);
  });
});
