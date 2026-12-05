// Turnless's own extension for its agent browser. Turnless drives it over a
// local WebSocket; debugger sessions for trusted input and off-screen capture
// attach to one authorized tab and detach when done. The browser keeps one window:
// each seat site is a tab group in it, and any other window (a page's pop-up, a
// target=_blank in a new window) is folded back into it as tabs. It holds every
// tab to its site's origins, reports what it blocked and cancels every download.
// Seats see and act on their own site's tab only: screenshots with private and
// key-like text blacked out, trusted clicks and rich typing, private fills and key capture.
import {
  clickAt,
  clickMappingSnapshot,
  resolvePreparedClick,
  waitForPreparedLayout,
  centerPreparedClick,
  guardPreparedInput,
  guardVerdict,
  trustedMouse,
  trustedRichInput,
  debuggerDetachAge,
  waitForDebuggerCleanup,
  cleanLateDebuggerAttach,
  trackDebuggerCleanup,
  notedDetach,
  prepareRichTyping,
  checkRichTyping,
  discardRichTyping,
  setPickerValue,
  fillHeldField,
  checkListFill,
  discardListFill,
  checkCodeBox,
  discardCodeFill,
  trustedCodeBoxes,
  holdFocusedField,
  focusedFrameIndex,
  selectFocusState,
  frameFocus,
  frameSelfIndex,
  maskRects,
  pageState,
  pressKey,
  checkKeyTarget,
  discardKeyTarget,
  trustedKeyInput,
  readStorage,
  scanKeys,
  scanEnrollment,
  scrollAt,
  checkScrollTarget,
  scrollHeldTarget,
  scrollPageAt,
  discardScrollTarget,
  trustedWheelInput,
  prepareDrag,
  dragFramePoint,
  checkDragTarget,
  guardDragInput,
  checkDragDestination,
  discardDragTarget,
  trustedDragInput,
  prepareSelection,
  prepareAriaSelection,
  checkAriaSelection,
  guardAriaSelection,
  discardAriaSelection,
  checkSelectionTarget,
  checkSelectionResult,
  readInterruptedSelection,
  discardSelection,
  focusHeldSelection,
  setHeldSelection,
  checkSettledSelection,
  guardSelectionInput,
  guardSelectionKeys,
  settle,
  writeStorage,
} from "./page.js";
import {
  allowedUrl,
  blankUrl,
  queueBefore,
  keyedQueues,
  pollKeyScan,
  guardedTrustedClickWith,
  guardedTrustedTypeWith,
  blankPixels,
  buildSessionRules,
  capturesSeatTab,
  chromeCookie,
  pickChallengeFrame,
  resolveDragFrames,
  routeFocusDetail,
  controlFocusDetail,
  sameDragRoute,
  showAllowedFrames,
  pickFocusedFrame,
  runSelectionWith,
  beginInputHoldWith,
  clearInputHoldWith,
  requireInputClearWith,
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
  diagBool,
  diagWindow,
  diagShot,
  matchingScreenshot,
  diagnosticRead,
  diagnosticWindow,
} from "./rules.js";
import { uploadWith, withUploadDeadline, withUploadHold } from "./upload.js";

// Cancellation messages bypass the serialized page queue. Retain early cancels
// briefly in case a request was still waiting to enter that queue.
const cancelledUploads = new Map();
const activeUploads = new Map();
const ongoingUploads = new Set();
const closingUploadTabs = new Map();
function cancelUpload(operationId) {
  if (typeof operationId !== "string" || !/^[0-9a-f-]{36}$/.test(operationId)) return;
  const previous = cancelledUploads.get(operationId);
  if (previous) clearTimeout(previous);
  cancelledUploads.set(operationId, setTimeout(() => { if (!ongoingUploads.has(operationId)) cancelledUploads.delete(operationId); }, 120_000));
}
function finishUpload(operationId) {
  const timer = cancelledUploads.get(operationId);
  if (timer) clearTimeout(timer);
  cancelledUploads.delete(operationId);
}
async function closeUncertainUploadTabOnce(id) {
  let stage = 'query_before';
  try {
    const before = await chrome.tabs.query({});
    const target = before.find(tab => tab.id === id);
    // Closing a window's final tab can end the browser before confirmation.
    if (target && before.filter(tab => tab.windowId === target.windowId).length === 1) {
      stage = 'keep_window';
      await chrome.tabs.create({windowId:target.windowId, url:"about:blank", active:true});
    }
    // Another cleanup path may already have removed this same tab.
    stage = 'remove';
    await chrome.tabs.remove(id).catch(() => {});
    stage = 'query_after';
    const tabs = await chrome.tabs.query({});
    stage = 'still_present';
    if (tabs.some(tab => tab.id === id)) throw new Error('tab_still_open');
  } catch { throw Object.assign(new Error('debugger_cleanup_unconfirmed'), {detail:stage}); }
}
function closeUncertainUploadTab(id) {
  const existing = closingUploadTabs.get(id);
  if (existing) return existing;
  const closing = closeUncertainUploadTabOnce(id).finally(() => closingUploadTabs.delete(id));
  closingUploadTabs.set(id, closing);
  return closing;
}

// Stamped with a hash of the extension's files when Turnless writes them, and sent in
// the hello, so Turnless can tell a worker Chromium kept from an older copy.
const BUILD = "__TURNLESS_EXTENSION_BUILD__";

const STATE_KEY = "turnless.agentBrowser.v2";

/** @typedef {{ seat: string, site: string, title: string, allow: string[], groupId: number, tabIds: number[], popupsAsTabs: number, blocked?: Record<string, number>, submitPending?: boolean, openedAt?: number, linkTabIds?: number[], events?: Array<{ at: number, kind: string, detail?: string }> }} SeatSite */
/** @returns {Promise<{ sites: Record<string, SeatSite>, windowId?: number, refusedPopups?: number, ownerPreviewMoved?: boolean, idlePlaceholder?: number }>} */
async function loadState() {
  const stored = (await chrome.storage.session.get(STATE_KEY))[STATE_KEY];
  return stored && typeof stored === "object" ? stored : { sites: {} };
}
const saveState = (state) => chrome.storage.session.set({ [STATE_KEY]: state });
// Holds survive worker restarts and apply only to the seat and tab concerned.
const keyOf = (seat, site) => `${seat}\n${site}`;
const beginInputHold = (seat, tabId, kind) => beginInputHoldWith(chrome.storage.session, seat, tabId, kind);
const clearInputHold = (seat, tabId) => clearInputHoldWith(chrome.storage.session, seat, tabId);
const requireInputClear = async (seat, site) => {
  if (typeof seat !== "string" || typeof site !== "string") return;
  const tabId = (await loadState()).sites[keyOf(seat, site)]?.tabIds.at(-1);
  if (tabId != null) await requireInputClearWith(chrome.storage.session, seat, tabId);
};

/** A seat site's history for the Browser page: what happened, never page text. */
function addEvent(entry, kind, detail) {
  entry.events ??= [];
  entry.events.push({ at: Date.now(), kind, ...(detail === undefined ? {} : { detail }) });
  if (entry.events.length > 40) entry.events.splice(0, entry.events.length - 40);
}

// One change at a time, so tab events, state writes and commands never interleave.
let queue = Promise.resolve();
const serial = (work) => {
  const next = queue.then(work, work);
  queue = next.catch(() => {});
  return next;
};
// Page steps queue per seat site (#39): one seat's slow step on one site never
// holds another site's steps. Their state writes still go through serial.
const siteQueue = keyedQueues();

async function applyRules(state) {
  const existing = await chrome.declarativeNetRequest.getSessionRules();
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: existing.map((rule) => rule.id),
    addRules: buildSessionRules(Object.values(state.sites)),
  });
}

/** Drops tabs that no longer exist, and the window if it is gone. */
async function prune(state) {
  const live = new Set((await chrome.tabs.query({})).map((tab) => tab.id));
  for (const [key, entry] of Object.entries(state.sites)) {
    entry.tabIds = entry.tabIds.filter((id) => live.has(id));
    if (entry.enrollmentPrivate?.protectedDocs)
      entry.enrollmentPrivate.protectedDocs = entry.enrollmentPrivate.protectedDocs.filter(item => live.has(item.tabId));
    if (entry.tabIds.length === 0) delete state.sites[key];
  }
  if (state.windowId !== undefined)
    await chrome.windows.get(state.windowId).catch(() => delete state.windowId);
}

const ownedTabs = (state) => new Set(Object.values(state.sites).flatMap((entry) => entry.tabIds));
const entryOf = (state, tabId) =>
  Object.values(state.sites).find((entry) => entry.tabIds.includes(tabId));

/**
 * The company's one window: the one already in use, else the one Chromium
 * opened at launch. If every window was closed, recreate the sole window.
 */
async function mainWindow(state) {
  if (state.windowId !== undefined) return state.windowId;
  const normal = await chrome.windows.getAll({ windowTypes: ["normal"] });
  state.windowId = normal[0]?.id;
  if (state.windowId === undefined) {
    state.windowId = (await chrome.windows.create({ focused: false, type: "normal" })).id;
  }
  return state.windowId;
}

/** Owns a tab for a seat site and navigates it, with its allow rules in place first. */
async function ownTab(state, entry, tabId, url, createdAt = Date.now()) {
  if (!entry.tabIds.includes(tabId)) {
    if (state.idlePlaceholder === tabId) delete state.idlePlaceholder;
    entry.tabIds.push(tabId);
    protectEnrollmentTab(entry, tabId, createdAt);
  }
  await saveState(state);
  await applyRules(state);
  if (entry.groupId === -1) {
    entry.groupId = await chrome.tabs.group({
      tabIds: [tabId],
      createProperties: { windowId: state.windowId },
    });
    await chrome.tabGroups.update(entry.groupId, { title: entry.title, color: "blue" });
    await saveState(state);
  } else await chrome.tabs.group({ tabIds: [tabId], groupId: entry.groupId }).catch(() => {});
  if (url) await chrome.tabs.update(tabId, { url }).catch(() => {});
}

/** A pop-up opened blank and then sent somewhere gets a moment to say where. */
async function popupUrl(tab) {
  let url = tab.pendingUrl || tab.url;
  for (let wait = 0; blankUrl(url) && wait < 10; wait++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    const now = await chrome.tabs.get(tab.id).catch(() => undefined);
    if (!now) break;
    url = now.pendingUrl || now.url;
  }
  return url;
}

