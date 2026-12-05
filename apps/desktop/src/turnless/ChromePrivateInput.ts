// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- This native helper is called only by the isolated Electron main-process vault broker.
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";

export type ChromePrivateInputRefusal =
  | "accessibility_unavailable"
  | "site_configuration_invalid"
  | "chrome_window_unavailable"
  | "chrome_window_not_on_current_space"
  | "selected_chrome_profile_not_confirmed"
  | "origin_not_allowed"
  | "focused_field_not_supported"
  | "focus_changed"
  | "input_unavailable"
  | "page_key_not_found"
  | "page_key_ambiguous"
  | "page_text_unavailable";

export type ChromePrivateInputFailureCode = ChromePrivateInputRefusal
  | "private_input_helper_start_failed"
  | "private_input_helper_timeout"
  | "private_input_helper_exit_unexpected"
  | "private_input_helper_response_invalid"
  | "private_input_payload_invalid";

const failureCodes = new Set<ChromePrivateInputFailureCode>([
  "accessibility_unavailable", "site_configuration_invalid",
  "chrome_window_unavailable", "chrome_window_not_on_current_space", "selected_chrome_profile_not_confirmed", "origin_not_allowed",
  "focused_field_not_supported", "focus_changed", "input_unavailable",
  "page_key_not_found", "page_key_ambiguous", "page_text_unavailable",
  "private_input_helper_start_failed", "private_input_helper_timeout",
  "private_input_helper_exit_unexpected", "private_input_helper_response_invalid",
  "private_input_payload_invalid",
]);

/** Counts behind an origin refusal; the helper never returns a URL, host or page text. */
export const originCheckKeys = ["addressFound", "addressRead", "addressScheme", "webAreas", "pageUrls", "allowedPages", "addressMatches"] as const;
export type ChromeOriginCheck = Readonly<Record<(typeof originCheckKeys)[number], number>>;

/** Counts behind a profile-window refusal; the helper never returns a title, label or page detail. */
export const windowCheckKeys = ["windows", "numbersRead", "confirmedGiven", "numberMatches", "targetAvatar", "avatarWindows", "avatarRefused"] as const;
export type ChromeWindowCheck = Readonly<Record<(typeof windowCheckKeys)[number], number>>;
/** Counts behind a key-capture refusal; the helper never returns page text, a run or a fingerprint. */
export const keyCheckKeys = ["textNodes", "runs", "distinct", "known", "fresh", "focusedFresh"] as const;
export type ChromeKeyCheck = Readonly<Record<(typeof keyCheckKeys)[number], number>>;
export type ChromeRefusalCheck = ChromeOriginCheck | ChromeWindowCheck | ChromeKeyCheck;

function originCheck(value: unknown): ChromeOriginCheck | undefined {
  return refusalCounts(value, originCheckKeys) as ChromeOriginCheck | undefined;
}

function windowCheck(value: unknown): ChromeWindowCheck | undefined {
  return refusalCounts(value, windowCheckKeys) as ChromeWindowCheck | undefined;
}

function keyCheck(value: unknown): ChromeKeyCheck | undefined {
  return refusalCounts(value, keyCheckKeys, 99_999) as ChromeKeyCheck | undefined;
}

function refusalCounts(value: unknown, keys: readonly string[], maximum = 99): Readonly<Record<string, number>> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== keys.length) return undefined;
  const check: Record<string, number> = {};
  for (const key of keys) {
    const count = record[key];
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0 || count > maximum) return undefined;
    check[key] = count;
  }
  return check;
}

export const pageSwitchCodeKeys = ["manualSetError", "enhancedSetError", "manualRestoreError", "enhancedRestoreError"] as const;
/** Whether the helper turned a Chrome page switch on for this step, whether every switch it touched went back
 * off, and the AX error code (0 = success) of each set and restore it tried. */
export type ChromePageSwitch = { readonly set: 0 | 1; readonly restored: 0 | 1 }
  & { readonly [K in (typeof pageSwitchCodeKeys)[number]]?: number };

