// @effect-diagnostics globalTimers:off - the settle test drives real DOM-change timing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  clickAt,
  fillHeldField,
  holdFocusedField,
  guardPreparedInput,
  guardVerdict,
  waitForPreparedLayout,
  maskRects,
  readStorage,
  pressKey,
  checkKeyTarget,
  trustedKeyInput,
  trustedWheelInput,
  trustedDragInput,
  resolvePreparedClick,
  scanKeys,
  scanEnrollment,
  settle,
  trustedRichInput,
  prepareRichTyping,
  checkRichTyping,
  discardRichTyping,
  setPickerValue,
  trustedMouse,
  debuggerDetachAge,
  guardDragInput,
  prepareSelection,
  prepareAriaSelection,
  prepareDrag,
  scrollAt,
  checkSelectionTarget,
  checkSelectionResult,
  discardSelection,
  setHeldSelection,
  checkSettledSelection,
  writeStorage,
  // @ts-expect-error The extension's plain JS module has no types.
} from "./extension/page.js";

// Just enough of a page for scanKeys: fields with values and text in elements.
class FakeElement {
  readonly attributes: Record<string, string>;
  readonly value: string;
  constructor(value: string, attributes: Record<string, string> = {}) {
    this.value = value;
    this.attributes = attributes;
  }
  getAttribute(name: string) {
    return this.attributes[name] ?? null;
  }
  checkVisibility() {
    return this.attributes.style !== "display: none";
  }
  closest() {
    return null;
  }
}
class FakeInput extends FakeElement {
  get type() {
    return this.attributes.type ?? "text";
  }
  get name() {
    return this.attributes.name ?? "";
  }
  get id() {
    return this.attributes.id ?? "";
  }
}

const ORIGIN = "https://dash.example.test";
const KEY = `sk_test_${"A".repeat(48)}`;
const PASSWORD = "Zq".repeat(30);
const FILLED = "Fill_".repeat(10);

function page(fields: FakeElement[], filled: object[] = [], texts: FakeElement[] = []) {
  vi.stubGlobal("location", { origin: ORIGIN });
  vi.stubGlobal("HTMLInputElement", FakeInput);
  vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
  vi.stubGlobal("__turnlessFilled", new WeakSet(filled));
  vi.stubGlobal("document", {
    activeElement: null,
    body: {},
    createTreeWalker: () => {
      const nodes = texts.map((element) => ({ nodeValue: element.value, parentElement: element }));
      return { nextNode: () => nodes.shift() ?? null };
    },
    querySelectorAll: () => fields,
  });
}
afterEach(() => void vi.unstubAllGlobals());

describe("held native selection", () => {
  it("sets a closed macOS select once, counts change events and refuses a value that does not hold", () => {
    const make = (label: string, index: number, selected = false): any => ({ label, index, hidden: false, selected, isConnected: true, matches: () => false });
    const options = [make("Saint Kitts & Nevis", 0), make("Singapore", 1), make("United Kingdom", 2, true), make("United States", 3), make("United States Minor Outlying Islands", 4)];
    const listeners: Array<() => void> = [];
    const select: any = {
      tagName: "SELECT", isConnected: true, multiple: false, size: 0, options, matches: () => false, closest: () => select,
      addEventListener: (_type: string, fn: () => void) => listeners.push(fn),
      removeEventListener: (_type: string, fn: () => void) => listeners.splice(listeners.indexOf(fn), 1),
      dispatchEvent: (event: Event) => { if (event.type === "change") for (const fn of [...listeners]) fn(); return true; },
      set selectedIndex(index: number) { for (const option of options) option.selected = option.index === index; },
    };
    for (const option of options) option.closest = () => select;
    vi.stubGlobal("innerWidth", 100); vi.stubGlobal("innerHeight", 100);
    vi.stubGlobal("getComputedStyle", () => ({ display: "block", visibility: "visible" }));
    const doc = { elementFromPoint: () => select, activeElement: select };
    select.getRootNode = () => doc;
    vi.stubGlobal("document", doc);
    // A shared prefix no longer matters: nothing is typed.
    const us = prepareSelection(10, 10, "United States", null, true);
    expect(us).toMatchObject({ ready: true, key: null, steps: 0, alreadySelected: false });
    expect(us).not.toHaveProperty("typed");
    discardSelection(us.nonce);
    expect(listeners).toHaveLength(0);
    const held = prepareSelection(10, 10, "Singapore", null, true);
    expect(setHeldSelection(held.nonce)).toEqual({ set: true });
    expect(options[1].selected).toBe(true);
    expect(checkSettledSelection(held.nonce)).toEqual({ selected: true });
    select.selectedIndex = 0;
    expect(checkSettledSelection(held.nonce)).toEqual({ reason: "select_target_changed", detail: "moved=yes changes=1" });
    // Set again from a moved value: the held selection no longer matches what was there.
    expect(setHeldSelection(held.nonce)).toEqual({ reason: "select_target_changed" });
    discardSelection(held.nonce);
    expect(listeners).toHaveLength(0);
  });
  it("matches a label written with odd spaces and marks, and names the choices when none match", () => {
    const make = (label: string, selected = false): any => ({ label, hidden: false, selected, isConnected: true, matches: () => false });
    const options = [make("United States (+1)", true), make("Singapore\u00a0(\u200e+65)"), make("Saint Kitts & Nevis (+1)")];
    const select: any = { tagName: "SELECT", isConnected: true, multiple: false, options, matches: () => false, closest: () => select };
    for (const option of options) option.closest = () => select;
    vi.stubGlobal("innerWidth", 100); vi.stubGlobal("innerHeight", 100);
    vi.stubGlobal("getComputedStyle", () => ({ display: "block", visibility: "visible" }));
    const doc = { elementFromPoint: () => select, activeElement: select };
    select.getRootNode = () => doc;
    vi.stubGlobal("document", doc);
    const held = prepareSelection(10, 10, "singapore (+65)");
    expect(held).toMatchObject({ ready: true });
    discardSelection(held.nonce);
    expect(prepareSelection(10, 10, "Singapore")).toEqual({ reason: "option_not_found", detail: 'choices: "Singapore\u00a0(\u200e+65)"' });
    expect(prepareSelection(10, 10, "Zzz").detail).toBe('choices: "United States (+1)", "Singapore\u00a0(\u200e+65)", "Saint Kitts & Nevis (+1)"');
  });
  it("checks target identity, focus and selected option without exposing values", () => {
    const one: any = { label: "First", hidden: false, selected: true, isConnected: true, matches: () => false };
    const two: any = { label: "Second", hidden: false, selected: false, isConnected: true, matches: () => false };
    const select: any = { tagName: "SELECT", isConnected: true, multiple: false, options: [one, two], matches: () => false, closest: () => select };
    one.closest = two.closest = () => select;
    vi.stubGlobal("innerWidth", 100); vi.stubGlobal("innerHeight", 100);
    vi.stubGlobal("getComputedStyle", () => ({ display: "block", visibility: "visible" }));
    const doc = { elementFromPoint: () => select, activeElement: select };
    select.getRootNode = () => doc;
    vi.stubGlobal("document", doc);
    const held = prepareSelection(10, 10, "Second");
    expect(held).toMatchObject({ready: true, key: "End", alreadySelected: false});
    expect(checkSelectionTarget(held.nonce)).toEqual({ready: true});
    one.hidden = true;
    expect(checkSelectionTarget(held.nonce)).toEqual({reason: "select_target_changed"});
    one.hidden = false;
    expect(checkSelectionResult(held.nonce)).toEqual({reason: "select_value_unchanged"});
    two.selected = true;
    expect(checkSelectionResult(held.nonce)).toEqual({selected: true});
    select.isConnected = false;
    expect(checkSelectionResult(held.nonce)).toEqual({reason: "select_target_changed"});
    discardSelection(held.nonce);
  });
});

describe("trusted mouse input", () => {
  it("refuses a stale screenshot viewport before selecting a click target", () => {
    const elementFromPoint = vi.fn();
    vi.stubGlobal("document", {elementFromPoint});
    vi.stubGlobal("innerWidth", 1200);
    vi.stubGlobal("innerHeight", 841);
    const result=clickAt(160, 556, "left", [], true, false, false, false, {width:1200,height:897});
    expect(result).toMatchObject({clicked:false,reason:"viewport_changed"});
    expect(result.detail).toContain('screenshot=1200x897 viewport=1200x841 prepare=');
    expect(elementFromPoint).not.toHaveBeenCalled();
  });
  it("does not apply the screenshot guard to keyboard actions or absent screenshots", () => {
    const elementFromPoint=vi.fn(()=>null);
    vi.stubGlobal("document",{elementFromPoint});
    vi.stubGlobal("innerWidth",1200);vi.stubGlobal("innerHeight",841);
    expect(clickAt(10,10,"left", [],true,false,false,false,null).reason).toBe("nothing_at_point");
    expect(clickAt(10,10,"left", [],true,true,false,false,{width:1200,height:897}).reason).toBe("nothing_at_point");
    expect(elementFromPoint).toHaveBeenCalledTimes(2);
  });
  it("attaches to one tab, dispatches only mouse events, and detaches", async () => {
    const api = { attach: vi.fn().mockResolvedValue(undefined), sendCommand: vi.fn().mockResolvedValue(undefined), detach: vi.fn().mockResolvedValue(undefined) };
    await trustedMouse(api, 17, async () => ({x: 8, y: 9}), "left");
    expect(api.attach).toHaveBeenCalledWith({tabId: 17}, "1.3");
    expect(api.sendCommand.mock.calls.map((c) => c[1])).toEqual(["Input.dispatchMouseEvent", "Input.dispatchMouseEvent"]);
    expect(api.sendCommand.mock.calls.map((c) => c[2].type)).toEqual(["mousePressed", "mouseReleased"]);
    expect(api.detach).toHaveBeenCalledWith({tabId: 17});
    expect(debuggerDetachAge(17)).toEqual(expect.any(Number));
    expect(debuggerDetachAge(987654)).toBeNull();
  });
  it("records an attempted dispatch only after preparation succeeds", async () => {
    const api = { attach: vi.fn().mockResolvedValue(undefined), sendCommand: vi.fn().mockResolvedValue(undefined), detach: vi.fn().mockResolvedValue(undefined) };
    const observed = vi.fn();
    await expect(trustedMouse(api, 1703, async () => { throw new Error("target_shrank"); }, "left", 8000, observed)).rejects.toThrow("target_shrank");
    expect(observed).not.toHaveBeenCalled();
    await trustedMouse(api, 1703, async () => ({x: 12, y: 24}), "left", 8000, observed);
    expect(observed).toHaveBeenCalledTimes(1);
    expect(observed).toHaveBeenCalledWith(12, 24);
  });
  it("intercepts a file chooser a plain click opens and reports it (#40)", async () => {
    let listener: ((source: {tabId: number}, method: string) => void) | undefined;
    const onEvent = { addListener: vi.fn((fn: typeof listener) => { listener = fn; }), removeListener: vi.fn(() => { listener = undefined; }) };
    const make = (opens: boolean) => ({ attach: vi.fn().mockResolvedValue(undefined), detach: vi.fn().mockResolvedValue(undefined), onEvent,
      sendCommand: vi.fn(async (_t: unknown, command: string, params?: {type?: string}) => { if (opens && params?.type === "mouseReleased") listener?.({tabId: 1704}, "Page.fileChooserOpened"); }) });
    const opening = make(true);
    await expect(trustedMouse(opening, 1704, async () => ({x: 1, y: 2}), "left", 8000, undefined, {blockChooser: true})).rejects.toThrow("file_chooser_cancelled");
    expect(opening.sendCommand.mock.calls.slice(0, 2).map((c) => [c[1], c[2]])).toEqual([["Page.enable", undefined], ["Page.setInterceptFileChooserDialog", {enabled: true}]]);
    expect(opening.detach).toHaveBeenCalledWith({tabId: 1704});
    expect(onEvent.removeListener).toHaveBeenCalled();
    const plain = make(false);
    await trustedMouse(plain, 1704, async () => ({x: 1, y: 2}), "left", 8000, undefined, {blockChooser: true, chooserGraceMs: 5});
    expect(plain.detach).toHaveBeenCalledWith({tabId: 1704});
  });
  it("stops if debugger attachment fails", async () => {
    const api = { attach: vi.fn().mockRejectedValue(new Error("attach failed")), sendCommand: vi.fn(), detach: vi.fn() };
    const point = vi.fn();
    await expect(trustedMouse(api, 17, point, "left")).rejects.toThrow("debugger_busy");
    expect(point).not.toHaveBeenCalled();
    expect(api.sendCommand).not.toHaveBeenCalled();
    expect(api.detach).not.toHaveBeenCalled();
  });
  it("reports a fixed error when detach fails", async () => {
    const api = { attach: vi.fn().mockResolvedValue(undefined), sendCommand: vi.fn().mockResolvedValue(undefined), detach: vi.fn().mockRejectedValue(new Error("detach failed")) };
    await expect(trustedMouse(api, 1701, async () => ({x: 8, y: 9}), "left")).rejects.toThrow("click_may_have_landed");
    expect(api.detach).toHaveBeenCalledOnce();
    await expect(trustedMouse(api, 1701, async () => ({x: 8, y: 9}), "left")).rejects.toThrow("debugger_busy");
    expect(api.attach).toHaveBeenCalledOnce();
  });
  it("reports a failed detach even when target validation failed first", async () => {
    const api = { attach: vi.fn().mockResolvedValue(undefined), sendCommand: vi.fn(), detach: vi.fn().mockRejectedValue(new Error("secret detail")) };
    await expect(trustedMouse(api, 1702, async () => { throw new Error("target_changed"); }, "left")).rejects.toThrow("debugger_busy");
    expect(api.sendCommand).not.toHaveBeenCalled();
  });
  it.each(["right", "middle"])("refuses unsupported %s input before debugger attachment", async (button) => {
    const api = { attach: vi.fn().mockResolvedValue(undefined), sendCommand: vi.fn().mockResolvedValue(undefined), detach: vi.fn().mockResolvedValue(undefined) };
    await expect(trustedMouse(api, 17, async () => ({x: 8, y: 9}), button)).rejects.toThrow("target_button_unsupported");
    expect(api.attach).not.toHaveBeenCalled();
    expect(api.sendCommand).not.toHaveBeenCalled();
  });
  it("detaches when an attachment completes after its timeout", async () => {
    let finish!: () => void;
    const api = { attach: vi.fn().mockReturnValue(new Promise<void>(resolve => { finish = resolve; })), sendCommand: vi.fn(), detach: vi.fn().mockResolvedValue(undefined) };
    const point = vi.fn();
    await expect(trustedMouse(api, 17, point, "left", 10)).rejects.toThrow("debugger_busy");
    expect(point).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(api.detach).toHaveBeenCalledOnce());
  });
  it("times out a stuck mouse dispatch and attempts detachment", async () => {
    const api = { attach: vi.fn().mockResolvedValue(undefined), sendCommand: vi.fn().mockReturnValue(new Promise(() => {})), detach: vi.fn().mockResolvedValue(undefined) };
    await expect(trustedMouse(api, 17, async () => ({x: 8, y: 9}), "left", 10)).rejects.toThrow("click_may_have_landed");
    expect(api.detach).toHaveBeenCalledOnce();
  });
  it("detaches if target validation or input fails", async () => {
    for (const fail of ["point", "send"] as const) {
      const api = { attach: vi.fn().mockResolvedValue(undefined), sendCommand: vi.fn(), detach: vi.fn().mockResolvedValue(undefined) };
      api.sendCommand.mockRejectedValue(new Error("synthetic failure"));
      await expect(trustedMouse(api, 17, async () => { if (fail === "point") throw Error("synthetic"); return {x: 8, y: 9}; }, "left")).rejects.toThrow(fail === "point" ? "synthetic" : "click_may_have_landed");
      expect(api.detach).toHaveBeenCalledWith({tabId: 17});
      if (fail === "point") expect(api.sendCommand).not.toHaveBeenCalled();
    }
  });
});