/**
 * Folds any window other than the company's one back into it. Tabs of a normal
 * window move over. A pop-up window's tab can't move, so its page reopens as a
 * tab beside its opener (the page loses window.opener, so a sign-in pop-up that
 * needs it won't finish) and the pop-up closes. Any other pop-up is refused:
 * closed and counted.
 */
async function foldWindow(state, windowId, createdAt = Date.now()) {
  const main = await mainWindow(state);
  if (windowId === main) return;
  const window = await chrome.windows.get(windowId, { populate: true }).catch(() => undefined);
  if (!window) return;
  for (const tab of window.tabs ?? []) {
    const entry = entryOf(state, tab.id) ?? entryOf(state, tab.openerTabId);
    if (window.type === "normal") {
      await chrome.tabs.move(tab.id, { windowId: main, index: -1 }).catch(() => {});
      if (entry) await ownTab(state, entry, tab.id, undefined, createdAt);
      continue;
    }
    const url = await popupUrl(tab);
    if (!entry || !allowedUrl(url, entry.allow)) {
      state.refusedPopups = (state.refusedPopups ?? 0) + 1;
      continue;
    }
    const opener = entry.tabIds.find((id) => id !== tab.id) ?? entry.tabIds[0];
    entry.tabIds = entry.tabIds.filter((id) => id !== tab.id);
    entry.popupsAsTabs = (entry.popupsAsTabs ?? 0) + 1;
    addEvent(entry, "popup_as_tab");
    const reopened = await chrome.tabs.create({
      windowId: main,
      url: "about:blank",
      active: true,
      ...(opener === undefined ? {} : { openerTabId: opener }),
    });
    await ownTab(state, entry, reopened.id, url, createdAt);
  }
  await chrome.windows.remove(windowId).catch(() => {});
  await saveState(state);
  await applyRules(state);
}

const origin = (url) => {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
};

/**
 * A seat site's current tab (its newest, so a pop-up reopened as a tab is the
 * one acted on). Pending navigations wait briefly, off-site destinations are
 * refused and only a committed allowed origin can be acted on.
 */
async function siteTab(
  seat,
  site,
  { thumbnail = false, capture = false, expired = false, exportOrigin } = {},
) {
  // Pruned here only to read: page steps run beside the shared queue, and its
  // own tab events and commands save the pruned state.
  const state = await loadState();
  await prune(state);
  const entry = state.sites[keyOf(seat, site)];
  if (!entry) throw new Error("site_not_open");
  const tabId = entry.tabIds.at(-1);
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab) throw new Error("site_not_open");
  if (capture) await requireCaptureWindow(chrome.windows, tab.windowId);
  if (thumbnail && !tab.active) return null;
  // A session export reads cookies wherever the tab is, and storage only on its start origin.
  if (exportOrigin !== undefined) {
    const read = exportReadiness(tab, entry.allow, exportOrigin, expired);
    if (read === "timeout")
      throw Object.assign(new Error("browser_timeout"), { detail: "navigation hung" });
    return read === "wait" ? null : { entry, tab, storage: read === "storage" };
  }
  // A pending URL is never proof that its destination has committed.
  const readiness = tabReadiness(tab, entry.allow, expired);
  if (readiness === "offsite") throw new Error("tab_off_site");
  if (readiness === "timeout")
    throw Object.assign(new Error("browser_timeout"), { detail: "navigation hung" });
  if (readiness === "ready") return { entry, tab };
  return null;
}

// Poll in short serialized sections so another seat can act while a page loads.
async function waitForSite(seat, site, capture, pageSerial, exportOrigin) {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const current = await pageSerial(() =>
      siteTab(seat, site, { capture, expired: Date.now() >= deadline, exportOrigin }),
    );
    if (current) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function readySite(seat, site) {
  const current = await siteTab(seat, site);
  if (!current) throw new Error("page_changed");
  return current;
}

/**
 * Gives an open seat site the site's current allow list, which the server sends
 * with every call: a site.put then reaches tabs opened before it. When the new
 * list allows a page or frame origin the old one refused, the site's tabs load
 * again once.
 */
async function refreshAllow({ seat, site, allow }) {
  if (typeof seat !== "string" || typeof site !== "string" || !Array.isArray(allow)) return;
  const state = await loadState();
  const entry = state.sites[keyOf(seat, site)];
  if (!entry || JSON.stringify(entry.allow) === JSON.stringify(allow)) return;
  const before = entry.allow;
  const nowAllowed = (url) => !allowedUrl(url, before) && allowedUrl(url, allow);
  const unblocked = Object.keys(entry.blocked ?? {}).some((refused) => nowAllowed(`${refused}/`));
  entry.allow = allow;
  await saveState(state);
  await applyRules(state);
  for (const tabId of entry.tabIds) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (tab && (unblocked || nowAllowed(tab.url))) await chrome.tabs.reload(tabId).catch(() => {});
  }
}

// Page steps write through the shared queue so writes from other sites and tab
// events are never lost. Never call it from work already on that queue.
function updateEntry(seat, site, change) {
  return serial(async () => {
    const state = await loadState();
    const entry = state.sites[keyOf(seat, site)];
    if (!entry) return;
    change(entry);
    await saveState(state);
  });
}

/** page_unavailable with a detail made only of fixed words and counts, never page text. */
const unavailable = (detail) => Object.assign(new Error("page_unavailable"), { detail });

/** Chrome's refusal to inject, as a fixed word: its message can carry the page's URL. */
function injectRefusal(error) {
  const message = String(error?.message ?? "");
  if (/cannot access|permission/i.test(message)) return "no_access";
  if (/error page/i.test(message)) return "error_page";
  if (/no frame|frame with id/i.test(message)) return "no_frame";
  if (/no tab/i.test(message)) return "no_tab";
  if (/removed|closed|navigat|unload|discard/i.test(message)) return "page_gone";
  return "other";
}

// One step a page can stall (a script that never comes back, a capture that never
// arrives) is given up after this, so it fails on its own and frees the queue
// for every later call. Page commands allow 90 s for navigation and a retake.
const STEP_MS = 8_000;
/** `work`, or browser_timeout naming `step` (a fixed phrase, never page text) once its deadline expires. */
function within(step, work, timeoutMs = STEP_MS) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error("browser_timeout"), { detail: `${step} hung` })),
      timeoutMs,
    );
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Runs one page.js function in the tab's top frame (or `frameId`); a page error never carries page text. */
async function inTab(tabId, func, args = [], frameId = 0, timeoutMs = STEP_MS) {
  let results;
  try {
    results = await within(
      // The function name is ours, never page text: the refusal says which step stalled (#39).
      func === maskRects ? "mask walk" : `page step ${/^[A-Za-z]{1,40}$/.test(func.name) ? func.name : "?"}`,
      chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        world: "ISOLATED",
        func,
        args,
      }),
      timeoutMs,
    );
  } catch (error) {
    if (error?.message === "browser_timeout") throw error;
    throw unavailable(`inject refused: ${injectRefusal(error)}`);
  }
  const result = results?.[0]?.result;
  // Chrome hands back no result when the function threw, or for a frame that went away.
  if (!result || typeof result !== "object")
    throw unavailable(
      `${func.name} returned ${result === null ? "null" : typeof result}, ${results?.length ?? 0} frame results`,
    );
  if (result.failed) {
    const { phase, error, ...counts } = result.failed;
    const word = (value) => (/^[A-Za-z]{1,40}$/.test(String(value)) ? value : "other");
    const walked = Object.entries(counts)
      .map(([name, count]) => `${name} ${Number(count)}`)
      .join(", ");
    throw unavailable(`${func.name}: ${word(phase)}, ${word(error)}; walked ${walked}`);
  }
  return result;
}

/**
 * The seat tab's visible page with private and key-like text blacked out. The
 * mask is measured before and after the capture; if the tab changed, or either
 * walk failed, this throws and nothing is returned.
 */
// Chrome refuses more than two captures a second, so back-to-back screenshots
// (one site, then another) wait out the gap instead of failing.
const CAPTURE_GAP_MS = 600;
let lastCaptureAt = 0;
// A screenshot waits this long at most for its page to paint and its DOM and
// requests to stay quiet for SETTLE_QUIET_MS, inside STEP_MS's budget, and BLANK_RETRY_MS more
// before its one retake of a flat image.
const SETTLE_MS = 6_000;
const SETTLE_QUIET_MS = 800;
const BLANK_RETRY_MS = 1_500;

const sampleWindow = tab => diagnosticWindow(chrome, tab, debuggerDetachAge);
async function diagnosticTab(tabId) {
  const t = await diagnosticRead(() => chrome.tabs.get(tabId));
  return t ? {active:diagBool(t.active), windowId:t.windowId} : null;
}

/**
 * The top frame's mask walk, plus a walk inside each top-level child frame on an
 * origin the site allows, so such a frame shows with its own secrets masked.
 * A child walk that fails or can't be matched leaves that frame black whole.
 */
async function maskWithFrames(tabId, allow) {
  const top = await inTab(tabId, maskRects, [allow]);
  if (!top.openFrames?.length) return { ...top, shownFrames: [] };
  const frames = (await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null)) ?? [];
  const kids = frames.filter((frame) => frame.parentFrameId === 0 && allowedUrl(frame.url, allow)).slice(0, 8);
  const children = await Promise.all(
    kids.map(async (frame) => ({
      frame,
      walk: await inTab(tabId, maskRects, [allow], frame.frameId).catch(() => null),
    })),
  );
  return showAllowedFrames(top, children, allow);
}

/**
 * Where the focused field is (#39): the top frame, or the one top-level child
 * frame on an allowed origin that holds focus. Anything else is refused, never
 * the top frame in its place.
 */
/** Deps for resolveDragFrames: the point probe, the frame list and each frame's own index (#31). */
function frameRouteDeps() {
  return { inTab, dragFramePoint, pickChallengeFrame, frameSelfIndex, getAllFrames: (tabId) => chrome.webNavigation.getAllFrames({ tabId }).catch(() => []) };
}

