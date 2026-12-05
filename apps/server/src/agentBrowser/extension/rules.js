// Session rules for the origin lock. Rule 1 blocks every http(s) page and frame
// in every tab; each owned tab then gets allow rules for its own site's origins
// only, so a site's CAPTCHA frames load only from hosts its config lists.

const inputHoldKey = (seat, tabId) => `turnlessUncertainInput:${seat}:${tabId}`;
export const beginInputHoldWith = (storage, seat, tabId, kind) => storage.set({[inputHoldKey(seat, tabId)]: kind});
export const clearInputHoldWith = (storage, seat, tabId) => storage.remove(inputHoldKey(seat, tabId));
export const requireInputClearWith = async (storage, seat, tabId) => { const key = inputHoldKey(seat, tabId); if ((await storage.get(key))[key]) throw new Error("input_recovery_required"); };

export const BLOCK_RULE_ID = 1;
const FIRST_ALLOW_ID = 1000;

// Geometry diagnostics are allowed to contain only bounded numbers and flags.
const diagNumber = (value, max = 100000) => typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(max, Math.round(value * 100) / 100)) : null;
export const diagBool = value => typeof value === "boolean" ? value : null;
const diagPair = value => [diagNumber(value?.[0]), diagNumber(value?.[1])];
export const diagWindow = value => ({ state: ["normal", "minimized", "maximized", "fullscreen", "locked-fullscreen"].includes(value?.state) ? value.state : null, focused: diagBool(value?.focused), size: diagPair(value?.size), debuggerAttached: diagBool(value?.debuggerAttached), detachAgeMs: diagNumber(value?.detachAgeMs, 3600000) });
export const diagShot = value => ({ viewport: { inner: diagPair(value?.viewport?.inner), outer: diagPair(value?.viewport?.outer), dpr: diagNumber(value?.viewport?.dpr, 100) }, window: diagWindow(value?.window), activation: { tabChanged: diagBool(value?.activation?.tabChanged), windowChanged: diagBool(value?.activation?.windowChanged), focusChanged: diagBool(value?.activation?.focusChanged) } });
export const matchingScreenshot = (entry, tab) => entry?.lastScreenshot && tab?.id != null && entry.lastScreenshot.tabId === tab.id ? entry.lastScreenshot : null;

// Optional diagnostics must not fail or hold up the action when Chrome APIs are unavailable.
export async function diagnosticRead(read, timeoutMs = 500) {
  let timer;
  try { return await Promise.race([Promise.resolve().then(read), new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); })]); }
  catch { return null; } finally { clearTimeout(timer); }
}
export async function diagnosticWindow(chromeApi, tab, detachAge) {
  const [w, tabs, targets] = await Promise.all([
    diagnosticRead(() => chromeApi.windows.get(tab.windowId)),
    diagnosticRead(() => chromeApi.tabs.query({windowId:tab.windowId})),
    diagnosticRead(() => chromeApi.debugger.getTargets()),
  ]);
  let debuggerAttached = null, detachAgeMs = null;
  if (Array.isArray(tabs)) {
    const ids = new Set(tabs.filter(t => t && typeof t.id === "number").map(t => t.id));
    const ages = [...ids].map(detachAge).filter(age => typeof age === "number" && Number.isFinite(age));
    detachAgeMs = ages.length ? Math.min(...ages) : null;
    if (Array.isArray(targets)) debuggerAttached = targets.some(target => target?.attached === true && ids.has(target.tabId));
  }
  return diagWindow({state:w?.state, focused:w?.focused, size:[w?.width,w?.height], debuggerAttached, detachAgeMs});
}

/** Preserve privacy for a tab opened during an enrollment reveal. */
export function protectEnrollmentTab(entry, tabId, now = Date.now()) {
  const privacy = entry.enrollmentPrivate;
  if (!privacy || privacy === true || now >= Math.min(privacy.deadline ?? privacy.until, privacy.finishedAt ?? Infinity)) return;
  privacy.protectedDocs ??= [];
  if (!privacy.protectedDocs.some(item => item.tabId === tabId))
    privacy.protectedDocs.push({ tabId, documentId: null });
}

/** Clear a protected tab only after a later, identified top-level navigation. */
export function noteEnrollmentNavigation(entry, details) {
  const privacy = entry?.enrollmentPrivate;
  const end = Math.min(privacy?.deadline ?? privacy?.until ?? 0, privacy?.finishedAt ?? Infinity);
  if (!privacy || privacy === true || typeof details.timeStamp !== "number" || !(privacy.tabId === details.tabId || privacy.protectedDocs?.some(item => item.tabId === details.tabId))) return false;
  const prior = privacy.protectedDocs?.find(item => item.tabId === details.tabId);
  if (details.timeStamp >= end && (!details.documentId || !prior?.documentId || details.documentId === prior.documentId)) return false;
  if (privacy.tabId === details.tabId && details.timeStamp < end) privacy.documentId = details.documentId ?? null;
  privacy.protectedDocs = (privacy.protectedDocs ?? []).filter(item => item.tabId !== details.tabId);
  if (details.timeStamp < end) privacy.protectedDocs.push({ tabId: details.tabId, documentId: details.documentId ?? null });
  return true;
}

/** Redact the whole site image while enrollment values might still be visible. */
export function maskEnrollment(entry, context, width, height, tabId, documentId, now = Date.now()) {
  const state = entry.enrollmentPrivate;
  if (!state) return false;
  const active = state === true || typeof state.until !== "number" || now < state.until;
  const protectedDocs = state === true ? [] : (state.protectedDocs ?? [{ tabId: state.tabId, documentId: state.documentId }]);
  // A document change is trusted only after its navigation event is processed.
  // Comparing a live frame here could expose a reveal before that event is recorded.
  const exposed = state === true || protectedDocs.some(item => item.tabId === tabId);
  if (!active && !exposed) return false;
  context.fillStyle = "#000";
  context.fillRect(0, 0, width, height);
  return true;
}

/**
 * @param {ReadonlyArray<{ tabIds: ReadonlyArray<number>, allow: ReadonlyArray<string> }>} groups
 *   one entry per seat site: its tabs and the page and frame URL patterns (RE2) it may load
 */
