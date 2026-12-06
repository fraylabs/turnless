// @effect-diagnostics globalDate:off - the mail-window test compares wall-clock timestamps.
// @effect-diagnostics globalTimers:off - fake timers model the host mail lookup deadline.
import type { ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { SiteSignInConfig } from "../mcp/toolkits/board/computerUsePurposeConfig.ts";
import { AgentBrowserError, type AgentBrowserManager } from "./AgentBrowserManager.ts";
import type { LinkProvider } from "./seatTools.ts";
import { ComputerUseSecretProviderFailure } from "../mcp/toolkits/board/computerUse.ts";
import { createComputerUseActAsSecretProvider } from "../mcp/toolkits/board/computerUseActAsSecretProvider.ts";
import { originPatterns } from "./profile.ts";
import { isLoginPath, sessionLoginPath } from "../../../desktop/src/turnless/ActAsVaultBroker.ts";
import { decodeComputerUsePurposeConfig } from "../mcp/toolkits/board/computerUsePurposeConfig.ts";

const vault = vi.hoisted(() => ({
  reads: [] as unknown[],
  writes: [] as unknown[],
  refuseWrite: false,
  missing: new Set<string>(),
  stored: new Map<string, string>(),
  sessions: new Map<string, { value: Record<string, unknown>; revision: number }>(),
  sessionPuts: [] as Array<{ path: string; expectedRevision: number; value: unknown }>,
  conflicts: 0,
  sessionRefusal: undefined as string | undefined,
  sessionRefusalReason: undefined as string | undefined,
  cardReads: [] as Array<{ path: string; field: string }>,
  cardMissing: new Set<string>(),
  cardValues: new Map<string, string>(),
  useChecks: [] as Array<{ path: string; action: string; field?: string }>,
  useRefusal: undefined as undefined | { code: string; reason?: string },
}));
vi.mock("./seatVault.ts", () => ({
  SeatVaultError: class SeatVaultError extends Error {
    readonly code: string;
    readonly reason: string | undefined;
    constructor(code: string, reason?: string) {
      super(code);
      this.code = code;
      this.reason = reason;
    }
  },
  checkSeatVaultUse: async (_seat: string, path: string, action: string, field?: string) => {
    vault.useChecks.push({ path, action, ...(field === undefined ? {} : { field }) });
    if (vault.useRefusal) {
      const { SeatVaultError } = await import("./seatVault.ts");
      throw new SeatVaultError(vault.useRefusal.code, vault.useRefusal.reason);
    }
  },
  readSeatSession: async (_seat: string, path: string) => {
    if (vault.sessionRefusal) {
      const { SeatVaultError } = await import("./seatVault.ts");
      throw new SeatVaultError(vault.sessionRefusal, vault.sessionRefusalReason);
    }
    return vault.sessions.get(path) ?? null;
  },
  writeSeatSession: async (
    _seat: string,
    path: string,
    expectedRevision: number,
    value: Record<string, unknown>,
  ) => {
    vault.sessionPuts.push({ path, expectedRevision, value });
    const { SeatVaultError } = await import("./seatVault.ts");
    if (vault.conflicts > 0) {
      vault.conflicts -= 1;
      vault.sessions.set(path, { value, revision: (vault.sessions.get(path)?.revision ?? 0) + 1 });
      throw new SeatVaultError("vault_session_conflict");
    }
    const revision = expectedRevision + 1;
    vault.sessions.set(path, { value, revision });
    return revision;
  },
  readSeatVault: async (_seat: string, read: { path: string }) => {
    vault.reads.push(read);
    // A rotation's dated staging path doesn't exist until it is written.
    const staged = /-staged\/\d{8}-[0-9a-f]{6}$/.test(read.path) && !vault.stored.has(read.path);
    if (vault.missing.has(read.path) || staged) {
      const { SeatVaultError } = await import("./seatVault.ts");
      throw new SeatVaultError("vault_not_found");
    }
    return vault.stored.get(read.path) ?? "fake-value-0000";
  },
  readSeatCardField: async (_seat: string, path: string, field: string) => {
    vault.cardReads.push({ path, field });
    if (vault.cardValues.has(field)) return vault.cardValues.get(field)!;
    if (vault.cardMissing.has(field)) {
      const { SeatVaultError } = await import("./seatVault.ts");
      throw new SeatVaultError("vault_field_missing");
    }
    return {
      number: "4000000000000000",
      expiryMonth: "07",
      expiryYear: "2031",
      cvc: "123",
      cardholder: "Fake Holder",
    }[field]!;
  },
  writeSeatVault: async (_seat: string, path: string, value: string) => {
    if (vault.refuseWrite) {
      vault.refuseWrite = false;
      throw Object.assign(new Error("vault_host_grant"), { code: "vault_host_grant" });
    }
    vault.writes.push({ path, value });
    vault.missing.delete(path);
    vault.stored.set(path, value);
  },
  mergeSeatTotp: async (_seat:string, path:string, value:string) => {
    if (vault.refuseWrite) throw new Error("unconfirmed write");
    vault.writes.push({path,totp:value});
  },
  mergeSeatBackupCodes: async (_seat:string, path:string, value:string[]) => { vault.writes.push({path,backupCodes:value}); },
}));

const seatTools = await import("./seatTools.ts");

const SITE: SiteSignInConfig = {
  accountRef: "acct",
  runsOn: "turnless-browser",
  startUrl: "https://dashboard.example.test/login",
  allowedOrigins: ["https://dashboard.example.test", "https://frames.example.test"],
  vaultPaths: { login: "/company/example/login", identifierField: "email" },
};

const CHANGE: SiteSignInConfig = {
  ...SITE,
  vaultPaths: { ...SITE.vaultPaths, newPassword: "/company/example/login-next" },
};

function fakeBrowser(
  config: SiteSignInConfig | undefined,
  page: (cmd: string, args: Record<string, unknown>) => unknown,
  seat = "seat-a",
) {
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const notes: unknown[][] = [];
  const restored: unknown[] = [];
  const closed: unknown[] = [];
  const openSites: string[] = [];
  const manager = {
    open: async (_company: string, input: { site: string }) => {
      const reused = openSites.includes(input.site);
      openSites.push(input.site);
      return { reused };
    },
    list: async () => openSites.map((site) => ({ site })),
    restoreCookies: async (_company: string, input: { cookies?: unknown }) => {
      restored.push(input);
      return { restored: Array.isArray(input.cookies) ? input.cookies.length : 0 };
    },
    close: async (_company: string, input: { site: string }) => {
      closed.push(input);
      openSites.splice(0, openSites.length, ...openSites.filter((site) => site !== input.site));
      return { closedTabs: 1 };
    },
    note: (...args: unknown[]) => void notes.push(args),
    page: async (_company: string, cmd: string, args: Record<string, unknown>) => {
      calls.push({ cmd, args });
      return page(cmd, args);
    },
  } as unknown as AgentBrowserManager;
  return {
    calls,
    notes,
    restored,
    closed,
    browser: {
      manager,
      companyId: "co",
      seat: seat as ThreadId,
      seatName: "Seat",
      siteConfig: () => config,
    },
  };
}

const held = { tabId: 7, nonce: "n", type: "email", origin: "https://dashboard.example.test" };

afterEach(() => {
  seatTools.resetSeatToolsForTests();
  vault.reads.length = 0;
  vault.writes.length = 0;
  vault.missing.clear();
  vault.stored.clear();
  vault.sessions.clear();
  vault.sessionPuts.length = 0;
  vault.conflicts = 0;
  vault.sessionRefusal = undefined;
  vault.sessionRefusalReason = undefined;
  vault.useChecks.length = 0;
  vault.useRefusal = undefined;
  vi.useRealTimers();
});

describe("secretRead", () => {
  it("maps each kind to one read of the site's vault paths", () => {
    expect(seatTools.secretRead(SITE, "email")).toEqual({
      path: "/company/example/login",
      action: "reveal",
      field: "email",
    });
    expect(seatTools.secretRead(SITE, "password")).toEqual({
      path: "/company/example/login",
      action: "reveal",
      field: "password",
    });
    expect(seatTools.secretRead(SITE, "code")).toEqual({
      path: "/company/example/login",
      action: "totp:code",
    });
    const split = {
      ...SITE,
      vaultPaths: { identifier: "/a/id", password: "/a/pw", code: "/a/code" },
    };
    expect(seatTools.secretRead(split, "email")).toEqual({ path: "/a/id", action: "read" });
    expect(seatTools.secretRead(split, "password")).toEqual({ path: "/a/pw", action: "read" });
    expect(seatTools.secretRead(split, "code")).toEqual({ path: "/a/code", action: "read" });
    expect(seatTools.secretRead({ ...SITE, vaultPaths: {} }, "email")).toBeUndefined();
    expect(seatTools.secretRead(SITE, "new-password")).toBeUndefined();
    expect(seatTools.secretRead(CHANGE, "new-password")).toEqual({
      path: "/company/example/login-next",
      action: "read",
    });
  });
});

describe("private fill", () => {
  it("refuses sites that don't sign in in the agent browser", () => {
    for (const runsOn of ["mac", "throwaway", undefined] as const) {
      const { runsOn: _, ...rest } = SITE;
      const { browser } = fakeBrowser(runsOn ? { ...rest, runsOn } : rest, () => ({}));
      expect(() => seatTools.secretCreate(browser, { site: "example", kind: "email" })).toThrow(
        expect.objectContaining({ code: "site_not_on_turnless_browser" }),
      );
    }
  });

  it("fills the held field once and never returns the value", async () => {
    const { browser, calls, notes } = fakeBrowser(SITE, (cmd) => (cmd === "holdField" ? held : {}));
    const { handle } = seatTools.secretCreate(browser, { site: "example", kind: "email" });
    expect(vault.reads).toEqual([]);
    const result = await seatTools.secretFill(browser, handle);
    expect(result).toEqual({ filled: true });
    // The Browser page's history gets the field kind, never the value.
    expect(notes).toEqual([["co", "seat-a", "example", "fill_done", "email"]]);
    expect(JSON.stringify(result)).not.toContain("fake-value");
    expect(calls.map((call) => call.cmd)).toEqual(["holdField", "fillField"]);
    expect(calls[1]?.args).toMatchObject({ tabId: 7, nonce: "n", origin: held.origin });
    await expect(seatTools.secretFill(browser, handle)).rejects.toMatchObject({
      code: "handle_unusable",
    });
  });

  it("fills a mailed code using the real provider and never returns or notes it", async () => {
    const config: SiteSignInConfig = { ...SITE, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Your code" } };
    const { browser, calls, notes } = fakeBrowser(config, (cmd) => cmd === "holdField" ? held : {});
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "synthetic-only-capability", purposeConfig: { sites: { example: config } },
      fetch: async (url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        requests.push({ url: String(url), body });
        if (String(url).includes("custody")) return new Response(JSON.stringify({ result: body.operation === "revoke-host-copy" ? { revoked: true, provider401: true } : { token: "synthetic-copy-token-value", copyId: "10000000-0000-4000-8000-000000000002", identityId: "10000000-0000-4000-8000-000000000001", expiresAt: new Date(Date.now() + 60_000).toISOString() } }));
        return new Response(JSON.stringify({ data: { status: "matched", code: "123456", receivedAt: new Date().toISOString() } }));
      } });
    const before = Date.now();
    const { handle } = seatTools.secretCreate(browser, { site: "example", kind: "code" }, {} as LinkProvider);
    const result = await seatTools.secretFill(browser, handle, provider);
    expect(result).toEqual({ filled: true });
    expect(vault.reads).toEqual([]);
    expect(calls.find((c) => c.cmd === "fillField")?.args.value).toBe("123456");
    // A code is marked so a split group of boxes takes one character each (#39).
    expect(calls.find((c) => c.cmd === "fillField")?.args.code).toBe(true);
    expect(JSON.stringify([result, notes])).not.toContain("123456");
    const lookup = requests.find((r) => r.url.includes("/emails/"))!;
    expect(lookup.body).toMatchObject({ sender: "verify@example.test", subject: "Your code", codePattern: "\\d{6}" });
    expect(Date.parse(lookup.body.after as string)).toBeGreaterThanOrEqual(before - 5000);
    expect(requests.at(-1)?.body.operation).toBe("revoke-host-copy");
  });

  it.each(["no_mail_after", "sender_unverified", "sender_mismatch", "subject_mismatch", "no_text_part", "no_pattern_match", "message_held"])("reports the named mail miss %s without filling", async (reason) => {
    const config: SiteSignInConfig = { ...SITE, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Your code" } };
    const { browser, calls } = fakeBrowser(config, (cmd) => cmd === "holdField" ? held : {});
    const provider = { create: async () => ({ providerHandle: "ph" }), consume: async () => { throw { providerErrorCode: `CODE_${reason.toUpperCase()}` }; }, revoke: async () => true } as LinkProvider;
    const { handle } = seatTools.secretCreate(browser, { site: "example", kind: "code" }, {} as LinkProvider);
    await expect(seatTools.secretFill(browser, handle, provider)).rejects.toMatchObject({ code: `CODE_${reason.toUpperCase()}`, message: expect.stringContaining(reason === "no_mail_after" ? "create a new handle" : "nothing was filled") });
    expect(calls.some((c) => c.cmd === "fillField")).toBe(false);
  });

  it("49-K a mailed code of another length is refused as CODE_LENGTH_NOT_ACCEPTED with only its length", async () => {
    const config: SiteSignInConfig = { ...SITE, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "{code} is your code" } };
    const { browser, calls } = fakeBrowser(config, (cmd) => cmd === "holdField" ? held : {});
    const provider = { create: async () => ({ providerHandle: "ph" }), consume: async () => { throw Object.assign(new ComputerUseSecretProviderFailure("mail_code_unavailable", undefined, { code: "CODE_LENGTH_NOT_ACCEPTED" }, undefined, 8)); }, revoke: async () => true } as LinkProvider;
    const { handle } = seatTools.secretCreate(browser, { site: "example", kind: "code" }, {} as LinkProvider);
    await expect(seatTools.secretFill(browser, handle, provider)).rejects.toMatchObject({ code: "CODE_LENGTH_NOT_ACCEPTED", message: expect.stringContaining("8 digits") });
    expect(calls.some((c) => c.cmd === "fillField")).toBe(false);
  });

  it.each([{}, null])("reports invalid custody response %s without calling it a Turnless bug", async (result) => {
    const config: SiteSignInConfig = { ...SITE, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Your code" } };
    const { browser, notes } = fakeBrowser(config, (cmd) => cmd === "holdField" ? held : {});
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "synthetic-only-capability", purposeConfig: { sites: { example: config } },
      fetch: async () => new Response(JSON.stringify({ result })) });
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "code" }, provider).handle;
    await expect(seatTools.secretFill(browser, handle, provider)).rejects.toMatchObject({ code: "code_lookup_failed", message: expect.stringContaining("invalid_provider_response") });
    expect(notes.some((note) => note.includes("mail_lookup_bug"))).toBe(false);
  });

  it("reports unexpected errors using only a safe class and frame", async () => {
    const config: SiteSignInConfig = { ...SITE, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Your code" } };
    const { browser, notes } = fakeBrowser(config, (cmd) => cmd === "holdField" ? held : {});
    class SyntheticFailure extends Error {}
    const error = new SyntheticFailure("synthetic-secret-must-not-escape");
    error.stack = `${error.name}: ${error.message}\n    at run (/work/unrelated.ts:23:7)`;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const provider = { create: async () => { throw error; } } as unknown as LinkProvider;
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "code" }, provider).handle;
    try {
      await expect(seatTools.secretFill(browser, handle, provider)).rejects.toMatchObject({ code: "code_lookup_failed", message: expect.stringMatching(/SyntheticFailure unrelated\.ts:23:7/) });
      expect(JSON.stringify([notes, log.mock.calls])).not.toContain("synthetic-secret-must-not-escape");
      expect(log).toHaveBeenCalledWith("Turnless mail lookup bug: SyntheticFailure unrelated.ts:23:7");
    } finally { log.mockRestore(); }
  });

  it.each(["no_text_part", "no_pattern_match", "message_held"])("preserves real provider miss %s through the browser refusal", async (reason) => {
    const config: SiteSignInConfig = { ...SITE, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Your code" } };
    const { browser, calls } = fakeBrowser(config, (cmd) => cmd === "holdField" ? held : {});
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "synthetic-only-capability", purposeConfig: { sites: { example: config } },
      fetch: async (url, init) => {
        if (String(url).includes("custody")) return new Response(JSON.stringify({ result: String(init?.body).includes("revoke-host-copy") ? { revoked: true, provider401: true } : { token: "synthetic-copy-token-value", copyId: "10000000-0000-4000-8000-000000000002", identityId: "10000000-0000-4000-8000-000000000001", expiresAt: new Date(Date.now() + 60_000).toISOString() } }));
        return new Response(JSON.stringify({ data: { status: "pending", reason } }));
      } });
    const { handle } = seatTools.secretCreate(browser, { site: "example", kind: "code" }, {} as LinkProvider);
    await expect(seatTools.secretFill(browser, handle, provider)).rejects.toMatchObject({ code: `CODE_${reason.toUpperCase()}` });
    expect(calls.some((c) => c.cmd === "fillField")).toBe(false);
  });

  it.each([[-60_000, "CODE_BEFORE_REQUEST"], [60_000, "CODE_FROM_FUTURE"]] as const)("rejects out-of-window mail", async (offset, expected) => {
    const config: SiteSignInConfig = { ...SITE, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Your code" } };
    const { browser, calls } = fakeBrowser(config, (cmd) => cmd === "holdField" ? held : {});
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "synthetic-only-capability", purposeConfig: { sites: { example: config } },
      fetch: async (url, init) => String(url).includes("custody")
        ? new Response(JSON.stringify({ result: String(init?.body).includes("revoke-host-copy") ? { revoked: true, provider401: true } : { token: "synthetic-copy-token-value", copyId: "10000000-0000-4000-8000-000000000002", identityId: "10000000-0000-4000-8000-000000000001", expiresAt: new Date(Date.now() + 60_000).toISOString() } }))
        : new Response(JSON.stringify({ data: { status: "matched", code: "123456", receivedAt: new Date(Date.now() + offset).toISOString() } })) });
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "code" }, {} as LinkProvider).handle;
    await expect(seatTools.secretFill(browser, handle, provider)).rejects.toMatchObject({ code: expected });
    expect(calls.some((c) => c.cmd === "fillField")).toBe(false);
  });

  it("accepts a small mail-service clock skew", async () => {
    vi.useFakeTimers();
    const config: SiteSignInConfig = { ...SITE, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Your code" } };
    const { browser } = fakeBrowser(config, (cmd) => cmd === "holdField" ? held : {});
    const createdAt = Date.now();
    let requestedAfter = "";
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "synthetic-only-capability", purposeConfig: { sites: { example: config } },
      fetch: async (url, init) => String(url).includes("custody")
        ? new Response(JSON.stringify({ result: String(init?.body).includes("revoke-host-copy") ? { revoked: true, provider401: true } : { token: "synthetic-copy-token-value", copyId: "10000000-0000-4000-8000-000000000002", identityId: "10000000-0000-4000-8000-000000000001", expiresAt: new Date(Date.now() + 120_000).toISOString() } }))
        : (() => { requestedAfter = (JSON.parse(String(init?.body)) as { after: string }).after; const receivedAt = new Date(Date.now() - 3000).toISOString(); return new Response(JSON.stringify({ data: Date.parse(receivedAt) >= Date.parse(requestedAfter) ? { status: "matched", code: "123456", receivedAt } : { status: "pending", reason: "subject_mismatch" } })); })() });
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "code" }, provider).handle;
    expect(await seatTools.secretFill(browser, handle, provider)).toEqual({ filled: true });
    expect(Date.parse(requestedAfter)).toBe(createdAt - 5000);
  });

  it.each([{ paths: { code: "/a/code" }, read: { path: "/a/code", action: "read" } }, { paths: { login: "/a/login" }, read: { path: "/a/login", action: "totp:code" } }])("keeps existing code vault reads", async ({ paths, read }) => {
    const { browser } = fakeBrowser({ ...SITE, vaultPaths: paths }, (cmd) => cmd === "holdField" ? held : {});
    const { handle } = seatTools.secretCreate(browser, { site: "example", kind: "code" }, {} as LinkProvider);
    await seatTools.secretFill(browser, handle);
    expect(vault.reads).toEqual([read]);
  });

  it("uses an explicit code path ahead of configured mail", async () => {
    const config: SiteSignInConfig = { ...SITE, vaultPaths: { ...SITE.vaultPaths, code: "/a/code" }, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Your code" } };
    const { browser } = fakeBrowser(config, (cmd) => cmd === "holdField" ? held : {});
    const create = vi.fn();
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "code" }, {} as LinkProvider).handle;
    await seatTools.secretFill(browser, handle, { create } as unknown as LinkProvider);
    expect(vault.reads).toEqual([{ path: "/a/code", action: "read" }]);
    expect(create).not.toHaveBeenCalled();
  });

  it("reports an unconfirmed mail-copy revoke and does not fall back to TOTP", async () => {
    const config: SiteSignInConfig = { ...SITE, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Your code" } };
    const { browser, notes } = fakeBrowser(config, (cmd) => cmd === "holdField" ? held : {});
    const provider = { create: async () => ({ providerHandle: "ph" }), consume: async () => Buffer.from("123456"), revoke: async () => false } as LinkProvider;
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "code" }, {} as LinkProvider).handle;
    expect(await seatTools.secretFill(browser, handle, provider)).toEqual({ filled: true, copyCleanup: "unconfirmed" });
    expect(vault.reads).toEqual([]);
    expect(notes).toContainEqual(["co", "seat-a", "example", "mail_copy_revoke_unconfirmed"]);
    const next = seatTools.secretCreate(browser, { site: "example", kind: "code" }, {} as LinkProvider).handle;
    await expect(seatTools.secretFill(browser, next)).rejects.toMatchObject({ code: "code_unavailable" });
    expect(vault.reads).toEqual([]);
  });

  it("stops without retry when a failed lookup leaves copy cleanup unconfirmed", async () => {
    const config: SiteSignInConfig = { ...SITE, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Your code" } };
    const { browser } = fakeBrowser(config, (cmd) => cmd === "holdField" ? held : {});
    const provider = { create: async () => ({ providerHandle: "ph" }), consume: async () => { throw { providerErrorCode: "CODE_MESSAGE_HELD" }; }, revoke: async () => false } as LinkProvider;
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "code" }, provider).handle;
    await expect(seatTools.secretFill(browser, handle, provider)).rejects.toMatchObject({ code: "mail_copy_revoke_unconfirmed", message: expect.stringMatching(/nothing was filled.*CODE_MESSAGE_HELD/) });
  });

  it("reports the original uncertain fill when copy cleanup is unconfirmed", async () => {
    const config: SiteSignInConfig = { ...SITE, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Your code" } };
    const { browser } = fakeBrowser(config, (cmd) => { if (cmd === "holdField") return held; if (cmd === "fillField") throw new AgentBrowserError("browser_timeout", "synthetic fill timed out"); return {}; });
    const provider = { create: async () => ({ providerHandle: "ph" }), consume: async () => Buffer.from("123456"), revoke: async () => false } as LinkProvider;
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "code" }, provider).handle;
    await expect(seatTools.secretFill(browser, handle, provider)).rejects.toMatchObject({ code: "mail_copy_revoke_unconfirmed", message: expect.stringMatching(/may have landed.*browser_timeout/) });
  });

  it("starts a bounded lookup even when fewer than 60 handle seconds remain", async () => {
    vi.useFakeTimers();
    const config: SiteSignInConfig = { ...SITE, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Your code" } };
    const { browser } = fakeBrowser(config, (cmd) => cmd === "holdField" ? held : {});
    const create = vi.fn(async () => ({ providerHandle: "ph" }));
    const provider = { create, consume: async () => Buffer.from("123456"), revoke: async () => true } as LinkProvider;
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "code" }, {} as LinkProvider).handle;
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await seatTools.secretFill(browser, handle, provider)).toEqual({ filled: true });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ ttlSeconds: 60 }));
  });

  it("accepts a code arriving near the end of the browser handle using the real provider", async () => {
    vi.useFakeTimers();
    const config: SiteSignInConfig = { ...SITE, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Your code" } };
    const { browser, calls } = fakeBrowser(config, (cmd) => cmd === "holdField" ? held : {});
    const started = Date.now();
    let minutes = 0;
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "synthetic-only-capability", purposeConfig: { sites: { example: config } },
      fetch: async (url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (String(url).includes("custody")) {
          if (body.operation === "revoke-host-copy") return new Response(JSON.stringify({ result: { revoked: true, provider401: true } }));
          minutes = body.minutes as number;
          return new Response(JSON.stringify({ result: { token: "synthetic-copy-token-value", copyId: "10000000-0000-4000-8000-000000000002", identityId: "10000000-0000-4000-8000-000000000001", expiresAt: new Date(Date.now() + minutes * 60_000).toISOString() } }));
        }
        const wait = Date.now() - started < 60_000 ? 60_000 : Math.max(0, started + 85_000 - Date.now());
        await new Promise<void>((resolve) => setTimeout(resolve, wait));
        return new Response(JSON.stringify({ data: Date.now() - started < 85_000 ? { status: "pending", reason: "no_mail_after" } : { status: "matched", code: "123456", receivedAt: new Date().toISOString() } }));
      } });
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "code" }, provider).handle;
    const result = seatTools.secretFill(browser, handle, provider);
    await vi.advanceTimersByTimeAsync(86_000);
    expect(await result).toEqual({ filled: true });
    expect(minutes).toBe(2);
    expect(calls.some((c) => c.cmd === "fillField")).toBe(true);
  });

  it("cancels a pending mail lookup at the browser handle deadline and revokes its copy", async () => {
    vi.useFakeTimers();
    const config: SiteSignInConfig = { ...SITE, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Your code" } };
    const { browser, calls } = fakeBrowser(config, (cmd) => cmd === "holdField" ? held : {});
    const revoked: string[] = [];
    const provider = { create: async () => ({ providerHandle: "ph" }),
      consume: async (_handle: string, signal?: AbortSignal) => new Promise<Uint8Array>((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true })),
      revoke: async (handle: string) => { revoked.push(handle); return true; } } as LinkProvider;
    const { handle } = seatTools.secretCreate(browser, { site: "example", kind: "code" }, {} as LinkProvider);
    const result = seatTools.secretFill(browser, handle, provider).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(90_001);
    expect(await result).toMatchObject({ code: "handle_unusable" });
    expect(revoked).toEqual(["ph"]);
    expect(calls.some((c) => c.cmd === "fillField")).toBe(false);
  });

  it("preserves caller cancellation during lookup without reporting a bug", async () => {
    const config: SiteSignInConfig = { ...SITE, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Your code" } };
    const { browser, notes } = fakeBrowser(config, (cmd) => cmd === "holdField" ? held : {});
    const controller = new AbortController();
    const revoke = vi.fn(async () => true);
    let ready!: () => void;
    const started = new Promise<void>((resolve) => { ready = resolve; });
    const provider = { create: async () => ({ providerHandle: "ph" }), consume: async (_handle: string, signal: AbortSignal) => new Promise<Uint8Array>((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason), { once: true }); ready(); }), revoke } as LinkProvider;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const handle = seatTools.secretCreate(browser, { site: "example", kind: "code" }, provider).handle;
      const outcome = seatTools.secretFill(browser, handle, provider, controller.signal).catch((cause: unknown) => cause);
      await started;
      controller.abort("synthetic cancellation");
      expect(await outcome).toBe("synthetic cancellation");
      expect(revoke).toHaveBeenCalledWith("ph");
      expect(notes.some((note) => note.includes("mail_lookup_bug"))).toBe(false);
      expect(log).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });

  it("preserves cancellation and notes unconfirmed mail-copy cleanup", async () => {
    const config: SiteSignInConfig = { ...SITE, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Your code" } };
    const { browser, notes } = fakeBrowser(config, (cmd) => cmd === "holdField" ? held : {});
    const controller = new AbortController();
    let ready!: () => void;
    const started = new Promise<void>((resolve) => { ready = resolve; });
    const provider = { create: async () => ({ providerHandle: "ph" }), consume: async (_handle: string, signal: AbortSignal) => new Promise<Uint8Array>((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason), { once: true }); ready(); }), revoke: async () => false } as LinkProvider;
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "code" }, provider).handle;
    const outcome = seatTools.secretFill(browser, handle, provider, controller.signal).catch((cause: unknown) => cause);
    await started;
    controller.abort("synthetic cancellation");
    expect(await outcome).toBe("synthetic cancellation");
    expect(notes).toContainEqual(["co", "seat-a", "example", "mail_copy_revoke_unconfirmed"]);
  });

  it("keeps successful fill bookkeeping if cancellation arrives during unconfirmed cleanup", async () => {
    const config: SiteSignInConfig = { ...SITE, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Your code" } };
    const { browser, notes } = fakeBrowser(config, (cmd) => cmd === "holdField" ? held : {});
    const controller = new AbortController();
    const provider = { create: async () => ({ providerHandle: "ph" }), consume: async () => Buffer.from("123456"), revoke: async () => { controller.abort("late cancellation"); return false; } } as LinkProvider;
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "code" }, provider).handle;
    expect(await seatTools.secretFill(browser, handle, provider, controller.signal)).toEqual({ filled: true, copyCleanup: "unconfirmed" });
    expect(notes).toContainEqual(["co", "seat-a", "example", "fill_done", "code"]);
    expect(notes).toContainEqual(["co", "seat-a", "example", "mail_copy_revoke_unconfirmed"]);
  });

  it("stops waiting for a late mail copy at the handle deadline and revokes it when created", async () => {
    vi.useFakeTimers();
    const config: SiteSignInConfig = { ...SITE, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Your code" } };
    const { browser, calls } = fakeBrowser(config, (cmd) => cmd === "holdField" ? held : {});
    let finish!: (value: { providerHandle: string }) => void;
    const revoke = vi.fn(async () => true);
    const provider = { create: () => new Promise<{ providerHandle: string }>((resolve) => { finish = resolve; }), consume: vi.fn(), revoke } as unknown as LinkProvider;
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "code" }, provider).handle;
    const outcome = seatTools.secretFill(browser, handle, provider).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(90_001);
    expect(await outcome).toMatchObject({ code: "handle_unusable", message: expect.stringContaining("create a new handle") });
    finish({ providerHandle: "late" });
    await vi.advanceTimersByTimeAsync(0);
    expect(revoke).toHaveBeenCalledWith("late");
    expect(provider.consume).not.toHaveBeenCalled();
    expect(calls.some((call) => call.cmd === "fillField")).toBe(false);
  });

  it("reports the handle deadline through the real provider's aborted request", async () => {
    vi.useFakeTimers();
    const config: SiteSignInConfig = { ...SITE, verification: { kind: "code", connection: "mail-codes", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Your code" } };
    const { browser, calls } = fakeBrowser(config, (cmd) => cmd === "holdField" ? held : {});
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "synthetic-only-capability", purposeConfig: { sites: { example: config } },
      fetch: async (url, init) => {
        if (String(url).includes("custody")) return new Response(JSON.stringify({ result: String(init?.body).includes("revoke-host-copy") ? { revoked: true, provider401: true } : { token: "synthetic-copy-token-value", copyId: "10000000-0000-4000-8000-000000000002", identityId: "10000000-0000-4000-8000-000000000001", expiresAt: new Date(Date.now() + 60_000).toISOString() } }));
        return await new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));
      } });
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "code" }, {} as LinkProvider).handle;
    const outcome = seatTools.secretFill(browser, handle, provider).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(90_001);
    expect(await outcome).toMatchObject({ code: "handle_unusable" });
    expect(calls.some((c) => c.cmd === "fillField")).toBe(false);
  });

  it("refuses another seat's handle and uses it up", async () => {
    const owner = fakeBrowser(SITE, () => held);
    const other = fakeBrowser(SITE, () => held, "seat-b");
    const { handle } = seatTools.secretCreate(owner.browser, { site: "example", kind: "email" });
    await expect(seatTools.secretFill(other.browser, handle)).rejects.toMatchObject({
      code: "handle_wrong_seat",
    });
    expect(other.calls).toEqual([]);
  });

  it("refuses a field off the allowed origins or of the wrong type before reading the vault", async () => {
    const off = fakeBrowser(SITE, (cmd) =>
      cmd === "holdField" ? { ...held, origin: "https://evil.example.test" } : {},
    );
    const first = seatTools.secretCreate(off.browser, { site: "example", kind: "email" });
    await expect(seatTools.secretFill(off.browser, first.handle)).rejects.toMatchObject({
      code: "origin_not_allowed",
    });
    const pw = fakeBrowser(SITE, (cmd) =>
      cmd === "holdField" ? { ...held, type: "password" } : {},
    );
    const second = seatTools.secretCreate(pw.browser, { site: "example", kind: "email" });
    await expect(seatTools.secretFill(pw.browser, second.handle)).rejects.toMatchObject({
      code: "focused_field_not_supported",
    });
    const text = fakeBrowser(SITE, (cmd) => (cmd === "holdField" ? held : {}));
    const third = seatTools.secretCreate(text.browser, { site: "example", kind: "password" });
    await expect(seatTools.secretFill(text.browser, third.handle)).rejects.toMatchObject({
      code: "focused_field_not_supported",
    });
    expect(vault.reads).toEqual([]);
  });
});