async function focusTarget(tab, allow) {
  const top = await inTab(tab.id, focusedFrameIndex);
  if (!top.inFrame) return { frameId: 0, origin: origin(tab.url) };
  const frames = (await chrome.webNavigation.getAllFrames({ tabId: tab.id }).catch(() => null)) ?? [];
  const kids = frames.filter((frame) => frame.parentFrameId === 0 && allowedUrl(frame.url, allow)).slice(0, 8);
  const children = await Promise.all(
    kids.map(async (frame) => ({ frame, probe: await inTab(tab.id, frameFocus, [], frame.frameId).catch(() => null) })),
  );
  const target = pickFocusedFrame(top, children, allow);
  if (!target) throw new Error("inside_frame");
  return target;
}

function offScreenFailure(step, error) {
  const timeout = `${step} hung`;
  const detail = error?.detail === timeout ? timeout : `${step} failed`;
  return Object.assign(new Error("window_not_on_screen"), { detail });
}

/** Capture the tab's compositor surface without asking the window server for a frame. */
async function captureOffScreen(tabId) {
  const target = { tabId };
  const debuggerApi = chrome.debugger;
  const runStep = (step, work, timeout) =>
    within(step, Promise.resolve().then(work), timeout).catch((error) => {
      throw offScreenFailure(step, error);
    });
  await runStep("debugger cleanup", () => waitForDebuggerCleanup(tabId));
  const attaching = Promise.resolve().then(() => debuggerApi.attach(target, "1.3"));
  try {
    await runStep("screenshot debugger attach", () => attaching);
  } catch (error) {
    cleanLateDebuggerAttach(debuggerApi, target, attaching);
    throw error;
  }
  try {
    const result = await runStep("off-screen screenshot capture", () =>
      debuggerApi.sendCommand(target, "Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
      }),
    );
    if (typeof result?.data !== "string" || !result.data) {
      throw offScreenFailure("off-screen screenshot data");
    }
    return `data:image/png;base64,${result.data}`;
  } finally {
    const detaching = Promise.resolve().then(() => notedDetach(debuggerApi, target));
    // Prevent a late detach from racing the next trusted input. An API
    // rejection has settled the request, so it must not block future attaches.
    trackDebuggerCleanup(target, detaching.catch(() => {}));
    await runStep("screenshot debugger detach", () => detaching, 2_000);
  }
}

async function maskedCapture(entry, tab, checkBlank = false, offScreen = false) {
  const startedAt = Date.now();
  const documentBefore = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 }).catch(() => null);
  const before = await maskWithFrames(tab.id, entry.allow);
  const shown = await chrome.tabs.get(tab.id).catch(() => undefined);
  if (!capturesSeatTab(shown, tab.id, entry.allow)) throw new Error("page_changed");
  if (!offScreen) {
    const gap = lastCaptureAt + CAPTURE_GAP_MS - Date.now();
    if (gap > 0) await new Promise((resolve) => setTimeout(resolve, gap));
  }
  await requireCaptureWindow(chrome.windows, tab.windowId);
  if (!offScreen) lastCaptureAt = Date.now();
  if (offScreen && !documentBefore?.documentId) throw new Error("page_changed");
  const shot = offScreen
    ? await captureOffScreen(tab.id)
    : await within("screenshot capture", chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" }));
  const after = await maskWithFrames(tab.id, entry.allow);
  const documentAfter = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 }).catch(() => null);
  // Refuse if the seat's tab or document changed during either kind of capture.
  const check = await chrome.tabs.get(tab.id).catch(() => undefined);
  if (!capturesSeatTab(check, tab.id, entry.allow) || origin(check.url) !== after.origin || after.origin !== before.origin || (documentBefore?.documentId && documentAfter?.documentId && documentBefore.documentId !== documentAfter.documentId))
    throw new Error("page_changed");
  if (offScreen && (
    !documentAfter?.documentId || before.width !== after.width ||
    before.height !== after.height || before.dpr !== after.dpr
  )) throw new Error("page_changed");
  const image = await fetch(shot)
    .then((response) => response.blob())
    .then((blob) => createImageBitmap(blob))
    .catch((error) => {
      if (offScreen) throw offScreenFailure("off-screen screenshot decode");
      throw error;
    });
  // Reject a surface of a different size rather than scaling its private
  // fields into positions the CSS-pixel mask walks did not measure.
  if (offScreen && (
    !(after.dpr > 0) ||
    Math.abs(image.width / after.dpr - after.width) > 1 ||
    Math.abs(image.height / after.dpr - after.height) > 1
  )) throw new Error("page_changed");
  const canvas = new OffscreenCanvas(after.width, after.height);
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0, after.width, after.height);
  const blank =
    checkBlank && blankPixels(context.getImageData(0, 0, canvas.width, canvas.height).data);
  context.fillStyle = "#000";
  const enrollmentPrivate = maskEnrollment(entry, context, after.width, after.height, tab.id, documentAfter?.documentId, startedAt);
  // A child frame shown on one walk must be the same document in the same place on both.
  const placed = (walk) => JSON.stringify(walk.shownFrames.map(({ frameId, documentId, content }) => [frameId, documentId, content]));
  const unsure = placed(before) !== placed(after) ? [...before.shownFrames, ...after.shownFrames].map((frame) => frame.box) : [];
  for (const [x, y, width, height] of [...before.rects, ...after.rects, ...unsure])
    context.fillRect(x, y, width, height);
  return { canvas, masked: enrollmentPrivate || before.rects.length + after.rects.length > 0, after, blank, capturedUrl: check.url, enrollmentPrivate };
}