export function buildSessionRules(groups) {
  const rules = [
    {
      id: BLOCK_RULE_ID,
      priority: 1,
      action: { type: "block" },
      condition: { regexFilter: "^https?://", resourceTypes: ["main_frame", "sub_frame"] },
    },
  ];
  let id = FIRST_ALLOW_ID;
  for (const group of groups) {
    if (group.tabIds.length === 0) continue;
    for (const pattern of group.allow)
      rules.push({
        id: id++,
        priority: 2,
        action: { type: "allow" },
        condition: {
          regexFilter: pattern,
          resourceTypes: ["main_frame", "sub_frame"],
          tabIds: [...group.tabIds],
        },
      });
  }
  return rules;
}

/** True when a top-level URL is one the group's patterns allow. */
export function allowedUrl(url, allow) {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return false;
  return allow.some((pattern) => new RegExp(pattern).test(url));
}

/**
 * Shows an allowed-origin child frame that the top walk could only black out, with
 * the masks of the frame's own walk. `top` is the top frame's maskRects result;
 * `children` are `{frame, walk}` for top-level child frames from getAllFrames. A
 * frame is shown only when its index in window.frames matches one child exactly,
 * Chrome's URL for it is allowed, its walk ran in that origin, and its viewport is
 * the iframe's content box; anything else leaves the frame black whole.
 */
export function showAllowedFrames(top, children, allow) {
  const byIndex = new Map();
  for (const child of children) {
    const index = child?.walk?.frameIndex;
    if (!Number.isInteger(index) || index < 0 || child.frame?.parentFrameId !== 0) continue;
    byIndex.set(index, byIndex.has(index) ? null : child);
  }
  const originOf = (url) => {
    try {
      return new URL(url).origin;
    } catch {
      return null;
    }
  };
  const dropped = new Set();
  const added = [];
  const shownFrames = [];
  for (const open of top.openFrames ?? []) {
    const child = byIndex.get(open.index);
    if (!child || dropped.has(open.rect) || !Array.isArray(top.rects[open.rect])) continue;
    const { frame, walk } = child;
    const [x, y, width, height] = open.content;
    if (
      !allowedUrl(frame.url, allow) ||
      walk.origin !== originOf(frame.url) ||
      !Array.isArray(walk.rects) ||
      !(Math.abs(walk.width - width) <= 1) ||
      !(Math.abs(walk.height - height) <= 1)
    )
      continue;
    byIndex.delete(open.index);
    dropped.add(open.rect);
    for (const [left, topY, w, h] of walk.rects) added.push([left + x, topY + y, w, h]);
    shownFrames.push({
      frameId: frame.frameId,
      documentId: frame.documentId ?? null,
      content: open.content,
      box: top.rects[open.rect],
    });
  }
  return {
    ...top,
    rects: [...top.rects.filter((_, at) => !dropped.has(at)), ...added],
    blackedOutFrames: top.blackedOutFrames - shownFrames.length,
    shownFrames,
  };
}

export const blankUrl = (url) =>
  !url || url === "about:blank" || url.startsWith("chrome://newtab") ||
  url.startsWith("chrome://new-tab-page");

// A timed-out queue entry is never allowed to start later.
export function queueBefore(enqueue, work, deadline) {
  let timer;
  let expired = false;
  const queuedAt = Date.now();
  // Says how long this step waited, never which step or site it waited behind.
  const fail = () => Object.assign(new Error("browser_timeout"), {
    detail: `queue wait hung: waited ${((Date.now() - queuedAt) / 1000).toFixed(1)}s behind another step`,
  });
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { expired = true; reject(fail()); }, Math.max(0, deadline - Date.now()));
  });
  const queued = enqueue(() => {
    clearTimeout(timer);
    if (expired || Date.now() >= deadline) throw fail();
    return work();
  });
  return Promise.race([queued, timeout]).finally(() => clearTimeout(timer));
}

/**
 * One step at a time (#39). The page queues are one per seat site, so a slow
 * step on one site only holds that site's later steps; the shared queue keeps
 * tab events, state writes and the window's active tab one at a time.
 */
export function makeQueue() {
  let tail = Promise.resolve();
  let pending = 0;
  const run = (work) => {
    pending += 1;
    const step = async () => {
      try {
        return await work();
      } finally {
        pending -= 1;
      }
    };
    const next = tail.then(step, step);
    tail = next.catch(() => {});
    return next;
  };
  run.idle = () => pending === 0;
  return run;
}

/** The queue for one key, made on first use and dropped once it is idle. */
export function keyedQueues() {
  const queues = new Map();
  return (key) => (work) => {
    let queue = queues.get(key);
    if (!queue) queues.set(key, (queue = makeQueue()));
    return queue(work).finally(() => {
      if (queue.idle() && queues.get(key) === queue) queues.delete(key);
    });
  };
}

/** True for a challenge provider's frame URL (the same list page.js shows) that the site allows. */
export function challengeFrameUrl(href, allow) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return false;
  }
  const host = url.hostname;
  const provider =
    url.protocol === "https:" &&
    (url.origin === "https://challenges.cloudflare.com" ||
      url.origin === "https://www.recaptcha.net" ||
      (url.origin === "https://www.google.com" && url.pathname.startsWith("/recaptcha/")) ||
      host === "hcaptcha.com" ||
      host.endsWith(".hcaptcha.com") ||
      host.endsWith(".arkoselabs.com"));
  return provider && allow.some((pattern) => new RegExp(pattern).test(url.href));
}

/**
 * The one child frame of the top page that loaded `src`: the exact URL, else the
 * same URL without its fragment when only one frame has it. It must itself be an
 * allowed challenge frame or a frame on an origin the site allows (#31). `undefined` when there is none or it is ambiguous.
 * `parent` picks a frame nested one level down instead, inside that frame (#31: hCaptcha inside bsky.social).
 */
export function pickChallengeFrame(frames, src, allow, parent = 0) {
  const children = (frames ?? []).filter(
    (frame) => frame.parentFrameId === parent && (challengeFrameUrl(frame.url, allow) || allowedUrl(frame.url, allow)),
  );
  const exact = children.filter((frame) => frame.url === src);
  if (exact.length === 1) return exact[0].frameId;
  if (exact.length > 1) return undefined;
  const bare = (href) => href.split("#")[0];
  const loose = children.filter((frame) => bare(frame.url) === bare(src));
  return loose.length === 1 ? loose[0].frameId : undefined;
}

