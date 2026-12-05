// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- Synthetic loopback broker; ActAs is a fixture fetch stub.
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("electron", () => ({
  app: { isPackaged: false },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    decryptStringAsync: async (value: Buffer) => ({ result: value.toString("utf8"), shouldReEncrypt: false }),
    encryptStringAsync: async (value: string) => Buffer.from(value),
  },
  shell: { openExternal: async () => { throw new Error("No external browser in this fixture"); } },
}));
vi.mock("../electron/LocalSecretStorage.ts", () => ({
  createLocalSecretStorage: () => ({ encrypt: (s: string) => Buffer.from(s), decrypt: (s: Buffer) => s.toString("utf8") }),
  isLocalSecret: () => false,
}));
vi.mock("./ActAsOneClick.ts", () => ({ createActAsOneClick: () => ({ close: () => {} }), setActAsOneClickHost: () => {} }));
vi.mock("../settings/AgentBrowserProfile.ts", () => ({ resolveAgentProfileDirectory: async () => ({ refusal: "chrome_profile_unavailable" }) }));
vi.mock("./ActAsNativeEnrollmentTransport.ts", () => ({
  requestActAsNativeEnrollment: vi.fn(), requestActAsNativeSeat: vi.fn(), requestActAsNativeCredential: vi.fn(),
}));
import { startActAsCustody } from "./ActAsCustody.ts";

const infrastructure = "f0000009-0000-8000-8000-000000000009";
const otherSeat = "c0d414df-0000-4000-8000-00000000000a";
const ownerId = "f000000a-0000-4000-9000-00000000000a";
const identity = "agt_0d3f6c1e-5a4b-4c3d-9e2f-1a2b3c4d5e6f";
const apiUrl = "https://synthetic.invalid";
const phoneResource = "f0000004-0000-4000-8000-000000000001";
const secrets = ["SYNTH-PASSWORD", "JBSWY3DPEHPK3PXP", "otpauth://", "SYNTH-BACKUP-1", "SYNTH-SECRET-VALUE", "+15550000000"];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// Deliberately value-bearing: the projection must drop anything ActAs (or a regression) might add.
const entries = [
  { id: "res-login", path: "/acme/github/login", kind: "login", updatedAt: "2026-10-01T00:00:00Z", value: "SYNTH-SECRET-VALUE",
    login: { title: "GitHub", url: "https://github.com/login", signInMethod: "password", ssoAccountId: null, phoneId: null,
      codeDelivery: { via: "totp", emailId: null, phoneId: null }, session: null, identifier: "ops@example.invalid",
      hasPassword: true, hasStoredPassword: true, hasTotp: true, has_passkey: false, backupCodes: 10,
      password: "SYNTH-PASSWORD", totp: { seed: "JBSWY3DPEHPK3PXP", issuer: "GitHub", label: "ops" }, codes: ["SYNTH-BACKUP-1"] } },
  { id: "res-totp", path: "/acme/x/totp", kind: "totp", issuer: "X", label: "acmehq",
    uri: "otpauth://totp/X:acmehq?secret=JBSWY3DPEHPK3PXP" },
];
const accounts = [{ id: "acct-1", identityId: identity, service: "github", serviceVerification: "known", username: "acme-agents",
  email: "ops@example.invalid", status: "active", source: "manual", detected: false, createdAt: "2026-10-01T00:00:00Z",
  closedAt: null, savedLogin: "res-login", vaultRef: null, vaultItem: "/acme/github/login",
  phone: { id: "phone-1", number: "+15550000000" }, password: "SYNTH-PASSWORD", grants: [] }];

async function fixture({ account = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "custody-inventory-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  const closers: Array<() => Promise<void>> = [];
  cleanups.push(async () => {
    for (const close of closers) await close();
    vi.unstubAllGlobals();
    Object.defineProperty(process, "platform", platform);
    await fs.rm(root, { recursive: true, force: true });
  });
  const encrypted = path.join(root, "actas-custody/management.enc");
  await fs.mkdir(path.dirname(encrypted));
  if (account) await fs.writeFile(encrypted, JSON.stringify({
    version: 1, custodyOwner: infrastructure,
    management: { apiUrl, token: "DUMMY_ONLY_NO_SECRET_fixture", label: "fixture", ownerId },
    connectionNames: {}, runners: {},
  }));
  const upstream: string[] = [];
  const actualFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const target = new URL(url);
    if (target.hostname === "127.0.0.1") return actualFetch(url, init);
    upstream.push((init?.method ?? "GET") + " " + target.pathname + target.search);
    if (target.origin === apiUrl && target.pathname === "/api/v1/identities/" + identity + "/accounts")
      return Response.json({ data: accounts });
    if (target.origin === apiUrl && target.pathname === "/api/v1/vault/entries")
      return Response.json({ data: entries });
    if (target.origin === apiUrl && target.pathname === "/api/v1/identities/" + identity + "/resources/" + phoneResource)
      return Response.json({ data: { identityId: identity, resourceId: phoneResource, number: "+15550000000" } });
    throw new Error("No other upstream request in this fixture");
  });
  const host = await startActAsCustody(root);
  closers.push(host.close);
  const custody = async (body: Record<string, unknown>) => {
    const response = await actualFetch(host.bootstrap.url, {
      method: "POST", headers: { authorization: "Bearer " + host.bootstrap.token, "content-type": "application/json" },
      body: JSON.stringify({ operation: "management-call", threadId: infrastructure, ...body }),
    });
    return { status: response.status, text: await response.text() };
  };
  return { custody, upstream, encrypted };
}

