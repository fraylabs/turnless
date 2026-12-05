import assert from 'node:assert/strict';
import {trustedDragInput} from '../src/agentBrowser/extension/page.js';
import {runTrustedSelectWith, runSelectionWith, guardedTrustedTypeWith, beginInputHoldWith, clearInputHoldWith, requireInputClearWith} from '../src/agentBrowser/extension/rules.js';
const session = {};
const storage = {set:async values=>Object.assign(session,values),get:async key=>({[key]:session[key]}),remove:async key=>{delete session[key]}};
const tab = {id: 1, url: 'https://fixture.test/'};
const readySite = async () => ({entry:{},tab});
const prepareSelection = () => ({ready:true,nonce:'n',steps:39,key:'ArrowDown'});
const checkSelectionTarget = () => ({ready:true});
const guardSelectionInput = (_nonce, arm) => arm ? {armed:true} : {blocked:false};
const guardSelectionKeys = guardSelectionInput;
const discardSelection = () => {};
const checkSelectionResult = () => ({selected:true});
const inTab = async (_id, fn, args=[]) => fn(...args);
let now = 0;
const originalNow = Date.now;
const keys = [];
Date.now = () => now;
try {
  const deps = {readySite,inTab,chrome:{debugger:{}},beginInputHold:kind=>beginInputHoldWith(storage,"seat",1,kind),clearInputHold:()=>clearInputHoldWith(storage,"seat",1),prepareSelection,checkSelectionTarget,checkSelectionResult,discardSelection,guardSelectionInput,guardSelectionKeys,
    trustedMouse:async (_debugger,_tab,validate,_button,_timeout,onDispatch) => {await validate(); onDispatch();},
    trustedKeyInput:async (_debugger,_tab,key,_shift,validate) => {await validate(); keys.push(key); now=36_000;}};
  await assert.rejects(runTrustedSelectWith(deps,'seat','site',1,2,'target'), /select_may_have_landed/);
  assert.deepEqual(keys,['ArrowDown']);
  await assert.rejects(requireInputClearWith(storage,"seat",1),/input_recovery_required/);
  await clearInputHoldWith(storage,"seat",1);
} finally { Date.now = originalNow; }
const aria = {ready:true,nonce:'n',x:1,y:2,alreadySelected:false};
const ariaDeps = {readySite,inTab,chrome:{debugger:{}},prepareAriaSelection:()=>aria,
  guardAriaSelection:(_nonce,arm)=>arm?{armed:true}:{blocked:false},
  checkAriaSelection:()=>({reason:'select_target_changed'}),discardAriaSelection:()=>{},
  trustedMouse:async (_debugger,_tab,validate)=>validate()};
await assert.rejects(runSelectionWith(ariaDeps,'seat','site',1,2,'target'),/select_observed_unverified/);
console.log('selection deadline stops before Enter; unmounted ARIA selection is unverified');

const checkRichTyping = (_nonce, final) => final ? {reason:'typing_mismatch',expectedLength:4,actualLength:2} : {ready:true};
const typingDeps = {readySite,inTab,debuggerApi:{},prepareRichTyping:()=>({mode:'ordinary',nonce:'t'}),checkRichTyping,discardRichTyping:()=>{},trustedRichInput:async()=>{}};
await assert.rejects(guardedTrustedTypeWith(typingDeps,'seat','site','text',tab), e=>e.message==='typing_mismatch' && e.detail==='expected length 4, actual length 2');
console.log('Typing mismatch retains length-only detail');

await beginInputHoldWith(storage,'seat',1,'drag');
await assert.rejects(requireInputClearWith(storage,"seat",1),/input_recovery_required/);
await requireInputClearWith(storage,"other",2);
await clearInputHoldWith(storage,"seat",1);
await requireInputClearWith(storage,"seat",1);
console.log('Uncertain input blocks future input until explicit cleanup');

await beginInputHoldWith(storage,'seat',1,'drag');
const api = {attach:async()=>{}, detach:async()=>{}, sendCommand:async (_target,_method,event)=>{if(event.type==='mouseReleased') throw Error('forced release failure');}};
await assert.rejects(trustedDragInput(api,73,1,1,2,2,async()=>{},async()=>{throw Error('changed');},100,async()=>{}),/drag_may_have_landed/);
await assert.rejects(requireInputClearWith(storage,"seat",1),/input_recovery_required/);
console.log('Forced debugger release failure keeps input held by name');
await clearInputHoldWith(storage,'seat',1);
const refusedDeps = {readySite,inTab,chrome:{debugger:{}},beginInputHold:kind=>beginInputHoldWith(storage,'seat',1,kind),clearInputHold:()=>clearInputHoldWith(storage,'seat',1),prepareSelection,checkSelectionTarget,checkSelectionResult,discardSelection,guardSelectionInput,guardSelectionKeys,
  trustedMouse:async()=>{throw Error('debugger_busy');},trustedKeyInput:async()=>{}};
await assert.rejects(runTrustedSelectWith(refusedDeps,'seat','site',1,2,'target'),/debugger_busy/);
await requireInputClearWith(storage,'seat',1);
console.log('Predispatch selection refusal clears hold');