/**
 * The child frame under the point (#31: hCaptcha's checkbox and challenge are sibling
 * frames with one URL, and the challenge rewrites its hash). `frame` is what the parent
 * walk saw at the point: the iframe's src and its index in the parent's window.frames.
 * With an index, the pick is the one allowed child of `parent`, on src's origin, whose
 * own walk reports that index (frameSelfIndex); without one, pickChallengeFrame.
 * Returns {frameId} or a value-free {reason, candidates}: no_match, ambiguous or
 * origin_not_allowed (frames on src's origin exist but none is allowed).
 */
export async function pickFrameAt(deps, tabId, frames, frame, allow, parent = 0) {
  const originOf = (url) => {
    try {
      const origin = new URL(url).origin;
      return origin === "null" ? null : origin;
    } catch {
      return null;
    }
  };
  const want = originOf(frame?.src);
  const sameOrigin = want ? (frames ?? []).filter((item) => item.parentFrameId === parent && originOf(item.url) === want) : [];
  const children = sameOrigin.filter((item) => challengeFrameUrl(item.url, allow) || allowedUrl(item.url, allow));
  const index = frame?.frameIndex;
  if (!Number.isInteger(index) || index < 0 || !deps.frameSelfIndex) {
    const frameId = (deps.pickChallengeFrame ?? pickChallengeFrame)(frames, frame?.src, allow, parent);
    if (frameId !== undefined) return {frameId};
    if (!children.length) return {reason: sameOrigin.length ? "origin_not_allowed" : "no_match", candidates: 0};
    return {reason: children.length > 1 ? "ambiguous" : "no_match", candidates: children.length};
  }
  if (!children.length) return {reason: sameOrigin.length ? "origin_not_allowed" : "no_match", candidates: 0};
  const hits = [];
  for (const child of children) {
    const probe = await deps.inTab(tabId, deps.frameSelfIndex, [], child.frameId).catch(() => null);
    if (probe?.frameIndex === index && probe.origin === want) hits.push(child.frameId);
  }
  if (hits.length === 1) return {frameId: hits[0]};
  return {reason: hits.length ? "ambiguous" : "no_match", candidates: children.length};
}

/** Value-free detail for a refused focus check along a select route (#39): which level and why. */
export function routeFocusDetail(level, focus, step) {
  const num = (value) => (Number.isInteger(value) ? String(value) : "none");
  const state = !focus ? "unreadable" : focus.inFrame !== true ? "none" : focus.frameIndex !== step?.frameIndex ? "index_mismatch" : "match";
  const active = state === "none" && typeof focus?.active === "string" && /^[a-z0-9-]{1,24}$/.test(focus.active) ? ` active=${focus.active}` : "";
  return `focus=route level=${level} state=${state} want=${num(step?.frameIndex)} seen=${num(focus?.frameIndex)}${active}`;
}

/** Value-free detail for a refused focus check on the held select itself (#39). */
export function controlFocusDetail(state) {
  const fixed = (value) => (value === true ? "yes" : value === false ? "no" : "unknown");
  const active = typeof state?.active === "string" && /^[a-z0-9-]{1,24}$/.test(state.active) ? state.active : "unknown";
  return `focus=control active=${active} frame_focused=${fixed(state?.frameFocused)} open=${fixed(state?.open)}`;
}

/** The error for a refused frame pick, with only the fixed reason and a count as detail. */
export function framePickError(code, pick) {
  return Object.assign(new Error(code), {detail: `frame=${pick.reason} candidates=${pick.candidates}`});
}

/**
 * The frame a drag runs in (#31): the top page, an allowed child frame, or an
 * allowed challenge frame one level inside it, with both points in that frame's
 * coordinates. Each level must be the unique matching child of the level above
 * (pickChallengeFrame) and both points must land on the same frame. Nothing goes
 * deeper than two levels; anything unsure is drag_target_unavailable.
 */
export async function resolveDragFrames(deps, tabId, allow, x, y, toX, toY, screenshot = null) {
  const {inTab, getAllFrames, dragFramePoint} = deps;
  let probe = await inTab(tabId, dragFramePoint, [x, y, toX, toY, allow, screenshot]);
  if (probe?.reason) throw new Error(probe.reason);
  if (probe?.top === true) return {frameId: 0, x, y, toX, toY, path: []};
  const frames = (await getAllFrames(tabId)) ?? [];
  const path = [];
  let parent = 0;
  for (let depth = 0; depth < 2; depth++) {
    const frame = probe?.frame;
    if (!frame) throw new Error("drag_target_unavailable");
    const pick = await pickFrameAt(deps, tabId, frames, frame, allow, parent);
    if (pick.frameId === undefined) throw framePickError("drag_target_unavailable", pick);
    const frameId = pick.frameId;
    path.push({frameId, src: frame.src, frameIndex: frame.frameIndex, offsetX: frame.offsetX, offsetY: frame.offsetY});
    // One level down the probe may still pick an allowed nested frame; at the last level none.
    probe = await inTab(tabId, dragFramePoint, [frame.x, frame.y, frame.toX, frame.toY, depth === 0 ? allow : [], null], frameId);
    if (probe?.reason) throw new Error(probe.reason);
    if (probe?.top === true) return {frameId, x: frame.x, y: frame.y, toX: frame.toX, toY: frame.toY, path};
    parent = frameId;
  }
  throw new Error("drag_target_unavailable");
}

/** Whether two resolved drag routes are the same frames, srcs, offsets and points. */
export function sameDragRoute(a, b) {
  if (!a || !b || a.frameId !== b.frameId || a.path.length !== b.path.length) return false;
  if (!["x", "y", "toX", "toY"].every((k) => a[k] === b[k])) return false;
  return a.path.every((step, i) => step.frameId === b.path[i].frameId && step.src === b.path[i].src && step.frameIndex === b.path[i].frameIndex && step.offsetX === b.path[i].offsetX && step.offsetY === b.path[i].offsetY);
}