describe("date and time input entry (#25)", () => {
  const setup = (type: string, sanitize = (value: string) => value) => {
    class Input {
      type = type; disabled = false; readOnly = false; isConnected = true; name = ""; id = "";
      stored = ""; events: string[] = [];
      get value() { return this.stored; }
      set value(next: string) { this.stored = sanitize(next); }
      get selectionStart(): number | null { throw new Error("date inputs have no selection"); }
      getAttribute() { return "bday"; }
      dispatchEvent(event: { type: string; bubbles?: boolean; composed?: boolean }) { this.events.push(`${event.type}:${event.bubbles}:${event.composed}`); return true; }
    }
    vi.stubGlobal("HTMLInputElement", Input);
    vi.stubGlobal("HTMLTextAreaElement", class {});
    vi.stubGlobal("InputEvent", class { type: string; bubbles: boolean; composed: boolean; constructor(type: string, init: { bubbles: boolean; composed: boolean }) { this.type = type; this.bubbles = init.bubbles; this.composed = init.composed; } });
    vi.stubGlobal("Event", class { type: string; bubbles: boolean; composed: boolean; constructor(type: string, init: { bubbles: boolean; composed: boolean }) { this.type = type; this.bubbles = init.bubbles; this.composed = init.composed; } });
    let n = 0;
    vi.stubGlobal("crypto", { randomUUID: () => `nonce${++n}` });
    const field = new Input();
    const document = { activeElement: field as unknown };
    vi.stubGlobal("document", document);
    return { field, document };
  };
  it("sets a focused date input's ISO value whole and reports only success", () => {
    const { field } = setup("date");
    expect(prepareRichTyping("1990-01-31")).toEqual({ mode: "picker", nonce: "nonce1" });
    const result = setPickerValue("nonce1");
    expect(result).toEqual({ typed: true });
    expect(JSON.stringify(result)).not.toContain("1990");
    expect(field.value).toBe("1990-01-31");
    expect(field.events).toEqual(["input:true:true", "change:true:true"]);
    expect(setPickerValue("nonce1")).toEqual({ reason: "focus_changed" });
  });
  it("refuses a non-ISO date before touching the field", () => {
    const { field } = setup("date");
    expect(prepareRichTyping("01/31/1990")).toEqual({ reason: "picker_value_format" });
    expect(prepareRichTyping("1990-01-31\n")).toEqual({ reason: "picker_value_format" });
    expect(field.events).toEqual([]);
    setup("time");
    expect(prepareRichTyping("14:30")).toMatchObject({ mode: "picker" });
    setup("datetime-local");
    expect(prepareRichTyping("1990-01-31T14:30")).toMatchObject({ mode: "picker" });
    setup("month");
    expect(prepareRichTyping("1990-01-31")).toEqual({ reason: "picker_value_format" });
  });
  it("reports a value the browser sanitized away without echoing it", () => {
    setup("date", (value) => (value === "1990-02-31" ? "" : value));
    expect(prepareRichTyping("1990-02-31")).toMatchObject({ mode: "picker" });
    const result = setPickerValue("nonce1");
    expect(result).toEqual({ reason: "picker_value_rejected" });
    expect(JSON.stringify(result)).not.toContain("1990");
  });
  it("does not set the value after focus moves or into a private field", () => {
    const { field, document } = setup("date");
    prepareRichTyping("1990-01-31");
    document.activeElement = {};
    expect(setPickerValue("nonce1")).toEqual({ reason: "focus_changed" });
    expect(field.value).toBe("");
    document.activeElement = field;
    vi.stubGlobal("__turnlessFilled", new WeakSet([field]));
    expect(prepareRichTyping("1990-01-31")).toEqual({ reason: "private_field" });
    vi.stubGlobal("__turnlessFilled", undefined);
  });
});

describe("trusted rich typing", () => {
  it("never prepares a password field and verifies the same rich element", () => {
    class Input { type = "password"; disabled = false; readOnly = false; }
    vi.stubGlobal("HTMLInputElement", Input);
    vi.stubGlobal("HTMLTextAreaElement", class {});
    vi.stubGlobal("crypto", { randomUUID: () => "nonce" });
    const document = { activeElement: new Input() as unknown };
    vi.stubGlobal("document", document);
    expect(prepareRichTyping("secret")).toEqual({ reason: "password_field" });
    const editor = { isContentEditable: true, isConnected: true, innerText: "actual" };
    document.activeElement = editor;
    expect(prepareRichTyping("expected")).toEqual({ mode: "rich", nonce: "nonce" });
    expect(checkRichTyping("nonce")).toEqual({ ready: true });
    expect(checkRichTyping("nonce", true)).toEqual({ reason: "typing_mismatch", expectedLength: 8, actualLength: 6 });
    expect(checkRichTyping("nonce")).toEqual({ reason: "focus_changed" });
    prepareRichTyping("expected");
    document.activeElement = new Input();
    expect(checkRichTyping("nonce")).toEqual({ reason: "focus_changed" });
    discardRichTyping("nonce");
  });
  it("reads Draft block boundaries exactly without counting placeholder breaks", () => {
    vi.stubGlobal("HTMLInputElement", class {});
    vi.stubGlobal("HTMLTextAreaElement", class {});
    vi.stubGlobal("crypto", { randomUUID: () => "nonce" });
    const block = (text: string) => {
      const leaf = text ? { tagName: "SPAN", children: [], textContent: text } : { tagName: "BR", children: [], textContent: "" };
      return { getAttribute: () => "true", querySelectorAll: () => [leaf], textContent: text };
    };
    const root = { getAttribute: () => "true", children: [block("one"), block(""), block("two")] };
    const editor = { isContentEditable: true, isConnected: true, innerText: "one\n\n\ntwo", children: [root] };
    vi.stubGlobal("document", { activeElement: editor });
    prepareRichTyping("one\n\ntwo");
    expect(checkRichTyping("nonce", true)).toEqual({ typed: true });
    prepareRichTyping("one\ntwo");
    expect(checkRichTyping("nonce", true)).toMatchObject({ reason: "typing_mismatch", expectedLength: 7, actualLength: 8 });
  });
  it("revalidates and sends trusted text and line breaks in order, then detaches", async () => {
    const api = { attach: vi.fn().mockResolvedValue(undefined), sendCommand: vi.fn().mockResolvedValue(undefined), detach: vi.fn().mockResolvedValue(undefined) };
    const validate = vi.fn().mockResolvedValue(undefined);
    await trustedRichInput(api, 17, "first\n\nhttps://example.test", validate);
    expect(api.sendCommand.mock.calls.map((call) => [call[1], call[2].type ?? call[2].text])).toEqual([
      ["Input.insertText", "first"], ["Input.dispatchKeyEvent", "keyDown"], ["Input.dispatchKeyEvent", "keyUp"],
      ["Input.dispatchKeyEvent", "keyDown"], ["Input.dispatchKeyEvent", "keyUp"], ["Input.insertText", "https://example.test"],
    ]);
    expect(validate).toHaveBeenCalledTimes(7);
    expect(api.sendCommand.mock.calls.filter((call) => call[1] === "Input.dispatchKeyEvent").every((call) => call[2].modifiers === 8)).toBe(true);
    expect(api.detach).toHaveBeenCalledOnce();
  });
  it("does not send input after a changed target and reports possible partial delivery", async () => {
    const api = { attach: vi.fn().mockResolvedValue(undefined), sendCommand: vi.fn().mockResolvedValue(undefined), detach: vi.fn().mockResolvedValue(undefined) };
    const validate = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error("focus_changed"));
    await expect(trustedRichInput(api, 17, "first\nsecond", validate)).rejects.toThrow("typing_may_have_landed");
    expect(api.sendCommand).toHaveBeenCalledTimes(1);
    expect(api.detach).toHaveBeenCalledOnce();
  });
  it("sends single-line text without keyboard events", async () => {
    const api = { attach: vi.fn().mockResolvedValue(undefined), sendCommand: vi.fn().mockResolvedValue(undefined), detach: vi.fn().mockResolvedValue(undefined) };
    await trustedRichInput(api, 17, "https://example.test", async () => {});
    expect(api.sendCommand.mock.calls.map((call) => call[1])).toEqual(["Input.insertText"]);
  });
  it("sends plain multiline text as one trusted insertion", async () => {
    const api = { attach: vi.fn().mockResolvedValue(undefined), sendCommand: vi.fn().mockResolvedValue(undefined), detach: vi.fn().mockResolvedValue(undefined) };
    await trustedRichInput(api, 17, "first\nsecond", async () => {}, 8000, true);
    expect(api.sendCommand.mock.calls.map((call) => [call[1], call[2]])).toEqual([["Input.insertText", { text: "first\nsecond" }]]);
  });
  it("checks ordinary selection readback and refuses private fields before reading them", () => {
    class Input {
      type = "text"; name = ""; id = ""; disabled = false; readOnly = false;
      isConnected = true; selectionStart = 1; selectionEnd = 2; value = "abc";
      getAttribute() { return null; }
    }
    vi.stubGlobal("HTMLInputElement", Input);
    vi.stubGlobal("HTMLTextAreaElement", class {});
    vi.stubGlobal("crypto", { randomUUID: () => "nonce" });
    const field = new Input();
    vi.stubGlobal("document", { activeElement: field });
    expect(prepareRichTyping("X")).toEqual({ mode: "ordinary", nonce: "nonce" });
    field.value = "aXc";
    expect(checkRichTyping("nonce", true)).toEqual({ typed: true });
    field.name = "cardNumber";
    Object.defineProperty(field, "value", { get() { throw new Error("private value read"); } });
    expect(prepareRichTyping("X")).toEqual({ reason: "private_field" });
  });
  it("waits for a late typing attachment to detach before a later click attaches", async () => {
    let finish!: () => void;
    const api = { attach: vi.fn().mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; })).mockResolvedValue(undefined), sendCommand: vi.fn().mockResolvedValue(undefined), detach: vi.fn().mockResolvedValue(undefined) };
    await expect(trustedRichInput(api, 17, "text", async () => {}, 10)).rejects.toThrow("debugger_busy");
    const click = trustedMouse(api, 17, async () => ({ x: 8, y: 9 }), "left", 200);
    expect(api.attach).toHaveBeenCalledTimes(1);
    finish();
    await click;
    expect(api.attach).toHaveBeenCalledTimes(2);
    expect(api.detach.mock.invocationCallOrder[0]).toBeLessThan(api.attach.mock.invocationCallOrder[1]!);
  });
  it("waits for a timed-out detach before another action attaches", async () => {
    let finish!: () => void;
    const api = { attach: vi.fn().mockResolvedValue(undefined), sendCommand: vi.fn().mockResolvedValue(undefined), detach: vi.fn().mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; })).mockResolvedValue(undefined) };
    await expect(trustedRichInput(api, 1703, "text", async () => {}, 10)).rejects.toThrow("typing_may_have_landed");
    const click = trustedMouse(api, 1703, async () => ({ x: 8, y: 9 }), "left", 200);
    expect(api.attach).toHaveBeenCalledTimes(1);
    finish();
    await click;
    expect(api.attach).toHaveBeenCalledTimes(2);
  });
});

describe("guard verdict", () => {
  it("treats lost or blocked guards as uncertain, including nested frames", () => {
    expect(guardVerdict([{blocked:false}])).toBeNull();
    expect(guardVerdict([{blocked:false}, {blocked:false}])).toBeNull();
    expect(guardVerdict([null])).toBe("click_may_have_landed");
    expect(guardVerdict([{reason:"target_changed"}])).toBe("click_may_have_landed");
    expect(guardVerdict([{blocked:false}, {blocked:true}])).toBe("click_may_have_landed");
  });
});