it("#187 reports missing, stored and loaded account records through the custody broker", async () => {
  const operation = { operation: "vault-availability" };
  const empty = await fixture({ account: false });
  const read = async (host: typeof empty, connected: boolean) => {
    const response = await host.custody(operation);
    expect(response.status).toBe(200);
    expect(JSON.parse(response.text).result).toEqual({ connected });
  };

  await read(empty, false);
  await fs.writeFile(empty.encrypted, "unloaded fixture record");
  await read(empty, true);
  const status = await empty.custody({ operation: "status", administrator: true });
  expect(JSON.parse(status.text).result).toMatchObject({ stored: true, loaded: false });
  expect(empty.upstream).toEqual([]);

  const loaded = await fixture();
  await loaded.custody({ operation: "fixture-barrier" });
  const loadedStatus = await loaded.custody({ operation: "status", administrator: true });
  expect(JSON.parse(loadedStatus.text).result).toMatchObject({ stored: true, loaded: true });
  await fs.unlink(loaded.encrypted);
  await read(loaded, true);
});

it("lists an identity's accounts and vault entry metadata with no values crossing IPC", async () => {
  const f = await fixture();
  const listed = await f.custody({ resource: "identities", method: "GET", id: identity, action: "accounts", query: { status: "active" } });
  expect(listed.status).toBe(200);
  expect(JSON.parse(listed.text).result.data).toEqual([{ id: "acct-1", identityId: identity, service: "github",
    serviceVerification: "known", username: "acme-agents", email: "ops@example.invalid", status: "active", source: "manual",
    detected: false, createdAt: "2026-10-01T00:00:00Z", closedAt: null, savedLogin: "res-login",
    vaultItem: "/acme/github/login", vaultRef: null, phoneId: "phone-1" }]);
  const vault = await f.custody({ resource: "vault-entries", method: "GET", query: { ownerId, productId: "acme" } });
  expect(vault.status).toBe(200);
  expect(JSON.parse(vault.text).result.data).toEqual([
    { id: "res-login", path: "/acme/github/login", kind: "login", productId: "acme", title: "GitHub",
      fieldNames: ["title", "url", "signInMethod", "codeDelivery", "identifier", "password", "totp", "backupCodes"],
      hasTotp: true, hasPasskey: false, backupCodeCount: 10, signInMethod: "password", codeDeliveryVia: "totp", totpIssuer: null, totpLabel: null },
    { id: "res-totp", path: "/acme/x/totp", kind: "totp", productId: "acme", title: null, fieldNames: ["totp"],
      hasTotp: true, hasPasskey: false, backupCodeCount: 0, signInMethod: null, codeDeliveryVia: null, totpIssuer: "X", totpLabel: "acmehq" },
  ]);
  for (const secret of secrets) {
    expect(listed.text).not.toContain(secret);
    expect(vault.text).not.toContain(secret);
  }
  expect(vault.text).not.toContain("ops@example.invalid");
  expect(f.upstream).toEqual([
    "GET /api/v1/identities/" + identity + "/accounts?status=active",
    "GET /api/v1/vault/entries?ownerId=" + ownerId + "&productId=acme",
  ]);
});

it("refuses other methods, queries and callers before reaching ActAs", async () => {
  const f = await fixture();
  for (const body of [
    { resource: "vault-entries", method: "POST", query: { ownerId } },
    { resource: "vault-entries", method: "DELETE", id: "res-login" },
    { resource: "vault-entries", method: "GET", query: { ownerId, path: "/acme" } },
    { resource: "vault-entries", method: "GET" },
    { resource: "identities", method: "POST", id: identity, action: "accounts" },
    { resource: "identities", method: "GET", id: identity, action: "accounts", query: { status: "active", source: "manual" } },
    { resource: "identities", method: "GET", id: "not-an-identity", action: "accounts" },
    { resource: "vault-entries", method: "GET", query: { ownerId }, threadId: otherSeat },
  ]) expect((await f.custody(body)).status, JSON.stringify(body)).not.toBe(200);
  expect(f.upstream).toEqual([]);
});

it("attaches one resource to one identity with an empty body and passes back only the two ids", async () => {
  const f = await fixture();
  const attached = await f.custody({ resource: "identities", method: "POST", id: identity, action: "resources", resourceId: phoneResource });
  expect(attached.status).toBe(200);
  expect(JSON.parse(attached.text).result.data).toEqual({ identityId: identity, resourceId: phoneResource });
  expect(attached.text).not.toContain("+15550000000");
  expect(f.upstream).toEqual(["POST /api/v1/identities/" + identity + "/resources/" + phoneResource]);
});

it("refuses every other resources shape before reaching ActAs", async () => {
  const f = await fixture();
  for (const body of [
    { resource: "identities", method: "DELETE", id: identity, action: "resources", resourceId: phoneResource },
    { resource: "identities", method: "GET", id: identity, action: "resources", resourceId: phoneResource },
    { resource: "identities", method: "POST", id: identity, action: "resources" },
    { resource: "identities", method: "POST", id: identity, action: "resources", resourceId: "../clients" },
    { resource: "identities", method: "POST", id: "not-an-identity", action: "resources", resourceId: phoneResource },
    { resource: "identities", method: "POST", id: identity, action: "resources", resourceId: phoneResource, body: {} },
    { resource: "clients", method: "POST", id: identity, action: "resources", resourceId: phoneResource },
    { resource: "identities", method: "POST", id: identity, action: "email", resourceId: phoneResource },
    { resource: "identities", method: "POST", id: identity, action: "resources", resourceId: phoneResource, threadId: otherSeat },
  ]) expect((await f.custody(body)).status, JSON.stringify(body)).not.toBe(200);
  expect(f.upstream).toEqual([]);
});
