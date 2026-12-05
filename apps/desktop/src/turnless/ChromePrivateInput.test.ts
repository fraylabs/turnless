// @effect-diagnostics nodeBuiltinImport:off - Exercise the private helper framing and pure native selection policy.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import { afterEach, expect, it } from "vite-plus/test";
import { captureChromePageKey, chromePageKeyBaseline, ChromePrivateInputFailure, countChromeProfileWindows, typeChromePrivateValue } from "./ChromePrivateInput.ts";
import { privateChromeDiagnosticLine, privateChromeInputFailureReason, privateChromePageSwitchLine } from "./ActAsCustody.ts";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true }); });

async function helper(source: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turnless-private-input-"));
  dirs.push(dir);
  const file = path.join(dir, "helper");
  await fs.writeFile(file, `#!/usr/bin/env node\n${source}\n`, { mode: 0o700 });
  await fs.chmod(file, 0o700);
  return file;
}

it("streams a synthetic test value only after the native preflight handshake", async () => {
  const file = await helper(`
let input = Buffer.alloc(0);
process.stdin.on('data', chunk => { input = Buffer.concat([input, chunk]); while (input.length >= 4) { const n = input.readUInt32BE(0); if (input.length < n + 4) break; const frame = input.subarray(4, n + 4); input = input.subarray(n + 4); if (!globalThis.ready) { globalThis.ready = true; process.stdout.write('{"ok":true}\\n'); } else { if (!frame.equals(Buffer.from('SYNTHETIC-ONLY'))) process.exitCode = 2; process.stdout.write('{"ok":true,"typed":true}\\n'); } } });
`);
  let read = false;
  await expect(typeChromePrivateValue({ helperPath: file, profileName: "Agent Profile", allowedOrigin: "https://example.invalid",
    readValue: async () => { read = true; return "SYNTHETIC-ONLY"; } })).resolves.toEqual({ typed: true });
  expect(read).toBe(true);
});

it("does not read the vault value when preflight refuses", async () => {
  const file = await helper(`process.stdout.write('{"ok":false,"reason":"selected_chrome_profile_not_confirmed"}\\n');`);
  let read = false;
  let failure: unknown;
  try {
    await typeChromePrivateValue({ helperPath: file, profileName: "Agent Profile", allowedOrigin: "https://example.invalid",
      readValue: async () => { read = true; return "SYNTHETIC-ONLY"; } });
  } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(ChromePrivateInputFailure);
  expect((failure as ChromePrivateInputFailure).reasonCode).toBe("selected_chrome_profile_not_confirmed");
  expect(privateChromeInputFailureReason(failure)).toEqual({
    reasonCategory: "upstream_unavailable", reasonCode: "selected_chrome_profile_not_confirmed",
  });
  expect(privateChromeInputFailureReason(new Error("sensitive detail must not escape"))).toBeUndefined();
  expect(read).toBe(false);
});

it("fails closed before reading the vault for every helper preflight refusal", async () => {
  const refusalCodes = [
    "accessibility_unavailable", "site_configuration_invalid", "chrome_window_unavailable", "chrome_window_not_on_current_space",
    "selected_chrome_profile_not_confirmed", "origin_not_allowed", "focused_field_not_supported",
    "focus_changed",
  ] as const;
  for (const reason of refusalCodes) {
    const file = await helper(`process.stdout.write(${JSON.stringify(JSON.stringify({ ok: false, reason }) + "\n")});`);
    let read = false;
    const failure = await typeChromePrivateValue({ helperPath: file, profileName: "Agent Profile", allowedOrigin: "https://example.invalid",
      readValue: async () => { read = true; return "SYNTHETIC-ONLY"; } }).catch(error => error);
    expect(failure).toBeInstanceOf(ChromePrivateInputFailure);
    expect((failure as ChromePrivateInputFailure).reasonCode).toBe(reason);
    expect(read).toBe(false);
  }
});