describe("keyboard activation", () => {
  it("holds the focused target without dispatching page events", () => {
    class Button { form = null; isConnected = true; dispatchEvent = vi.fn(); closest() { return null; } }
    const button = new Button();
    vi.stubGlobal("HTMLButtonElement", Button);
    vi.stubGlobal("HTMLInputElement", class {});
    vi.stubGlobal("HTMLTextAreaElement", class {});
    vi.stubGlobal("crypto", { randomUUID: () => "key-nonce" });
    vi.stubGlobal("document", { activeElement: button, body: button });
    expect(pressKey("Enter",false)).toEqual({ ready: true, nonce: "key-nonce", submitted: false });
    expect(checkKeyTarget("key-nonce")).toEqual({ ready: true });
    expect(button.dispatchEvent).not.toHaveBeenCalled();
  });
  it("refuses Enter if the held input gains a form before dispatch", () => {
    class Input { isConnected = true; type = "text"; name = ""; id = ""; form: object | null = null; getAttribute() { return ""; } closest() { return null; } }
    const field = new Input();
    vi.stubGlobal("HTMLInputElement", Input);
    vi.stubGlobal("HTMLButtonElement", class {});
    vi.stubGlobal("HTMLTextAreaElement", class {});
    vi.stubGlobal("crypto", {randomUUID:()=>"key-form-race"});
    vi.stubGlobal("document", {activeElement:field,body:field});
    expect(pressKey("Enter",false)).toMatchObject({ready:true,submitted:false});
    field.form={};
    expect(checkKeyTarget("key-form-race")).toEqual({reason:"key_target_changed"});
  });
  it("permits Enter, Tab and Escape on private fields but refuses editing keys", () => {
    class Input { isConnected = true; type = "password"; name = ""; id = ""; form = {}; getAttribute() { return ""; } closest() { return this.form; } }
    const field = new Input();
    vi.stubGlobal("HTMLInputElement", Input); vi.stubGlobal("HTMLButtonElement", class {}); vi.stubGlobal("HTMLTextAreaElement", class {});
    vi.stubGlobal("crypto", {randomUUID:()=>"private-key"}); vi.stubGlobal("document", {activeElement:field,body:field});
    for (const key of ["Enter", "Tab", "Escape"]) {
      expect(pressKey(key,false)).toMatchObject({ready:true,submitted:key === "Enter"});
      expect(checkKeyTarget("private-key")).toEqual({ready:true});
    }
    for (const key of ["Backspace", "Delete", " ", "ArrowLeft", "Home"]) expect(pressKey(key,false)).toEqual({reason:"key_blocked_password_field"});
  });
  it("treats Space on submit controls as a submission and detects a type change", () => {
    class Button { isConnected = true; type = "submit"; form: object | null = {}; closest() { return this.form; } }
    const button = new Button();
    vi.stubGlobal("HTMLButtonElement", Button); vi.stubGlobal("HTMLInputElement", class {}); vi.stubGlobal("HTMLTextAreaElement", class {});
    vi.stubGlobal("crypto", {randomUUID:()=>"space-submit"}); vi.stubGlobal("document", {activeElement:button,body:button});
    expect(pressKey(" ",false)).toMatchObject({ready:true,submitted:true});
    button.type = "button";
    expect(checkKeyTarget("space-submit")).toEqual({reason:"key_target_changed"});
  });
  it.each([["Tab", 9], ["Enter", 13], ["Backspace", 8], ["PageDown", 34], ["Home", 36], ["End", 35]])("sends trusted %s events", async (key, code) => {
    const api = { attach: vi.fn().mockResolvedValue(undefined), sendCommand: vi.fn().mockResolvedValue(undefined), detach: vi.fn().mockResolvedValue(undefined) };
    await trustedKeyInput(api, 17, key, false, async () => {});
    expect(api.sendCommand.mock.calls.map((call) => [call[1], call[2].type, call[2].windowsVirtualKeyCode])).toEqual([
      ["Input.dispatchKeyEvent", key === "Enter" ? "keyDown" : "rawKeyDown", code], ["Input.dispatchKeyEvent", "keyUp", code],
    ]);
  });
});

describe("trusted wheel input", () => {
  it("sends a single trusted wheel event at the checked point", async () => {
    const api = { attach: vi.fn().mockResolvedValue(undefined), sendCommand: vi.fn().mockResolvedValue(undefined), detach: vi.fn().mockResolvedValue(undefined) };
    const validate = vi.fn().mockResolvedValue(undefined);
    await trustedWheelInput(api, 17, 10, 20, -3, 100, validate);
    expect(validate).toHaveBeenCalledOnce();
    expect(api.sendCommand).toHaveBeenCalledWith({ tabId: 17 }, "Input.dispatchMouseEvent", { type: "mouseWheel", x: 10, y: 20, deltaX: -3, deltaY: 100 });
    expect(api.detach).toHaveBeenCalledOnce();
  });
});

describe("trusted drag input", () => {
  it("sends a press, moves, and release after checking both targets", async () => {
    const api = { attach: vi.fn().mockResolvedValue(undefined), sendCommand: vi.fn().mockResolvedValue(undefined), detach: vi.fn().mockResolvedValue(undefined) };
    const validate = vi.fn().mockResolvedValue(undefined), validateDrop = vi.fn().mockResolvedValue(undefined);
    await trustedDragInput(api, 17, 10, 20, 30, 40, validate, validateDrop);
    expect(api.sendCommand.mock.calls.map((call) => call[2].type)).toEqual(["mousePressed", "mouseMoved", "mouseMoved", "mouseMoved", "mouseMoved", "mouseMoved", "mouseReleased"]);
    expect(validate).toHaveBeenCalledOnce();
    expect(validateDrop).toHaveBeenCalledOnce();
  });
  it("cancels the guard and releases after a changed destination", async () => {
    const api = { attach: vi.fn().mockResolvedValue(undefined), sendCommand: vi.fn().mockResolvedValue(undefined), detach: vi.fn().mockResolvedValue(undefined) };
    const cancel = vi.fn(async () => {});
    await expect(trustedDragInput(api, 17, 10, 20, 30, 40, async () => {}, async () => { throw new Error("drag_target_changed"); }, 8_000, cancel)).rejects.toThrow("drag_may_have_landed");
    expect(cancel).toHaveBeenCalledOnce();
    expect(api.sendCommand.mock.calls.filter((call) => call[2].type === "mouseReleased")).toHaveLength(1);
  });
});

describe("prepared target identity", () => {
  it.each(["date", "time", "datetime-local", "month", "week"])("focuses a %s input without a click so no native picker opens (#25)", (kind) => {
    let focused = false;
    const focus = vi.fn(() => { focused = true; });
    const input = {tagName: "INPUT", type: kind, disabled: false, readOnly: false, focus, getRootNode: () => ({activeElement: focused ? input : null}), closest: () => input};
    vi.stubGlobal("document", {elementFromPoint: () => input});
    expect(clickAt(5, 5, "left", [], true)).toEqual({clicked: false, reason: "picker_field_focused", focused: "input"});
    expect(focus).toHaveBeenCalledWith({preventScroll: true});
    const label = {tagName: "LABEL", control: {...input, readOnly: true}, closest: () => label};
    vi.stubGlobal("document", {elementFromPoint: () => label});
    expect(clickAt(5, 5, "left", [], true)).toEqual({clicked: false, reason: "field_read_only"});
  });
  it("focuses a native dropdown, or the one a label points to, without opening it (#39)", () => {
    let focused = false;
    const focus = vi.fn(() => { focused = true; });
    const select = {tagName: "SELECT", disabled: false, focus, getRootNode: () => ({activeElement: focused ? select : null}), closest: () => select};
    vi.stubGlobal("document", {elementFromPoint: () => select});
    expect(clickAt(5, 5, "left", [], true)).toEqual({clicked: false, reason: "picker_field_focused", focused: "select"});
    expect(focus).toHaveBeenCalledWith({preventScroll: true});
    focused = false;
    const label = {tagName: "LABEL", control: select, closest: () => label};
    vi.stubGlobal("document", {elementFromPoint: () => label});
    expect(clickAt(5, 5, "left", [], true)).toEqual({clicked: false, reason: "picker_field_focused", focused: "select"});
    const disabled = {...select, disabled: true, closest: () => disabled};
    vi.stubGlobal("document", {elementFromPoint: () => disabled});
    expect(clickAt(5, 5, "left", [], true)).toEqual({clicked: false, reason: "field_read_only"});
  });
  it("refuses a native dropdown when focus did not reach it", () => {
    const select = {tagName: "SELECT", disabled: false, focus: vi.fn(), getRootNode: () => ({activeElement: null}), closest: () => select};
    vi.stubGlobal("document", {elementFromPoint: () => select});
    expect(clickAt(5, 5, "left", [], true)).toEqual({clicked: false, reason: "native_picker_refused"});
  });
  it.each(["file", "color", "label"]) ("refuses native picker control %s", (kind) => {
    const input = {tagName: kind === "select" ? "SELECT" : "INPUT", type: kind === "label" ? "file" : kind};
    const target = kind === "label" ? {tagName:"LABEL", control:input} : input;
    Object.assign(target, {closest: () => target});
    vi.stubGlobal("document", {elementFromPoint: () => target});
    expect(clickAt(5, 5, "left", [], true)).toMatchObject({reason:"native_picker_refused"});
  });
  it("keeps the original target and refuses a changed keyboard target", () => {
    const target = { tagName: "BUTTON", isConnected: true, closest: () => null, getBoundingClientRect: () => ({left: 0, top: 0, width: 20, height: 20}), contains: () => false };
    const replacement = { ...target };
    let hit = target;
    vi.stubGlobal("document", { elementFromPoint: () => hit });
    expect(clickAt(5, 5, "left", [], true).clicked).toBe(true);
    expect(clickAt(5, 5, "left", [], true, false, true).clicked).toBe(true);
    hit = replacement;
    expect(clickAt(5, 5, "left", [], true, false, true)).toMatchObject({reason: "target_replaced"});
    vi.stubGlobal("__turnlessKeyTarget", { ...target, isConnected: true });
    expect(clickAt(5, 5, "left", [], true, true)).toMatchObject({reason: "key_target_changed"});
  });
});