/**
 * The child frame that holds focus (#39). `top` is focusedFrameIndex from the top
 * frame; `children` are `{frame, probe}` with frameFocus run in each top-level child.
 * Exactly one child must have that index, an allowed URL and the matching origin;
 * otherwise `undefined`, and the caller refuses rather than falling back to the top.
 */
export function pickFocusedFrame(top, children, allow) {
  const index = top?.frameIndex;
  if (top?.inFrame !== true || !Number.isInteger(index) || index < 0) return undefined;
  const originOf = (url) => {
    try {
      return new URL(url).origin;
    } catch {
      return null;
    }
  };
  const matches = (children ?? []).filter(
    (child) => child?.frame?.parentFrameId === 0 && child.probe?.frameIndex === index,
  );
  if (matches.length !== 1) return undefined;
  const [{ frame, probe }] = matches;
  const frameOrigin = originOf(frame.url);
  if (!allowedUrl(frame.url, allow) || !frameOrigin || probe.origin !== frameOrigin) return undefined;
  return { frameId: frame.frameId, documentId: frame.documentId, origin: frameOrigin };
}

/**
 * True while a seat's tab is still what captureVisibleTab captures: the same
 * tab, the active one in its window, on one of its site's origins. Another
 * seat switching tabs during the capture's wait would otherwise hand this seat
 * that tab's unmasked page.
 */
export function capturesSeatTab(tab, tabId, allow) {
  return tab?.id === tabId && tab.active === true && allowedUrl(tab.url, allow);
}

/**
 * Whether a capture's RGBA pixels are all one colour: a page that hasn't drawn
 * yet, often white. Every 97th pixel is enough to tell.
 */
export function blankPixels(data) {
  for (let at = 0; at < data.length; at += 4 * 97)
    if (
      data[at] !== data[0] ||
      data[at + 1] !== data[1] ||
      data[at + 2] !== data[2] ||
      data[at + 3] !== data[3]
    )
      return false;
  return true;
}

/**
 * Where a tab is, for the Browser page: its http(s) origin and path only. The
 * query and fragment can carry tokens and the title is page text, so neither is kept.
 */
export function tabPlace(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return { origin: parsed.origin, path: parsed.pathname.slice(0, 200) };
  } catch {
    return null;
  }
}

/**
 * Whether a cookie belongs to a saved session for `host` (the site's start page
 * host): set on that host or on a parent domain of it, as ActAs requires.
 * Partitioned cookies are never saved.
 */
export function sessionCookieAllowed(cookie, host) {
  if (!cookie || typeof cookie.domain !== "string" || cookie.partitionKey !== undefined)
    return false;
  const domain = cookie.domain.replace(/^\./, "").toLowerCase();
  return domain.includes(".") && (domain === host || host.endsWith(`.${domain}`));
}

const SAME_SITE_OUT = { no_restriction: "None", lax: "Lax", strict: "Strict" };
const SAME_SITE_IN = { None: "no_restriction", Lax: "lax", Strict: "strict" };

/** A chrome.cookies cookie in storageState's shape (expires -1 for a session cookie). */
export function storageCookie(cookie) {
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    expires: cookie.session || cookie.expirationDate === undefined ? -1 : cookie.expirationDate,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    sameSite: SAME_SITE_OUT[cookie.sameSite] ?? "Lax",
  };
}

/** A saved cookie as chrome.cookies.set details, or undefined when it has expired or isn't the site's. */
export function chromeCookie(cookie, host, now = Date.now() / 1000) {
  if (!sessionCookieAllowed(cookie, host) || typeof cookie.name !== "string") return undefined;
  if (typeof cookie.expires === "number" && cookie.expires !== -1 && cookie.expires <= now)
    return undefined;
  const bare = cookie.domain.replace(/^\./, "");
  const path = typeof cookie.path === "string" && cookie.path.startsWith("/") ? cookie.path : "/";
  return {
    url: `https://${bare}${path}`,
    name: cookie.name,
    value: String(cookie.value ?? ""),
    // A host-only cookie is set without a domain, so it stays host-only.
    ...(cookie.domain.startsWith(".") ? { domain: cookie.domain } : {}),
    path,
    secure: cookie.secure === true,
    httpOnly: cookie.httpOnly === true,
    sameSite: SAME_SITE_IN[cookie.sameSite] ?? "unspecified",
    ...(typeof cookie.expires === "number" && cookie.expires !== -1
      ? { expirationDate: cookie.expires }
      : {}),
  };
}

/** Select only when no previous form submission is awaiting a screenshot. */
export async function runSelect(entry, perform) {
  if (entry.submitPending) throw new Error("submit_pending");
  const result = await perform();
  if (result.reason) throw new Error(result.reason);
  return { selected: true };
}

/** Dispatch a guarded selection on a native select or visible ARIA listbox. */
export async function runSelectionWith(deps, seat, site, x, y, option) {
  const { readySite, inTab, chrome, trustedMouse, prepareAriaSelection, guardAriaSelection, checkAriaSelection, discardAriaSelection } = deps;
      const deadline = Date.now() + 35_000;
      const requireTime = () => { if (Date.now() >= deadline) throw new Error("select_may_have_landed"); };
      const { entry, tab } = await readySite(seat, site);
      requireTime();
      if (entry.submitPending) throw new Error("submit_pending");
      const aria = await inTab(tab.id, prepareAriaSelection, [x, y, option, matchingScreenshot(entry, tab)]);
      requireTime();
      if (aria.ready) {
        let ariaDispatched = false;
        try {
          if (!aria.alreadySelected) {
            let armed = false, verdict;
            try {
              await trustedMouse(chrome.debugger, tab.id, async () => {
                requireTime();
                const current = await readySite(seat, site);
                requireTime();
                if (current.tab.id !== tab.id || current.tab.url !== tab.url) throw new Error("page_changed");
                if (current.entry.submitPending) throw new Error("submit_pending");
                const guard = await inTab(tab.id, guardAriaSelection, [aria.nonce, true]);
                if (!guard.armed) throw new Error(guard.reason || "guard_unarmed");
                armed = true;
                requireTime();
                return { x: aria.x, y: aria.y };
              }, "left");
            } finally { if (armed) verdict = await inTab(tab.id, guardAriaSelection, [aria.nonce, false]).catch(() => null); }
            if (!verdict || verdict.blocked !== false) throw new Error("select_may_have_landed");
            ariaDispatched = true;
          }
          const current = await readySite(seat, site);
          if (current.tab.id !== tab.id || current.tab.url !== tab.url) throw new Error("page_changed");
          const result = await inTab(tab.id, checkAriaSelection, [aria.nonce]);
          if (!result.selected) throw new Error(aria.alreadySelected ? (result.reason || "select_value_unchanged") : "select_observed_unverified");
          return { selected: true };
        } catch (error) {
          if (ariaDispatched && ["page_changed", "submit_pending"].includes(error?.message)) throw new Error("select_may_have_landed");
          throw error;
        } finally { await inTab(tab.id, discardAriaSelection, [aria.nonce]).catch(() => {}); }
      }
      if (aria.reason !== "select_not_found") throw new Error(aria.reason || "select_target_unavailable");
      return runTrustedSelectWith(deps, seat, site, x, y, option, deadline);
}