it("carries only well-formed origin counts from an origin refusal into the diagnostic line", async () => {
  const counts = { addressFound: 1, addressRead: 1, addressScheme: 0, webAreas: 2, pageUrls: 1, allowedPages: 1, addressMatches: 0 };
  const file = await helper(`process.stdout.write(${JSON.stringify(JSON.stringify({ ok: false, reason: "origin_not_allowed", originCheck: counts }) + "\n")});`);
  const failure = await typeChromePrivateValue({ helperPath: file, profileName: "Agent Profile", allowedOrigin: "https://example.invalid",
    readValue: async () => "SYNTHETIC-ONLY" }).catch(error => error) as ChromePrivateInputFailure;
  expect(failure.originCheck).toEqual(counts);
  expect(privateChromeDiagnosticLine("type", "origin_not_allowed", failure.originCheck)).toBe(
    "[Turnless] private Chrome secret type failed at origin_not_allowed " +
    "(addressFound=1 addressRead=1 addressScheme=0 webAreas=2 pageUrls=1 allowedPages=1 addressMatches=0)");
  for (const originCheck of [{ ...counts, host: 1 }, { ...counts, webAreas: "dash.cloudflare.com" }, { ...counts, pageUrls: 100 }]) {
    const bad = await helper(`process.stdout.write(${JSON.stringify(JSON.stringify({ ok: false, reason: "origin_not_allowed", originCheck }) + "\n")});`);
    const refused = await typeChromePrivateValue({ helperPath: bad, profileName: "Agent Profile", allowedOrigin: "https://example.invalid",
      readValue: async () => "SYNTHETIC-ONLY" }).catch(error => error) as ChromePrivateInputFailure;
    expect(refused.reasonCode).toBe("origin_not_allowed");
    expect(refused.originCheck).toBeUndefined();
  }
});

it("sends the confirmed window number and carries only well-formed window counts from a profile refusal", async () => {
  const counts = { windows: 3, numbersRead: 3, confirmedGiven: 1, numberMatches: 0, targetAvatar: 0, avatarWindows: 2, avatarRefused: 0 };
  const refusal = JSON.stringify({ ok: false, reason: "selected_chrome_profile_not_confirmed", windowCheck: counts });
  const file = await helper(`
let input = Buffer.alloc(0);
process.stdin.on('data', chunk => { input = Buffer.concat([input, chunk]); if (input.length < 4) return; const n = input.readUInt32BE(0); if (input.length < n + 4) return;
  const config = JSON.parse(input.subarray(4, n + 4).toString());
  process.stdout.write(config.windowNumber === 4242 ? ${JSON.stringify(refusal + "\n")} : '{"ok":false,"reason":"site_configuration_invalid"}\\n'); });
`);
  let read = false;
  const failure = await typeChromePrivateValue({ helperPath: file, profileName: "Agent Profile", allowedOrigin: "https://example.invalid",
    windowNumber: 4242, readValue: async () => { read = true; return "SYNTHETIC-ONLY"; } }).catch(error => error) as ChromePrivateInputFailure;
  expect(read).toBe(false);
  expect(failure.reasonCode).toBe("selected_chrome_profile_not_confirmed");
  expect(failure.windowCheck).toEqual(counts);
  expect(privateChromeDiagnosticLine("type", "selected_chrome_profile_not_confirmed", failure.windowCheck)).toBe(
    "[Turnless] private Chrome secret type failed at selected_chrome_profile_not_confirmed " +
    "(windows=3 numbersRead=3 confirmedGiven=1 numberMatches=0 targetAvatar=0 avatarWindows=2 avatarRefused=0)");
  for (const windowCheck of [{ ...counts, title: 1 }, { ...counts, windows: "Cloudflare" }, { ...counts, windows: 100 }]) {
    const bad = await helper(`process.stdout.write(${JSON.stringify(JSON.stringify({ ok: false, reason: "selected_chrome_profile_not_confirmed", windowCheck }) + "\n")});`);
    const refused = await typeChromePrivateValue({ helperPath: bad, profileName: "Agent Profile", allowedOrigin: "https://example.invalid",
      readValue: async () => "SYNTHETIC-ONLY" }).catch(error => error) as ChromePrivateInputFailure;
    expect(refused.reasonCode).toBe("selected_chrome_profile_not_confirmed");
    expect(refused.windowCheck).toBeUndefined();
  }
});