describe("prepared click", () => {
  it("refuses stale screenshot coordinates before selecting scroll, drag or selection targets", () => {
    const elementFromPoint=vi.fn();
    vi.stubGlobal("document",{elementFromPoint});
    vi.stubGlobal("innerWidth",1200); vi.stubGlobal("innerHeight",841);
    const screenshot={width:1200,height:897};
    expect(scrollAt(10,10,0,20,screenshot)).toEqual({reason:"viewport_changed"});
    expect(prepareDrag(10,10,20,20,screenshot)).toEqual({reason:"viewport_changed"});
    expect(prepareSelection(10,10,"x",screenshot)).toEqual({reason:"viewport_changed"});
    expect(prepareAriaSelection(10,10,"x",screenshot)).toEqual({reason:"viewport_changed"});
    expect(elementFromPoint).not.toHaveBeenCalled();
  });
  it.each(["pointerdown", "drop"])("blocks a changed drag %s target after arming", (type) => {
    const listeners = new Map<string, (event: any) => void>();
    const source = {isConnected:true}, destination = {isConnected:true};
    const doc = {elementFromPoint:(x:number) => x === 10 ? source : destination,addEventListener:(name:string, fn:any)=>listeners.set(name,fn),removeEventListener:(name:string)=>listeners.delete(name)};
    vi.stubGlobal("document",doc);
    vi.stubGlobal("__turnlessDragTarget",{nonce:"fixture",source,destination,x:10,y:10,toX:20,toY:20});
    expect(guardDragInput("fixture",true)).toEqual({armed:true});
    const preventDefault=vi.fn(),stopImmediatePropagation=vi.fn();
    listeners.get(type)?.({type,isTrusted:true,composedPath:()=>[{}],preventDefault,stopImmediatePropagation});
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(stopImmediatePropagation).toHaveBeenCalledOnce();
    expect(guardDragInput("fixture",false)).toEqual({blocked:true});
    expect(listeners.size).toBe(0);
  });
  it("does not report a successful drag unless trusted start and end were observed", () => {
    const listeners = new Map<string, (event: any) => void>();
    const source = {isConnected:true}, destination = {isConnected:true};
    const doc = {elementFromPoint:(x:number)=>x===10?source:destination,addEventListener:(name:string,fn:any)=>listeners.set(name,fn),removeEventListener:(name:string)=>listeners.delete(name)};
    vi.stubGlobal("document",doc);
    vi.stubGlobal("__turnlessDragTarget",{nonce:"fixture",source,destination,x:10,y:10,toX:20,toY:20});
    expect(guardDragInput("fixture",true)).toEqual({armed:true});
    expect(guardDragInput("fixture",false)).toEqual({blocked:true});
    expect(guardDragInput("fixture",true)).toEqual({armed:true});
    const event=(type:string,node:object)=>({type,isTrusted:true,composedPath:()=>[node],preventDefault:vi.fn(),stopImmediatePropagation:vi.fn()});
    listeners.get("pointerdown")?.(event("pointerdown",source));
    listeners.get("drop")?.(event("drop",destination));
    expect(guardDragInput("fixture",false)).toEqual({blocked:false});
  });
  it("names an unstable viewport and a detached target", async () => {
    vi.useFakeTimers();
    try {
      const target = { isConnected: true };
      vi.stubGlobal("__turnlessPreparedClick", { target });
      vi.stubGlobal("innerWidth", 100);
      vi.stubGlobal("innerHeight", 200);
      let width = 100;
      Object.defineProperty(globalThis, "innerWidth", { configurable: true, get: () => width++ });
      const pending = waitForPreparedLayout();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await pending).toEqual({ reason: "layout_unstable" });
      target.isConnected = false;
      expect(await waitForPreparedLayout()).toEqual({ reason: "target_detached" });
    } finally { vi.useRealTimers(); }
  });
  it("accepts an animated target when the viewport is stable", async () => {
    let x = 0;
    const target = { isConnected: true, getBoundingClientRect: () => ({left: x++, top: 1, width: 10, height: 10}) };
    vi.stubGlobal("__turnlessPreparedClick", { target });
    vi.stubGlobal("innerWidth", 200); vi.stubGlobal("innerHeight", 200);
    expect(await waitForPreparedLayout()).toEqual({stable:true});
  });
  it("waits for a stable layout in a hidden tab without throttled timers (#39)", async () => {
    const target = { isConnected: true };
    vi.stubGlobal("__turnlessPreparedClick", { target });
    vi.stubGlobal("innerWidth", 200); vi.stubGlobal("innerHeight", 200);
    vi.stubGlobal("document", { visibilityState: "hidden" });
    vi.stubGlobal("setTimeout", () => { throw new Error("throttled timer used"); });
    expect(await waitForPreparedLayout()).toEqual({stable:true});
  });
  it("blocks trusted input on a different target and removes its listeners", () => {
    const listeners = new Map<string, (event: any) => void>();
    const doc = {
      addEventListener: (type: string, handler: (event: any) => void) => listeners.set(type, handler),
      removeEventListener: (type: string) => listeners.delete(type),
    };
    const target = { isConnected: true, getRootNode: () => doc };
    vi.stubGlobal("__turnlessPreparedClick", { target });
    vi.stubGlobal("document", doc);
    expect(guardPreparedInput(true)).toEqual({ armed: true });
    const preventDefault = vi.fn(), stopImmediatePropagation = vi.fn();
    listeners.get("mousedown")?.({ isTrusted: true, composedPath: () => [target], preventDefault, stopImmediatePropagation });
    expect(preventDefault).not.toHaveBeenCalled();
    listeners.get("click")?.({ isTrusted: true, composedPath: () => [{}], preventDefault, stopImmediatePropagation });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(stopImmediatePropagation).toHaveBeenCalledOnce();
    expect(guardPreparedInput(false)).toEqual({ blocked: true, clickObserved: false });
    expect(listeners.size).toBe(0);
  });
  it("allows a label to activate its associated checkbox", () => {
    const listeners = new Map<string, (event: any) => void>();
    const doc = { addEventListener: (type: string, handler: any) => listeners.set(type, handler), removeEventListener: (type: string) => listeners.delete(type) };
    const control = {};
    const target = { isConnected: true, getRootNode: () => doc, closest: () => ({control}) };
    vi.stubGlobal("__turnlessPreparedClick", { target });
    expect(guardPreparedInput(true)).toEqual({ armed: true });
    const preventDefault = vi.fn(), stopImmediatePropagation = vi.fn();
    listeners.get("click")?.({isTrusted:true, composedPath: () => [control], preventDefault, stopImmediatePropagation});
    expect(preventDefault).not.toHaveBeenCalled();
    expect(guardPreparedInput(false)).toEqual({blocked:false, clickObserved:false});
  });
  it("blocks a button child moved after the input guard is armed", () => {
    const listeners = new Map<string, (event: any) => void>();
    const doc = { addEventListener: (type: string, handler: any) => listeners.set(type, handler), removeEventListener: (type: string) => listeners.delete(type) };
    const owner = {isConnected:true}, other = {isConnected:true};
    let current = owner;
    const target = {isConnected:true,getRootNode:()=>doc,closest:(selector:string)=>selector === "button" ? current : null};
    vi.stubGlobal("__turnlessPreparedClick", {target,semanticOwner:owner});
    expect(guardPreparedInput(true)).toEqual({armed:true});
    current = other;
    const preventDefault = vi.fn(), stopImmediatePropagation = vi.fn();
    listeners.get("mousedown")?.({isTrusted:true,composedPath:()=>[target,other],preventDefault,stopImmediatePropagation});
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(stopImmediatePropagation).toHaveBeenCalledOnce();
    expect(guardPreparedInput(false)).toEqual({blocked:true, clickObserved:false});
  });
  it.each(["reparent", "type change"])("blocks a submit %s after arming", (mode) => {
    const listeners = new Map<string, (event: any) => void>();
    const doc = {addEventListener:(type:string,handler:any)=>listeners.set(type,handler),removeEventListener:(type:string)=>listeners.delete(type)};
    let type = "button";
    const button = {tagName:"BUTTON",isConnected:true,form:{},getAttribute:()=>type};
    let owner: typeof button | null = mode === "type change" ? button : null;
    const target = {isConnected:true,getRootNode:()=>doc,closest:(selector:string)=>selector.startsWith("button") ? owner : null};
    vi.stubGlobal("__turnlessPreparedClick",{target,buttonOwner:owner,submits:false});
    expect(guardPreparedInput(true)).toEqual({armed:true});
    if (mode === "reparent") {owner=button;type="submit";} else type="submit";
    const preventDefault=vi.fn(), stopImmediatePropagation=vi.fn();
    listeners.get("mousedown")?.({isTrusted:true,composedPath:()=>[target,button],preventDefault,stopImmediatePropagation});
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(guardPreparedInput(false)).toEqual({blocked:true, clickObserved:false});
  });
  it("allows retargeted events through a closed shadow host", () => {
    const handlers = new Map<object, (event: any) => void>();
    const doc = { addEventListener: (_: string, fn: any) => handlers.set(doc, fn), removeEventListener: () => {} };
    const host = { tagName:"DIV", getAttribute: () => null, getRootNode: () => doc };
    const shadow = { host, addEventListener: (_: string, fn: any) => handlers.set(shadow, fn), removeEventListener: () => {} };
    const target = { tagName:"INPUT", getAttribute: () => "radio", isConnected: true, getRootNode: () => shadow };
    vi.stubGlobal("__turnlessPreparedClick", { target });
    expect(guardPreparedInput(true)).toEqual({ armed: true });
    const preventDefault = vi.fn(), stopImmediatePropagation = vi.fn();
    handlers.get(doc)?.({type:"pointerdown", isTrusted:true, composedPath: () => [host], preventDefault, stopImmediatePropagation});
    handlers.get(shadow)?.({type:"pointerdown", isTrusted:true, composedPath: () => [target, shadow, host], preventDefault, stopImmediatePropagation});
    expect(preventDefault).not.toHaveBeenCalled();
    expect(guardPreparedInput(false)).toEqual({blocked:false, hit:{tag:"input",role:"radio",ownerRole:"radio"}, clickObserved:false});
  });
  it("follows the same shrunken target only when its new point is uncovered", () => {
    const target = { isConnected: true, tagName: "BUTTON", getBoundingClientRect: () => ({ left: 20, top: 30, width: 40, height: 20 }) };
    vi.stubGlobal("__turnlessPreparedClick", { target, dx: 5, dy: 35 });
    vi.stubGlobal("innerWidth", 200);
    vi.stubGlobal("innerHeight", 200);
    vi.stubGlobal("document", { elementFromPoint: () => target });
    expect(resolvePreparedClick()).toEqual({ x: 25, y: 40 });
    vi.stubGlobal("document", { elementFromPoint: () => ({}) });
    expect(resolvePreparedClick()).toMatchObject({ reason: "target_covered" });
    target.isConnected = false;
    expect(resolvePreparedClick()).toEqual({ reason: "target_detached" });
  });
  it("refuses to move a shrinking position-sensitive target", () => {
    for (const tagName of ["INPUT", "CANVAS", "IMG", "VIDEO"]) {
      const target = { isConnected: true, tagName, getBoundingClientRect: () => ({ left: 20, top: 30, width: 40, height: 20 }) };
      vi.stubGlobal("__turnlessPreparedClick", { target, dx: 5, dy: 35 });
      vi.stubGlobal("innerWidth", 200);
      vi.stubGlobal("innerHeight", 200);
      vi.stubGlobal("document", { elementFromPoint: () => target });
      expect(resolvePreparedClick()).toMatchObject({ reason: "target_shrank" });
    }
  });
  it("refuses a covered or disconnected target and follows a moved target", () => {
    let left = 20;
    const target = { isConnected: true, tagName: "BUTTON", getBoundingClientRect: () => ({ left, top: 30, width: 40, height: 20 }) };
    vi.stubGlobal("__turnlessPreparedClick", { target, dx: 5, dy: 6 });
    vi.stubGlobal("innerWidth", 200);
    vi.stubGlobal("innerHeight", 200);
    vi.stubGlobal("document", { elementFromPoint: () => target });
    expect(resolvePreparedClick()).toEqual({ x: 25, y: 36 });
    left = 50;
    expect(resolvePreparedClick()).toEqual({ x: 55, y: 36 });
    left = 199;
    expect(resolvePreparedClick()).toEqual({ reason: "target_offscreen" });
    left = 20;
    vi.stubGlobal("document", { elementFromPoint: () => ({}) });
    expect(resolvePreparedClick()).toMatchObject({ reason: "target_covered" });
    target.isConnected = false;
    expect(resolvePreparedClick()).toEqual({ reason: "target_detached" });
  });
});