async function base64(canvas, options) {
  const bytes = new Uint8Array(await (await canvas.convertToBlob(options)).arrayBuffer());
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

/**
 * How far the seat tab's page got, for a seat to tell a page still booting from
 * one that is stuck: the page's own counts (see pageState), whether it was still
 * changing, its frames by origin and how many failed, and how many cookies the
 * tab's URL sends. Names and counts only.
 */
async function bootState(tab, settled) {
  const state = await inTab(tab.id, pageState).catch(() => null);
  const frames = {};
  let failedFrames = 0;
  for (const frame of (await chrome.webNavigation
    .getAllFrames({ tabId: tab.id })
    .catch(() => null)) ?? []) {
    if (frame.frameId === 0) continue;
    if (frame.errorOccurred) failedFrames += 1;
    const at = origin(frame.url) || "other";
    if (frames[at] === undefined && Object.keys(frames).length >= 24) continue;
    frames[at] = (frames[at] ?? 0) + 1;
  }
  const cookies = (await chrome.cookies.getAll({ url: tab.url }).catch(() => [])).length;
  const requests = traffic.get(tab.id);
  return {
    ...(state ?? {}),
    ...(settled ? { settled: settled.painted, quietMs: settled.quietMs } : {}),
    requests: requests?.origins ?? {},
    openRequests: openRequests(tab.id),
    frames,
    failedFrames,
    cookies,
  };
}

// Each tab's requests since its page last loaded, watched (never changed) so a
// screenshot can wait for a booting app's requests to finish and say how they went.
/** @type {Map<number, { pending: Map<string, number>, lastAt: number, origins: Record<string, { requests: number, failed: number }> }>} */
const traffic = new Map();
// A request open this long is a stream or a long poll, not a boot still under way.
const LONG_REQUEST_MS = 5_000;
const trafficOf = (tabId) => {
  let entry = traffic.get(tabId);
  if (!entry) traffic.set(tabId, (entry = { pending: new Map(), lastAt: Date.now(), origins: {} }));
  return entry;
};
const watched = { urls: ["http://*/*", "https://*/*"] };
chrome.webRequest.onBeforeRequest.addListener((details) => {
  if (details.tabId < 0 || details.type === "websocket") return;
  if (details.type === "main_frame") traffic.delete(details.tabId);
  const entry = trafficOf(details.tabId);
  entry.pending.set(details.requestId, Date.now());
  entry.lastAt = Date.now();
  const at = origin(details.url);
  if (!at || (entry.origins[at] === undefined && Object.keys(entry.origins).length >= 24)) return;
  entry.origins[at] ??= { requests: 0, failed: 0 };
  entry.origins[at].requests += 1;
}, watched);
const requestEnded = (failed) => (details) => {
  const entry = traffic.get(details.tabId);
  if (!entry?.pending.delete(details.requestId)) return;
  entry.lastAt = Date.now();
  const counts = entry.origins[origin(details.url)];
  if (counts && (failed || details.statusCode >= 400)) counts.failed += 1;
};
chrome.webRequest.onCompleted.addListener(requestEnded(false), watched);
chrome.webRequest.onErrorOccurred.addListener(requestEnded(true), watched);
chrome.tabs.onRemoved.addListener((tabId) => {
  traffic.delete(tabId);
  if (current?.readyState === WebSocket.OPEN) current.send(JSON.stringify({event:"upload_tab_closed", tabId}));
});

/** The tab's requests still open, not counting streams and long polls. */
const openRequests = (tabId, now = Date.now()) =>
  [...(traffic.get(tabId)?.pending.values() ?? [])].filter((at) => now - at < LONG_REQUEST_MS)
    .length;

/**
 * Waits, at most SETTLE_MS, for the seat tab to paint, its DOM to stay unchanged
 * and its requests to finish, each for SETTLE_QUIET_MS: a dashboard's loading
 * mark sits unchanged while its data requests are open, so the DOM alone can't tell.
 */
async function settleTab(tabId) {
  const deadline = Date.now() + SETTLE_MS;
  for (;;) {
    const settled = await inTab(tabId, settle, [
      Math.max(0, deadline - Date.now()),
      SETTLE_QUIET_MS,
    ]).catch(() => null);
    if (!settled?.painted) return settled;
    const domQuietSince = Date.now() - settled.quietMs;
    for (;;) {
      const now = Date.now();
      const lastAt = traffic.get(tabId)?.lastAt ?? 0;
      if (openRequests(tabId, now) === 0 && now - lastAt >= SETTLE_QUIET_MS) {
        // No request ended while the DOM sat unchanged: the page is done. Otherwise
        // what the last requests brought may still be drawing, so watch the DOM again.
        if (lastAt <= domQuietSince) return settled;
        break;
      }
      if (now >= deadline) return { ...settled, painted: false };
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/** Whether the tab's top page finishes loading within `ms`. */
function topFrameLoaded(tabId, ms) {
  return new Promise((resolve) => {
    const finish = (loaded) => {
      clearTimeout(timer);
      chrome.webNavigation.onCompleted.removeListener(completed);
      resolve(loaded);
    };
    const completed = (details) => {
      if (details.tabId === tabId && details.frameId === 0) finish(true);
    };
    const timer = setTimeout(() => finish(false), ms);
    chrome.webNavigation.onCompleted.addListener(completed);
  });
}

// Validate the seat, origin, submission gate and target before and after debugger attachment.
async function guardedTrustedClick(seat, site, x, y, button, keyboard = false, mappingObserver = {}) {
  // A plain click never leaves a native file dialog open (#40).
  const blockingMouse = (api, id, point, mouseButton, timeout, onDispatch) => trustedMouse(api, id, point, mouseButton, timeout, onDispatch, {blockChooser:true});
  return guardedTrustedClickWith({readySite, siteTab, inTab, updateEntry, chrome, clickAt, resolvePreparedClick, waitForPreparedLayout, centerPreparedClick, guardPreparedInput, guardVerdict, trustedMouse:blockingMouse, pickChallengeFrame, frameSelfIndex, ...mappingObserver}, seat, site, x, y, button, keyboard);
}

const handlers = {
  ping: async () => "pong",
  // Closing every window ends Chromium the normal way, which writes the cookie
  // store to disk; a TERM skips that and loses cookies from the last 30 s.
  quit: async () => {
    for (const window of await chrome.windows.getAll())
      await chrome.windows.remove(window.id).catch(() => {});
    return "closing";
  },
  quitIfIdle: () =>
    serial(async () => {
      const state = await loadState();
      const tabs = await chrome.tabs.query({});
      // Only the blank tab we created to keep the window alive is disposable.
      // A tab outside the seat registry may belong to the person at the browser.
      if (tabs.length > 0) {
        const [tab] = tabs;
        if (tabs.length !== 1 || tab.id !== state.idlePlaceholder ||
            tab.url !== "about:blank" || !blankUrl(tab.pendingUrl) ||
            ownedTabs(state).has(tab.id))
          return false;
        // Remove just that tab. A new tab or window must prevent process shutdown.
        await chrome.tabs.remove(tab.id);
      }
      // macOS Chromium can keep running without windows. Only acknowledge a
      // windowless browser after checking actual Chrome state.
      const windows = await chrome.windows.getAll({
        windowTypes: ["normal", "popup", "panel", "app", "devtools"],
      });
      return windows.length === 0 && (await chrome.tabs.query({})).length === 0
        ? "windowless"
        : false;
    }),
  snapshotOwnerTabs: ({ seat, site }) =>
    serial(async () => {
      const state = await loadState();
      await prune(state);
      const selected = state.sites[keyOf(seat, site)];
      if (!selected) throw new Error("site_not_open");
      const tabs = new Map((await chrome.tabs.query({})).map((tab) => [tab.id, tab]));
      return Object.values(state.sites).map((entry) => ({
        seat: entry.seat,
        site: entry.site,
        title: entry.title,
        allow: entry.allow,
        urls: entry.tabIds.map((id) => {
          const url = tabs.get(id)?.url;
          if (!url || !allowedUrl(url, entry.allow)) throw new Error("tab_address_unavailable");
          const parsed = new URL(url);
          if (parsed.username || parsed.password) throw new Error("tab_address_unavailable");
          return url;
        }),
      }));
    }),
  restoreOwnerTabs: ({ sites }) =>
    serial(async () => {
      const state = await loadState();
      await prune(state);
      const windowId = await mainWindow(state);
      for (const { seat, site, title, allow, urls } of sites) {
        const key = keyOf(seat, site);
        const entry = (state.sites[key] ??= {
          seat,
          site,
          title,
          allow,
          groupId: -1,
          tabIds: [],
          popupsAsTabs: 0,
          openedAt: Date.now(),
          events: [],
        });
        for (const url of urls.slice(entry.tabIds.length)) {
          if (!allowedUrl(url, allow)) throw new Error("tab_address_unavailable");
          const tab =
            (await chrome.tabs.query({ windowId })).find(
              (candidate) =>
                !ownedTabs(state).has(candidate.id) &&
                blankUrl(candidate.url) &&
                blankUrl(candidate.pendingUrl),
            ) ?? (await chrome.tabs.create({ windowId, url: "about:blank", active: false }));
          // Install the seat's rules before the restored address starts loading.
          await ownTab(state, entry, tab.id);
          await chrome.tabs.update(tab.id, { url });
        }
      }
      return {};
    }),
  open: ({ seat, site, title, url, allow }) =>
    serial(async () => {
      await requireInputClear(seat, site);
      if (!allowedUrl(url, allow)) throw new Error("start_url_not_allowed");
      const state = await loadState();
      await prune(state);
      const key = keyOf(seat, site);
      const current = state.sites[key];
      const windowId = await mainWindow(state);
      if (current) {
        await saveState(state);
        return { windowId, tabId: current.tabIds[0], reused: true };
      }
      // The launch tab, while it is still blank and nobody's, becomes the first site's tab.
      const owned = ownedTabs(state);
      const tab =
        (await chrome.tabs.query({ windowId })).find(
          (candidate) =>
            !owned.has(candidate.id) && blankUrl(candidate.url) && blankUrl(candidate.pendingUrl),
        ) ?? (await chrome.tabs.create({ windowId, url: "about:blank", active: true }));
      const entry = {
        seat,
        site,
        title,
        allow,
        groupId: -1,
        tabIds: [],
        popupsAsTabs: 0,
        openedAt: Date.now(),
        events: [],
      };
      state.sites[key] = entry;
      await ownTab(state, entry, tab.id, url);
      await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
      return { windowId, tabId: tab.id, reused: false };
    }),
  close: ({ seat, site }) =>
    serial(async () => {
      const state = await loadState();
      await prune(state);
      const key = keyOf(seat, site);
      const entry = state.sites[key];
      if (!entry) return { closedTabs: 0 };
      delete state.sites[key];
      await saveState(state);
      await applyRules(state);
      // Closing a window's last tab closes the window, so the window keeps a blank tab.
      if (state.windowId !== undefined) {
        const closing = new Set(entry.tabIds);
        const left = (await chrome.tabs.query({ windowId: state.windowId })).filter(
          (tab) => !closing.has(tab.id),
        );
        if (left.length === 0) {
          const placeholder = await chrome.tabs.create({
            windowId: state.windowId,
            url: "about:blank",
            active: true,
          });
          state.idlePlaceholder = placeholder.id;
          await saveState(state);
        }
      }
      await chrome.tabs.remove(entry.tabIds).catch(() => {});
      return { closedTabs: entry.tabIds.length };
    }),
  // Only the owner's Preview action moves the tab to a window on the current Space.
  moveOwnerPreview: ({ seat, site }) =>
    serial(async () => {
      await requireInputClear(seat, site);
      const state = await loadState();
      await prune(state);
      const entry = state.sites[keyOf(seat, site)];
      if (!entry) throw new Error("site_not_open");
      const moved = await movePreviewToNewWindow(chrome, state, entry.tabIds.at(-1));
      await saveState(state);
      await applyRules(state);
      return moved;
    }),
  // Seat, site, tab count and origins only; never page text or titles.
  list: ({ seat }) =>
    serial(async () => {
      const state = await loadState();
      await prune(state);
      await saveState(state);
      const tabs = new Map((await chrome.tabs.query({})).map((tab) => [tab.id, tab]));
      return Object.values(state.sites)
        .filter((entry) => seat === undefined || entry.seat === seat)
        .map((entry) => ({
          seat: entry.seat,
          site: entry.site,
          windowId: state.windowId,
          tabs: entry.tabIds.length,
          origins: [
            ...new Set(
              entry.tabIds
                .map((id) => origin(tabs.get(id)?.url ?? tabs.get(id)?.pendingUrl ?? ""))
                .filter(Boolean),
            ),
          ],
          popupsAsTabs: entry.popupsAsTabs ?? 0,
          blocked: entry.blocked ?? {},
        }));
    }),
  // How many windows the company's browser has; the checks hold this at one.
  windows: () =>
    serial(async () => ({
      windows: (await chrome.windows.getAll({ windowTypes: ["normal", "popup"] })).length,
      refusedPopups: (await loadState()).refusedPopups ?? 0,
    })),
  // A seat site's screenshot, CSS-pixel sized so its points are click points.
  screenshot: ({ seat, site, offScreen = false }, pageSerial) =>
    pageSerial(async () => {
      // Every seat's tab shares one window: bringing a tab to the front and
      // capturing it stays one at a time across sites.
      const { entry, tab, after, diagnostic, shot, settled } = await pageSerial.shared(async () => {
        const { entry, tab } = await readySite(seat, site);
        const beforeTab = await diagnosticTab(tab.id);
        const beforeWindow = await sampleWindow(tab);
        const beforeFocused = await diagnosticRead(() => chrome.windows.getLastFocused());
        // A minimized window cannot produce frames; never change its state or focus.
        await requireCaptureWindow(chrome.windows, tab.windowId);
        await chrome.tabs.update(tab.id, { active: true });
        // A tab just brought to the front, or a page still booting, can capture
        // as one flat colour: wait for it to paint, and take one more if it hasn't.
        // The compositor capture requests a frame directly. No paint callback
        // will wake a page waiting for the window server to show it.
        const settled = offScreen ? null : await settleTab(tab.id);
        let shot = await maskedCapture(entry, tab, true, offScreen);
        if (shot.blank) {
          await new Promise((resolve) => setTimeout(resolve, BLANK_RETRY_MS));
          shot = await maskedCapture(entry, tab, true, offScreen);
        }
        const { after } = shot;
        const afterTab = await diagnosticTab(tab.id);
        const afterWindow = await sampleWindow(tab);
        const afterFocused = await diagnosticRead(() => chrome.windows.getLastFocused());
        const activation = { tabChanged: beforeTab?.active === null || afterTab?.active === null || !beforeTab || !afterTab ? null : beforeTab.active !== afterTab.active, windowChanged: beforeFocused?.id == null || afterFocused?.id == null ? null : beforeFocused.id !== afterFocused.id, focusChanged: beforeWindow.focused === null || afterWindow.focused === null ? null : beforeWindow.focused !== afterWindow.focused };
        const diagnostic = diagShot({viewport:{inner:[after.width,after.height],outer:after.outer,dpr:after.dpr}, window:afterWindow, activation});
        return { entry, tab, after, diagnostic, shot, settled };
      });
      const { canvas, masked, blank, capturedUrl, enrollmentPrivate } = shot;
      // The seat has looked since its last submit, so it may submit again.
      await updateEntry(seat, site, (current) => { delete current.submitPending; current.lastScreenshot = { width: after.width, height: after.height, tabId: tab.id, diagnostic }; });
      return {
        data: await base64(canvas, { type: "image/png" }),
        width: after.width,
        height: after.height,
        origin: after.origin,
        url: entry.linkTabIds?.includes(tab.id) || enrollmentPrivate ? after.origin : (() => {
          const parsed = new URL(capturedUrl);
          return parsed.origin + parsed.pathname;
        })(),
        masked,
        blank,
        walked: after.walked,
        blocked: entry.blocked ?? {},
        page: await bootState(tab, settled),
      };
    }),
  // Every seat site with its tabs' origin and path (no query, fragment or title),
  // which tab the window shows, and its history.
  tabs: () =>
    serial(async () => {
      const state = await loadState();
      await prune(state);
      await saveState(state);
      const tabs = new Map((await chrome.tabs.query({})).map((tab) => [tab.id, tab]));
      return Object.values(state.sites).map((entry) => ({
        seat: entry.seat,
        site: entry.site,
        openedAt: entry.openedAt ?? null,
        tabs: entry.tabIds.map((id) => ({
          tabId: id,
          ...(tabPlace(tabs.get(id)?.url || tabs.get(id)?.pendingUrl || "") ?? {
            origin: null,
            path: null,
          }),
          ...(entry.linkTabIds?.includes(id) ? { path: null } : {}),
          active: tabs.get(id)?.active === true,
        })),
        popupsAsTabs: entry.popupsAsTabs ?? 0,
        blocked: entry.blocked ?? {},
        events: entry.events ?? [],
      }));
    }),
  // A small masked picture of a seat site's tab for the Browser page, only while
  // the window already shows it: the page never switches tabs under a seat.
  thumbnail: ({ seat, site, width }) =>
    serial(async () => {
      await requireInputClear(seat, site);
      const current = await siteTab(seat, site, { thumbnail: true });
      if (!current) return { shown: false };
      const { entry, tab } = current;
      await requireCaptureWindow(chrome.windows, tab.windowId);
      const { canvas, after } = await maskedCapture(entry, tab);
      const scale = Math.min(1, Math.max(80, Math.min(Number(width) || 320, 1280)) / after.width);
      const small = new OffscreenCanvas(
        Math.max(1, Math.round(after.width * scale)),
        Math.max(1, Math.round(after.height * scale)),
      );
      small.getContext("2d").drawImage(canvas, 0, 0, small.width, small.height);
      return {
        shown: true,
        data: await base64(small, { type: "image/jpeg", quality: 0.7 }),
        width: small.width,
        height: small.height,
      };
    }),
  click: ({ seat, site, x, y, button }, pageSerial) =>
    pageSerial(async () => {
      const mapping = {screen: [null, null], inner: [null, null], dpr: null, visual: [null, null, null], zoom: null, requested: [x, y], dispatched: null, hit: null};
      let candidate = null;
      let screenshotDiagnostic = null, prepareWindow = null;
      try {
        const {entry, tab} = await readySite(seat, site);
        const screenshot = matchingScreenshot(entry, tab);
        if (screenshot) { mapping.screen = [screenshot.width, screenshot.height]; screenshotDiagnostic = diagShot(screenshot.diagnostic); }
        prepareWindow = await sampleWindow(tab);
        mapping.zoom = await chrome.tabs.getZoom(tab.id).catch(() => null);
        // The mapping is best-effort, but a page step that ran out of time stops the click (#39):
        // swallowing it started fresh 8 s steps and held the site for 21.8 s.
        const mappingSnapshot = (tabId, args) => inTab(tabId, clickMappingSnapshot, args).catch((error) => {
          if (error?.message === "browser_timeout") throw error;
          return null;
        });
        const snapshot = await mappingSnapshot(tab.id, []);
        if (snapshot) Object.assign(mapping, {inner:snapshot.inner, dpr:snapshot.dpr, visual:snapshot.visual});
        const observeDispatch = async (tabId, px, py) => {
          const snapshot = await mappingSnapshot(tabId, [px, py]);
          candidate = snapshot?.hit || null;
          if (snapshot) Object.assign(mapping, {inner:snapshot.inner, dpr:snapshot.dpr, visual:snapshot.visual});
          if (mapping.dispatched) mapping.hit = candidate;
        };
        const markDispatch = (px, py) => { mapping.dispatched = [px, py]; mapping.hit = candidate; };
        const recordSyntheticHit = hit => { mapping.hit = hit || null; };
        const recordActualHit = results => { mapping.hit = results.map(result => result?.hit).filter(Boolean).at(-1) || null; mapping.clickObserved = results.some(result => result?.clickObserved === true); };
        const result = await guardedTrustedClick(seat, site, x, y, button, false, {observeDispatch, markDispatch, recordActualHit, recordSyntheticHit});
        return {...result, mapping};
      } catch (error) {
        error.mapping = mapping;
        if (error?.message === "viewport_changed") error.detail = `${error.detail ?? ""} diagnostic=${JSON.stringify({screenshot:screenshotDiagnostic, prepareWindow:diagWindow(prepareWindow)})}`;
        const reasons = new Set(["target_detached", "target_replaced", "key_target_changed", "target_geometry_invalid", "target_shrank", "target_offscreen", "target_covered", "layout_unstable", "guard_unarmed", "target_button_unsupported", "click_may_have_landed"]);
        const reason = reasons.has(error?.message) ? error.message : undefined;
        if (reason) {
          const cover = reason === "target_covered" && /^(a|button|div|input|label|span|svg|iframe|other)(:(button|radio|tab|option|menuitem|link))?$/.test(error.detail ?? "") ? `:${error.detail}` : "";
          await updateEntry(seat, site, entry => addEvent(entry, "click_refused", `${reason}${cover}`)).catch(() => {});
        }
        throw error;
      }
    }),
  upload: ({ seat, site, x, y, files, names, operationId, tabId }, pageSerial) =>
    pageSerial(async () => {
      if (typeof operationId !== "string" || !/^[0-9a-f-]{36}$/.test(operationId)) throw new Error("upload_cancelled");
      if (!Number.isSafeInteger(tabId) || tabId < 0) throw new Error("target_changed");
      const current = await readySite(seat, site);
      if (current.tab.id !== tabId) throw new Error("target_changed");
      return withUploadHold(() => beginInputHold(seat, tabId, "upload"), () => clearInputHold(seat, tabId), async () => {
      if (cancelledUploads.has(operationId) || Date.now() >= pageSerial.deadline) {
        throw new Error("upload_cancelled");
      }
      const chooserClick = (seat, site, x, y, attachedTab, onChooserDispatch) => guardedTrustedClickWith({readySite, siteTab, inTab, updateEntry, chrome, clickAt, resolvePreparedClick, waitForPreparedLayout, centerPreparedClick, guardPreparedInput, guardVerdict, pickChallengeFrame, frameSelfIndex,
        trustedMouse: (api, id, point, button, timeout, onDispatch) => {
          if (id !== attachedTab) throw new Error('target_changed');
          const check = () => { if (cancelledUploads.has(operationId)) throw new Error('upload_cancelled'); };
          const shared = {attach:async()=>{}, detach:async()=>{}, sendCommand:(...args)=>{check();return api.sendCommand(...args);}};
          return trustedMouse(shared, id, async()=>{const selected=await point();check();return selected;}, button, timeout, (...args)=>{check();onChooserDispatch();onDispatch?.(...args);});
        }}, seat, site, x, y, 'left');
      let activate; const chooserActive = new Promise(resolve => { activate = resolve; });
      let started = false;
      const onChooser = () => { activate(); };
      const onChooserDispatch = () => { activeUploads.set(operationId, tabId); };
      ongoingUploads.add(operationId);
      const operation = uploadWith({ readySite, siteTab, inTab, debuggerApi: chrome.debugger, chooserClick, closeUncertainTab:closeUncertainUploadTab, onChooser, onChooserDispatch, onUploadStarted:() => { started = true; }, isCancelled: () => cancelledUploads.has(operationId), verifySnapshot }, seat, site, x, y, files, names, tabId, operationId).finally(() => { ongoingUploads.delete(operationId); activeUploads.delete(operationId); finishUpload(operationId); });
      return withUploadDeadline(operation, () => cancelUpload(operationId), () => closeUncertainUploadTab(tabId), 45_000, chooserActive, () => started);
      });

    }),
  select: ({ seat, site, x, y, option }, pageSerial) =>
    pageSerial(async () => {
      // On macOS the native select popup is an AppKit menu that trusted keys cannot drive: set it closed (#39).
      const setClosed = (await Promise.resolve().then(() => chrome.runtime.getPlatformInfo()).catch(() => null))?.os === "mac";
      const deps = {readySite, inTab, chrome, beginInputHold:(kind, tabId) => beginInputHold(seat, tabId, kind), clearInputHold:tabId => clearInputHold(seat, tabId), prepareSelection, checkSelectionTarget, checkSelectionResult, readInterruptedSelection, discardSelection, guardSelectionInput, guardSelectionKeys, trustedMouse, trustedKeyInput, setClosed, focusHeldSelection, setHeldSelection, checkSettledSelection, prepareAriaSelection, checkAriaSelection, guardAriaSelection, discardAriaSelection};
      const { entry, tab } = await readySite(seat, site);
      // A control inside an allowed frame (#39): the same frame route as a drag to one point.
      const probe = await inTab(tab.id, dragFramePoint, [x, y, x, y, entry.allow ?? [], null]);
      if (!probe?.frame) return runSelectionWith(deps, seat, site, x, y, option);
      const routeDeps = frameRouteDeps();
      const resolve = (allow, screenshot) => resolveDragFrames(routeDeps, tab.id, allow ?? [], x, y, x, y, screenshot);
      const route = await resolve(entry.allow, matchingScreenshot(entry, tab)).catch((error) => {
        throw Object.assign(new Error("select_target_unavailable"), error?.detail ? { detail: error.detail } : {});
      });
      if (route.frameId === 0) throw new Error("select_target_unavailable");
      const offsetX = route.path.reduce((sum, step) => sum + step.offsetX, 0);
      const offsetY = route.path.reduce((sum, step) => sum + step.offsetY, 0);
      const sameRoute = async () => {
        const current = await readySite(seat, site);
        if (current.tab.id !== tab.id) throw new Error("page_changed");
        const again = await resolve(current.entry.allow, null).catch(() => null);
        if (!sameDragRoute(route, again)) throw new Error("select_target_changed");
      };
      // Focus must sit in each frame of the route, level by level, for keys to reach the control.
      const focusOnRoute = async () => {
        let parent = 0;
        for (const [level, step] of route.path.entries()) {
          const focus = await inTab(tab.id, focusedFrameIndex, [], parent).catch(() => null);
          if (focus?.inFrame !== true || focus.frameIndex !== step.frameIndex)
            throw Object.assign(new Error("select_focus_changed"), { detail: routeFocusDetail(level, focus, step) });
          parent = step.frameId;
        }
      };
      // A refusal on the control itself says, value-free, what held focus instead.
      const controlFocus = async (tabId, nonce) => {
        const state = await inTab(tabId, selectFocusState, [nonce], route.frameId).catch(() => null);
        return Object.assign(new Error("select_focus_changed"), { detail: controlFocusDetail(state) });
      };
      return runSelectionWith({
        ...deps,
        inTab: async (tabId, fn, args = [], frameId = route.frameId) => {
          if (fn === checkSelectionTarget && args[1] === true) await focusOnRoute();
          const result = await inTab(tabId, fn, args, frameId);
          if ((fn === checkSelectionTarget || fn === checkSelectionResult || fn === focusHeldSelection || fn === setHeldSelection) && result?.reason === "select_focus_changed") throw await controlFocus(tabId, args[0]);
          return result;
        },
        readySite: async (...args) => {
          const current = await readySite(...args);
          return { ...current, entry: { ...current.entry, lastScreenshot: null } };
        },
        trustedMouse: (api, tabId, point, ...rest) => trustedMouse(api, tabId, async () => {
          await sameRoute();
          const local = await point();
          return { x: local.x + offsetX, y: local.y + offsetY };
        }, ...rest),
      }, seat, site, route.x, route.y, option);
    }),
  key: ({ seat, site, key, shift }, pageSerial) =>
    pageSerial(async () => {
      const { entry, tab } = await readySite(seat, site);
      // The focused control may sit in an allowed frame (#39); never the top frame in its place.
      const target = await focusTarget(tab, entry.allow ?? []).catch((error) => {
        throw Object.assign(new Error("key_target_changed"), error?.detail ? { detail: error.detail } : {});
      });
      const frameId = target.frameId;
      const prepared = await inTab(tab.id, pressKey, [key, shift === true, !entry.submitPending], frameId);
      if (prepared.reason) throw new Error(prepared.reason);
      if (!prepared.ready || typeof prepared.nonce !== "string") throw new Error("key_target_changed");
      try {
        if (prepared.submitted) await updateEntry(seat, site, (current) => (current.submitPending = true));
        const validate = async () => {
          const current = await readySite(seat, site);
          if (current.tab.id !== tab.id || current.tab.url !== tab.url) throw new Error("page_changed");
          if (frameId !== 0) {
            const again = await focusTarget(current.tab, current.entry.allow ?? []).catch(() => null);
            if (again?.frameId !== frameId || again.documentId !== target.documentId) throw new Error("key_target_changed");
          }
          const checked = await inTab(tab.id, checkKeyTarget, [prepared.nonce], frameId);
          if (!checked.ready) throw new Error(checked.reason || "key_target_changed");
        };
        await trustedKeyInput(chrome.debugger, tab.id, key, shift === true, validate);
        return { pressed: true, submitted: prepared.submitted === true };
      } finally { await inTab(tab.id, discardKeyTarget, [prepared.nonce], frameId).catch(() => {}); }
    }),
  scroll: ({ seat, site, x, y, dx, dy }, pageSerial) =>
    pageSerial(async () => {
      const { entry, tab } = await readySite(seat, site);
      const screenshot = matchingScreenshot(entry, tab);
      // The point may sit in an allowed frame (#39): the same frame route as a drag to one point.
      // The target is held and checked in that frame's own document; a disallowed frame still refuses.
      const routeDeps = frameRouteDeps();
      const resolve = (allow, shot) => resolveDragFrames(routeDeps, tab.id, allow ?? [], x, y, x, y, shot);
      const scrollReason = (reason) => (reason === "drag_point_invalid" ? "scroll_point_invalid" : reason?.startsWith?.("drag_") ? "scroll_target_unavailable" : reason || "scroll_target_unavailable");
      const route = await resolve(entry.allow, screenshot).catch((error) => {
        throw Object.assign(new Error(scrollReason(error?.message)), error?.detail ? { detail: error.detail } : {});
      });
      const frameId = route.frameId;
      const prepared = await inTab(tab.id, scrollAt, [route.x, route.y, dx, dy, frameId === 0 ? screenshot : null], frameId);
      if (!prepared.ready || typeof prepared.nonce !== "string") throw new Error(prepared.reason || "scroll_target_unavailable");
      try {
        const validate = async () => {
          const current = await readySite(seat, site);
          if (current.tab.id !== tab.id || current.tab.url !== tab.url) throw new Error("page_changed");
          if (frameId !== 0) {
            const again = await resolve(current.entry.allow, null).catch(() => null);
            if (!sameDragRoute(route, again)) throw new Error("scroll_target_changed");
          }
          const checked = await inTab(tab.id, checkScrollTarget, [prepared.nonce], frameId);
          if (!checked.ready) throw new Error(checked.reason || "scroll_target_changed");
        };
        if (prepared.hidden === true) {
          // The tab is not shown, so a trusted wheel would never be acknowledged (#39). Scroll in page script:
          // the held target's own scrollers first, then the top page around the point if the frame is at its end.
          await validate();
          const moved = await inTab(tab.id, scrollHeldTarget, [prepared.nonce, dx, dy], frameId);
          if (!moved || moved.reason) throw new Error(moved?.reason || "scroll_target_changed");
          if (!moved.moved && frameId !== 0) {
            const outer = await inTab(tab.id, scrollPageAt, [x, y, dx, dy], 0);
            if (outer?.reason) throw new Error(outer.reason);
          }
          return { scrolled: true };
        }
        await trustedWheelInput(chrome.debugger, tab.id, x, y, dx, dy, validate);
        return { scrolled: true };
      } finally { await inTab(tab.id, discardScrollTarget, [prepared.nonce], frameId).catch(() => {}); }
    }),
  drag: ({ seat, site, x, y, toX, toY }, pageSerial) =>
    pageSerial(async () => {
      const { entry, tab } = await readySite(seat, site);
      if (entry.submitPending) throw new Error("submit_pending");
      const screenshot = matchingScreenshot(entry, tab);
      // Both points may sit in an allowed frame or an allowed challenge frame inside it (#31).
      const dragDeps = frameRouteDeps();
      const route = await resolveDragFrames(dragDeps, tab.id, entry.allow ?? [], x, y, toX, toY, screenshot);
      const frameId = route.frameId;
      const prepared = await inTab(tab.id, prepareDrag, [route.x, route.y, route.toX, route.toY, frameId === 0 ? screenshot : null], frameId);
      if (!prepared.ready || typeof prepared.nonce !== "string") throw new Error(prepared.reason || "drag_target_unavailable");
      const validate = async (fn) => {
        const current = await readySite(seat, site);
        if (current.tab.id !== tab.id || current.tab.url !== tab.url) throw new Error("page_changed");
        if (current.entry.submitPending) throw new Error("submit_pending");
        if (frameId !== 0) {
          // The same frames, srcs and offsets as when the targets were held, else nothing is sent.
          const again = await resolveDragFrames(dragDeps, tab.id, current.entry.allow ?? [], x, y, toX, toY, null).catch(() => null);
          if (!sameDragRoute(route, again)) throw new Error("drag_target_changed");
        }
        const checked = await inTab(tab.id, fn, [prepared.nonce], frameId);
        if (!checked.ready) throw new Error(checked.reason || "drag_target_changed");
      };
      let armed = false, verdict, sent = false;
      await beginInputHold(seat, tab.id, "drag");
      try {
        await trustedDragInput(chrome.debugger, tab.id, x, y, toX, toY, async () => {
          await validate(checkDragTarget);
          const guard = await inTab(tab.id, guardDragInput, [prepared.nonce, true], frameId);
          if (!guard.armed) throw new Error(guard.reason || "guard_unarmed");
          armed = true;
        }, () => validate(checkDragDestination), 8_000, async () => {
          if (armed) await inTab(tab.id, guardDragInput, [prepared.nonce, "cancel"], frameId);
        }, () => { sent = true; });
      } catch (error) {
        if (!sent) await clearInputHold(seat, tab.id);
        throw error;
      } finally {
        if (armed) verdict = await inTab(tab.id, guardDragInput, [prepared.nonce, false], frameId).catch(() => null);
        await inTab(tab.id, discardDragTarget, [prepared.nonce], frameId).catch(() => {});
      }
      if (!verdict || verdict.blocked !== false) throw new Error("drag_may_have_landed");
      await clearInputHold(seat, tab.id);
      return { dragged: true };
    }),
  type: ({ seat, site, text, mask }, pageSerial) =>
    pageSerial(async () => {
      const { tab } = await readySite(seat, site);
      return guardedTrustedTypeWith({ readySite, inTab, debuggerApi: chrome.debugger, prepareRichTyping, checkRichTyping, discardRichTyping, trustedRichInput, setPickerValue, focusTarget }, seat, site, text, tab, mask === true);
    }),
  // Private fill, step one: the focused field and the page it is on. No value yet.
  holdField: ({ seat, site }, pageSerial) =>
    pageSerial(async () => {
      const { tab, entry } = await readySite(seat, site);
      const target = await focusTarget(tab, entry.allow);
      const held = await inTab(tab.id, holdFocusedField, [], target.frameId);
      if (!held.held) throw Object.assign(new Error(held.reason), typeof held.detail === "string" ? { detail: held.detail } : {});
      if (target.origin !== held.origin) throw new Error("origin_not_allowed");
      return {
        tabId: tab.id,
        nonce: held.nonce,
        type: held.type,
        origin: held.origin,
        ...(held.cardField ? { cardField: held.cardField } : {}),
      };
    }),
  // Step two: only into the held field, still focused, on the same tab and origin.
  fillField: ({ seat, site, tabId, nonce, origin: expected, value, part, code, nativeBirthDate }, pageSerial) =>
    pageSerial(async () => {
      const { tab, entry } = await readySite(seat, site);
      if (tab.id !== tabId) throw new Error("focus_changed");
      // The nonce lives only in the held field's own frame and document.
      const target = await focusTarget(tab, entry.allow).catch(() => null);
      if (!target || target.origin !== expected) throw new Error("focus_changed");
      const result = await inTab(tab.id, fillHeldField, [nonce, value, part ?? null, code === true, nativeBirthDate === true], target.frameId);
      if (result.boxes) {
        // A split code group (#39): one trusted character per box, in order, in the held field's frame.
        const characters = [...String(value).replace(/[\s-]/g, "")];
        let sent = false;
        try {
          await trustedCodeBoxes(chrome.debugger, tab.id, characters, async (index) => {
            const current = await readySite(seat, site);
            if (current.tab.id !== tab.id || current.tab.url !== tab.url) throw new Error("focus_changed");
            const box = await inTab(tab.id, checkCodeBox, [nonce, "box", index], target.frameId);
            if (!box.ready) throw new Error(box.reason || "focus_changed");
            sent = true;
          });
        } catch (error) {
          if (sent || error?.message === "code_may_have_landed") throw new Error("code_may_have_landed");
          await inTab(tab.id, discardCodeFill, [nonce], target.frameId).catch(() => {});
          throw error;
        }
        const checked = await inTab(tab.id, checkCodeBox, [nonce, "result"], target.frameId).catch(() => null);
        if (!checked?.filled) throw Object.assign(new Error(checked?.reason || "code_may_have_landed"), typeof checked?.detail === "string" ? { detail: checked.detail } : {});
        return { filled: true };
      }
      if (result.click) {
        // A custom list (#39): one trusted click on the matched option, top frame only.
        if (target.frameId !== 0) {
          await inTab(tab.id, discardListFill, [nonce], target.frameId).catch(() => {});
          throw new Error("list_fill_in_frame");
        }
        let sent = false;
        try {
          await trustedMouse(chrome.debugger, tab.id, async () => {
            const current = await readySite(seat, site);
            if (current.tab.id !== tab.id || current.tab.url !== tab.url) throw new Error("focus_changed");
            const point = await inTab(tab.id, checkListFill, [nonce, "point"], 0);
            if (!point.ready) throw new Error(point.reason || "focus_changed");
            sent = true;
            return { x: point.x, y: point.y };
          }, "left");
        } catch (error) {
          if (sent || error?.message === "click_may_have_landed") throw new Error("fill_may_have_landed");
          await inTab(tab.id, discardListFill, [nonce], 0).catch(() => {});
          throw error;
        }
        const checked = await inTab(tab.id, checkListFill, [nonce, "result"], 0).catch(() => null);
        if (!checked?.filled) throw new Error(checked?.reason || "fill_may_have_landed");
        return { filled: true };
      }
      // The detail names the failed check and counts only (#39), never the value.
      if (!result.filled) throw Object.assign(new Error(result.reason), typeof result.detail === "string" ? { detail: result.detail } : {});
      return { filled: true };
    }),
  // Key capture: fingerprints when arming, then the one new key when capturing.
  scanKeys: async ({ seat, site, origin: expected, baseline }, pageSerial) => {
    const result = await pollKeyScan(() => pageSerial(async () => {
      const { tab } = await readySite(seat, site);
      if (origin(tab.url) !== expected) throw new Error("origin_not_allowed");
      return inTab(tab.id, scanKeys, [expected, baseline ?? null]);
    }), baseline, pageSerial.deadline);
    if (result.reason) throw new Error(result.reason);
    return result;
  },
  scanEnrollment: ({ seat, site, origin: expected, what, baseline, tabId, expiresAt }, pageSerial) =>
    pageSerial(async () => {
      const { tab } = await readySite(seat, site);
      if (origin(tab.url) !== expected) throw new Error("origin_not_allowed");
      if (tabId !== undefined && tab.id !== tabId) throw new Error("page_changed");
      // Lock before the baseline scan and before the reveal click can be made.
      if (baseline === undefined) {
        const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 }).catch(() => null);
        await updateEntry(seat, site, entry => {
          const previous = entry.enrollmentPrivate;
          if (previous === true) throw new Error("page_changed");
          const docs = previous?.protectedDocs ?? (previous ? [{ tabId: previous.tabId, documentId: previous.documentId }] : []);
          const currentDoc = frame?.documentId ?? null;
          // Never erase another tab's still-visible enrollment material when rearming.
          const protectedDocs = docs.filter(item => item.tabId !== tab.id || !item.documentId || !currentDoc || item.documentId === currentDoc);
          if (!protectedDocs.some(item => item.tabId === tab.id && item.documentId === currentDoc)) protectedDocs.push({ tabId: tab.id, documentId: currentDoc });
          entry.enrollmentPrivate = { tabId: tab.id, documentId: currentDoc, protectedDocs, until: expiresAt, deadline: expiresAt };
        });
      }
      const protectedEntry = (await loadState()).sites[keyOf(seat, site)];
      if (!protectedEntry?.tabIds.includes(tab.id) || !protectedEntry.enrollmentPrivate) throw new Error("page_changed");
      try {
        const result = await inTab(tab.id, scanEnrollment, [expected, what, baseline ?? null]);
        if (result.reason) throw new Error(result.reason);
        return { ...result, tabId: tab.id };
      } catch (error) {
        // A failed baseline never arms; retain the tab mask while releasing other tabs.
        if (baseline === undefined) await updateEntry(seat, site, entry => {
          if (entry.enrollmentPrivate?.tabId === tab.id) {
            entry.enrollmentPrivate.finishedAt = Date.now();
            entry.enrollmentPrivate.until = 0;
          }
        });
        throw error;
      }
    }),
  finishEnrollment: ({ seat, site, tabId }, pageSerial) => pageSerial(async () => {
    await updateEntry(seat, site, entry => {
      if (entry.enrollmentPrivate?.tabId === tabId) {
        entry.enrollmentPrivate.finishedAt = Date.now();
        entry.enrollmentPrivate.until = 0;
      }
    });
    return {};
  }),
  // A private link from the server, opened as the seat site's new tab so the page
  // that asked for it stays open behind it. Its URL is never returned.
  goto: ({ seat, site, url, privateLink }, pageSerial) =>
    // A new tab in the shared window and a state write: on the shared queue.
    pageSerial(() => pageSerial.shared(async () => {
      await readySite(seat, site);
      const state = await loadState();
      const entry = state.sites[keyOf(seat, site)];
      if (!allowedUrl(url, entry.allow)) throw new Error("origin_not_allowed");
      const tab = await chrome.tabs.create({
        windowId: await mainWindow(state),
        url: "about:blank",
        active: true,
      });
      // Private link paths can carry tokens, including after redirects.
      if (privateLink === true) entry.linkTabIds = [...(entry.linkTabIds ?? []), tab.id];
      await ownTab(state, entry, tab.id, url);
      return { opened: true };
    })),
  // Closes the seat site's newest tab while an older one remains, which is then acted on.
  closeNewest: ({ seat, site }) =>
    serial(async () => {
      await requireInputClear(seat, site);
      const state = await loadState();
      await prune(state);
      const entry = state.sites[keyOf(seat, site)];
      if (!entry) throw new Error("site_not_open");
      if (entry.tabIds.length < 2) throw new Error("last_tab");
      const closing = entry.tabIds.pop();
      await saveState(state);
      await chrome.tabs.remove(closing).catch(() => {});
      await chrome.tabs.update(entry.tabIds.at(-1), { active: true }).catch(() => {});
      return { closed: true, tabsLeft: entry.tabIds.length };
    }),
  // A saved session for the site whose start page is `url`: the cookies set on its
  // host or a parent domain, and its localStorage when the seat's tab is on that
  // origin. Nothing from any other site in the profile. A tab off the allowed
  // origins still exports the cookies (#5).
  exportSession: ({ seat, site, url }, pageSerial) =>
    pageSerial(async () => {
      const start = new URL(url);
      const current = await siteTab(seat, site, { exportOrigin: start.origin });
      if (!current) throw new Error("page_changed");
      const { tab } = current;
      const host = start.hostname.toLowerCase();
      const cookies = (await chrome.cookies.getAll({}))
        .filter((cookie) => sessionCookieAllowed(cookie, host))
        .map(storageCookie);
      const origins = [];
      if (current.storage && origin(tab.url) === start.origin) {
        // A busy renderer can briefly delay this pre-navigation save; still fail
        // closed if it does not answer before the longer deadline.
        const stored = await inTab(tab.id, readStorage, [start.origin], 0, 20_000);
        if (stored.localStorage?.length)
          origins.push({ origin: start.origin, localStorage: stored.localStorage });
      }
      return { cookies, origins, userAgent: navigator.userAgent };
    }),
  // Before a site opens: a saved session's cookies for the start page's host.
  restoreCookies: ({ url, cookies }) =>
    serial(async () => {
      const host = new URL(url).hostname.toLowerCase();
      let restored = 0;
      for (const cookie of Array.isArray(cookies) ? cookies : []) {
        const details = chromeCookie(cookie, host);
        if (details && (await chrome.cookies.set(details).catch(() => null))) restored += 1;
      }
      return { restored };
    }),
  // Once the site's tab has loaded its start origin: the saved localStorage, then one
  // reload, answered once the reloaded page has loaded so the seat's first look isn't
  // of the page the reload threw away.
  restoreStorage: async ({ seat, site, origin: expected, localStorage }, pageSerial) => {
    for (let waited = 0; waited < 10_000; waited += 250) {
      const current = await pageSerial(() => siteTab(seat, site));
      if (current?.tab.status === "complete") break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return pageSerial(async () => {
      const { tab } = await readySite(seat, site);
      if (origin(tab.url) !== expected) throw new Error("origin_not_allowed");
      const result = await inTab(tab.id, writeStorage, [expected, localStorage]);
      if (result.reason) throw new Error(result.reason);
      const reloaded = topFrameLoaded(tab.id, 10_000);
      await chrome.tabs.reload(tab.id).catch(() => {});
      return { written: result.written, reloaded };
    }).then(async ({ written, reloaded }) => ({ written, reloaded: await reloaded }));
  },
  // The seat site's current tab origin, for checks made before a step.
  where: ({ seat, site }, pageSerial) =>
    pageSerial(async () => {
      const { tab } = await readySite(seat, site);
      return { origin: origin(tab.url), tabId: tab.id };
    }),
};

// A tab a seat's tab opens belongs to the same seat site and gets the same lock.
chrome.tabs.onCreated.addListener((tab) => {
  const createdAt = Date.now();
  return serial(async () => {
    if (tab.openerTabId === undefined) return;
    const state = await loadState();
    const entry = entryOf(state, tab.openerTabId);
    if (!entry || entry.tabIds.includes(tab.id)) return;
    // A pop-up already folded back as a tab is gone.
    if (!(await chrome.tabs.get(tab.id).catch(() => undefined))) return;
    entry.tabIds.push(tab.id);
    protectEnrollmentTab(entry, tab.id, createdAt);
    const protectedDoc = entry.enrollmentPrivate?.protectedDocs?.find(item => item.tabId === tab.id);
    if (protectedDoc && !protectedDoc.documentId) {
      const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 }).catch(() => null);
      protectedDoc.documentId = frame?.documentId ?? null;
    }
    await saveState(state);
    await applyRules(state);
    if (tab.windowId === state.windowId)
      await chrome.tabs.group({ tabIds: [tab.id], groupId: entry.groupId }).catch(() => {});
    // Its first navigation may have hit the block rule before it was owned.
    if (allowedUrl(tab.pendingUrl, entry.allow))
      await chrome.tabs.update(tab.id, { url: tab.pendingUrl }).catch(() => {});
  });
});
// Nothing gets a second window: whatever opens one is folded back as tabs.
chrome.windows.onCreated.addListener((window) => {
  const createdAt = Date.now();
  return serial(async () => {
    const state = await loadState();
    await prune(state);
    await foldWindow(state, window.id, createdAt);
    await saveState(state);
  });
});
chrome.tabs.onRemoved.addListener(() =>
  serial(async () => {
    const state = await loadState();
    await prune(state);
    await saveState(state);
    await applyRules(state);
  }),
);
// While armed, a same-tab navigation may be where the enrollment secret appears.
chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0) return;
  void serial(async () => {
    const state = await loadState();
    const entry = entryOf(state, details.tabId);
    const changed = state.idlePlaceholder === details.tabId && details.url !== "about:blank";
    if (changed) delete state.idlePlaceholder;
    if (noteEnrollmentNavigation(entry, details) || changed) await saveState(state);
  });
});
chrome.windows.onRemoved.addListener(() =>
  serial(async () => {
    const state = await loadState();
    await prune(state);
    await saveState(state);
  }),
);
// A page or frame the lock refused is counted by origin on its seat site.
const reloadedOnce = new Set();
chrome.webNavigation.onErrorOccurred.addListener((details) => {
  if (details.error !== "net::ERR_BLOCKED_BY_CLIENT") return;
  const refused = origin(details.url);
  if (!refused) return;
  void serial(async () => {
    const state = await loadState();
    const entry = entryOf(state, details.tabId);
    if (!entry) return;
    // A link opened in a new tab can start loading before onCreated owns the tab
    // (no pendingUrl yet), so its own site's page hits the block rule. Load it
    // again, once, now that the tab's allow rules are in place.
    if (details.frameId === 0 && allowedUrl(details.url, entry.allow)) {
      const key = `${details.tabId}\n${details.url}`;
      if (!reloadedOnce.has(key)) {
        reloadedOnce.add(key);
        await chrome.tabs.update(details.tabId, { url: details.url }).catch(() => {});
        return;
      }
    }
    entry.blocked ??= {};
    if (entry.blocked[refused] === undefined && Object.keys(entry.blocked).length >= 32) return;
    if (entry.blocked[refused] === undefined) addEvent(entry, "origin_blocked", refused);
    entry.blocked[refused] = (entry.blocked[refused] ?? 0) + 1;
    await saveState(state);
  });
});
chrome.downloads.onCreated.addListener((item) => {
  chrome.downloads
    .cancel(item.id)
    .then(() => chrome.downloads.erase({ id: item.id }))
    .catch(() => {});
});