/** Select a held native control using only trusted mouse and key input. */
export async function runTrustedSelectWith(deps, seat, site, x, y, option, deadline = Date.now() + 35_000) {
  const { readySite, inTab, chrome, prepareSelection, checkSelectionTarget, checkSelectionResult, readInterruptedSelection, discardSelection, guardSelectionInput, guardSelectionKeys, trustedMouse, trustedKeyInput, focusHeldSelection, setHeldSelection, checkSettledSelection } = deps;
  // macOS shows the native popup outside the page, where trusted keys never reach it (#39).
  const setClosed = deps.setClosed === true && typeof focusHeldSelection === "function" && typeof setHeldSelection === "function";
  const settleMs = Number.isFinite(deps.settleMs) ? deps.settleMs : 750;
  const requireTime = () => { if (Date.now() >= deadline) throw new Error("select_may_have_landed"); };
  const { entry, tab } = await readySite(seat, site);
  requireTime();
  if (entry.submitPending) throw new Error("submit_pending");
  const held = await inTab(tab.id, prepareSelection, [x, y, option, matchingScreenshot(entry, tab), setClosed]);
  if (!held.ready || typeof held.nonce !== "string") throw new Error(held.reason || "select_target_unavailable");
  let inputStarted = false, holdStarted = false;
  try {
    requireTime();
    const validate = async (focused, popup = false, typing = false) => {
      requireTime();
      const current = await readySite(seat, site);
      if (current.tab.id !== tab.id || current.tab.url !== tab.url) throw new Error("page_changed");
      if (current.entry.submitPending) throw new Error("submit_pending");
      const result = await inTab(tab.id, checkSelectionTarget, [held.nonce, focused, popup, typing]);
      if (!result.ready) throw new Error(result.reason || "select_target_changed");
      requireTime();
    };
    if (!held.alreadySelected) {
      let armed = false, verdict;
      await deps.beginInputHold?.("selection", tab.id);
      holdStarted = true;
      try {
        await trustedMouse(chrome.debugger, tab.id, async () => {
          await validate(false);
          const guard = await inTab(tab.id, guardSelectionInput, [held.nonce, true, setClosed]);
          if (!guard.armed) throw new Error(guard.reason || "guard_unarmed");
          armed = true;
          requireTime();
          return {x, y};
        }, "left", 8_000, () => { inputStarted = true; });
      } finally { if (armed) verdict = await inTab(tab.id, guardSelectionInput, [held.nonce, false]).catch(() => null); }
      if (!verdict || verdict.blocked !== false) throw new Error("select_may_have_landed");
      if (setClosed) {
        // The press kept the popup shut; focus the closed select and set it once.
        requireTime();
        const focus = await inTab(tab.id, focusHeldSelection, [held.nonce]);
        if (!focus?.focused) throw new Error(focus?.reason || "select_focus_changed");
        await validate(true);
        requireTime();
        const set = await inTab(tab.id, setHeldSelection, [held.nonce]);
        if (!set?.set) throw new Error(set?.reason || "select_target_changed");
      } else if (held.steps) {
        let keyGuardArmed = false, keyVerdict;
        try {
          await validate(true, true);
          const guard = await inTab(tab.id, guardSelectionKeys, [held.nonce, true]);
          if (!guard.armed) throw new Error(guard.reason || "guard_unarmed");
          keyGuardArmed = true;
          for (let i = 0; i < held.steps; i++)
            await trustedKeyInput(chrome.debugger, tab.id, held.key, false, () => validate(true, true));
          await trustedKeyInput(chrome.debugger, tab.id, "Enter", false, () => validate(true, true));
        } finally {
          if (keyGuardArmed) keyVerdict = await inTab(tab.id, guardSelectionKeys, [held.nonce, false]).catch(() => null);
        }
        if (!keyVerdict || keyVerdict.blocked !== false) throw new Error("select_may_have_landed");
      } else {
        // Guard both dismissal and the one value-changing key against focus races.
        for (const [key, popup] of [["Escape", true], [held.key, false]]) {
          let armed = false, verdict;
          try {
            await validate(true, popup);
            const guard = await inTab(tab.id, guardSelectionKeys, [held.nonce, true, popup]);
            if (!guard.armed) throw new Error(guard.reason || "guard_unarmed");
            armed = true;
            await trustedKeyInput(chrome.debugger, tab.id, key, false, () => validate(true, popup));
          } finally { if (armed) verdict = await inTab(tab.id, guardSelectionKeys, [held.nonce, false]).catch(() => null); }
          if (!verdict || verdict.blocked !== false) throw new Error("select_may_have_landed");
        }
      }
    }
    const result = await inTab(tab.id, checkSelectionResult, [held.nonce, !held.alreadySelected]);
    if (!result.selected) throw new Error(result.reason || "select_value_unchanged");
    // A page may sync from or reset the select after the change (Apple, #39): success only if it holds.
    if (!held.alreadySelected && typeof checkSettledSelection === "function") {
      await new Promise(resolve => setTimeout(resolve, settleMs));
      const settled = await inTab(tab.id, checkSettledSelection, [held.nonce]);
      if (!settled?.selected) throw Object.assign(new Error(settled?.reason || "select_target_changed"), settled?.detail ? { detail: settled.detail } : {});
    }
    if (inputStarted) await deps.clearInputHold?.(tab.id);
    return {selected: true};
  } catch (error) {
    if (holdStarted && !inputStarted) await deps.clearInputHold?.(tab.id);
    if (inputStarted && typeof readInterruptedSelection === "function") {
      try {
        const current = await readySite(seat, site);
        if (current.tab.id === tab.id && current.tab.url === tab.url) {
          const readback = await inTab(tab.id, readInterruptedSelection, [held.nonce]);
          if (readback.available && readback.changed && typeof readback.option === "string") {
            const observed = new Error(error?.message === "select_target_changed" || !readback.intended ? "select_target_changed" : "select_observed_after_interruption");
            observed.detail = `${typeof error?.detail === "string" ? `${error.detail}. ` : ""}Selected option: ${JSON.stringify(readback.option)}.`;
            throw observed;
          }
          // Provably unchanged with the popup shut: nothing is in flight, so the tab need not stay held.
          if (error?.message === "select_value_unchanged" && readback.available && readback.changed === false && readback.open === false) await deps.clearInputHold?.(tab.id);
        }
      } catch (readbackError) {
        if (readbackError?.detail && ["select_observed_after_interruption", "select_target_changed"].includes(readbackError?.message)) throw readbackError;
      }
    }
    if (inputStarted && !["select_value_unchanged", "select_target_changed", "select_focus_changed", "select_popup_closed"].includes(error?.message)) throw new Error("select_may_have_landed");
    throw error;
  } finally { await inTab(tab.id, discardSelection, [held.nonce]).catch(() => {}); }
}

