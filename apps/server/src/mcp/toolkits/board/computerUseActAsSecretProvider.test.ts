// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - test-only host capability fakes.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { clearMcpProviderSession, setMcpProviderSession } from "../../McpProviderSession.ts";
import { createComputerUseActAsSecretProvider, resetComputerUseActAsProviderForTests } from "./computerUseActAsSecretProvider.ts";
import { ComputerUseSecretProviderFailure, privateHandleIssuanceId } from "./computerUse.ts";
import { computerUseSafeGuardDetail } from "./computerUseErrors.ts";
import { isPrivateCredentialKind, PrivateInputStepError, runPrivateInputAttempt } from "./privateInputAttempt.ts";
import type { ThreadId } from "@t3tools/contracts";

const threadId = "host-provider-test" as ThreadId;
const jobId = "abcdefghijklmnopqrstuvwx12345678";
const identityId = "10000000-0000-4000-8000-000000000001";
const copyId = "10000000-0000-4000-8000-000000000002";
const envelope = (result: unknown) => new Response(JSON.stringify({ result }), { status: 200 });
const apple = {
  accountRef: "apple-ops",
  vaultPaths: { email: "/example/apple/account-email", password: "/example/apple/account-password" },
  codes: { connection: "apple-codes", inboxId: "inbox_example_01", sender: "codes@example.apple.com", subject: "Example sign-in code" },
} as const;
const stripe = {
  accountRef: "product-stripe", cliProfile: "product-test",
  vaultPaths: { email: "/example/stripe/ops-email", password: "/example/stripe/ops-password", totpSecret: "/example/stripe/ops-totp-secret",
    accountId: "/example/stripe/account-id-test", testKey: "/example/stripe/secret-key-test" },
} as const;
const apiKeyId = "example-anthropic-key";
const appApiKey = {
  vaultPath: "/acme-operations/prod/shared/ANTHROPIC_API_KEY",
  target: { kind: "app-window", processName: "Turnless" },
} as const;
const renderSite = {
  accountRef: "acme-render",
  startUrl: "https://dashboard.render.com/",
  allowedOrigins: ["https://dashboard.render.com"],
  vaultPaths: { identifier: "/acme/render/USERNAME", password: "/acme/render/PASSWORD" },
} as const;
const site = {
  accountRef: "synthetic-site-account",
  startUrl: "https://portal.example.invalid/sign-in",
  allowedOrigins: ["https://portal.example.invalid", "https://auth.example.invalid"],
  vaultPaths: { identifier: "/synthetic/site/identifier", password: "/synthetic/site/password" },
} as const;
const stripeLogin = {
  accountRef: stripe.accountRef, cliProfile: stripe.cliProfile,
  vaultPaths: { login: "/acme-operations/stripe/login", accountId: stripe.vaultPaths.accountId, testKey: stripe.vaultPaths.testKey },
} as const;
const siteLogin = { ...site, vaultPaths: { login: "/acme/google/team/login", identifierField: "email" as const } };
const session = () => setMcpProviderSession({ environmentId: "env" as never, threadId, providerSessionId: "session", providerInstanceId: "provider" as never,
  endpoint: "http://127.0.0.1/mcp", authorizationHeader: "Bearer test", actasVault: { url: "http://127.0.0.1/vault", token: "seat-hmac-capability" } });

afterEach(() => clearMcpProviderSession(threadId));