describe("owner details (#39)", () => {
  // Set once for the company; the site itself names no owner item.
  const OWNER = { name: "/company/owner/name", phone: "/company/owner/phone", birthDate: "/company/owner/birth-date" };
  const ownerBrowser = (page: (cmd: string, args: Record<string, unknown>) => unknown) => {
    const fake = fakeBrowser(SITE, page);
    return { ...fake, browser: { ...fake.browser, owner: () => OWNER } };
  };
  const frameHeld = { ...held, type: "text", origin: "https://frames.example.test" };

  it("maps birth dates to each part and format, and refuses a bad item", () => {
    expect(seatTools.ownerValue("birth-date", "1990-07-04")).toBe("1990-07-04");
    expect(seatTools.ownerValue("birth-date", "1990-07-04", "MM/DD/YYYY")).toBe("07/04/1990");
    expect(seatTools.ownerValue("birth-date", "1990-07-04", "DD/MM/YYYY")).toBe("04/07/1990");
    expect(seatTools.ownerValue("birth-month", "1990-07-04")).toBe("7");
    expect(seatTools.ownerValue("birth-day", "1990-07-04")).toBe("4");
    expect(seatTools.ownerValue("birth-year", "1990-07-04")).toBe("1990");
    expect(seatTools.ownerValue("owner-name", " Fake Owner ")).toBe("Fake Owner");
    for (const bad of ["07/04/1990", "1990-13-01", ""])
      expect(() => seatTools.ownerValue("birth-day", bad)).toThrow(expect.objectContaining({ code: "vault_value_invalid" }));
    expect(() => seatTools.ownerValue("phone", "a\nb")).toThrow(expect.objectContaining({ code: "vault_value_invalid" }));
  });

  it("fills a name, phone and birth date into a field in an allowed frame without signing in", async () => {
    vault.stored.set("/company/owner/birth-date", "1990-07-04");
    for (const [kind, path] of [["owner-name", "/company/owner/name"], ["phone", "/company/owner/phone"], ["birth-date", "/company/owner/birth-date"]] as const) {
      const { browser, calls, notes } = ownerBrowser((cmd) => (cmd === "holdField" ? frameHeld : {}));
      const { handle } = seatTools.secretCreate(browser, { site: "example", kind, ...(kind === "birth-date" ? { dateFormat: "MM/DD/YYYY" as const } : {}) });
      expect(await seatTools.secretFill(browser, handle)).toEqual({ filled: true });
      expect(vault.reads.at(-1)).toEqual({ path, action: "read" });
      expect(calls[1]?.args).toMatchObject({ origin: "https://frames.example.test" });
      expect(calls[1]?.args).not.toHaveProperty("part");
      if (kind === "birth-date") expect(calls[1]?.args.value).toBe("07/04/1990");
      expect(notes).toEqual([["co", "seat-a", "example", "fill_done", kind]]);
    }
  });

  it("fills an ISO birth date and refuses birth-year and dateFormat before reading the vault (#42)", async () => {
    vault.stored.set("/company/owner/birth-date", "2000-02-29");
    const { browser, calls } = ownerBrowser((cmd) =>
      cmd === "holdField" ? { ...frameHeld, type: "date" } : {});
    const year = seatTools.secretCreate(browser, { site: "example", kind: "birth-year" });
    await expect(seatTools.secretFill(browser, year.handle)).rejects.toMatchObject({
      code: "focused_field_not_supported",
    });
    const formatted = seatTools.secretCreate(browser, { site: "example", kind: "birth-date", dateFormat: "DD/MM/YYYY" });
    await expect(seatTools.secretFill(browser, formatted.handle)).rejects.toMatchObject({ code: "date_format_unused" });
    expect(vault.reads).toEqual([]);
    const date = seatTools.secretCreate(browser, { site: "example", kind: "birth-date" });
    await expect(seatTools.secretFill(browser, date.handle)).resolves.toEqual({ filled: true });
    expect(calls.at(-1)).toMatchObject({ cmd: "fillField", args: { value: "2000-02-29", nativeBirthDate: true } });
  });

  it("picks a dropdown option only for a birthday part, and nothing else goes into a dropdown", async () => {
    vault.stored.set("/company/owner/birth-date", "1990-07-04");
    const select = ownerBrowser((cmd) => (cmd === "holdField" ? { ...frameHeld, type: "select" } : {}));
    const month = seatTools.secretCreate(select.browser, { site: "example", kind: "birth-month" });
    expect(await seatTools.secretFill(select.browser, month.handle)).toEqual({ filled: true });
    expect(select.calls[1]?.args).toMatchObject({ value: "7", part: "month" });
    const name = seatTools.secretCreate(select.browser, { site: "example", kind: "owner-name" });
    await expect(seatTools.secretFill(select.browser, name.handle)).rejects.toMatchObject({ code: "focused_field_not_supported" });
    const email = ownerBrowser((cmd) => (cmd === "holdField" ? { ...frameHeld, type: "email" } : {}));
    const day2 = seatTools.secretCreate(email.browser, { site: "example", kind: "birth-day" });
    await expect(seatTools.secretFill(email.browser, day2.handle)).rejects.toMatchObject({ code: "focused_field_not_supported" });
  });

  it("types all three birth parts into split text, number and phone fields (#42)", async () => {
    vault.stored.set("/company/owner/birth-date", "1990-07-04");
    for (const [kind, type, value, part] of [["birth-day", "text", "4", "day"], ["birth-month", "text", "7", "month"], ["birth-year", "text", "1990", "year"], ["birth-year", "number", "1990", "year"], ["birth-month", "tel", "7", "month"]] as const) {
      const field = ownerBrowser((cmd) => (cmd === "holdField" ? { ...frameHeld, type } : {}));
      const { handle } = seatTools.secretCreate(field.browser, { site: "example", kind });
      expect(await seatTools.secretFill(field.browser, handle)).toEqual({ filled: true });
      expect(field.calls[1]?.args).toMatchObject({ value, part });
    }
  });

  it("picks a birth part from an open custom list, and nothing else goes into one", async () => {
    vault.stored.set("/company/owner/birth-date", "1990-07-04");
    const list = ownerBrowser((cmd) => (cmd === "holdField" ? { ...held, type: "listbox" } : {}));
    const month = seatTools.secretCreate(list.browser, { site: "example", kind: "birth-month" });
    expect(await seatTools.secretFill(list.browser, month.handle)).toEqual({ filled: true });
    expect(list.calls[1]?.args).toMatchObject({ value: "7", part: "month" });
    for (const kind of ["owner-name", "phone", "birth-date"] as const) {
      const other = seatTools.secretCreate(list.browser, { site: "example", kind });
      await expect(seatTools.secretFill(list.browser, other.handle)).rejects.toMatchObject({ code: "focused_field_not_supported" });
    }
  });

  it("refuses owner kinds the company names no item for, and a stray dateFormat", () => {
    const { browser } = fakeBrowser(SITE, () => ({}));
    for (const kind of ["owner-name", "phone", "birth-date", "birth-day"] as const)
      expect(() => seatTools.secretCreate(browser, { site: "example", kind })).toThrow(expect.objectContaining({ code: "vault_field_not_configured" }));
    const partial = { ...browser, owner: () => ({ phone: "/company/owner/phone" }) };
    expect(seatTools.secretCreate(partial, { site: "example", kind: "phone" }).handle).toBeTypeOf("string");
    expect(() => seatTools.secretCreate(partial, { site: "example", kind: "birth-date" })).toThrow(expect.objectContaining({
      code: "vault_field_not_configured", message: expect.stringContaining("no owner birth date item") }));
    const owner = ownerBrowser(() => ({}));
    expect(() => seatTools.secretCreate(owner.browser, { site: "example", kind: "phone", dateFormat: "MM/DD/YYYY" })).toThrow(expect.objectContaining({ code: "date_format_unused" }));
  });
});