it("carries whether Chrome's page switch was turned back off, on success and on refusal", async () => {
  const typedWith = (final: unknown) => helper(`
let input = Buffer.alloc(0);
process.stdin.on('data', chunk => { input = Buffer.concat([input, chunk]); if (!globalThis.ready && input.length >= 4) { const n = input.readUInt32BE(0); if (input.length >= n + 4) { globalThis.ready = true; input = input.subarray(n + 4); process.stdout.write('{"ok":true}\\n'); } } else if (globalThis.ready) process.stdout.write(${JSON.stringify(JSON.stringify(final) + "\n")}); });
`);
  const run = (file: string) => typeChromePrivateValue({ helperPath: file, profileName: "Agent Profile",
    allowedOrigin: "https://example.invalid", windowNumber: 4242, readValue: async () => "SYNTHETIC-ONLY" });
  await expect(run(await typedWith({ ok: true, typed: true, pageSwitch: { set: 1, restored: 1 } })))
    .resolves.toEqual({ typed: true, pageSwitch: { set: 1, restored: 1 } });
  await expect(run(await typedWith({ ok: true, typed: true }))).resolves.toEqual({ typed: true });
  await expect(run(await typedWith({ ok: true, typed: true, pageSwitch: { set: 1, restored: 2 } }))).resolves.toEqual({ typed: true });
  const failed = await run(await typedWith({ ok: false, reason: "focus_changed", pageSwitch: { set: 1, restored: 0 } }))
    .catch(error => error) as ChromePrivateInputFailure;
  expect(failed.reasonCode).toBe("focus_changed");
  expect(failed.pageSwitch).toEqual({ set: 1, restored: 0 });
  const refusal = { ok: false, reason: "origin_not_allowed", pageSwitch: { set: 1, restored: 1 },
    originCheck: { addressFound: 1, addressRead: 1, addressScheme: 0, webAreas: 0, pageUrls: 0, allowedPages: 0, addressMatches: 0 } };
  const refused = await run(await helper(`process.stdout.write(${JSON.stringify(JSON.stringify(refusal) + "\n")});`))
    .catch(error => error) as ChromePrivateInputFailure;
  expect(refused.reasonCode).toBe("origin_not_allowed");
  expect(refused.pageSwitch).toEqual({ set: 1, restored: 1 });
  expect(privateChromePageSwitchLine({ set: 1, restored: 1 }))
    .toBe("[Turnless] private Chrome page switch for type: set=1 restored=1");
  // Each set and restore carries its AX error code; anything else in the report is dropped.
  const coded = { set: 1, restored: 0, manualSetError: -25205, enhancedSetError: 0, manualRestoreError: -25205, enhancedRestoreError: 0 };
  await expect(run(await typedWith({ ok: true, typed: true, pageSwitch: coded })))
    .resolves.toEqual({ typed: true, pageSwitch: coded });
  await expect(run(await typedWith({ ok: true, typed: true, pageSwitch: { ...coded, title: 1 } }))).resolves.toEqual({ typed: true });
  await expect(run(await typedWith({ ok: true, typed: true, pageSwitch: { ...coded, manualSetError: 5 } }))).resolves.toEqual({ typed: true });
  expect(privateChromePageSwitchLine(coded as never)).toBe("[Turnless] private Chrome page switch for type: set=1 restored=0 "
    + "manualSetError=-25205 enhancedSetError=0 manualRestoreError=-25205 enhancedRestoreError=0");
});