describe("Stripe passive target geometry", () => {
  const box = () => ({left:10,top:10,width:20,height:20});
  it("prepares the associated owner of a simulated zero-sized radio hit", () => {
    const label = {tagName:"LABEL",isConnected:true,control:null as unknown, getBoundingClientRect:()=>({left:20,top:20,width:300,height:48}),closest:()=>null};
    const radio = {tagName:"INPUT",type:"radio",isConnected:true,labels:[label],getBoundingClientRect:()=>({left:372,top:47,width:0,height:0}),closest:()=>null};
    label.control=radio;
    vi.stubGlobal("document",{elementFromPoint:()=>radio});
    expect(clickAt(100,40,"left", [],true)).toMatchObject({clicked:true,target:"label"});
    expect((globalThis as any).__turnlessPreparedClick.target).toBe(label);
  });
  it("resolves a collapsed radio inside its wrapping label", () => {
    const label={tagName:"LABEL",isConnected:true,contains:(node:unknown)=>node===radio,getBoundingClientRect:()=>({left:10,top:10,width:100,height:40}),closest:()=>null,getAttribute:()=>null};
    const radio={tagName:"INPUT",type:"radio",isConnected:true,labels:[label],getBoundingClientRect:()=>({left:10,top:10,width:0,height:0}),closest:()=>null};
    const selector='button,input,select,textarea,a[href],[role="button"],[role="radio"],[role="tab"],[role="option"],[role="menuitem"],[role="link"]';
    vi.stubGlobal("__turnlessPreparedClick",{target:radio,dx:20,dy:10,pointX:30,pointY:20,buttonOwner:null,nestedControlSelector:selector});
    vi.stubGlobal("innerWidth",200);vi.stubGlobal("innerHeight",200);vi.stubGlobal("document",{elementFromPoint:()=>label});
    expect(resolvePreparedClick()).toEqual({x:30,y:20});
    expect((globalThis as any).__turnlessPreparedClick.target).toBe(label);
  });
  it.each(["geometry", "shrink"])("adds bounded structural details without page text for %s", (kind) => {
    const target={tagName:"DIV",isConnected:true,getBoundingClientRect:()=>({left:10,top:10,width:20,height:20}),getAttribute:()=>"private-page-text",getRootNode:()=>({}),parentElement:null};
    const hit={...target,tagName:"BUTTON",parentElement:target};
    vi.stubGlobal("document",{elementsFromPoint:()=>[hit,target],elementFromPoint:()=>hit});
    vi.stubGlobal("innerWidth",1200);vi.stubGlobal("innerHeight",897);vi.stubGlobal("devicePixelRatio",2);vi.stubGlobal("visualViewport",{scale:1,offsetLeft:0,offsetTop:0});vi.stubGlobal("getComputedStyle",(_:unknown,pseudo?:string)=>({pointerEvents:"auto",content:pseudo === "::before" ? "secret-content" : "none",position:pseudo === "::before" ? "absolute" : "static"}));
    vi.stubGlobal("__turnlessPreparedClick",{target,dx:kind==="geometry"?-1:30,dy:5,pointX:15,pointY:15,beforeWidth:40,beforeHeight:40,choice:"raw"});
    const result=resolvePreparedClick({width:1200,height:897});
    expect(result.reason).toBe(kind==="geometry" ? "target_geometry_invalid" : "target_shrank");
    const detail=result.detail; expect(detail).not.toContain("private-page-text");
    const shape=JSON.parse(detail.split(" structure=")[1]);
    expect(shape).toMatchObject({screen:[1200,897],inner:[1200,897],dpr:2,visual:[1,0,0],point:[15,15],choice:"raw",pseudo:[[1,"absolute"],[0,"static"]]});
    expect(detail).not.toContain("secret-content");
    expect(shape.stack).toHaveLength(2);expect(shape.ancestors).toHaveLength(1);expect(shape.stack[0][0]).toBe("button");expect(shape.stack[0][1]).toBe("other");
  });
  it("reports the original high viewport point in refusal diagnostics", () => {
    const target={tagName:"DIV",isConnected:true,getBoundingClientRect:()=>({left:720,top:63,width:480,height:718}),getAttribute:()=>null,getRootNode:()=>({}),parentElement:null};
    const hit={...target,tagName:"A"};
    const elementsFromPoint=vi.fn(()=>[hit,target]);
    vi.stubGlobal("document",{elementsFromPoint,elementFromPoint:()=>hit});
    vi.stubGlobal("innerWidth",1200);vi.stubGlobal("innerHeight",897);
    vi.stubGlobal("getComputedStyle",()=>({pointerEvents:"auto",content:"none",position:"static"}));
    vi.stubGlobal("__turnlessPreparedClick",{target,dx:422,dy:752,pointX:1142,pointY:815,beforeWidth:480,beforeHeight:774,choice:"raw"});
    const result=resolvePreparedClick({width:1200,height:897});
    expect(result.reason).toBe("target_shrank");
    expect(elementsFromPoint).toHaveBeenCalledWith(1142,815);
    expect(JSON.parse(result.detail.split(" structure=")[1]).point).toEqual([1142,815]);
  });
  it("keeps refusing a zero-sized radio without a visible owner at the point", () => {
    const radio = {tagName:"INPUT",type:"radio",isConnected:true,labels:[],getBoundingClientRect:()=>({left:372,top:47,width:0,height:0}),closest:()=>null};
    vi.stubGlobal("document",{elementFromPoint:()=>radio});
    expect(clickAt(100,40,"left", [],true)).toMatchObject({clicked:true,target:"input"});
    expect(resolvePreparedClick().reason).toBe("target_geometry_invalid");
    expect(resolvePreparedClick().detail).toContain("offset_negative dx=-272 dy=-7 width=0 height=0");
  });
  it("refuses a retargeted control that is detached, reassociated or changes type", () => {
    const owner = {tagName:"LABEL",isConnected:true,getBoundingClientRect:box,getAttribute:()=>null};
    const radio = {tagName:"INPUT",type:"radio",isConnected:true,labels:[owner]};
    vi.stubGlobal("__turnlessPreparedClick",{target:owner,dx:5,dy:5,retargetedControl:radio,retargetedType:"radio"});
    vi.stubGlobal("innerWidth",200); vi.stubGlobal("innerHeight",200);
    vi.stubGlobal("document",{elementFromPoint:()=>owner});
    expect(resolvePreparedClick()).toEqual({x:15,y:15});
    radio.type="submit";
    expect(resolvePreparedClick().reason).toBe("target_replaced");
    radio.type="radio"; radio.labels=[];
    expect(resolvePreparedClick().reason).toBe("target_replaced");
    radio.labels=[owner]; radio.isConnected=false;
    expect(resolvePreparedClick().reason).toBe("target_detached");
  });
  it("refuses a radio that collapses after resolution before preserve", () => {
    const link={tagName:"A",closest:()=>link};
    const label={tagName:"LABEL",isConnected:true,contains:()=>true,getBoundingClientRect:()=>({left:0,top:0,width:300,height:40}),closest:()=>null,getAttribute:()=>null,control:null as unknown};
    const radio={tagName:"INPUT",type:"radio",isConnected:true,labels:[label],getBoundingClientRect:()=>({left:350,top:50,width:0,height:0})};
    label.control=radio;
    vi.stubGlobal("__turnlessPreparedClick",{target:radio,buttonOwner:null,submits:false});
    vi.stubGlobal("document",{elementFromPoint:()=>link});
    expect(clickAt(100,20,"left", [],true,false,true)).toEqual({clicked:false,reason:"target_replaced"});
  });
  it("keeps a nested link from retargeting a collapsed radio", () => {
    const link={tagName:"A",closest:()=>link};
    const label={tagName:"LABEL",isConnected:true,contains:(node:unknown)=>node===link,getBoundingClientRect:()=>({left:0,top:0,width:300,height:40}),closest:()=>null,getAttribute:()=>null};
    const radio={tagName:"INPUT",type:"radio",isConnected:true,labels:[label],getBoundingClientRect:()=>({left:350,top:50,width:0,height:0}),closest:()=>null};
    const selector='button,input,select,textarea,a[href],[role="button"],[role="radio"],[role="tab"],[role="option"],[role="menuitem"],[role="link"]';
    vi.stubGlobal("__turnlessPreparedClick",{target:radio,dx:-250,dy:-30,pointX:100,pointY:20,buttonOwner:null,nestedControlSelector:selector});
    vi.stubGlobal("document",{elementFromPoint:()=>link});
    expect(resolvePreparedClick().reason).toBe("target_geometry_invalid");
    expect((globalThis as any).__turnlessPreparedClick.target).toBe(radio);
  });
  it("reports the retargeted owner in subsequent geometry details", () => {
    let width=300;
    const label={tagName:"LABEL",isConnected:true,contains:()=>false,getBoundingClientRect:()=>({left:0,top:0,width,height:40}),closest:()=>null,getAttribute:()=>null};
    const radio={tagName:"INPUT",type:"radio",isConnected:true,labels:[label],getBoundingClientRect:()=>({left:0,top:0,width:0,height:0}),closest:()=>null};
    const selector='button,input,select,textarea,a[href],[role="button"],[role="radio"],[role="tab"],[role="option"],[role="menuitem"],[role="link"]';
    vi.stubGlobal("__turnlessPreparedClick",{target:radio,dx:100,dy:20,pointX:100,pointY:20,beforeWidth:300,beforeHeight:40,targetTag:"input",targetRole:"other",buttonOwner:null,nestedControlSelector:selector});
    vi.stubGlobal("innerWidth",500);vi.stubGlobal("innerHeight",500);vi.stubGlobal("document",{elementFromPoint:()=>label});
    expect(resolvePreparedClick()).toEqual({x:100,y:20});
    width=0;
    expect(resolvePreparedClick()).toMatchObject({reason:"target_geometry_invalid",detail:expect.stringContaining("before=300x40 tag=label role=other")});
  });
  it.each(["reassociate","type","form","detach"])("refuses %s after retargeting and before guard arming", (change) => {
    const form={};
    const owner={tagName:"LABEL",isConnected:true,getBoundingClientRect:box,getAttribute:()=>null,closest:()=>null,control:null as unknown};
    const radio={tagName:"INPUT",type:"radio",isConnected:true,labels:[owner],form:form as object | null};
    owner.control=radio;
    vi.stubGlobal("__turnlessPreparedClick",{target:owner,dx:5,dy:5,buttonOwner:null,submits:false,retargetedControl:radio,retargetedType:"radio",retargetedForm:form});
    vi.stubGlobal("document",{elementFromPoint:()=>owner});
    if(change==='reassociate') radio.labels=[];
    if(change==='type') radio.type='submit';
    if(change==='form') radio.form={};
    if(change==='detach') radio.isConnected=false;
    expect(clickAt(15,15,"left", [],true,false,true)).toEqual({clicked:false,reason:change==='detach' ? 'target_detached' : 'target_replaced'});
  });
  it("keeps the screenshot point on a shrinking moving target when it is still inside", () => {
    const target={tagName:"DIV",isConnected:true,getBoundingClientRect:()=>({left:60,top:20,width:40,height:40}),getAttribute:()=>null,closest:(selector:string)=>selector === "button" ? {} : null};
    vi.stubGlobal("__turnlessPreparedClick",{target,dx:80,dy:10,pointX:90,pointY:30,beforeWidth:100,beforeHeight:40});
    vi.stubGlobal("innerWidth",200); vi.stubGlobal("innerHeight",200);
    vi.stubGlobal("document",{elementFromPoint:()=>target});
    expect(resolvePreparedClick()).toEqual({x:90,y:30});
  });
  it("refuses the original point outside or covered after a button child shrinks", () => {
    const target={tagName:"DIV",isConnected:true,getBoundingClientRect:()=>({left:10,top:20,width:40,height:40}),getAttribute:()=>null,closest:(selector:string)=>selector === "button" ? {} : null};
    vi.stubGlobal("__turnlessPreparedClick",{target,dx:80,dy:10,pointX:90,pointY:30,beforeWidth:100,beforeHeight:40});
    vi.stubGlobal("innerWidth",200); vi.stubGlobal("innerHeight",200);
    vi.stubGlobal("document",{elementFromPoint:()=>target});
    expect(resolvePreparedClick()).toMatchObject({reason:"target_shrank",detail:expect.stringContaining("before=100x40 after=40x40 inside=false tag=div role=other")});
    target.getBoundingClientRect=()=>({left:60,top:20,width:40,height:40});
    vi.stubGlobal("document",{elementFromPoint:()=>({tagName:"DIV"})});
    expect(resolvePreparedClick()).toMatchObject({reason:"target_covered"});
  });
  it.each(["reparent", "type change"])("refuses a %s before the guard is armed", (mode) => {
    const old = {tagName:"BUTTON",isConnected:true,form:{},getAttribute:()=>"button"};
    const next = {tagName:"BUTTON",isConnected:true,form:{},getAttribute:()=>"submit"};
    const current = mode === "reparent" ? next : old;
    if (mode === "type change") old.getAttribute = () => "submit";
    const target = {tagName:"B",isConnected:true,getBoundingClientRect:box,closest:(selector:string)=>selector.startsWith("button") ? current : null};
    vi.stubGlobal("__turnlessPreparedClick",{target,dx:2,dy:5,buttonOwner:old,submits:false});
    vi.stubGlobal("document",{elementFromPoint:()=>target});
    expect(clickAt(12,15,"left", [],true,false,true)).toEqual({clicked:false,reason:"target_replaced"});
  });
  it.each([
    {dx:-2.4,dy:5,rect:box(), detail:"offset_negative dx=-2 dy=5 width=20 height=20"},
    {dx:NaN,dy:5,rect:box(), detail:"offset_non_finite dx=na dy=5 width=20 height=20"},
    {dx:2,dy:5,rect:{...box(),left:Infinity}, detail:"box_non_finite dx=2 dy=5 width=20 height=20"},
    {dx:2,dy:5,rect:{...box(),width:0}, detail:"size_zero dx=2 dy=5 width=0 height=20"},
  ])("names invalid geometry without page data: $detail", ({dx,dy,rect,detail}) => {
    const target = {tagName:"BUTTON",isConnected:true,getBoundingClientRect:()=>rect,getAttribute:()=>null};
    vi.stubGlobal("__turnlessPreparedClick",{target,dx,dy});
    expect(resolvePreparedClick()).toMatchObject({reason:"target_geometry_invalid",detail:expect.stringContaining(detail)});
  });
  it("keeps the original passive button child when its box shrinks", () => {
    const button = {tagName:"BUTTON", isConnected:true, getAttribute:()=>null};
    const target = {tagName:"SPAN",isConnected:true,getBoundingClientRect:box,getAttribute:()=>null,closest:(selector:string)=>selector === "button" ? button : null};
    vi.stubGlobal("__turnlessPreparedClick",{target,dx:40,dy:40,semanticOwner:button});
    vi.stubGlobal("innerWidth",200); vi.stubGlobal("innerHeight",200);
    vi.stubGlobal("document",{elementFromPoint:()=>target});
    expect(resolvePreparedClick()).toEqual({x:20,y:20});
  });
  it("refuses a covered or reparented passive child", () => {
    const button = {tagName:"BUTTON",isConnected:true};
    let owner: unknown = button;
    const target = {tagName:"SPAN",isConnected:true,getBoundingClientRect:box,getAttribute:()=>null,closest:(selector:string)=>selector === "button" ? owner : null};
    vi.stubGlobal("__turnlessPreparedClick",{target,dx:40,dy:40,semanticOwner:button});
    vi.stubGlobal("innerWidth",200); vi.stubGlobal("innerHeight",200);
    vi.stubGlobal("document",{elementFromPoint:()=>({tagName:"DIV"})});
    expect(resolvePreparedClick().reason).toBe("target_covered");
    owner = {tagName:"BUTTON",isConnected:true};
    expect(resolvePreparedClick().reason).toBe("target_replaced");
  });
  it("refuses a button child reparented after resolving the click", () => {
    const button = {tagName:"BUTTON",isConnected:true};
    const other = {tagName:"BUTTON",isConnected:true};
    const target = {tagName:"SPAN",isConnected:true,closest:(selector:string)=>selector === "button" ? other : null};
    vi.stubGlobal("__turnlessPreparedClick",{target,dx:40,dy:40,semanticOwner:button});
    vi.stubGlobal("document",{elementFromPoint:()=>target});
    expect(clickAt(20,20,"left", [],true,false,true)).toEqual({clicked:false,reason:"target_replaced"});
  });
  it("refuses invalid boxes and negative offsets on position-sensitive controls", () => {
    const target = {tagName:"CANVAS",isConnected:true,getBoundingClientRect:box,getAttribute:()=>null};
    vi.stubGlobal("__turnlessPreparedClick",{target,dx:-2,dy:5});
    vi.stubGlobal("innerWidth",200); vi.stubGlobal("innerHeight",200);
    vi.stubGlobal("document",{elementFromPoint:()=>target});
    expect(resolvePreparedClick().reason).toBe("target_geometry_invalid");
    target.getBoundingClientRect = () => ({left:10,top:10,width:0,height:20});
    expect(resolvePreparedClick().reason).toBe("target_geometry_invalid");
  });
  it("refuses a negative saved offset even on an independent control", () => {
    const target = {tagName:"BUTTON",isConnected:true,getBoundingClientRect:box,getAttribute:()=>null};
    vi.stubGlobal("__turnlessPreparedClick",{target,dx:-2,dy:5});
    vi.stubGlobal("innerWidth",200); vi.stubGlobal("innerHeight",200);
    vi.stubGlobal("document",{elementFromPoint:()=>target});
    expect(resolvePreparedClick()).toMatchObject({reason:"target_geometry_invalid",detail:expect.stringContaining("offset_negative dx=-2 dy=5 width=20 height=20")});
  });
});

describe("Stripe card choice target guards", () => {
  const box = () => ({ left: 10, top: 10, width: 20, height: 20 });
  it.each([
    { tagName: "INPUT", type: "radio" },
    { tagName: "INPUT", type: "checkbox" },
    { tagName: "LABEL" },
    { tagName: "SUMMARY" },
    { tagName: "DIV", role: "radio" },
    { tagName: "DIV", role: "button" },
    { tagName: "A", href: "https://example.test/" },
  ])("follows the same shrunken control %#", (props) => {
    const target = { ...props, isConnected: true, getBoundingClientRect: box,
      getAttribute: (key: string) => key === "role" ? ("role" in props ? props.role : null) : null };
    vi.stubGlobal("__turnlessPreparedClick", { target, dx: 40, dy: 40 });
    vi.stubGlobal("innerWidth", 200); vi.stubGlobal("innerHeight", 200);
    vi.stubGlobal("document", { elementFromPoint: () => target });
    expect(resolvePreparedClick()).toEqual({ x: 20, y: 20 });
  });
  it("names shrunk, detached, offscreen, invalid and covered guards", () => {
    const target = { tagName: "CANVAS", isConnected: true, getBoundingClientRect: box, getAttribute: () => null };
    vi.stubGlobal("__turnlessPreparedClick", { target, dx: 40, dy: 40 });
    vi.stubGlobal("innerWidth", 200); vi.stubGlobal("innerHeight", 200);
    vi.stubGlobal("document", { elementFromPoint: () => target });
    expect(resolvePreparedClick()).toMatchObject({ reason: "target_shrank" });
    target.isConnected = false;
    expect(resolvePreparedClick()).toMatchObject({ reason: "target_detached" });
    target.isConnected = true;
    vi.stubGlobal("__turnlessPreparedClick", { target, dx: Number.NaN, dy: 1 });
    expect(resolvePreparedClick()).toMatchObject({ reason: "target_geometry_invalid" });
    vi.stubGlobal("__turnlessPreparedClick", { target, dx: 1, dy: 1 });
    vi.stubGlobal("innerWidth", 5);
    expect(resolvePreparedClick()).toMatchObject({ reason: "target_offscreen" });
    vi.stubGlobal("innerWidth", 200);
    vi.stubGlobal("document", { elementFromPoint: () => ({tagName: "DIV", getAttribute: () => "button"}) });
    expect(resolvePreparedClick()).toMatchObject({ reason: "target_covered", cover: "div:button" });
  });
  it("does not center a range input even when it claims a button role", () => {
    const target = { tagName: "INPUT", type: "range", isConnected: true, getBoundingClientRect: box, getAttribute: () => "button" };
    vi.stubGlobal("__turnlessPreparedClick", { target, dx: 40, dy: 40 });
    vi.stubGlobal("innerWidth", 200); vi.stubGlobal("innerHeight", 200);
    vi.stubGlobal("document", { elementFromPoint: () => target });
    expect(resolvePreparedClick()).toMatchObject({ reason: "target_shrank" });
  });
  it("names an unarmed guard", () => {
    vi.stubGlobal("__turnlessInputGuard", undefined);
    expect(guardPreparedInput(false)).toEqual({ reason: "guard_unarmed" });
  });
  it("accepts only descendants of the same label or role button", () => {
    const group = { tagName: "LABEL" };
    const target = { tagName: "SPAN", isConnected: true, getBoundingClientRect: box, getAttribute: () => null, closest: () => group };
    const inside = { tagName: "SVG", getAttribute: () => null, closest: () => group };
    vi.stubGlobal("__turnlessPreparedClick", { target, dx: 2, dy: 2 });
    vi.stubGlobal("innerWidth", 200); vi.stubGlobal("innerHeight", 200);
    vi.stubGlobal("document", { elementFromPoint: () => inside });
    expect(resolvePreparedClick()).toEqual({ x: 12, y: 12 });
    inside.closest = () => ({ tagName: "LABEL" });
    expect(resolvePreparedClick()).toMatchObject({ reason: "target_covered" });
  });
});

