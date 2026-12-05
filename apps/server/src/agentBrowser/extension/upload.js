import { waitForDebuggerCleanup, trackDebuggerCleanup, cleanLateDebuggerAttach } from "./page.js";

// A failed close must leave this tab unable to accept later input until it is
// removed. Successful or definitely refused work releases its hold.
export async function withUploadHold(acquire, release, work) {
  await acquire();
  let uncertain = false;
  try { return await work(); }
  catch (error) { uncertain = error?.message === 'debugger_cleanup_unconfirmed'; throw error; }
  finally { if (!uncertain) await release(); }
}

// The outer deadline includes page scripts and cleanup, which individual CDP
// timeouts cannot bound. A late operation is cancelled before closing its tab.
export async function withUploadDeadline(operation, cancel, closeTab, timeoutMs = 45_000, activation = Promise.resolve(), hasStarted = () => false) {
  let timer;
  const deadline = activation.then(() => new Promise(resolve => { timer = setTimeout(() => resolve({timeout:true}), timeoutMs); }));
  try {
    const result = await Promise.race([operation.then(value => ({value}), error => ({error})), deadline]);
    if (!result.timeout) {
      if ('error' in result) throw result.error;
      return result.value;
    }
    cancel();
    let closeTimer;
    try {
      await Promise.race([closeTab(), new Promise((_, reject) => { closeTimer = setTimeout(() => reject(new Error('debugger_cleanup_unconfirmed')), 8000); })]);
    } finally { clearTimeout(closeTimer); }
    throw new Error(hasStarted() ? 'upload_may_have_landed' : 'upload_tab_closed');
  } finally { clearTimeout(timer); }
}

// These functions run in the page's isolated world. Only the file input and
// target are retained; file contents are never read or returned.
export function prepareUploadAt(x, y, nonce, count) {
  // Each injected function is serialized on its own. Keep this hit test with
  // the prepared target so verification can resolve the same shadow path.
  const hitAt = (x, y) => {
    let hit = document.elementFromPoint(x, y);
    for (let depth = 0; hit && depth < 32; depth++) {
      if (hit instanceof HTMLInputElement || hit.matches("iframe,frame")) break;
      let root;
      try { root = globalThis.chrome?.dom?.openOrClosedShadowRoot?.(hit) ?? hit.shadowRoot; } catch { break; }
      const inner = root?.elementFromPoint?.(x, y);
      if (!inner || inner === hit || inner.getRootNode() !== root) break;
      hit = inner;
    }
    return hit;
  };
  const target = hitAt(x, y);
  if (!target) return { reason: "nothing_at_point" };
  const closestAcrossShadowHosts = (hit, selector) => {
    for (let node = hit; node; node = node.getRootNode().host) {
      const match = node.closest(selector);
      if (match) return match;
    }
    return null;
  };
  if (closestAcrossShadowHosts(target, "iframe,frame")) return { reason: "inside_frame" };
  let input = target instanceof HTMLInputElement && target.type === "file" ? target : null;
  let mode = input ? "direct" : null;
  const label = closestAcrossShadowHosts(target, "label");
  if (!input && label?.control instanceof HTMLInputElement && label.control.type === "file") { input = label.control; mode = "label"; }
  let container = null;
  if (!input) {
    container = closestAcrossShadowHosts(target, "button,[role=button]");
    const matches = container?.querySelectorAll('input[type="file"]');
    if (matches?.length === 1) { input = matches[0]; mode = "contained"; }
  }
  // A menu item, option or clickable element with no input of its own can
  // still open a chooser from its handler (#40). Only Chrome's chooser event
  // names the input; nothing here picks one.
  if (!input && !container) container = closestAcrossShadowHosts(target, '[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=option]') ||
    (typeof target.onclick === "function" || getComputedStyle(target).cursor === "pointer" ? target : null);
  if (!input) return { reason: container ? "chooser_candidate" : "file_input_unresolved" };
  if (input.disabled) return { reason: "file_input_disabled" };
  if (count > 1 && !input.multiple) return { reason: "file_input_single" };
  const root = input.getRootNode();
  let shadowRootOffset, documentPoint, scrollPosition;
  if (root !== document) {
    // DOM.getNodeForLocation uses document coordinates. Keep the scroll
    // position with the viewport hit so verification can reject movement.
    const { scrollX, scrollY } = globalThis;
    documentPoint = { x: Math.floor(x + scrollX), y: Math.floor(y + scrollY) };
    scrollPosition = { scrollX, scrollY };
    shadowRootOffset = 0;
    for (let containingRoot = target.getRootNode(); containingRoot !== root; containingRoot = containingRoot.host.getRootNode()) {
      if (!(containingRoot instanceof ShadowRoot)) return { reason: "target_changed" };
      shadowRootOffset++;
    }
  }
  input.setAttribute("data-turnless-upload", nonce);
  globalThis.__turnlessUpload = { target, input, root, label, container, mode, count, x, y, hitAt, closestAcrossShadowHosts, scrollPosition, nonce, href: location.href };
  return { prepared: true, shadowRootOffset, documentPoint };
}