it("reports target changes and native event failures after preflight without exposing the value", async () => {
  for (const reason of ["focus_changed", "input_unavailable"] as const) {
    const file = await helper(`
let input = Buffer.alloc(0);
process.stdin.on('data', chunk => { input = Buffer.concat([input, chunk]); if (!globalThis.ready && input.length >= 4) { const n = input.readUInt32BE(0); if (input.length >= n + 4) { globalThis.ready = true; input = input.subarray(n + 4); process.stdout.write('{"ok":true}\\n'); } } else if (globalThis.ready) process.stdout.write(${JSON.stringify(JSON.stringify({ ok: false, reason }) + "\n")}); });
`);
    let read = false;
    const failure = await typeChromePrivateValue({ helperPath: file, profileName: "Agent Profile", allowedOrigin: "https://example.invalid",
      readValue: async () => { read = true; return "SYNTHETIC-ONLY"; } }).catch(error => error);
    expect(failure).toBeInstanceOf(ChromePrivateInputFailure);
    expect((failure as ChromePrivateInputFailure).reasonCode).toBe(reason);
    expect(read).toBe(true);
  }
});

it("assigns fixed reason codes to helper startup and exit failures", async () => {
  const missing = path.join(os.tmpdir(), "turnless-missing-private-input-helper");
  const startFailure = await typeChromePrivateValue({ helperPath: missing, profileName: "Agent Profile", allowedOrigin: "https://example.invalid",
    readValue: async () => "SYNTHETIC-ONLY" }).catch(error => error);
  expect(startFailure).toBeInstanceOf(ChromePrivateInputFailure);
  expect((startFailure as ChromePrivateInputFailure).reasonCode).toBe("private_input_helper_start_failed");

  const exiting = await helper(`process.exit(0);`);
  const exitFailure = await typeChromePrivateValue({ helperPath: exiting, profileName: "Agent Profile", allowedOrigin: "https://example.invalid",
    readValue: async () => "SYNTHETIC-ONLY" }).catch(error => error);
  expect(exitFailure).toBeInstanceOf(ChromePrivateInputFailure);
  expect((exitFailure as ChromePrivateInputFailure).reasonCode).toBe("private_input_helper_exit_unexpected");
});

it("formats only fixed type-stage diagnostic codes", () => {
  expect(privateChromeDiagnosticLine("type", "accessibility_unavailable"))
    .toBe("[Turnless] private Chrome secret type failed at accessibility_unavailable");
  expect(privateChromeDiagnosticLine("type", "private_input_helper_timeout"))
    .toBe("[Turnless] private Chrome secret type failed at private_input_helper_timeout");
});

it("targets only the confirmed Agent Profile Chrome process and fails closed on stale focus", async () => {
  const sourcePath = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "../../../../native/macos/chrome-private-input/main.swift");
  const source = await fs.readFile(sourcePath, "utf8");
  const policyPath = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "../../../../native/macos/chrome-private-input/ChromePrivateInputPolicy.swift");
  const policySource = await fs.readFile(policyPath, "utf8");
  expect(source).toContain("AXIsProcessTrusted()");
  expect(source).not.toContain("AXIsProcessTrustedWithOptions");
  expect(source).toContain('NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.Chrome")');
  expect(source).toContain('app.bundleIdentifier == "com.google.Chrome"');
  expect(source).not.toContain("frontmostApplication");
  expect(source).not.toContain(".activate(");
  expect(source).toContain("request.profileName");
  expect(source).toContain("profileAvatarMatchCount");
  expect(source).toContain("kAXWindowsAttribute");
  expect(source).toContain("descendants(window, pruneWebContent: true)");
  expect(source).toContain("guard let nodes = descendants(window, pruneWebContent: true) else { continue }");
  expect(source).toContain("kAXFocusedAttribute");
  expect(source).toContain('== "AXWebArea"');
  expect(source).toContain("ChromePrivateInputPolicy.originPageIndex(");
  expect(source).toContain("descendants(webAreas[pageIndex])");
  expect(source).toContain("sameTarget(beforeSetTarget, target)");
  expect(source).toContain("AXUIElementSetAttributeValue(");
  expect(source).toContain("ChromePrivateInputPolicy.mutationFailure(");
  expect(source).not.toContain("postToPid");
  expect(source).not.toContain("CGEventPost(");
  expect(source).not.toContain("NSPasteboard");

  const set = source.indexOf("AXUIElementSetAttributeValue(");
  const postSetRecheck = source.indexOf("let (afterSetTarget, _, _) = inspect(request)", set);
  expect(set).toBeGreaterThanOrEqual(0);
  expect(postSetRecheck).toBeGreaterThan(set);
  expect(policySource).toContain('role == "AXSecureTextField"');
});