function pageSwitch(value: unknown): ChromePageSwitch | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { set, restored, ...codes } = value as Record<string, unknown>;
  if ((set !== 0 && set !== 1) || (restored !== 0 && restored !== 1)) return undefined;
  const report: Record<string, number> = { set, restored };
  for (const [key, code] of Object.entries(codes)) {
    if (!(pageSwitchCodeKeys as readonly string[]).includes(key) || !Number.isSafeInteger(code)
      || (code as number) > 0 || (code as number) < -99_999) return undefined;
    report[key] = code as number;
  }
  return report as ChromePageSwitch;
}

export class ChromePrivateInputFailure extends Error {
  readonly reasonCode: ChromePrivateInputFailureCode;
  readonly originCheck: ChromeOriginCheck | undefined;
  readonly windowCheck: ChromeWindowCheck | undefined;
  readonly pageSwitch: ChromePageSwitch | undefined;
  readonly keyCheck: ChromeKeyCheck | undefined;
  constructor(reasonCode: ChromePrivateInputFailureCode, check?: ChromeOriginCheck, windowCounts?: ChromeWindowCheck,
              switchReport?: ChromePageSwitch, keyCounts?: ChromeKeyCheck) {
    super(`Private Chrome input failed: ${reasonCode}.`);
    this.name = "ChromePrivateInputFailure";
    this.reasonCode = reasonCode;
    this.originCheck = check;
    this.windowCheck = windowCounts;
    this.pageSwitch = switchReport;
    this.keyCheck = keyCounts;
  }
}

export function isChromePrivateInputFailureCode(code: string | undefined): code is ChromePrivateInputFailureCode {
  return typeof code === "string" && failureCodes.has(code as ChromePrivateInputFailureCode);
}

const safeReasons = new Set<ChromePrivateInputRefusal>([
  "accessibility_unavailable", "site_configuration_invalid",
  "chrome_window_unavailable", "chrome_window_not_on_current_space", "selected_chrome_profile_not_confirmed", "origin_not_allowed",
  "focused_field_not_supported", "focus_changed", "input_unavailable",
  "page_key_not_found", "page_key_ambiguous", "page_text_unavailable",
]);
type HelperProcess = ChildProcessByStdio<Writable, Readable, null>;

function writeFrame(child: HelperProcess, bytes: Buffer): void {
  if (bytes.length < 1 || bytes.length > 1024 * 1024) throw new ChromePrivateInputFailure("private_input_payload_invalid");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length);
  child.stdin.write(header);
  child.stdin.write(bytes);
}

function responseLine(child: HelperProcess, timeoutMs = 10_000, maxLength = 2048): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let text = "";
    const timer = setTimeout(() => finish(new ChromePrivateInputFailure("private_input_helper_timeout")), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.off("error", onError);
      child.off("exit", onExit);
    };
    const finish = (error?: Error, value?: Record<string, unknown>) => {
      cleanup();
      if (error) reject(error);
      else resolve(value!);
    };
    const onData = (chunk: Buffer) => {
      text += chunk.toString("utf8");
      if (text.length > maxLength) return finish(new ChromePrivateInputFailure("private_input_helper_response_invalid"));
      const newline = text.indexOf("\n");
      if (newline < 0) return;
      try {
        const value: unknown = JSON.parse(text.slice(0, newline));
        if (typeof value === "object" && value !== null && !Array.isArray(value))
          finish(undefined, value as Record<string, unknown>);
        else finish(new ChromePrivateInputFailure("private_input_helper_response_invalid"));
      } catch { finish(new ChromePrivateInputFailure("private_input_helper_response_invalid")); }
    };
    const onError = () => finish(new ChromePrivateInputFailure("private_input_helper_start_failed"));
    const onExit = () => finish(new ChromePrivateInputFailure("private_input_helper_exit_unexpected"));
    child.stdout.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