describe("key capture scan", () => {
  it("prefers the focused key inside a closed shadow root", async () => {
    const first = new FakeInput("FirstKey".repeat(7));
    const focused = new FakeInput("OtherKey".repeat(7));
    const shadow = { activeElement: focused, querySelectorAll: (selector: string) => selector === "input, textarea" ? [first, focused] : [] };
    const host = { namespaceURI: "http://www.w3.org/1999/xhtml" };
    const body = { querySelectorAll: (selector: string) => selector === "*" ? [host] : [] };
    vi.stubGlobal("location", { origin: ORIGIN });
    vi.stubGlobal("HTMLInputElement", FakeInput);
    vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
    vi.stubGlobal("chrome", { dom: { openOrClosedShadowRoot: (element: unknown) => element === host ? shadow : null } });
    vi.stubGlobal("document", { body, activeElement: host, createTreeWalker: () => ({ nextNode: () => null }) });
    expect(await scanKeys(ORIGIN, [])).toEqual({ key: focused.value });
  });
  it("scans a closed shadow root supplied by Chrome", async () => {
    const secret = new FakeInput(KEY);
    const shadow = { querySelectorAll: (selector: string) => selector === "input, textarea" ? [secret] : [] };
    const host = { namespaceURI: "http://www.w3.org/1999/xhtml" };
    const body = { querySelectorAll: (selector: string) => selector === "*" ? [host] : [] };
    vi.stubGlobal("location", { origin: ORIGIN }); vi.stubGlobal("HTMLInputElement", FakeInput);
    vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
    vi.stubGlobal("chrome", { dom: { openOrClosedShadowRoot: (element: unknown) => element === host ? shadow : null } });
    vi.stubGlobal("document", {body, activeElement: null, createTreeWalker: () => ({nextNode: () => null})});
    expect(await scanKeys(ORIGIN, [])).toEqual({key:KEY});
  });
  it("excludes private fields while scanning a same-origin child frame", async () => {
    class ChildInput extends FakeElement { readonly tagName = "INPUT"; get type() { return this.attributes.type ?? "text"; } }
    const password = new ChildInput(PASSWORD, { type: "password" });
    const privateField = new ChildInput(FILLED);
    const revealed = new ChildInput(KEY);
    const childFields = [password, privateField, revealed];
    const childBody = { querySelectorAll: (selector: string) => selector === "input, textarea" ? childFields : [] };
    const childDoc = {
      body: childBody, activeElement: null,
      createTreeWalker: () => ({ nextNode: () => null }),
    };
    for (const field of childFields) Object.assign(field, { ownerDocument: childDoc });
    const frameLocation = { origin: ORIGIN, href: `${ORIGIN}/child` };
    const frame = { tagName: "IFRAME", contentDocument: childDoc, contentWindow: { location: frameLocation } };
    const body = { querySelectorAll: (selector: string) => selector === "*" ? [frame] : [] };
    vi.stubGlobal("location", { origin: ORIGIN });
    vi.stubGlobal("HTMLInputElement", FakeInput);
    vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
    vi.stubGlobal("__turnlessFilled", new WeakSet([privateField]));
    vi.stubGlobal("document", { body, activeElement: null, createTreeWalker: () => ({ nextNode: () => null }) });
    expect(await scanKeys(ORIGIN, [])).toEqual({ key: KEY });
    frameLocation.origin = "https://other.example";
    expect(await scanKeys(ORIGIN, [])).toEqual({ reason: "page_key_not_found" });
    frameLocation.origin = "null"; frameLocation.href = "about:srcdoc";
    expect(await scanKeys(ORIGIN, [])).toEqual({ key: KEY });
    frameLocation.href = "data:text/html,opaque";
    expect(await scanKeys(ORIGIN, [])).toEqual({ reason: "page_key_not_found" });
    frameLocation.origin = ORIGIN;
    childFields.pop();
    expect(await scanKeys(ORIGIN, [])).toEqual({ reason: "page_key_not_found" });
  });
  it("captures one newly shown short TOTP seed and refuses ambiguous seeds", async () => {
    const field = new FakeInput("");
    page([field]);
    const baseline = await scanEnrollment(ORIGIN,"totp",null);
    page([new FakeInput("JBSWY3DPEHPK3PXP")]);
    expect(await scanEnrollment(ORIGIN,"totp",baseline.fingerprints)).toEqual({value:"JBSWY3DPEHPK3PXP"});
    page([new FakeInput("JBSWY3DPEHPK3PXP"),new FakeInput("MFRGGZDFMZTWQ2LK")]);
    expect(await scanEnrollment(ORIGIN,"totp",baseline.fingerprints)).toEqual({reason:"page_key_ambiguous"});
  });

  it("captures grouped TOTP seeds and ignores invalid long ordinary words", async () => {
    page([]);
    const baseline = await scanEnrollment(ORIGIN, "totp", null);
    page([new FakeInput("JBSW Y3DP EHPK 3PXP"), new FakeInput("AUTHENTICATIONWORDS")]);
    expect(await scanEnrollment(ORIGIN, "totp", baseline.fingerprints)).toEqual({value:"JBSWY3DPEHPK3PXP"});
  });

  it("prefers a valid otpauth URI over an unrelated base32-looking word", async () => {
    page([]);
    const baseline = await scanEnrollment(ORIGIN, "totp", null);
    const uri = "otpauth://totp/Test?secret=JBSWY3DPEHPK3PXP";
    page([new FakeInput(uri), new FakeInput("AUTHENTICATIONCODE")]);
    expect(await scanEnrollment(ORIGIN, "totp", baseline.fingerprints)).toEqual({value:uri});
  });

  it.each(["ABCD-1234", "1234 5678"])("captures one recovery code with its displayed spacing: %s", async code => {
    page([]);
    const baseline = await scanEnrollment(ORIGIN, "backup-codes", null);
    page([new FakeInput(code)]);
    expect(await scanEnrollment(ORIGIN, "backup-codes", baseline.fingerprints)).toEqual({value:[code]});
  });

  it("captures a structured recovery list without counting its individual text nodes", async () => {
    page([]);
    const baseline = await scanEnrollment(ORIGIN, "backup-codes", null);
    const list = { innerText: "1234 5678\n8765 4321", checkVisibility: () => true, closest: () => null, querySelectorAll: () => [] };
    const owner = { tagName: "LI", checkVisibility: () => true, closest: (selector: string) => selector.includes("ul") ? list : null };
    const nodes = ["1234 5678", "8765 4321"].map(nodeValue => ({nodeValue, parentElement:owner}));
    vi.stubGlobal("document", {
      createTreeWalker: () => ({nextNode: () => nodes.shift() ?? null}),
      querySelectorAll: (selector: string) => selector === "pre, code, ul, ol, [role=list]" ? [list] : [],
    });
    expect(await scanEnrollment(ORIGIN, "backup-codes", baseline.fingerprints)).toEqual({value:["1234 5678", "8765 4321"]});
  });

  it("does not treat a hidden seed as a newly revealed candidate", async () => {
    page([]);
    const baseline = await scanEnrollment(ORIGIN, "totp", null);
    page([new FakeInput("JBSWY3DPEHPK3PXP", { style: "display: none" })]);
    expect(await scanEnrollment(ORIGIN, "totp", baseline.fingerprints)).toEqual({ reason: "page_key_not_found" });
  });

  it("captures one new list of recovery codes and ignores protected fields", async () => {
    const protectedField = new FakeInput("ABCDEF-123456\nFEDCBA-654321", {type:"password"});
    page([protectedField]);
    const baseline = await scanEnrollment(ORIGIN,"backup-codes",null);
    expect(baseline.fingerprints).toEqual([]);
    page([new FakeInput("ABCDEF-123456\nFEDCBA-654321")]);
    expect(await scanEnrollment(ORIGIN,"backup-codes",baseline.fingerprints)).toEqual({value:["ABCDEF-123456","FEDCBA-654321"]});
  });
  it("never takes a password field or a privately filled field as the new key", async () => {
    const password = new FakeInput("", { type: "password" });
    const filled = new FakeInput("");
    page([password, filled], [filled]);
    const baseline = await scanKeys(ORIGIN, null);
    expect(baseline).toEqual({ fingerprints: [] });

    // A password field, a privately filled field and a password-autocomplete field.
    const fields = [
      new FakeInput(PASSWORD, { type: "password" }),
      new FakeInput(FILLED, {}),
      new FakeInput(PASSWORD, { autocomplete: "current-password" }),
    ];
    page(fields, [fields[1]!]);
    expect(await scanKeys(ORIGIN, baseline.fingerprints)).toEqual({
      reason: "page_key_not_found",
    });

    page([...fields, new FakeInput(KEY)], [fields[1]!]);
    expect(await scanKeys(ORIGIN, baseline.fingerprints)).toEqual({ key: KEY });
  });

  it("never takes a card field's value as the new key", async () => {
    page([
      new FakeInput(KEY, { autocomplete: "cc-number" }),
      new FakeInput(KEY, { autocomplete: "billing cc-csc" }),
      new FakeInput(KEY, { autocomplete: "cc-name" }),
      new FakeInput(KEY, { name: "cardNumber" }),
      new FakeInput(KEY, { id: "cardCvc" }),
    ]);
    expect(await scanKeys(ORIGIN, [])).toEqual({ reason: "page_key_not_found" });
  });

  it("stores a freshly revealed Stripe key on the first call, past new hidden page tokens", async () => {
    // Fake values only. Before the reveal: the dashboard's own hidden token.
    const session = new FakeInput(`csrf_${"s".repeat(60)}`, { type: "hidden" });
    page([session]);
    const baseline = await scanKeys(ORIGIN, null);
    // After the reveal: the key in the dialog, plus tokens the reveal request added.
    const STRIPE = `rk_live_${"F4ke".repeat(24)}`;
    const shown = [new FakeElement(STRIPE)];
    const added = [
      new FakeInput(`csrf_${"t".repeat(60)}`, { type: "hidden" }),
      new FakeInput(`req_${"r".repeat(44)}`, { style: "display: none" }),
    ];
    page([session, ...added], [], shown);
    expect(await scanKeys(ORIGIN, baseline.fingerprints)).toEqual({ key: STRIPE });
    // A key without a known prefix is still told apart: it's the only one shown.
    const plain = "Pl41n".repeat(10);
    page([session, ...added], [], [new FakeElement(plain)]);
    expect(await scanKeys(ORIGIN, baseline.fingerprints)).toEqual({ key: plain });
    // Two shown keys, neither or both prefixed: it can't tell, so it refuses.
    page([session], [], [new FakeElement(plain), new FakeElement("0th3r".repeat(10))]);
    expect(await scanKeys(ORIGIN, baseline.fingerprints)).toEqual({
      reason: "page_key_ambiguous",
    });
    page([session], [], [new FakeElement(STRIPE), new FakeElement(KEY)]);
    expect(await scanKeys(ORIGIN, baseline.fingerprints)).toEqual({
      reason: "page_key_ambiguous",
    });
  });

  it("refuses another origin", async () => {
    page([new FakeInput(KEY)]);
    expect(await scanKeys("https://other.test", null)).toEqual({ reason: "origin_not_allowed" });
  });
});

