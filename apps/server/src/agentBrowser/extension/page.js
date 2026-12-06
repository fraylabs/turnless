// Portions adapted from Playwright, Copyright (c) Microsoft Corporation.
// Licensed under the Apache License, Version 2.0; see turnless/notices/playwright-1.60.0-LICENSE.
// Playwright and Puppeteer notices: turnless/notices/npm/playwright-core%401.60.0/NOTICE.
// Adapted from playwright-core/src/server/usKeyboardLayout.ts and chromium/crInput.ts.
// Functions run in the seat tab’s isolated world, mostly in the top frame.
// Click helpers also run in allowed challenge frames; masking and key scans read same-origin frames. Each is passed to
// chrome.scripting.executeScript on its own, so none may use anything outside
// its body. trustedMouse, trustedRichInput and guardVerdict are background-only helpers.
// Left clicks and rich typing use short-lived trusted input.

/**
 * Rectangles to black out of a screenshot, in CSS pixels of the top frame:
 * password fields, card number, expiry, CVC and cardholder name fields, fields Turnless filled
 * privately, and any key-like text or field value, in the page, its open and closed shadow roots and its
 * same-origin frames. A key-like run is 40 or more letters, digits or
 * _ - . / + = (so JWTs and AWS secret keys too; masking too much is fine). A
 * frame it can't look into (another origin's) is blacked out whole, unless it
 * is a known challenge provider's (Turnstile, hCaptcha, Arkose, reCAPTCHA) on
 * an origin the site allows, so the seat can see whether it wants a click.
 * Text that never renders (script, style, noscript, template) is skipped.
 *
 * If the walk can't finish it returns `failed` instead of rects, so no image
 * is taken: the step it was on, the error's name and counts, never page text.
 */
export function maskRects(allow = []) {
  const key = /[A-Za-z0-9_\-./+=]{40,}/g;
  const rects = [];
  const unrendered = new Set(["script", "style", "noscript", "template"]);
  const walked = { elements: 0, texts: 0, shadows: 0, unreadable: 0, frames: 0 };
  let phase = "start";
  const add = (rect, dx = 0, dy = 0) => {
    if (rect.width <= 0 || rect.height <= 0) return;
    const left = rect.left + dx;
    const top = rect.top + dy;
    if (top + rect.height < 0 || left + rect.width < 0 || top > innerHeight || left > innerWidth)
      return;
    rects.push([left - 2, top - 2, rect.width + 4, rect.height + 4]);
  };
  // Unreadable child frames of the top document the background may walk on its own.
  const openFrames = [];
  // A masked typing's field the page has replaced (#39): the new element with the same
  // id, name or autocomplete, or else the same place in the same form, inherits the mark.
  // If none matches, the whole form is masked, or the whole frame when the form is gone too.
  const lostSlots = [];
  for (const slot of globalThis.__turnlessMaskSlots ?? []) {
    const old = slot.ref.deref();
    if (old?.isConnected) continue;
    const kept = slot.root.deref();
    const root = kept && (kept.nodeType === 9 || kept.host?.isConnected) ? kept : document;
    const controls = (scope) => [...scope.querySelectorAll('input:not([type="hidden"]),textarea,[contenteditable]:not([contenteditable="false"])')];
    const forms = [...root.querySelectorAll("form")];
    const form = slot.form && (forms.find((f) => slot.form.id && f.id === slot.form.id) ?? forms.find((f) => slot.form.name && f.getAttribute("name") === slot.form.name) ?? forms[slot.form.index] ?? null);
    const all = controls(root);
    const named = (attr, want) => want && all.find((field) => field.tagName === slot.tag && (attr === "id" ? field.id : (field.getAttribute(attr) || "").toLowerCase()) === want);
    const next = named("id", slot.id) || named("name", slot.name.toLowerCase()) || (slot.autocomplete && !/^(on|off)$/.test(slot.autocomplete) && named("autocomplete", slot.autocomplete)) ||
      (slot.form ? (form ? controls(form)[slot.index] : undefined) : all[slot.index]);
    if (next) {
      (globalThis.__turnlessFilled ??= new WeakSet()).add(next);
      (globalThis.__turnlessMaskTyped ??= new WeakSet()).add(next);
      slot.ref = new WeakRef(next);
    } else lostSlots.push(form);
  }
  const filled = globalThis.__turnlessFilled;
  // Shadow roots attach only to HTML elements, and openOrClosedShadowRoot throws on
  // anything else (inline SVG, MathML), so those are skipped. An HTML element it
  // still can't read is blacked out whole (`undefined`), as a closed frame is.
  const shadowOf = (element) => {
    if (element.namespaceURI !== "http://www.w3.org/1999/xhtml") return null;
    try {
      return (
        globalThis.chrome?.dom?.openOrClosedShadowRoot?.(element) ?? element.shadowRoot ?? null
      );
    } catch {
      return undefined;
    }
  };
  // Only the provider's own challenge page, and only when the site lists its origin.
  const challenge = (src) => {
    let url;
    try {
      url = new URL(src, location.href);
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
  };
  const keyLike = (text) => {
    key.lastIndex = 0;
    return key.test(text);
  };
  // A card field (cardholder name included, as card-name fills it) by its autocomplete token or hosted Stripe Checkout's names, filled or not.
  const card = (field) =>
    /(?:^|\s)cc-(?:number|exp|exp-month|exp-year|csc|name)(?:\s|$)/i.test(
      field.getAttribute("autocomplete") || "",
    ) ||
    ["cardNumber", "cardExpiry", "cardCvc"].some(
      (name) => field.name === name || field.id === name,
    );
  // Labels and identifiers are checked in-process only; their text is never returned.
  const normalizedLabel = (text) => String(text ?? "").replace(/([a-z])([A-Z])/g, "$1 $2");
  const birthCue = (text) => /(?:^|[^a-z])(?:birth(?:day|date)?|bday|dob)(?:$|[^a-z])/i.test(normalizedLabel(text));
  const datePart = (text) => /(?:^|[^a-z])(?:date|month|day|year)(?:$|[^a-z])/i.test(normalizedLabel(text));
  const birthdayControl = (field, root) => {
    const labels = ["aria-label", "name", "id", "title", "autocomplete", "data-e2e", "data-testid"]
      .map((attribute) => field.getAttribute(attribute) || "");
    for (const label of field.labels || []) labels.push(label.textContent || "");
    const enclosing = field.closest?.("label");
    if (enclosing) labels.push(enclosing.textContent || "");
    for (const id of (field.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean)) {
      const label = root.getElementById?.(id) ?? field.ownerDocument?.getElementById?.(id);
      if (label) labels.push(label.textContent || "");
    }
    if (field.getAttribute("role") === "button" || field.getAttribute("role") === "combobox")
      labels.push(field.textContent || "");
    if (labels.some(birthCue)) return true;
    if (!labels.some(datePart)) return false;
    // Generic date parts count only in a birthday form, fieldset or group.
    for (const selector of ["form", "fieldset", '[role="group"]']) {
      const group = field.closest?.(selector);
      if (!group) continue;
      const context = [group.textContent || "", group.getAttribute("aria-label") || ""];
      for (const id of (group.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean)) {
        const label = root.getElementById?.(id) ?? field.ownerDocument?.getElementById?.(id);
        if (label) context.push(label.textContent || "");
      }
      if (context.some(birthCue)) return true;
    }
    return false;
  };
  // A split code group (#39): boxes of maxlength 1 sharing a parent (up to four levels,
  // never past the form), or a run of 4 to 8 one-time-code or numeric inputs that hold
  // at most one character each. Inlined because each function is injected alone.
  const codeBoxes = (element) => {
    const plain = (input) => input instanceof HTMLInputElement && !input.disabled &&
      ["text", "tel", "number", "password"].includes((input.type || "text").toLowerCase());
    const single = (input) => plain(input) && input.maxLength === 1;
    const numeric = (input) => plain(input) && input.maxLength <= 1 &&
      (/(?:^|\s)one-time-code(?:\s|$)/i.test(input.getAttribute("autocomplete") || "") || (input.getAttribute("inputmode") || "").toLowerCase() === "numeric");
    if (!single(element) && !numeric(element)) return null;
    let node = element.parentElement;
    for (let depth = 0; node && depth < 4; depth++, node = node.parentElement) {
      const inputs = [...node.querySelectorAll("input")];
      const singles = inputs.filter(single);
      if (single(element) && singles.length >= 2) return singles;
      const run = inputs.filter(numeric);
      if (run.length >= 4 && run.length <= 8) return run;
      if (node.tagName === "FORM") break;
    }
    return single(element) ? [element] : null;
  };
  // Every box of a split code group once any box in it is filled.
  const groupFilled = (field) => {
    if (!filled || !(field instanceof HTMLInputElement)) return false;
    const boxes = codeBoxes(field);
    return Boolean(boxes && boxes.length > 1 && boxes.some((box) => filled.has(box)));
  };
  // `root` is a document or shadow root; (dx, dy) places its viewport in the top frame's.
  const visit = (root, dx, dy, depth) => {
    phase = "fields";
    for (const field of root.querySelectorAll("input, textarea, [contenteditable]")) {
      const type = (field.getAttribute("type") || "").toLowerCase();
      const value = "value" in field ? String(field.value) : (field.textContent ?? "");
      if (
        type === "password" ||
        (value !== "" && /^(date|time|month|week|datetime-local)$/.test(type)) ||
        filled?.has(field) ||
        card(field) ||
        /password|one-time-code/i.test(field.getAttribute("autocomplete") || "") ||
        /(?:^|\s)bday(?:-(?:day|month|year))?(?:\s|$)/i.test(field.getAttribute("autocomplete") || "") ||
        keyLike(value) ||
        groupFilled(field)
      )
        add(field.getBoundingClientRect(), dx, dy);
    }
    for (const control of root.querySelectorAll('select, [role="combobox"], [role="listbox"], [role="button"], div[aria-haspopup], div[data-e2e], div[data-testid]')) {
      if (!filled?.has(control) && !birthdayControl(control, root)) continue;
      add(control.getBoundingClientRect(), dx, dy);
      // An expanded custom dropdown can render its list outside the control.
      for (const id of `${control.getAttribute("aria-controls") || ""} ${control.getAttribute("aria-owns") || ""}`.split(/\s+/).filter(Boolean)) {
        const popup = root.getElementById?.(id) ?? control.ownerDocument?.getElementById?.(id);
        if (popup) add(popup.getBoundingClientRect(), dx, dy);
      }
    }
    phase = "text";
    const doc = root.ownerDocument ?? root;
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      walked.texts += 1;
      const text = node.nodeValue ?? "";
      if (text.length < 40 || unrendered.has(node.parentNode?.localName)) continue;
      key.lastIndex = 0;
      for (const match of text.matchAll(key)) {
        const range = doc.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        for (const rect of range.getClientRects()) add(rect, dx, dy);
      }
    }
    for (const element of root.querySelectorAll("*")) {
      walked.elements += 1;
      // A filled custom-list trigger may be a plain div with no role (#39, Google's month).
      if (filled?.has(element)) add(element.getBoundingClientRect(), dx, dy);
      phase = "shadow";
      const shadow = shadowOf(element);
      if (shadow === undefined) {
        walked.unreadable += 1;
        add(element.getBoundingClientRect(), dx, dy);
      } else if (shadow) {
        walked.shadows += 1;
        visit(shadow, dx, dy, depth);
      }
      if (element.tagName !== "IFRAME" && element.tagName !== "FRAME") continue;
      phase = "frames";
      const box = element.getBoundingClientRect();
      let inner = null;
      try {
        inner = element.contentDocument;
      } catch {}
      if (!inner && challenge(element.src)) continue;
      if (!inner || depth >= 8) {
        // Another origin's frame (or one too deep) can't be read, so none of it is shown.
        walked.frames += 1;
        const at = rects.length;
        add(box, dx, dy);
        // The background may walk a top-level child frame itself and show it when the
        // site allows its origin; it finds the frame by its index in window.frames.
        // Any error here only leaves the frame black.
        if (!inner && depth === 0 && root === document && rects.length === at + 1) try {
          const style = getComputedStyle(element);
          const padX = parseFloat(style.paddingLeft || "0") + parseFloat(style.paddingRight || "0");
          const padY = parseFloat(style.paddingTop || "0") + parseFloat(style.paddingBottom || "0");
          let index = -1;
          try {
            for (let j = 0; j < window.length; j += 1)
              if (window.frames[j] === element.contentWindow) index = index === -1 ? j : -2;
          } catch {
            index = -1;
          }
          // A scaled or rotated frame's box differs from its layout size; it stays black.
          const plain =
            Math.abs(box.width - element.offsetWidth) <= 1 &&
            Math.abs(box.height - element.offsetHeight) <= 1;
          if (index >= 0 && plain)
            openFrames.push({
              index,
              rect: at,
              content: [
                box.left + element.clientLeft + parseFloat(style.paddingLeft || "0"),
                box.top + element.clientTop + parseFloat(style.paddingTop || "0"),
                element.clientWidth - padX,
                element.clientHeight - padY,
              ],
            });
        } catch {}
        continue;
      }
      const style = getComputedStyle(element);
      visit(
        inner,
        dx + box.left + element.clientLeft + parseFloat(style.paddingLeft || "0"),
        dy + box.top + element.clientTop + parseFloat(style.paddingTop || "0"),
        depth + 1,
      );
    }
  };
  try {
    visit(document, 0, 0, 0);
  } catch (error) {
    // Only a DOM or JS error name such as TypeError or IndexSizeError, never its message.
    const name = String(error?.name ?? "");
    return { failed: { phase, error: /^[A-Za-z]{1,40}$/.test(name) ? name : "other", ...walked } };
  }
  // Run inside a child of the top frame, its index in the top's window.frames.
  let frameIndex = null;
  try {
    if (window.parent !== window && window.parent === window.top) {
      for (let j = 0; j < window.parent.length; j += 1)
        if (window.parent[j] === window) frameIndex = frameIndex === null ? j : -1;
    }
  } catch {
    frameIndex = null;
  }
  // No match for a replaced masked field: hide its whole form, or the whole frame.
  for (const form of lostSlots) add(form?.isConnected ? form.getBoundingClientRect() : { left: 0, top: 0, width: innerWidth, height: innerHeight });
  return {
    rects,
    walked,
    blackedOutFrames: walked.frames,
    openFrames,
    frameIndex,
    width: innerWidth,
    height: innerHeight,
    outer: [globalThis.outerWidth, globalThis.outerHeight],
    dpr: globalThis.devicePixelRatio,
    origin: location.origin,
  };
}

/**
 * A click at CSS pixel (x, y).
 */
/**
 * Waits, at most `limitMs`, for the page to finish loading, draw two frames and
 * then stop changing its DOM for `quietMs`. Chrome runs animation frames only
 * for a tab it shows, so a tab just brought to the front is captured once it has
 * painted; and a dashboard whose page has loaded but whose app is still drawing
 * behind its loading mark is captured once it has drawn. Attribute changes (a
 * spinner turning) don't count as change.
 */
export function settle(limitMs, quietMs = 0) {
  return new Promise((resolve) => {
    let changedAt = performance.now();
    const observer = new MutationObserver(() => (changedAt = performance.now()));
    observer.observe(document, { childList: true, subtree: true, characterData: true });
    let quietTimer;
    const done = (painted) => {
      clearTimeout(timer);
      clearTimeout(quietTimer);
      observer.disconnect();
      resolve({
        painted,
        loaded: document.readyState === "complete",
        quietMs: Math.round(performance.now() - changedAt),
      });
    };
    const timer = setTimeout(() => done(false), limitMs);
    const quiet = () => {
      const left = quietMs - (performance.now() - changedAt);
      if (left <= 0) done(true);
      else quietTimer = setTimeout(quiet, left);
    };
    const frames = () => requestAnimationFrame(() => requestAnimationFrame(quiet));
    if (document.readyState === "complete") frames();
    else window.addEventListener("load", frames, { once: true });
  });
}

/**
 * Where the page's own boot stands, as names and counts only: its load state and
 * age, its storage sizes and whether a service worker controls it. Never a URL,
 * a value or page text.
 */
export async function pageState() {
  let localStorageKeys = null;
  try {
    localStorageKeys = window.localStorage.length;
  } catch {}
  let indexedDbs = null;
  try {
    indexedDbs = (await indexedDB.databases()).length;
  } catch {}
  let serviceWorker = null;
  try {
    serviceWorker = Boolean(navigator.serviceWorker?.controller);
  } catch {}
  return {
    readyState: document.readyState,
    ageMs: Math.round(performance.now()),
    localStorageKeys,
    indexedDbs,
    serviceWorker,
  };
}