/** Check the real Chrome window first, then reveal one vault value and stream it only over stdin. */
export async function typeChromePrivateValue(input: {
  readonly helperPath: string;
  readonly profileName: string;
  readonly allowedOrigin: string;
  /** The window number window-open confirmed; when given, the helper types only into that window. */
  readonly windowNumber?: number | undefined;
  readonly readValue: () => Promise<string>;
}): Promise<{ readonly typed: true; readonly pageSwitch?: ChromePageSwitch }> {
  let child: HelperProcess;
  try { child = spawn(input.helperPath, [], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true }); }
  catch { throw new ChromePrivateInputFailure("private_input_helper_start_failed"); }
  try {
    const config = Buffer.from(JSON.stringify({ profileName: input.profileName, allowedOrigins: [input.allowedOrigin],
      ...(input.windowNumber === undefined ? {} : { windowNumber: input.windowNumber }) }));
    writeFrame(child, config);
    const ready = await responseLine(child);
    if (ready.ok !== true) {
      const reason = typeof ready.reason === "string" && safeReasons.has(ready.reason as ChromePrivateInputRefusal)
        ? ready.reason as ChromePrivateInputRefusal : "input_unavailable";
      throw new ChromePrivateInputFailure(reason, reason === "origin_not_allowed" ? originCheck(ready.originCheck) : undefined,
        reason === "selected_chrome_profile_not_confirmed" ? windowCheck(ready.windowCheck) : undefined,
        pageSwitch(ready.pageSwitch));
    }

    const value = await input.readValue();
    const bytes = Buffer.from(value, "utf8");
    try {
      if (bytes.length === 0 || bytes.length > 1024 * 1024) throw new ChromePrivateInputFailure("private_input_payload_invalid");
      writeFrame(child, bytes);
    } finally { bytes.fill(0); }
    const result = await responseLine(child);
    if (result.ok !== true || result.typed !== true) {
      const reason = typeof result.reason === "string" && safeReasons.has(result.reason as ChromePrivateInputRefusal)
        ? result.reason as ChromePrivateInputRefusal : "input_unavailable";
      throw new ChromePrivateInputFailure(reason, undefined, undefined, pageSwitch(result.pageSwitch));
    }
    child.stdin.end();
    const switchReport = pageSwitch(result.pageSwitch);
    return switchReport ? { typed: true, pageSwitch: switchReport } : { typed: true };
  } finally {
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

export type ChromeWindowKind = "browser" | "dialog" | "other";
export interface ChromeProfileWindowCount {
  /** Windows on any Space, full screen included, showing the profile's avatar. */
  readonly count: number;
  /** All Chrome windows on any Space. */
  readonly windows: number;
  /** The window server's numbers for the avatar windows: plain integers, so a new window can be named exactly. */
  readonly windowNumbers: readonly number[];
  /** Each avatar window's tab count, in windowNumbers order; null when its tab strip couldn't be counted. */
  readonly tabCounts: readonly (number | null)[];
  /** Chrome's focused window, the one a launch just opened: a browser window, a dialog or another window. */
  readonly frontKind: ChromeWindowKind | null;
  /** That window's avatar label, the profile it shows. Nothing else in the toolbar or page is read. */
  readonly frontAvatar: string | null;
}

const windowKinds: ReadonlySet<unknown> = new Set(["browser", "dialog", "other", null]);
const windowTally = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 64;
const windowNumberList = (value: unknown): value is number[] => Array.isArray(value) && value.length <= 64 &&
  value.every(number => typeof number === "number" && Number.isInteger(number) && number > 0 && number <= 0xffff_ffff);
const tabCountList = (value: unknown, length: number): value is number[] => Array.isArray(value) && value.length === length &&
  value.every(tabs => typeof tabs === "number" && Number.isInteger(tabs) && tabs >= -1 && tabs <= 10_000);

/** How many Chrome windows, on any Space, show the profile's avatar; page content is never read. */
export async function countChromeProfileWindows(input: {
  readonly helperPath: string;
  readonly profileName: string;
}): Promise<ChromeProfileWindowCount> {
  let child: HelperProcess;
  try { child = spawn(input.helperPath, ["--profile-window-count"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true }); }
  catch { throw new ChromePrivateInputFailure("private_input_helper_start_failed"); }
  try {
    writeFrame(child, Buffer.from(JSON.stringify({ profileName: input.profileName })));
    const result = await responseLine(child);
    const { frontKind, frontAvatar, windowNumbers, tabCounts } = result;
    if (result.ok === true && windowTally(result.count) && windowTally(result.windows) && windowNumberList(windowNumbers) &&
        tabCountList(tabCounts, windowNumbers.length) && windowKinds.has(frontKind) && (frontAvatar === null || (typeof frontAvatar === "string" && frontAvatar.length <= 80)))
      return { count: result.count as number, windows: result.windows as number, windowNumbers,
        tabCounts: tabCounts.map(tabs => tabs < 0 ? null : tabs),
        frontKind: frontKind as ChromeWindowKind | null, frontAvatar: frontAvatar as string | null };
    throw new ChromePrivateInputFailure(typeof result.reason === "string" && safeReasons.has(result.reason as ChromePrivateInputRefusal)
      ? result.reason as ChromePrivateInputRefusal : "private_input_helper_response_invalid");
  } finally {
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

const fingerprintPattern = /^[0-9a-f]{64}$/;
const keyPattern = /^[A-Za-z0-9_-]{40,4096}$/;

/** Run one key-capture step in the helper against the confirmed window's allowed page. */
async function pageKeyStep(mode: "--key-baseline" | "--key-capture", input: {
  readonly helperPath: string;
  readonly profileName: string;
  readonly allowedOrigin: string;
  readonly windowNumber?: number | undefined;
  readonly baseline?: readonly string[];
}): Promise<{ readonly result: Record<string, unknown>; readonly pageSwitch?: ChromePageSwitch }> {
  let child: HelperProcess;
  try { child = spawn(input.helperPath, [mode], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true }); }
  catch { throw new ChromePrivateInputFailure("private_input_helper_start_failed"); }
  try {
    writeFrame(child, Buffer.from(JSON.stringify({ profileName: input.profileName, allowedOrigins: [input.allowedOrigin],
      ...(input.windowNumber === undefined ? {} : { windowNumber: input.windowNumber }),
      ...(input.baseline ? { baseline: input.baseline } : {}) })));
    // A busy page has thousands of accessibility nodes, so the walk gets more time than a type.
    const result = await responseLine(child, 30_000, 16 * 1024);
    const switchReport = pageSwitch(result.pageSwitch);
    if (result.ok !== true) {
      const reason = typeof result.reason === "string" && safeReasons.has(result.reason as ChromePrivateInputRefusal)
        ? result.reason as ChromePrivateInputRefusal : "input_unavailable";
      throw new ChromePrivateInputFailure(reason, reason === "origin_not_allowed" ? originCheck(result.originCheck) : undefined,
        reason === "selected_chrome_profile_not_confirmed" ? windowCheck(result.windowCheck) : undefined,
        switchReport, keyCheck(result.keyCheck));
    }
    return switchReport ? { result, pageSwitch: switchReport } : { result };
  } finally {
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

/** Before a key is revealed: fingerprints of the key-like text the allowed page already shows. No text is returned. */
export async function chromePageKeyBaseline(input: {
  readonly helperPath: string;
  readonly profileName: string;
  readonly allowedOrigin: string;
  readonly windowNumber?: number | undefined;
}): Promise<{ readonly baseline: readonly string[]; readonly pageSwitch?: ChromePageSwitch }> {
  const { result, pageSwitch: switchReport } = await pageKeyStep("--key-baseline", input);
  const baseline = result.baseline;
  if (!Array.isArray(baseline) || baseline.length > 64 || !baseline.every(value => typeof value === "string" && fingerprintPattern.test(value)))
    throw new ChromePrivateInputFailure("private_input_helper_response_invalid", undefined, undefined, switchReport);
  return switchReport ? { baseline, pageSwitch: switchReport } : { baseline };
}

/** After the reveal: the one key the allowed page shows that it did not show when armed. The caller stores it
 * and never returns or logs it. */
export async function captureChromePageKey(input: {
  readonly helperPath: string;
  readonly profileName: string;
  readonly allowedOrigin: string;
  readonly windowNumber?: number | undefined;
  readonly baseline: readonly string[];
}): Promise<{ readonly key: string; readonly pageSwitch?: ChromePageSwitch }> {
  const { result, pageSwitch: switchReport } = await pageKeyStep("--key-capture", input);
  if (typeof result.key !== "string" || !keyPattern.test(result.key))
    throw new ChromePrivateInputFailure("private_input_helper_response_invalid", undefined, undefined, switchReport);
  return switchReport ? { key: result.key, pageSwitch: switchReport } : { key: result.key };
}