describe("card fill", () => {
  const CARD: SiteSignInConfig = {
    ...SITE,
    vaultPaths: { ...SITE.vaultPaths, card: "/company/example/card" },
  };
  const cardField = (into: string) => ({ ...held, cardField: into });
  afterEach(() => {
    vault.cardReads.length = 0;
    vault.cardMissing.clear();
    vault.cardValues.clear();
  });

  it("fills each card kind from its own field into the matching card field, never returning it", async () => {
    const cases = [
      ["card-number", "cc-number", "4000000000000000"],
      ["card-expiry", "cc-exp", "07 / 31"],
      ["card-cvc", "cc-csc", "123"],
      ["card-name", "cc-name", "Fake Holder"],
    ] as const;
    for (const [kind, into, value] of cases) {
      const { browser, calls, notes } = fakeBrowser(CARD, (cmd) =>
        cmd === "holdField" ? cardField(into) : {},
      );
      const readsBefore = vault.cardReads.length;
      const { handle } = seatTools.secretCreate(browser, { site: "example", kind });
      // Creating a handle reads nothing; only the fill reads the card.
      expect(vault.cardReads.length).toBe(readsBefore);
      const result = await seatTools.secretFill(browser, handle);
      expect(result).toEqual({ filled: true });
      expect(calls.map((call) => call.cmd)).toEqual(["holdField", "fillField"]);
      expect(calls[1]?.args.value).toBe(value);
      expect(notes).toEqual([["co", "seat-a", "example", "fill_done", kind]]);
      expect(JSON.stringify({ result, notes })).not.toMatch(/4000|123|Fake Holder|07/);
    }
    expect(vault.cardReads).toEqual([
      { path: "/company/example/card", field: "number" },
      { path: "/company/example/card", field: "expiryMonth" },
      { path: "/company/example/card", field: "expiryYear" },
      { path: "/company/example/card", field: "cvc" },
      { path: "/company/example/card", field: "cardholder" },
    ]);
    // Login reads never touch the card item.
    expect(vault.reads).toEqual([]);
  });

  it("refuses a card kind without a card path, and never maps a login kind to it", () => {
    const { browser } = fakeBrowser(SITE, () => ({}));
    expect(() => seatTools.secretCreate(browser, { site: "example", kind: "card-number" })).toThrow(
      expect.objectContaining({ code: "vault_field_not_configured" }),
    );
    for (const kind of ["email", "password", "code"] as const)
      expect(JSON.stringify(seatTools.secretRead(CARD, kind) ?? null)).not.toContain("/card");
    expect(seatTools.secretRead(CARD, "card-number")).toBeUndefined();
  });

  it("puts card values only into their card field, and nothing else into a card field", async () => {
    const tries = [
      ["card-number", { ...held }, "card_field_mismatch"],
      ["card-number", cardField("cc-csc"), "card_field_mismatch"],
      ["card-cvc", { ...held, type: "password", cardField: "cc-csc" }, "focused_field_not_supported"],
      ["email", cardField("cc-number"), "card_field_mismatch"],
      ["password", { ...held, type: "password", cardField: "cc-csc" }, "card_field_mismatch"],
    ] as const;
    for (const [kind, field, code] of tries) {
      const { browser, calls } = fakeBrowser(CARD, (cmd) => (cmd === "holdField" ? field : {}));
      const { handle } = seatTools.secretCreate(browser, { site: "example", kind });
      await expect(seatTools.secretFill(browser, handle)).rejects.toMatchObject({ code });
      expect(calls.map((call) => call.cmd)).toEqual(["holdField"]);
    }
    expect(vault.cardReads).toEqual([]);
    expect(vault.reads).toEqual([]);
  });

  it("refuses a card field off the allowed origins before reading the card", async () => {
    const { browser } = fakeBrowser(CARD, (cmd) =>
      cmd === "holdField" ? { ...cardField("cc-number"), origin: "https://evil.example.test" } : {},
    );
    const { handle } = seatTools.secretCreate(browser, { site: "example", kind: "card-number" });
    await expect(seatTools.secretFill(browser, handle)).rejects.toMatchObject({
      code: "origin_not_allowed",
    });
    expect(vault.cardReads).toEqual([]);
  });

  it("refuses a missing card field with card_field_missing and fills nothing", async () => {
    vault.cardMissing.add("expiryYear");
    const { browser, calls } = fakeBrowser(CARD, (cmd) =>
      cmd === "holdField" ? cardField("cc-exp") : {},
    );
    const { handle } = seatTools.secretCreate(browser, { site: "example", kind: "card-expiry" });
    await expect(seatTools.secretFill(browser, handle)).rejects.toMatchObject({
      code: "card_field_missing",
    });
    expect(calls.map((call) => call.cmd)).toEqual(["holdField"]);
  });

  it("pads a one-digit expiry month and refuses an expiry that is not a month and year", async () => {
    const fill = async () => {
      const { browser, calls } = fakeBrowser(CARD, (cmd) =>
        cmd === "holdField" ? cardField("cc-exp") : {},
      );
      const { handle } = seatTools.secretCreate(browser, { site: "example", kind: "card-expiry" });
      return { result: seatTools.secretFill(browser, handle), calls };
    };
    vault.cardValues.set("expiryMonth", "7");
    const padded = await fill();
    await expect(padded.result).resolves.toEqual({ filled: true });
    expect(padded.calls[1]?.args.value).toBe("07 / 31");
    for (const [month, year] of [["13", "2031"], ["0", "2031"], ["July", "2031"], ["07", "331"]]) {
      vault.cardValues.set("expiryMonth", month!);
      vault.cardValues.set("expiryYear", year!);
      const bad = await fill();
      await expect(bad.result).rejects.toMatchObject({ code: "card_field_missing" });
      expect(bad.calls.map((call) => call.cmd)).toEqual(["holdField"]);
    }
  });
});