it("unit tests native profile/window selection, stale-target and setter failures", async () => {
  if (process.platform !== "darwin") return;
  const nativeDir = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "../../../../native/macos/chrome-private-input");
  const policy = path.join(nativeDir, "ChromePrivateInputPolicy.swift");
  const testMain = path.join(nativeDir, "tests/main.swift");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turnless-private-input-policy-"));
  dirs.push(dir);
  const binary = path.join(dir, "chrome-private-input-policy-tests");
  execFileSync("swiftc", ["-warnings-as-errors", policy, testMain, "-o", binary], { stdio: "pipe" });
  execFileSync(binary, [], { stdio: "pipe" });
});

it("counts a profile's avatar windows in the helper's count mode and refuses anything else", async () => {
  const file = await helper(`
let input = Buffer.alloc(0);
process.stdin.on('data', chunk => { input = Buffer.concat([input, chunk]); if (input.length < 4) return; const n = input.readUInt32BE(0); if (input.length < n + 4) return;
  const config = JSON.parse(input.subarray(4, n + 4).toString());
  const ok = process.argv[2] === '--profile-window-count' && Object.keys(config).join() === 'profileName' && config.profileName === 'Agent Profile';
  process.stdout.write(ok ? '{"ok":true,"count":2,"windows":3,"windowNumbers":[5,9],"tabCounts":[12,-1],"frontKind":"browser","frontAvatar":"Agent Profile"}\\n' : '{"ok":false,"reason":"site_configuration_invalid"}\\n'); });
`);
  await expect(countChromeProfileWindows({ helperPath: file, profileName: "Agent Profile" }))
    .resolves.toEqual({ count: 2, windows: 3, windowNumbers: [5, 9], tabCounts: [12, null], frontKind: "browser", frontAvatar: "Agent Profile" });
  await expect(countChromeProfileWindows({ helperPath: file, profileName: "Someone else" }))
    .rejects.toMatchObject({ reasonCode: "site_configuration_invalid" });
  const bad = await helper(`process.stdout.write('{"ok":true,"count":-1,"windows":1,"windowNumbers":[],"tabCounts":[],"frontKind":null,"frontAvatar":null}\\n');`);
  await expect(countChromeProfileWindows({ helperPath: bad, profileName: "Agent Profile" }))
    .rejects.toMatchObject({ reasonCode: "private_input_helper_response_invalid" });
  const badLabel = await helper(`process.stdout.write('{"ok":true,"count":0,"windows":1,"windowNumbers":[],"tabCounts":[],"frontKind":"browser","frontAvatar":"${"x".repeat(81)}"}\\n');`);
  await expect(countChromeProfileWindows({ helperPath: badLabel, profileName: "Agent Profile" }))
    .rejects.toMatchObject({ reasonCode: "private_input_helper_response_invalid" });
  const badNumber = await helper(`process.stdout.write('{"ok":true,"count":1,"windows":1,"windowNumbers":["Acme"],"tabCounts":[1],"frontKind":null,"frontAvatar":null}\\n');`);
  await expect(countChromeProfileWindows({ helperPath: badNumber, profileName: "Agent Profile" }))
    .rejects.toMatchObject({ reasonCode: "private_input_helper_response_invalid" });
  // Tab counts must pair with the window numbers: a missing or mismatched list is refused.
  const noTabs = await helper(`process.stdout.write('{"ok":true,"count":1,"windows":1,"windowNumbers":[5],"frontKind":null,"frontAvatar":null}\\n');`);
  await expect(countChromeProfileWindows({ helperPath: noTabs, profileName: "Agent Profile" }))
    .rejects.toMatchObject({ reasonCode: "private_input_helper_response_invalid" });
  const shortTabs = await helper(`process.stdout.write('{"ok":true,"count":2,"windows":2,"windowNumbers":[5,9],"tabCounts":[3],"frontKind":null,"frontAvatar":null}\\n');`);
  await expect(countChromeProfileWindows({ helperPath: shortTabs, profileName: "Agent Profile" }))
    .rejects.toMatchObject({ reasonCode: "private_input_helper_response_invalid" });
  // The helper returns only the avatar label; an older toolbar dump is refused rather than passed on.
  const oldDump = await helper(`process.stdout.write('{"ok":true,"count":0,"windows":1,"frontToolbar":[]}\\n');`);
  await expect(countChromeProfileWindows({ helperPath: oldDump, profileName: "Agent Profile" }))
    .rejects.toMatchObject({ reasonCode: "private_input_helper_response_invalid" });
});