// Bind the event's backend node only after the debugger confirms that this
// document input is the same node. The marker never chooses a different input.
// The clicked item may be gone by now (a menu closes on select, #40); the
// chooser event already proved which input the trusted click opened.
export function bindChooserInput(index, nonce, count) {
  const input = document.querySelectorAll('input[type="file"]')[index];
  if (!input?.isConnected || input.disabled || input.type !== 'file' || (count > 1 && !input.multiple)) return {reason:'target_changed'};
  input.setAttribute('data-turnless-upload', nonce);
  globalThis.__turnlessUpload = {input,root:document,mode:'chooser',count,nonce,href:location.href};
  return {prepared:true};
}

// Follow the prepared number of shadow hosts from Chrome's hit to the input's
// root. Search only that root in the top frame's isolated world.
function findShadowUploadInput(hit, nonce, shadowRootOffset) {
  if (hit.ownerDocument !== document || !hit.isConnected) return null;
  let root = hit.getRootNode();
  for (let i = 0; i < shadowRootOffset; i++) {
    if (!(root instanceof ShadowRoot)) return null;
    root = root.host.getRootNode();
  }
  if (!(root instanceof ShadowRoot)) return null;
  const matches = root.querySelectorAll(`[data-turnless-upload="${nonce}"]`);
  return matches.length === 1 && matches[0] instanceof HTMLInputElement && matches[0].type === "file" ? matches[0] : null;
}

// Run on the exact backend node named by the chooser when it is outside the
// document's selector tree (a detached input or an input in a shadow root).
export function checkUnlistedChooserInput(input, count) {
  if (!(input instanceof HTMLInputElement) || input.type !== "file" || input.disabled || input.ownerDocument !== document ||
      (count > 1 && !input.multiple)) return { reason: "target_changed" };
  const root = input.getRootNode();
  if (input.isConnected && !(root instanceof ShadowRoot)) return { reason: "chooser_input_unsupported" };
  const held = { input, root, connected: input.isConnected, count, href: location.href, names: null, seen: false };
  held.listener = (event) => {
    if (!event.isTrusted || event.target !== input) return;
    held.seen = true;
    const names = Array.from(input.files || [], file => file.name);
    if (names.length) held.names = names;
  };
  input.addEventListener("input", held.listener, true);
  input.addEventListener("change", held.listener, true);
  globalThis.__turnlessUnlistedUpload = held;
  return { prepared: true };
}

export function verifyUnlistedChooserInput(input) {
  const held = globalThis.__turnlessUnlistedUpload;
  return !!held && held.input === input && held.root === input.getRootNode() && held.href === location.href &&
    input.ownerDocument === document && input.type === "file" && !input.disabled && (held.count <= 1 || input.multiple) &&
    input.isConnected === held.connected;
}

export function finishUnlistedChooserInput(input, readNames) {
  const held = globalThis.__turnlessUnlistedUpload;
  if (!held || held.input !== input) return { reason: "target_changed" };
  input.removeEventListener("input", held.listener, true);
  input.removeEventListener("change", held.listener, true);
  delete globalThis.__turnlessUnlistedUpload;
  if (!readNames) return;
  const names = Array.from(input.files || [], file => file.name);
  // The page took the files on its own input or change event and emptied the input.
  if (!names.length && !held.names && held.seen) return { consumed: true };
  return { names: names.length ? names : (held.names ?? names) };
}