export function clickAt(x, y, button, allow = [], prepare = false, keyboard = false, preserve = false, reportHit = false, screenshot = null) {
  if (screenshot && !keyboard && !preserve && Number.isFinite(screenshot.width) && Number.isFinite(screenshot.height) && Number.isFinite(innerWidth) && Number.isFinite(innerHeight) && (screenshot.width !== innerWidth || screenshot.height !== innerHeight)) {
    const n = value => Math.round(Math.max(0, Math.min(1000000, value)));
    const frac = value => Number.isFinite(value) ? Math.round(Math.max(0, Math.min(1000, value))*100)/100 : null;
    return {clicked:false, reason:"viewport_changed", detail:`screenshot=${n(screenshot.width)}x${n(screenshot.height)} viewport=${n(innerWidth)}x${n(innerHeight)} prepare=${JSON.stringify({inner:[n(innerWidth),n(innerHeight)],outer:[Number.isFinite(globalThis.outerWidth)?n(globalThis.outerWidth):null,Number.isFinite(globalThis.outerHeight)?n(globalThis.outerHeight):null],dpr:frac(globalThis.devicePixelRatio)})}`};
  }
  // Descend through open and closed shadow roots (web components keep their
  // real input inside one); inlined because each function is injected alone.
  const shadowOf = (element) => {
    if (element?.namespaceURI !== "http://www.w3.org/1999/xhtml") return null;
    try {
      return (
        globalThis.chrome?.dom?.openOrClosedShadowRoot?.(element) ?? element.shadowRoot ?? null
      );
    } catch {
      return null;
    }
  };
  let target = document.elementFromPoint(x, y);
  for (let depth = 0; target && depth < 32; depth++) {
    const root = shadowOf(target);
    const inner = root?.elementFromPoint?.(x, y);
    if (!inner || inner === target || inner.getRootNode?.() !== root) break;
    target = inner;
  }
  if (!target) return { clicked: false, reason: "nothing_at_point" };
  // Which option lists were already open before this click: a private birth
  // fill holds only one that opens after it (#39). Top frame only.
  if (prepare && !preserve && typeof window !== "undefined" && window === window.top) {
    const before = new WeakSet();
    for (const list of document.querySelectorAll('[role="listbox"]')) {
      const rect = list.getBoundingClientRect();
      const style = getComputedStyle(list);
      if (rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden") before.add(list);
    }
    globalThis.__turnlessListWatch = { before, target };
  }
  // Only promote a zero-sized radio/checkbox to an associated visible owner
  // that contains the original click point. All ordinary guards run on it.
  let retargetedControl;
  const controlCandidate = preserve ? globalThis.__turnlessPreparedClick?.target : target;
  if (prepare && controlCandidate?.tagName === "INPUT" && /^(radio|checkbox)$/i.test(controlCandidate.type || "")) {
    const box = controlCandidate.getBoundingClientRect();
    if (box.width === 0 && box.height === 0) {
      // A collapse between resolution and re-preparation invalidates the hit.
      if (preserve) return { clicked: false, reason: "target_replaced" };
      const candidates = [...(controlCandidate.labels || []), controlCandidate.closest?.('[role="radio"],[role="button"],[role="tab"]')].filter(Boolean);
      const owner = candidates.find(candidate => {
        const r = candidate.getBoundingClientRect();
        return candidate.isConnected && candidate.checkVisibility?.({checkOpacity:true,checkVisibilityCSS:true}) !== false && (!preserve || target === candidate || candidate.contains?.(target)) && Number.isFinite(r.left) && Number.isFinite(r.top) && Number.isFinite(r.width) && Number.isFinite(r.height) && r.width > 0 && r.height > 0 && x >= r.left && x < r.left + r.width && y >= r.top && y < r.top + r.height;
      });
      if (owner) { retargetedControl = controlCandidate; target = owner; }
    }
  }
  const originalOwner = preserve && globalThis.__turnlessPreparedClick?.semanticOwner;
  if (originalOwner && (!originalOwner.isConnected || !globalThis.__turnlessPreparedClick.target?.isConnected)) return { clicked: false, reason: "target_detached" };
  if (originalOwner && globalThis.__turnlessPreparedClick.target?.closest?.("button") !== originalOwner)
    return { clicked: false, reason: "target_replaced" };
  if (preserve && !retargetedControl && globalThis.__turnlessPreparedClick?.target !== target) {
    const original = globalThis.__turnlessPreparedClick?.target;
    const group = original?.closest?.('label,[role="button"]');
    const controls = 'button,input,select,textarea,a[href],[role="radio"],[role="tab"],[role="option"],[role="menuitem"],[role="link"]';
    const hitControl = target.closest?.(controls), originalControl = original?.closest?.(controls);
    const same = group && ["LABEL", "SPAN", "SVG"].includes(String(target.tagName).toUpperCase()) && target.closest?.('label,[role="button"]') === group && (hitControl === originalControl || (group.control === original && !hitControl));
    if (!original?.isConnected) return { clicked: false, reason: "target_detached" };
    if (!same) return { clicked: false, reason: "target_replaced" };
    target = original;
  }
  if (keyboard && (!globalThis.__turnlessKeyTarget?.isConnected || !(target === globalThis.__turnlessKeyTarget || globalThis.__turnlessKeyTarget.contains(target)))) return { clicked: false, reason: "key_target_changed" };
  if (target.tagName === "IFRAME" || target.tagName === "FRAME") {
    // Only a frame the site allows (the ones screenshots show) is clicked, by
    // the background in that frame at its own coordinates.
    let url;
    try {
      url = new URL(target.src, location.href);
    } catch {
      return { clicked: false, reason: "inside_frame" };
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
    // Also a frame on any origin the site allows (#31), which screenshots now show.
    const web = url.protocol === "https:" || url.protocol === "http:";
    if (!(provider || web) || !allow.some((pattern) => new RegExp(pattern).test(url.href)))
      return { clicked: false, reason: "inside_frame" };
    const box = target.getBoundingClientRect();
    const style = getComputedStyle(target);
    if (prepare) {
      const role = target.getAttribute?.("role");
      const targetRole = ["button","radio","tab","slider","link","option","menuitem"].includes(role) ? role : "other";
      globalThis.__turnlessPreparedClick = { target, dx: x - box.left, dy: y - box.top, beforeWidth:box.width, beforeHeight:box.height, diagnosticX:x, diagnosticY:y, targetTag:target.tagName === "IFRAME" ? "iframe" : "other", targetRole };
    }
    // The frame's one index in this window's frames: how a sibling with the same URL is told apart (#31).
    let frameIndex = -1;
    const win = target.contentWindow;
    if (win) for (let j = 0; j < window.length; j += 1) if (window[j] === win) frameIndex = frameIndex === -1 ? j : -2;
    return {
      clicked: false,
      reason: "challenge_frame",
      frame: {
        src: url.href,
        frameIndex,
        x: x - box.left - target.clientLeft - parseFloat(style.paddingLeft || "0"),
        y: y - box.top - target.clientTop - parseFloat(style.paddingTop || "0"),
      },
    };
  }
  if (prepare) {
    const control = target.closest?.("select, input, label") ?? target;
    const actual = control.tagName === "LABEL" ? control.control : control;
    // A date or time input is focused without a click, so its native picker
    // never opens; browser_type then sets its ISO value (#25). A native
    // dropdown is focused the same way, closed, for browser_select or a
    // private birth fill (#39).
    const dropdown = actual?.tagName === "SELECT";
    if (!preserve && !keyboard && (dropdown || (actual?.tagName === "INPUT" && /^(date|time|datetime-local|month|week)$/i.test(actual.type || "")))) {
      if (actual.disabled || actual.readOnly) return { clicked: false, reason: "field_read_only" };
      actual.focus?.({ preventScroll: true });
      return actual.getRootNode().activeElement === actual ? { clicked: false, reason: "picker_field_focused", focused: dropdown ? "select" : "input" } : { clicked: false, reason: "native_picker_refused" };
    }
    if (actual?.tagName === "SELECT" || (actual?.tagName === "INPUT" && /^(file|color|date|time|datetime-local|month|week)$/i.test(actual.type || "")))
      return { clicked: false, reason: "native_picker_refused" };
  }
  const submitter = target.closest("button, input[type=submit], input[type=image]");
  const submits =
    submitter !== null &&
    submitter.form !== null &&
    (submitter.tagName !== "BUTTON" || (submitter.getAttribute("type") || "submit") === "submit");
  const previous = preserve && globalThis.__turnlessPreparedClick;
  const pseudoGeometry = el => {
    try {
      const r = el.getBoundingClientRect(), parent = el.offsetParent;
      if (el.tagName !== "BUTTON" || r.width !== 0 || r.height !== 0 || !parent?.isConnected) return null;
      const b = parent.getBoundingClientRect();
      const rect = [r.left,r.top,r.width,r.height,b.left,b.top,b.width,b.height];
      if (!rect.every(Number.isFinite) || b.width < 0 || b.height < 0) return null;
      const styles = ["::before", "::after"].map(name => {
        const css = getComputedStyle(el,name);
        return [css.content !== "none" && css.content !== "normal",css.position,css.left,css.top,css.right,css.bottom,css.width,css.height,css.transform,css.pointerEvents,css.visibility,css.display];
      });
      if (!styles.some(style => style[0] && style[1] === "absolute")) return null;
      return {parent,rect,styles,form:el.form,type:el.type};
    } catch { return null; }
  };
  const samePseudo = (a,b) => !!a && !!b && a.parent === b.parent && a.form === b.form && a.type === b.type && a.rect.every((v,i) => v === b.rect[i]) && a.styles.every((v,i) => v.every((item,j) => item === b.styles[i][j]));
  if (previous?.pseudo && !samePseudo(previous.pseudo, pseudoGeometry(target))) return { clicked: false, reason: "target_replaced" };
  if (previous?.retargetedControl) {
    const control = previous.retargetedControl;
    const related = Array.from(control.labels || []).includes(target) || (target.contains?.(control) && ["radio","button","tab"].includes(target.getAttribute?.("role")));
    if (!control.isConnected) return { clicked: false, reason: "target_detached" };
    if (!related || control.type !== previous.retargetedType || control.form !== previous.retargetedForm) return { clicked: false, reason: "target_replaced" };
  }
  if (previous && Object.prototype.hasOwnProperty.call(previous, "submits") &&
      ((target.closest?.("button") || null) !== previous.buttonOwner || submits !== previous.submits))
    return { clicked: false, reason: "target_replaced" };
  if (prepare) {
    const box = target.getBoundingClientRect();
    // Record a passive span's actual button ancestor at preparation, so a
    // later layout change cannot promote a reparented node into a new control.
    const semanticOwner = target.tagName === "SPAN" && !target.closest?.('input,select,textarea,a[href],[contenteditable],[role="slider"],[role="textbox"],[role="spinbutton"]') ? target.closest?.("button") : undefined;
    const buttonOwner = target.closest?.("button") || null;
    const targetTag = ["BUTTON","DIV","SPAN","INPUT","LABEL","A","CANVAS","IMG","VIDEO","IFRAME"].includes(target.tagName) ? target.tagName.toLowerCase() : "other";
    const targetRole = target.getAttribute?.("role");
    const safeRole = ["button","radio","tab","slider","link","option","menuitem"].includes(targetRole) ? targetRole : "other";
    const nestedControlSelector = 'button,input,select,textarea,a[href],[role="button"],[role="radio"],[role="tab"],[role="option"],[role="menuitem"],[role="link"]';
    globalThis.__turnlessPreparedClick = { pseudo:previous?.pseudo || pseudoGeometry(target), choice:retargetedControl || previous?.retargetedControl ? "retarget" : previous?.choice || "raw", nestedControlSelector, target, dx: x - box.left, dy: y - box.top, pointX:x, pointY:y, beforeWidth:box.width, beforeHeight:box.height, targetTag, targetRole:safeRole, semanticOwner, buttonOwner, submits, retargetedControl: retargetedControl || previous?.retargetedControl, retargetedType:retargetedControl?.type || previous?.retargetedType, retargetedForm:retargetedControl ? retargetedControl.form : previous?.retargetedForm };
    return { clicked: true, submits, target: target.tagName.toLowerCase() };
  }
  return { clicked: false, reason: "trusted_input_required" };
}

// A late attach must be detached before another action attaches to that tab.
const pendingDebuggerCleanup = new Map();
const lastDebuggerDetach = new Map();
export function debuggerDetachAge(tabId) {
  const at = lastDebuggerDetach.get(tabId);
  return at === undefined ? null : Math.round(Math.max(0, Math.min(3600000, Date.now() - at)));
}
export function notedDetach(debuggerApi, target) {
  return debuggerApi.detach(target).then(value => { if (lastDebuggerDetach.size >= 256) lastDebuggerDetach.delete(lastDebuggerDetach.keys().next().value); lastDebuggerDetach.set(target.tabId, Date.now()); return value; });
}
export function trackDebuggerCleanup(target, cleanup) {
  pendingDebuggerCleanup.set(target.tabId, cleanup);
  cleanup.then(() => { if (pendingDebuggerCleanup.get(target.tabId) === cleanup) pendingDebuggerCleanup.delete(target.tabId); }, () => {});
}
export function cleanLateDebuggerAttach(debuggerApi, target, attaching) {
  trackDebuggerCleanup(target, attaching.then(() => notedDetach(debuggerApi, target), () => {}));
}
export function waitForDebuggerCleanup(tabId) { return pendingDebuggerCleanup.get(tabId) ?? Promise.resolve(); }

/** Attach only for a single mouse action, then detach even if validation or input fails. */
export async function trustedMouse(debuggerApi, tabId, point, button, timeoutMs = 8_000, onDispatch = undefined, options = {}) {
  if (button !== "left") throw new Error("target_button_unsupported");
  const target = { tabId };
  const bounded = async (promise) => {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("browser_timeout")), timeoutMs); })]);
    } finally { clearTimeout(timer); }
  };
  try { await bounded(pendingDebuggerCleanup.get(tabId) ?? Promise.resolve()); } catch { throw new Error("debugger_busy"); }
  const attaching = debuggerApi.attach(target, "1.3");
  try { await bounded(attaching); } catch { cleanLateDebuggerAttach(debuggerApi, target, attaching); throw new Error("debugger_busy"); }
  let inputStarted = false;
  // A plain click whose handler opens a file chooser (#40): intercept it so no
  // native dialog is left open, then report it. Detaching cancels the chooser.
  let chooserListener, choosers = 0, chooserSeen, intercepting = false;
  try {
    if (options.blockChooser) {
      chooserListener = (source, method) => { if (source.tabId === tabId && method === "Page.fileChooserOpened") { choosers++; chooserSeen?.(); } };
      debuggerApi.onEvent?.addListener(chooserListener);
      await bounded(debuggerApi.sendCommand(target, "Page.enable"));
      await bounded(debuggerApi.sendCommand(target, "Page.setInterceptFileChooserDialog", { enabled: true }));
      intercepting = true;
    }
    const { x, y } = await point();
    inputStarted = true;
    onDispatch?.(x, y);
    await bounded(debuggerApi.sendCommand(target, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: 1 }));
    await bounded(debuggerApi.sendCommand(target, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: 1 }));
    if (intercepting && !choosers) await new Promise(resolve => { const timer = setTimeout(resolve, options.chooserGraceMs ?? 600); chooserSeen = () => { clearTimeout(timer); resolve(); }; });
  } catch (error) {
    if (inputStarted) throw new Error("click_may_have_landed");
    throw error;
  } finally {
    if (chooserListener) debuggerApi.onEvent?.removeListener(chooserListener);
    const detaching = notedDetach(debuggerApi, target);
    try { await bounded(detaching); } catch { trackDebuggerCleanup(target, detaching); throw new Error(inputStarted ? "click_may_have_landed" : "debugger_busy"); }
  }
  if (choosers) throw new Error("file_chooser_cancelled");
}

/** Wait until the prepared target and viewport stop moving after the infobar appears. */
export async function waitForPreparedLayout() {
  const target = globalThis.__turnlessPreparedClick?.target;
  if (!target?.isConnected) return { reason: "target_detached" };
  const sample = () => [innerWidth, innerHeight];
  let previous = sample();
  let unchanged = 0;
  // A tab that isn't shown throttles timers to 1 s or less often, so twenty
  // 50 ms waits outlast the 8 s page step (#39). Message posts aren't throttled.
  const pause = (ms) => {
    if (globalThis.document?.visibilityState !== "hidden") return new Promise(resolve => setTimeout(resolve, ms));
    const until = performance.now() + ms;
    return new Promise(resolve => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => { if (performance.now() >= until) { channel.port1.close(); resolve(); } else channel.port2.postMessage(0); };
      channel.port2.postMessage(0);
    });
  };
  for (let attempt = 0; attempt < 20; attempt++) {
    await pause(50);
    if (!target.isConnected) return { reason: "target_detached" };
    const current = sample();
    unchanged = current.every((value, i) => value === previous[i]) ? unchanged + 1 : 0;
    if (unchanged >= 4) return { stable: true };
    previous = current;
  }
  return { reason: "layout_unstable" };
}

/** Reposition the original target only; never select a replacement. */
export function centerPreparedClick() {
  const target = globalThis.__turnlessPreparedClick?.target;
  if (!target?.isConnected) return { reason: "target_detached" };
  target.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  return { scrolled: true };
}