it("arms with page key fingerprints and captures one key-shaped value in the helper's key modes", async () => {
  // The fake helper answers by mode and echoes nothing from its config but the mode it ran in.
  const file = await helper(`
const mode = process.argv[2];
let input = Buffer.alloc(0);
process.stdin.on('data', chunk => { input = Buffer.concat([input, chunk]); if (input.length < 4) return; const n = input.readUInt32BE(0); if (input.length < n + 4) return;
  const config = JSON.parse(input.subarray(4, n + 4).toString());
  if (mode === '--key-baseline') process.stdout.write(JSON.stringify({ ok: true, baseline: ['a'.repeat(64)], pageSwitch: { set: 1, restored: 1 } }) + '\\n');
  else if (mode === '--key-capture' && config.baseline?.[0] === 'a'.repeat(64) && config.windowNumber === 7) process.stdout.write(JSON.stringify({ ok: true, key: 'S'.repeat(48) }) + '\\n');
  else process.stdout.write('{"ok":false,"reason":"page_key_not_found","keyCheck":{"textNodes":1200,"runs":2,"distinct":1,"known":1,"fresh":0,"focusedFresh":0}}\\n');
});
`);
  const target = { helperPath: file, profileName: "Agent Profile", allowedOrigin: "https://example.invalid", windowNumber: 7 };
  await expect(chromePageKeyBaseline(target)).resolves.toEqual({ baseline: ["a".repeat(64)], pageSwitch: { set: 1, restored: 1 } });
  await expect(captureChromePageKey({ ...target, baseline: ["a".repeat(64)] })).resolves.toEqual({ key: "S".repeat(48) });
  let failure: unknown;
  try { await captureChromePageKey({ ...target, baseline: [] }); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(ChromePrivateInputFailure);
  expect((failure as ChromePrivateInputFailure).reasonCode).toBe("page_key_not_found");
  expect((failure as ChromePrivateInputFailure).keyCheck).toEqual({ textNodes: 1200, runs: 2, distinct: 1, known: 1, fresh: 0, focusedFresh: 0 });
  expect(privateChromeDiagnosticLine("key-capture", "page_key_not_found", (failure as ChromePrivateInputFailure).keyCheck))
    .toBe("[Turnless] private Chrome secret key-capture failed at page_key_not_found (textNodes=1200 runs=2 distinct=1 known=1 fresh=0 focusedFresh=0)");
  expect(privateChromePageSwitchLine({ set: 1, restored: 1 }, "key-arm"))
    .toBe("[Turnless] private Chrome page switch for key-arm: set=1 restored=1");
});

it("refuses a helper key that is not key-shaped or a malformed baseline", async () => {
  const bad = await helper(`process.stdout.write(JSON.stringify(process.argv[2] === '--key-capture' ? { ok: true, key: 'two words that are long enough to pass a length check' } : { ok: true, baseline: ['not-a-fingerprint'] }) + '\\n');`);
  const target = { helperPath: bad, profileName: "Agent Profile", allowedOrigin: "https://example.invalid" };
  await expect(captureChromePageKey({ ...target, baseline: [] })).rejects.toMatchObject({ reasonCode: "private_input_helper_response_invalid" });
  await expect(chromePageKeyBaseline(target)).rejects.toMatchObject({ reasonCode: "private_input_helper_response_invalid" });
});