export function verifyUploadTarget(nonce) {
  const held = globalThis.__turnlessUpload;
  if (!held || held.nonce !== nonce || held.href !== location.href || !held.input.isConnected ||
      held.input.disabled || held.input.type !== "file" || held.input.getAttribute("data-turnless-upload") !== nonce ||
      (held.count > 1 && !held.input.multiple) || held.input.getRootNode() !== held.root) return { reason: "target_changed" };
  // Before any click, the point must still hit the prepared element. After a
  // chooser click the event named the input, so the point no longer matters.
  if (held.mode !== "chooser" && (!held.target.isConnected || held.hitAt(held.x, held.y) !== held.target)) return { reason: "target_changed" };
  if (held.scrollPosition && (held.scrollPosition.scrollX !== globalThis.scrollX ||
      held.scrollPosition.scrollY !== globalThis.scrollY)) return { reason: "target_changed" };
  if (held.mode === "label" && (held.closestAcrossShadowHosts(held.target, "label") !== held.label || held.label.control !== held.input)) return { reason: "target_changed" };
  if (held.mode === "contained") {
    const container = held.closestAcrossShadowHosts(held.target, "button,[role=button]");
    if (!container) return { reason: "target_changed" };
    const matches = container.querySelectorAll('input[type="file"]');
    if (container !== held.container || matches.length !== 1 || matches[0] !== held.input) return { reason: "target_changed" };
  }
  return { verified: true };
}

export function readUploadNames(nonce) {
  const held = globalThis.__turnlessUpload;
  if (!held || held.nonce !== nonce || !held.input.isConnected || held.href !== location.href) return { reason: "target_changed" };
  const names = Array.from(held.input.files || [], (file) => file.name);
  // The page took the files on its own input or change event and emptied the input.
  if (!names.length && !held.observedNames && held.observedEvent) return { consumed: true };
  return { names: names.length ? names : (held.observedNames ?? names) };
}

// Capture the trusted selection before application handlers can clear the input.
// This proves what Chrome delivered, not that a site finished processing it.
export function observeUploadSelection(nonce) {
  const held = globalThis.__turnlessUpload;
  if (!held || held.nonce !== nonce || !held.input.isConnected || held.href !== location.href) return {reason:"target_changed"};
  const listener = (event) => {
    if (!event.isTrusted || !event.composedPath().includes(held.input)) return;
    held.observedEvent = true;
    const names = Array.from(held.input.files || [], file => file.name);
    if (names.length) held.observedNames = names;
  };
  held.observer = listener;
  held.root.addEventListener("input", listener, true);
  held.root.addEventListener("change", listener, true);
  return {observing:true};
}

// Silent changes can take 1s to detect; abandoned snapshots are removed on manager startup.
// A new selection on the same input replaces the old one; cleared or detached
// inputs can still have File objects held by the page and must remain readable.
export function watchUploadSelection(nonce) {
  const held = globalThis.__turnlessUpload;
  if (!held || held.nonce !== nonce || !held.input.isConnected) return {reason:"target_changed"};
  const input = held.input;
  const watches = globalThis.__turnlessUploadWatches ??= new WeakMap();
  watches.get(input)?.replaced();
  const selected = Array.from(input.files || []);
  let stopped = false;
  const stop = () => { if (stopped) return; stopped = true; input.removeEventListener("change", onChange); observer.disconnect(); clearInterval(timer); watches.delete(input); };
  const changed = () => { stop(); void chrome.runtime.sendMessage({type:"upload_selection_changed", selectionId:nonce}).catch(() => {}); };
  const onChange = () => { const current = Array.from(input.files || []); if (current.length && (current.length !== selected.length || current.some((file, i) => file !== selected[i]))) changed(); };
  const observer = new MutationObserver(() => { if (!input.isConnected) stop(); });
  const timer = setInterval(() => {
    const current = Array.from(input.files || []);
    if (!input.isConnected) return stop();
    if (current.length && (current.length !== selected.length || current.some((file, i) => file !== selected[i]))) changed();
  }, 1000);
  input.addEventListener("change", onChange);
  observer.observe(document, {childList:true, subtree:true});
  watches.set(input, {stop, replaced:changed});
  return {watching:true};
}

export function clearUploadTarget(nonce) {
  const held = globalThis.__turnlessUpload;
  if (held?.nonce === nonce) {
    if (held.observer) {
      held.root.removeEventListener("input", held.observer, true);
      held.root.removeEventListener("change", held.observer, true);
    }
    if (held.input.getAttribute("data-turnless-upload") === nonce) held.input.removeAttribute("data-turnless-upload");
    delete globalThis.__turnlessUpload;
  }
  return { cleared: true };
}