/** Prevent a trusted input from activating a different element if layout moves. */
export function guardPreparedInput(arm) {
  if (!arm) {
    const guard = globalThis.__turnlessInputGuard;
    if (!guard) return { reason: "guard_unarmed" };
    clearTimeout(guard.timer);
    for (const [root, handler] of guard.listeners) for (const type of guard.types) root.removeEventListener(type, handler, true);
    delete globalThis.__turnlessInputGuard;
    if (globalThis.__turnlessFocusWatch) globalThis.__turnlessFocusWatch.guardBlocked = guard.blocked === true;
    return { blocked: guard.blocked, ...(guard.hit ? {hit:guard.hit} : {}), clickObserved: guard.clickObserved === true };
  }
  const old = globalThis.__turnlessInputGuard;
  if (old) { clearTimeout(old.timer); for (const [root, handler] of old.listeners) for (const type of old.types) root.removeEventListener(type, handler, true); }
  const target = globalThis.__turnlessPreparedClick?.target;
  if (!target?.isConnected) return { reason: "target_detached" };
  const semanticOwner = globalThis.__turnlessPreparedClick?.semanticOwner;
  const prepared = globalThis.__turnlessPreparedClick;
  const retargetedControl = prepared?.retargetedControl;
  if (retargetedControl && !prepared.nestedControlSelector) return { reason: "target_replaced" };
  const labelControl = target.closest?.("label")?.control;
  const pseudoGeometry = el => {
    try {
      const r = el.getBoundingClientRect(), parent = el.offsetParent;
      if (el.tagName !== "BUTTON" || r.width !== 0 || r.height !== 0 || !parent?.isConnected) return null;
      const b = parent.getBoundingClientRect();
      const rect = [r.left,r.top,r.width,r.height,b.left,b.top,b.width,b.height];
      if (!rect.every(Number.isFinite) || b.width < 0 || b.height < 0) return null;
      const styles = ["::before", "::after"].map(name => {
        const css = getComputedStyle(el,name);
        return [css.content !== "none" && css.content !== "normal",css.position,css.left,css.top,css.right,css.bottom,css.width,css.height,css.transform,css.pointerEvents,css.visibility,css.display];
      });
      if (!styles.some(style => style[0] && style[1] === "absolute")) return null;
      return {parent,rect,styles,form:el.form,type:el.type};
    } catch { return null; }
  };
  const samePseudo = (a,b) => !!a && !!b && a.parent === b.parent && a.form === b.form && a.type === b.type && a.rect.every((v,i) => v === b.rect[i]) && a.styles.every((v,i) => v.every((item,j) => item === b.styles[i][j]));
  const guard = { blocked: false, clickObserved: false, types: ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "auxclick", "contextmenu"], listeners: [] };
  let current = target;
  for (let depth = 0; depth < 32; depth++) {
    const root = current.getRootNode();
    const expected = current;
    const handler = event => {
      const sameGroup = expected.closest?.('label,[role="button"]');
      const hit = event.composedPath()[0];
      if (event.isTrusted && event.type === "pointerdown") {
        const tags = ["a","button","div","input","label","span","svg","iframe","form","section","main","body","html","p"], roles = ["button","radio","tab","slider","link","option","menuitem","dialog","group"];
        const tag = String(hit?.tagName || "").toLowerCase(), role = hit?.getAttribute?.("role");
        const owner = event.composedPath().find(el => roles.includes(el?.getAttribute?.("role")));
        guard.hit = {tag:tags.includes(tag) ? tag : "other", role:roles.includes(role) ? role : "other", ownerRole:owner?.getAttribute?.("role") ?? "other"};
      }
      if (event.isTrusted && event.type === "click") guard.clickObserved = true;
      const controls = 'button,input,select,textarea,a[href],[role="radio"],[role="tab"],[role="option"],[role="menuitem"],[role="link"]';
      const hitControl = hit?.closest?.(controls), originalControl = expected.closest?.(controls);
      const sameControl = sameGroup && ["LABEL", "SPAN", "SVG"].includes(String(hit?.tagName).toUpperCase()) && hit.closest?.('label,[role="button"]') === sameGroup && (hitControl === originalControl || (sameGroup.control === expected && !hitControl));
      const nestedHit = retargetedControl && hit?.closest?.(prepared.nestedControlSelector);
      const nestedControl = retargetedControl && expected === target && hit !== retargetedControl && nestedHit && nestedHit !== target && target.contains?.(nestedHit);
      const ownerChanged = semanticOwner && (!semanticOwner.isConnected || target.closest?.("button") !== semanticOwner || (expected === target && !event.composedPath().includes(semanticOwner)));
      const currentButton = target.closest?.("button") || null;
      const submitter = target.closest?.("button, input[type=submit], input[type=image]") || null;
      const submits = !!(submitter && submitter.form != null && (submitter.tagName !== "BUTTON" || (submitter.getAttribute("type") || "submit") === "submit"));
      const relationChanged = retargetedControl && (!retargetedControl.isConnected || retargetedControl.type !== prepared.retargetedType || retargetedControl.form !== prepared.retargetedForm || !(Array.from(retargetedControl.labels || []).includes(target) || (target.contains?.(retargetedControl) && ["radio", "button", "tab"].includes(target.getAttribute?.("role")))));
      const submitChanged = Object.prototype.hasOwnProperty.call(prepared, "submits") && (currentButton !== prepared.buttonOwner || submits !== prepared.submits);
      const pseudoChanged = prepared?.pseudo && (!samePseudo(prepared.pseudo,pseudoGeometry(target)) || (expected === target && hit !== target));
      if (event.isTrusted && (pseudoChanged || ownerChanged || relationChanged || nestedControl || submitChanged || (!event.composedPath().includes(expected) && !(labelControl && event.composedPath().includes(labelControl)) && !sameControl))) {
        guard.blocked = true; event.preventDefault(); event.stopImmediatePropagation();
      }
    };
    if (!root.host && root.defaultView) guard.listeners.push([root.defaultView, handler]);
    guard.listeners.push([root, handler]);
    if (!root.host) break;
    current = root.host;
  }
  globalThis.__turnlessInputGuard = guard;
  // #20: what the page does with focus after this click, as flags and counts only (no text,
  // ids or labels). A later private hold that finds focus on a non-field reports it.
  const oldWatch = globalThis.__turnlessFocusWatch;
  if (oldWatch) { clearTimeout(oldWatch.timer); for (const [type, handler] of oldWatch.listeners) oldWatch.element?.removeEventListener?.(type, handler, true); }
  delete globalThis.__turnlessFocusWatch;
  // Listeners sit on the clicked element itself, so they outlive the guard without touching its roots.
  if (typeof target.addEventListener === "function") {
    const field = (typeof HTMLInputElement === "function" && target instanceof HTMLInputElement) || (typeof HTMLTextAreaElement === "function" && target instanceof HTMLTextAreaElement);
    const watch = { element: target, field, gained: field && target.getRootNode?.()?.activeElement === target, lost: false, downAt: null, lostMs: null, guardBlocked: false, listeners: [] };
    const onDown = (event) => { if (event.isTrusted && watch.downAt === null) watch.downAt = performance.now(); };
    const onFocus = (event) => { if (event.target === target) watch.gained = true; };
    const onBlur = (event) => { if (event.target === target && watch.gained && !watch.lost) { watch.lost = true; watch.lostMs = watch.downAt === null ? null : Math.min(60000, Math.max(0, Math.round(performance.now() - watch.downAt))); } };
    watch.listeners = [["pointerdown", onDown], ["focus", onFocus], ["blur", onBlur]];
    for (const [type, handler] of watch.listeners) target.addEventListener(type, handler, true);
    watch.timer = setTimeout(() => { for (const [type, handler] of watch.listeners) target.removeEventListener(type, handler, true); if (globalThis.__turnlessFocusWatch === watch) delete globalThis.__turnlessFocusWatch; }, 60_000);
    globalThis.__turnlessFocusWatch = watch;
  }
  for (const [root, handler] of guard.listeners) for (const type of guard.types) root.addEventListener(type, handler, true);
  guard.timer = setTimeout(() => { for (const [root, handler] of guard.listeners) for (const type of guard.types) root.removeEventListener(type, handler, true); if (globalThis.__turnlessInputGuard === guard) delete globalThis.__turnlessInputGuard; }, 60_000);
  return { armed: true };
}

/** A missing or blocked guard means input may have landed. */
export function guardVerdict(results) {
  return results.some(result => !result || typeof result.blocked !== "boolean" || result.blocked) ? "click_may_have_landed" : null;
}

/** Bounded structural data only; no page text, identifiers or attribute values. */
export function clickMappingSnapshot(x, y) {
  const n = value => Number.isFinite(value) ? Math.round(Math.max(-1000000, Math.min(1000000, value)) * 100) / 100 : null;
  const tags = ["a", "button", "div", "input", "label", "span", "svg", "iframe", "form", "section", "main", "body", "html", "p"];
  const roles = ["button", "radio", "tab", "slider", "link", "option", "menuitem", "dialog", "group"];
  let hit = null;
  if (Number.isFinite(x) && Number.isFinite(y)) {
    try {
      hit = document.elementFromPoint(x, y);
      for (let depth = 0; hit && depth < 32; depth++) {
        const root = globalThis.chrome?.dom?.openOrClosedShadowRoot?.(hit) ?? hit.shadowRoot;
        const inner = root?.elementFromPoint?.(x, y);
        if (!inner || inner === hit || inner.getRootNode?.() !== root) break;
        hit = inner;
      }
    } catch { hit = null; }
  }
  const tag = String(hit?.tagName || "").toLowerCase();
  const role = hit?.getAttribute?.("role");
  const viewport = globalThis.visualViewport;
  return { inner: [n(globalThis.innerWidth), n(globalThis.innerHeight)], dpr: n(globalThis.devicePixelRatio), visual: [n(viewport?.scale), n(viewport?.offsetLeft), n(viewport?.offsetTop)], hit: hit ? {tag: tags.includes(tag) ? tag : "other", role: roles.includes(role) ? role : "other"} : null };
}

/** Re-resolve a prepared point after debugger attachment changes the viewport. */
export function resolvePreparedClick(screenshot = null) {
  const prepared = globalThis.__turnlessPreparedClick;
  if (!prepared || !prepared.target?.isConnected) return { reason: "target_detached" };
  const oldTarget = prepared.target;
  if (oldTarget.tagName === "INPUT" && /^(radio|checkbox)$/i.test(oldTarget.type || "") && Number.isFinite(prepared.pointX) && Number.isFinite(prepared.pointY)) {
    const oldBox = oldTarget.getBoundingClientRect();
    if (oldBox.width === 0 && oldBox.height === 0) {
      let hit = document.elementFromPoint(prepared.pointX, prepared.pointY);
      for (let depth = 0; hit && depth < 32; depth++) {
        let root = null;
        try { root = globalThis.chrome?.dom?.openOrClosedShadowRoot?.(hit) ?? hit.shadowRoot; } catch {}
        const inner = root?.elementFromPoint?.(prepared.pointX, prepared.pointY);
        if (!inner || inner === hit || inner.getRootNode?.() !== root) break;
        hit = inner;
      }
      const candidates = [...(oldTarget.labels || []), oldTarget.closest?.('[role="radio"],[role="button"],[role="tab"]')].filter(Boolean);
      const owner = candidates.find(candidate => {
        const box = candidate.getBoundingClientRect();
        const hitControl = prepared.nestedControlSelector && hit?.closest?.(prepared.nestedControlSelector);
        return prepared.nestedControlSelector && candidate.isConnected && candidate.checkVisibility?.({checkOpacity:true,checkVisibilityCSS:true}) !== false && (hit === candidate || candidate.contains?.(hit)) && (!hitControl || hitControl === candidate || hitControl.contains?.(candidate)) && [box.left,box.top,box.width,box.height].every(Number.isFinite) && box.width > 0 && box.height > 0 && prepared.pointX >= box.left && prepared.pointX < box.left + box.width && prepared.pointY >= box.top && prepared.pointY < box.top + box.height && (candidate.closest?.("button") || null) === prepared.buttonOwner;
      });
      if (owner) {
        const box = owner.getBoundingClientRect();
        const targetTag = ["BUTTON","DIV","SPAN","INPUT","LABEL","A","CANVAS","IMG","VIDEO","IFRAME"].includes(owner.tagName) ? owner.tagName.toLowerCase() : "other";
        const role = owner.getAttribute?.("role");
        const targetRole = ["button","radio","tab","slider","link","option","menuitem"].includes(role) ? role : "other";
        Object.assign(prepared, {choice:"retarget",target:owner,targetTag,targetRole,retargetedControl:oldTarget,retargetedType:oldTarget.type,retargetedForm:oldTarget.form,dx:prepared.pointX-box.left,dy:prepared.pointY-box.top,beforeWidth:box.width,beforeHeight:box.height});
      }
    }
  }
  const {target, dx, dy} = prepared;
  if (prepared.retargetedControl) {
    const control = prepared.retargetedControl;
    if (!control.isConnected) return { reason: "target_detached" };
    if (control.type !== prepared.retargetedType || control.form !== prepared.retargetedForm || !(Array.from(control.labels || []).includes(target) || (target.contains?.(control) && ["radio","button","tab"].includes(target.getAttribute?.("role"))))) return { reason: "target_replaced" };
  }
  if (prepared.semanticOwner && !prepared.semanticOwner.isConnected) return { reason: "target_detached" };
  if (prepared.semanticOwner && target.closest?.("button") !== prepared.semanticOwner) return { reason: "target_replaced" };
  const box = target.getBoundingClientRect();
  // Refusal diagnostics contain structure only: fixed names and bounded numbers.
  const structuralDetail = () => {
    try {
      const num = n => Number.isFinite(n) ? Math.round(Math.max(-1000000, Math.min(1000000, n))) : null;
      const frac = n => Number.isFinite(n) ? Math.round(Math.max(-1000, Math.min(1000, n))*100)/100 : null;
      const point = n => Number.isFinite(n) ? Math.round(Math.max(-4000, Math.min(4000, n))*100)/100 : null;
      const tags = ["a","button","div","input","label","span","svg","iframe","form","section","main","body","html","p","other"];
      const roles = ["button","radio","tab","slider","link","option","menuitem","dialog","group","other"];
      const node = el => {
        const tag = String(el?.tagName || "").toLowerCase(), role = el?.getAttribute?.("role"), b = el?.getBoundingClientRect?.();
        let shadow = false; try { shadow = !!el?.getRootNode?.()?.host; } catch {}
        let none = false; try { none = getComputedStyle(el).pointerEvents === "none"; } catch {}
        return [tags.includes(tag) ? tag : "other",roles.includes(role) ? role : "other",num(b?.left),num(b?.top),num(b?.width),num(b?.height),shadow ? 1 : 0,none ? 1 : 0];
      };
      const x=prepared.pointX ?? prepared.diagnosticX, y=prepared.pointY ?? prepared.diagnosticY, stack=[], seen=new Set();
      const walk = (root,depth=0) => {
        if(depth>=32 || stack.length>=8) return;
        let hits=[]; try { hits=root.elementsFromPoint?.(x,y) || []; } catch {}
        for(const el of hits) {
          if(stack.length>=8) break;
          if(!seen.has(el)) { seen.add(el); stack.push(node(el)); }
          let shadow; try { shadow=globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el) ?? el.shadowRoot; } catch {}
          if(shadow) walk(shadow,depth+1);
        }
      };
      if(Number.isFinite(x) && Number.isFinite(y)) walk(document);
      const ancestors=[]; let el=target;
      while(el && ancestors.length<6) { ancestors.push(node(el)); const root=el.getRootNode?.(); el=el.parentElement || root?.host || null; }
      const vv=globalThis.visualViewport;
      const pseudo = name => {
        try {
          const style=getComputedStyle(target,name), position=style.position;
          return [style.content !== "none" && style.content !== "normal" ? 1 : 0, ["static","relative","absolute","fixed","sticky"].includes(position) ? position : "other"];
        } catch { return [null,"other"]; }
      };
      return JSON.stringify({pseudo:[pseudo("::before"),pseudo("::after")],screen:[num(screenshot?.width),num(screenshot?.height)],inner:[num(globalThis.innerWidth),num(globalThis.innerHeight)],dpr:frac(globalThis.devicePixelRatio),visual:[frac(vv?.scale),frac(vv?.offsetLeft),frac(vv?.offsetTop)],point:[point(x),point(y)],choice:["raw","semantic","button","retarget"].includes(prepared.choice) ? prepared.choice : "raw",stack,ancestors});
    } catch { return "unavailable"; }
  };
  const geometryReason = !Number.isFinite(dx) || !Number.isFinite(dy) ? "offset_non_finite" : dx < 0 || dy < 0 ? "offset_negative" : ![box.left, box.top, box.width, box.height].every(Number.isFinite) ? "box_non_finite" : box.width <= 0 || box.height <= 0 ? "size_zero" : null;
  if ((geometryReason === "offset_negative" || geometryReason === "size_zero") && Number.isFinite(dx) && Number.isFinite(dy) && prepared.beforeWidth === 0 && prepared.beforeHeight === 0 && prepared.pseudo && Number.isFinite(prepared.pointX) && Number.isFinite(prepared.pointY)) {
  const pseudoGeometry = el => {
    try {
      const r = el.getBoundingClientRect(), parent = el.offsetParent;
      if (el.tagName !== "BUTTON" || r.width !== 0 || r.height !== 0 || !parent?.isConnected) return null;
      const b = parent.getBoundingClientRect();
      const rect = [r.left,r.top,r.width,r.height,b.left,b.top,b.width,b.height];
      if (!rect.every(Number.isFinite) || b.width < 0 || b.height < 0) return null;
      const styles = ["::before", "::after"].map(name => {
        const css = getComputedStyle(el,name);
        return [css.content !== "none" && css.content !== "normal",css.position,css.left,css.top,css.right,css.bottom,css.width,css.height,css.transform,css.pointerEvents,css.visibility,css.display];
      });
      if (!styles.some(style => style[0] && style[1] === "absolute")) return null;
      return {parent,rect,styles,form:el.form,type:el.type};
    } catch { return null; }
  };
  const samePseudo = (a,b) => !!a && !!b && a.parent === b.parent && a.form === b.form && a.type === b.type && a.rect.every((v,i) => v === b.rect[i]) && a.styles.every((v,i) => v.every((item,j) => item === b.styles[i][j]));
    let hit = document.elementFromPoint(prepared.pointX, prepared.pointY);
    for (let depth = 0; hit && depth < 32; depth++) {
      let root = null;
      try { root = globalThis.chrome?.dom?.openOrClosedShadowRoot?.(hit) ?? hit.shadowRoot; } catch {}
      const inner = root?.elementFromPoint?.(prepared.pointX, prepared.pointY);
      if (!inner || inner === hit || inner.getRootNode?.() !== root) break;
      hit = inner;
    }
    if (hit === target && samePseudo(prepared.pseudo, pseudoGeometry(target)) && prepared.pointX >= 0 && prepared.pointY >= 0 && prepared.pointX < innerWidth && prepared.pointY < innerHeight)
      return {x:prepared.pointX,y:prepared.pointY};
  }
  if (geometryReason) {
    const rounded = n => Number.isFinite(n) ? String(Math.round(Math.max(-1000000, Math.min(1000000, n)))) : "na";
    const context = prepared.targetTag ? ` before=${rounded(prepared.beforeWidth)}x${rounded(prepared.beforeHeight)} tag=${prepared.targetTag} role=${prepared.targetRole}` : "";
    return { reason: "target_geometry_invalid", detail: `${geometryReason} dx=${rounded(dx)} dy=${rounded(dy)} width=${rounded(box.width)} height=${rounded(box.height)}${context} stage=resolve structure=${structuralDetail()}` };
  }
  const role = target.getAttribute?.("role");
  const labelControl = target.tagName === "LABEL" ? target.control : undefined;
  const unsafeLabel = labelControl?.tagName === "INPUT" && /^(range|file|color|date|time|datetime-local|month|week)$/i.test(labelControl.type || "");
  const positional = ["CANVAS", "IMG", "VIDEO", "MAP", "AREA"].includes(target.tagName) || role === "slider" || (target.tagName === "INPUT" && !/^(radio|checkbox)$/i.test(target.type || "")) || unsafeLabel;
  const passiveButtonChild = target.tagName === "SPAN" && prepared.semanticOwner?.isConnected && target.closest?.("button") === prepared.semanticOwner && !target.closest?.('input,select,textarea,a[href],[contenteditable],[role="slider"],[role="textbox"],[role="spinbutton"]');
  const positionIndependent = !positional && (passiveButtonChild || target.tagName === "BUTTON" || target.tagName === "INPUT" || target.tagName === "LABEL" || target.tagName === "SUMMARY" || (target.tagName === "A" && !!target.href) || ["button", "radio", "tab", "option", "menuitem", "link"].includes(role));
  const outsideX = dx < 0 || dx >= box.width, outsideY = dy < 0 || dy >= box.height;
  const stillInside = Number.isFinite(prepared.pointX) && Number.isFinite(prepared.pointY) && prepared.pointX >= box.left && prepared.pointX < box.left + box.width && prepared.pointY >= box.top && prepared.pointY < box.top + box.height;
  const keepPoint = (outsideX || outsideY) && !positional && !positionIndependent && !!target.closest?.("button") && stillInside;
  if ((outsideX || outsideY) && !positionIndependent && !keepPoint) {
    const rounded = n => Number.isFinite(n) ? String(Math.round(Math.max(-1000000, Math.min(1000000, n)))) : "na";
    const tag = prepared.targetTag || (["BUTTON","DIV","SPAN","INPUT","LABEL","A","CANVAS","IMG","VIDEO","IFRAME"].includes(target.tagName) ? target.tagName.toLowerCase() : "other");
    const safeRole = prepared.targetRole || (["button","radio","tab","slider","link","option","menuitem"].includes(role) ? role : "other");
    return { reason: "target_shrank", detail: `before=${rounded(prepared.beforeWidth)}x${rounded(prepared.beforeHeight)} after=${rounded(box.width)}x${rounded(box.height)} inside=${stillInside} tag=${tag} role=${safeRole} stage=resolve structure=${structuralDetail()}` };
  }
  // A changed point is permitted only when it still hits the original node.
  const x = keepPoint ? prepared.pointX : box.left + (outsideX ? box.width / 2 : dx);
  const y = keepPoint ? prepared.pointY : box.top + (outsideY ? box.height / 2 : dy);
  if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return { reason: "target_offscreen" };
  let found = document.elementFromPoint(x, y);
  for (let depth = 0; found && depth < 32; depth++) {
    let root = null;
    try { root = globalThis.chrome?.dom?.openOrClosedShadowRoot?.(found) ?? found.shadowRoot; } catch {}
    const inner = root?.elementFromPoint?.(x, y);
    if (!inner || inner === found || inner.getRootNode?.() !== root) break;
    found = inner;
  }
  if (found !== target) {
    const group = target.closest?.('label,[role="button"]');
    const controls = 'button,input,select,textarea,a[href],[role="radio"],[role="tab"],[role="option"],[role="menuitem"],[role="link"]';
    const hitControl = found?.closest?.(controls), originalControl = target.closest?.(controls);
    const same = (!(outsideX || outsideY) || target.tagName === "LABEL" || role === "button") && group && ["LABEL", "SPAN", "SVG"].includes(String(found?.tagName).toUpperCase()) && found.closest?.('label,[role="button"]') === group && (hitControl === originalControl || (group.control === target && !hitControl));
    if (!same) {
      const tags = ["a", "button", "div", "input", "label", "span", "svg", "iframe"];
      const roles = ["button", "radio", "tab", "option", "menuitem", "link"];
      const tag = typeof found?.tagName === "string" ? found.tagName.toLowerCase() : "";
      const hitRole = found?.getAttribute?.("role");
      const cover = (tags.includes(tag) ? tag : "other") + (roles.includes(hitRole) ? `:${hitRole}` : "");
      return { reason: "target_covered", cover };
    }
  }
  if (target.tagName === "IFRAME" || target.tagName === "FRAME") {
    const style = getComputedStyle(target);
    return { x, y, frameOffsetX: box.left + target.clientLeft + parseFloat(style.paddingLeft || "0"), frameOffsetY: box.top + target.clientTop + parseFloat(style.paddingTop || "0") };
  }
  return {x, y};
}