// The block rule is in place from the moment the worker starts, and any window
// beyond the first (one opened before the worker ran) is folded back.
serial(async () => {
  const state = await loadState();
  await prune(state);
  await applyRules(state);
  const windows = await chrome.windows.getAll({ windowTypes: ["normal", "popup"] });
  // This runs on worker wake as well as launch. A windowless browser stays so.
  if (windows.length > 0) {
    const main = await mainWindow(state);
    for (const window of windows)
      if (window.id !== main) await foldWindow(state, window.id);
  }
  await saveState(state);
});

// The live socket, or a connect still under way.
let current;
const uploadChecks = new Map();
function verifySnapshot(tabId, selectionId) {
  if (!current || current.readyState !== WebSocket.OPEN) return Promise.reject(new Error("upload_snapshot_changed"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { uploadChecks.delete(selectionId); reject(new Error("upload_snapshot_changed")); }, 60000);
    uploadChecks.set(selectionId, (ok) => { clearTimeout(timer); ok ? resolve() : reject(new Error("upload_snapshot_changed")); });
    try { current.send(JSON.stringify({event:"upload_verify",tabId,selectionId})); }
    catch { clearTimeout(timer); uploadChecks.delete(selectionId); reject(new Error("upload_snapshot_changed")); }
  });
}
chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.id !== chrome.runtime.id || !Number.isSafeInteger(sender.tab?.id) || message?.type !== "upload_selection_changed" ||
      typeof message.selectionId !== "string" || !/^[0-9a-f-]{36}$/.test(message.selectionId)) return;
  if (current?.readyState === WebSocket.OPEN) current.send(JSON.stringify({event:"upload_selection_changed", tabId:sender.tab.id, selectionId:message.selectionId}));
});