describe("password change", () => {
  const pwField = { ...held, type: "password" };
  const promoted = { promoted: true as const, path: "/company/example/login", removed: "x" };

  it("18-A generates the new password once, at most 20 characters, so a confirm field gets the same one", async () => {
    const { browser, calls, notes } = fakeBrowser(CHANGE, (cmd) =>
      cmd === "holdField" ? pwField : {},
    );
    for (let fill = 0; fill < 2; fill++) {
      const { handle } = seatTools.secretCreate(browser, { site: "example", kind: "new-password" });
      const result = await seatTools.secretFill(browser, handle);
      expect(result).toEqual({ filled: true });
    }
    expect(vault.writes).toHaveLength(1);
    const { path, value } = vault.writes[0] as { path: string; value: string };
    expect(path).toMatch(/^\/company\/example\/login-next-staged\/\d{8}-[0-9a-f]{6}$/);
    expect(value).toMatch(/^[A-Za-z0-9_-]{16}[A-Z][a-z][2-9][!#%+=?@]$/);
    expect(value.length).toBeLessThanOrEqual(20);
    const fills = calls.filter((call) => call.cmd === "fillField");
    expect(fills.map((call) => call.args.value)).toEqual([value, value]);
    expect(notes.map((note) => note[4])).toEqual(["new-password", "new-password"]);
  });

  it("refuses a new password outside a password field and on sites without a change", async () => {
    const text = fakeBrowser(CHANGE, (cmd) => (cmd === "holdField" ? held : {}));
    const { handle } = seatTools.secretCreate(text.browser, {
      site: "example",
      kind: "new-password",
    });
    await expect(seatTools.secretFill(text.browser, handle)).rejects.toMatchObject({
      code: "focused_field_not_supported",
    });
    expect(vault.reads).toEqual([]);
    const plain = fakeBrowser(SITE, () => pwField);
    expect(() =>
      seatTools.secretCreate(plain.browser, { site: "example", kind: "new-password" }),
    ).toThrow(expect.objectContaining({ code: "vault_field_not_configured" }));
    await expect(seatTools.passwordSave(plain.browser, {}, "example")).rejects.toMatchObject({
      code: "password_change_not_configured",
    });
    const { runsOn: _, ...rest } = CHANGE;
    const mac = fakeBrowser({ ...rest, runsOn: "mac" }, () => pwField);
    expect(() =>
      seatTools.secretCreate(mac.browser, { site: "example", kind: "new-password" }),
    ).toThrow(expect.objectContaining({ code: "site_not_on_turnless_browser" }));
    await expect(seatTools.passwordSave(mac.browser, {}, "example")).rejects.toMatchObject({
      code: "site_not_on_turnless_browser",
    });
  });

  it("saves into the login item only after a new-password fill, once", async () => {
    const { browser } = fakeBrowser(CHANGE, (cmd) => (cmd === "holdField" ? pwField : {}));
    const promotes: unknown[] = [];
    const provider = {
      promoteSitePassword: async (input: unknown) => {
        promotes.push(input);
        return promoted;
      },
    };
    await expect(seatTools.passwordSave(browser, provider, "example")).rejects.toMatchObject({
      code: "new_password_not_filled",
    });
    const { handle } = seatTools.secretCreate(browser, { site: "example", kind: "new-password" });
    await seatTools.secretFill(browser, handle);
    await expect(seatTools.passwordSave(browser, undefined, "example")).rejects.toMatchObject({
      code: "password_save_unavailable",
    });
    const failing = {
      promoteSitePassword: async () => {
        throw new Error("vault refused");
      },
    };
    await expect(seatTools.passwordSave(browser, failing, "example")).rejects.toMatchObject({
      code: "password_save_failed",
    });
    expect(await seatTools.passwordSave(browser, provider, "example")).toEqual({
      saved: true,
      path: "/company/example/login",
    });
    const first = (vault.writes[0] as { path: string }).path;
    expect(first).toMatch(/^\/company\/example\/login-next-staged\/\d{8}-[0-9a-f]{6}$/);
    // The failed save kept the same staging path for its retry.
    expect(promotes).toEqual([{ threadId: "seat-a", siteId: "example", pendingPath: first }]);
    await expect(seatTools.passwordSave(browser, provider, "example")).rejects.toMatchObject({
      code: "new_password_not_filled",
    });
    // The next rotation stages at a new path: ActAs retires the deleted one.
    const next = seatTools.secretCreate(browser, { site: "example", kind: "new-password" });
    await seatTools.secretFill(browser, next.handle);
    expect(vault.writes).toHaveLength(2);
    const second = (vault.writes[1] as { path: string }).path;
    expect(second).toMatch(/^\/company\/example\/login-next-staged\/\d{8}-[0-9a-f]{6}$/);
    expect(second).not.toBe(first);
    await seatTools.passwordSave(browser, provider, "example");
    expect(promotes.at(-1)).toEqual({ threadId: "seat-a", siteId: "example", pendingPath: second });
  });
});

describe("key capture", () => {
  const page = (cmd: string, args: Record<string, unknown>) =>
    cmd === "where"
      ? { origin: held.origin }
      : cmd === "scanKeys"
        ? args.baseline
          ? { key: "fake_key_from_page" }
          : { fingerprints: ["f1"] }
        : {};

  it("keeps an arm through an eleven-minute step-up and expires it after twenty minutes", async () => {
    let now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const { browser, calls } = fakeBrowser(SITE, page);
      const path = "/company/example/api-key";
      const armed = await seatTools.keyCaptureArm(browser, { site: "example", path });
      now += 11 * 60_000;
      await expect(seatTools.keyCapture(browser, "example")).resolves.toEqual({ stored: true, path });
      expect(Date.parse(armed.expiresAt)).toBe(now + 9 * 60_000);
      expect(calls.at(-1)?.args).toMatchObject({ baseline: ["f1"], origin: held.origin });
      await seatTools.keyCaptureArm(browser, { site: "example", path });
      now += 20 * 60_000;
      await expect(seatTools.keyCapture(browser, "example")).rejects.toMatchObject({ code: "key_capture_not_armed" });
      expect(vault.writes).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("stores a newly revealed TOTP into only the configured login and checks it privately", async () => {
    const {browser, notes}=fakeBrowser(SITE,(cmd,args) => cmd === "scanEnrollment" ? args.baseline ? {value:"JBSWY3DPEHPK3PXP",tabId:17} : {fingerprints:["f1"],tabId:17} : page(cmd,args));
    await seatTools.keyCaptureArm(browser,{site:"example",path:"/company/example/login",what:"totp"});
    expect(await seatTools.keyCapture(browser,"example")).toEqual({stored:true,path:"/company/example/login"});
    expect(vault.writes).toEqual([{path:"/company/example/login",totp:"JBSWY3DPEHPK3PXP"}]);
    expect(vault.reads).toContainEqual({path:"/company/example/login",action:"totp:code"});
    expect(JSON.stringify(notes)).not.toContain("JBSWY3DPEHPK3PXP");
  });

  it("refuses an enrollment path other than the configured login", async () => {
    const {browser}=fakeBrowser(SITE,page);
    await expect(seatTools.keyCaptureArm(browser,{site:"example",path:"/company/example/other",what:"totp"})).rejects.toMatchObject({code:"vault_path_invalid"});
  });

  it("passes recovery codes only to the configured login and never returns them", async () => {
    const {browser,calls}=fakeBrowser(SITE,(cmd,args) => cmd === "scanEnrollment" ? args.baseline ? {value:["ABCDEF-123456","FEDCBA-654321"],tabId:17} : {fingerprints:["f1"],tabId:17} : page(cmd,args));
    await seatTools.keyCaptureArm(browser,{site:"example",path:"/company/example/login",what:"backup-codes"});
    expect(await seatTools.keyCapture(browser,"example")).toEqual({stored:true,path:"/company/example/login"});
    expect(calls.findLast(call => call.cmd === "scanEnrollment")?.args).toMatchObject({tabId:17,what:"backup-codes",baseline:["f1"]});
    expect(calls.at(-1)).toMatchObject({cmd:"finishEnrollment",args:{tabId:17}});
    expect(vault.writes).toEqual([{path:"/company/example/login",backupCodes:["ABCDEF-123456","FEDCBA-654321"]}]);
  });

  it.each(["ABCD-1234", "1234 5678"])("stores a single recovery code exactly as shown: %s", async code => {
    const {browser}=fakeBrowser(SITE,(cmd,args) => cmd === "scanEnrollment" ? args.baseline ? {value:[code],tabId:17} : {fingerprints:["f1"],tabId:17} : page(cmd,args));
    await seatTools.keyCaptureArm(browser,{site:"example",path:"/company/example/login",what:"backup-codes"});
    expect(await seatTools.keyCapture(browser,"example")).toEqual({stored:true,path:"/company/example/login"});
    expect(vault.writes).toEqual([{path:"/company/example/login",backupCodes:[code]}]);
  });

  it("does not retry a TOTP write after an uncertain result", async () => {
    const {browser}=fakeBrowser(SITE,(cmd,args) => cmd === "scanEnrollment" ? args.baseline ? {value:"JBSWY3DPEHPK3PXP",tabId:17} : {fingerprints:["f1"],tabId:17} : page(cmd,args));
    await seatTools.keyCaptureArm(browser,{site:"example",path:"/company/example/login",what:"totp"});
    vault.refuseWrite = true;
    await expect(seatTools.keyCapture(browser,"example")).rejects.toMatchObject({code:"enrollment_write_uncertain"});
    vault.refuseWrite = false;
    await expect(seatTools.keyCapture(browser,"example")).rejects.toMatchObject({code:"key_capture_not_armed"});
    expect(vault.writes).toEqual([]);
  });

  it("reports a saved seed if the internal authenticator check fails", async () => {
    const {browser}=fakeBrowser(SITE,(cmd,args) => cmd === "scanEnrollment" ? args.baseline ? {value:"JBSWY3DPEHPK3PXP",tabId:17} : {fingerprints:["f1"],tabId:17} : page(cmd,args));
    await seatTools.keyCaptureArm(browser,{site:"example",path:"/company/example/login",what:"totp"});
    vault.missing.add("/company/example/login");
    await expect(seatTools.keyCapture(browser,"example")).rejects.toMatchObject({code:"totp_check_failed"});
    expect(vault.writes).toHaveLength(1);
    await expect(seatTools.keyCapture(browser,"example")).rejects.toMatchObject({code:"key_capture_not_armed"});
  });

  it.each(["otpauth://totp/Test?secret=JBSWY3DPEHPK3PXP&digits=8", "JBSWY3DPEHPK3PXPZ"])("rejects an invalid TOTP before writing", async value => {
    const {browser}=fakeBrowser(SITE,(cmd,args) => cmd === "scanEnrollment" ? args.baseline ? {value,tabId:17} : {fingerprints:["f1"],tabId:17} : page(cmd,args));
    await seatTools.keyCaptureArm(browser,{site:"example",path:"/company/example/login",what:"totp"});
    await expect(seatTools.keyCapture(browser,"example")).rejects.toMatchObject({code:"page_key_not_found"});
    expect(vault.writes).toEqual([]);
  });

  it("refuses payment and non-canonical vault paths", async () => {
    const { browser } = fakeBrowser(SITE, page);
    for (const path of [
      "/company/payments/card",
      "/a/payment-card-1",
      "relative",
      "/a/../b",
      "/a/",
    ])
      await expect(
        seatTools.keyCaptureArm(browser, { site: "example", path }),
      ).rejects.toMatchObject({
        code: "vault_path_invalid",
      });
  });

  it("stores the one new key and returns only the path", async () => {
    const { browser, calls, notes } = fakeBrowser(SITE, page);
    await expect(seatTools.keyCapture(browser, "example")).rejects.toMatchObject({
      code: "key_capture_not_armed",
    });
    await seatTools.keyCaptureArm(browser, { site: "example", path: "/company/example/api-key" });
    const result = await seatTools.keyCapture(browser, "example");
    expect(result).toEqual({ stored: true, path: "/company/example/api-key" });
    expect(calls.at(-1)?.args).toMatchObject({ baseline: ["f1"], origin: held.origin });
    expect(vault.writes).toEqual([
      { path: "/company/example/api-key", value: "fake_key_from_page" },
    ]);
    expect(notes).toEqual([
      ["co", "seat-a", "example", "key_capture_armed"],
      ["co", "seat-a", "example", "key_saved", "/company/example/api-key"],
    ]);
    expect(JSON.stringify(notes)).not.toContain("fake_key_from_page");
    await expect(seatTools.keyCapture(browser, "example")).rejects.toMatchObject({
      code: "key_capture_not_armed",
    });
  });

  it("keeps the arming when the page refuses the scan", async () => {
    let refuse = true;
    const { browser } = fakeBrowser(SITE, (cmd, args) => {
      if (cmd === "scanKeys" && args.baseline && refuse) {
        refuse = false;
        throw Object.assign(new Error("page_key_ambiguous"), { code: "page_key_ambiguous" });
      }
      return page(cmd, args);
    });
    await seatTools.keyCaptureArm(browser, { site: "example", path: "/company/example/api-key" });
    await expect(seatTools.keyCapture(browser, "example")).rejects.toMatchObject({
      code: "page_key_ambiguous",
    });
    await expect(seatTools.keyCapture(browser, "example")).resolves.toEqual({
      stored: true,
      path: "/company/example/api-key",
    });
  });

  it("keeps the arming when the vault refuses the write", async () => {
    const { browser } = fakeBrowser(SITE, page);
    await seatTools.keyCaptureArm(browser, { site: "example", path: "/company/example/api-key" });
    vault.refuseWrite = true;
    await expect(seatTools.keyCapture(browser, "example")).rejects.toMatchObject({
      code: "vault_host_grant",
    });
    await expect(seatTools.keyCapture(browser, "example")).resolves.toEqual({
      stored: true,
      path: "/company/example/api-key",
    });
  });
});

describe("emailed link", () => {
  const LINKED: SiteSignInConfig = {
    ...SITE,
    verification: {
      kind: "link",
      connection: "mail-links",
      inboxId: "eml_00000000",
      sender: "verify@example.test",
      urlHost: "dashboard.example.test",
      urlPathPrefix: "/verify/",
    },
  };
  const LINK = "https://dashboard.example.test/verify/fake-token-0000";
  const page = (cmd: string) =>
    cmd === "where" ? { origin: "https://dashboard.example.test" } : { clicked: true, opened: true };
  function fakeProvider(consume: () => Promise<Uint8Array>) {
    const created: Array<Record<string, unknown>> = [];
    const revoked: string[] = [];
    return {
      created,
      revoked,
      provider: {
        create: async (input: Record<string, unknown>) => {
          created.push(input);
          return { providerHandle: "ph" };
        },
        consume,
        revoke: async (handle: string) => {
          revoked.push(handle);
          return true;
        },
      } as unknown as LinkProvider,
    };
  }

  it("looks up the last 15 minutes' mail, opens it as a new tab and never returns it", async () => {
    const { browser, calls, notes } = fakeBrowser(LINKED, page);
    const { provider, created, revoked } = fakeProvider(async () => Buffer.from(LINK));
    const before = Date.now();
    const result = await seatTools.secretOpenLink(browser, provider, "portal");
    expect(result).toEqual({ opened: true });
    expect(JSON.stringify(result)).not.toContain("fake-token");
    expect(created[0]).toMatchObject({
      flow: "site-sign-in",
      siteId: "portal",
      kind: "verification-link",
      accountRef: "acct",
      origin: "https://dashboard.example.test",
    });
    expect(Date.parse(created[0]!.codeAfter as string)).toBeGreaterThanOrEqual(before - 15 * 60_000);
    expect(Date.parse(created[0]!.codeAfter as string)).toBeLessThan(before - 14 * 60_000);
    expect(calls.at(-1)).toMatchObject({ cmd: "goto", args: { site: "portal", url: LINK, privateLink: true } });
    expect(revoked).toEqual(["ph"]);
    expect(notes.at(-1)).toEqual(["co", "seat-a", "portal", "link_opened"]);
  });

  it("needs a link entry and a provider", async () => {
    const { browser } = fakeBrowser(LINKED, page);
    const { provider, created } = fakeProvider(async () => Buffer.from(LINK));
    await expect(seatTools.secretOpenLink(browser, undefined, "portal")).rejects.toMatchObject({
      code: "link_unavailable",
    });
    const plain = fakeBrowser(SITE, page);
    await expect(
      seatTools.secretOpenLink(plain.browser, provider, "portal"),
    ).rejects.toMatchObject({ code: "link_not_configured" });
    expect(created).toHaveLength(0);
  });

  it("reports a failed lookup by category only and still revokes the mail copy", async () => {
    const { browser, calls } = fakeBrowser(LINKED, page);
    const failure = Object.assign(new Error(`lookup ${LINK}`), {
      category: "mail_result_invalid",
      providerErrorCode: "LINK_NO_MAIL_AFTER",
    });
    const { provider, revoked } = fakeProvider(async () => {
      throw failure;
    });
    const refused = await seatTools.secretOpenLink(browser, provider, "portal").catch((e) => e);
    expect(refused).toMatchObject({ code: "link_failed" });
    expect(refused.message).toBe(
      "The mail link lookup failed (mail_result_invalid, LINK_NO_MAIL_AFTER); nothing was opened.",
    );
    expect(revoked).toEqual(["ph"]);
    expect(calls.some((call) => call.cmd === "goto")).toBe(false);
  });

  it.each(["TimeoutError", "AbortError", "TypeError"])("names a safe transport error %s without exposing its message", async (name) => {
    const { browser } = fakeBrowser(LINKED, page);
    const failure = Object.assign(new Error(LINK), { category: "mail_lookup_unavailable", providerErrorName: name });
    const { provider } = fakeProvider(async () => { throw failure; });
    const refused = await seatTools.secretOpenLink(browser, provider, "portal").catch((e) => e);
    expect(refused.message).toBe(`The mail link lookup failed (mail_lookup_unavailable, ${name}); nothing was opened.`);
    expect(refused.message).not.toContain(LINK);
  });

  it("names the real provider's timeout without exposing its message", async () => {
    const configured = { ...LINKED, verification: { kind: "link" as const, connection: "mail-links", inboxId: "eml_00000000", sender: "verify@example.test", subject: "Synthetic", urlHost: "dashboard.example.test", urlPathPrefix: "/verify/" } };
    const { browser } = fakeBrowser(configured, page);
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "synthetic-only-capability", purposeConfig: { sites: { portal: configured } },
      fetch: async (input, init) => {
        if (String(input) === "http://127.0.0.1/custody") return new Response(JSON.stringify({ result: String(init?.body).includes("revoke-host-copy") ? { revoked: true, provider401: true } : { token: "synthetic-copy-token-value", copyId: "10000000-0000-4000-8000-000000000002", identityId: "10000000-0000-4000-8000-000000000001", expiresAt: new Date(Date.now() + 300_000).toISOString() } }), { status: 200 });
        throw new DOMException(LINK, "TimeoutError");
      } });
    const refused = await seatTools.secretOpenLink(browser, provider, "portal").catch((error) => error);
    expect(refused.message).toBe("The mail link lookup failed (mail_lookup_unavailable, TimeoutError); nothing was opened."); expect(refused.message).not.toContain(LINK);
  });

  it("does not open a link after cancellation and revokes its copy", async () => {
    const { browser, calls } = fakeBrowser(LINKED, page); const controller = new AbortController();
    const { provider, revoked } = fakeProvider(async () => { controller.abort(); return Buffer.from(LINK); });
    await expect(seatTools.secretOpenLink(browser, provider, "portal", controller.signal)).rejects.toBeDefined();
    expect(revoked).toEqual(["ph"]); expect(calls.some((call) => call.cmd === "goto")).toBe(false);
  });

  it("opens a given page of the site as its new tab", async () => {
    const { browser, calls } = fakeBrowser(LINKED, page);
    expect(await seatTools.openSite(browser, "portal", LINK)).toMatchObject({ site: "portal", reused: false });
    expect(calls).toEqual([{ cmd: "goto", args: expect.objectContaining({ site: "portal", url: LINK }) }]);
    expect(calls[0]?.args).not.toHaveProperty("privateLink");
    await seatTools.openSite(browser, "portal");
    expect(calls).toHaveLength(1);
  });

  it("closes the newest tab through the page step", async () => {
    const { browser, calls } = fakeBrowser(SITE, () => ({ closed: true, tabsLeft: 1 }));
    expect(await seatTools.closeTab(browser, "portal")).toEqual({ closed: true, tabsLeft: 1 });
    expect(calls[0]).toMatchObject({ cmd: "closeNewest", args: { site: "portal" } });
  });
});

describe("allow list", () => {
  it("routes select through the calling seat and its site's origin allowlist", async () => {
    const { browser, calls } = fakeBrowser(SITE, () => ({ selected: true }));
    expect(
      await seatTools.select(browser, { site: "example", x: 12, y: 18, option: "Workspace" }),
    ).toEqual({ selected: true });
    expect(calls).toEqual([
      {
        cmd: "select",
        args: expect.objectContaining({
          seat: "seat-a",
          site: "example",
          x: 12,
          y: 18,
          option: "Workspace",
          allow: originPatterns(SITE.allowedOrigins),
        }),
      },
    ]);
  });

  it("sends the site's current allowed origins with every step, so a site.put reaches open tabs", async () => {
    let config = SITE;
    const { browser, calls } = fakeBrowser(SITE, () => ({ scrolled: true }));
    const live = { ...browser, siteConfig: () => config };
    await seatTools.scroll(live, { site: "example", x: 1, y: 1, dx: 0, dy: 100 });
    expect(calls.at(-1)?.args.allow).toEqual(originPatterns(SITE.allowedOrigins));
    config = { ...SITE, allowedOrigins: [...SITE.allowedOrigins, "https://access.example.test"] };
    await seatTools.scroll(live, { site: "example", x: 1, y: 1, dx: 0, dy: 100 });
    expect(calls.at(-1)?.args.allow).toEqual(originPatterns(config.allowedOrigins));
  });
});

describe("saved sessions", () => {
  it("keeps server and desktop login/session pairing in parity", () => {
    for (const [login, session] of [
      ["/company/example/login", "/company/example/session"],
      ["/company/example/login-b-12", "/company/example/session-b-12"],
      ["/company/example/login-", undefined],
      ["/company/example/login-b_12", undefined],
      ["/company/example/login-b.c", undefined],
      ["/company/example/loginb", undefined],
      ["/company/example/login-next", undefined],
      ["/company/example/login-next-20261102-abcdef", undefined],
      ["/company/example/login-b-next", undefined],
      ["/company/example/login-b-next-20261102-abcdef", undefined],
    ] as const) {
      expect(seatTools.sessionPath({ ...SITE, vaultPaths: { login } })).toBe(session);
      expect(isLoginPath(login)).toBe(session !== undefined);
      if (session) {
        expect(sessionLoginPath(session)).toBe(login);
        const site = { accountRef: "synthetic", startUrl: "https://example.test/", allowedOrigins: ["https://example.test"], vaultPaths: { login: "/other/site/login", card: session } };
        expect(decodeComputerUsePurposeConfig({ sites: { example: site } })).toBeUndefined();
      }
    }
    for (const session of ["/company/example/session-", "/company/example/session-b_12", "/company/example/session-b.c", "/company/example/sessionb", "/company/example/session-next", "/company/example/session-next-20261102-abcdef", "/company/example/session-b-next", "/company/example/session-b-next-20261102-abcdef"])
      expect(sessionLoginPath(session)).toBeUndefined();
  });
  const SESSION = "/company/example/session";
  const exported = {
    cookies: [
      {
        name: "sid",
        value: "fake-session-0000",
        domain: ".example.test",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
    ],
    origins: [
      {
        origin: "https://dashboard.example.test",
        localStorage: [{ name: "theme", value: "dark" }],
      },
    ],
    userAgent: "FakeAgent/1",
  };
  const page = (cmd: string) =>
    cmd === "holdField" ? held : cmd === "exportSession" ? exported : cmd === "restoreStorage" ? { written: 1 } : {};

  it("keeps the latest storage when a pending save is followed by navigation and an off-origin close", async () => {
    vi.useFakeTimers();
    let onStart = true;
    let rotation = 0;
    let restoredLatest = false;
    const fixture = fakeBrowser(SITE, (cmd, args) => {
      if (cmd === "holdField") return held;
      if (cmd === "exportSession") return {
        ...exported,
        origins: onStart ? [{ ...exported.origins[0], localStorage: [{ name: "fixture", value: String(rotation) }] }] : [],
      };
      if (cmd === "click") { onStart = false; return { clicked: true }; }
      if (cmd === "restoreStorage") {
        restoredLatest = (args.localStorage as Array<{ value: string }>)[0]?.value === String(rotation);
        return { written: 1 };
      }
      return {};
    });
    await seatTools.openSite(fixture.browser, "example");
    const handle = seatTools.secretCreate(fixture.browser, { site: "example", kind: "email" }).handle;
    await seatTools.secretFill(fixture.browser, handle);
    rotation = 1;
    await seatTools.click(fixture.browser, { site: "example", x: 1, y: 1 });
    await seatTools.closeSite(fixture.browser, "example");
    onStart = true;
    const reopened = await seatTools.openSite(fixture.browser, "example");
    expect(restoredLatest).toBe(true);
    expect(reopened).toMatchObject({ sessionRestored: true, storageRestored: 1 });
  });

  it("drops what ActAs's session check would refuse and names what still can't be saved", () => {
    const start = SITE.startUrl;
    const cookie = { ...exported.cookies[0]! };
    const state = (cookies: unknown[], origins: unknown[] = []) =>
      seatTools.sessionStorageState({ cookies, origins }, start);
    const failed = (cookies: unknown[], origins: unknown[] = []) => {
      try {
        state(cookies, origins);
      } catch (error) {
        return (error as { code?: string }).code;
      }
      return "saved";
    };
    // A host-only cookie and a parent-domain one ActAs counts as one: the host-only one stays.
    const hostOnly = { ...cookie, domain: "dashboard.example.test", value: "host-only" };
    const parent = { ...cookie, domain: ".dashboard.example.test", value: "parent" };
    expect(state([parent, hostOnly])).toEqual({
      storageState: { cookies: [hostOnly], origins: [] },
      dropped: { cookies: 1, storage: 0 },
    });
    expect(state([hostOnly, parent]).storageState.cookies).toEqual([hostOnly]);
    expect(failed([hostOnly, { ...hostOnly, domain: "Dashboard.example.test" }])).toBe(
      "session_cookie_duplicate",
    );
    // Each cookie ActAs would refuse is dropped, counted, never named.
    const refused = [
      { ...cookie, name: "" },
      { ...cookie, name: "a\u0001b" },
      { ...cookie, name: "n".repeat(1025) },
      { ...cookie, value: "v".repeat(65537) },
      { ...cookie, value: "a\0b" },
      { ...cookie, domain: "" },
      { ...cookie, domain: ".example.test\n" },
      { ...cookie, domain: ".other.test" },
      { ...cookie, path: "" },
      { ...cookie, path: "nested" },
      { ...cookie, path: "/a\tb" },
      { ...cookie, expires: Number.POSITIVE_INFINITY },
      { ...cookie, expires: Number.NaN },
      { ...cookie, expires: -2 },
      { ...cookie, expires: "-1" },
      { ...cookie, sameSite: "unspecified" },
      { ...cookie, sameSite: undefined },
      { ...cookie, httpOnly: "true" },
      { ...cookie, partitionKey: "https://dashboard.example.test" },
      null,
    ];
    expect(state([...refused, cookie])).toEqual({
      storageState: { cookies: [cookie], origins: [] },
      dropped: { cookies: refused.length, storage: 0 },
    });
    // Unknown fields don't reach ActAs, which refuses them.
    expect(state([{ ...cookie, size: 10 }]).storageState.cookies).toEqual([cookie]);
    expect(
      state(Array.from({ length: 512 }, (_, i) => ({ ...cookie, name: `c${i}` }))).storageState
        .cookies,
    ).toHaveLength(512);
    expect(failed(Array.from({ length: 513 }, (_, i) => ({ ...cookie, name: `c${i}` })))).toBe(
      "session_too_many_cookies",
    );

    // localStorage: only the start origin, one copy of a name, within ActAs's sizes.
    const origin = "https://dashboard.example.test";
    expect(
      state(
        [],
        [
          { origin: "https://other.example.test", localStorage: [{ name: "x", value: "1" }] },
          {
            origin,
            localStorage: [
              { name: "theme", value: "dark" },
              { name: "theme", value: "light" },
              { name: "k".repeat(1025), value: "1" },
              { name: "big", value: "v".repeat(65537) },
              { name: "", value: "empty name is allowed" },
            ],
          },
          { origin, localStorage: [{ name: "again", value: "1" }] },
        ],
      ),
    ).toEqual({
      storageState: {
        cookies: [],
        origins: [
          {
            origin,
            localStorage: [
              { name: "theme", value: "dark" },
              { name: "", value: "empty name is allowed" },
            ],
          },
        ],
      },
      dropped: { cookies: 0, storage: 5 },
    });
    const items = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ name: `k${i}`, value: "1" }));
    expect(state([], [{ origin, localStorage: items(512) }]).storageState.origins).toHaveLength(1);
    expect(failed([], [{ origin, localStorage: items(513) }])).toBe(
      "session_too_many_storage_items",
    );
  });

  it("saves only what ActAs accepts and notes the counts it dropped, or fails with the named reason", async () => {
    const cookie = exported.cookies[0]!;
    const messy = {
      ...exported,
      cookies: [
        { ...cookie, domain: ".dashboard.example.test" },
        { ...cookie, domain: "dashboard.example.test" },
        { ...cookie, name: "" },
      ],
    };
    const { browser, notes } = fakeBrowser(SITE, (cmd) =>
      cmd === "exportSession" ? messy : page(cmd),
    );
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "email" }).handle;
    await seatTools.secretFill(browser, handle);
    expect(await seatTools.closeSite(browser, "example")).toEqual({
      closedTabs: 1,
      sessionSaved: true,
    });
    expect(vault.sessionPuts.at(-1)?.value).toMatchObject({
      storageState: {
        cookies: [{ ...cookie, domain: "dashboard.example.test" }],
        origins: exported.origins,
      },
    });
    expect(notes).toContainEqual([
      "co",
      "seat-a",
      "example",
      "session_trimmed",
      "2 cookies, 0 storage items ActAs would refuse",
    ]);
    // Nothing a seat sees names a cookie or its value.
    expect(JSON.stringify(notes)).not.toContain("fake-session-0000");

    const crowded = fakeBrowser(SITE, (cmd) =>
      cmd === "exportSession"
        ? {
            ...exported,
            cookies: Array.from({ length: 513 }, (_, i) => ({ ...cookie, name: `c${i}` })),
          }
        : page(cmd),
    );
    const again = seatTools.secretCreate(crowded.browser, {
      site: "example",
      kind: "email",
    }).handle;
    await seatTools.secretFill(crowded.browser, again);
    const puts = vault.sessionPuts.length;
    expect(await seatTools.closeSite(crowded.browser, "example")).toEqual({
      closedTabs: 1,
      sessionSaved: { failed: "session_too_many_cookies" },
    });
    expect(vault.sessionPuts).toHaveLength(puts);
  });

  it("keeps the session beside the login, only for sites signed in here and never on Google", () => {
    expect(seatTools.sessionPath(SITE)).toBe(SESSION);
    expect(seatTools.sessionPath({ ...SITE, vaultPaths: { login: "/company/example/login-b" } })).toBe("/company/example/session-b");
    expect(seatTools.sessionPath({ ...SITE, vaultPaths: { login: "/company/example/login-" } })).toBeUndefined();
    for (const login of ["/company/example/login/x", "/company/example/loginb", "/company/example/login-b_c", "/company/example/login-b.c"]) {
      expect(seatTools.sessionPath({ ...SITE, vaultPaths: { login } })).toBeUndefined();
    }
    expect(seatTools.sessionPath({ ...SITE, vaultPaths: { login: "/company/example/login-b", card: "/company/example/session-b" } })).toBeUndefined();
    expect(seatTools.sessionPath({ ...SITE, runsOn: "mac" })).toBeUndefined();
    expect(
      seatTools.sessionPath({ ...SITE, vaultPaths: { login: "/company/example/item" } }),
    ).toBeUndefined();
    expect(
      seatTools.sessionPath({
        ...SITE,
        startUrl: "https://accounts.google.com/",
        allowedOrigins: ["https://accounts.google.com"],
      }),
    ).toBeUndefined();
    // Sign in with Google on the site: still left out.
    expect(
      seatTools.sessionPath({
        ...SITE,
        allowedOrigins: [...SITE.allowedOrigins, "https://accounts.google.com"],
      }),
    ).toBeUndefined();
  });

  it("keeps a session for a site that only embeds Google's CAPTCHA, like Stripe", () => {
    expect(
      seatTools.sessionPath({
        accountRef: "stripe",
        runsOn: "turnless-browser",
        startUrl: "https://dashboard.stripe.com/login",
        allowedOrigins: [
          "https://dashboard.stripe.com",
          "https://js.stripe.com",
          "https://m.stripe.network",
          "https://hcaptcha.com",
          "https://www.google.com",
          "https://www.gstatic.com",
          "https://www.recaptcha.net",
        ],
        vaultPaths: { login: "/acme-operations/stripe/login" },
      }),
    ).toBe("/acme-operations/stripe/session");
  });

  it("notes once when a signed-in site keeps no session", async () => {
    const google = {
      ...SITE,
      allowedOrigins: [...SITE.allowedOrigins, "https://accounts.google.com"],
    };
    const { browser, notes } = fakeBrowser(google, page);
    for (let i = 0; i < 2; i++) {
      const handle = seatTools.secretCreate(browser, { site: "example", kind: "email" }).handle;
      await seatTools.secretFill(browser, handle);
    }
    expect(notes.filter((note) => note[3] === "session_not_saved")).toEqual([
      ["co", "seat-a", "example", "session_not_saved", "no_session_path"],
    ]);
  });

  it("lets a signed-in site with no session path navigate, with the not-saved note (#24)", async () => {
    const loginB = { ...SITE, vaultPaths: { ...SITE.vaultPaths, login: "/x/item" } };
    const { browser, calls, notes } = fakeBrowser(loginB, page);
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "email" }).handle;
    await seatTools.secretFill(browser, handle);
    await seatTools.openSite(browser, "example", "https://dashboard.example.test/home");
    await seatTools.click(browser, { site: "example", x: 1, y: 2 });
    expect(calls.map((call) => call.cmd)).toContain("goto");
    expect(calls.map((call) => call.cmd)).toContain("click");
    expect(calls.some((call) => call.cmd === "exportSession")).toBe(false);
    expect(notes.filter((note) => note[3] === "session_not_saved")).toEqual([
      ["co", "seat-a", "example", "session_not_saved", "no_session_path"],
    ]);
    expect(notes.some((note) => note[3] === "session_save_failed")).toBe(false);
  });

  it("never locks a signed-in visit whose login path changes to one with no session (#24)", async () => {
    const config = { ...SITE, vaultPaths: { ...SITE.vaultPaths } };
    const { browser, calls, notes } = fakeBrowser(config, page);
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "email" }).handle;
    await seatTools.secretFill(browser, handle);
    // A site.put mid-visit moves the login to a path that keeps no session.
    config.vaultPaths = { ...config.vaultPaths, login: "/x/item" };
    calls.length = 0;
    await seatTools.openSite(browser, "example", "https://dashboard.example.test/home");
    await seatTools.click(browser, { site: "example", x: 1, y: 2 });
    await seatTools.key(browser, { site: "example", key: "Enter" });
    expect(calls.map((call) => call.cmd)).toEqual(["goto", "click", "key"]);
    expect(notes.filter((note) => note[3] === "session_not_saved")).toEqual([
      ["co", "seat-a", "example", "session_not_saved", "no_session_path"],
    ]);
    expect(await seatTools.closeSite(browser, "example")).not.toHaveProperty("sessionSaved");
  });

  it("says why a saved session couldn't be loaded, and stays quiet when there is none", async () => {
    vault.sessionRefusal = "vault_unavailable";
    const { browser, notes } = fakeBrowser(SITE, page);
    expect(await seatTools.openSite(browser, "example")).toMatchObject({
      reused: false,
      sessionRestore: { failed: "vault_unavailable" },
    });
    expect(notes).toContainEqual([
      "co",
      "seat-a",
      "example",
      "session_restore_failed",
      "vault_unavailable",
    ]);
    vault.sessionRefusal = undefined;
    const fresh = fakeBrowser({ ...SITE, vaultPaths: { login: "/company/other/login" } }, page);
    const opened = await seatTools.openSite(fresh.browser, "other");
    expect(opened).not.toHaveProperty("sessionRestore");
    expect(fresh.notes.some((note) => note[3] === "session_restore_failed")).toBe(false);
  });

  it("refuses with site_grant_denied and opens no tab when ActAs denies the seat the account (#41)", async () => {
    vault.sessions.set(SESSION, {
      value: { version: 1, loginPath: "/company/example/login", storageState: exported },
      revision: 3,
    });
    for (const [code, reason] of [
      ["vault_upstream_rejected", "session_grant_denied"],
      ["vault_host_grant", "seat_vault_denied"],
      ["vault_auth", undefined],
      ["vault_refused", undefined],
    ] as const) {
      vault.sessionRefusal = code;
      vault.sessionRefusalReason = reason;
      const { browser, calls, restored } = fakeBrowser(SITE, page);
      const refusal = await seatTools.openSite(browser, "example", "https://dashboard.example.test/home").then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(AgentBrowserError);
      expect(refusal).toMatchObject({ code: "site_grant_denied" });
      expect((refusal as Error).message).toContain(code);
      if (reason) expect((refusal as Error).message).toContain(reason);
      expect(await browser.manager.list("co", "seat-a")).toEqual([]);
      expect(restored).toEqual([]);
      expect(calls).toEqual([]);
    }
  });

  describe("a site with no saved session asks ActAs first (#99)", () => {
    const GOOGLE: SiteSignInConfig = {
      ...SITE,
      startUrl: "https://accounts.google.com/",
      allowedOrigins: ["https://accounts.google.com", "https://mail.example.test"],
      vaultPaths: { login: "/company/fake-google/login", identifierField: "email" },
    };

    it("asks for reveal on the login path and opens the site when allowed", async () => {
      const { browser } = fakeBrowser(GOOGLE, page);
      expect(await seatTools.openSite(browser, "fake-google")).toMatchObject({ reused: false });
      expect(vault.useChecks).toEqual([{ path: "/company/fake-google/login", action: "reveal", field: "password" }]);
      expect(await browser.manager.list("co", "seat-a")).toEqual([{ site: "fake-google" }]);
    });

    it("refuses with site_grant_denied and opens no tab on a grant refusal", async () => {
      for (const reason of ["seat_vault_denied", "scope_denied", "account_secret_private", "session_grant_denied"]) {
        vault.useRefusal = { code: "vault_host_grant", reason };
        const { browser, calls, restored } = fakeBrowser(GOOGLE, page);
        const refusal = await seatTools.openSite(browser, "fake-google").then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(refusal).toBeInstanceOf(AgentBrowserError);
        expect(refusal).toMatchObject({ code: "site_grant_denied" });
        expect((refusal as Error).message).toContain(`403 ${reason}`);
        expect(await browser.manager.list("co", "seat-a")).toEqual([]);
        expect(restored).toEqual([]);
        expect(calls).toEqual([]);
      }
    });

    it("opens no tab when ActAs gives no grant answer (site_grant_unchecked)", async () => {
      for (const refusal of [
        { code: "vault_unavailable" },
        { code: "vault_upstream_unavailable", reason: "actas_server_error" },
        { code: "vault_upstream_rejected", reason: "seat_credential_required" },
        { code: "vault_auth" },
        { code: "vault_response_invalid" },
        { code: "vault_host_grant", reason: "made_up_code" },
      ]) {
        vault.useRefusal = refusal;
        const { browser, calls } = fakeBrowser(GOOGLE, page);
        const error = await seatTools.openSite(browser, "fake-google").then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
        expect(error).toMatchObject({ code: "site_grant_unchecked" });
        expect(await browser.manager.list("co", "seat-a")).toEqual([]);
        expect(calls).toEqual([]);
      }
    });

    it("S35: only explicit no-sign-in opens without an account grant check", async () => {
      const publicSite = fakeBrowser({ ...GOOGLE, signIn: "none", vaultPaths: {} }, page);
      expect(await seatTools.openSite(publicSite.browser, "public")).toMatchObject({ reused: false });
      expect(vault.useChecks).toEqual([]);

      const accountPath = ["", "synthetic", "split-password"].join("/");
      const split = {
        ...GOOGLE,
        vaultPaths: { identifier: ["", "synthetic", "split-name"].join("/"), password: accountPath },
      };
      expect(await seatTools.openSite(fakeBrowser(split, page).browser, "split")).toMatchObject({ reused: false });
      expect(vault.useChecks).toEqual([{ path: accountPath, action: "reveal" }]);

      vault.useRefusal = { code: "vault_host_grant", reason: "seat_vault_denied" };
      const namedItem = ["", "synthetic", "unused"].join("/");
      for (const config of [split, { ...GOOGLE, vaultPaths: { login: namedItem } }, SITE]) {
        const { browser, calls } = fakeBrowser(config, page);
        await expect(seatTools.openSite(browser, "denied")).rejects.toMatchObject({ code: "site_grant_denied" });
        expect(calls).toEqual([]);
        expect(await browser.manager.list("co", "seat-a")).toEqual([]);
      }
      expect(vault.useChecks).toContainEqual({ path: namedItem, action: "reveal", field: "password" });
      expect(vault.useChecks).toContainEqual({ path: SESSION, action: "session:use" });
    });
  });

  it("still opens when the vault is out, and notes why (#41)", async () => {
    for (const code of ["vault_unavailable", "vault_upstream_unavailable", "vault_response_invalid"]) {
      vault.sessionRefusal = code;
      const { browser, notes } = fakeBrowser(SITE, page);
      expect(await seatTools.openSite(browser, "example")).toMatchObject({
        reused: false,
        sessionRestore: { failed: code },
      });
      expect(await browser.manager.list("co", "seat-a")).toEqual([{ site: "example" }]);
      expect(notes).toContainEqual(["co", "seat-a", "example", "session_restore_failed", code]);
    }
  });

  it("still opens when no session is saved yet (#41)", async () => {
    const { browser, notes, restored } = fakeBrowser(SITE, page);
    const opened = await seatTools.openSite(browser, "example");
    expect(opened).toMatchObject({ reused: false, storageRestored: 0 });
    expect(opened).not.toHaveProperty("sessionRestore");
    expect(opened).not.toHaveProperty("sessionRestored");
    expect(await browser.manager.list("co", "seat-a")).toEqual([{ site: "example" }]);
    expect(restored).toEqual([]);
    expect(notes.some((note) => note[3] === "session_restore_failed")).toBe(false);
  });

  it("still opens and restores a granted saved session (#41)", async () => {
    vault.sessions.set(SESSION, {
      value: { version: 1, loginPath: "/company/example/login", storageState: exported },
      revision: 3,
    });
    const { browser, restored } = fakeBrowser(SITE, page);
    expect(await seatTools.openSite(browser, "example")).toMatchObject({
      reused: false,
      sessionRestored: true,
      storageRestored: 1,
    });
    expect(await browser.manager.list("co", "seat-a")).toEqual([{ site: "example" }]);
    expect(restored).toEqual([{ url: SITE.startUrl, cookies: exported.cookies }]);
  });

  it("opens a site with no login path without asking ActAs (#41)", async () => {
    // A refusal here would show if the vault were asked.
    vault.sessionRefusal = "vault_upstream_rejected";
    vault.sessionRefusalReason = "session_grant_denied";
    const { browser, notes } = fakeBrowser({ ...SITE, signIn: "none", vaultPaths: {} }, page);
    const opened = await seatTools.openSite(browser, "example");
    expect(opened).toMatchObject({ site: "example", reused: false });
    expect(opened).not.toHaveProperty("sessionRestore");
    expect(await browser.manager.list("co", "seat-a")).toEqual([{ site: "example" }]);
    expect(notes.some((note) => note[3] === "session_restore_failed")).toBe(false);
  });

  it("closes anyway when the save fails, and tells the seat why", async () => {
    const { browser, closed, notes } = fakeBrowser(SITE, page);
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "email" }).handle;
    await seatTools.secretFill(browser, handle);
    vault.sessionRefusal = "vault_host_grant";
    expect(await seatTools.closeSite(browser, "example")).toEqual({
      closedTabs: 1,
      sessionSaved: { failed: "vault_host_grant" },
    });
    expect(closed).toHaveLength(1);
    expect(notes).toContainEqual([
      "co",
      "seat-a",
      "example",
      "session_save_failed",
      "vault_host_grant",
    ]);

    const broken = fakeBrowser(SITE, (cmd) => {
      if (cmd === "exportSession") throw new Error("page gone");
      return page(cmd);
    });
    vault.sessionRefusal = undefined;
    const again = seatTools.secretCreate(broken.browser, { site: "example", kind: "email" }).handle;
    await seatTools.secretFill(broken.browser, again);
    expect(await seatTools.closeSite(broken.browser, "example")).toEqual({
      closedTabs: 1,
      sessionSaved: { failed: "export_failed" },
    });

    const huge = fakeBrowser(SITE, (cmd) =>
      cmd === "exportSession" ? { ...exported, userAgent: "x".repeat(1024 * 1024) } : page(cmd),
    );
    const third = seatTools.secretCreate(huge.browser, { site: "example", kind: "email" }).handle;
    await seatTools.secretFill(huge.browser, third);
    expect(await seatTools.closeSite(huge.browser, "example")).toEqual({
      closedTabs: 1,
      sessionSaved: { failed: "too_large" },
    });
  });

  it("loads a saved session before the site's first tab and signs in fresh without one", async () => {
    vault.sessions.set(SESSION, {
      value: { version: 1, loginPath: "/company/example/login", storageState: exported },
      revision: 3,
    });
    const { browser, calls, notes, restored } = fakeBrowser(SITE, page);
    expect(await seatTools.openSite(browser, "example")).toMatchObject({ sessionRestored: true });
    expect(restored).toEqual([{ url: SITE.startUrl, cookies: exported.cookies }]);
    expect(calls).toEqual([
      {
        cmd: "restoreStorage",
        args: expect.objectContaining({
          origin: "https://dashboard.example.test",
          localStorage: exported.origins[0]!.localStorage,
        }),
      },
    ]);
    expect(notes).toContainEqual(["co", "seat-a", "example", "session_restored", SESSION]);
    // Already open: nothing is loaded again.
    await seatTools.openSite(browser, "example");
    expect(restored).toHaveLength(1);

    const fresh = fakeBrowser({ ...SITE, vaultPaths: { login: "/company/other/login" } }, page);
    expect(await seatTools.openSite(fresh.browser, "other")).not.toHaveProperty("sessionRestored");
    expect(fresh.restored).toEqual([]);
  });

  it("saves and restores the replacement login's separate session", async () => {
    const replacement = { ...SITE, vaultPaths: { ...SITE.vaultPaths, login: "/company/example/login-b" } };
    const first = fakeBrowser(replacement, page);
    const handle = seatTools.secretCreate(first.browser, { site: "example", kind: "email" }).handle;
    await seatTools.secretFill(first.browser, handle);
    expect(await seatTools.closeSite(first.browser, "example")).toMatchObject({ sessionSaved: true });
    expect(vault.sessionPuts.at(-1)).toMatchObject({ path: "/company/example/session-b", value: { loginPath: "/company/example/login-b" } });
    const next = fakeBrowser(replacement, page);
    expect(await seatTools.openSite(next.browser, "example")).toMatchObject({ sessionRestored: true });
    expect(next.restored).toEqual([{ url: SITE.startUrl, cookies: exported.cookies }]);
  });

  it("reports failed local storage restore rather than claiming a restored session", async () => {
    vault.sessions.set(SESSION, {
      value: { version: 1, loginPath: "/company/example/login", storageState: exported },
      revision: 3,
    });
    const { browser, notes } = fakeBrowser(SITE, (cmd) => {
      if (cmd === "restoreStorage") throw new Error("page gone");
      return page(cmd);
    });
    const opened = await seatTools.openSite(browser, "example");
    expect(opened).not.toHaveProperty("sessionRestored");
    expect(opened).toMatchObject({ sessionRestore: { failed: "restore_failed" } });
    expect(notes).toContainEqual(["co", "seat-a", "example", "session_restore_failed", "restore_failed"]);
  });

  it("does not claim to restore an empty saved session", async () => {
    vault.sessions.set(SESSION, {
      value: { version: 1, loginPath: "/company/example/login", storageState: { cookies: [], origins: [] } },
      revision: 1,
    });
    const { browser } = fakeBrowser(SITE, page);
    const result = await seatTools.openSite(browser, "example");
    expect(result.storageRestored).toBe(0);
    expect(result).not.toHaveProperty("sessionRestored");
  });

  it("saves the session a quiet minute after a sign-in step", async () => {
    vi.useFakeTimers();
    const { browser, calls, notes } = fakeBrowser(SITE, page);
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "email" }).handle;
    await seatTools.secretFill(browser, handle);
    await vi.advanceTimersByTimeAsync(seatTools.SESSION_SAVE_DELAY_MS - 1_000);
    // A later step pushes the save back.
    await seatTools.scroll(browser, { site: "example", x: 1, y: 1, dx: 0, dy: 10 });
    await vi.advanceTimersByTimeAsync(seatTools.SESSION_SAVE_DELAY_MS - 1_000);
    expect(vault.sessionPuts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls.at(-1)).toMatchObject({
      cmd: "exportSession",
      args: { site: "example", url: SITE.startUrl },
    });
    expect(vault.sessionPuts).toEqual([
      {
        path: SESSION,
        expectedRevision: 0,
        value: {
          version: 1,
          loginPath: "/company/example/login",
          storageState: { cookies: exported.cookies, origins: exported.origins },
          userAgent: "FakeAgent/1",
          egressId: "turnless-browser",
        },
      },
    ]);
    expect(notes).toContainEqual(["co", "seat-a", "example", "session_saved", SESSION]);
  });

  it("saves before the seat's close, re-reading once on a revision conflict", async () => {
    const { browser, closed } = fakeBrowser(SITE, page);
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "email" }).handle;
    await seatTools.secretFill(browser, handle);
    vault.conflicts = 1;
    expect(await seatTools.closeSite(browser, "example")).toEqual({
      closedTabs: 1,
      sessionSaved: true,
    });
    expect(vault.sessionPuts.map((put) => put.expectedRevision)).toEqual([0, 1]);
    expect(vault.sessions.get(SESSION)?.revision).toBe(2);
    expect(closed).toEqual([{ seat: "seat-a", site: "example" }]);
  });

  it("saves a signed-in session before upload, and still uploads when saving fails", async () => {
    const { browser, calls, notes } = fakeBrowser(SITE, page);
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "email" }).handle;
    await seatTools.secretFill(browser, handle);
    const input = { site: "example", x: 1, y: 2, files: ["/dummy"], names: ["dummy"], operationId: "op", tabId: 1 };
    calls.length = 0;
    await seatTools.upload(browser, input);
    expect(calls.map((call) => call.cmd)).toEqual(["exportSession", "upload"]);
    expect(vault.sessionPuts).toHaveLength(1);
    vault.sessionRefusal = "vault_host_grant";
    calls.length = 0;
    await seatTools.upload(browser, input);
    expect(calls.map((call) => call.cmd)).toEqual(["exportSession", "upload"]);
    expect(
      notes.some(
        (note) =>
          note[3] === "session_save_failed" && String(note[4]).startsWith("vault_host_grant"),
      ),
    ).toBe(true);
  });

  it("keeps going when the save fails, even on a step that can leave the page", async () => {
    // Instagram: a new password filled, then the month list's select refused
    // because the session export failed while the native list was open.
    const { browser, calls, notes } = fakeBrowser(SITE, (cmd) => {
      if (cmd === "exportSession")
        throw new AgentBrowserError(
          "browser_timeout",
          "The page did not answer.",
          "page step hung",
        );
      return page(cmd);
    });
    const handle = seatTools.secretCreate(browser, { site: "example", kind: "email" }).handle;
    await seatTools.secretFill(browser, handle);
    calls.length = 0;
    await seatTools.select(browser, { site: "example", x: 1, y: 2, option: "March" });
    await seatTools.key(browser, { site: "example", key: "Escape" });
    await seatTools.type(browser, { site: "example", text: "hello" });
    expect(calls.map((call) => call.cmd)).toEqual([
      "exportSession",
      "select",
      "exportSession",
      "key",
      "exportSession",
      "type",
    ]);
    expect(notes).toContainEqual([
      "co",
      "seat-a",
      "example",
      "session_save_failed",
      "export_failed (browser_timeout: page step hung)",
    ]);
    // A failed save never stops an action that can leave the page either.
    for (const [leave, cmd] of [
      [() => seatTools.click(browser, { site: "example", x: 1, y: 2 }), "click"],
      [() => seatTools.key(browser, { site: "example", key: "Enter" }), "key"],
      [() => seatTools.type(browser, { site: "example", text: "hello\n" }), "type"],
    ] as const) {
      calls.length = 0;
      await leave();
      expect(calls.map((call) => call.cmd)).toEqual(["exportSession", cmd]);
    }
  });

  it("closes without saving a visit that never signed in", async () => {
    const { browser, calls, closed } = fakeBrowser(SITE, page);
    await seatTools.openSite(browser, "example");
    await seatTools.closeSite(browser, "example");
    expect(calls.some((call) => call.cmd === "exportSession")).toBe(false);
    expect(vault.sessionPuts).toEqual([]);
    expect(closed).toHaveLength(1);
  });

});