/** Hold a selection target and option for trusted input and later readback. */
export function prepareSelection(x, y, label, screenshot = null, setClosed = false) {
  if (screenshot && Number.isFinite(screenshot.width) && Number.isFinite(screenshot.height) && Number.isFinite(innerWidth) && Number.isFinite(innerHeight) && (screenshot.width !== innerWidth || screenshot.height !== innerHeight)) return {reason:"viewport_changed"};
  if (![x, y].every(Number.isFinite) || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return { reason: "select_point_invalid" };
  let hit = document.elementFromPoint(x, y);
  for (let depth = 0; hit && depth < 32; depth++) {
    let root; try { root = globalThis.chrome?.dom?.openOrClosedShadowRoot?.(hit) ?? hit.shadowRoot; } catch { break; }
    const inner = root?.elementFromPoint?.(x, y);
    if (!inner || inner === hit || inner.getRootNode?.() !== root) break;
    hit = inner;
  }
  if (!hit || ["IFRAME", "FRAME"].includes(hit.tagName)) return { reason: "select_target_unavailable" };
  const select = hit.closest?.("select");
  if (!select) return { reason: "select_not_found" };
  if (select.matches(":disabled")) return { reason: "select_disabled" };
  if (select.multiple) return { reason: "select_multiple" };
  const visible = [...select.options].filter(option => {
    const group = option.parentElement?.tagName === "OPTGROUP" ? option.parentElement : null;
    return !option.hidden && !group?.hidden &&
      getComputedStyle(option).display !== "none" && getComputedStyle(option).visibility !== "hidden" &&
      (!group || (getComputedStyle(group).display !== "none" && getComputedStyle(group).visibility !== "hidden"));
  });
  // Sites write labels with non-breaking spaces and invisible direction marks; compare what a person reads.
  const plain = value => String(value ?? "").replace(/[​-‏‪-‮⁠-⁤﻿]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
  let matches = visible.filter(option => option.label === label);
  if (!matches.length) matches = visible.filter(option => plain(option.label) === plain(label));
  if (matches.length !== 1) {
    // Say which choices exist, so the next try can use one of them.
    const shown = visible.map(option => String(option.label ?? "").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 80));
    const words = plain(label).split(" ").filter(Boolean);
    const near = shown.filter(text => words.some(word => plain(text).includes(word)));
    const list = (near.length ? near : shown).slice(0, 40).map(text => JSON.stringify(text)).join(", ");
    return { reason: matches.length ? "option_ambiguous" : "option_not_found", detail: `choices: ${list}` };
  }
  if (matches[0].matches(":disabled") || matches[0].parentElement?.matches?.(":disabled")) return { reason: "option_disabled" };
  const choices = visible.filter(option => !option.matches(":disabled") && !option.parentElement?.matches?.(":disabled"));
  const nonce = crypto.randomUUID(), option = matches[0];
  const selected = [...select.options].find(candidate => candidate.selected) ?? null;
  const destination = choices.indexOf(option), current = choices.indexOf(selected);
  let key = null, steps = 0;
  if (!option.selected && setClosed) {
    // macOS draws the popup outside the page, where keys never reach it, and type-ahead fires change on
    // every earlier match it passes (Apple kept one of those, #39): set the closed select once instead.
    if (select.size > 1) return { reason: "select_native_list_unsupported" };
  } else if (!option.selected) {
    if (select.size > 1) return { reason: "select_native_list_unsupported" };
    if (destination === 0) key = "Home";
    else if (destination === choices.length - 1) key = "End";
    else if (current >= 0 && destination === current - 1) key = "ArrowUp";
    else if (current >= 0 && destination === current + 1) key = "ArrowDown";
    else if (current >= 0 && Math.abs(destination - current) <= 200 && globalThis.CSS?.supports?.("selector(:open)")) {
      key = destination > current ? "ArrowDown" : "ArrowUp";
      steps = Math.abs(destination - current);
    } else return { reason: "select_requires_multiple_steps" };
  }
  const previous = globalThis.__turnlessSelection;
  if (previous?.countChange) previous.select.removeEventListener?.("change", previous.countChange, true);
  const held = { select, option, hit, nonce, x, y, options: [...select.options], enabled: choices, visible, selected, optionIndex: option.index, optionValue: option.value, optionText: option.textContent, optionLabel: option.label, changes: 0 };
  held.countChange = () => { held.changes++; };
  select.addEventListener?.("change", held.countChange, true);
  globalThis.__turnlessSelection = held;
  return { ready: true, nonce, key, steps, alreadySelected: option.selected };
}
export function checkSelectionTarget(nonce, focused = false, popup = false, typing = false) {
  const held = globalThis.__turnlessSelection;
  if (!held || held.nonce !== nonce || !held.select.isConnected || !held.option.isConnected || held.option.closest("select") !== held.select || held.select.matches(":disabled")) return { reason: "select_target_changed" };
  if (held.select.options.length !== held.options.length || held.options.some((option, i) => held.select.options[i] !== option) || held.option.index !== held.optionIndex || held.option.value !== held.optionValue || held.option.textContent !== held.optionText || held.option.label !== held.optionLabel) return { reason: "select_target_changed" };
  // While typing ahead, each key may land on an earlier match; only the final check needs the target.
  if (!typing && ([...held.select.options].find(option => option.selected) ?? null) !== held.selected) return { reason: "select_target_changed" };
  for (const option of held.options) {
    const group = option.parentElement?.tagName === "OPTGROUP" ? option.parentElement : null;
    const visible = !option.hidden && !group?.hidden && getComputedStyle(option).display !== "none" && getComputedStyle(option).visibility !== "hidden" && (!group || (getComputedStyle(group).display !== "none" && getComputedStyle(group).visibility !== "hidden"));
    const enabled = visible && !option.matches(":disabled") && !group?.matches(":disabled");
    if (visible !== held.visible.includes(option) || enabled !== held.enabled.includes(option)) return { reason: "select_target_changed" };
  }
  if (focused && held.select.getRootNode().activeElement !== held.select) return { reason: "select_focus_changed" };
  if (popup) { try { if (!held.select.matches(":open")) return { reason: "select_popup_closed" }; } catch { return { reason: "select_popup_closed" }; } }
  if (typing) { try { if (held.select.matches(":open")) return { reason: "select_popup_open" }; } catch { return { reason: "select_popup_open" }; } }
  if (focused) return { ready: true };
  return held.hit.isConnected && held.hit.getRootNode().elementFromPoint(held.x, held.y) === held.hit ? { ready: true } : { reason: "select_target_changed" };
}
/** Block keys that escape a native picker after a focus, popup or target race. */
export function guardSelectionKeys(nonce, arm, expectOpen = true, typing = false) {
  const old = globalThis.__turnlessSelectionKeyGuard;
  if (!arm) {
    if (!old || old.nonce !== nonce) return { blocked: true };
    for (const type of old.types) old.root.removeEventListener(type, old.handler, true);
    clearTimeout(old.timer); delete globalThis.__turnlessSelectionKeyGuard;
    return { blocked: old.blocked };
  }
  const held = globalThis.__turnlessSelection;
  if (!held || held.nonce !== nonce || !held.select.isConnected) return { reason: "select_target_changed" };
  const next = {nonce, root: document, types: ["keydown", "keyup"], blocked: false};
  next.handler = event => {
    if (!event.isTrusted) return;
    let open = false; try { open = held.select.matches(":open"); } catch {}
    const sameOptions = held.select.options.length === held.options.length && held.options.every((option, i) => {
      if (held.select.options[i] !== option) return false;
      const group = option.parentElement?.tagName === "OPTGROUP" ? option.parentElement : null;
      const visible = !option.hidden && !group?.hidden && getComputedStyle(option).display !== "none" && getComputedStyle(option).visibility !== "hidden" && (!group || (getComputedStyle(group).display !== "none" && getComputedStyle(group).visibility !== "hidden"));
      const enabled = visible && !option.matches(":disabled") && !group?.matches(":disabled");
      return visible === held.visible.includes(option) && enabled === held.enabled.includes(option);
    });
    const same = held.select.isConnected && held.option.isConnected && held.option.closest("select") === held.select &&
      held.select.getRootNode().activeElement === held.select && !held.select.matches(":disabled") && sameOptions &&
      (typing || ([...held.select.options].find(option => option.selected) ?? null) === held.selected);
    let visibleTarget = held.select;
    while (visibleTarget.getRootNode()?.host) visibleTarget = visibleTarget.getRootNode().host;
    if (open !== expectOpen || !same || !event.composedPath().includes(visibleTarget)) {
      if (event.type === "keydown") next.blocked = true;
      event.preventDefault(); event.stopImmediatePropagation();
    }
  };
  for (const type of next.types) next.root.addEventListener(type, next.handler, true);
  next.timer = setTimeout(() => { for (const type of next.types) next.root.removeEventListener(type, next.handler, true); if (globalThis.__turnlessSelectionKeyGuard === next) delete globalThis.__turnlessSelectionKeyGuard; }, 60_000);
  globalThis.__turnlessSelectionKeyGuard = next;
  return { armed: true };
}

/** Suppress trusted mouse events that no longer hit the held selection target. */
export function guardSelectionInput(nonce, arm, keepClosed = false) {
  const guard = globalThis.__turnlessSelectionInputGuard;
  if (!arm) {
    if (!guard || guard.nonce !== nonce) return { blocked: true };
    for (const [root, handler] of guard.listeners) for (const type of guard.types) root.removeEventListener(type, handler, true);
    clearTimeout(guard.timer);
    delete globalThis.__turnlessSelectionInputGuard;
    return { blocked: guard.blocked };
  }
  const held = globalThis.__turnlessSelection;
  if (!held || held.nonce !== nonce || !held.select.isConnected) return { reason: "select_target_changed" };
  const next = { nonce, listeners: [], blocked: false, types: ["pointerdown", "pointerup", "mousedown", "mouseup", "click"], timer: null };
  let current = held.select;
  for (let depth = 0; depth < 32; depth++) {
    const root = current.getRootNode(), expected = current;
    const handler = event => {
      if (!event.isTrusted) return;
      if (!event.composedPath().includes(expected)) { next.blocked = true; event.preventDefault(); event.stopImmediatePropagation(); }
      // The press only proves the visible control; cancelling its default keeps the native popup from opening.
      else if (keepClosed && event.type !== "pointerdown" && event.type !== "pointerup") event.preventDefault();
    };
    if (!root.host && root.defaultView) next.listeners.push([root.defaultView, handler]);
    next.listeners.push([root, handler]);
    if (!root.host) break;
    current = root.host;
  }
  for (const [root, handler] of next.listeners) for (const type of next.types) root.addEventListener(type, handler, true);
  next.timer = setTimeout(() => { for (const [root, handler] of next.listeners) for (const type of next.types) root.removeEventListener(type, handler, true); if (globalThis.__turnlessSelectionInputGuard === next) delete globalThis.__turnlessSelectionInputGuard; }, 60_000);
  globalThis.__turnlessSelectionInputGuard = next;
  return { armed: true };
}
export function checkSelectionResult(nonce, requireFocus = true) {
  const held = globalThis.__turnlessSelection;
  if (!held || held.nonce !== nonce || !held.select.isConnected || !held.option.isConnected || held.option.closest("select") !== held.select || held.select.matches(":disabled")) return { reason: "select_target_changed" };
  if (held.select.options.length !== held.options.length || held.options.some((option, i) => held.select.options[i] !== option) || held.option.index !== held.optionIndex || held.option.value !== held.optionValue || held.option.textContent !== held.optionText || held.option.label !== held.optionLabel) return { reason: "select_target_changed" };
  if (requireFocus && held.select.getRootNode().activeElement !== held.select) return { reason: "select_focus_changed" };
  return held.option.selected ? { selected: true } : { reason: "select_value_unchanged" };
}
/** After a settle, the target must still be the selected option; the detail is value-free. */
export function checkSettledSelection(nonce) {
  const held = globalThis.__turnlessSelection;
  if (!held || held.nonce !== nonce || !held.select.isConnected || !held.option.isConnected || held.option.closest("select") !== held.select) return { reason: "select_target_changed", detail: `moved=unknown changes=${held?.nonce === nonce ? held.changes : "unknown"}` };
  const now = [...held.select.options].find(option => option.selected) ?? null;
  return now === held.option ? { selected: true } : { reason: "select_target_changed", detail: `moved=yes changes=${held.changes}` };
}
/** Set the held, focused, closed select to the target once, with one input and one change event. */
export function setHeldSelection(nonce) {
  const held = globalThis.__turnlessSelection;
  if (!held || held.nonce !== nonce || !held.select.isConnected || !held.option.isConnected || held.option.closest("select") !== held.select || held.select.matches(":disabled")) return { reason: "select_target_changed" };
  if (([...held.select.options].find(option => option.selected) ?? null) !== held.selected) return { reason: "select_target_changed" };
  try { if (held.select.matches(":open")) return { reason: "select_popup_open" }; } catch { return { reason: "select_popup_open" }; }
  if (held.select.getRootNode().activeElement !== held.select) return { reason: "select_focus_changed" };
  held.select.selectedIndex = held.option.index;
  held.select.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  held.select.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  return { set: true };
}
/** Read the selected label only from the same connected, non-private select. */
export function readInterruptedSelection(nonce) {
  const held = globalThis.__turnlessSelection;
  if (!held || held.nonce !== nonce || !held.select.isConnected || held.select.multiple || globalThis.__turnlessFilled?.has(held.select) || /(?:^|\s)(?:cc-\S+|one-time-code|current-password|new-password)(?:\s|$)/i.test(held.select.getAttribute("autocomplete") || "")) return { available: false };
  let open = null; try { open = held.select.matches(":open"); } catch {}
  const selected = [...held.select.options].find(option => option.selected) ?? null;
  if (!selected || selected === held.selected) return { available: true, changed: false, open };
  const label = String(selected.label ?? "").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 200);
  if (/[A-Za-z0-9_\-./+=]{40,}/.test(label)) return { available: false };
  return { available: true, changed: true, intended: selected === held.option, option: label };
}
export function discardSelection(nonce) {
  const held = globalThis.__turnlessSelection;
  if (held?.nonce !== nonce) return;
  if (held.countChange) held.select.removeEventListener?.("change", held.countChange, true);
  delete globalThis.__turnlessSelection;
}
/** Focus the held native select, closed, before it is set; never touches its value. */
export function focusHeldSelection(nonce) {
  const held = globalThis.__turnlessSelection;
  if (!held || held.nonce !== nonce || !held.select.isConnected || held.select.matches(":disabled")) return { reason: "select_target_changed" };
  const open = () => { try { return held.select.matches(":open"); } catch { return null; } };
  if (open() !== false) return { reason: "select_popup_open" };
  if (held.select.getRootNode().activeElement !== held.select) held.select.focus({ preventScroll: true });
  if (held.select.getRootNode().activeElement !== held.select) return { reason: "select_focus_changed" };
  return open() === false ? { focused: true } : { reason: "select_popup_open" };
}