describe("computer-use ActAs provider", () => {
  it("journals an issued handle before receipt persistence and prevents duplicate issuance after restart", async () => {
    session();
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "turnless-provider-ledger-")));
    try {
      const ledgerPath = path.join(root, "private-handles.enc");
      const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
        privateHandleLedgerPath: ledgerPath, purposeConfig: { apple }, fetch: async () => envelope({ value: "synthetic@example.invalid" }) });
      const input = { threadId, jobId, machineId: "bx-test", issuanceId: "issuance_01234567890123456789", accountRef: apple.accountRef,
        flow: "apple-sign-in" as const, origin: "https://appstoreconnect.apple.com", kind: "identifier" as const, ttlSeconds: 90 };
      const first = await provider.create(input);
      const replay = await provider.create(input);
      expect(replay).toEqual(first);
      const ciphertext = fs.readFileSync(ledgerPath, "utf8");
      expect(ciphertext).not.toContain(first.providerHandle);

      resetComputerUseActAsProviderForTests();
      const afterRestart = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
        privateHandleLedgerPath: ledgerPath, purposeConfig: { apple }, fetch: async () => envelope({ value: "synthetic@example.invalid" }) });
      await expect(afterRestart.create(input)).rejects.toMatchObject({ category: "provider_lease_expired" });
      await expect(afterRestart.reconcileJobLeases!({ threadId, jobId, flow: "apple-sign-in" }))
        .resolves.toMatchObject({ issuedCount: 1, revokedCount: 1, pendingCount: 0, copiesAbsent: true });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("reconciles a durable mail-copy lease after restart without revealing its private handle", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "turnless-provider-copy-ledger-")));
    try {
      const ledgerPath = path.join(root, "private-handles.enc");
      const clock = Date.parse("2026-10-20T00:00:00.000Z");
      const codeSite = { ...site, verification: { kind: "code" as const, connection: "synthetic-mail-codes",
        inboxId: "inbox_synthetic_04", sender: "security@example.invalid", subject: "Synthetic sign-in code" } };
      const fetch = async (_input: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (body.operation === "connect-host") return envelope({ token: "synthetic-copy-token-value", copyId, identityId,
          expiresAt: new Date(clock + 60_000).toISOString() });
        if (body.operation === "reconcile-host-copies") return envelope({ confirmedAbsent: true });
        if (body.operation === "revoke-host-copy") return envelope({ revoked: true, provider401: true });
        throw new Error("unexpected synthetic custody operation");
      };
      const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
        privateHandleLedgerPath: ledgerPath, purposeConfig: { sites: { "synthetic-portal": codeSite } }, now: () => clock, fetch });
      const created = await provider.create({ threadId, jobId, machineId: "bx-test", issuanceId: "issuance_copy_01234567890123",
        accountRef: site.accountRef, flow: "site-sign-in", siteId: "synthetic-portal", origin: "https://auth.example.invalid",
        kind: "code", ttlSeconds: 300, codeAfter: "2026-10-19T23:59:59.000Z" });
      const ciphertext = fs.readFileSync(ledgerPath, "utf8");
      expect(ciphertext).not.toContain(created.providerHandle);
      expect(ciphertext).not.toContain("synthetic-copy-token-value");
      resetComputerUseActAsProviderForTests();

      const afterRestart = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
        privateHandleLedgerPath: ledgerPath, purposeConfig: { sites: { "synthetic-portal": codeSite } }, now: () => clock, fetch });
      await expect(afterRestart.reconcileJobLeases!({ threadId, jobId, flow: "site-sign-in", siteId: "synthetic-portal" }))
        .resolves.toMatchObject({ issuedCount: 1, revokedCount: 1, pendingCount: 0, copiesAbsent: true });
    } finally { resetComputerUseActAsProviderForTests(); fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("re-checks an unconfirmed copy revoke before reporting it unconfirmed", async () => {
    const clock = Date.parse("2026-10-20T00:00:00.000Z");
    const codeSite = { ...site, verification: { kind: "code" as const, connection: "synthetic-mail-codes",
      inboxId: "inbox_synthetic_05", sender: "security@example.invalid", subject: "Synthetic sign-in code" } };
    for (const [answers, expected] of [[[false, true], true], [[false, false, false], false]] as const) {
      let revokeCalls = 0;
      const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
        purposeConfig: { sites: { "synthetic-portal": codeSite } }, now: () => clock, revokeRetryDelaysMs: [1, 1],
        fetch: async (_input, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          if (body.operation === "connect-host") return envelope({ token: "synthetic-copy-token-value", copyId, identityId,
            expiresAt: new Date(clock + 60_000).toISOString() });
          if (body.operation === "revoke-host-copy") {
            const confirmed = answers[revokeCalls++];
            return confirmed ? envelope({ revoked: true, provider401: true }) : new Response("{}", { status: 409 });
          }
          throw new Error("unexpected synthetic custody operation");
        } });
      const created = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: site.accountRef,
        flow: "site-sign-in", siteId: "synthetic-portal", origin: "https://auth.example.invalid",
        kind: "code", ttlSeconds: 300, codeAfter: "2026-10-19T23:59:59.000Z" });
      expect(await provider.revoke(created.providerHandle)).toBe(expected);
      expect(revokeCalls).toBe(answers.length);
    }
  });

  it("revokes a mail copy as the job's active seat so the custody grant check passes", async () => {
    const clock = Date.parse("2026-10-20T00:00:00.000Z");
    const codeSite = { ...site, verification: { kind: "code" as const, connection: "synthetic-mail-codes",
      inboxId: "inbox_synthetic_05", sender: "security@example.invalid", subject: "Synthetic sign-in code" } };
    const revokes: Array<Record<string, unknown>> = [];
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { sites: { "synthetic-portal": codeSite } }, now: () => clock,
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (body.operation === "connect-host") return envelope({ token: "synthetic-copy-token-value", copyId, identityId,
          expiresAt: new Date(clock + 60_000).toISOString() });
        if (body.operation === "revoke-host-copy") { revokes.push(body); return envelope({ revoked: true, provider401: true }); }
        throw new Error("unexpected synthetic custody operation");
      } });
    const created = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: site.accountRef,
      flow: "site-sign-in", siteId: "synthetic-portal", origin: "https://auth.example.invalid",
      kind: "code", ttlSeconds: 300, codeAfter: "2026-10-19T23:59:59.000Z" });
    expect(await provider.revoke(created.providerHandle)).toBe(true);
    expect(revokes).toHaveLength(1);
    expect(revokes[0]).toMatchObject({ threadId, jobId, copyId });
    resetComputerUseActAsProviderForTests();
  });

  it.each([
    ["identifier", site.vaultPaths.identifier, "synthetic@example.invalid"],
    ["password", site.vaultPaths.password, "synthetic-password"],
  ] as const)("reads generic site %s only from its configured host vault path", async (kind, expectedPath, expectedValue) => {
    session();
    const seen: Array<{ url: string; body: string }> = [];
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { sites: { "synthetic-portal": site } },
      fetch: async (input, init) => { seen.push({ url: String(input), body: String(init?.body) }); return envelope({ value: expectedValue }); } });
    expect(provider.siteConfigFor("synthetic-portal")).toMatchObject(site);
    expect(provider.siteConfigurationErrorFor("missing-site")).toContain("no complete site sign-in entry");
    const macOnly = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { sites: { "synthetic-portal": site, "mac-portal": { ...site, runsOn: "mac" } } } });
    expect(macOnly.siteConfigurationErrorFor("synthetic-portal")).toBeUndefined();
    expect(macOnly.siteConfigurationErrorFor("mac-portal")).toBe("Site mac-portal can only be signed in to using the configured agent Chrome profile on the Mac (runsOn \"mac\"), not on a throwaway desktop. Use a tab already open in the agent profile window and the computer_chrome_secret tools for it; computer_chrome_window_open is turned off.");
    // The agent sees this refusal, not a bare failure class.
    const macRefusal = macOnly.siteConfigurationErrorFor("mac-portal");
    expect(computerUseSafeGuardDetail(macRefusal)).toBe(macRefusal);
    const browserOnly = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { sites: { "browser-portal": { ...site, runsOn: "turnless-browser" } } } });
    const browserRefusal = browserOnly.siteConfigurationErrorFor("browser-portal");
    expect(browserRefusal).toBe("Site browser-portal can only be signed in to using Turnless's own agent browser (runsOn \"turnless-browser\"), not on a throwaway desktop. Use browser_open and the browser_secret tools for it.");
    expect(computerUseSafeGuardDetail(browserRefusal)).toBe(browserRefusal);
    const created = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: site.accountRef,
      flow: "site-sign-in", siteId: "synthetic-portal", origin: "https://portal.example.invalid", kind, ttlSeconds: 90 });
    const value = await provider.consume(created.providerHandle);
    expect(Buffer.from(value).toString("utf8")).toBe(expectedValue);
    value.fill(0);
    expect(JSON.parse(seen[0]!.body)).toEqual({ operation: "read", path: expectedPath });
    expect(await provider.revoke(created.providerHandle)).toBe(true);
    await expect(provider.create({ threadId, jobId, machineId: "bx-test", accountRef: site.accountRef,
      flow: "site-sign-in", siteId: "synthetic-portal", origin: "https://outside.example.invalid", kind, ttlSeconds: 90 }))
      .rejects.toThrow("exact HTTPS origin");
  });

  it.each([
    ["identifier", "reveal", "email", "ops@example.invalid"],
    ["password", "reveal", "password", "synthetic-password"],
    ["totp", "totp:code", undefined, "123456"],
  ] as const)("reads Stripe %s from the configured login item using the matching vault action", async (kind, action, field, expected) => {
    session();
    const seen: Array<{ body: string }> = [];
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { stripe: stripeLogin }, now: () => 1_000,
      fetch: async (_input, init) => {
        const body = String(init?.body); seen.push({ body });
        return envelope(action === "totp:code" ? { code: expected, secondsRemaining: 20 }
          : { value: expected, field });
      } });
    const created = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: stripeLogin.accountRef,
      flow: "stripe-dashboard", origin: "https://dashboard.stripe.com", kind, ttlSeconds: 90 });
    const value = await provider.consume(created.providerHandle);
    expect(Buffer.from(value).toString("utf8")).toBe(expected);
    value.fill(0);
    expect(JSON.parse(seen[0]!.body)).toEqual({ operation: "read", path: stripeLogin.vaultPaths.login,
      action, ...(field ? { field } : {}) });
    expect(await provider.revoke(created.providerHandle)).toBe(true);
  });

  it("uses a site login item for identifier, password and TOTP without exposing its seed", async () => {
    session();
    const seen: Array<{ body: string }> = [];
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { sites: { google: siteLogin } }, now: () => 1_000,
      fetch: async (_input, init) => {
        const body = String(init?.body); seen.push({ body });
        const request = JSON.parse(body) as { action?: string; field?: string };
        if (request.action === "totp:code") return envelope({ code: "654321", secondsRemaining: 15 });
        return envelope({ value: request.field === "password" ? "synthetic-password" : "person@example.invalid", field: request.field });
      } });
    for (const kind of ["identifier", "password", "totp"] as const) {
      const created = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: siteLogin.accountRef,
        flow: "site-sign-in", siteId: "google", origin: "https://portal.example.invalid", kind, ttlSeconds: 90 });
      const value = await provider.consume(created.providerHandle);
      expect(Buffer.from(value).toString("utf8")).toBe(kind === "identifier" ? "person@example.invalid"
        : kind === "password" ? "synthetic-password" : "654321");
      value.fill(0);
      expect(await provider.revoke(created.providerHandle)).toBe(true);
    }
    expect(seen.map(({ body }) => JSON.parse(body))).toEqual([
      { operation: "read", path: siteLogin.vaultPaths.login, action: "reveal", field: "email" },
      { operation: "read", path: siteLogin.vaultPaths.login, action: "reveal", field: "password" },
      { operation: "read", path: siteLogin.vaultPaths.login, action: "totp:code" },
    ]);
  });

  it("18-B generates a new password (at most 20 characters) into the site's newPassword item, keeps an existing one, and swaps it into the login item", async () => {
    session();
    const changeSite = { ...site, vaultPaths: { login: "/synthetic/site/login", newPassword: "/synthetic/site/login-next" } };
    // In-memory vault: the login item has an email and password; login-next starts absent.
    const vault = new Map<string, unknown>([["/synthetic/site/login", { email: "person@example.invalid", password: "old-password" }]]);
    const seen: Array<Record<string, unknown>> = [];
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { sites: { portal: changeSite } }, now: () => 1_000,
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { operation: string; path: string; field?: string; value?: unknown; kind?: string; merge?: boolean };
        seen.push({ ...body, ...(body.value !== undefined ? { value: "[value]" } : {}) });
        const item = vault.get(body.path);
        if (body.operation === "read") {
          if (item === undefined) return new Response(JSON.stringify({ reasonCategory: "not_found" }), { status: 404 });
          return envelope(body.field ? { value: (item as Record<string, string>)[body.field], field: body.field } : { value: item });
        }
        if (body.operation === "write") {
          vault.set(body.path, body.merge ? { ...(item as object), ...(body.value as object) } : body.value);
          return envelope({ saved: true, path: body.path });
        }
        if (body.operation === "delete") { vault.delete(body.path); return envelope({ deleted: true, path: body.path }); }
        throw new Error("unexpected synthetic vault operation");
      } });
    const base = { threadId, jobId, machineId: "bx-test", accountRef: site.accountRef, flow: "site-sign-in" as const, siteId: "portal",
      origin: "https://portal.example.invalid", ttlSeconds: 90 };
    const current = await provider.create({ ...base, kind: "current-password" });
    expect(Buffer.from(await provider.consume(current.providerHandle)).toString("utf8")).toBe("old-password");
    const next = await provider.create({ ...base, kind: "new-password" });
    const generated = vault.get("/synthetic/site/login-next");
    expect(typeof generated).toBe("string");
    expect(generated).toMatch(/^[A-Za-z0-9_-]{16}[A-Z][a-z][2-9][!#%+=?@]$/);
    expect((generated as string).length).toBeLessThanOrEqual(20);
    expect(Buffer.from(await provider.consume(next.providerHandle)).toString("utf8")).toBe(generated);
    // A later machine reuses the stored value: the site may already have accepted it.
    const again = await provider.create({ ...base, jobId: "abcdefghijklmnopqrstuvwx87654321", machineId: "bx-test-2", kind: "new-password" });
    expect(Buffer.from(await provider.consume(again.providerHandle)).toString("utf8")).toBe(generated);
    expect(seen.filter((body) => body.operation === "write")).toHaveLength(1);
    expect(await provider.promoteSitePassword!({ threadId, siteId: "portal" }))
      .toEqual({ promoted: true, path: "/synthetic/site/login", removed: "/synthetic/site/login-next" });
    expect(vault.get("/synthetic/site/login")).toEqual({ email: "person@example.invalid", password: generated });
    expect(vault.has("/synthetic/site/login-next")).toBe(false);
    expect(seen.slice(-4)).toEqual([
      { operation: "read", path: "/synthetic/site/login-next" },
      { operation: "write", path: "/synthetic/site/login", kind: "login", merge: true, value: "[value]" },
      { operation: "read", path: "/synthetic/site/login", action: "reveal", field: "password" },
      { operation: "delete", path: "/synthetic/site/login-next" },
    ]);
    // A site without a newPassword item gets neither handle.
    const plain = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { sites: { portal: siteLogin } }, now: () => 1_000, fetch: async () => { throw new Error("no vault call expected"); } });
    for (const kind of ["current-password", "new-password"] as const)
      await expect(plain.create({ ...base, accountRef: siteLogin.accountRef, kind })).rejects.toThrow("no configured password change");
    await expect(plain.promoteSitePassword!({ threadId, siteId: "portal" })).rejects.toThrow("no configured password change");
    // The own browser's dated staging path is promoted and removed; any other path is refused.
    vault.set("/synthetic/site/login-next-staged/20261102-a1b2c3", "rotated-password");
    expect(await provider.promoteSitePassword!({ threadId, siteId: "portal", pendingPath: "/synthetic/site/login-next-staged/20261102-a1b2c3" }))
      .toEqual({ promoted: true, path: "/synthetic/site/login", removed: "/synthetic/site/login-next-staged/20261102-a1b2c3" });
    expect(vault.get("/synthetic/site/login")).toEqual({ email: "person@example.invalid", password: "rotated-password" });
    expect(vault.has("/synthetic/site/login-next-staged/20261102-a1b2c3")).toBe(false);
    for (const pendingPath of ["/synthetic/site/login", "/synthetic/site/login-next-x", "/synthetic/site/login-next/../login", "/synthetic/site/login-next-20261102-a1b2c3", "/synthetic/site/login-next-staged/../login"])
      await expect(provider.promoteSitePassword!({ threadId, siteId: "portal", pendingPath })).rejects.toThrow("isn't one of this site's");
  });

  it("issues the repeat-box new-password copy under its own issuance after the first is typed and revoked", async () => {
    session();
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "turnless-provider-ledger-")));
    try {
      const changeSite = { ...site, vaultPaths: { login: "/synthetic/site/login", newPassword: "/synthetic/site/login-next" } };
      const vault = new Map<string, unknown>([["/synthetic/site/login", { email: "person@example.invalid", password: "old-password" }]]);
      const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
        privateHandleLedgerPath: path.join(root, "private-handles.enc"), purposeConfig: { sites: { portal: changeSite } },
        fetch: async (_input, init) => {
          const body = JSON.parse(String(init?.body)) as { operation: string; path: string; field?: string; value?: unknown };
          const item = vault.get(body.path);
          if (body.operation === "read") {
            if (item === undefined) return new Response(JSON.stringify({ reasonCategory: "not_found" }), { status: 404 });
            return envelope(body.field ? { value: (item as Record<string, string>)[body.field], field: body.field } : { value: item });
          }
          if (body.operation === "write") { vault.set(body.path, body.value); return envelope({ saved: true, path: body.path }); }
          throw new Error("unexpected synthetic vault operation");
        } });
      const base = { threadId, jobId, machineId: "bx-test", accountRef: site.accountRef, flow: "site-sign-in" as const, siteId: "portal",
        origin: "https://portal.example.invalid", ttlSeconds: 90, kind: "new-password" as const };
      // The live order: create, type (consume), then revoke the spent handle.
      const first = await provider.create({ ...base, issuanceId: privateHandleIssuanceId(jobId, "new-password", "single") });
      const generated = Buffer.from(await provider.consume(first.providerHandle)).toString("utf8");
      await provider.revoke(first.providerHandle);
      // Reusing the first issuance finds the spent lease: the live failure.
      await expect(provider.create({ ...base, issuanceId: privateHandleIssuanceId(jobId, "new-password", "single") }))
        .rejects.toMatchObject({ category: "provider_lease_expired" });
      // The repeat-box issuance gets a fresh lease on the same stored value.
      const confirm = await provider.create({ ...base, issuanceId: privateHandleIssuanceId(jobId, "new-password", "confirm") });
      expect(Buffer.from(await provider.consume(confirm.providerHandle)).toString("utf8")).toBe(generated);
      await provider.revoke(confirm.providerHandle);
      expect(vault.get("/synthetic/site/login-next")).toBe(generated);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("issues one generic site code from its configured inbox and revokes the scoped copy", async () => {
    const clock = Date.parse("2026-10-12T13:00:00.000Z");
    const codeSite = { ...site, verification: { kind: "code" as const, connection: "synthetic-mail-codes",
      inboxId: "inbox_synthetic_04", sender: "security@example.invalid", subject: "Synthetic sign-in code" } };
    const seen: Array<{ url: string; body: string; authorization?: string }> = [];
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { sites: { "synthetic-portal": codeSite } }, now: () => clock,
      fetch: async (input, init) => {
        const url = String(input), body = String(init?.body ?? "");
        const authorization = new Headers(init?.headers).get("Authorization");
        seen.push({ url, body, ...(authorization ? { authorization } : {}) });
        if (url === "http://127.0.0.1/custody" && body.includes('"operation":"connect-host"'))
          return envelope({ token: "synthetic-copy-token-value", copyId, identityId, expiresAt: "2026-10-12T13:05:00.000Z" });
        if (url.endsWith("/code")) return envelope({ status: "matched", code: "123456", receivedAt: "2026-10-12T13:00:01.000Z" });
        if (url === "http://127.0.0.1/custody" && body.includes('"operation":"revoke-host-copy"')) return envelope({ revoked: true, provider401: true });
        throw new Error("unexpected synthetic mail route");
      } });
    const created = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: site.accountRef, flow: "site-sign-in",
      siteId: "synthetic-portal", origin: "https://auth.example.invalid", kind: "code", ttlSeconds: 300, codeAfter: "2026-10-12T12:59:59.000Z" });
    const value = await provider.consume(created.providerHandle);
    expect(Buffer.from(value).toString("ascii")).toBe("123456");
    value.fill(0);
    expect(JSON.parse(seen[0]!.body)).toMatchObject({ operation: "connect-host", connection: "synthetic-mail-codes",
      threadId });
    expect(JSON.parse(seen[1]!.body)).toMatchObject({ sender: "security@example.invalid", subject: "Synthetic sign-in code", after: "2026-10-12T12:59:59.000Z" });
    expect(created.providerHandle).not.toBe("123456");
    expect(await provider.revoke(created.providerHandle)).toBe(true);
  });

  it("classifies a denied site-code connection without exposing provider response text", async () => {
    const codeSite = { ...site, verification: { kind: "code" as const, connection: "synthetic-mail-codes",
      inboxId: "inbox_synthetic_04", sender: "security@example.invalid", subject: "Synthetic sign-in code" } };
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { sites: { "synthetic-portal": codeSite } }, now: () => Date.parse("2026-10-12T13:00:00.000Z"),
      fetch: async () => new Response(JSON.stringify({ error: "ActAs does not permit this seat that connection." }), { status: 403 }) });
    await expect(provider.create({ threadId, jobId, machineId: "bx-test", accountRef: site.accountRef, flow: "site-sign-in",
      siteId: "synthetic-portal", origin: "https://auth.example.invalid", kind: "code", ttlSeconds: 300,
      codeAfter: "2026-10-12T12:59:59.000Z" })).rejects.toMatchObject({ category: "connection_not_granted", connection: "synthetic-mail-codes" });
  });

  it("48-B classifies custody's unknown-connection-name 400 as connection_name_unknown and every other 400 as actas_rejected", async () => {
    const codeSite = { ...site, verification: { kind: "code" as const, connection: "synthetic-mail-codes",
      inboxId: "inbox_synthetic_04", sender: "security@example.invalid", subject: "Synthetic sign-in code" } };
    const attempt = (reply: Response) => createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody",
      custodyToken: "host-only-test-capability", purposeConfig: { sites: { "synthetic-portal": codeSite } },
      now: () => Date.parse("2026-10-12T13:00:00.000Z"), fetch: async () => reply })
      .create({ threadId, jobId, machineId: "bx-test", accountRef: site.accountRef, flow: "site-sign-in",
        siteId: "synthetic-portal", origin: "https://auth.example.invalid", kind: "code", ttlSeconds: 300,
        codeAfter: "2026-10-12T12:59:59.000Z" });
    const unknown = await attempt(new Response(JSON.stringify({ error: "Unknown ActAs connection name." }), { status: 400 })).catch((e: unknown) => e);
    expect(unknown).toMatchObject({ category: "connection_name_unknown" });
    // The sentence and the connection name never ride on the failure's text or fields.
    expect(JSON.stringify(unknown) + String((unknown as Error).message)).not.toContain("Unknown ActAs connection name");
    await expect(attempt(new Response(JSON.stringify({ error: "The ActAs connection request is invalid." }), { status: 400 })))
      .rejects.toMatchObject({ category: "actas_rejected" });
    await expect(attempt(new Response(JSON.stringify({ error: "Unknown ActAs connection name." }), { status: 403 })))
      .rejects.toMatchObject({ category: "management_connection_missing" });
    await expect(attempt(new Response("not json", { status: 400 }))).rejects.toMatchObject({ category: "actas_rejected" });
  });

  it("preserves only the safe fetch error class and code when a code lookup throws", async () => {
    const codeSite = { ...site, verification: { kind: "code" as const, connection: "synthetic-mail-codes",
      inboxId: "inbox_synthetic_04", sender: "security@example.invalid", subject: "Synthetic sign-in code" } };
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { sites: { "synthetic-portal": codeSite } }, now: () => Date.parse("2026-10-12T13:00:00.000Z"),
      fetch: async (input) => {
        if (String(input) === "http://127.0.0.1/custody")
          return envelope({ token: "synthetic-copy-token-value", copyId, identityId, expiresAt: "2026-10-12T13:05:00.000Z" });
        const cause = new TypeError("synthetic private transport detail");
        Object.assign(cause, { code: "ECONNRESET" });
        throw cause;
      } });
    const created = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: site.accountRef,
      flow: "site-sign-in", siteId: "synthetic-portal", origin: "https://auth.example.invalid", kind: "code", ttlSeconds: 300,
      codeAfter: "2026-10-12T12:59:59.000Z" });
    const error = await provider.consume(created.providerHandle).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ category: "mail_lookup_unavailable", providerErrorName: "TypeError", providerErrorCode: "ECONNRESET" });
    expect((error as Error).message).not.toContain("synthetic private transport detail");
  });

  it("reconciles only the exact site job's host copies through its configured code connection", async () => {
    const codeSite = { ...site, verification: { kind: "code" as const, connection: "synthetic-mail-codes",
      inboxId: "inbox_synthetic_04", sender: "security@example.invalid", subject: "Synthetic sign-in code" } };
    const calls: Array<Record<string, unknown>> = [];
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { sites: { "synthetic-portal": codeSite } },
      fetch: async (_input, init) => { calls.push(JSON.parse(String(init?.body))); return envelope({ confirmedAbsent: true }); } });
    expect(await provider.reconcileJobCopies({ threadId, jobId, flow: "site-sign-in", siteId: "synthetic-portal" })).toBe(true);
    expect(calls).toEqual([{ operation: "reconcile-host-copies", connection: "synthetic-mail-codes", threadId,
      jobId }]);
    expect(await provider.reconcileJobCopies({ threadId, jobId: "bad!", flow: "site-sign-in", siteId: "synthetic-portal" })).toBe(false);
  });

  it("returns a fixed category for a denied ActAs connection without exposing response text", async () => {
    const codeSite = { ...site, verification: { kind: "code" as const, connection: "synthetic-mail-codes",
      inboxId: "inbox_synthetic_04", sender: "security@example.invalid", subject: "Synthetic sign-in code" } };
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { sites: { "synthetic-portal": codeSite } },
      fetch: async () => new Response("private raw denial text", { status: 403 }) });
    const error = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: site.accountRef,
      flow: "site-sign-in", siteId: "synthetic-portal", origin: "https://auth.example.invalid", kind: "code", ttlSeconds: 300,
      codeAfter: "2026-10-12T12:59:59.000Z" }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ComputerUseSecretProviderFailure);
    expect((error as ComputerUseSecretProviderFailure).category).toBe("management_connection_missing");
    expect((error as Error).message).not.toContain("private raw denial text");
  });

  it("keeps both mail requests alive for an ActAs miss after 66 seconds", async () => {
    vi.useFakeTimers();
    const timeouts: number[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      timeouts.push(ms); const controller = new AbortController(); setTimeout(() => controller.abort(), ms); return controller.signal;
    });
    try {
    let clock = Date.parse("2026-10-12T13:00:00.000Z");
    const linkSite = { ...site, verification: { kind: "link" as const, connection: "synthetic-mail-links", inboxId: "inbox_synthetic_05",
      sender: "security@example.invalid", subject: "Synthetic sign-in", urlHost: "auth.example.invalid", urlPathPrefix: "/verify/" } };
    const codeSite = { ...site, verification: { kind: "code" as const, connection: "synthetic-mail-codes", inboxId: "inbox_synthetic_04",
      sender: "security@example.invalid", subject: "Synthetic sign-in code" } };
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { sites: { link: linkSite, code: codeSite } }, now: () => clock,
      fetch: async (input, init) => {
        if (String(input) === "http://127.0.0.1/custody")
          return envelope({ token: "synthetic-copy-token-value", copyId, identityId, expiresAt: "2026-10-12T13:05:00.000Z" });
        return await new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => { clock += 180_000; resolve(envelope({ status: "not_found", reason: "no_mail_after" })); }, 66_000);
          init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("aborted", "AbortError")); }, { once: true });
        });
      } });
    const base = { threadId, jobId, machineId: "bx-test", accountRef: site.accountRef, flow: "site-sign-in" as const,
      origin: "https://auth.example.invalid", ttlSeconds: 300, codeAfter: "2026-10-12T12:59:59.000Z" };
    const link = await provider.create({ ...base, siteId: "link", kind: "verification-link" });
    const code = await provider.create({ ...base, siteId: "code", kind: "code" });
    const results = Promise.all([provider.consume(link.providerHandle).catch((error: unknown) => error),
      provider.consume(code.providerHandle).catch((error: unknown) => error)]);
    await vi.advanceTimersByTimeAsync(66_000);
    const [linkError, codeError] = await results;
    expect(linkError).toMatchObject({ category: "mail_result_invalid", providerErrorCode: "LINK_NO_MAIL_AFTER" });
    expect(codeError).toMatchObject({ category: "mail_code_unavailable" });
    expect(timeouts.filter((ms) => ms === 75_000)).toHaveLength(2);
    } finally { vi.restoreAllMocks(); vi.useRealTimers(); }
  });

  it.each(["link", "code"] as const)("retries pending %s lookups, stops on mismatches and respects a short lease", async (kind) => {
    vi.useFakeTimers();
    try {
    const start = Date.parse("2026-10-12T13:00:00.000Z");
    for (const scenario of ["matched", "deadline", "sender_mismatch", "subject_mismatch", "short", "last_seconds"] as const) {
      let clock = start, calls = 0; const bodies: Array<Record<string, unknown>> = [];
      const verification = kind === "link"
        ? { kind: "link" as const, connection: "synthetic-mail-links", inboxId: "inbox_synthetic_05", sender: "security@example.invalid", subject: "Synthetic sign-in", urlHost: "auth.example.invalid", urlPathPrefix: "/verify/" }
        : { kind: "code" as const, connection: "synthetic-mail-codes", inboxId: "inbox_synthetic_04", sender: "security@example.invalid", subject: "Synthetic sign-in" };
      const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
        purposeConfig: { sites: { portal: { ...site, verification } } }, now: () => clock,
        fetch: async (input, init) => {
          if (String(input) === "http://127.0.0.1/custody") return envelope({ token: "synthetic-copy-token-value", copyId, identityId,
            expiresAt: new Date(start + (scenario === "short" ? 60_000 : 300_000)).toISOString() });
          calls++; const body = JSON.parse(String(init?.body)) as Record<string, unknown>; bodies.push(body);
          clock += Number(body.timeoutMs);
          if (scenario === "sender_mismatch" || scenario === "subject_mismatch") return envelope({ status: "pending", reason: scenario });
          if ((scenario === "matched" && calls === 2) || scenario === "last_seconds") return envelope(kind === "link"
            ? { status: "matched", url: "https://auth.example.invalid/verify/example", receivedAt: new Date(start + 1_000).toISOString() }
            : { status: "matched", code: "123456", receivedAt: new Date(start + 1_000).toISOString() });
          return envelope({ status: "pending", reason: "no_mail_after" });
        } });
      const created = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: site.accountRef, flow: "site-sign-in", siteId: "portal",
        origin: "https://auth.example.invalid", kind: kind === "link" ? "verification-link" : "code", ttlSeconds: 300, codeAfter: "2026-10-12T12:59:59.000Z" });
      if (scenario === "last_seconds") clock = start + 290_000;
      const outcome = provider.consume(created.providerHandle).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10_000); const result = await outcome;
      expect(bodies.every((body) => body.after === "2026-10-12T12:59:59.000Z")).toBe(true);
      expect(clock).toBeLessThanOrEqual(start + (scenario === "short" ? 60_000 : scenario === "last_seconds" ? 300_000 : 180_000));
      if (scenario === "short") { expect(bodies[0]?.timeoutMs).toBe(45_000); expect(clock).toBeLessThanOrEqual(start + 45_000); }
      if (scenario === "matched" || scenario === "last_seconds") { expect(calls).toBe(scenario === "matched" ? 2 : 1); if (scenario === "last_seconds") expect(bodies[0]?.timeoutMs).toBe(0); expect(Buffer.from(result as Uint8Array).toString()).toBe(kind === "link" ? "https://auth.example.invalid/verify/example" : "123456"); }
      else {
        expect(result).toMatchObject({ category: kind === "link" ? "mail_result_invalid" : "mail_code_unavailable",
          providerErrorCode: `${kind.toUpperCase()}_${scenario === "short" || scenario === "deadline" ? "NO_MAIL_AFTER" : scenario.toUpperCase()}` });
        if (scenario === "sender_mismatch" || scenario === "subject_mismatch" || scenario === "short") expect(calls).toBe(1);
        if (scenario === "deadline") expect(calls).toBeGreaterThan(1);
      }
    }
    } finally { vi.useRealTimers(); }
  });

  it.each(["fetch", "retry", "revoke", "revoke_fetch"] as const)("stops a mail lookup during %s", async (mode) => {
    vi.useFakeTimers();
    try {
    const clock = Date.parse("2026-10-12T13:00:00.000Z"); let calls = 0; let fetched!: () => void;
    const entered = new Promise<void>((resolve) => { fetched = resolve; });
    const linkSite = { ...site, verification: { kind: "link" as const, connection: "synthetic-mail-links", inboxId: "inbox_synthetic_05",
      sender: "security@example.invalid", subject: "Synthetic sign-in", urlHost: "auth.example.invalid", urlPathPrefix: "/verify/" } };
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { sites: { portal: linkSite } }, now: () => clock,
      fetch: async (input, init) => {
        if (String(input) === "http://127.0.0.1/custody") return String(init?.body).includes("revoke-host-copy")
          ? envelope({ revoked: true, provider401: true }) : envelope({ token: "synthetic-copy-token-value", copyId, identityId, expiresAt: "2026-10-12T13:05:00.000Z" });
        calls++; fetched();
        if (mode !== "fetch" && mode !== "revoke_fetch") return envelope({ status: "pending", reason: "no_mail_after" });
        return await new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }));
      } });
    const created = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: site.accountRef, flow: "site-sign-in", siteId: "portal",
      origin: "https://auth.example.invalid", kind: "verification-link", ttlSeconds: 300, codeAfter: "2026-10-12T12:59:59.000Z" });
    const controller = new AbortController(); const outcome = provider.consume(created.providerHandle, controller.signal).catch((error: unknown) => error);
    await entered; await vi.advanceTimersByTimeAsync(500); if (mode === "revoke" || mode === "revoke_fetch") await provider.revoke(created.providerHandle); else controller.abort();
    if (mode === "revoke") await vi.advanceTimersByTimeAsync(2_000);
    const error = await outcome; expect(error).toBeInstanceOf(Error); expect(calls).toBe(1);
    if (mode === "revoke" || mode === "revoke_fetch") expect(error).toMatchObject({ category: "provider_lease_expired" });
    else if (mode === "fetch") expect(error).toMatchObject({ category: "mail_lookup_unavailable", providerErrorName: "AbortError" });
    else expect(error).toMatchObject({ name: "AbortError" });
    } finally { vi.useRealTimers(); }
  });

  it.each(["timeout", "backoff"] as const)("bounds a %s lookup", async (mode) => {
    vi.useFakeTimers(); const start = Date.parse("2026-10-12T13:00:00.000Z"); vi.setSystemTime(start);
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => { const controller = new AbortController(); setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), ms); return controller.signal; });
    try {
      let calls = 0; const timestamps: number[] = []; let entered!: () => void; const started = new Promise<void>((resolve) => { entered = resolve; });
      const linkSite = { ...site, verification: { kind: "link" as const, connection: "synthetic-mail-links", inboxId: "inbox_synthetic_05", sender: "security@example.invalid", subject: "Synthetic sign-in", urlHost: "auth.example.invalid", urlPathPrefix: "/verify/" } };
      const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability", purposeConfig: { sites: { portal: linkSite } }, now: Date.now,
        fetch: async (input, init) => {
          if (String(input) === "http://127.0.0.1/custody") return envelope({ token: "synthetic-copy-token-value", copyId, identityId, expiresAt: new Date(start + 300_000).toISOString() });
          calls++; timestamps.push(Date.now()); entered();
          if (mode === "backoff") return envelope({ status: "pending", reason: "no_mail_after" });
          return await new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }));
        } });
      const created = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: site.accountRef, flow: "site-sign-in", siteId: "portal", origin: "https://auth.example.invalid", kind: "verification-link", ttlSeconds: 300, codeAfter: "2026-10-12T12:59:59.000Z" });
      let settled = false; const outcome = provider.consume(created.providerHandle).catch((error: unknown) => error).then((value) => { settled = true; return value; }); await started;
      if (mode === "timeout") { await vi.advanceTimersByTimeAsync(74_999); expect(settled).toBe(false); expect(timeoutSpy).toHaveBeenCalledWith(75_000); expect(calls).toBe(1); await vi.advanceTimersByTimeAsync(1); expect(await outcome).toMatchObject({ category: "mail_lookup_unavailable", providerErrorName: "TimeoutError" }); }
      else { await vi.advanceTimersByTimeAsync(180_000); expect(await outcome).toMatchObject({ providerErrorCode: "LINK_NO_MAIL_AFTER" }); expect(calls).toBeGreaterThan(40); expect(calls).toBeLessThanOrEqual(91); expect(timestamps.slice(1).every((at, i) => at - timestamps[i]! >= 2_000)).toBe(true); }
    } finally { vi.restoreAllMocks(); vi.useRealTimers(); }
  });

  it("opens only a generic verification link matching its configured host and path", async () => {
    const clock = Date.parse("2026-10-12T13:00:00.000Z");
    const linkSite = { ...site, verification: { kind: "link" as const, connection: "synthetic-mail-links", inboxId: "inbox_synthetic_05",
      sender: "security@example.invalid", subject: "Synthetic sign-in", urlHost: "auth.example.invalid", urlPathPrefix: "/verify/" } };
    const seen: Array<{ url: string; body: string }> = [];
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { sites: { "synthetic-portal": linkSite } }, now: () => clock,
      fetch: async (input, init) => {
        const url = String(input), body = String(init?.body ?? "");
        seen.push({ url, body });
        if (url === "http://127.0.0.1/custody" && body.includes('"operation":"connect-host"'))
          return envelope({ token: "synthetic-copy-token-value", copyId, identityId, expiresAt: "2026-10-12T13:05:00.000Z" });
        if (url.endsWith("/link")) return envelope({ status: "matched", url: "https://auth.example.invalid/verify/session?token=synthetic-value", receivedAt: "2026-10-12T13:00:01.000Z" });
        if (url === "http://127.0.0.1/custody" && body.includes('"operation":"revoke-host-copy"')) return envelope({ revoked: true, provider401: true });
        throw new Error("unexpected synthetic mail route");
      } });
    const created = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: site.accountRef, flow: "site-sign-in",
      siteId: "synthetic-portal", origin: "https://auth.example.invalid", kind: "verification-link", ttlSeconds: 300,
      codeAfter: "2026-10-12T12:59:59.000Z" });
    const value = await provider.consume(created.providerHandle);
    expect(Buffer.from(value).toString("utf8")).toBe("https://auth.example.invalid/verify/session?token=synthetic-value");
    value.fill(0);
    expect(JSON.parse(seen[1]!.body)).toMatchObject({ sender: "security@example.invalid", urlHost: "auth.example.invalid", urlPathPrefix: "/verify/" });
    expect(await provider.revoke(created.providerHandle)).toBe(true);
  });

  it.each([
    ["accepts a Keycloak reset link carrying client_id and tab_id", "https://auth.example.invalid/verify/action-token?key=synthetic&client_id=account-console&tab_id=abc", undefined],
    ["names an out-of-scope link without returning it", "https://auth.example.invalid/elsewhere?key=synthetic", "LINK_OUT_OF_SCOPE"],
    ["still refuses a redirect parameter", "https://auth.example.invalid/verify/x?redirect_uri=https://evil.invalid", "LINK_OUT_OF_SCOPE"],
    ["accepts a magic link whose callbackURL returns to the same host", "https://auth.example.invalid/verify/magic-link?token=synthetic&callbackURL=https%3A%2F%2Fauth.example.invalid%2Fapp", undefined],
    ["refuses a callbackURL to another host", "https://auth.example.invalid/verify/magic-link?token=synthetic&callbackURL=https%3A%2F%2Fevil.invalid%2Fapp", "LINK_OUT_OF_SCOPE"],
    ["refuses a protocol-relative callbackURL", "https://auth.example.invalid/verify/magic-link?token=synthetic&callbackURL=%2F%2Fevil.invalid%2Fapp", "LINK_OUT_OF_SCOPE"],
  ] as const)("%s", async (_name, linkUrl, expectedCode) => {
    const clock = Date.parse("2026-10-12T13:00:00.000Z");
    const linkSite = { ...site, verification: { kind: "link" as const, connection: "synthetic-mail-links", inboxId: "inbox_synthetic_06",
      sender: "security@example.invalid", subject: "Synthetic reset", urlHost: "auth.example.invalid", urlPathPrefix: "/verify/" } };
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { sites: { "synthetic-portal": linkSite } }, now: () => clock,
      fetch: async (input, init) => {
        const url = String(input), body = String(init?.body ?? "");
        if (url === "http://127.0.0.1/custody" && body.includes('"operation":"connect-host"'))
          return envelope({ token: "synthetic-copy-token-value", copyId, identityId, expiresAt: "2026-10-12T13:05:00.000Z" });
        if (url.endsWith("/link")) return envelope({ status: "matched", url: linkUrl, receivedAt: "2026-10-12T13:00:01.000Z" });
        if (url === "http://127.0.0.1/custody" && body.includes('"operation":"revoke-host-copy"')) return envelope({ revoked: true, provider401: true });
        throw new Error("unexpected synthetic mail route");
      } });
    const created = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: site.accountRef, flow: "site-sign-in",
      siteId: "synthetic-portal", origin: "https://auth.example.invalid", kind: "verification-link", ttlSeconds: 300,
      codeAfter: "2026-10-12T12:59:59.000Z" });
    const outcome = await provider.consume(created.providerHandle).then((value) => Buffer.from(value).toString("utf8"), (cause: unknown) => cause);
    if (expectedCode === undefined) expect(outcome).toBe(linkUrl);
    else {
      expect(outcome).toBeInstanceOf(ComputerUseSecretProviderFailure);
      expect((outcome as ComputerUseSecretProviderFailure).category).toBe("mail_result_invalid");
      expect((outcome as ComputerUseSecretProviderFailure).providerErrorCode).toBe(expectedCode);
      expect((outcome as Error).message).not.toContain("synthetic");
    }
  });

  it("refuses a throwaway desktop for Apple or Stripe when its section runs on the Mac", () => {
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { apple: { accountRef: apple.accountRef, runsOn: "mac", vaultPaths: apple.vaultPaths } } });
    expect(provider.configurationErrorFor("apple-asc")).toBe("Apple can only be signed in to using the configured agent Chrome profile on the Mac (runsOn \"mac\"), not on a throwaway desktop.");
    const throwaway = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { apple: { accountRef: apple.accountRef, runsOn: "throwaway", vaultPaths: apple.vaultPaths } } });
    const appleRefusal = provider.configurationErrorFor("apple-asc");
    expect(computerUseSafeGuardDetail(appleRefusal)).toBe(appleRefusal);
    expect(throwaway.configurationErrorFor("apple-asc")).toBeUndefined();
  });

  it("does not mint a codes inbox lease when Apple codes are absent and gives the human handoff", async () => {
    let custodyCalls = 0;
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { apple: { accountRef: apple.accountRef, vaultPaths: apple.vaultPaths } },
      fetch: async () => { custodyCalls += 1; return envelope({}); } });
    await expect(provider.create({ threadId, jobId, machineId: "bx-test", accountRef: apple.accountRef,
      flow: "apple-sign-in", origin: "https://appstoreconnect.apple.com", kind: "code", ttlSeconds: 90 }))
      .rejects.toThrow("codes-only inbox is not configured; stop and request the verification code from the account owner");
    expect(custodyCalls).toBe(0);
  });

  it.each([
    ["password", apple.vaultPaths.password, "synthetic-password"],
    ["identifier", apple.vaultPaths.email, "synthetic@example.invalid"],
  ] as const)("reads the configured Apple %s through the private vault route", async (kind, expectedPath, expectedValue) => {
    session();
    const seen: Array<{ url: string; body: string }> = [];
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { apple },
      fetch: async (input, init) => { seen.push({ url: String(input), body: String(init?.body) }); return envelope({ value: expectedValue }); } });
    const created = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: apple.accountRef,
      flow: "apple-sign-in", origin: "https://appstoreconnect.apple.com", kind, ttlSeconds: 90 });
    const value = await provider.consume(created.providerHandle);
    expect(Buffer.from(value).toString("utf8")).toBe(expectedValue);
    value.fill(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("http://127.0.0.1/vault");
    expect(JSON.parse(seen[0]!.body)).toEqual({ operation: "read", path: expectedPath });
    expect(await provider.revoke(created.providerHandle)).toBe(true);
  });

  it("reads the configured Stripe TOTP path and generates the current code on the host", async () => {
    session();
    let clock = 59_000;
    const seen: Array<{ url: string; body: string }> = [];
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { stripe }, now: () => clock,
      fetch: async (input, init) => { seen.push({ url: String(input), body: String(init?.body) }); return envelope({ value: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" }); } });
    expect(provider.accountRefFor("stripe-dashboard")).toBe(stripe.accountRef);
    const created = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: stripe.accountRef,
      flow: "stripe-dashboard", origin: "https://dashboard.stripe.com", kind: "totp", ttlSeconds: 900 });
    clock = 60_000;
    const value = await provider.consume(created.providerHandle);
    expect(Buffer.from(value).toString("ascii")).toBe("359152");
    value.fill(0);
    expect(JSON.parse(seen[0]!.body)).toEqual({ operation: "read", path: stripe.vaultPaths.totpSecret });
    expect(await provider.revoke(created.providerHandle)).toBe(true);
  });

  it("issues a one-use native app API-key handle for the configured vault path", async () => {
    session();
    const seen: Array<{ url: string; body: string }> = [];
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { apiKeys: { [apiKeyId]: appApiKey } },
      fetch: async (input, init) => { seen.push({ url: String(input), body: String(init?.body) }); return envelope({ value: "synthetic-api-key-value" }); } });
    expect(provider.apiKeyConfigurationErrorFor(apiKeyId)).toBeUndefined();
    expect(provider.apiKeyConfigurationErrorFor("missing-entry")).toContain("private input is disabled");
    expect(provider.apiKeyConfigFor(apiKeyId)).toEqual(appApiKey);
    const created = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: apiKeyId,
      apiKeyId, flow: "app-api-key", origin: `app-window:${apiKeyId}`, kind: "api-key", ttlSeconds: 90 });
    expect(created).not.toHaveProperty("value");
    const value = await provider.consume(created.providerHandle);
    expect(Buffer.from(value).toString("utf8")).toBe("synthetic-api-key-value");
    value.fill(0);
    expect(JSON.parse(seen[0]!.body)).toEqual({ operation: "read", path: appApiKey.vaultPath });
    expect(await provider.revoke(created.providerHandle)).toBe(true);
    const failure = await provider.consume(created.providerHandle).then(() => undefined, cause => cause as Error);
    expect(failure).toMatchObject({ category: "provider_lease_expired", message: "The host credential provider failed (provider_lease_expired)." });
    expect(failure?.message).not.toContain("synthetic-api-key-value");
  });

  it("mints one scoped codes copy, consumes only the configured code endpoint, and confirms revoke by 401", async () => {
    const seen: Array<{ url: string; method: string; body?: string }> = [];
    const provider = createComputerUseActAsSecretProvider({
      custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability", purposeConfig: { apple },
      now: () => Date.parse("2026-10-11T00:00:00Z"),
      fetch: async (input, init) => {
        const url = String(input), method = String(init?.method ?? "GET"), body = typeof init?.body === "string" ? init.body : undefined;
        seen.push({ url, method, ...(body ? { body } : {}) });
        if (url === "http://127.0.0.1/custody" && body?.includes('"operation":"connect-host"'))
          return envelope({ token: "synthetic-codes-token", copyId, identityId, expiresAt: "2026-10-11T00:01:00.000Z" });
        if (url.startsWith("https://actas.dev/api/v1/emails/") && url.endsWith("/code"))
          return envelope({ status: "matched", code: "123456", receivedAt: "2026-10-11T00:00:05.000Z" });
        if (url === "http://127.0.0.1/custody" && body?.includes('"operation":"revoke-host-copy"')) return envelope({ revoked: true, provider401: true });
        throw new Error("unexpected synthetic route");
      },
    });
    const created = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: apple.accountRef,
      flow: "apple-sign-in", origin: "https://appstoreconnect.apple.com", kind: "code", ttlSeconds: 60, codeAfter: "2026-10-10T23:59:59.000Z" });
    const value = await provider.consume(created.providerHandle);
    expect(Buffer.from(value).toString("utf8")).toBe("123456");
    value.fill(0);
    expect(await provider.revoke(created.providerHandle)).toBe(true);
    expect(seen.map((item) => item.url)).toEqual([
      "http://127.0.0.1/custody", "https://actas.dev/api/v1/emails/inbox_example_01/code", "http://127.0.0.1/custody",
    ]);
    expect(JSON.parse(seen[1]!.body!)).toEqual({ sender: apple.codes.sender, subject: apple.codes.subject,
      after: "2026-10-10T23:59:59.000Z", codePattern: "\\d{6}", timeoutMs: 45000 });
    expect(seen[2]!.body).toContain('"copyId":"' + copyId + '"');
  });

  it("enforces the server-copy lease deadline and lets the same handle revoke", async () => {
    let clock = Date.parse("2026-10-11T00:00:00Z");
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { apple }, now: () => clock,
      fetch: async (_input, init) => String(init?.body).includes('"operation":"connect-host"')
        ? envelope({ token: "synthetic-codes-token", copyId, identityId, expiresAt: "2026-10-11T00:00:30.000Z" })
        : envelope({ revoked: true, provider401: true }),
    });
    const created = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: apple.accountRef,
      flow: "apple-sign-in", origin: "https://appstoreconnect.apple.com", kind: "code", ttlSeconds: 60, codeAfter: "2026-10-10T23:59:59.000Z" });
    clock += 31_000;
    const failure = await provider.consume(created.providerHandle).then(() => undefined, cause => cause as Error);
    expect(failure).toMatchObject({ category: "provider_lease_expired", message: "The host credential provider failed (provider_lease_expired)." });
    expect(failure?.message).not.toContain("synthetic-codes-token");
    expect(await provider.revoke(created.providerHandle)).toBe(true);
  });

  it("revokes the codes copy after an expired response without retrying code lookup", async () => {
    let codeLookups = 0, revokeCalls = 0;
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { apple: { ...apple, codes: { ...apple.codes, sender: "synthetic@apple.com" } } },
      now: () => Date.parse("2026-10-11T00:00:00Z"),
      fetch: async (input, init) => {
        const url = String(input), body = typeof init?.body === "string" ? init.body : "";
        if (url === "http://127.0.0.1/custody" && body.includes('"operation":"connect-host"'))
          return envelope({ token: "synthetic-codes-token", copyId, identityId, expiresAt: "2026-10-11T00:01:00.000Z" });
        if (url.endsWith("/code")) { codeLookups += 1; return new Response("{}", { status: 401 }); }
        if (url === "http://127.0.0.1/custody" && body.includes('"operation":"revoke-host-copy"')) { revokeCalls += 1; return envelope({ revoked: true, provider401: true }); }
        throw new Error("unexpected synthetic route");
      },
    });
    const created = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: apple.accountRef,
      flow: "apple-sign-in", origin: "https://appstoreconnect.apple.com", kind: "code", ttlSeconds: 60, codeAfter: "2026-10-10T23:59:59.000Z" });
    const result = await runPrivateInputAttempt(() => provider.consume(created.providerHandle), async () => undefined,
      () => provider.revoke(created.providerHandle));
    expect(result).toMatchObject({ accepted: false, failed: true, revokeConfirmed: true, failureStep: "provider_consume",
      providerCategory: "mail_lookup_rejected" });
    expect(result.providerErrorCode).toBe("HTTP_401");
    expect(codeLookups).toBe(1);
    expect(revokeCalls).toBe(1);
  });
});