/** A minimized Chromium window cannot produce a reliable visible capture. */
export async function requireCaptureWindow(windows, windowId) {
  const window = await windows.get(windowId).catch(() => { throw new Error("page_unavailable"); });
  if (window.state === "minimized") throw new Error("window_minimized");
}

/** Classify only the committed page and any in-flight destination. */
export function tabReadiness(tab, allow, expired = false) {
  if (tab.pendingUrl && !allowedUrl(tab.pendingUrl, allow)) return "offsite";
  if (!tab.pendingUrl && allowedUrl(tab.url, allow)) return "ready";
  if (!tab.pendingUrl && !blankUrl(tab.url)) return "offsite";
  return expired ? "timeout" : "wait";
}

/**
 * What a session export may read from the seat's tab (#5). The site's cookies come
 * from the browser profile, so they are exported wherever the tab is; the start
 * origin's localStorage only from a tab committed on that origin. A tab that has left
 * the site's allowed origins exports cookies only, and the server keeps the saved
 * start-origin storage beside them, instead of the save failing.
 */
export function exportReadiness(tab, allow, startOrigin, expired = false) {
  const readiness = tabReadiness(tab, allow, expired);
  if (readiness === "offsite") return "cookies";
  if (readiness !== "ready") return readiness;
  try {
    return new URL(tab.url).origin === startOrigin ? "storage" : "cookies";
  } catch {
    return "cookies";
  }
}

/**
 * Brings the company's one window to the current Space without touching any
 * window: the seat's tab moves into a new unfocused window (macOS opens a new
 * window on the current Space), which becomes the one window. Every other site's
 * tab group follows it, so pages and sessions stay as they were, and the old
 * window is closed only once it is empty. The owner preview opens one new
 * window per browser launch.
 */
export async function movePreviewToNewWindow(chromeApi, state, tabId) {
  if (state.ownerPreviewMoved) return { windowId: state.windowId, reused: true };
  state.ownerPreviewMoved = true;
  const old = state.windowId;
  const { id: windowId } = await chromeApi.windows.create({
    tabId,
    focused: false,
    type: "normal",
  });
  state.windowId = windowId;
  for (const entry of Object.values(state.sites)) {
    // The moved tab left its group; a group that is now empty is gone.
    const moved =
      entry.groupId !== -1 &&
      (await chromeApi.tabGroups.move(entry.groupId, { windowId, index: -1 }).then(
        () => true,
        () => false,
      ));
    if (moved)
      await chromeApi.tabs.group({ tabIds: entry.tabIds, groupId: entry.groupId }).catch(() => {});
    else {
      entry.groupId = await chromeApi.tabs.group({
        tabIds: entry.tabIds,
        createProperties: { windowId },
      });
      await chromeApi.tabGroups.update(entry.groupId, { title: entry.title, color: "blue" });
    }
  }
  if (old === undefined || old === windowId) return { windowId, reused: false };
  for (const tab of await chromeApi.tabs.query({ windowId: old }))
    await chromeApi.tabs.move(tab.id, { windowId, index: -1 }).catch(() => {});
  const left = await chromeApi.windows.get(old, { populate: true }).catch(() => undefined);
  if (left && (left.tabs ?? []).length === 0) await chromeApi.windows.remove(old).catch(() => {});
  return { windowId, reused: false };
}

/** Poll outside the shared queue; a missing deadline never enables an unbounded wait. */
export async function pollKeyScan(attempt, baseline, queueDeadline, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  const start = now();
  const deadline = Number.isFinite(queueDeadline) ? Math.min(start + (baseline ? 3000 : 0), queueDeadline - 250) : start;
  let previous;
  for (;;) {
    let result;
    try { result = await attempt(); } catch (error) {
      if (previous && error?.message === "browser_timeout") return previous;
      throw error;
    }
    if (result.reason !== "page_key_not_found" || now() >= deadline) return result;
    previous = result;
    await sleep(Math.min(200, deadline - now()));
  }
}

/** The page already received key events, so failures must not invite a retry. */
export async function clickAfterKey(click) {
  try {
    const result = await click();
    return { pressed: true, submitted: result.submitted };
  } catch (error) {
    if (error?.message === "click_may_have_landed") throw error;
    throw new Error(error?.message === "debugger_busy" ? "key_sent_debugger_busy" : "key_sent_not_activated");
  }
}