/** Hold an already visible ARIA listbox option without returning its text. */
export function prepareAriaSelection(x, y, label, screenshot = null) {
  if (screenshot && Number.isFinite(screenshot.width) && Number.isFinite(screenshot.height) && Number.isFinite(innerWidth) && Number.isFinite(innerHeight) && (screenshot.width !== innerWidth || screenshot.height !== innerHeight)) return {reason:"viewport_changed"};
  if (![x, y].every(Number.isFinite) || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return { reason: "select_point_invalid" };
  const hit = document.elementFromPoint(x, y);
  const list = hit?.closest?.('[role="listbox"]');
  if (!list || !list.isConnected) return { reason: "select_not_found" };
  const normalize = value => value.replace(/\s+/g, " ").trim();
  const options = [...list.querySelectorAll('[role="option"]')].filter(node => {
    const style = getComputedStyle(node);
    return node.isConnected && node.getAttribute("aria-disabled") !== "true" && style.display !== "none" && style.visibility !== "hidden" && node.getClientRects().length > 0;
  });
  const matches = options.filter(node => normalize(node.getAttribute("aria-label") || node.textContent || "") === normalize(label));
  if (matches.length !== 1) return { reason: matches.length ? "option_ambiguous" : "option_not_found" };
  const option = matches[0], rect = option.getBoundingClientRect();
  const px = rect.left + rect.width / 2, py = rect.top + rect.height / 2;
  if (!(rect.width > 0 && rect.height > 0) || px < 0 || py < 0 || px >= innerWidth || py >= innerHeight) return { reason: "select_target_unavailable" };
  const pointed = document.elementFromPoint(px, py);
  if (!pointed || !(pointed === option || option.contains(pointed))) return { reason: "select_target_changed" };
  if (pointed.closest?.('button, input, a[href], [role="button"], [role="link"]')) return { reason: "select_target_unavailable" };
  const nonce = crypto.randomUUID();
  globalThis.__turnlessAriaSelection = { list, option, pointed, px, py, nonce };
  return { ready: true, nonce, x: px, y: py, alreadySelected: option.getAttribute("aria-selected") === "true" };
}
export function guardAriaSelection(nonce, arm) {
  const guard = globalThis.__turnlessAriaInputGuard;
  if (!arm) {
    if (!guard || guard.nonce !== nonce) return { blocked: true };
    for (const type of guard.types) guard.root.removeEventListener(type, guard.handler, true);
    clearTimeout(guard.timer); delete globalThis.__turnlessAriaInputGuard;
    return { blocked: guard.blocked };
  }
  const held = globalThis.__turnlessAriaSelection;
  if (!held || held.nonce !== nonce || !held.list.isConnected || !held.option.isConnected || !held.pointed.isConnected || held.option.closest('[role="listbox"]') !== held.list || document.elementFromPoint(held.px, held.py) !== held.pointed || held.pointed.closest?.('button, input, a[href], [role="button"], [role="link"]')) return { reason: "select_target_changed" };
  const root = held.pointed.getRootNode();
  const next = { nonce, root, blocked: false, types: ["pointerdown", "pointerup", "mousedown", "mouseup", "click"], handler: null, timer: null };
  next.handler = event => { if (event.isTrusted && !event.composedPath().includes(held.pointed)) { next.blocked = true; event.preventDefault(); event.stopImmediatePropagation(); } };
  for (const type of next.types) root.addEventListener(type, next.handler, true);
  next.timer = setTimeout(() => { for (const type of next.types) root.removeEventListener(type, next.handler, true); if (globalThis.__turnlessAriaInputGuard === next) delete globalThis.__turnlessAriaInputGuard; }, 60_000);
  globalThis.__turnlessAriaInputGuard = next;
  return { armed: true };
}
export function checkAriaSelection(nonce) {
  const held = globalThis.__turnlessAriaSelection;
  if (!held || held.nonce !== nonce || !held.list.isConnected || !held.option.isConnected || held.option.closest('[role="listbox"]') !== held.list) return { reason: "select_target_changed" };
  return held.option.getAttribute("aria-selected") === "true" ? { selected: true } : { reason: "select_value_unchanged" };
}
export function discardAriaSelection(nonce) {
  if (globalThis.__turnlessAriaSelection?.nonce === nonce) delete globalThis.__turnlessAriaSelection;
}

/** Hold the focused key target without changing focus or dispatching page events. */
export function pressKey(name, shift) {
  const shadowOf = (element) => {
    if (element?.namespaceURI !== "http://www.w3.org/1999/xhtml") return null;
    try { return globalThis.chrome?.dom?.openOrClosedShadowRoot?.(element) ?? element.shadowRoot ?? null; } catch { return null; }
  };
  let element = document.activeElement;
  for (let depth = 0; element && depth < 32; depth++) {
    const inner = shadowOf(element)?.activeElement;
    if (!inner || inner === element) break;
    element = inner;
  }
  element ??= document.body;
  if (!element?.isConnected) return { reason: "key_target_changed" };
  if (element.tagName === "IFRAME" || element.tagName === "FRAME") return { reason: "key_target_frame" };
  if (element instanceof HTMLInputElement && !["Enter", "Tab", "Escape"].includes(name)) {
    const tokens = (element.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
    if (element.type === "password") return { reason: "key_blocked_password_field" };
    if (tokens.some((token) => token.startsWith("cc-")) || ["cardNumber", "cardExpiry", "cardCvc"].includes(element.name) || ["cardNumber", "cardExpiry", "cardCvc"].includes(element.id) || (globalThis.__turnlessFilled?.has(element) && !globalThis.__turnlessMaskTyped?.has(element))) return { reason: "key_blocked_private_field" };
  }
  const form = element.form ?? element.closest?.("form") ?? null;
  const submits = (name === "Enter" && !(element instanceof HTMLTextAreaElement) &&
    ((element instanceof HTMLInputElement && form !== null) || (element instanceof HTMLButtonElement && element.form !== null))) ||
    ((name === " " || name === "Space") && form !== null && ((element instanceof HTMLButtonElement && element.type === "submit") || (element instanceof HTMLInputElement && ["submit", "image"].includes(element.type))));
  const nonce = crypto.randomUUID();
  globalThis.__turnlessKeyGuard = { element, nonce, name, form, submits };
  return { ready: true, nonce, submitted: submits };
}

export function checkKeyTarget(nonce) {
  const held = globalThis.__turnlessKeyGuard;
  if (!held || held.nonce !== nonce || !held.element?.isConnected) return { reason: "key_target_changed" };
  if (held.element instanceof HTMLInputElement && !["Enter", "Tab", "Escape"].includes(held.name)) {
    const element = held.element;
    const tokens = (element.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
    if (element.type === "password") return { reason: "key_blocked_password_field" };
    if (tokens.some((token) => token.startsWith("cc-")) || ["cardNumber", "cardExpiry", "cardCvc"].includes(element.name) || ["cardNumber", "cardExpiry", "cardCvc"].includes(element.id) || (globalThis.__turnlessFilled?.has(element) && !globalThis.__turnlessMaskTyped?.has(element))) return { reason: "key_blocked_private_field" };
  }
  if (held.name === "Enter" || held.name === "Space" || held.name === " ") {
    const form = held.element.form ?? held.element.closest?.("form") ?? null;
    const submits = (held.name === "Enter" && !(held.element instanceof HTMLTextAreaElement) &&
      ((held.element instanceof HTMLInputElement && form !== null) || (held.element instanceof HTMLButtonElement && held.element.form !== null))) ||
      ((held.name === " " || held.name === "Space") && form !== null && ((held.element instanceof HTMLButtonElement && held.element.type === "submit") || (held.element instanceof HTMLInputElement && ["submit", "image"].includes(held.element.type))));
    if (form !== held.form || submits !== held.submits) return { reason: "key_target_changed" };
  }
  const shadowOf = (element) => {
    if (element?.namespaceURI !== "http://www.w3.org/1999/xhtml") return null;
    try { return globalThis.chrome?.dom?.openOrClosedShadowRoot?.(element) ?? element.shadowRoot ?? null; } catch { return null; }
  };
  let element = document.activeElement;
  for (let depth = 0; element && depth < 32; depth++) {
    const inner = shadowOf(element)?.activeElement;
    if (!inner || inner === element) break;
    element = inner;
  }
  return (element ?? document.body) === held.element ? { ready: true } : { reason: "key_target_changed" };
}

export function discardKeyTarget(nonce) {
  if (globalThis.__turnlessKeyGuard?.nonce === nonce) delete globalThis.__turnlessKeyGuard;
}

/** Trusted Chromium key events; no page-generated keyboard events or script defaults. */
export async function trustedKeyInput(debuggerApi, tabId, name, shift, validate, timeoutMs = 8_000) {
  // Subset of Playwright's USKeyboardLayout for the browser_key allowlist.
  const definitions = {
    Escape: { code: "Escape", keyCode: 27, key: "Escape" },
    Backspace: { code: "Backspace", keyCode: 8, key: "Backspace" },
    Tab: { code: "Tab", keyCode: 9, key: "Tab" },
    Enter: { code: "Enter", keyCode: 13, key: "Enter", text: "\r" },
    " ": { code: "Space", keyCode: 32, key: " ", text: " " },
    PageUp: { code: "PageUp", keyCode: 33, key: "PageUp" },
    PageDown: { code: "PageDown", keyCode: 34, key: "PageDown" },
    Delete: { code: "Delete", keyCode: 46, key: "Delete" },
    Home: { code: "Home", keyCode: 36, key: "Home" },
    End: { code: "End", keyCode: 35, key: "End" },
    ArrowLeft: { code: "ArrowLeft", keyCode: 37, key: "ArrowLeft" },
    ArrowUp: { code: "ArrowUp", keyCode: 38, key: "ArrowUp" },
    ArrowRight: { code: "ArrowRight", keyCode: 39, key: "ArrowRight" },
    ArrowDown: { code: "ArrowDown", keyCode: 40, key: "ArrowDown" },
  };
  const definition = definitions[name];
  if (!definition) throw new Error("key_unsupported");
  const target = { tabId };
  const bounded = async (promise) => {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("browser_timeout")), timeoutMs); })]); }
    finally { clearTimeout(timer); }
  };
  try { await bounded(pendingDebuggerCleanup.get(tabId) ?? Promise.resolve()); } catch { throw new Error("debugger_busy"); }
  const attaching = debuggerApi.attach(target, "1.3");
  try { await bounded(attaching); } catch { cleanLateDebuggerAttach(debuggerApi, target, attaching); throw new Error("debugger_busy"); }
  let sent = false;
  try {
    await bounded(validate());
    const event = { key: definition.key, code: definition.code, windowsVirtualKeyCode: definition.keyCode, nativeVirtualKeyCode: definition.keyCode, modifiers: shift ? 8 : 0 };
    const text = definition.text;
    sent = true;
    await bounded(debuggerApi.sendCommand(target, "Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...event, ...(text ? { text, unmodifiedText: text } : {}) }));
    await bounded(debuggerApi.sendCommand(target, "Input.dispatchKeyEvent", { type: "keyUp", ...event }));
  } catch (error) {
    if (sent) throw new Error("key_may_have_landed");
    throw error;
  } finally {
    const detaching = notedDetach(debuggerApi, target);
    try { await bounded(detaching); } catch { trackDebuggerCleanup(target, detaching); throw new Error(sent ? "key_may_have_landed" : "debugger_busy"); }
  }
}

/** Hold the element at the screenshot point for a trusted wheel event. */
export function scrollAt(x, y, dx, dy, screenshot = null) {
  if (screenshot && Number.isFinite(screenshot.width) && Number.isFinite(screenshot.height) && Number.isFinite(innerWidth) && Number.isFinite(innerHeight) && (screenshot.width !== innerWidth || screenshot.height !== innerHeight)) return {reason:"viewport_changed"};
  if (![x, y, dx, dy].every(Number.isFinite) || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return { reason: "scroll_point_invalid" };
  const target = document.elementFromPoint(x, y);
  if (!target || target.tagName === "IFRAME" || target.tagName === "FRAME") return { reason: "scroll_target_unavailable" };
  const nonce = crypto.randomUUID();
  globalThis.__turnlessScrollTarget = { target, nonce, x, y };
  // A tab that is not shown draws no frames, so Chrome never acknowledges a trusted wheel there (#39).
  return { ready: true, nonce, hidden: document.visibilityState !== "visible" };
}
export function checkScrollTarget(nonce) {
  const held = globalThis.__turnlessScrollTarget;
  if (!held || held.nonce !== nonce || !held.target.isConnected || document.elementFromPoint(held.x, held.y) !== held.target) return { reason: "scroll_target_changed" };
  return { ready: true };
}
/** Hidden tab: scroll the held target's own scroller chain in page script (no wheel ack needed). */
export function scrollHeldTarget(nonce, dx, dy) {
  const held = globalThis.__turnlessScrollTarget;
  if (!held || held.nonce !== nonce || !held.target.isConnected || document.elementFromPoint(held.x, held.y) !== held.target) return { reason: "scroll_target_changed" };
  const root = document.scrollingElement || document.documentElement;
  for (let el = held.target; el && el !== root && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    const style = getComputedStyle(el);
    const can = (dy && /(auto|scroll|overlay)/.test(style.overflowY) && el.scrollHeight > el.clientHeight) || (dx && /(auto|scroll|overlay)/.test(style.overflowX) && el.scrollWidth > el.clientWidth);
    if (!can) continue;
    const top = el.scrollTop, left = el.scrollLeft;
    el.scrollBy({ left: dx, top: dy, behavior: "instant" });
    if (el.scrollTop !== top || el.scrollLeft !== left) return { moved: true };
  }
  const sx = scrollX, sy = scrollY;
  scrollBy({ left: dx, top: dy, behavior: "instant" });
  return { moved: scrollX !== sx || scrollY !== sy };
}
/** Hidden tab, frame could not move further: scroll the top page's scroller chain around the point. */
export function scrollPageAt(x, y, dx, dy) {
  if (![x, y, dx, dy].every(Number.isFinite) || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return { reason: "scroll_point_invalid" };
  const target = document.elementFromPoint(x, y);
  if (!target) return { reason: "scroll_target_unavailable" };
  const root = document.scrollingElement || document.documentElement;
  for (let el = target.parentElement; el && el !== root && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    const style = getComputedStyle(el);
    const can = (dy && /(auto|scroll|overlay)/.test(style.overflowY) && el.scrollHeight > el.clientHeight) || (dx && /(auto|scroll|overlay)/.test(style.overflowX) && el.scrollWidth > el.clientWidth);
    if (!can) continue;
    const top = el.scrollTop, left = el.scrollLeft;
    el.scrollBy({ left: dx, top: dy, behavior: "instant" });
    if (el.scrollTop !== top || el.scrollLeft !== left) return { moved: true };
  }
  const sx = scrollX, sy = scrollY;
  scrollBy({ left: dx, top: dy, behavior: "instant" });
  return { moved: scrollX !== sx || scrollY !== sy };
}
export function discardScrollTarget(nonce) {
  if (globalThis.__turnlessScrollTarget?.nonce === nonce) delete globalThis.__turnlessScrollTarget;
}
export async function trustedWheelInput(debuggerApi, tabId, x, y, dx, dy, validate, timeoutMs = 8_000) {
  const target = { tabId };
  const bounded = async (promise) => {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("browser_timeout")), timeoutMs); })]); }
    finally { clearTimeout(timer); }
  };
  try { await bounded(pendingDebuggerCleanup.get(tabId) ?? Promise.resolve()); } catch { throw new Error("debugger_busy"); }
  const attaching = debuggerApi.attach(target, "1.3");
  try { await bounded(attaching); } catch { cleanLateDebuggerAttach(debuggerApi, target, attaching); throw new Error("debugger_busy"); }
  let sent = false;
  try {
    await bounded(validate());
    sent = true;
    await bounded(debuggerApi.sendCommand(target, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: dx, deltaY: dy }));
  } catch (error) {
    if (sent) throw new Error("scroll_may_have_landed");
    throw error;
  } finally {
    const detaching = notedDetach(debuggerApi, target);
    try { await bounded(detaching); } catch { trackDebuggerCleanup(target, detaching); throw new Error(sent ? "scroll_may_have_landed" : "debugger_busy"); }
  }
}

/** Hold both screenshot targets before a trusted drag. */
export function prepareDrag(x, y, toX, toY, screenshot = null) {
  if (screenshot && Number.isFinite(screenshot.width) && Number.isFinite(screenshot.height) && Number.isFinite(innerWidth) && Number.isFinite(innerHeight) && (screenshot.width !== innerWidth || screenshot.height !== innerHeight)) return {reason:"viewport_changed"};
  if (![x, y, toX, toY].every(Number.isFinite) || [x, toX].some((v) => v < 0 || v >= innerWidth) || [y, toY].some((v) => v < 0 || v >= innerHeight)) return { reason: "drag_point_invalid" };
  const source = document.elementFromPoint(x, y), destination = document.elementFromPoint(toX, toY);
  if (!source || !destination || [source, destination].some((node) => ["IFRAME", "FRAME"].includes(node.tagName))) return { reason: "drag_target_unavailable" };
  if ([source, destination].some((node) => node.closest?.('button:not([type]), button[type="submit"], input[type="submit"], input[type="image"]'))) return { reason: "drag_submit_refused" };
  const nonce = crypto.randomUUID();
  globalThis.__turnlessDragTarget = { source, destination, x, y, toX, toY, nonce };
  return { ready: true, nonce };
}
/**
 * Where both drag points land in this frame (#31). `{top:true}` when neither is on
 * a frame. When both are on the same frame the site allows (a challenge provider or
 * an allowed origin, the same rule as clickAt), the frame src and both points in
 * that frame's own coordinates. Anything else, such as points on two frames or one
 * point in a frame, is drag_target_unavailable.
 */