describe("screenshot mask", () => {
  const HTML = "http://www.w3.org/1999/xhtml";
  const box = (left: number) => ({ left, top: 10, width: 20, height: 20 });
  const element = (namespaceURI: string, left: number, tagName = "DIV") => ({
    namespaceURI,
    tagName,
    getBoundingClientRect: () => box(left),
  });
  function maskPage(elements: ReturnType<typeof element>[], shadowRoot: (e: object) => unknown) {
    page([]);
    vi.stubGlobal("innerWidth", 800);
    vi.stubGlobal("innerHeight", 600);
    vi.stubGlobal("chrome", { dom: { openOrClosedShadowRoot: shadowRoot } });
    vi.stubGlobal("document", {
      createTreeWalker: () => ({ nextNode: () => null }),
      querySelectorAll: (selector: string) => (selector === "*" ? elements : []),
    });
  }

  it("masks labeled birthday dropdowns but leaves country visible", () => {
    const control = (left: number, attrs: Record<string, string>, labels: string[] = [], group = "") => ({
      getAttribute: (name: string) => attrs[name] ?? null,
      getBoundingClientRect: () => box(left),
      labels: labels.map(textContent => ({ textContent })),
      textContent: "sample selection",
      closest: (selector: string) => group && selector === group ? { textContent: "Birthday", getAttribute: () => null } : null,
    });
    const controls = [control(0, {}, ["Birth month"]), control(100, { role: "combobox", "aria-label": "Year" }, [], '[role="group"]'), control(200, { "data-e2e": "select-birthday-day" }), control(300, { "aria-label": "Country" }), control(400, { role: "button", "data-testid": "tweetDate" }), control(500, { "aria-label": "Month" }), control(600, { "aria-label": "Day" }, [], "form"), control(700, { "aria-label": "Month" }, [], "fieldset")];
    page([]); vi.stubGlobal("innerWidth", 1000); vi.stubGlobal("innerHeight", 600);
    vi.stubGlobal("chrome", { dom: { openOrClosedShadowRoot: () => null } });
    vi.stubGlobal("document", { createTreeWalker: () => ({ nextNode: () => null }),
      querySelectorAll: (selector: string) => selector.startsWith("select,") ? controls : [] });
    expect(maskRects().rects).toEqual([[-2, 8, 24, 24], [98, 8, 24, 24], [198, 8, 24, 24], [598, 8, 24, 24], [698, 8, 24, 24]]);
  });

  it("masks filled date and time controls but leaves empty and ordinary inputs alone", () => {
    const types = ["date", "time", "month", "week", "datetime-local", "date", "text"];
    const fields = types.map((type, i) => ({
      value: i === 5 ? "" : "synthetic",
      getAttribute: (name: string) => name === "type" ? type : null,
      getBoundingClientRect: () => box(i * 100),
    }));
    page([]);
    vi.stubGlobal("innerWidth", 800);
    vi.stubGlobal("innerHeight", 600);
    vi.stubGlobal("chrome", { dom: { openOrClosedShadowRoot: () => null } });
    vi.stubGlobal("document", {
      createTreeWalker: () => ({ nextNode: () => null }),
      querySelectorAll: (selector: string) => selector === "*" ? [] : fields,
    });
    expect(maskRects().rects).toEqual([[-2, 8, 24, 24], [98, 8, 24, 24], [198, 8, 24, 24], [298, 8, 24, 24], [398, 8, 24, 24]]);
  });

  it("masks date controls in shadow roots and same-origin frames", () => {
    page([]);
    vi.stubGlobal("innerWidth", 800);
    vi.stubGlobal("innerHeight", 600);
    vi.stubGlobal("getComputedStyle", () => ({ paddingLeft: "0", paddingTop: "0" }));
    const field = { value: "2000-01-01", getAttribute: (name: string) => name === "type" ? "date" : null, getBoundingClientRect: () => box(0) };
    const doc = { createTreeWalker: () => ({ nextNode: () => null }), querySelectorAll: (_selector: string): unknown[] => [] };
    const root = { ownerDocument: doc, querySelectorAll: (selector: string) => selector === "*" ? [] : [field] };
    const frameDoc = { ...doc, querySelectorAll: (selector: string) => selector === "*" ? [] : [field] };
    const host = element(HTML, 100);
    const frame = { ...element(HTML, 300, "IFRAME"), clientLeft: 0, clientTop: 0, contentDocument: frameDoc };
    doc.querySelectorAll = (selector: string) => selector === "*" ? [host, frame] : [];
    vi.stubGlobal("chrome", { dom: { openOrClosedShadowRoot: (e: object) => e === host ? root : null } });
    vi.stubGlobal("document", doc);
    expect(maskRects()).toMatchObject({ rects: [[-2, 8, 24, 24], [298, 18, 24, 24]], walked: { shadows: 1 } });
  });

  it("blacks out card fields even when the filled element was replaced", () => {
    const card = (left: number, attributes: Record<string, string>, props = {}) => ({
      ...props,
      attributes,
      value: "4242424242424242",
      getAttribute: (name: string) => attributes[name] ?? null,
      getBoundingClientRect: () => box(left),
    });
    // The checkout re-rendered: none of these is the element Turnless filled.
    const fields = [
      card(0, { autocomplete: "cc-number" }),
      card(100, { autocomplete: "shipping cc-exp" }),
      card(200, {}, { name: "cardCvc" }),
      card(300, {}, { id: "cardNumber" }),
      card(400, { autocomplete: "cc-name" }),
      card(500, { autocomplete: "postal-code" }),
    ];
    page([], [card(600, {})]);
    vi.stubGlobal("innerWidth", 800);
    vi.stubGlobal("innerHeight", 600);
    vi.stubGlobal("chrome", { dom: { openOrClosedShadowRoot: () => null } });
    vi.stubGlobal("document", {
      createTreeWalker: () => ({ nextNode: () => null }),
      querySelectorAll: (selector: string) => (selector === "*" ? [] : fields),
    });
    expect(maskRects().rects).toEqual([
      [-2, 8, 24, 24],
      [98, 8, 24, 24],
      [198, 8, 24, 24],
      [298, 8, 24, 24],
      [398, 8, 24, 24],
    ]);
  });

  it("skips SVG and MathML elements, which the shadow root lookup refuses", () => {
    const asked: string[] = [];
    maskPage(
      [
        element(HTML, 0),
        element("http://www.w3.org/2000/svg", 100, "svg"),
        element("http://www.w3.org/1998/Math/MathML", 200, "math"),
      ],
      (e) => {
        const { namespaceURI } = e as { namespaceURI: string };
        asked.push(namespaceURI);
        if (namespaceURI !== HTML)
          throw new TypeError("Error in invocation of dom.openOrClosedShadowRoot");
        return null;
      },
    );
    expect(maskRects()).toMatchObject({ rects: [], origin: ORIGIN });
    expect(asked).toEqual([HTML]);
  });

  it("blacks out an HTML element whose shadow root can't be read", () => {
    maskPage([element(HTML, 0), element(HTML, 100)], (e) => {
      if ((e as { getBoundingClientRect: () => { left: number } }).getBoundingClientRect().left)
        throw new Error("unreadable");
      return null;
    });
    expect(maskRects().rects).toEqual([[98, 8, 24, 24]]);
  });

  it("skips key-like text in script and style, which never renders", () => {
    const keyRun = "k".repeat(48);
    const texts = [
      { nodeValue: keyRun, parentNode: { localName: "script" } },
      { nodeValue: keyRun, parentNode: { localName: "style" } },
      { nodeValue: keyRun, parentNode: { localName: "p" } },
    ];
    const ranged: unknown[] = [];
    maskPage([], () => null);
    vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
    vi.stubGlobal("document", {
      createTreeWalker: () => ({ nextNode: () => texts.shift() ?? null }),
      createRange: () => ({
        setStart: (node: unknown) => ranged.push(node),
        setEnd: () => {},
        getClientRects: () => [box(0)],
      }),
      querySelectorAll: () => [],
    });
    expect(maskRects()).toMatchObject({ rects: [[-2, 8, 24, 24]], walked: { texts: 3 } });
    expect(ranged).toEqual([{ nodeValue: keyRun, parentNode: { localName: "p" } }]);
  });

  it("shows a challenge provider's frame only when the site allows its origin", () => {
    const frame = (src: string, left: number) => ({
      ...element(HTML, left, "IFRAME"),
      src,
      contentDocument: null,
    });
    const turnstile = "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile";
    const site = ["^https://www\\.uneed\\.best([/?#]|$)"];
    const withChallenge = [...site, "^https://challenges\\.cloudflare\\.com([/?#]|$)"];
    maskPage([frame(turnstile, 0), frame("https://ads.example.test/slot", 100)], () => null);
    // Allowed challenge frame shown; another origin's frame is still blacked out whole.
    expect(maskRects(withChallenge)).toMatchObject({
      rects: [[98, 8, 24, 24]],
      blackedOutFrames: 1,
    });
    // The same challenge frame on a site that doesn't list its origin stays masked.
    expect(maskRects(site)).toMatchObject({ blackedOutFrames: 2 });
    expect(maskRects()).toMatchObject({ blackedOutFrames: 2 });
    // An allowed origin that isn't a challenge provider is not an exception.
    maskPage([frame("https://ads.example.test/slot", 0)], () => null);
    expect(maskRects(["^https://ads\\.example\\.test([/?#]|$)"])).toMatchObject({
      blackedOutFrames: 1,
    });
  });

  it("records an unreadable top-level frame by its window.frames index, still blacked out (#31)", () => {
    const child = {};
    const other = {};
    const frame = (left: number, contentWindow: object, width = 20) => ({
      ...element(HTML, left, "IFRAME"),
      getBoundingClientRect: () => ({ left, top: 10, width, height: 20 }),
      src: "https://frames.example.test/",
      contentDocument: null,
      contentWindow,
      clientLeft: 1,
      clientTop: 1,
      clientWidth: 18,
      clientHeight: 18,
      offsetWidth: 20,
      offsetHeight: 20,
    });
    maskPage([frame(0, other), frame(100, child), frame(200, {}, 40)], () => null);
    vi.stubGlobal("getComputedStyle", () => ({ paddingLeft: "0", paddingRight: "0", paddingTop: "0", paddingBottom: "0" }));
    vi.stubGlobal("window", { length: 2, frames: [other, child], parent: undefined });
    const result = maskRects();
    // Every frame stays black here; the background decides what to show.
    expect(result.blackedOutFrames).toBe(3);
    expect(result.rects).toHaveLength(3);
    // The third frame is scaled (box differs from layout size) and not in frames: not recorded.
    expect(result.openFrames).toEqual([
      { index: 0, rect: 0, content: [1, 11, 18, 18] },
      { index: 1, rect: 1, content: [101, 11, 18, 18] },
    ]);
    expect(result.frameIndex).toBeNull();
    // The same window twice in frames is ambiguous: not recorded.
    vi.stubGlobal("window", { length: 3, frames: [child, other, child] });
    expect(maskRects().openFrames).toEqual([{ index: 1, rect: 0, content: [1, 11, 18, 18] }]);
  });

  it("reports its index in the top window when walked inside a child frame (#31)", () => {
    maskPage([], () => null);
    const self: Record<string, unknown> = {};
    const top: Record<string | number, unknown> = { length: 3, 0: {}, 1: self, 2: {} };
    Object.assign(self, { parent: top, top });
    vi.stubGlobal("window", self);
    expect(maskRects().frameIndex).toBe(1);
    // Nested deeper than the top's own children: no index.
    Object.assign(self, { parent: { length: 1, 0: self }, top });
    expect(maskRects().frameIndex).toBeNull();
  });

  it("returns where the walk failed, with the error's name only", () => {
    maskPage([], () => null);
    vi.stubGlobal("getComputedStyle", () => {
      throw new TypeError("secret page words");
    });
    vi.stubGlobal("document", {
      createTreeWalker: () => ({ nextNode: () => null }),
      querySelectorAll: (selector: string) =>
        selector === "*"
          ? [element(HTML, 0), { ...element(HTML, 100, "IFRAME"), contentDocument: {} }]
          : [],
    });
    const result = maskRects();
    expect(result).toEqual({
      failed: {
        phase: "frames",
        error: "TypeError",
        elements: 2,
        texts: 0,
        shadows: 0,
        unreadable: 0,
        frames: 0,
      },
    });
    expect(JSON.stringify(result)).not.toContain("secret");
  });
});