// Trusted click orchestration uses injected browser operations so its frame path can be verified.
/** Rich input uses the same held-field and seat checks in production and the fixture. */
export async function guardedTrustedTypeWith(deps, seat, site, text, expectedTab, mask = false) {
  const { readySite, inTab: inAnyFrame, debuggerApi, prepareRichTyping, checkRichTyping, discardRichTyping, trustedRichInput, setPickerValue, focusTarget } = deps;
  const { tab, entry } = await readySite(seat, site);
  if (tab.id !== expectedTab.id || tab.url !== expectedTab.url) throw new Error("page_changed");
  // Focus inside an allowed child frame types there (#39); an unmatched frame is refused.
  const target = focusTarget ? await focusTarget(tab, entry?.allow ?? []) : { frameId: 0 };
  const inTab = (tabId, func, args = []) => inAnyFrame(tabId, func, args, target.frameId);
  const sameTarget = async (current) => {
    if (current.tab.id !== tab.id || current.tab.url !== tab.url) throw new Error("page_changed");
    if (!focusTarget) return;
    const now = await focusTarget(current.tab, current.entry?.allow ?? []).catch(() => null);
    if (!now || now.frameId !== target.frameId || now.documentId !== target.documentId) throw new Error("focus_changed");
  };
  const prepared = await inTab(tab.id, prepareRichTyping, [text, mask]);
  if (prepared.reason) throw new Error(prepared.reason);
  let result;
  if (prepared.mode === "picker" && typeof prepared.nonce === "string" && setPickerValue) {
    try {
      await sameTarget(await readySite(seat, site));
      result = await inTab(tab.id, setPickerValue, [prepared.nonce]);
    } finally { await inTab(tab.id, discardRichTyping, [prepared.nonce]).catch(() => {}); }
  } else if ((prepared.mode === "rich" || prepared.mode === "ordinary") && typeof prepared.nonce === "string") {
    const nonce = prepared.nonce;
    try {
      const validate = async () => {
        await sameTarget(await readySite(seat, site));
        const checked = await inTab(tab.id, checkRichTyping, [nonce]);
        if (!checked.ready) throw new Error(checked.reason || "focus_changed");
      };
      await trustedRichInput(debuggerApi, tab.id, text, validate, 8_000, prepared.mode === "ordinary");
      await new Promise((resolve) => setTimeout(resolve, 0));
      try {
        await validate();
        result = await inTab(tab.id, checkRichTyping, [nonce, true]);
      } catch { throw new Error("typing_may_have_landed"); }
      if (result.reason && result.reason !== "typing_mismatch") throw new Error("typing_may_have_landed");
    } finally { await inTab(tab.id, discardRichTyping, [nonce]).catch(() => {}); }
  } else throw new Error("focus_changed");
  if (result.reason) {
    const error = new Error(result.reason);
    if (Number.isSafeInteger(result.expectedLength) && Number.isSafeInteger(result.actualLength)) error.detail = `expected length ${result.expectedLength}, actual length ${result.actualLength}`;
    throw error;
  }
  return { typed: true };
}