export function dragFramePoint(x, y, toX, toY, allow = [], screenshot = null) {
  if (screenshot && Number.isFinite(screenshot.width) && Number.isFinite(screenshot.height) && Number.isFinite(innerWidth) && Number.isFinite(innerHeight) && (screenshot.width !== innerWidth || screenshot.height !== innerHeight)) return {reason:"viewport_changed"};
  if (![x, y, toX, toY].every(Number.isFinite) || [x, toX].some((v) => v < 0 || v >= innerWidth) || [y, toY].some((v) => v < 0 || v >= innerHeight)) return { reason: "drag_point_invalid" };
  const source = document.elementFromPoint(x, y), destination = document.elementFromPoint(toX, toY);
  if (!source || !destination) return { reason: "drag_target_unavailable" };
  const framed = (node) => ["IFRAME", "FRAME"].includes(node.tagName);
  if (!framed(source) && !framed(destination)) return { top: true };
  if (source !== destination || source.tagName !== "IFRAME") return { reason: "drag_target_unavailable" };
  let url;
  try { url = new URL(source.src, location.href); } catch { return { reason: "drag_target_unavailable" }; }
  const host = url.hostname;
  const provider =
    url.protocol === "https:" &&
    (url.origin === "https://challenges.cloudflare.com" ||
      url.origin === "https://www.recaptcha.net" ||
      (url.origin === "https://www.google.com" && url.pathname.startsWith("/recaptcha/")) ||
      host === "hcaptcha.com" ||
      host.endsWith(".hcaptcha.com") ||
      host.endsWith(".arkoselabs.com"));
  const web = url.protocol === "https:" || url.protocol === "http:";
  if (!(provider || web) || !allow.some((pattern) => new RegExp(pattern).test(url.href))) return { reason: "drag_target_unavailable" };
  const box = source.getBoundingClientRect();
  const style = getComputedStyle(source);
  const offsetX = box.left + source.clientLeft + parseFloat(style.paddingLeft || "0");
  const offsetY = box.top + source.clientTop + parseFloat(style.paddingTop || "0");
  if (![offsetX, offsetY].every(Number.isFinite)) return { reason: "drag_target_unavailable" };
  let frameIndex = -1;
  const win = source.contentWindow;
  if (win) for (let j = 0; j < window.length; j += 1) if (window[j] === win) frameIndex = frameIndex === -1 ? j : -2;
  return { frame: { src: url.href, frameIndex, offsetX, offsetY, x: x - offsetX, y: y - offsetY, toX: toX - offsetX, toY: toY - offsetY } };
}
export function checkDragTarget(nonce) {
  const held = globalThis.__turnlessDragTarget;
  if (!held || held.nonce !== nonce || !held.source.isConnected || !held.destination.isConnected || document.elementFromPoint(held.x, held.y) !== held.source || document.elementFromPoint(held.toX, held.toY) !== held.destination) return { reason: "drag_target_changed" };
  return { ready: true };
}
/** Keep trusted drag press and drop on the two held screenshot targets. */
export function guardDragInput(nonce, arm) {
  const active = globalThis.__turnlessDragInputGuard;
  if (arm === "cancel") {
    if (!active || active.nonce !== nonce) return { reason: "drag_target_changed" };
    active.cancel = true;
    return { armed: true };
  }
  if (!arm) {
    if (!active || active.nonce !== nonce) return { blocked: true };
    for (const type of active.types) active.root.removeEventListener(type, active.handler, true);
    clearTimeout(active.timer); delete globalThis.__turnlessDragInputGuard;
    return { blocked: active.blocked || !active.seenStart || !active.seenEnd };
  }
  const held = globalThis.__turnlessDragTarget;
  if (!held || held.nonce !== nonce || !held.source.isConnected || !held.destination.isConnected || document.elementFromPoint(held.x, held.y) !== held.source || document.elementFromPoint(held.toX, held.toY) !== held.destination) return { reason: "drag_target_changed" };
  const root = document;
  const guard = { nonce, root, blocked: false, seenStart: false, seenEnd: false, types: ["pointerdown", "mousedown", "dragstart", "pointerup", "mouseup", "drop"], handler: null, timer: null };
  guard.handler = event => {
    const expected = ["pointerdown", "mousedown", "dragstart"].includes(event.type) ? held.source : held.destination;
    if (!event.isTrusted) return;
    if (guard.cancel) { guard.blocked = true; event.preventDefault(); event.stopImmediatePropagation(); return; }
    const capturedRelease = ["pointerup", "mouseup"].includes(event.type) && event.composedPath().includes(held.source);
    if (!event.composedPath().includes(expected) && !capturedRelease) { guard.blocked = true; event.preventDefault(); event.stopImmediatePropagation(); return; }
    if (["pointerdown", "mousedown", "dragstart"].includes(event.type)) guard.seenStart = true;
    if (["pointerup", "mouseup", "drop"].includes(event.type)) guard.seenEnd = true;
  };
  for (const type of guard.types) root.addEventListener(type, guard.handler, true);
  guard.timer = setTimeout(() => { for (const type of guard.types) root.removeEventListener(type, guard.handler, true); if (globalThis.__turnlessDragInputGuard === guard) delete globalThis.__turnlessDragInputGuard; }, 60_000);
  globalThis.__turnlessDragInputGuard = guard;
  return { armed: true };
}
export function discardDragTarget(nonce) {
  if (globalThis.__turnlessDragTarget?.nonce === nonce) delete globalThis.__turnlessDragTarget;
}
export function checkDragDestination(nonce) {
  const held = globalThis.__turnlessDragTarget;
  if (!held || held.nonce !== nonce || !held.source.isConnected || !held.destination.isConnected || document.elementFromPoint(held.toX, held.toY) !== held.destination) return { reason: "drag_target_changed" };
  return { ready: true };
}
export async function trustedDragInput(debuggerApi, tabId, x, y, toX, toY, validate, validateDrop, timeoutMs = 8_000, cancelGuard = async () => {}, onDispatch = undefined) {
  const target = { tabId };
  const bounded = async (promise) => {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("browser_timeout")), timeoutMs); })]); }
    finally { clearTimeout(timer); }
  };
  try { await bounded(pendingDebuggerCleanup.get(tabId) ?? Promise.resolve()); } catch { throw new Error("debugger_busy"); }
  const attaching = debuggerApi.attach(target, "1.3");
  try { await bounded(attaching); } catch { cleanLateDebuggerAttach(debuggerApi, target, attaching); throw new Error("debugger_busy"); }
  let sent = false, released = false;
  try {
    await bounded(validate());
    sent = true;
    onDispatch?.();
    await bounded(debuggerApi.sendCommand(target, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }));
    for (let i = 1; i <= 5; i++) await bounded(debuggerApi.sendCommand(target, "Input.dispatchMouseEvent", { type: "mouseMoved", x: x + (toX - x) * i / 5, y: y + (toY - y) * i / 5, button: "left", buttons: 1 }));
    await bounded(validateDrop());
    await bounded(debuggerApi.sendCommand(target, "Input.dispatchMouseEvent", { type: "mouseReleased", x: toX, y: toY, button: "left", buttons: 0, clickCount: 1 }));
    released = true;
  } catch (error) {
    if (sent && !released) {
      try { await bounded(cancelGuard()); } catch {}
      try { await bounded(debuggerApi.sendCommand(target, "Input.dispatchMouseEvent", { type: "mouseReleased", x: toX, y: toY, button: "left", buttons: 0, clickCount: 1 })); } catch {}
    }
    if (sent) throw new Error("drag_may_have_landed");
    throw error;
  } finally {
    const detaching = notedDetach(debuggerApi, target);
    try { await bounded(detaching); } catch { trackDebuggerCleanup(target, detaching); throw new Error(sent ? "drag_may_have_landed" : "debugger_busy"); }
  }
}

/**
 * In the top frame: whether focus sits inside a child frame, and that frame's
 * one index in window.frames (-1 when its window shows up more than once).
 */
export function focusedFrameIndex() {
  const shadowOf = (element) => {
    if (element?.namespaceURI !== "http://www.w3.org/1999/xhtml") return null;
    try { return globalThis.chrome?.dom?.openOrClosedShadowRoot?.(element) ?? element.shadowRoot ?? null; } catch { return null; }
  };
  let element = document.activeElement;
  for (let depth = 0; element && depth < 32; depth++) {
    const inner = shadowOf(element)?.activeElement;
    if (!inner || inner === element) break;
    element = inner;
  }
  if (!(element instanceof HTMLIFrameElement || element instanceof HTMLFrameElement)) return { inFrame: false, active: element ? String(element.tagName).toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 24) || "unknown" : "none" };
  const win = element.contentWindow;
  let frameIndex = null;
  if (win) for (let j = 0; j < window.length; j += 1) if (window[j] === win) frameIndex = frameIndex === null ? j : -1;
  return { inFrame: true, frameIndex };
}

/** Value-free focus state beside a held select (#39): the active element's tag and whether this frame has focus. */
export function selectFocusState(nonce) {
  const held = globalThis.__turnlessSelection;
  if (!held || held.nonce !== nonce) return { active: "unheld" };
  const active = held.select.getRootNode().activeElement;
  let frameFocused = null;
  try { frameFocused = document.hasFocus(); } catch {}
  return { active: active ? String(active.tagName).toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 24) || "unknown" : "none", frameFocused, open: (() => { try { return held.select.matches(":open"); } catch { return null; } })() };
}

/** In any child frame: its one index in its parent's window.frames (-1 when unknown), and its origin (#31). */
export function frameSelfIndex() {
  let frameIndex = -1;
  try {
    if (window.parent !== window)
      for (let j = 0; j < window.parent.length; j += 1)
        if (window.parent[j] === window) frameIndex = frameIndex === -1 ? j : -2;
  } catch {
    frameIndex = -1;
  }
  return { frameIndex, origin: location.origin };
}

/** In a child frame: its one index in the top's window.frames, and its origin. */
export function frameFocus() {
  let frameIndex = null;
  try {
    if (window.parent !== window && window.parent === window.top)
      for (let j = 0; j < window.parent.length; j += 1)
        if (window.parent[j] === window) frameIndex = frameIndex === null ? j : -1;
  } catch {
    frameIndex = null;
  }
  return { frameIndex, origin: location.origin };
}

/** Literal text into the focused field; never into a password field. */
export function prepareRichTyping(text, mask = false) {
  const shadowOf = (element) => {
    if (element?.namespaceURI !== "http://www.w3.org/1999/xhtml") return null;
    try { return globalThis.chrome?.dom?.openOrClosedShadowRoot?.(element) ?? element.shadowRoot ?? null; } catch { return null; }
  };
  let element = document.activeElement;
  for (let depth = 0; element && depth < 32; depth++) {
    const inner = shadowOf(element)?.activeElement;
    if (!inner || inner === element) break;
    element = inner;
  }
  // Remember where a masked field sits, so a re-render that swaps in a new element
  // (same id, name or autocomplete, or the same place in its form) inherits the mark.
  const remember = (field) => {
    const root = field.getRootNode();
    const form = field.closest?.("form") ?? null;
    const controls = (scope) => [...scope.querySelectorAll('input:not([type="hidden"]),textarea,[contenteditable]:not([contenteditable="false"])')];
    const forms = [...root.querySelectorAll("form")];
    const slots = (globalThis.__turnlessMaskSlots ??= []);
    if (slots.some((slot) => slot.ref.deref() === field)) return;
    slots.push({ ref: new WeakRef(field), root: new WeakRef(root), tag: field.tagName, id: field.id || "", name: field.getAttribute("name") || "", autocomplete: (field.getAttribute("autocomplete") || "").toLowerCase(),
      form: form ? { id: form.id || "", name: form.getAttribute("name") || "", index: forms.indexOf(form) } : null, index: controls(form ?? root).indexOf(field) });
  };
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    if (element.disabled || element.readOnly) return { reason: "field_read_only" };
    if (element instanceof HTMLInputElement && element.type === "password") return { reason: "password_field" };
    const autocomplete = (element.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
    if (autocomplete.some((token) => token.startsWith("cc-")) ||
        ["cardNumber", "cardExpiry", "cardCvc"].includes(element.name) ||
        ["cardNumber", "cardExpiry", "cardCvc"].includes(element.id) ||
        (globalThis.__turnlessFilled?.has(element) && !(mask && globalThis.__turnlessMaskTyped?.has(element)))) return { reason: "private_field" };
    // A masked typing (#39) marks the field filled before the first character, so
    // every screenshot from here on hides it in this frame's own walk.
    const hide = () => {
      if (!mask) return;
      (globalThis.__turnlessFilled ??= new WeakSet()).add(element);
      (globalThis.__turnlessMaskTyped ??= new WeakSet()).add(element);
      remember(element);
    };
    const picker = element instanceof HTMLInputElement && /^(date|time|datetime-local|month|week)$/i.test(element.type || "") ? element.type.toLowerCase() : null;
    if (picker) {
      // A native date or time field takes one whole ISO value, never keystrokes.
      const formats = { date: /^\d{4}-\d{2}-\d{2}$/, month: /^\d{4}-\d{2}$/, week: /^\d{4}-W\d{2}$/, time: /^\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/, "datetime-local": /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/ };
      if (!formats[picker].test(text)) return { reason: "picker_value_format" };
      const nonce = crypto.randomUUID();
      hide();
      globalThis.__turnlessRichTyping = { element, nonce, text, mode: "picker", mask };
      return { mode: "picker", nonce };
    }
    const start = element.selectionStart ?? element.value.length;
    const end = element.selectionEnd ?? element.value.length;
    const nonce = crypto.randomUUID();
    const expected = element.value.slice(0, start) + text + element.value.slice(end);
    hide();
    globalThis.__turnlessRichTyping = { element, nonce, text: expected, mode: "ordinary", mask };
    return { mode: "ordinary", nonce };
  }
  if (element?.isContentEditable !== true) return { reason: "no_focused_field" };
  if (mask) {
    (globalThis.__turnlessFilled ??= new WeakSet()).add(element);
    (globalThis.__turnlessMaskTyped ??= new WeakSet()).add(element);
    remember(element);
  }
  const nonce = crypto.randomUUID();
  globalThis.__turnlessRichTyping = { element, nonce, text, mask };
  return { mode: "rich", nonce };
}

export function checkRichTyping(nonce, final = false) {
  const held = globalThis.__turnlessRichTyping;
  if (final) delete globalThis.__turnlessRichTyping;
  if (!held || held.nonce !== nonce) return { reason: "focus_changed" };
  const shadowOf = (element) => {
    if (element?.namespaceURI !== "http://www.w3.org/1999/xhtml") return null;
    try { return globalThis.chrome?.dom?.openOrClosedShadowRoot?.(element) ?? element.shadowRoot ?? null; } catch { return null; }
  };
  let focused = document.activeElement;
  for (let depth = 0; focused && depth < 32; depth++) {
    const inner = shadowOf(focused)?.activeElement;
    if (!inner || inner === focused) break;
    focused = inner;
  }
  if (focused !== held.element || !held.element.isConnected ||
      (held.mode !== "ordinary" && held.element.isContentEditable !== true))
    return { reason: "focus_changed" };
  if (held.mode === "ordinary") {
    const element = held.element;
    const tokens = (element.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
    if (element.type === "password" || tokens.some((token) => token.startsWith("cc-")) ||
        ["cardNumber", "cardExpiry", "cardCvc"].includes(element.name) ||
        ["cardNumber", "cardExpiry", "cardCvc"].includes(element.id) ||
        (globalThis.__turnlessFilled?.has(element) && !(held.mask && globalThis.__turnlessMaskTyped?.has(element)))) return { reason: "private_field" };
  }
  if (!final) return { ready: true };
  const normalize = (value) => value.replace(/\r\n?/g, "\n").replace(/\s+$/u, "");
  if (held.mode === "ordinary") {
    const actual = normalize(held.element.value), expected = normalize(held.text);
    return actual === expected ? { typed: true } : { reason: "typing_mismatch", expectedLength: expected.length, actualLength: actual.length };
  }
  // Draft's empty blocks use a placeholder <br>; innerText counts both the
  // block boundary and that placeholder. Read only a fully recognized Draft
  // block tree, otherwise retain the general rendered-text comparison.
  let readback = held.element.innerText;
  const roots = [...(held.element.children ?? [])];
  if (roots.length === 1 && roots[0].getAttribute("data-contents") === "true") {
    const blocks = [...roots[0].children];
    const pieces = [];
    let recognized = blocks.length > 0;
    for (const block of blocks) {
      if (block.getAttribute("data-block") !== "true") { recognized = false; break; }
      const leaves = [...block.querySelectorAll('[data-text="true"]')];
      if (!leaves.length || leaves.some((leaf) => !((leaf.tagName === "SPAN" && leaf.children.length === 0) || (leaf.tagName === "BR" && leaves.length === 1)))) {
        recognized = false; break;
      }
      const text = leaves.map((leaf) => leaf.textContent ?? "").join("");
      if (block.textContent !== text) { recognized = false; break; }
      pieces.push(text);
    }
    if (recognized) readback = pieces.join("\n");
  }
  const expected = normalize(held.text), actual = normalize(readback);
  return expected === actual ? { typed: true } : { reason: "typing_mismatch", expectedLength: expected.length, actualLength: actual.length };
}

/** Set the held date or time field's ISO value; reports only whether it took. */
export function setPickerValue(nonce) {
  const held = globalThis.__turnlessRichTyping;
  delete globalThis.__turnlessRichTyping;
  if (!held || held.nonce !== nonce || held.mode !== "picker") return { reason: "focus_changed" };
  const shadowOf = (element) => {
    if (element?.namespaceURI !== "http://www.w3.org/1999/xhtml") return null;
    try { return globalThis.chrome?.dom?.openOrClosedShadowRoot?.(element) ?? element.shadowRoot ?? null; } catch { return null; }
  };
  let focused = document.activeElement;
  for (let depth = 0; focused && depth < 32; depth++) {
    const inner = shadowOf(focused)?.activeElement;
    if (!inner || inner === focused) break;
    focused = inner;
  }
  const element = held.element;
  if (focused !== element || !element.isConnected) return { reason: "focus_changed" };
  if (element.disabled || element.readOnly) return { reason: "field_read_only" };
  if (!/^(date|time|datetime-local|month|week)$/i.test(element.type || "") || (globalThis.__turnlessFilled?.has(element) && !(held.mask && globalThis.__turnlessMaskTyped?.has(element)))) return { reason: "focus_changed" };
  // The native setter bypasses framework value trackers, so the page's own
  // input and change handlers see the new value.
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(element, held.text);
  element.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertReplacementText" }));
  element.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  return element.value === held.text ? { typed: true } : { reason: "picker_value_rejected" };
}

export function discardRichTyping(nonce) {
  if (globalThis.__turnlessRichTyping?.nonce === nonce) delete globalThis.__turnlessRichTyping;
}

/** Trusted input is scoped to one verified rich field; any uncertain delivery is not retried. */
export async function trustedRichInput(debuggerApi, tabId, text, validate, timeoutMs = 8_000, ordinary = false) {
  const target = { tabId };
  const deadline = Date.now() + 35_000;
  const bounded = async (work) => {
    let timer;
    const limit = Math.min(timeoutMs, deadline - Date.now());
    if (limit <= 0) throw new Error("browser_timeout");
    try { return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("browser_timeout")), limit); })]); }
    finally { clearTimeout(timer); }
  };
  try { await bounded(pendingDebuggerCleanup.get(tabId) ?? Promise.resolve()); } catch { throw new Error("debugger_busy"); }
  const attaching = debuggerApi.attach(target, "1.3");
  try { await bounded(attaching); } catch { cleanLateDebuggerAttach(debuggerApi, target, attaching); throw new Error("debugger_busy"); }
  let inputStarted = false;
  try {
    const lines = ordinary ? [text] : text.replace(/\r\n?/g, "\n").split("\n");
    for (let index = 0; index < lines.length; index++) {
      if (index) {
        await bounded(validate());
        inputStarted = true;
        const event = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 8 };
        await bounded(debuggerApi.sendCommand(target, "Input.dispatchKeyEvent", { type: "keyDown", ...event }));
        await bounded(validate());
        await bounded(debuggerApi.sendCommand(target, "Input.dispatchKeyEvent", { type: "keyUp", ...event }));
        await bounded(new Promise((resolve) => setTimeout(resolve, 0)));
      }
      if (lines[index]) {
        await bounded(validate());
        inputStarted = true;
        await bounded(debuggerApi.sendCommand(target, "Input.insertText", { text: lines[index] }));
        await bounded(new Promise((resolve) => setTimeout(resolve, 0)));
      }
    }
    await bounded(validate());
  } catch (error) {
    if (inputStarted) throw new Error("typing_may_have_landed");
    throw error;
  } finally {
    const detaching = notedDetach(debuggerApi, target);
    try { await bounded(detaching); } catch { trackDebuggerCleanup(target, detaching); throw new Error(inputStarted ? "typing_may_have_landed" : "debugger_busy"); }
  }
}

