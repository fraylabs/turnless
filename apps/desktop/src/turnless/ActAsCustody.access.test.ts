// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- Synthetic loopback broker on Boat; no native helper, browser or vault request.
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createHmac } from "node:crypto";
import { expect, it, vi } from "vite-plus/test";

vi.mock("electron", () => ({
  app: { isPackaged: false },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    decryptStringAsync: async (value: Buffer) => ({
      result: value.toString("utf8"),
      shouldReEncrypt: false,
    }),
    encryptStringAsync: async (value: string) => Buffer.from(value),
  },
  shell: {
    openExternal: async () => {
      throw new Error("No external browser in this fixture");
    },
  },
}));
vi.mock("../electron/LocalSecretStorage.ts", () => ({
  createLocalSecretStorage: () => ({
    encrypt: (s: string) => Buffer.from(s),
    decrypt: (s: Buffer) => s.toString("utf8"),
  }),
  isLocalSecret: () => false,
}));
vi.mock("./ActAsOneClick.ts", () => ({
  createActAsOneClick: () => ({ close: () => {} }),
  setActAsOneClickHost: () => {},
}));
const agentProfile = { directory: "Profile 3", name: "Automation QA" } as const;
const profile = vi.hoisted(() => ({
  resolution: { directory: "Profile 3", name: "Automation QA" } as { directory: string; name: string; avatarLabel?: string } | { refusal: string },
}));
vi.mock("../settings/AgentBrowserProfile.ts", () => ({
  resolveAgentProfileDirectory: vi.fn(async () => profile.resolution),
  openAgentProfileWindow: vi.fn(async () => true),
}));
vi.mock("./ChromePrivateInput.ts", async (original) => ({
  ...(await original<typeof import("./ChromePrivateInput.ts")>()),
  typeChromePrivateValue: vi.fn(async () => ({ typed: true })),
  countChromeProfileWindows: vi.fn(async () => ({ count: 0, windows: 0, windowNumbers: [], tabCounts: [], frontKind: null, frontAvatar: null })),
  chromePageKeyBaseline: vi.fn(async () => ({ baseline: ["a".repeat(64)] })),
  captureChromePageKey: vi.fn(async () => ({ key: "K".repeat(40) })),
}));
import { startActAsCustody } from "./ActAsCustody.ts";
import { openAgentProfileWindow } from "../settings/AgentBrowserProfile.ts";
import { captureChromePageKey, chromePageKeyBaseline, ChromePrivateInputFailure, countChromeProfileWindows, typeChromePrivateValue } from "./ChromePrivateInput.ts";

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "custody-access-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  profile.resolution = agentProfile;
  let closeHost = async () => {};
  const close = async () => {
    await closeHost();
    vi.unstubAllGlobals();
    Object.defineProperty(process, "platform", platform);
    await fs.rm(root, { recursive: true, force: true });
  };
  try {
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    const encrypted = path.join(root, "actas-custody/management.enc");
    await fs.mkdir(path.dirname(encrypted));
    await fs.writeFile(
      encrypted,
      JSON.stringify({
        version: 1,
        management: {
          apiUrl: "https://synthetic.invalid",
          token: "DUMMY_ONLY_NO_SECRET_fixture",
          label: "fixture",
          ownerId: "fixture-workspace",
        },
        connectionNames: {},
        runners: {},
      }),
    );
    await fs.writeFile(
      path.join(root, "computer-use.json"),
      JSON.stringify({
        sites: {
          fixture: {
            runsOn: "mac",
            allowedOrigins: ["https://synthetic.invalid"],
            startUrl: "https://synthetic.invalid/login",
            vaultPaths: { password: "/fixture/private/password" },
          },
          "throwaway-fixture": {
            allowedOrigins: ["https://synthetic.invalid"],
            startUrl: "https://synthetic.invalid/login",
            vaultPaths: { password: "/fixture/private/password" },
          },
          "browser-fixture": {
            runsOn: "turnless-browser",
            allowedOrigins: ["https://synthetic.invalid"],
            startUrl: "https://synthetic.invalid/login",
            vaultPaths: { password: "/fixture/private/password" },
          },
        },
      }),
    );
    const actualFetch = globalThis.fetch;
    const fetchOnlyFixture = async (url: string, init?: RequestInit) => {
      if (new URL(url).hostname !== "127.0.0.1")
        throw new Error("No upstream request in this fixture");
      return actualFetch(url, init);
    };
    vi.stubGlobal("fetch", fetchOnlyFixture);
    const host = await startActAsCustody(root);
    closeHost = host.close;
    const request = async (seat: string, body: Record<string, unknown>) => {
      const signature = createHmac("sha256", host.bootstrap.token)
        .update("actas-vault-seat:" + seat)
        .digest("base64url");
      const response = await fetchOnlyFixture(host.bootstrap.vaultUrl, {
        method: "POST",
        headers: {
          authorization: "Bearer " + seat + "." + signature,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      return {
        status: response.status,
        body: (await response.json()) as {
          result?: { handle?: string; typed?: boolean };
          reasonCategory?: string;
          reasonCode?: string;
        },
      };
    };
    const created = await request("fixture-owner", {
      operation: "chrome-secret-create",
      siteId: "fixture",
      kind: "password",
      observedOrigin: "https://synthetic.invalid",
    });
    expect(created.status).toBe(200);
    const handle = created.body.result?.handle;
    expect(typeof handle).toBe("string");
    vi.mocked(typeChromePrivateValue).mockClear();
    return { request, handle, encrypted, close };
  } catch (error) {
    await close();
    throw error;
  }
}

it("a refused foreign-seat handle use leaves the owner's one-use lease intact", async () => {
  const f = await fixture();
  try {
    const before = await fs.readFile(f.encrypted);
    const denied = await f.request("fixture-other", {
      operation: "chrome-secret-type",
      handle: f.handle,
    });
    expect(denied.status).toBe(403);
    expect(typeChromePrivateValue).not.toHaveBeenCalled();
    expect(await fs.readFile(f.encrypted)).toEqual(before);
    const owner = await f.request("fixture-owner", {
      operation: "chrome-secret-type",
      handle: f.handle,
    });
    expect(owner).toEqual({ status: 200, body: { result: { typed: true } } });
    expect(typeChromePrivateValue).toHaveBeenCalledTimes(1);
    const used = await f.request("fixture-owner", {
      operation: "chrome-secret-type",
      handle: f.handle,
    });
    expect(used.status).toBe(403);
    expect(typeChromePrivateValue).toHaveBeenCalledTimes(1);
  } finally {
    await f.close();
  }
});

it("a valid handle owned by another seat returns a grant refusal", async () => {
  const f = await fixture();
  try {
    const denied = await f.request("fixture-other", {
      operation: "chrome-secret-type",
      handle: f.handle,
    });
    expect(denied).toMatchObject({
      status: 403,
      body: { reasonCategory: "host_grant", reasonCode: "private_handle_wrong_seat" },
    });
    expect(typeChromePrivateValue).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("a Automation QA profile refusal before private input leaves the owner's handle intact", async () => {
  const f = await fixture();
  try {
    profile.resolution = { refusal: "chrome_profile_unavailable" };
    const denied = await f.request("fixture-owner", {
      operation: "chrome-secret-type",
      handle: f.handle,
    });
    expect(denied).toMatchObject({
      status: 403,
      body: { reasonCategory: "upstream_unavailable", reasonCode: "chrome_profile_unavailable" },
    });
    expect(typeChromePrivateValue).not.toHaveBeenCalled();
    profile.resolution = agentProfile;
    const allowed = await f.request("fixture-owner", {
      operation: "chrome-secret-type",
      handle: f.handle,
    });
    expect(allowed).toEqual({ status: 200, body: { result: { typed: true } } });
    expect(vi.mocked(typeChromePrivateValue).mock.calls[0]?.[0]).toMatchObject({ profileName: "Automation QA" });
  } finally {
    await f.close();
  }
});

it("matches the saved avatar label when Chrome's avatar shows the signed-in account, not the profile name", async () => {
  const f = await fixture();
  const count = vi.mocked(countChromeProfileWindows);
  try {
    profile.resolution = { directory: "Profile 15", name: "Automation QA", avatarLabel: "Work Account" };
    const avatar = { frontKind: "browser", frontAvatar: "Work Account" } as const;
    count.mockClear().mockResolvedValueOnce({ count: 2, windows: 2, windowNumbers: [7, 4242], tabCounts: [3, 5], ...avatar })
      .mockResolvedValueOnce({ count: 2, windows: 2, windowNumbers: [7, 4242], tabCounts: [3, 6], ...avatar });
    expect(await f.request("fixture-owner", { operation: "chrome-window-open", siteId: "fixture" }))
      .toMatchObject({ status: 200, body: { result: { opened: true, profileConfirmed: true } } });
    expect(count.mock.calls.map(call => call[0].profileName)).toEqual(["Work Account", "Work Account"]);
    vi.mocked(openAgentProfileWindow).mockClear();
    expect(await f.request("fixture-owner", { operation: "chrome-secret-type", handle: f.handle }))
      .toEqual({ status: 200, body: { result: { typed: true } } });
    // The type goes only into the exact window this seat's window-open confirmed.
    expect(vi.mocked(typeChromePrivateValue).mock.calls.at(-1)?.[0]).toMatchObject({ profileName: "Work Account", windowNumber: 4242 });
    // Chrome's page switch report goes to the log only; the seat sees just that it typed.
    vi.mocked(typeChromePrivateValue).mockResolvedValueOnce({ typed: true, pageSwitch: { set: 1, restored: 1 } });
    const handle = await f.request("fixture-owner", { operation: "chrome-secret-create", siteId: "fixture",
      kind: "password", observedOrigin: "https://synthetic.invalid" }) as { body: { result: { handle: string } } };
    expect(await f.request("fixture-owner", { operation: "chrome-secret-type", handle: handle.body.result.handle }))
      .toEqual({ status: 200, body: { result: { typed: true } } });
  } finally {
    await f.close();
  }
});

it("rechecks the seat's confirmed window against the live profile avatar", async () => {
  const f = await fixture();
  const count = vi.mocked(countChromeProfileWindows);
  const front = { frontKind: "browser", frontAvatar: "Automation QA" } as const;
  try {
    expect(await f.request("fixture-owner", { operation: "chrome-desktop-window" }))
      .toEqual({ status: 200, body: { result: { windowId: null } } });
    count.mockReset().mockResolvedValueOnce({ count: 2, windows: 2, windowNumbers: [7, 4242], tabCounts: [1, 1], ...front })
      .mockResolvedValue({ count: 2, windows: 2, windowNumbers: [7, 4242], tabCounts: [1, 2], ...front });
    expect(await f.request("fixture-owner", { operation: "chrome-window-open", siteId: "fixture" }))
      .toMatchObject({ status: 200, body: { result: { profileConfirmed: true } } });
    expect(await f.request("fixture-owner", { operation: "chrome-desktop-window" }))
      .toEqual({ status: 200, body: { result: { windowId: "w-4242" } } });
    expect(await f.request("fixture-other", { operation: "chrome-desktop-window" }))
      .toEqual({ status: 200, body: { result: { windowId: null } } });
    count.mockResolvedValue({ count: 1, windows: 2, windowNumbers: [999], tabCounts: [1], ...front });
    expect(await f.request("fixture-owner", { operation: "chrome-desktop-window" }))
      .toEqual({ status: 200, body: { result: { windowId: null } } });
    count.mockResolvedValue({ count: 1, windows: 2, windowNumbers: [4242], tabCounts: [2], ...front });
    expect(await f.request("fixture-owner", { operation: "chrome-desktop-window" }))
      .toEqual({ status: 200, body: { result: { windowId: null } } });
  } finally {
    vi.mocked(openAgentProfileWindow).mockClear();
    await f.close();
  }
});

it("refuses Chrome window and handle requests for a site that runs on a throwaway desktop", async () => {
  const f = await fixture();
  try {
    const refused = { status: 403, body: { reasonCategory: "host_grant", reasonCode: "site_runs_on_throwaway" } };
    expect(await f.request("fixture-owner", { operation: "chrome-secret-create", siteId: "throwaway-fixture",
      kind: "password", observedOrigin: "https://synthetic.invalid" })).toMatchObject(refused);
    expect(await f.request("fixture-owner", { operation: "chrome-window-open", siteId: "throwaway-fixture" }))
      .toMatchObject(refused);
    const browserOnly = { status: 403, body: { reasonCategory: "host_grant", reasonCode: "site_runs_on_turnless_browser" } };
    expect(await f.request("fixture-owner", { operation: "chrome-secret-create", siteId: "browser-fixture",
      kind: "password", observedOrigin: "https://synthetic.invalid" })).toMatchObject(browserOnly);
    expect(await f.request("fixture-owner", { operation: "chrome-window-open", siteId: "browser-fixture" }))
      .toMatchObject(browserOnly);
    expect(typeChromePrivateValue).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("refuses a missing or unknown profile window before opening", async () => {
  const f = await fixture();
  const count = vi.mocked(countChromeProfileWindows), open = vi.mocked(openAgentProfileWindow);
  try {
    const request = () => f.request("fixture-owner", { operation: "chrome-window-open", siteId: "fixture" });
    open.mockClear();
    count.mockReset().mockResolvedValueOnce({ count: 0, windows: 4, windowNumbers: [], tabCounts: [], frontKind: "browser", frontAvatar: "Other" });
    expect(await request()).toMatchObject({ status: 403, body: { reasonCategory: "upstream_unavailable", reasonCode: "chrome_profile_window_unconfirmed" } });
    count.mockReset().mockRejectedValueOnce(new ChromePrivateInputFailure("accessibility_unavailable"));
    expect(await request()).toMatchObject({ status: 403, body: { reasonCategory: "upstream_unavailable", reasonCode: "chrome_profile_window_unconfirmed" } });
    expect(open).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it("confirms a tab only when one existing Automation QA window gains exactly one tab, never on an unchanged count", async () => {
  const f = await fixture();
  const count = vi.mocked(countChromeProfileWindows), open = vi.mocked(openAgentProfileWindow);
  const request = () => f.request("fixture-owner", { operation: "chrome-window-open", siteId: "fixture" });
  const desktopWindow = () => f.request("fixture-owner", { operation: "chrome-desktop-window" });
  try {
    open.mockClear();
    const front = { frontKind: "browser", frontAvatar: "Automation QA" } as const;
    const other = { frontKind: "browser", frontAvatar: "Someone else" } as const;
    const window7 = (tabs: number | null, extra: Partial<{ windows: number }> = {}) =>
      ({ count: 1, windows: 5, windowNumbers: [7], tabCounts: [tabs], ...front, ...extra });
    // The 12 Nov fault: Chrome did nothing, so every poll matched the first. That must never confirm.
    count.mockReset().mockResolvedValue(window7(40));
    expect(await request()).toEqual({ status: 200, body: { result: { opened: true, openedAs: "tab", profileConfirmed: false,
      profileCheck: { avatarWindowsBefore: 1, avatarWindowsAfter: 1, chromeWindowsBefore: 5, chromeWindowsAfter: 5,
        newWindowKind: "browser", newWindowAvatar: "Automation QA", windowRemembered: false } } } });
    expect(await desktopWindow()).toEqual({ status: 200, body: { result: { windowId: null } } });
    // The tab lands in window 7 after a slow poll and a refused one: confirmed, remembered, typed only there.
    count.mockReset().mockResolvedValueOnce(window7(40)).mockResolvedValueOnce(window7(40))
      .mockRejectedValueOnce(new ChromePrivateInputFailure("chrome_window_unavailable"))
      .mockResolvedValue(window7(41));
    expect(await request()).toEqual({ status: 200, body: { result: { opened: true, openedAs: "tab", profileConfirmed: true,
      profileCheck: { avatarWindowsBefore: 1, avatarWindowsAfter: 1, chromeWindowsBefore: 5, chromeWindowsAfter: 5,
        newWindowKind: "browser", newWindowAvatar: "Automation QA", windowRemembered: true } } } });
    expect(count).toHaveBeenCalledTimes(4);
    expect(open.mock.calls.at(-1)?.slice(1)).toEqual(["Profile 3", "https://synthetic.invalid/login", "tab"]);
    const handle = await f.request("fixture-owner", { operation: "chrome-secret-create", siteId: "fixture",
      kind: "password", observedOrigin: "https://synthetic.invalid" }) as { body: { result: { handle: string } } };
    expect(await f.request("fixture-owner", { operation: "chrome-secret-type", handle: handle.body.result.handle }))
      .toEqual({ status: 200, body: { result: { typed: true } } });
    expect(vi.mocked(typeChromePrivateValue).mock.calls.at(-1)?.[0]).toMatchObject({ windowNumber: 7 });
    // An open that confirms nothing keeps the seat's window while it still shows: desktop tools keep it.
    count.mockReset().mockResolvedValue(window7(41));
    expect(await request()).toMatchObject({ body: { result: { profileConfirmed: false, profileCheck: { windowRemembered: false } } } });
    expect(await desktopWindow()).toEqual({ status: 200, body: { result: { windowId: "w-7" } } });
    // A window appearing anywhere in Chrome (another profile's, or a new Automation QA one) confirms nothing.
    count.mockReset().mockResolvedValueOnce(window7(41)).mockResolvedValue({ ...window7(41, { windows: 6 }), ...other });
    expect(await request()).toMatchObject({ body: { result: { profileConfirmed: false,
      profileCheck: { chromeWindowsAfter: 6, newWindowAvatar: "Someone else", windowRemembered: false } } } });
    count.mockReset().mockResolvedValueOnce(window7(41))
      .mockResolvedValue({ count: 2, windows: 6, windowNumbers: [7, 8], tabCounts: [41, 1], ...front });
    expect(await request()).toMatchObject({ body: { result: { profileConfirmed: false, profileCheck: { windowRemembered: false } } } });
    // More than one new tab, a different window, or an uncountable strip never confirms.
    count.mockReset().mockResolvedValueOnce(window7(41)).mockResolvedValue(window7(43));
    expect(await request()).toMatchObject({ body: { result: { profileConfirmed: false } } });
    count.mockReset().mockResolvedValueOnce(window7(41))
      .mockResolvedValue({ count: 1, windows: 5, windowNumbers: [9], tabCounts: [42], ...front });
    expect(await request()).toMatchObject({ body: { result: { profileConfirmed: false } } });
    count.mockReset().mockResolvedValueOnce(window7(41)).mockResolvedValue(window7(null));
    expect(await request()).toMatchObject({ body: { result: { profileConfirmed: false } } });
    // With two Automation QA windows, the one that gained the tab is the one remembered.
    count.mockReset().mockResolvedValueOnce({ count: 2, windows: 5, windowNumbers: [7, 8], tabCounts: [41, 2], ...front })
      .mockResolvedValue({ count: 2, windows: 5, windowNumbers: [7, 8], tabCounts: [41, 3], ...front });
    expect(await request()).toMatchObject({ body: { result: { profileConfirmed: true, profileCheck: { windowRemembered: true } } } });
    expect(await desktopWindow()).toEqual({ status: 200, body: { result: { windowId: "w-8" } } });
    // A strip the helper can't count refuses before anything opens.
    open.mockClear();
    count.mockReset().mockResolvedValue(window7(null));
    expect(await request()).toMatchObject({ status: 403,
      body: { reasonCategory: "upstream_unavailable", reasonCode: "chrome_tab_count_unavailable" } });
    expect(open).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
}, 60_000);

it("refuses window, handle and typing with no unique Automation QA profile, and opens nothing", async () => {
  const f = await fixture();
  const open = vi.mocked(openAgentProfileWindow), count = vi.mocked(countChromeProfileWindows);
  try {
    open.mockClear();
    count.mockClear();
    for (const refusal of ["chrome_profile_unavailable", "chrome_profile_folder_missing"]) {
      profile.resolution = { refusal };
      const refused = { status: 403, body: { reasonCategory: "upstream_unavailable", reasonCode: refusal } };
      expect(await f.request("fixture-owner", { operation: "chrome-window-open", siteId: "fixture" })).toMatchObject(refused);
      expect(await f.request("fixture-owner", { operation: "chrome-secret-create", siteId: "fixture",
        kind: "password", observedOrigin: "https://synthetic.invalid" })).toMatchObject(refused);
      expect(await f.request("fixture-owner", { operation: "chrome-secret-type", handle: f.handle })).toMatchObject(refused);
    }
    expect(open).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    expect(typeChromePrivateValue).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("arms a key capture on the allowed page, and capture uses that baseline once and never returns the key", async () => {
  const f = await fixture();
  const baseline = vi.mocked(chromePageKeyBaseline), capture = vi.mocked(captureChromePageKey);
  const arm = (extra: Record<string, unknown> = {}) => f.request("fixture-owner", { operation: "chrome-key-arm", siteId: "fixture",
    observedOrigin: "https://synthetic.invalid", path: "/fixture/cloudflare/api-token", ...extra });
  try {
    baseline.mockClear();
    capture.mockClear();
    // Nothing armed: nothing is read.
    expect(await f.request("fixture-owner", { operation: "chrome-key-capture", observedOrigin: "https://synthetic.invalid" }))
      .toMatchObject({ status: 403, body: { reasonCategory: "request_shape" } });
    // A throwaway site, an origin outside the allowlist, a payment path or an extra field arms nothing.
    expect(await arm({ siteId: "throwaway-fixture" })).toMatchObject({ status: 403, body: { reasonCode: "site_runs_on_throwaway" } });
    expect(await arm({ siteId: "browser-fixture" })).toMatchObject({ status: 403, body: { reasonCode: "site_runs_on_turnless_browser" } });
    expect(await arm({ observedOrigin: "https://elsewhere.invalid" })).toMatchObject({ status: 403, body: { reasonCategory: "request_shape" } });
    expect(await arm({ path: "/fixture/payments/card" })).toMatchObject({ status: 403, body: { reasonCategory: "request_shape" } });
    expect(await arm({ value: "x" })).toMatchObject({ status: 403, body: { reasonCategory: "request_shape" } });
    expect(baseline).not.toHaveBeenCalled();
    const armed = await arm();
    expect(armed).toMatchObject({ status: 200, body: { result: { armed: true } } });
    expect(baseline.mock.calls[0]?.[0]).toMatchObject({ profileName: "Automation QA", allowedOrigin: "https://synthetic.invalid" });
    // Another seat has nothing armed; the owner's arming stays.
    expect(await f.request("fixture-other", { operation: "chrome-key-capture", observedOrigin: "https://synthetic.invalid" }))
      .toMatchObject({ status: 403, body: { reasonCategory: "request_shape" } });
    // Capture reads with the armed baseline, then writes with this seat's own bearer; this fixture has none, so
    // ActAs is never reached and nothing is stored. The key is in no response.
    const captured = await f.request("fixture-owner", { operation: "chrome-key-capture", observedOrigin: "https://synthetic.invalid" });
    expect(captured.status).toBe(403);
    expect(JSON.stringify(captured.body)).not.toContain("KKKK");
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0]?.[0]).toMatchObject({ allowedOrigin: "https://synthetic.invalid", baseline: ["a".repeat(64)] });
    // Used once: a second capture reads nothing.
    expect(await f.request("fixture-owner", { operation: "chrome-key-capture", observedOrigin: "https://synthetic.invalid" }))
      .toMatchObject({ status: 403, body: { reasonCategory: "request_shape" } });
    expect(capture).toHaveBeenCalledTimes(1);
    // A helper refusal passes its fixed code through and keeps the arming, so the seat can focus the key and retry.
    await arm();
    capture.mockRejectedValueOnce(new ChromePrivateInputFailure("page_key_ambiguous"));
    expect(await f.request("fixture-owner", { operation: "chrome-key-capture", observedOrigin: "https://synthetic.invalid" }))
      .toMatchObject({ status: 403, body: { reasonCategory: "upstream_unavailable", reasonCode: "page_key_ambiguous" } });
    expect(await f.request("fixture-owner", { operation: "chrome-key-capture", observedOrigin: "https://elsewhere.invalid" }))
      .toMatchObject({ status: 403, body: { reasonCategory: "request_shape" } });
    await f.request("fixture-owner", { operation: "chrome-key-capture", observedOrigin: "https://synthetic.invalid" });
    expect(capture).toHaveBeenCalledTimes(3);
    expect(await f.request("fixture-owner", { operation: "chrome-key-capture", observedOrigin: "https://synthetic.invalid" }))
      .toMatchObject({ status: 403, body: { reasonCategory: "request_shape" } });
    expect(capture).toHaveBeenCalledTimes(3);
  } finally {
    await f.close();
  }
});


it.each([
  ["sites", { sites: ["fixture"] }],
  // The server forwards only site and vault restrictions, so a files-only hold reaches the host as {}.
  ["files only", {}],
  ["vaultPaths only", { vaultPaths: ["/fixture/private/password"] }],
] as const)("254 typing: %s hold checks the lease target before private input", async (_rule, allowed) => {
  const f = await fixture();
  const type = vi.mocked(typeChromePrivateValue);
  const request = (holds: { sites?: readonly string[]; vaultPaths?: readonly string[] }) =>
    f.request("fixture-owner", { operation: "chrome-secret-type", handle: f.handle, holds });
  try {
    expect(await request({ sites: ["unrelated"] })).toMatchObject({
      status: 403, body: { reasonCategory: "host_grant", reasonCode: "chrome_run_hold_required" },
    });
    expect(await request({ sites: ["fixture"], vaultPaths: [] })).toMatchObject({
      status: 403, body: { reasonCategory: "host_grant", reasonCode: "chrome_run_hold_required" },
    });
    expect(await request({ vaultPaths: ["/fixture/unrelated"] })).toMatchObject({
      status: 403, body: { reasonCategory: "host_grant", reasonCode: "chrome_run_hold_required" },
    });
    expect(type).not.toHaveBeenCalled();
    expect(await request(allowed)).toMatchObject({
      status: 200, body: { result: { typed: true } },
    });
    expect(type).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});

const captureTarget = "/fixture/test";
it.each([
  ["sites and vaultPaths", { sites: ["fixture"], vaultPaths: [captureTarget] }],
  ["files only", {}],
  ["vaultPaths only", { vaultPaths: [captureTarget] }],
] as const)("254 key capture: %s hold checks the arm target before private input", async (_rule, allowed) => {
  const f = await fixture();
  const capture = vi.mocked(captureChromePageKey);
  const observedOrigin = "https://synthetic.invalid";
  const request = (holds: { sites?: readonly string[]; vaultPaths?: readonly string[] }) =>
    f.request("fixture-owner", { operation: "chrome-key-capture", observedOrigin, holds });
  try {
    capture.mockClear();
    expect(await f.request("fixture-owner", {
      operation: "chrome-key-arm", siteId: "fixture", observedOrigin, path: captureTarget,
    })).toMatchObject({ status: 200 });
    expect(await request({ sites: ["unrelated"] })).toMatchObject({
      status: 403, body: { reasonCategory: "host_grant", reasonCode: "chrome_run_hold_required" },
    });
    expect(await request({ sites: ["fixture"], vaultPaths: [] })).toMatchObject({
      status: 403, body: { reasonCategory: "host_grant", reasonCode: "chrome_run_hold_required" },
    });
    expect(await request({ vaultPaths: ["/fixture/unrelated"] })).toMatchObject({
      status: 403, body: { reasonCategory: "host_grant", reasonCode: "chrome_run_hold_required" },
    });
    expect(capture).not.toHaveBeenCalled();
    // Fixture has no writer. A helper refusal proves that the correct target reached it.
    capture.mockRejectedValueOnce(new ChromePrivateInputFailure("page_key_ambiguous"));
    expect(await request(allowed)).toMatchObject({
      status: 403, body: { reasonCode: "page_key_ambiguous" },
    });
    expect(capture).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});