export async function guardedTrustedClickWith(deps, seat, site, x, y, button, keyboard = false) {
  const {readySite, siteTab, inTab, updateEntry, chrome, clickAt, resolvePreparedClick, waitForPreparedLayout, centerPreparedClick, guardPreparedInput, guardVerdict, trustedMouse, observeDispatch, markDispatch, recordActualHit, recordSyntheticHit} = deps;
  // Leave room for the queue, dispatch, detach and guard cleanup within the
  // server's 90-second page call deadline, even if each later step stalls.
  const deadline = Date.now() + 35_000;
  const requireTime = () => { if (Date.now() >= deadline) throw new Error("browser_timeout"); };
  const {entry, tab} = await readySite(seat, site);
  button ??= "left";
  // A native context menu cannot be inspected and a middle click can open a
  // background tab; do not pretend either happened through synthetic events.
  if (button !== "left") throw new Error("target_button_unsupported");
  let result = await inTab(tab.id, clickAt, [x, y, button, !entry.submitPending, entry.allow, true, keyboard, false, false, entry.lastScreenshot?.tabId === tab.id ? entry.lastScreenshot : null]);
  let frameId;
  let frameSrc;
  // A challenge frame nested one level inside an allowed frame (#31), itself allowed or a provider the site lists.
  let nestedId;
  let nestedSrc;
  let frameIndex;
  let nestedIndex;
  if (result.reason === "challenge_frame") {
    frameSrc = result.frame.src;
    const frames = await chrome.webNavigation.getAllFrames({tabId: tab.id}).catch(() => []);
    frameIndex = result.frame.frameIndex;
    const pick = await pickFrameAt(deps, tab.id, frames, result.frame, entry.allow);
    if (pick.frameId === undefined) throw framePickError("inside_frame", pick);
    frameId = pick.frameId;
    result = await inTab(tab.id, clickAt, [result.frame.x, result.frame.y, button, !entry.submitPending, entry.allow, true], frameId);
    if (result.reason === "challenge_frame") {
      nestedSrc = result.frame.src;
      nestedIndex = result.frame.frameIndex;
      const nestedPick = await pickFrameAt(deps, tab.id, frames, result.frame, entry.allow, frameId);
      if (nestedPick.frameId === undefined) throw framePickError("inside_frame", nestedPick);
      nestedId = nestedPick.frameId;
      // No deeper: a frame inside the nested one is refused.
      result = await inTab(tab.id, clickAt, [result.frame.x, result.frame.y, button, !entry.submitPending, [], true], nestedId);
    }
  }
  if (result.reason === "picker_field_focused") return {clicked: true, submitted: false, target: result.focused === "select" ? "select (focused and closed for browser_select or browser_secret_fill; dropdown not opened)" : "input (focused for browser_type; picker not opened)"};
  if (result.reason) throw Object.assign(new Error(result.reason), result.detail ? {detail:result.detail} : {});
  let finalResult = result;
  let guarded = false;
  const guardedFrames = [];
  const guardResults = [];
  try { await trustedMouse(chrome.debugger, tab.id, async () => {
    const current = await siteTab(seat, site, {expired: true});
    if (!current || current.tab.id !== tab.id || current.tab.url !== tab.url) throw new Error("page_changed");
    const stable = await inTab(tab.id, waitForPreparedLayout);
    if (!stable.stable) throw new Error(stable.reason || "layout_unstable");
    let top = await inTab(tab.id, resolvePreparedClick, [entry.lastScreenshot?.tabId === tab.id ? entry.lastScreenshot : null]);
    if ((top.reason === "target_offscreen" || top.reason === "target_covered") && frameId === undefined) {
      const moved = await inTab(tab.id, centerPreparedClick);
      if (!moved.scrolled) throw new Error(moved.reason || "target_detached");
      const settled = await inTab(tab.id, waitForPreparedLayout);
      if (!settled.stable) throw new Error(settled.reason || "layout_unstable");
      top = await inTab(tab.id, resolvePreparedClick, [entry.lastScreenshot?.tabId === tab.id ? entry.lastScreenshot : null]);
    }
    if (top.reason) throw Object.assign(new Error(top.reason), top.cover || top.detail ? { detail: top.cover || top.detail } : {});
    if (frameId === undefined) {
      finalResult = await inTab(tab.id, clickAt, [top.x, top.y, button, !current.entry.submitPending, current.entry.allow, true, keyboard, true]);
      if (finalResult.reason) throw new Error(finalResult.reason);
      guarded = true;
      const guard = await inTab(tab.id, guardPreparedInput, [true]);
      if (!guard.armed) throw new Error(guard.reason || "guard_unarmed");
      if (finalResult.submits) await updateEntry(seat, site, current => (current.submitPending = true));
      requireTime();
      if (observeDispatch) await observeDispatch(tab.id, top.x, top.y, true);
      requireTime();
      return {x: top.x, y: top.y};
    }
    const frames = await chrome.webNavigation.getAllFrames({tabId: tab.id}).catch(() => []);
    const outer = await inTab(tab.id, clickAt, [top.x, top.y, button, !current.entry.submitPending, current.entry.allow, true, keyboard, true]);
    if (outer.reason !== "challenge_frame" || outer.frame.src !== frameSrc || outer.frame.frameIndex !== frameIndex) throw new Error("page_changed");
    if ((await pickFrameAt(deps, tab.id, frames, outer.frame, current.entry.allow)).frameId !== frameId) throw new Error("page_changed");
    guarded = true;
    const topGuard = await inTab(tab.id, guardPreparedInput, [true]);
    if (!topGuard.armed) throw new Error(topGuard.reason || "guard_unarmed");
    const innerStable = await inTab(tab.id, waitForPreparedLayout, [], frameId);
    if (!innerStable.stable) throw new Error(innerStable.reason || "layout_unstable");
    const inner = await inTab(tab.id, resolvePreparedClick, [entry.lastScreenshot?.tabId === tab.id ? entry.lastScreenshot : null], frameId);
    if (inner.reason) throw Object.assign(new Error(inner.reason), inner.cover || inner.detail ? { detail: inner.cover || inner.detail } : {});
    let dispatchX = top.frameOffsetX + inner.x, dispatchY = top.frameOffsetY + inner.y;
    if (nestedId === undefined) {
      finalResult = await inTab(tab.id, clickAt, [inner.x, inner.y, button, !current.entry.submitPending, [], true, false, true], frameId);
      if (finalResult.reason) throw new Error(finalResult.reason);
      guardedFrames.push(frameId);
      const frameGuard = await inTab(tab.id, guardPreparedInput, [true], frameId);
      if (!frameGuard.armed) throw new Error(frameGuard.reason || "guard_unarmed");
    } else {
      // The same checks one level down: the same nested frame, its src unchanged, offsets added (#31).
      const middle = await inTab(tab.id, clickAt, [inner.x, inner.y, button, !current.entry.submitPending, current.entry.allow, true, false, true], frameId);
      if (middle.reason !== "challenge_frame" || middle.frame.src !== nestedSrc || middle.frame.frameIndex !== nestedIndex) throw new Error("page_changed");
      if ((await pickFrameAt(deps, tab.id, frames, middle.frame, current.entry.allow, frameId)).frameId !== nestedId) throw new Error("page_changed");
      if (!Number.isFinite(inner.frameOffsetX) || !Number.isFinite(inner.frameOffsetY)) throw new Error("page_changed");
      guardedFrames.push(frameId);
      const middleGuard = await inTab(tab.id, guardPreparedInput, [true], frameId);
      if (!middleGuard.armed) throw new Error(middleGuard.reason || "guard_unarmed");
      const nestedStable = await inTab(tab.id, waitForPreparedLayout, [], nestedId);
      if (!nestedStable.stable) throw new Error(nestedStable.reason || "layout_unstable");
      const nested = await inTab(tab.id, resolvePreparedClick, [null], nestedId);
      if (nested.reason) throw Object.assign(new Error(nested.reason), nested.cover || nested.detail ? { detail: nested.cover || nested.detail } : {});
      finalResult = await inTab(tab.id, clickAt, [nested.x, nested.y, button, !current.entry.submitPending, [], true, false, true], nestedId);
      if (finalResult.reason) throw new Error(finalResult.reason);
      guardedFrames.push(nestedId);
      const nestedGuard = await inTab(tab.id, guardPreparedInput, [true], nestedId);
      if (!nestedGuard.armed) throw new Error(nestedGuard.reason || "guard_unarmed");
      dispatchX = top.frameOffsetX + inner.frameOffsetX + nested.x;
      dispatchY = top.frameOffsetY + inner.frameOffsetY + nested.y;
    }
    if (finalResult.submits) await updateEntry(seat, site, current => (current.submitPending = true));
    requireTime();
    if (observeDispatch) await observeDispatch(tab.id, dispatchX, dispatchY, true);
    requireTime();
    return {x: dispatchX, y: dispatchY};
  }, button, undefined, markDispatch); } finally { if (guarded) guardResults.push(await inTab(tab.id, guardPreparedInput, [false]).catch(() => null)); for (const guardedFrame of guardedFrames) guardResults.push(await inTab(tab.id, guardPreparedInput, [false], guardedFrame).catch(() => null)); if (recordActualHit) recordActualHit(guardResults); }
  const verdict = guardVerdict(guardResults);
  if (verdict) throw new Error(verdict);
  return {clicked: true, submitted: finalResult.submits === true, target: frameId === undefined ? finalResult.target : `frame ${finalResult.target}`};
}