/**
 * One trusted character per box of a split code group (#39), in order, on one
 * debugger session. `prepare(index)` re-checks the page and focuses that box
 * before each character; nothing is sent if it throws.
 */
export async function trustedCodeBoxes(debuggerApi, tabId, characters, prepare, timeoutMs = 8_000) {
  const target = { tabId };
  const deadline = Date.now() + 35_000;
  const bounded = async (work) => {
    let timer;
    const limit = Math.min(timeoutMs, deadline - Date.now());
    if (limit <= 0) throw new Error("browser_timeout");
    try { return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("browser_timeout")), limit); })]); }
    finally { clearTimeout(timer); }
  };
  try { await bounded(pendingDebuggerCleanup.get(tabId) ?? Promise.resolve()); } catch { throw new Error("debugger_busy"); }
  const attaching = debuggerApi.attach(target, "1.3");
  try { await bounded(attaching); } catch { cleanLateDebuggerAttach(debuggerApi, target, attaching); throw new Error("debugger_busy"); }
  let inputStarted = false;
  try {
    for (let index = 0; index < characters.length; index++) {
      await bounded(prepare(index));
      inputStarted = true;
      await bounded(debuggerApi.sendCommand(target, "Input.insertText", { text: characters[index] }));
      // Let the page's own input handler run (and move focus) before the next box.
      await bounded(new Promise((resolve) => setTimeout(resolve, 30)));
    }
  } catch (error) {
    if (inputStarted) throw new Error("code_may_have_landed");
    throw error;
  } finally {
    const detaching = notedDetach(debuggerApi, target);
    try { await bounded(detaching); } catch { trackDebuggerCleanup(target, detaching); throw new Error(inputStarted ? "code_may_have_landed" : "debugger_busy"); }
  }
}

/**
 * First half of a private fill: holds the focused field and says what it is.
 * The second half fills only that same element, still focused.
 */