describe("a site's own browser session (browserProfile)", () => {
  const recording = (config: SiteSignInConfig) => {
    const ids: Array<[string, string]> = [];
    const open: string[] = [];
    const exported = {
      cookies: [{ name: "sid", value: "fake-session-0000", domain: ".example.test", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }],
      origins: [{ origin: "https://dashboard.example.test", localStorage: [{ name: "theme", value: "dark" }] }],
      userAgent: "FakeAgent/1",
    };
    const manager = {
      open: async (id: string, input: { site: string }) => { ids.push(["open", id]); open.push(input.site); return { reused: false }; },
      list: async (id: string) => { ids.push(["list", id]); return open.map((site) => ({ site })); },
      restoreCookies: async (id: string) => { ids.push(["restoreCookies", id]); return { restored: 1 }; },
      close: async (id: string) => { ids.push(["close", id]); open.length = 0; return { closedTabs: 1 }; },
      note: (id: string, _seat: string, _site: string, kind: string) => void ids.push([`note:${kind}`, id]),
      page: async (id: string, cmd: string) => {
        ids.push([cmd, id]);
        return cmd === "holdField" ? held : cmd === "exportSession" ? exported : cmd === "restoreStorage" ? { written: 1 } : {};
      },
    } as unknown as AgentBrowserManager;
    const browser = { manager, companyId: "co", seat: "seat-a" as ThreadId, seatName: "Seat", siteConfig: () => config };
    return { ids, browser };
  };

  it("restores, steps, fills, saves and closes only in the site's own browser", async () => {
    vault.sessions.set("/company/example/session", {
      value: { storageState: { cookies: [{ name: "sid" }], origins: [{ origin: "https://dashboard.example.test", localStorage: [{ name: "k", value: "v" }] }] } },
      revision: 1,
    });
    const { ids, browser } = recording({ ...SITE, browserProfile: "jobs" });
    await seatTools.openSite(browser, "example");
    const { handle } = seatTools.secretCreate(browser, { site: "example", kind: "email" });
    await seatTools.secretFill(browser, handle);
    await seatTools.screenshot(browser, "example");
    await seatTools.closeSite(browser, "example");
    expect(ids.map(([what]) => what)).toEqual(expect.arrayContaining([
      "list", "restoreCookies", "open", "restoreStorage", "note:session_restored", "holdField", "fillField",
      "note:fill_done", "screenshot", "exportSession", "note:session_saved", "close",
    ]));
    expect(ids.filter(([, id]) => id !== "co+jobs")).toEqual([]);
    expect(vault.sessionPuts.at(-1)?.path).toBe("/company/example/session");
  });

  it("keeps a site without one in the company's browser, as before", async () => {
    const { ids, browser } = recording(SITE);
    await seatTools.openSite(browser, "example");
    await seatTools.screenshot(browser, "example");
    await seatTools.closeSite(browser, "example");
    expect(ids.length).toBeGreaterThan(2);
    expect(ids.filter(([, id]) => id !== "co")).toEqual([]);
  });
});