describe("inputs inside shadow DOM", () => {
  const HTML = "http://www.w3.org/1999/xhtml";
  // A web component (like Reddit's faceplate-text-input) whose real <input> is in its shadow root.
  function shadowPage(
    mode: "open" | "closed",
    type = "email",
    attrs: { autocomplete?: string; name?: string; id?: string } = {},
  ) {
    const doc: { activeElement: unknown } = { activeElement: null };
    class Input {
      namespaceURI = HTML;
      tagName = "INPUT";
      type = type;
      disabled = false;
      readOnly = false;
      isConnected = true;
      form = null;
      name = attrs.name ?? "";
      id = attrs.id ?? "";
      getAttribute(name: string) {
        return name === "autocomplete" ? (attrs.autocomplete ?? null) : null;
      }
      #value = "";
      get value() {
        return this.#value;
      }
      set value(next: string) {
        this.#value = next;
      }
      selectionStart = null;
      selectionEnd = null;
      closest(selector: string) {
        return selector.includes("input") ? this : null;
      }
      events: Array<{ type: string; init: { composed?: boolean } }> = [];
      dispatchEvent(event: { type: string; init: { composed?: boolean } }) {
        this.events.push(event);
        return true;
      }
      focus() {
        doc.activeElement = host;
        root.activeElement = this;
      }
      select() {}
      getRootNode() {
        return root;
      }
    }
    const input = new Input();
    const root: { activeElement: unknown; elementFromPoint: () => unknown } = {
      activeElement: null,
      elementFromPoint: () => input,
    };
    const host = {
      namespaceURI: HTML,
      tagName: "FACEPLATE-TEXT-INPUT",
      shadowRoot: mode === "open" ? root : null,
      closest: () => null,
      dispatchEvent: () => true,
      getRootNode: () => doc,
    };
    vi.stubGlobal("location", { origin: ORIGIN });
    vi.stubGlobal("window", {});
    vi.stubGlobal("HTMLInputElement", Input);
    vi.stubGlobal("HTMLTextAreaElement", class {});
    for (const name of ["Event", "InputEvent", "MouseEvent", "PointerEvent"])
      vi.stubGlobal(
        name,
        class {
          type: string;
          init: object;
          constructor(type: string, init: object) {
            this.type = type;
            this.init = init;
          }
        },
      );
    // A closed root is reachable only through the extension API.
    vi.stubGlobal("chrome", {
      dom: { openOrClosedShadowRoot: (e: object) => (e === host ? root : null) },
    });
    vi.stubGlobal(
      "document",
      Object.assign(doc, { elementFromPoint: () => host, execCommand: () => false }),
    );
    return { input, host, doc };
  }

  for (const mode of ["open", "closed"] as const) {
    it(`holds and checks typing in the inner input of a ${mode} shadow root`, () => {
      const { input } = shadowPage(mode);
      input.focus();
      const held = prepareRichTyping("synthetic@example.test");
      expect(held.mode).toBe("ordinary");
      input.value = "synthetic@example.test";
      expect(checkRichTyping(held.nonce, true)).toEqual({typed: true});
    });

    it(`checks append typing in the ${mode} shadow input`, () => {
      const { input } = shadowPage(mode);
      input.value = "prefix ";
      input.focus();
      const held = prepareRichTyping("suffix");
      input.value = "prefix suffix";
      expect(checkRichTyping(held.nonce, true)).toEqual({typed: true});
    });

    it(`holds and privately fills the inner input of a ${mode} shadow root`, () => {
      const { input } = shadowPage(mode, "password");
      input.focus();
      const held = holdFocusedField();
      expect(held).toMatchObject({ held: true, type: "password", origin: ORIGIN });
      expect(fillHeldField(held.nonce, "synthetic-value")).toEqual({ filled: true });
      expect(input.value).toBe("synthetic-value");
    });
  }

  it("refuses a direct synthetic click", () => {
    shadowPage("open");
    expect(clickAt(10, 10, "right", [], false, false, false, true)).toEqual({clicked:false,reason:"trusted_input_required"});
  });

  it("hands a click on an allowed challenge frame to that frame, at its own coordinates", () => {
    const checkbox =
      "https://newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha.html#frame=checkbox";
    const frame = (src: string) => ({
      namespaceURI: HTML,
      tagName: "IFRAME",
      src,
      clientLeft: 1,
      clientTop: 1,
      getBoundingClientRect: () => ({ left: 400, top: 690, width: 300, height: 76 }),
      closest: () => null,
    });
    const at = (element: object) => {
      vi.stubGlobal("location", { origin: ORIGIN, href: `${ORIGIN}/register` });
      vi.stubGlobal("getComputedStyle", () => ({ paddingLeft: "0px", paddingTop: "0px" }));
      vi.stubGlobal("chrome", { dom: { openOrClosedShadowRoot: () => null } });
      vi.stubGlobal("document", { elementFromPoint: () => element });
    };
    const allow = [
      "^https://dash\\.example\\.test([/?#]|$)",
      "^https://newassets\\.hcaptcha\\.com([/?#]|$)",
    ];
    at(frame(checkbox));
    expect(clickAt(464, 713, "left", allow)).toEqual({
      clicked: false,
      reason: "challenge_frame",
      // No window behind the stub iframe, so no index in window.frames (#31).
      frame: { src: checkbox, frameIndex: -1, x: 63, y: 22 },
    });
    expect(clickAt(464, 713, "left", allow, true).reason).toBe("challenge_frame");
    expect((globalThis as any).__turnlessPreparedClick).toMatchObject({beforeWidth:300,beforeHeight:76,targetTag:"iframe",targetRole:"other"});
    // Not listed by the site: still refused.
    expect(clickAt(464, 713, "left", allow.slice(0, 1))).toEqual({
      clicked: false,
      reason: "inside_frame",
    });
    expect(clickAt(464, 713, "left")).toEqual({ clicked: false, reason: "inside_frame" });
    // Any frame on an origin the site allows is routed too (#31); others are refused.
    at(frame("https://ads.example.test/slot"));
    expect(clickAt(464, 713, "left", allow)).toEqual({ clicked: false, reason: "inside_frame" });
    expect(
      clickAt(464, 713, "left", [...allow, "^https://ads\\.example\\.test([/?#]|$)"]),
    ).toMatchObject({ reason: "challenge_frame", frame: { src: "https://ads.example.test/slot" } });
  });

  it("names a held card field by its autocomplete token or its card-form name only", () => {
    for (const [attrs, cardField] of [
      [{ autocomplete: "cc-number" }, "cc-number"],
      [{ autocomplete: "billing cc-exp" }, "cc-exp"],
      [{ autocomplete: "cc-exp-month" }, "cc-exp-month"],
      [{ autocomplete: "cc-exp-year" }, "cc-exp-year"],
      [{ name: "cardCvc" }, "cc-csc"],
      [{ name: "cvc" }, undefined],
      [{ id: "cardNumber" }, "cc-number"],
      [{ autocomplete: "email", name: "email" }, undefined],
    ] as const) {
      const { input } = shadowPage("open", "text", attrs);
      input.focus();
      expect(holdFocusedField().cardField).toBe(cardField);
    }
  });

  it("privately fills a held native date and marks it private before notifying the page (#42)", () => {
    const { input } = shadowPage("open", "date");
    const filled = new WeakSet();
    vi.stubGlobal("__turnlessFilled", filled);
    input.focus();
    const held = holdFocusedField();
    expect(held).toMatchObject({ held: true, type: "date", origin: ORIGIN });
    expect(fillHeldField(held.nonce, "2000-02-29")).toEqual({
      filled: false, reason: "focused_field_not_supported",
    });
    expect(input.value).toBe("");
    const next = holdFocusedField();
    const dispatch = vi.spyOn(input, "dispatchEvent").mockImplementation(() => {
      expect(filled.has(input)).toBe(true);
      return true;
    });
    expect(fillHeldField(next.nonce, "2000-02-29", null, false, true)).toEqual({ filled: true });
    expect(input.value).toBe("2000-02-29");
    expect(dispatch.mock.calls.map(([event]) => event.type)).toEqual(["input", "change"]);
  });

  it("refuses a native date fill when the held control changes type (#42)", () => {
    const { input } = shadowPage("open", "date");
    input.focus();
    const held = holdFocusedField();
    Object.defineProperty(input, "type", { value: "text" });
    expect(fillHeldField(held.nonce, "2000-02-29", null, false, true)).toEqual({
      filled: false, reason: "focused_field_not_supported",
    });
    expect(input.value).toBe("");
  });

  it("types birth day, month and year into split inputs but refuses email fields (#42)", () => {
    for (const [type, part, ok] of [["text", "day", true], ["number", "year", true], ["text", "month", true], ["email", "day", false]] as const) {
      const { input } = shadowPage("open", type);
      input.focus();
      const held = holdFocusedField();
      expect(held).toMatchObject({ held: true, type });
      expect(fillHeldField(held.nonce, "4", part)).toEqual(ok ? { filled: true } : { filled: false, reason: "focused_field_not_supported" });
      expect(input.value).toBe(ok ? "4" : "");
    }
  });

  it("counts only dropdown options that mean a birth part, so a valued placeholder passes (#39)", () => {
    const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    class Select {
      isConnected = true;
      selectedIndex = 0;
      options: Array<{ value: string; textContent: string; disabled: boolean; index: number }>;
      constructor(list: Array<[string, string]>) {
        this.options = list.map(([value, textContent], index) => ({ value, textContent, disabled: false, index }));
      }
      dispatchEvent() {
        return true;
      }
    }
    vi.stubGlobal("HTMLSelectElement", Select);
    vi.stubGlobal("HTMLInputElement", class {});
    vi.stubGlobal("Event", class {
      type: string;
      constructor(type: string) {
        this.type = type;
      }
    });
    const fill = (list: Array<[string, string]>, value: string, part: "month" | "day" | "year") => {
      const element = new Select(list);
      vi.stubGlobal("document", { activeElement: element });
      vi.stubGlobal("__turnlessHeld", { nonce: "n", element });
      return { result: fillHeldField("n", value, part), chosen: element.options[element.selectedIndex]?.value };
    };
    const months = MONTHS.map((t, i): [string, string] => [String(i + 1), t]);
    const days = Array.from({ length: 31 }, (_, i): [string, string] => [String(i + 1), String(i + 1)]);
    for (const placeholder of ["", "0", "-1", "Month"]) {
      expect(fill([[placeholder, "Month"], ...months], "7", "month")).toEqual({ result: { filled: true }, chosen: "7" });
      expect(fill([[placeholder, "Day"], ...days], "4", "day")).toEqual({ result: { filled: true }, chosen: "4" });
    }
    // Apple's own shape: "00" Month, "00" Day and "0000" Year placeholders, zero-padded values.
    const padded = (list: Array<[string, string]>) => list.map(([v, t]): [string, string] => [v.padStart(2, "0"), t]);
    expect(fill([["00", "Month"], ...padded(months)], "7", "month")).toEqual({ result: { filled: true }, chosen: "07" });
    expect(fill([["00", "Day"], ...padded(days)], "4", "day")).toEqual({ result: { filled: true }, chosen: "04" });
    expect(fill([["0000", "Year"], ["2026", "2026"], ["1990", "1990"]], "1990", "year")).toEqual({ result: { filled: true }, chosen: "1990" });
    // A year sent while the month dropdown holds focus finds no option.
    expect(fill([["00", "Month"], ...padded(months)], "1990", "year").result).toEqual({ filled: false, reason: "option_not_found", detail: "check=match matched=0" });
    expect(fill([["0", "Year"], ["2026", "2026"], ["1990", "1990"]], "1990", "year")).toEqual({ result: { filled: true }, chosen: "1990" });
    // A part value missing or twice is still refused; the detail names the check and counts only.
    const refused = (detail: string) => ({ filled: false, reason: "option_not_found", detail });
    expect(fill([["0", "Month"], ...months.filter(([v]) => v !== "7")], "3", "month").result).toEqual(refused("check=shape counted=11"));
    expect(fill([["0", "Month"], ...months, ["3", "March"]], "7", "month").result).toEqual(refused("check=shape counted=13"));
    expect(fill([["0", "Day"], ...days.slice(0, 27)], "4", "day").result).toEqual(refused("check=shape counted=27"));
    expect(fill([["0", "Year"], ["2026", "2026"]], "1990", "year").result).toEqual(refused("check=match matched=0"));
    expect(fill([["0", "Month"], ...months], "July", "month").result).toEqual(refused("check=value"));
    // Singapore puts Apple's day first: a month sent into the day or year dropdown is refused.
    const years = Array.from({ length: 151 }, (_, i): [string, string] => [String(2026 - i), String(2026 - i)]);
    expect(fill([["00", "Day"], ...padded(days)], "7", "month").result).toEqual(refused("check=shape counted=12 stray=19"));
    expect(fill([["0000", "Year"], ...years], "7", "month").result).toEqual(refused("check=shape counted=0 stray=151"));
    expect(fill([["0000", "Year"], ...years], "4", "day").result).toEqual(refused("check=shape counted=0 stray=151"));
  });

  it("adds value-free focus facts to the refusal when the page moved focus off the clicked field (#20)", () => {
    const HTML = "http://www.w3.org/1999/xhtml";
    class Input {}
    const group = { tag: "group" };
    const form = { tag: "form" };
    const clicked = { isConnected: true, closest: (selector: string): unknown => (selector === '[role="group"]' ? group : selector === "form" ? form : null) };
    const button = {
      namespaceURI: HTML,
      tagName: "BUTTON",
      closest: clicked.closest,
      hasAttribute: () => false,
      getAttribute: () => null,
      querySelectorAll: () => [],
      getRootNode: () => ({ getElementById: () => null }),
      getBoundingClientRect: () => ({ width: 10, height: 10 }),
    };
    vi.stubGlobal("location", { origin: ORIGIN });
    vi.stubGlobal("window", {});
    vi.stubGlobal("HTMLInputElement", Input);
    vi.stubGlobal("document", { activeElement: button, body: {}, documentElement: {}, querySelectorAll: () => [] });
    vi.stubGlobal("__turnlessFocusWatch", { element: clicked, field: true, gained: true, lost: true, lostMs: 8, guardBlocked: false });
    const held = holdFocusedField();
    expect(held).toMatchObject({ held: false, reason: "focused_field_not_supported" });
    expect(held.detail).toBe("tag=button role=none haspopup=no controls=no owns=no lists=0 click=field got=yes lost=yes ms=8 group=yes form=yes guard=clear");
    // A page that never gave the input focus is told apart: got=no, nothing lost, no timing.
    vi.stubGlobal("__turnlessFocusWatch", { element: clicked, field: true, gained: false, lost: false, lostMs: null, guardBlocked: false });
    expect(holdFocusedField().detail).toBe("tag=button role=none haspopup=no controls=no owns=no lists=0 click=field got=no lost=no ms=none group=yes form=yes guard=clear");
    // No click armed this document: the refusal stays as it was.
    vi.stubGlobal("__turnlessFocusWatch", undefined);
    expect(holdFocusedField().detail).toBe("tag=button role=none haspopup=no controls=no owns=no lists=0");
  });

  it("still refuses a password field for literal typing and a changed focus for a fill", async () => {
    const { host, doc, input } = shadowPage("closed", "password");
    input.focus();
    expect(prepareRichTyping("x")).toEqual({ reason: "password_field" });
    const held = holdFocusedField();
    doc.activeElement = { ...host, tagName: "DIV" };
    expect(fillHeldField(held.nonce, "synthetic-value")).toEqual({
      filled: false,
      reason: "focus_changed",
    });
  });
});

describe("saved session storage", () => {
  function storage(origin: string, items: Record<string, string>) {
    vi.stubGlobal("location", { origin });
    const map = new Map(Object.entries(items));
    vi.stubGlobal("window", {
      localStorage: {
        get length() {
          return map.size;
        },
        key: (index: number) => [...map.keys()][index] ?? null,
        getItem: (name: string) => map.get(name) ?? null,
        setItem: (name: string, value: string) => void map.set(name, value),
      },
    });
    return map;
  }

  it("reads and writes localStorage on the expected origin only", () => {
    storage(ORIGIN, { theme: "dark" });
    expect(readStorage(ORIGIN)).toEqual({
      origin: ORIGIN,
      localStorage: [{ name: "theme", value: "dark" }],
    });
    const map = storage(ORIGIN, {});
    expect(writeStorage(ORIGIN, [{ name: "token", value: "fake-0000" }])).toEqual({ written: 1 });
    expect(map.get("token")).toBe("fake-0000");
    const other = storage("https://other.test", { theme: "dark" });
    expect(readStorage(ORIGIN)).toEqual({ reason: "origin_not_allowed" });
    expect(writeStorage(ORIGIN, [{ name: "token", value: "x" }])).toEqual({
      reason: "origin_not_allowed",
    });
    expect(other.has("token")).toBe(false);
  });
});

describe("paint settle", () => {
  let changed: (() => void) | undefined;
  beforeEach(() => {
    changed = undefined;
    vi.stubGlobal(
      "MutationObserver",
      class {
        constructor(callback: () => void) {
          changed = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
  });

  it("resolves after two frames of a loaded page, and gives up on a page that never draws", async () => {
    vi.stubGlobal("document", { readyState: "complete" });
    vi.stubGlobal("requestAnimationFrame", (callback: () => void) => queueMicrotask(callback));
    await expect(settle(1_000)).resolves.toMatchObject({ painted: true, loaded: true });
    vi.stubGlobal("requestAnimationFrame", () => 0);
    await expect(settle(20)).resolves.toMatchObject({ painted: false, loaded: true });
  });

  it("waits until the DOM has stopped changing, and gives up on one that never stops", async () => {
    vi.stubGlobal("document", { readyState: "complete" });
    vi.stubGlobal("requestAnimationFrame", (callback: () => void) => queueMicrotask(callback));
    const started = performance.now();
    const ticking = setInterval(() => changed?.(), 10);
    setTimeout(() => clearInterval(ticking), 60);
    const quiet = await settle(1_000, 50);
    expect(quiet).toMatchObject({ painted: true });
    expect(performance.now() - started).toBeGreaterThanOrEqual(100);
    expect(quiet.quietMs).toBeGreaterThanOrEqual(50);
    const busy = setInterval(() => changed?.(), 5);
    const never = await settle(80, 50);
    clearInterval(busy);
    expect(never).toMatchObject({ painted: false });
    expect(never.quietMs).toBeLessThan(50);
  });
});