// The debugger is attached only to the already-authorized Turnless tab. The
// chooser path additionally uses Page interception, one guarded trusted click,
// and DOM.describeNode solely to bind the event to the selected input.
export async function uploadWith({ readySite, siteTab, inTab, debuggerApi, chooserClick, closeUncertainTab, onChooser = () => {}, onChooserDispatch = () => {}, onUploadStarted = () => {}, isCancelled = () => false, verifySnapshot = async () => {} }, seat, site, x, y, files, names, expectedTabId, operationId) {
  const checkCancelled = () => { if (isCancelled()) throw new Error("upload_cancelled"); };
  checkCancelled();
  const { tab, entry } = await readySite(seat, site);
  checkCancelled();
  if (expectedTabId !== undefined && tab.id !== expectedTabId) throw new Error("target_changed");
  if (entry.submitPending) throw new Error("submit_pending");
  const nonce = operationId ?? crypto.randomUUID();
  const prepared = await inTab(tab.id, prepareUploadAt, [x, y, nonce, files.length]);
  const needsChooser = prepared.reason === 'chooser_candidate' && chooserClick;
  if (prepared.reason && !needsChooser) throw new Error(prepared.reason);
  checkCancelled();
  const target = { tabId: tab.id };
  let attached = false, started = false, failed = false, uncertain = false, chooserDispatched = false, interceptAttempted = false, pageEnableAttempted = false, chooserListener, chooserEvents, unlisted, world;
  const bounded = async (promise, ms = 8000) => {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("browser_timeout")), ms); })]); }
    finally { clearTimeout(timer); }
  };
  const command = (method, params) => bounded(debuggerApi.sendCommand(target, method, params));
  const resolveInMainFrame = async (backendNodeId) => {
    if (!world) {
      const tree = await command("Page.getFrameTree");
      const frameId = tree?.frameTree?.frame?.id;
      if (typeof frameId !== "string") return null;
      const result = await command("Page.createIsolatedWorld", {frameId, worldName:"turnless-upload"});
      if (!Number.isSafeInteger(result?.executionContextId)) return null;
      world = { frameId, executionContextId: result.executionContextId };
    }
    const resolved = await command("DOM.resolveNode", {backendNodeId, executionContextId:world.executionContextId, objectGroup:"turnless-upload"});
    return resolved.object?.objectId;
  };
  const callOn = async (objectId, fn, args, returnByValue = true) => (await command("Runtime.callFunctionOn", {
    objectId, functionDeclaration:fn.toString(), arguments:[{objectId}, ...args.map(value => ({value}))],
    returnByValue, objectGroup:"turnless-upload",
  })).result;

  try {
    checkCancelled();
    try { await bounded(waitForDebuggerCleanup(tab.id)); } catch { throw new Error("debugger_busy"); }
    checkCancelled();
    const attaching = debuggerApi.attach(target, "1.3");
    try { await bounded(attaching); attached = true; }
    catch { cleanLateDebuggerAttach(debuggerApi, target, attaching); throw new Error("debugger_busy"); }
    const current = await siteTab(seat, site, { expired: true });
    checkCancelled();
    if (!current || current.tab.id !== tab.id || current.tab.url !== tab.url) throw new Error("page_changed");
    if (needsChooser) {
      const events = chooserEvents = [];
      chooserListener = (source, method, params) => { if (source.tabId === tab.id && method === 'Page.fileChooserOpened') events.push(params); };
      debuggerApi.onEvent.addListener(chooserListener);
      pageEnableAttempted = true;
      onChooser();
      try { await bounded(debuggerApi.sendCommand(target, 'Page.enable')); }
      catch (error) { if (error?.message === 'browser_timeout') uncertain = true; throw error; }
      checkCancelled();
      interceptAttempted = true;
      try { await bounded(debuggerApi.sendCommand(target, 'Page.setInterceptFileChooserDialog', {enabled:true})); }
      catch (error) { if (error?.message === 'browser_timeout') uncertain = true; throw error; }
      checkCancelled();
      // A failed guarded click can still have dispatched input. Keep the tab
      // closed on uncertainty rather than let a late chooser escape capture.
      try { await chooserClick(seat, site, x, y, tab.id, () => { chooserDispatched = true; onChooserDispatch(); }); }
      catch (error) { uncertain = chooserDispatched || error?.message === 'click_may_have_landed'; throw error; }
      checkCancelled();
      // Transient user activation can open another chooser after the first one.
      // Keep interception armed until the activation window has elapsed.
      await bounded(new Promise(resolve => setTimeout(resolve, 5500)), 6000);
      checkCancelled();
      if (events.length !== 1 || !Number.isSafeInteger(events[0].backendNodeId)) throw new Error('file_chooser_not_opened');
      if (files.length > 1 && events[0].mode !== 'selectMultiple') throw new Error('file_input_single');
      const doc = await bounded(debuggerApi.sendCommand(target, 'DOM.getDocument', {depth:0}));
      const candidates = await bounded(debuggerApi.sendCommand(target, 'DOM.querySelectorAll', {nodeId:doc.root.nodeId,selector:'input[type="file"]'}));
      if (candidates.nodeIds.length > 512) throw new Error('file_input_unresolved');
      let index = -1;
      for (let i = 0; i < candidates.nodeIds.length; i++) {
        checkCancelled();
        const info = await bounded(debuggerApi.sendCommand(target, 'DOM.describeNode', {nodeId:candidates.nodeIds[i]}));
        if (info.node.backendNodeId === events[0].backendNodeId) { if (index !== -1) throw new Error('target_changed'); index = i; }
      }
      if (index < 0) {
        const { backendNodeId } = events[0];
        const objectId = await resolveInMainFrame(backendNodeId);
        if (!objectId) throw new Error("chooser_input_unsupported");
        unlisted = { objectId, backendNodeId };
        const checked = (await callOn(objectId, checkUnlistedChooserInput, [files.length]))?.value;
        if (checked?.reason) throw new Error(checked.reason);
        if (!checked?.prepared) throw new Error("target_changed");
      } else {
        const bound = await inTab(tab.id, bindChooserInput, [index, nonce, files.length]);
        if (bound.reason) throw new Error(bound.reason);
        const marked = await bounded(debuggerApi.sendCommand(target, 'DOM.querySelectorAll', {nodeId:doc.root.nodeId,selector:`[data-turnless-upload="${nonce}"]`}));
        if (marked.nodeIds.length !== 1) throw new Error('target_changed');
        const info = await bounded(debuggerApi.sendCommand(target, 'DOM.describeNode', {nodeId:marked.nodeIds[0]}));
        if (info.node.backendNodeId !== events[0].backendNodeId) throw new Error('target_changed');
      }
    }
    if (unlisted) {
      const again = await siteTab(seat, site, { expired: true });
      checkCancelled();
      if (!again || again.tab.id !== tab.id || again.tab.url !== tab.url) throw new Error("page_changed");
      await verifySnapshot(tab.id, nonce);
      checkCancelled();
      const verified = await callOn(unlisted.objectId, verifyUnlistedChooserInput, []);
      checkCancelled();
      if (verified?.value !== true || chooserEvents.length !== 1) throw new Error("target_changed");
      started = true;
      onUploadStarted();
      await bounded(debuggerApi.sendCommand(target, "DOM.setFileInputFiles", { backendNodeId: unlisted.backendNodeId, files }), 60000);
      checkCancelled();
      const after = await siteTab(seat, site, { expired: true });
      if (!after || after.tab.id !== tab.id || after.tab.url !== tab.url) throw new Error("upload_may_have_landed");
      const result = (await callOn(unlisted.objectId, finishUnlistedChooserInput, [true]))?.value;
      unlisted = null;
      if (result?.consumed === true) throw new Error("upload_consumed_by_page");
      if (!result || result.reason || !Array.isArray(result.names) || result.names.length !== names.length || result.names.some((name, i) => name !== names[i])) throw new Error("upload_mismatch");
      // This isolated world has no extension messaging; the snapshot
      // stays until it expires or the tab closes.
      return { names: result.names, count: result.names.length, selectionId: nonce };
    }
    const check = await inTab(tab.id, verifyUploadTarget, [nonce]);
    checkCancelled();
    if (check.reason) throw new Error(check.reason);
    let node;
    if (prepared.shadowRootOffset !== undefined) {
      const hit = await bounded(debuggerApi.sendCommand(target, "DOM.getNodeForLocation", prepared.documentPoint)
        .catch(() => { throw new Error("target_changed"); }));
      if (!Number.isSafeInteger(hit?.backendNodeId)) throw new Error("target_changed");
      const hitObject = await resolveInMainFrame(hit.backendNodeId);
      if (!hitObject || hit.frameId !== world.frameId) throw new Error("target_changed");
      const input = await callOn(hitObject, findShadowUploadInput, [nonce, prepared.shadowRootOffset], false);
      if (!input?.objectId || input.subtype !== "node") throw new Error("target_changed");
      node = {objectId:input.objectId};
    } else {
      const doc = await command("DOM.getDocument", {depth:0});
      checkCancelled();
      const found = await command("DOM.querySelectorAll", {nodeId:doc.root.nodeId, selector:`[data-turnless-upload="${nonce}"]`});
      if (found.nodeIds.length !== 1) throw new Error("target_changed");
      node = {nodeId:found.nodeIds[0]};
    }
    checkCancelled();
    const again = await siteTab(seat, site, { expired: true });
    checkCancelled();
    if (!again || again.tab.id !== tab.id || again.tab.url !== tab.url) throw new Error("page_changed");
    const stable = await inTab(tab.id, verifyUploadTarget, [nonce]);
    checkCancelled();
    if (stable.reason) throw new Error(stable.reason);
    // Owner 32377cb accepts the remaining same-user race between this check and Chrome's open: seats are unsandboxed.
    await verifySnapshot(tab.id, nonce);
    checkCancelled();
    if (chooserEvents && chooserEvents.length !== 1) throw new Error('target_changed');
    const observed = await inTab(tab.id, observeUploadSelection, [nonce]);
    if (!observed.observing) throw new Error(observed.reason || 'target_changed');
    checkCancelled();
    started = true;
    onUploadStarted();
    await bounded(debuggerApi.sendCommand(target, "DOM.setFileInputFiles", { ...node, files }), 60000);
    checkCancelled();
    const after = await siteTab(seat, site, { expired: true });
    if (!after || after.tab.id !== tab.id || after.tab.url !== tab.url) throw new Error("upload_may_have_landed");
    const result = await inTab(tab.id, readUploadNames, [nonce]);
    if (result.consumed === true) throw new Error("upload_consumed_by_page");
    if (result.reason || result.names.length !== names.length || result.names.some((name, i) => name !== names[i])) throw new Error("upload_mismatch");
    const watched = await inTab(tab.id, watchUploadSelection, [nonce]);
    if (watched.reason) throw new Error("upload_may_have_landed");
    return { names: result.names, count: result.names.length, selectionId: nonce };
  } catch (error) {
    failed = true;
    if (needsChooser && (error?.message === 'click_may_have_landed' || (chooserDispatched && (error?.message === 'browser_timeout' || error?.message === 'upload_cancelled')))) uncertain = true;
    if (started && error?.message !== "upload_mismatch" && error?.message !== "upload_consumed_by_page" && error?.message !== "upload_may_have_landed") throw new Error("upload_may_have_landed");
    throw error;
  } finally {
    try {
      let cleanupFailed = false;
      if (unlisted) try { await callOn(unlisted.objectId, finishUnlistedChooserInput, [false]); } catch { /* the isolated world goes with the detach */ }
      if (world) try { await command("Runtime.releaseObjectGroup", {objectGroup:"turnless-upload"}); } catch { /* the group goes with the detach */ }
      if (interceptAttempted) try { await bounded(debuggerApi.sendCommand(target, 'Page.setInterceptFileChooserDialog', {enabled:false})); } catch { cleanupFailed = true; }
      if (pageEnableAttempted) try { await bounded(debuggerApi.sendCommand(target, 'Page.disable')); } catch { cleanupFailed = true; }
      if (attached) {
        const detaching = debuggerApi.detach(target);
        try { await bounded(detaching); } catch { trackDebuggerCleanup(target, needsChooser ? detaching : detaching.catch(() => {})); cleanupFailed = true; }
      }
      if (needsChooser && (uncertain || cleanupFailed)) {
        if (!closeUncertainTab) throw new Error('debugger_cleanup_unconfirmed');
        await closeUncertainTab(tab.id);
        throw new Error(started ? 'upload_may_have_landed' : 'upload_tab_closed');
      }
      if (cleanupFailed && (interceptAttempted || started || !failed)) throw new Error(started ? 'upload_may_have_landed' : 'debugger_busy');
    } finally { if (chooserListener) debuggerApi.onEvent.removeListener(chooserListener); await inTab(tab.id, clearUploadTarget, [nonce]).catch(() => {}); }
  }
}