async function connect() {
  current = "connecting";
  let config;
  try {
    config = await (
      await fetch(chrome.runtime.getURL("config.json"), { cache: "no-store" })
    ).json();
  } catch {
    return void setTimeout(connect, 1000);
  }
  const socket = new WebSocket(
    `ws://127.0.0.1:${config.port}/?token=${encodeURIComponent(config.token)}`,
  );
  current = socket;
  socket.onopen = () => {
    socket.send(
      JSON.stringify({
        event: "hello",
        version: chrome.runtime.getManifest().version,
        build: BUILD,
      }),
    );
    void chrome.tabs.query({}).then((tabs) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({event:"upload_tabs_live", tabIds:tabs.map((tab) => tab.id).filter(Number.isSafeInteger)}));
    }).catch(() => {});
  };
  socket.onmessage = async (message) => {
    let request;
    try {
      request = JSON.parse(message.data);
    } catch {
      return;
    }
    if (request.event === "upload_verify_result") {
      const finish = uploadChecks.get(request.selectionId);
      if (finish) { uploadChecks.delete(request.selectionId); finish(request.ok === true); }
      return;
    }
    if (request.cmd === "cancelUpload") {
      cancelUpload(request.args?.operationId);
      const tabId = activeUploads.get(request.args?.operationId);
      try {
        if (tabId !== undefined) await closeUncertainUploadTab(tabId);
        socket.send(JSON.stringify({ id: request.id, ok: true, result: { cancelled: true } }));
      } catch (error) {
        socket.send(JSON.stringify({ id: request.id, ok: false, error: "debugger_cleanup_unconfirmed", detail:error?.detail }));
      }
      return;
    }
    const handler = handlers[request.cmd];
    try {
      if (!handler) throw new Error("unknown_command");
      const siteSteps = new Set([
        "screenshot", "click", "upload", "select", "key", "scroll", "drag", "type", "holdField",
        "fillField", "scanKeys", "scanEnrollment", "finishEnrollment", "goto", "exportSession", "restoreStorage", "where",

      ]);
      // A page step cannot start after the server has stopped waiting. Restore
      // has an additional bounded load loop, so it gets a larger admission window.
      const queueDeadline = Date.now() + (request.cmd === "restoreStorage" ? 25_000 : 10_000);
      const inputCommands = new Set(["screenshot", "click", "key", "select", "drag", "scroll", "type", "upload", "holdField", "fillField", "goto", "restoreStorage"]);
      const ownQueue = siteQueue(keyOf(request.args?.seat, request.args?.site));
      const pageSerial = (work) => queueBefore(ownQueue, async () => {
        if (inputCommands.has(request.cmd)) await requireInputClear(request.args?.seat, request.args?.site);
        // The input-clear check can itself stall after queue admission.
        if (request.cmd === "upload" && Date.now() >= queueDeadline) throw new Error("browser_timeout");
        return work();
      }, queueDeadline);
      pageSerial.deadline = queueDeadline;
      // A short section on the shared queue, with its own admission window.
      pageSerial.shared = (work) => queueBefore(serial, work, Date.now() + 10_000);
      await (siteSteps.has(request.cmd) ? (work) => queueBefore(serial, work, queueDeadline) : serial)(() => refreshAllow(request.args ?? {}));
      if (siteSteps.has(request.cmd)) {
        const { seat, site } = request.args ?? {};
        const exportOrigin =
          request.cmd === "exportSession" ? new URL(request.args.url).origin : undefined;
        await waitForSite(seat, site, request.cmd === "screenshot", pageSerial, exportOrigin);
      }
      socket.send(
        JSON.stringify({ id: request.id, ok: true, result: await handler(request.args ?? {}, pageSerial) }),
      );
    } catch (error) {
      let held = false;
      if (["select", "drag", "upload"].includes(request.cmd)) {
        try { await requireInputClear(request.args?.seat, request.args?.site); } catch (holdError) { held = holdError?.message === "input_recovery_required"; }
      }
      const detail = held ? `Input for this tab is held; stop and report it. ${typeof error?.detail === "string" ? error.detail : ""}` : error?.detail;
      socket.send(
        JSON.stringify({
          id: request.id,
          ok: false,
          error: String(error?.message ?? error),
          ...(typeof detail === "string" ? { detail } : {}),
          ...(error?.mapping ? { mapping: error.mapping } : {}),
        }),
      );
    }
  };
  socket.onclose = () => {
    if (current === socket) current = undefined;
    setTimeout(connect, 1000);
  };
  socket.onerror = () => {};
}
connect();
// Chromium stops an idle worker, and its reconnect timer with it; the alarm wakes
// the worker every 30 s so it reconnects (waking reruns this file's connect()).
chrome.alarms.create("reconnect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => {
  if (current === undefined) connect();
});