export function holdFocusedField() {
  // Descend through open and closed shadow roots (web components keep their
  // real input inside one); inlined because each function is injected alone.
  const shadowOf = (element) => {
    if (element?.namespaceURI !== "http://www.w3.org/1999/xhtml") return null;
    try {
      return (
        globalThis.chrome?.dom?.openOrClosedShadowRoot?.(element) ?? element.shadowRoot ?? null
      );
    } catch {
      return null;
    }
  };
  let element = document.activeElement;
  for (let depth = 0; element && depth < 32; depth++) {
    const inner = shadowOf(element)?.activeElement;
    if (!inner || inner === element) break;
    element = inner;
  }
  // A custom dropdown (#39, Google's birth month): a focused control, or focus inside
  // its list, whose one ARIA listbox is open and visible. Inputs keep the text route.
  if (element && !(element instanceof HTMLInputElement) && !(typeof HTMLSelectElement === "function" && element instanceof HTMLSelectElement)) {
    const root = element.getRootNode?.() ?? document;
    const byId = (id) => root.getElementById?.(id) ?? element.ownerDocument?.getElementById?.(id) ?? null;
    const shown = (node) => {
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return node.isConnected && rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    };
    const owned = (control) => {
      const ids = `${control.getAttribute("aria-controls") || ""} ${control.getAttribute("aria-owns") || ""}`.split(/\s+/).filter(Boolean);
      const lists = [...ids.map(byId), ...control.querySelectorAll('[role="listbox"]')].filter((node) => node?.getAttribute?.("role") === "listbox");
      return [...new Set(lists)];
    };
    const inList = element.closest?.('[role="listbox"]');
    let control = null, lists = [];
    if (inList) {
      const id = inList.id;
      const named = id ? [...root.querySelectorAll("[aria-controls], [aria-owns]")].filter((node) => owned(node).includes(inList)) : [];
      control = named.length === 1 ? named[0] : inList.parentElement?.closest?.('[role="combobox"]') ?? null;
      lists = control ? owned(control).filter((list) => list === inList) : [];
    } else if (element.getAttribute("role") === "combobox" || /^(?:listbox|true)$/.test(element.getAttribute("aria-haspopup") || "") || (element.getAttribute("role") === "button" && owned(element).length > 0)) {
      control = element;
      lists = owned(element);
    }
    // Value-free detail for a refusal: tags, fixed flags and counts, never text.
    const visible = [...document.querySelectorAll('[role="listbox"]')].filter(shown);
    const word = (text, fallback) => (/^[a-z][a-z0-9-]{0,30}$/.test(text) ? text : fallback);
    const detail = `tag=${word(String(element.tagName || "").toLowerCase(), "other")} role=${word(String(element.getAttribute("role") || "").toLowerCase(), element.hasAttribute("role") ? "other" : "none")} haspopup=${element.hasAttribute("aria-haspopup") ? "yes" : "no"} controls=${element.hasAttribute("aria-controls") ? "yes" : "no"} owns=${element.hasAttribute("aria-owns") ? "yes" : "no"} lists=${visible.length}${(() => {
      // What the page did with focus after the last click (#20), flags and counts only:
      // never a label, text, id or attribute string. Present only for a click this document armed.
      const watch = globalThis.__turnlessFocusWatch;
      if (!watch) return "";
      const clicked = watch.element, group = (node) => node?.closest?.('[role="group"]') ?? null, form = (node) => node?.closest?.("form") ?? null;
      const sameGroup = !!clicked?.isConnected && !!group(clicked) && group(clicked) === group(element);
      const sameForm = !!clicked?.isConnected && !!form(clicked) && form(clicked) === form(element);
      return ` click=${watch.field ? "field" : "other"} got=${watch.gained ? "yes" : "no"} lost=${watch.lost ? "yes" : "no"} ms=${watch.lostMs === null ? "none" : watch.lostMs} group=${sameGroup ? "yes" : "no"} form=${sameForm ? "yes" : "no"} guard=${watch.guardBlocked ? "blocked" : "clear"}`;
    })()}`;
    // No ARIA link (Google's month trigger is a plain div): in the top frame only,
    // the one listbox visible now that was not visible before the last click.
    // The focused element, or the element the click landed on, is the control.
    // When the page moved focus onto an option of that list (Google does), the
    // list must be the fresh one and the clicked element, outside it, is the control.
    const watch = globalThis.__turnlessListWatch;
    if (!control && typeof window !== "undefined" && window === window.top && watch) {
      const body = element === document.body || element === document.documentElement;
      const clicked = watch.target?.isConnected ? watch.target : null;
      const trigger = inList ? (clicked && !inList.contains(clicked) ? clicked : null) : !body ? element : clicked;
      if (trigger && !(trigger instanceof HTMLInputElement)) {
        if (visible.length === 0) return { held: false, reason: "list_not_open", detail };
        const fresh = visible.filter((list) => !watch.before.has(list));
        if (visible.length !== 1 || fresh.length !== 1 || (inList && fresh[0] !== inList)) return { held: false, reason: "focused_field_not_supported", detail };
        control = trigger;
        lists = fresh;
      }
    }
    if (control) {
      if (control.getAttribute("aria-disabled") === "true") return { held: false, reason: "focused_field_not_supported", detail };
      const open = lists.filter(shown);
      if (open.length === 0) return { held: false, reason: "list_not_open", detail };
      if (open.length !== 1) return { held: false, reason: "focused_field_not_supported", detail };
      const nonce = crypto.randomUUID();
      globalThis.__turnlessHeld = { element, nonce, control, list: open[0] };
      return { held: true, nonce, type: "listbox", origin: location.origin };
    }
    return { held: false, reason: "focused_field_not_supported", detail };
  }
  // A single-choice dropdown takes only a birthday part (#39); the server checks the kind.
  if ((typeof HTMLSelectElement === "function" && element instanceof HTMLSelectElement) && !element.multiple && !element.disabled) {
    const nonce = crypto.randomUUID();
    globalThis.__turnlessHeld = { element, nonce };
    return { held: true, nonce, type: "select", origin: location.origin };
  }
  if (!(element instanceof HTMLInputElement) || element.disabled || element.readOnly)
    return { held: false, reason: "focused_field_not_supported" };
  const type = (element.type || "text").toLowerCase();
  if (!["text", "email", "password", "tel", "number", "search", "date"].includes(type))
    return { held: false, reason: "focused_field_not_supported" };
  // A card field by its autocomplete token, else by the names hosted Stripe Checkout gives it.
  // Stripe Elements renders in a cross-origin iframe, reached only when the site allows its origin (#39).
  const tokens = (element.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
  const named = {
    cardNumber: "cc-number",
    cardExpiry: "cc-exp",
    cardCvc: "cc-csc",
  };
  const cardField =
    // cc-exp-month and cc-exp-year take no kind, so every fill there is refused.
    ["cc-number", "cc-exp", "cc-exp-month", "cc-exp-year", "cc-csc", "cc-name"].find((token) =>
      tokens.includes(token),
    ) ??
    (Object.hasOwn(named, element.name) ? named[element.name] : undefined) ??
    (Object.hasOwn(named, element.id) ? named[element.id] : undefined);
  const nonce = crypto.randomUUID();
  globalThis.__turnlessHeld = { element, nonce, type };
  return { held: true, nonce, type, origin: location.origin, ...(cardField ? { cardField } : {}) };
}

/**
 * Second half: the value goes into the held field and is never read back. For a
 * held dropdown, `part` (month, day or year) picks the one option that means
 * `value`; none or several is refused and nothing changes.
 */
export function fillHeldField(nonce, value, part = null, code = false, nativeBirthDate = false) {
  const held = globalThis.__turnlessHeld;
  delete globalThis.__turnlessHeld;
  if (!held || held.nonce !== nonce) return { filled: false, reason: "focus_changed" };
  const { element } = held;
  // Descend through open and closed shadow roots (web components keep their
  // real input inside one); inlined because each function is injected alone.
  const shadowOf = (element) => {
    if (element?.namespaceURI !== "http://www.w3.org/1999/xhtml") return null;
    try {
      return (
        globalThis.chrome?.dom?.openOrClosedShadowRoot?.(element) ?? element.shadowRoot ?? null
      );
    } catch {
      return null;
    }
  };
  let focused = document.activeElement;
  for (let depth = 0; focused && depth < 32; depth++) {
    const inner = shadowOf(focused)?.activeElement;
    if (!inner || inner === focused) break;
    focused = inner;
  }
  if (focused !== element || !element.isConnected)
    return { filled: false, reason: "focus_changed" };
  if (nativeBirthDate || held.type === "date" || element.type === "date") {
    if (!nativeBirthDate || held.type !== "date" || !(element instanceof HTMLInputElement) ||
        element.type !== "date" || element.disabled || element.readOnly ||
        !/^\d{4}-\d{2}-\d{2}$/.test(value))
      return { filled: false, reason: "focused_field_not_supported" };
    (globalThis.__turnlessFilled ??= new WeakSet()).add(element);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(element, value);
    if (element.value === "") return { filled: false, reason: "picker_value_rejected" };
    element.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertReplacementText" }));
    element.dispatchEvent(new Event("change", { bubbles: true, composed: true }));

    return { filled: true };
  }
  // A split code group (#39): boxes of maxlength 1 sharing a parent (up to four levels,
  // never past the form), or a run of 4 to 8 one-time-code or numeric inputs that hold
  // at most one character each. Inlined because each function is injected alone.
  const codeBoxes = (element) => {
    const plain = (input) => input instanceof HTMLInputElement && !input.disabled &&
      ["text", "tel", "number", "password"].includes((input.type || "text").toLowerCase());
    const single = (input) => plain(input) && input.maxLength === 1;
    const numeric = (input) => plain(input) && input.maxLength <= 1 &&
      (/(?:^|\s)one-time-code(?:\s|$)/i.test(input.getAttribute("autocomplete") || "") || (input.getAttribute("inputmode") || "").toLowerCase() === "numeric");
    if (!single(element) && !numeric(element)) return null;
    let node = element.parentElement;
    for (let depth = 0; node && depth < 4; depth++, node = node.parentElement) {
      const inputs = [...node.querySelectorAll("input")];
      const singles = inputs.filter(single);
      if (single(element) && singles.length >= 2) return singles;
      const run = inputs.filter(numeric);
      if (run.length >= 4 && run.length <= 8) return run;
      if (node.tagName === "FORM") break;
    }
    return single(element) ? [element] : null;
  };
  const isPart = part === "month" || part === "day" || part === "year";
  const isSelect = typeof HTMLSelectElement === "function" && element instanceof HTMLSelectElement;
  const isList = Boolean(held.list);
  const digitInput = isPart && element instanceof HTMLInputElement && !element.disabled && !element.readOnly &&
    ["text", "number", "tel"].includes((element.type || "text").toLowerCase());
  if ((isSelect || isList) ? !isPart : isPart && !digitInput)
    return { filled: false, reason: "focused_field_not_supported" };
  const want = Number(value);
  const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const number = (text) => (/^\d{1,4}$/.test(text) ? Number(text) : NaN);
  // Whether an option with this text and raw value means `target` for the part.
  const meansAt = (rawText, rawValue, target) => {
    const text = String(rawText ?? "").replace(/\s+/g, " ").trim().toLowerCase();
    const raw = String(rawValue ?? "").trim();
    if (part === "year") return /^\d{4}$/.test(raw) ? Number(raw) === target : /^\d{4}$/.test(text) && Number(text) === target;
    if (number(raw) === target || number(text) === target) return true;
    return part === "month" && /^[a-z]{3,9}\.?$/.test(text) && months.indexOf(text.slice(0, 3)) + 1 === target &&
      (text.replace(".", "").length === 3 || ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"][target - 1] === text);
  };
  // The part must fit the options (#39): count only options that mean a part value, so a
  // placeholder ("Month" with value "", 0, -1 or text) never counts. Each month exactly once;
  // days 1 to 28 exactly once and 29 to 31 at most once; then the wanted value exactly once.
  // A numbered option past the part's range (13 to 31 in a day dropdown, 1876 in a year
  // one) means the focus is on another part, as when a country puts the day first; only a
  // zero placeholder ("00", "0000") may sit outside it.
  // The detail names the failed check and counts only, never the owner's value.
  const shapeRefusal = (options, means, numbers) => {
    const refuse = (detail) => ({ filled: false, reason: "option_not_found", detail });
    if (!Number.isInteger(want)) return refuse("check=value");
    const span = part === "month" ? 12 : part === "day" ? 31 : 0;
    if (span) {
      const counts = Array.from({ length: span }, (_, i) => options.filter((option) => means(option, i + 1)).length);
      const counted = options.filter((option) => counts.some((_, i) => means(option, i + 1))).length;
      const stray = options.filter((option) => numbers(option).some((n) => Number.isInteger(n) && n !== 0 && (n < 1 || n > span))).length;
      const needed = part === "month" ? 12 : 28;
      if (stray > 0 || counts.some((count, i) => count > 1 || (i < needed && count !== 1))) return refuse(`check=shape counted=${counted}${stray ? ` stray=${stray}` : ""}`);
    }
    const matched = options.filter((option) => means(option, want)).length;
    return matched === 1 ? null : refuse(`check=match matched=${matched}`);
  };
  if (isList) {
    const { control, list } = held;
    const shown = (node) => {
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return node.isConnected && rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    };
    if (!control.isConnected || !shown(list) || control.getAttribute("aria-disabled") === "true") return { filled: false, reason: "focus_changed" };
    const options = [...list.querySelectorAll('[role="option"]')].filter((option) => option.getAttribute("aria-disabled") !== "true" && option.closest('[role="listbox"]') === list);
    const label = (option) => option.getAttribute("aria-label") || option.textContent;
    const raw = (option) => option.getAttribute("data-value") ?? option.getAttribute("value") ?? "";
    const refused = shapeRefusal(options, (option, at) => meansAt(label(option), raw(option), at), (option) => [number(String(raw(option)).trim()), number(String(label(option) ?? "").replace(/\s+/g, " ").trim())]);
    if (refused) return refused;
    const option = options.filter((option) => meansAt(label(option), raw(option), want))[0];
    option.scrollIntoView?.({ block: "nearest" });
    const rect = option.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    if (!shown(option) || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return { filled: false, reason: "option_not_found", detail: "check=visible" };
    const pointed = document.elementFromPoint(x, y);
    if (!pointed || !(pointed === option || option.contains(pointed))) return { filled: false, reason: "option_not_found", detail: "check=on_top" };
    globalThis.__turnlessListFill = { nonce, control, list, option, element, x, y, before: String(control.textContent ?? "") };
    // Only the point leaves; the background clicks it with trusted input, then checks.
    return { filled: false, click: true, x, y };
  }
  if (isSelect) {
    const options = [...element.options].filter((option) => !option.disabled);
    const refused = shapeRefusal(options, (option, at) => meansAt(option.textContent, option.value, at), (option) => [number(String(option.value).trim()), number(String(option.textContent ?? "").replace(/\s+/g, " ").trim())]);
    if (refused) return refused;
    const chosen = options.filter((option) => meansAt(option.textContent, option.value, want))[0];
    element.selectedIndex = chosen.index;
    element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    element.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    (globalThis.__turnlessFilled ??= new WeakSet()).add(element); globalThis.__turnlessMaskTyped?.delete(element);
    return { filled: true };
  }
  // A code into a split group goes in one character per box by the background's trusted
  // input (#39). The group must have exactly one box per character; the refusal says counts only.
  const boxes = code && !part && element instanceof HTMLInputElement ? codeBoxes(element) : null;
  if (boxes) {
    const characters = [...String(value).replace(/[\s-]/g, "")];
    if (boxes.length !== characters.length)
      return { filled: false, reason: "code_boxes_mismatch", detail: `check=boxes found=${boxes.length} want=${characters.length}` };
    const filled = (globalThis.__turnlessFilled ??= new WeakSet());
    // Masked before the first character is sent, whatever the outcome.
    for (const box of boxes) filled.add(box);
    globalThis.__turnlessCodeFill = { nonce, boxes, characters };
    return { filled: false, boxes: boxes.length };
  }
  let inserted = false;
  try {
    element.select();
    inserted = document.execCommand("insertText", false, value) && element.value === value;
  } catch {}
  if (!inserted) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(element, value);
    element.dispatchEvent(
      new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText" }),
    );
  }
  element.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  (globalThis.__turnlessFilled ??= new WeakSet()).add(element); globalThis.__turnlessMaskTyped?.delete(element);
  return { filled: true };
}

/**
 * A custom-list private fill (#39), around the background's trusted click:
 * "point" re-checks the option is still where it was and still on top; "result"
 * says only whether that option is now chosen, and marks the control private.
 */
export function checkListFill(nonce, phase) {
  const held = globalThis.__turnlessListFill;
  if (!held || held.nonce !== nonce) return { reason: "focus_changed" };
  const { control, list, option, x, y } = held;
  if (phase === "point") {
    const pointed = document.elementFromPoint(x, y);
    if (!control.isConnected || !list.isConnected || !option.isConnected || option.closest('[role="listbox"]') !== list || !pointed || !(pointed === option || option.contains(pointed)))
      return { reason: "focus_changed" };
    return { ready: true, x, y };
  }
  delete globalThis.__turnlessListFill;
  const filled = (globalThis.__turnlessFilled ??= new WeakSet());
  // Masked from here on whatever the outcome: a click was sent at the option.
  filled.add(control);
  filled.add(list);
  if (held.element !== control) filled.add(held.element);
  const norm = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
  const chosen = option.isConnected && option.getAttribute("aria-selected") === "true";
  const shows = control.isConnected && norm(control.textContent) !== norm(held.before) && norm(control.textContent).includes(norm(option.getAttribute("aria-label") || option.textContent));
  return chosen || shows ? { filled: true } : { reason: "fill_may_have_landed" };
}
export function discardListFill(nonce) {
  if (globalThis.__turnlessListFill?.nonce === nonce) delete globalThis.__turnlessListFill;
}

/**
 * A split code fill (#39), around each trusted character: "box" focuses box `index`
 * (still connected, in this document) and selects it, so the character replaces
 * anything there; "result" says only whether every box holds exactly its one
 * character, and how many do. No value leaves the page.
 */
export function checkCodeBox(nonce, phase, index = 0) {
  const held = globalThis.__turnlessCodeFill;
  if (!held || held.nonce !== nonce) return { reason: "focus_changed" };
  const { boxes, characters } = held;
  if (phase === "box") {
    const box = boxes[index];
    if (!box || !boxes.every((item) => item.isConnected && item.ownerDocument === document) || box.disabled || box.readOnly)
      return { reason: "focus_changed" };
    const root = box.getRootNode();
    if (root.activeElement !== box) box.focus();
    if (root.activeElement !== box) return { reason: "focus_changed" };
    try { box.select(); } catch {}
    return { ready: true };
  }
  delete globalThis.__turnlessCodeFill;
  const ok = boxes.filter((box, i) => box.isConnected && String(box.value).length === 1 && box.value === characters[i]).length;
  return ok === boxes.length ? { filled: true } : { reason: "code_may_have_landed", detail: `check=typed boxes=${boxes.length} ok=${ok}` };
}
export function discardCodeFill(nonce) {
  if (globalThis.__turnlessCodeFill?.nonce === nonce) delete globalThis.__turnlessCodeFill;
}

/**
 * Key-like runs on the page and in its fields. With no baseline, only their
 * fingerprints. With one, the single key not in it: the only new one, else
 * the only new one in the focused element, else the only new one with a
 * secret-key prefix, else the only new one the user can see.
 */
/** Scan visible enrollment material in the isolated world; only hashes leave during arming. */
export async function scanEnrollment(expectedOrigin, what, baseline) {
  if (location.origin !== expectedOrigin) return { reason: "origin_not_allowed" };
  if (what !== "totp" && what !== "backup-codes") return { reason: "page_key_not_found" };
  const candidates = new Set();
  let walked = 0;
  const visible = element => element.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) ?? false;
  const isPrivate = field => globalThis.__turnlessFilled?.has(field) === true ||
    /^(?:password|hidden)$/i.test(field.type || "") ||
    /password|one-time-code|(?:^|\s)cc-/i.test(field.getAttribute?.("autocomplete") || "") ||
    ["cardNumber", "cardExpiry", "cardCvc"].some(name => field.name === name || field.id === name);
  // This function is injected on its own, so keep validation in step with the
  // server's validEnrollmentTotp rather than depending on module closures.
  const validTotp = value => {
    let seed = value;
    if (value.startsWith("otpauth://")) {
      let uri;
      try { uri = new URL(value); } catch { return false; }
      if (uri.protocol !== "otpauth:" || uri.hostname !== "totp" || uri.username || uri.password || uri.hash) return false;
      const allowed = new Set(["secret", "issuer", "algorithm", "digits", "period"]);
      for (const key of uri.searchParams.keys()) if (!allowed.has(key) || uri.searchParams.getAll(key).length !== 1) return false;
      if ((uri.searchParams.has("algorithm") && uri.searchParams.get("algorithm") !== "SHA1") ||
          (uri.searchParams.has("digits") && uri.searchParams.get("digits") !== "6") ||
          (uri.searchParams.has("period") && uri.searchParams.get("period") !== "30")) return false;
      try {
        const name = decodeURIComponent(uri.pathname.slice(1)), colon = name.indexOf(":"), prefix = colon < 0 ? "" : name.slice(0, colon), issuer = uri.searchParams.get("issuer") ?? prefix;
        if ((prefix && prefix !== issuer) || issuer.length > 160 || (colon < 0 ? name : name.slice(colon + 1)).length > 160 || /[\x00-\x1f\x7f]/.test(name + issuer)) return false;
      } catch { return false; }
      seed = uri.searchParams.get("secret") ?? "";
    }
    if (seed.length > 1024 || !/^[A-Z2-7]+={0,6}$/i.test(seed)) return false;
    let bits = 0, valueBits = 0, bytes = 0;
    for (const char of seed.toUpperCase().replace(/=+$/, "")) { valueBits = (valueBits << 5) | "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(char); bits += 5; if (bits >= 8) { bits -= 8; bytes++; } }
    return bytes >= 10 && (!bits || (valueBits & ((1 << bits) - 1)) === 0);
  };
  const collect = (raw) => {
    if (typeof raw !== "string" || raw.length > 8192) return;
    if (what === "totp") {
      const uris = raw.match(/otpauth:\/\/totp\/[^\s<>"']+/gi) ?? [];
      for (const uri of uris) if (validTotp(uri)) candidates.add(uri);
      const rest = raw.replace(/otpauth:\/\/totp\/[^\s<>"']+/gi, " ");
      const grouped = /(?<![A-Za-z0-9])[A-Z2-7]{4}(?: [A-Z2-7]{4}){3,255}(?![A-Za-z0-9])/gi;
      for (const seed of rest.match(grouped) ?? []) { const joined = seed.replaceAll(" ", "").toUpperCase(); if (validTotp(joined)) candidates.add(joined); }
      for (const seed of rest.match(/(?<![A-Za-z0-9])[A-Z2-7]{16,1024}={0,6}(?![A-Za-z0-9=])/gi) ?? []) if (validTotp(seed)) candidates.add(seed.toUpperCase());
    } else {
      const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      if (lines.length >= 1 && lines.length <= 64 && lines.every(line => /^[A-Za-z0-9][A-Za-z0-9-]*(?: [A-Za-z0-9-]+)?$/.test(line) && line.length >= 6 && line.length <= 128) && new Set(lines).size === lines.length)
        candidates.add(JSON.stringify(lines));
    }
  };
  const walk = root => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (++walked > 10000) throw new Error("limit");
      const owner = node.parentElement;
      const field = owner?.closest?.("input, textarea, [contenteditable]");
      if (field && isPrivate(field)) continue;
      // Structured lists are collected as a whole below, so their individual
      // code nodes do not compete with the complete recovery-code list.
      if (what === "backup-codes" && owner?.closest?.("pre, code, ul, ol, [role=list]")) continue;
      if (owner && !["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"].includes(owner.tagName) && visible(owner)) collect(node.nodeValue ?? "");
    }
    for (const element of root.querySelectorAll("input, textarea, [contenteditable]")) {
      if (++walked > 10000) throw new Error("limit");
      if (isPrivate(element) || !visible(element)) continue;
      collect("value" in element ? String(element.value) : element.textContent ?? "");
    }
    if (what === "backup-codes") for (const element of root.querySelectorAll("pre, code, ul, ol, [role=list]")) {
      if (++walked > 10000) throw new Error("limit");
      const containerField = element.closest?.("input, textarea, [contenteditable]");
      if (containerField && isPrivate(containerField)) continue;
      if ([...(element.querySelectorAll?.("input, textarea, [contenteditable]") ?? [])].some(isPrivate)) continue;
      if (visible(element)) collect(element.innerText ?? element.textContent ?? "");
    }
    for (const element of root.querySelectorAll("*")) {
      if (++walked > 10000) throw new Error("limit");
      if (element.namespaceURI !== "http://www.w3.org/1999/xhtml") continue;
      let shadow;
      try { shadow = globalThis.chrome?.dom?.openOrClosedShadowRoot?.(element) ?? element.shadowRoot; } catch { throw new Error("shadow"); }
      if (shadow) walk(shadow);
    }
  };
  try { walk(document); } catch { return { reason: "page_key_ambiguous" }; }
  const digest = async value => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))].map(byte => byte.toString(16).padStart(2, "0")).join("");
  const found = await Promise.all([...candidates].map(async value => ({value, hash: await digest(value)})));
  if (!baseline) return { fingerprints: found.map(item => item.hash) };
  let fresh = found.filter(item => !baseline.includes(item.hash));
  if (what === "totp" && fresh.some(item => item.value.startsWith("otpauth://"))) fresh = fresh.filter(item => item.value.startsWith("otpauth://"));
  if (fresh.length !== 1) return { reason: fresh.length ? "page_key_ambiguous" : "page_key_not_found" };
  return { value: what === "totp" ? fresh[0].value : JSON.parse(fresh[0].value) };
}

export async function scanKeys(expectedOrigin, baseline) {
  if (location.origin !== expectedOrigin) return { reason: "origin_not_allowed" };
  const key = /(?<![A-Za-z0-9_./=-])[A-Za-z0-9_-]{40,4096}(?![A-Za-z0-9_./-])/g;
  const runs = new Map();
  // Descend through open and closed shadow roots (web components keep their
  // real input inside one); inlined because each function is injected alone.
  const shadowOf = (element) => {
    if (element?.namespaceURI !== "http://www.w3.org/1999/xhtml") return null;
    try {
      return (
        globalThis.chrome?.dom?.openOrClosedShadowRoot?.(element) ?? element.shadowRoot ?? null
      );
    } catch {
      return null;
    }
  };
  let focused = document.activeElement;
  for (let depth = 0; focused && depth < 32; depth++) {
    const inner = shadowOf(focused)?.activeElement;
    if (!inner || inner === focused) break;
    focused = inner;
  }
  const collect = (text, inFocus, shown) => {
    key.lastIndex = 0;
    for (const match of text.matchAll(key)) {
      const run = runs.get(match[0]);
      runs.set(match[0], {
        inFocus: (run?.inFocus ?? false) || inFocus,
        shown: (run?.shown ?? false) || shown,
      });
    }
  };
  // Hidden inputs and undisplayed elements carry page tokens, never the revealed key.
  const isShown = (element) =>
    element != null &&
    !((element.tagName === "INPUT" || element instanceof HTMLInputElement) && element.type.toLowerCase() === "hidden") &&
    (element.checkVisibility?.() ?? true);
  // A password or card field, or anything browser_secret_fill filled, is never a
  // key to capture: it would hand the seat its own vault value at a path it chose.
  const filled = globalThis.__turnlessFilled;
  const isPrivate = (field) =>
    filled?.has(field) === true || field.ownerDocument?.defaultView?.__turnlessFilled?.has(field) === true ||
    /(?:^|\s)cc-(?:number|exp|exp-month|exp-year|csc|name)(?:\s|$)/i.test(
      field.getAttribute?.("autocomplete") || "",
    ) ||
    ["cardNumber", "cardExpiry", "cardCvc"].some(
      (name) => field.name === name || field.id === name,
    ) ||
    ((field.tagName === "INPUT" || field instanceof HTMLInputElement) && field.type.toLowerCase() === "password") ||
    /password|one-time-code/i.test(field.getAttribute?.("autocomplete") || "");
  // Walk only the same-origin document tree; cross-origin and opaque frames
  // never expose their DOM. Shadow roots are separate trees and must be walked.
  const visited = new Set();
  const walk = (root, doc, depth = 0) => {
    if (!root || visited.has(root) || depth > 32) return;
    visited.add(root);
    const active = root.activeElement ?? (doc === document ? focused : doc.activeElement);
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if ((node.nodeValue ?? "").length < 40) continue;
      const owner = node.parentElement?.closest("[contenteditable]");
      if (owner && isPrivate(owner)) continue;
      collect(node.nodeValue, active !== null && active !== doc.body && active.contains(node), isShown(node.parentElement));
    }
    for (const field of root.querySelectorAll?.("input, textarea") ?? [])
      if (!isPrivate(field)) collect(String(field.value), field === active || field === focused, isShown(field));
    for (const element of root.querySelectorAll?.("*") ?? []) {
      const shadow = shadowOf(element);
      if (shadow) walk(shadow, doc, depth + 1);
      if (element.tagName === "IFRAME" || element.tagName === "FRAME") {
        try {
          const child = element.contentDocument;
          const childLocation = element.contentWindow?.location;
          // about:blank and srcdoc inherit their creator's origin but report a null URL origin.
          if (child && (childLocation?.origin === expectedOrigin ||
              (childLocation?.origin === "null" && ["about:blank", "about:srcdoc"].includes(childLocation.href))))
            walk(child.body, child, depth + 1);
        } catch { /* cross-origin or opaque frame */ }
      }
    }
  };
  // Query document itself for fields (the unit fixture and real DOM both support it).
  const root = document.body && typeof document.body.querySelectorAll === "function" ? document.body : document;
  walk(root, document);
  const fingerprint = async (text) =>
    [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  const found = await Promise.all(
    [...runs].map(async ([text, run]) => ({ text, ...run, print: await fingerprint(text) })),
  );
  if (!baseline) return { fingerprints: found.map((run) => run.print) };
  const seen = new Set(baseline);
  const fresh = found.filter((run) => !seen.has(run.print));
  if (fresh.length === 0) return { reason: "page_key_not_found" };
  if (fresh.length === 1) return { key: fresh[0].text };
  for (const pick of [
    (run) => run.inFocus,
    (run) => /^[rs]k_(?:live|test)_/.test(run.text),
    (run) => run.shown,
  ]) {
    const picked = fresh.filter(pick);
    if (picked.length === 1) return { key: picked[0].text };
  }
  return { reason: "page_key_ambiguous" };
}

/** The page's localStorage for a saved session, only on the expected origin. */
export function readStorage(expectedOrigin) {
  if (location.origin !== expectedOrigin) return { reason: "origin_not_allowed" };
  const localStorage = [];
  for (let index = 0; index < window.localStorage.length; index++) {
    const name = window.localStorage.key(index);
    if (name !== null) localStorage.push({ name, value: window.localStorage.getItem(name) ?? "" });
  }
  return { origin: location.origin, localStorage };
}

/** Puts a saved session's localStorage back, only on its own origin. */
export function writeStorage(expectedOrigin, items) {
  if (location.origin !== expectedOrigin) return { reason: "origin_not_allowed" };
  for (const { name, value } of items) window.localStorage.setItem(name, value);
  return { written: items.length };
}