describe("private input failure cleanup", () => {
  it("keeps only identifiers, passwords and one-time codes on the private credential path", () => {
    expect(isPrivateCredentialKind("identifier")).toBe(true);
    expect(isPrivateCredentialKind("password")).toBe(true);
    expect(isPrivateCredentialKind("code")).toBe(true);
    expect(isPrivateCredentialKind("totp")).toBe(true);
  });

  it("revokes even when consume throws before returning bytes", async () => {
    let revoked = 0;
    const result = await runPrivateInputAttempt(async () => { throw new Error("synthetic consume failure"); }, async () => undefined,
      async () => { revoked += 1; return true; });
    expect(result).toMatchObject({ accepted: false, failed: true, revokeConfirmed: true, failureStep: "provider_consume", providerErrorName: "Error" });
    expect(revoked).toBe(1);
  });

  it("preserves a fixed host-vault failure category through provider consume without retaining response text", async () => {
    let revoked = 0;
    const result = await runPrivateInputAttempt(async () => {
      throw new ComputerUseSecretProviderFailure("host_vault_rejected");
    }, async () => undefined, async () => { revoked += 1; return true; });
    expect(result).toMatchObject({ accepted: false, failed: true, revokeConfirmed: true, failureStep: "provider_consume",
      providerCategory: "host_vault_rejected", providerErrorName: "ComputerUseSecretProviderFailure" });
    expect(JSON.stringify(result)).not.toContain("token");
    expect(revoked).toBe(1);
  });

  it.each(["auth", "host_grant", "request_shape", "upstream_rejected", "upstream_unavailable"] as const)(
    "carries only the sanitized host-vault reason %s into the private-input receipt", async (reasonCategory) => {
      session();
      const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
        purposeConfig: { sites: { synthetic: site } },
        fetch: async () => new Response(JSON.stringify({ error: "secret path and upstream body must not escape", reasonCategory }), { status: 403 }) });
      const handle = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: site.accountRef,
        flow: "site-sign-in", siteId: "synthetic", origin: "https://portal.example.invalid", kind: "identifier", ttlSeconds: 90 });
      const result = await runPrivateInputAttempt(() => provider.consume(handle.providerHandle), async () => undefined,
        () => provider.revoke(handle.providerHandle));
      expect(result).toMatchObject({ failureStep: "provider_consume", providerCategory: "host_vault_rejected", providerErrorCode: reasonCategory });
      expect(JSON.stringify(result)).not.toContain("secret path");
      expect(JSON.stringify(result)).not.toContain("upstream body");
    });

  it.each([
    ["TimeoutError", Object.assign(new Error("signal timed out"), { name: "TimeoutError" }), undefined],
    ["TypeError", Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }), "ECONNREFUSED"],
  ] as const)("keeps the %s class when the host vault cannot be reached", async (name, thrown, code) => {
    session();
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { sites: { synthetic: site } }, fetch: async () => { throw thrown; } });
    const handle = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: site.accountRef,
      flow: "site-sign-in", siteId: "synthetic", origin: "https://portal.example.invalid", kind: "identifier", ttlSeconds: 90 });
    const result = await runPrivateInputAttempt(() => provider.consume(handle.providerHandle), async () => undefined,
      () => provider.revoke(handle.providerHandle));
    expect(result).toMatchObject({ failureStep: "provider_consume", providerCategory: "host_vault_unavailable", providerErrorName: name,
      ...(code ? { providerErrorCode: code } : {}) });
  });

  it("does not trust an unknown host-vault reason or response text", async () => {
    session();
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { sites: { synthetic: site } },
      fetch: async () => new Response(JSON.stringify({ error: "private content", reasonCategory: "private content" }), { status: 403 }) });
    const handle = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: site.accountRef,
      flow: "site-sign-in", siteId: "synthetic", origin: "https://portal.example.invalid", kind: "identifier", ttlSeconds: 90 });
    const result = await runPrivateInputAttempt(() => provider.consume(handle.providerHandle), async () => undefined,
      () => provider.revoke(handle.providerHandle));
    expect(result.providerErrorCode).toBe("HTTP_403");
    expect(JSON.stringify(result)).not.toContain("private content");
  });

  it("zeros returned bytes and revokes when stdin typing throws", async () => {
    let revoked = 0;
    const bytes = Buffer.from("synthetic");
    const result = await runPrivateInputAttempt(async () => bytes, async () => { throw new PrivateInputStepError(
      "xdotool_type", 23, "focused field denied test@example.com token_abcdefghijklmnopqrstuvwxyz0123456789",
    ); }, async () => { revoked += 1; return false; });
    expect(result).toMatchObject({ accepted: false, failed: true, revokeConfirmed: false, failureStep: "xdotool_type", exitCode: 23,
      stderrTail: "focused field denied [redacted-email] [redacted]" });
    expect(bytes.every((byte) => byte === 0)).toBe(true);
    expect(revoked).toBe(1);
  });

  it("records provider revoke uncertainty separately after successful typing", async () => {
    const bytes = Buffer.from("synthetic");
    const result = await runPrivateInputAttempt(async () => bytes, async () => undefined, async () => false);
    expect(result).toEqual({ accepted: true, failed: true, revokeConfirmed: false, failureStep: "provider_revoke" });
    expect(bytes.every((byte) => byte === 0)).toBe(true);
  });
});
