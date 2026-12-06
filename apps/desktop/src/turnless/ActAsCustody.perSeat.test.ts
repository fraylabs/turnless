// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalDate:off -- Synthetic loopback broker; native ActAs credential and seat calls are mocked.
import { createHmac } from "node:crypto";
import * as NodeEvents from "node:events";
import type * as NodeHttps from "node:https";
import * as NodeStream from "node:stream";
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
  requestActAsNativeExtension: vi.fn(),
}));
import { seedCompanySeatSettings } from "../../../../turnless/modules/company-seat-settings.mjs";
import { startActAsCustody } from "./ActAsCustody.ts";
import { digestActiveSeats } from "./ActAsLegacyAccessSnapshot.ts";
import { requestActAsNativeCredential, requestActAsNativeEnrollment, requestActAsNativeExtension, requestActAsNativeSeat } from "./ActAsNativeEnrollmentTransport.ts";

const infrastructure = "f0000009-0000-8000-8000-000000000009";
const seatA = "c0d414df-0000-4000-8000-00000000000a";
const seatB = "c0d414df-0000-4000-8000-00000000000b";
const unbound = "c0d414df-0000-4000-8000-00000000000c";
const workflowSeat = "e1f0c2a1-0000-5000-8000-0000000000f1";
const workflowRun = "agent-run-5f0c2a1e-0000-4000-8000-000000000001";
const ownerId = "f000000a-0000-4000-9000-00000000000a";
const installationId = "a".repeat(64);
const apiUrl = "https://synthetic.invalid";
const bindingOf = (seatId: string) => "binding-" + seatId;
/** The bearer a vault caller sends: the thread, then an HMAC of its purpose over the broker token. */
const vaultBearer = (seatId: string, token: string, purpose: "seat" | "fill" | "run" = "seat", signedFor = seatId) =>
  seatId + "." + createHmac("sha256", token).update("actas-vault-" + purpose + ":" + signedFor).digest("base64url");
const credential = vi.mocked(requestActAsNativeCredential);
const seatCall = vi.mocked(requestActAsNativeSeat);
const enrollment = vi.mocked(requestActAsNativeEnrollment);
const extension = vi.mocked(requestActAsNativeExtension);
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  credential.mockReset();
  seatCall.mockReset();
  enrollment.mockReset();
  extension.mockReset();
});

const policy = { data: { schemaVersion: 1, ownerId, revision: 3, bindings: [infrastructure, seatA, seatB, workflowSeat].map(seatId => ({
  bindingId: bindingOf(seatId), seatId, installationId, identityId: "identity-" + seatId, status: "active", vault: [], connections: [],
})) } };

/** Management-principal POSTs to /vault/new: what custody sent, with its auth header, and the replies to give. */
const vaultNew: { calls: Array<{ authorization: string | null; body: unknown }>; replies: Response[] } = { calls: [], replies: [] };

type SeatHandler = (input: { route: string; method: string; token: string; seatId: string; body?: unknown }) => Response | undefined;

/** Synthetic ActAs: one credential per POST bound to the binding in the route; seat calls go to `onSeat`. */
function fakeActAs(onSeat: SeatHandler = () => undefined, connectionRules: Record<string, unknown[]> = {}) {
  let serial = 0;
  const credentials: string[] = [];
  credential.mockImplementation(async input => {
    credentials.push(input.method + " " + input.route);
    if (input.method === "DELETE") return Response.json({ data: { schemaVersion: 1, revoked: true } });
    const body = input.body as Record<string, unknown>;
    const credentialId = "credential-" + ++serial;
    return Response.json({ data: { schemaVersion: 1, kind: "seat", apiUrl, ownerId: body.ownerId, installationId: body.installationId,
      seatId: body.seatId, identityId: body.identityId, bindingId: bindingOf(String(body.seatId)), policyRevision: body.policyRevision,
      rosterRevision: body.rosterRevision, credentialId, issuedAt: Date.now(), expiresAt: body.expiresAt,
      credential: "actas_s_" + credentialId + ".SYNTHETIC_ONLY" } }, { status: 201 });
  });
  const seatCalls: Array<{ route: string; method: string; token: string; seatId: string; body?: unknown }> = [];
  seatCall.mockImplementation(async input => {
    const seatId = input.seat?.seatId ?? "";
    const call = { route: input.route, method: input.method ?? "GET", token: input.token, seatId,
      ...(input.body === undefined ? {} : { body: input.body }) };
    seatCalls.push(call);
    const handled = onSeat(call);
    if (handled) return handled;
    if (input.route === "/agent-access/self")
      return Response.json({ data: { schemaVersion: 1, ownerId, bindingId: bindingOf(seatId), installationId, seatId,
        identityId: "identity-" + seatId, status: "active", policyRevision: 3, rosterRevision: 1,
        rosterExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        rules: { vault: [], connections: connectionRules[seatId] ?? [] } } });
    throw new Error("No other seat route in this fixture: " + input.route);
  });
  return { credentials, seatCalls };
}

async function fixture(clients: unknown[] = [], agentAccess: Record<string, unknown> = {}, management = true, companySettings = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "custody-per-seat-"));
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
  if (management) await fs.writeFile(encrypted, JSON.stringify({
    version: 1, custodyOwner: infrastructure,
    management: { apiUrl, token: "DUMMY_ONLY_NO_SECRET_fixture", label: "fixture", ownerId, expiresAt: Date.now() + 30 * 86_400_000 },
    connectionNames: {}, runners: {},
    agentAccess: { installationId, rosterRevision: 1, rosterDigest: "b".repeat(64), activeSeatIds: [infrastructure, seatA, seatB, unbound],
      ...agentAccess },
  }));
  const minted: Array<Record<string, unknown>> = [];
  const deleted: string[] = [];
  const actualFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const target = new URL(url);
    if (target.hostname === "127.0.0.1") return actualFetch(url, init);
    if (target.origin === apiUrl && target.pathname === "/api/v1/agent-access/policy" && target.searchParams.get("ownerId") === ownerId)
      return Response.json(policy);
    if (target.origin === apiUrl && target.pathname === "/api/v1/clients" && (init?.method ?? "GET") === "GET")
      return Response.json({ data: [...clients, ...minted] });
    if (target.origin === apiUrl && target.pathname === "/api/v1/clients" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      const copy = { ...body, id: "copy-" + (minted.length + 1) };
      minted.push(copy);
      return Response.json({ data: { token: "synthetic-copy-token", client: { id: copy.id }, id: copy.id } }, { status: 201 });
    }
    if (target.origin === apiUrl && target.pathname.startsWith("/api/v1/clients/") && init?.method === "DELETE") {
      deleted.push(decodeURIComponent(target.pathname.slice("/api/v1/clients/".length)));
      return Response.json({ data: { revoked: true } });
    }
    if (target.origin === apiUrl && target.pathname === "/api/v1/vault/new" && init?.method === "POST") {
      vaultNew.calls.push({ authorization: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) });
      return vaultNew.replies.shift() ?? Response.json({ error: { code: "internal_error" } }, { status: 500 });
    }
    throw new Error("No other upstream request in this fixture");
  });
  const companyRoot = companySettings ? await fs.realpath(root) : undefined;
  if (companyRoot) seedCompanySeatSettings(companyRoot, {
    lead: "lead-seat", recovery: "recovery-seat", vault: "vault-seat",
    mailCodeConnection: { connection: "fixture-codes", inboxId: "eml_approved" },
  });
  const host = await startActAsCustody(root, companyRoot);
  closers.push(host.close);
  const custody = async (body: Record<string, unknown>) => {
    const response = await actualFetch(host.bootstrap.url, {
      method: "POST", headers: { authorization: "Bearer " + host.bootstrap.token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as { result?: any; error?: string } };
  };
  const vault = async (seatId: string, body: Record<string, unknown>, purpose: "seat" | "fill" | "run" = "seat", signedFor = seatId) => {
    const response = await actualFetch(host.bootstrap.vaultUrl, {
      method: "POST", headers: { authorization: "Bearer " + vaultBearer(seatId, host.bootstrap.token, purpose, signedFor), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as { result?: any; reasonCategory?: string; reasonCode?: string } };
  };
  const stored = async () => JSON.parse(await fs.readFile(encrypted, "utf8")) as Record<string, any>;
  return { custody, vault, stored, minted, deleted, root };
}

it("gives each seat its own bearer and refuses a seat with no binding at binding lookup", async () => {
  const actas = fakeActAs(call => call.route.startsWith("/vault/entries") ? Response.json({ data: [] }) : undefined);
  const f = await fixture([{ id: "client-shared", name: "shared", identityId: "identity-x", scopes: ["emails:read"], resourceIds: ["*"] }]);
  expect((await f.vault(seatA, { operation: "list", prefix: "/" })).status).toBe(200);
  expect((await f.vault(seatB, { operation: "list", prefix: "/" })).status).toBe(200);
  const saved = await f.stored();
  expect(Object.keys(saved.seatBearers).sort()).toEqual([seatA, seatB]);
  expect(saved.seatBearers[seatA].bindingId).toBe(bindingOf(seatA));
  expect(saved.seatBearers[seatB].bindingId).toBe(bindingOf(seatB));
  expect(saved.seatBearers[seatA].token).not.toBe(saved.seatBearers[seatB].token);
  const lists = actas.seatCalls.filter(call => call.route.startsWith("/vault/entries"));
  expect(lists.map(call => [call.seatId, call.token])).toEqual([
    [seatA, saved.seatBearers[seatA].token], [seatB, saved.seatBearers[seatB].token]]);

  const refused = await f.custody({ operation: "connect", connection: "shared", minutes: 5, threadId: unbound, scratch: f.root });
  expect(refused.status).toBe(400);
  expect(refused.body.error).toMatch(/^ActAs seat access unavailable at binding lookup \(/);
  expect((await f.stored()).seatBearers[unbound]).toBeUndefined();
  expect(JSON.stringify(refused.body)).not.toContain("SYNTHETIC_ONLY");
});

it("renews a lapsed ActAs roster before a seat's first issue after a restart, and names a failed step", async () => {
  const order: string[] = [];
  const actas = fakeActAs(call => call.route.startsWith("/vault/entries") ? Response.json({ data: [] }) : undefined);
  const issue = credential.getMockImplementation()!;
  credential.mockImplementation(async input => { order.push("credential " + input.method); return issue(input); });
  enrollment.mockImplementation(async input => {
    order.push("roster " + input.route);
    return Response.json({ data: { rosterRevision: 1, digest: "e".repeat(64), expiresAt: Date.now() + 300_000 } });
  });
  const seats = [infrastructure, seatA, seatB, unbound].sort();
  // ActAs keeps a roster for five minutes; Turnless was closed longer than that.
  const f = await fixture([], { rosterDigest: digestActiveSeats(seats).digest, nativeRosterProofDigest: "c".repeat(64),
    actAsRosterDigest: "d".repeat(64), actAsRosterExpiresAt: new Date(Date.now() - 600_000).toISOString() });
  expect((await f.vault(seatA, { operation: "list", prefix: "/turnless/" })).status).toBe(200);
  expect(order).toEqual(["roster /agent-access/roster", "credential POST"]);
  expect(enrollment.mock.calls[0]![0].body).toMatchObject({ rosterRevision: 1, complete: true, activeSeatIds: seats });
  expect((await f.stored()).agentAccess.actAsRosterDigest).toBe("e".repeat(64));
  expect(actas.seatCalls.some(call => call.route.startsWith("/vault/entries") && call.seatId === seatA)).toBe(true);

  // A fresh roster is not renewed again; a failed issue names its step to the caller and in startup.log, once.
  const refused = await f.vault(unbound, { operation: "list", prefix: "/" });
  expect(refused.status).toBe(403);
  expect((refused.body as { error?: string }).error)
    .toBe("ActAs seat access unavailable at binding lookup (no active binding for this seat).");
  expect(refused.body).toMatchObject({ reasonCategory: "host_grant", reasonCode: "seat_bearer_unavailable" });
  await f.vault(unbound, { operation: "list", prefix: "/" });
  expect(enrollment).toHaveBeenCalledTimes(1);
  const log = await fs.readFile(path.join(f.root, "actas-custody/startup.log"), "utf8");
  const lines = log.split("\n").filter(line => line.includes("seat bearer " + unbound));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/^\[Turnless\] \d{4}-\d\d-\d\dT[\d:.]+Z seat bearer /);
  expect(lines[0]).toContain(unbound + " failed at binding lookup (no active binding for this seat)");
});

it("sends vault operations to ActAs seat routes with the caller's bearer, and maps seat_vault_denied to a refusal", async () => {
  const actas = fakeActAs(call => {
    if (call.route.startsWith("/vault/entries")) return Response.json({ data: [{ path: "/acme/site/login" }] });
    if (call.route === "/vault/move") return Response.json({ data: { schemaVersion: 1, moved: true } });
    if (call.route === "/vault/set" && call.seatId === seatB)
      return Response.json({ error: { code: "seat_vault_denied" } }, { status: 403 });
    return undefined;
  });
  const f = await fixture();
  const list = await f.vault(seatA, { operation: "list", prefix: "/acme/" });
  expect(list.body.result).toEqual({ paths: ["/acme/site/login"] });
  const moved = await f.vault(seatA, { operation: "move", from: "/acme-public/site/login", to: "/acme/site/login" });
  expect(moved.body.result).toEqual({ moved: true, from: "/acme-public/site/login", to: "/acme/site/login" });
  const tokenA = (await f.stored()).seatBearers[seatA].token;
  const listCall = actas.seatCalls.find(call => call.route.startsWith("/vault/entries"))!;
  expect(listCall).toMatchObject({ method: "GET", seatId: seatA, token: tokenA });
  expect(new URLSearchParams(listCall.route.split("?")[1]).get("path")).toBe("/acme");
  const moveCall = actas.seatCalls.find(call => call.route === "/vault/move")!;
  expect(moveCall).toMatchObject({ method: "POST", seatId: seatA, token: tokenA, body: {
    schemaVersion: 1, ownerId, productId: null, source: "/acme-public/site/login", destination: "/acme/site/login",
    idempotencyKey: expect.any(String) } });
  expect(seatCall.mock.calls.find(([input]) => input.route === "/vault/move")![0].seat)
    .toEqual({ seatId: seatA, installationId });

  // No local grant check: any path goes to ActAs, which refuses it.
  const denied = await f.vault(seatB, { operation: "write", path: "/anything/at/all", value: "synthetic" });
  expect(denied.status).toBe(403);
  expect(denied.body).toMatchObject({ reasonCategory: "host_grant", reasonCode: "seat_vault_denied" });
  expect(actas.seatCalls.some(call => call.route === "/vault/set" && call.seatId === seatB)).toBe(true);
});

it("sends saved browser sessions to ActAs's session routes and passes a revision conflict through", async () => {
  const value = { version: 1, loginPath: "/acme/site/login", storageState: { cookies: [], origins: [] }, userAgent: "UA", egressId: "turnless-browser" };
  const actas = fakeActAs(call => {
    const body = call.body as Record<string, unknown> | undefined;
    if (call.route === "/vault/session/get" && body?.path === "/acme/denied/session") return Response.json({ error: { code: "product_denied", message: "private detail" } }, { status: 403 });
    if (call.route === "/vault/session/get" && body?.path === "/acme/longcode/session") return Response.json({ error: { code: "a".repeat(32), message: "private detail" } }, { status: 403 });
    if (call.route === "/vault/session/get")
      return body?.path === "/acme/site/session" ? Response.json({ data: { value, revision: 2, savedAt: "x" } })
        : Response.json({ error: { code: "not_found" } }, { status: 404 });
    if (call.route === "/vault/session/put")
      return body?.expectedRevision === 2 ? Response.json({ data: { revision: 3 } })
        : Response.json({ error: { code: "session_conflict" } }, { status: 409 });
    return undefined;
  });
  const f = await fixture();
  const read = await f.vault(seatA, { operation: "session-get", path: "/acme/site/session" });
  expect(read.body.result).toEqual({ value, revision: 2 });
  expect(actas.seatCalls.find(call => call.route === "/vault/session/get")).toMatchObject({ method: "POST", seatId: seatA,
    body: { ownerId, productId: null, path: "/acme/site/session" } });
  const deniedSession = await f.vault(seatA, { operation: "session-get", path: "/acme/denied/session" });
  expect(deniedSession.body).toMatchObject({ reasonCategory: "upstream_rejected", reasonCode: "product_denied", error: "ActAs vault request refused (product_denied)." });
  const longCode = await f.vault(seatA, { operation: "session-get", path: "/acme/longcode/session" });
  expect(longCode.body).toMatchObject({ reasonCategory: "upstream_rejected", error: "ActAs vault request refused." });
  expect(longCode.body.reasonCode).toBeUndefined();
  const missing = await f.vault(seatA, { operation: "session-get", path: "/acme/other/session" });
  expect(missing.body).toMatchObject({ reasonCategory: "not_found" });

  const saved = await f.vault(seatA, { operation: "session-put", path: "/acme/site/session", expectedRevision: 2, value });
  expect(saved.body.result).toEqual({ saved: true, path: "/acme/site/session", revision: 3 });
  expect(actas.seatCalls.find(call => call.route === "/vault/session/put")!.body).toEqual({
    ownerId, productId: null, path: "/acme/site/session", value, expectedRevision: 2 });
  const conflict = await f.vault(seatA, { operation: "session-put", path: "/acme/site/session", expectedRevision: 1, value });
  expect(conflict.body).toMatchObject({ error: "ActAs vault request refused (session_conflict).",
    reasonCategory: "upstream_rejected", reasonCode: "session_conflict" });

  // Sessions sit beside a login only; nothing else reaches ActAs.
  const calls = actas.seatCalls.length;
  expect((await f.vault(seatA, { operation: "session-get", path: "/acme/site/login" })).body)
    .toMatchObject({ reasonCategory: "request_shape" });
  expect((await f.vault(seatA, { operation: "session-put", path: "/acme/site/session", expectedRevision: 0,
    value: { ...value, loginPath: "/elsewhere/login" } })).body).toMatchObject({ reasonCategory: "request_shape" });
  expect(actas.seatCalls.length).toBe(calls);
});

it("routes suffixed session get and put only for exact paired paths", async () => {
  const value = { version: 1, loginPath: "/acme/site/login-b-12", storageState: { cookies: [], origins: [] }, userAgent: "UA", egressId: "turnless-browser" };
  const actas = fakeActAs(call => {
    if (call.route === "/vault/session/get") return Response.json({ data: { value, revision: 2 } });
    if (call.route === "/vault/session/put") return Response.json({ data: { revision: 3 } });
    return undefined;
  });
  const f = await fixture();
  expect((await f.vault(seatA, { operation: "session-get", path: "/acme/site/session-b-12" })).body.result).toEqual({ value, revision: 2 });
  expect((await f.vault(seatA, { operation: "session-put", path: "/acme/site/session-b-12", expectedRevision: 2, value })).body.result).toEqual({ saved: true, path: "/acme/site/session-b-12", revision: 3 });
  expect(actas.seatCalls.find(call => call.route === "/vault/session/get")?.body).toMatchObject({ path: "/acme/site/session-b-12" });
  expect(actas.seatCalls.find(call => call.route === "/vault/session/put")?.body).toMatchObject({ path: "/acme/site/session-b-12", value: { loginPath: "/acme/site/login-b-12" } });
  const calls = actas.seatCalls.length;
  for (const path of ["/acme/site/session-", "/acme/site/session-b_12", "/acme/site/session-next", "/acme/site/session-b-next", "/acme/site/session-b-next-20261102-abcdef", "/acme/site/card", "/acme/site/code", "/acme/site/new-password-b", "/acme/site/login-b"])
    expect((await f.vault(seatA, { operation: "session-get", path })).body).toMatchObject({ reasonCategory: "request_shape" });
  for (const loginPath of ["/acme/site/login-b", "/acme/site/login", "/acme/other/login-b-12"])
    expect((await f.vault(seatA, { operation: "session-put", path: "/acme/site/session-b-12", expectedRevision: 2, value: { ...value, loginPath } })).body).toMatchObject({ reasonCategory: "request_shape" });
  expect(actas.seatCalls.length).toBe(calls);
});

it("names ActAs's refusal code when it refuses a write", async () => {
  fakeActAs(call => call.route === "/vault/set" ? Response.json({ error: { code: "use_login_item" } }, { status: 422 }) : undefined);
  const f = await fixture();
  const refused = await f.vault(seatA, { operation: "write", path: "/acme/site/password", value: "synthetic" });
  expect(refused.status).toBe(403);
  expect(refused.body).toEqual({ error: "ActAs vault request refused (use_login_item).",
    reasonCategory: "upstream_rejected", reasonCode: "use_login_item" });
});

it("signs the fill bearer exactly as the server's actasVaultFillToken does", () => {
  // The same vector is pinned in apps/server McpSessionRegistry.test.ts.
  expect(vaultBearer("vector-thread", "vector-broker-token", "fill"))
    .toBe("vector-thread.Ghd-ew2O2fObU2qpiJxiLwoquShwwRE754GRT1Nuleg");
});

it("gives card fields only to the fill capability, one field at a time", async () => {
  const actas = fakeActAs((call) => {
    if (call.route !== "/vault/read") return undefined;
    const body = call.body as Record<string, unknown>;
    if (body.path === "/acme/cards/plain")
      return Response.json({ data: { value: JSON.stringify({ number: "4000000000000000", expiryMonth: "12" }) } });
    if (body.action !== "card:field")
      return Response.json({ error: { code: "seat_vault_denied" } }, { status: 403 });
    return body.field === "cvc"
      ? Response.json({ error: { code: "field_missing" } }, { status: 404 })
      : Response.json({ data: { value: "4000000000000000", field: body.field } });
  });
  const f = await fixture();
  const ask = { operation: "card-field", path: "/acme/cards/test", field: "number" };
  // The seat's own vault token, and a fill token minted for another thread, are both refused.
  const own = await f.vault(seatA, ask);
  expect(own.status).toBe(403);
  expect(own.body.reasonCategory).toBe("request_shape");
  const other = await f.vault(seatA, ask, "fill", seatB);
  expect(other.status).toBe(403);
  expect(other.body.reasonCategory).toBe("auth");
  expect(actas.seatCalls.filter((call) => call.route === "/vault/read")).toEqual([]);

  const filled = await f.vault(seatA, ask, "fill");
  expect(filled.status).toBe(200);
  expect(filled.body.result).toEqual({ value: "4000000000000000", field: "number" });
  expect(
    actas.seatCalls.filter((call) => call.route === "/vault/read").map((call) => call.body),
  ).toEqual([
    { ownerId, productId: null, path: "/acme/cards/test", action: "card:field", field: "number" },
  ]);
  const missing = await f.vault(seatA, { ...ask, field: "cvc" }, "fill");
  expect(missing.status).toBe(403);
  expect(missing.body.reasonCategory).toBe("field_missing");
  // The fill capability does nothing else, and asks only for a known card field.
  // The seat sees the route's fixed refusal and the category, never the host's own wording.
  expect(
    (await f.vault(seatA, { operation: "read", path: "/acme/cards/test" }, "fill")).body,
  ).toEqual({ error: "ActAs vault request refused.", reasonCategory: "request_shape" });
  expect((await f.vault(seatA, ask)).body).toEqual({
    error: "ActAs vault request refused.",
    reasonCategory: "request_shape",
  });
  expect(
    (await f.vault(seatA, { operation: "list", prefix: "/" }, "fill")).body.reasonCategory,
  ).toBe("request_shape");
  expect((await f.vault(seatA, { ...ask, field: "label" }, "fill")).body.reasonCategory).toBe(
    "request_shape",
  );
  // A card on a plain read is a fixed refusal, never a retryable outage.
  const plain = await f.vault(seatA, { operation: "read", path: "/acme/cards/plain" });
  expect(plain.body.reasonCategory).toBe("host_grant");
  expect(JSON.stringify([own, other, missing, plain].map((reply) => reply.body))).not.toContain("4000");
});

it("drops a bearer ActAs reports unavailable, reissues it once and retries", async () => {
  let reads = 0;
  const actas = fakeActAs(call => {
    if (call.route !== "/vault/read") return undefined;
    reads++;
    return call.token.includes("credential-1.")
      ? Response.json({ error: { code: "agent_credential_unavailable" } }, { status: 401 })
      : Response.json({ data: { value: "synthetic-value" } });
  });
  const f = await fixture();
  const read = await f.vault(seatA, { operation: "read", path: "/acme/site/API_KEY" });
  expect(read.status).toBe(200);
  expect(read.body.result).toMatchObject({ value: "synthetic-value" });
  expect(reads).toBe(2);
  expect(actas.credentials.filter(call => call.startsWith("POST"))).toHaveLength(2);
  expect((await f.stored()).seatBearers[seatA].credentialId).toBe("credential-2");

  // A second 401 on the retry is a refusal, not a loop.
  credential.mockClear();
  seatCall.mockImplementation(async input => input.route === "/vault/read"
    ? Response.json({ error: { code: "agent_credential_unavailable" } }, { status: 401 })
    : Response.json({ data: { schemaVersion: 1, ownerId, bindingId: bindingOf(seatA), installationId, seatId: seatA,
      identityId: "identity-" + seatA, status: "active", policyRevision: 3, rosterRevision: 1,
      rosterExpiresAt: new Date(Date.now() + 60_000).toISOString(), rules: { vault: [], connections: [] } } }));
  const refused = await f.vault(seatA, { operation: "read", path: "/acme/site/API_KEY" });
  expect(refused.status).toBe(403);
  expect(credential.mock.calls.filter(([input]) => input.method === "POST")).toHaveLength(1);
});

it("retries a read once after an ActAs 5xx or network failure and names which one stopped it", async () => {
  let reads = 0;
  let mode: "flaky" | "server" | "network" = "flaky";
  const actas = fakeActAs(call => {
    if (call.route !== "/vault/read" && call.route !== "/vault/set") return undefined;
    if (call.route === "/vault/set") return Response.json({ error: { code: "internal_error" } }, { status: 500 });
    reads++;
    if (mode === "network") throw new Error("socket hang up");
    return mode === "flaky" && reads > 1 ? Response.json({ data: { value: "synthetic-value" } })
      : Response.json({ error: { code: "internal_error" } }, { status: 500 });
  });
  const f = await fixture();
  const read = await f.vault(seatA, { operation: "read", path: "/acme/site/API_KEY" });
  expect(read.status).toBe(200);
  expect(reads).toBe(2);

  mode = "server"; reads = 0;
  const server = await f.vault(seatA, { operation: "read", path: "/acme/site/API_KEY" });
  expect(server.body).toMatchObject({ reasonCategory: "upstream_unavailable", reasonCode: "actas_server_error" });
  expect(reads).toBe(2);

  mode = "network"; reads = 0;
  const network = await f.vault(seatA, { operation: "read", path: "/acme/site/API_KEY" });
  expect(network.body).toMatchObject({ reasonCategory: "upstream_unavailable", reasonCode: "actas_unreachable" });
  expect(reads).toBe(2);

  // Writes are not repeated.
  const writes = actas.seatCalls.filter(call => call.route === "/vault/set").length;
  const write = await f.vault(seatA, { operation: "write", path: "/acme/site/API_KEY", value: "synthetic-value" });
  expect(write.body).toMatchObject({ reasonCategory: "upstream_unavailable", reasonCode: "actas_server_error" });
  expect(actas.seatCalls.filter(call => call.route === "/vault/set").length).toBe(writes + 1);
});

it("refuses a connection without an active ActAs rule and mints the copy with the rule's ceiling", async () => {
  const template = { id: "client-mail", name: "mail", identityId: "identity-mail", ownerId, productId: null,
    scopes: ["emails:read", "emails:send"], resourceIds: ["*"] };
  fakeActAs(undefined, {
    [seatB]: [{ clientId: "client-mail", status: "active", actions: ["emails:read"], resourceIds: ["eml_one"] }],
  });
  const f = await fixture([template]);
  const refused = await f.custody({ operation: "connect", connection: "mail", minutes: 5, threadId: seatA, scratch: f.root });
  expect(refused.body.error).toBe("ActAs does not permit this seat that connection.");
  expect(f.minted).toEqual([]);
  // The name resolved through /clients and is now remembered.
  expect((await f.stored()).connectionNames).toEqual({ mail: "client-mail" });

  const scratch = await fs.realpath(f.root);
  const ok = await f.custody({ operation: "connect", connection: "mail", minutes: 5, threadId: seatB, scratch });
  expect(ok.status).toBe(200);
  expect(f.minted).toHaveLength(1);
  expect(f.minted[0]).toMatchObject({ scopes: ["emails:read"], resourceIds: ["eml_one"], identityId: "identity-mail" });

  const unknown = await f.custody({ operation: "connect", connection: "missing", minutes: 5, threadId: seatB, scratch });
  expect(unknown.body.error).toBe("Unknown ActAs connection name.");
});

it("48-A finds the one unrevoked 'template <name>' client when no client has the exact name", async () => {
  const mail = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, identityId: "identity-" + id, ownerId,
    productId: null, scopes: ["emails:read"], resourceIds: ["*"], ...extra });
  const rules = [{ clientId: "client-tpl", status: "active", actions: ["emails:read"], resourceIds: ["eml_one"] }];
  fakeActAs(undefined, { [seatB]: rules });
  const f = await fixture([mail("client-tpl", "template synthetic-codes"), mail("client-tpl-gone", "template other-codes", { revokedAt: "2026-11-01T00:00:00Z" })]);
  const scratch = await fs.realpath(f.root);
  const ok = await f.custody({ operation: "connect", connection: "synthetic-codes", minutes: 5, threadId: seatB, scratch });
  expect(ok.status).toBe(200);
  expect(f.minted[0]).toMatchObject({ identityId: "identity-client-tpl" });
  // The plain name is what gets remembered.
  expect((await f.stored()).connectionNames).toEqual({ "synthetic-codes": "client-tpl" });
  // A revoked template, an unrelated name and the template spelled as input are all refused as before.
  for (const connection of ["other-codes", "missing-codes", "template-synthetic-codes"]) {
    const refused = await f.custody({ operation: "connect", connection, minutes: 5, threadId: seatB, scratch });
    expect(refused.body.error).toBe("Unknown ActAs connection name.");
  }
  const spaced = await f.custody({ operation: "connect", connection: "template synthetic-codes", minutes: 5, threadId: seatB, scratch });
  expect(spaced.body.error).toBe("The ActAs connection request is invalid.");
});

it("48-A prefers the exact name over a template and refuses two templates", async () => {
  const mail = (id: string, name: string) => ({ id, name, identityId: "identity-" + id, ownerId, productId: null,
    scopes: ["emails:read"], resourceIds: ["*"] });
  fakeActAs(undefined, { [seatB]: [
    { clientId: "client-exact", status: "active", actions: ["emails:read"], resourceIds: ["eml_one"] },
    { clientId: "client-tpl-a", status: "active", actions: ["emails:read"], resourceIds: ["eml_one"] }] });
  const f = await fixture([mail("client-tpl-a", "template synthetic-codes"), mail("client-exact", "synthetic-codes"),
    mail("client-tpl-b", "template twin-codes"), mail("client-tpl-c", "template twin-codes")]);
  const scratch = await fs.realpath(f.root);
  const ok = await f.custody({ operation: "connect", connection: "synthetic-codes", minutes: 5, threadId: seatB, scratch });
  expect(ok.status).toBe(200);
  expect((await f.stored()).connectionNames).toEqual({ "synthetic-codes": "client-exact" });
  const several = await f.custody({ operation: "connect", connection: "twin-codes", minutes: 5, threadId: seatB, scratch });
  expect(several.body.error).toBe("Unknown ActAs connection name.");
});

it("follows a connection name to its new client after the remembered one is revoked", async () => {
  const first = { id: "client-mail", name: "mail", identityId: "identity-mail", ownerId, productId: null,
    scopes: ["emails:read"], resourceIds: ["*"] };
  fakeActAs(undefined, {
    [seatB]: [{ clientId: "client-mail-2", status: "active", actions: ["emails:read"], resourceIds: ["eml_one"] }],
  });
  const clients: Array<Record<string, unknown>> = [first];
  const f = await fixture(clients);
  const scratch = await fs.realpath(f.root);
  await f.custody({ operation: "connect", connection: "mail", minutes: 5, threadId: seatB, scratch });
  expect((await f.stored()).connectionNames).toEqual({ mail: "client-mail" });

  clients[0] = { ...first, revokedAt: new Date().toISOString() };
  clients.push({ ...first, id: "client-mail-2" });
  const ok = await f.custody({ operation: "connect", connection: "mail", minutes: 5, threadId: seatB, scratch });
  expect(ok.status).toBe(200);
  expect((await f.stored()).connectionNames).toEqual({ mail: "client-mail-2" });
  expect(f.minted.at(-1)).toMatchObject({ identityId: "identity-mail", resourceIds: ["eml_one"] });
});

it("waits on new vault keys with Infrastructure's bearer and returns only path, note and time", async () => {
  const replies: Response[] = [
    Response.json({ data: { status: "matched", cursor: 4, value: "synthetic-value", events: [
      { type: "vault.new", resourceId: "resource-1", path: "/new/2026-11-02-a1b2", note: "Synthetic note", occurredAt: "2026-11-02T00:00:00.000Z", value: "synthetic-value" },
      { type: "other", path: "/new/x", occurredAt: "2026-11-02T00:00:00.000Z" }] } }),
    Response.json({ error: { code: "seat_vault_denied" } }, { status: 403 }),
    Response.json({ error: { code: "push_unavailable" } }, { status: 503 }),
  ];
  const actas = fakeActAs(call => call.route === "/vault/new/wait" ? replies.shift() : undefined);
  const f = await fixture();
  // Custody loads in the background at start; the wait never loads it itself.
  while ((await f.custody({ operation: "status", administrator: true })).body.result.loaded !== true) await new Promise(resolve => setTimeout(resolve, 5));
  expect((await f.custody({ operation: "vault-new-wait", cursor: 3 })).body.result).toEqual({ waited: true, status: "matched", cursor: 4,
    events: [{ path: "/new/2026-11-02-a1b2", note: "Synthetic note", occurredAt: "2026-11-02T00:00:00.000Z" }], seatId: infrastructure });
  const waits = actas.seatCalls.filter(call => call.route === "/vault/new/wait");
  expect(waits).toEqual([{ route: "/vault/new/wait", method: "POST", seatId: infrastructure,
    token: (await f.stored()).seatBearers[infrastructure].token, body: { ownerId, cursor: 3, timeoutMs: 55_000 } }]);
  expect((await f.custody({ operation: "vault-new-wait" })).body.result).toEqual({ waited: false, reason: "denied", status: 403 });
  expect(actas.seatCalls.filter(call => call.route === "/vault/new/wait")[1]!.body).toEqual({ ownerId, timeoutMs: 55_000 });
  expect((await f.custody({ operation: "vault-new-wait", cursor: 4 })).body.result).toEqual({ waited: false, reason: "unavailable", status: 503 });
  expect((await f.custody({ operation: "vault-new-wait", cursor: -1 })).body.error).toBe("Use the host ActAs new-key wait request.");
  expect((await f.custody({ operation: "vault-new-wait", threadId: seatA })).body.error).toBe("Use the host ActAs new-key wait request.");
});

it("adds Alex's secret to /new/ as the management principal and returns only the path", async () => {
  vaultNew.calls.length = 0;
  vaultNew.replies = [
    Response.json({ data: { path: "/new/20261102-3fa9", value: "synthetic-value" } }, { status: 201 }),
    Response.json({ error: { code: "invalid_request", message: "synthetic-value was rejected" } }, { status: 400 }),
  ];
  fakeActAs();
  // Native HTTPS only: ActAs refuses /vault/new with the Origin or Sec-Fetch-* headers fetch would add.
  enrollment.mockImplementation(async input => {
    if (input.route !== "/vault/new") throw new Error("No other native enrollment call in this test");
    vaultNew.calls.push({ authorization: "Bearer " + input.token, body: input.body });
    return vaultNew.replies.shift() ?? Response.json({ error: { code: "internal_error" } }, { status: 500 });
  });
  const f = await fixture();
  while ((await f.custody({ operation: "status", administrator: true })).body.result.loaded !== true) await new Promise(resolve => setTimeout(resolve, 5));
  expect((await f.custody({ operation: "secrets-add", value: "synthetic-value", note: "  Synthetic note " })).body.result)
    .toEqual({ saved: true, path: "/new/20261102-3fa9" });
  expect(vaultNew.calls[0]).toEqual({ authorization: "Bearer DUMMY_ONLY_NO_SECRET_fixture",
    body: { ownerId, value: "synthetic-value", note: "Synthetic note" } });
  // No seat bearer is used for Alex's own add.
  expect(seatCall.mock.calls.some(([input]) => input.route.startsWith("/vault/new"))).toBe(false);
  const refused = await f.custody({ operation: "secrets-add", value: "synthetic-value" });
  expect(refused.status).toBe(400);
  expect(JSON.stringify(refused.body)).not.toContain("synthetic-value");
  // The phone gets ActAs's code only, not its message text.
  expect(refused.body.error).toBe("ActAs refused it (HTTP 400, invalid_request).");
  expect(vaultNew.calls[1]!.body).toEqual({ ownerId, value: "synthetic-value" });
  for (const bad of [{ value: "" }, { value: "x", path: "/company/x" }, { value: "x", replace: true }, { value: "x", note: "a\u0001b" }])
    expect((await f.custody({ operation: "secrets-add", ...bad })).body.error).toBe("Use the host ActAs add-secret request.");
  expect(vaultNew.calls).toHaveLength(2);
});

it("relays ActAs extension calls as the management principal with the exact contract body", async () => {
  fakeActAs();
  const replies = [
    Response.json({ version: 1, id: "actas", name: "ActAs", home: "home", screens: [] }),
    Response.json({ version: 1, title: "Find", blocks: [] }),
    Response.json({ error: { code: "invalid_request", message: "That value is too long.\n" } }, { status: 400 }),
    Response.json({ code: "Not A Code synthetic-value" }, { status: 403 }),
  ];
  extension.mockImplementation(async () => replies.shift() ?? Response.json({}, { status: 500 }));
  const f = await fixture();
  while ((await f.custody({ operation: "status", administrator: true })).body.result.loaded !== true) await new Promise(resolve => setTimeout(resolve, 5));
  expect((await f.custody({ operation: "extension", call: "manifest", extension: "actas" })).body.result)
    .toEqual({ ok: true, status: 200, data: { version: 1, id: "actas", name: "ActAs", home: "home", screens: [] } });
  expect((await f.custody({ operation: "extension", call: "screen", extension: "actas", screen: "find", params: { q: "synthetic-search" } })).body.result)
    .toEqual({ ok: true, status: 200, data: { version: 1, title: "Find", blocks: [] } });
  const refused = await f.custody({ operation: "extension", call: "action", extension: "actas", action: "add-secret", input: { value: "synthetic-value" } });
  // ActAs's {error:{code, message}} goes to the phone; the input never does.
  expect(refused.body.result).toEqual({ ok: false, status: 400, code: "invalid_request", message: "That value is too long." });
  expect(JSON.stringify(refused.body)).not.toContain("synthetic-value");
  expect((await f.custody({ operation: "extension", call: "action", extension: "actas", action: "add-secret", input: {} })).body.result)
    .toEqual({ ok: false, status: 403, code: null, message: null });
  expect(extension.mock.calls.map(([input]) => input)).toEqual([
    { apiUrl, route: "/turnless/extension", method: "GET", token: "DUMMY_ONLY_NO_SECRET_fixture" },
    { apiUrl, route: "/turnless/screen", method: "POST", token: "DUMMY_ONLY_NO_SECRET_fixture", body: { screen: "find", params: { q: "synthetic-search" } } },
    { apiUrl, route: "/turnless/action", method: "POST", token: "DUMMY_ONLY_NO_SECRET_fixture", body: { action: "add-secret", input: { value: "synthetic-value" } } },
    { apiUrl, route: "/turnless/action", method: "POST", token: "DUMMY_ONLY_NO_SECRET_fixture", body: { action: "add-secret", input: {} } },
  ]);
  extension.mockRejectedValueOnce(new Error("synthetic transport failure"));
  expect((await f.custody({ operation: "extension", call: "manifest", extension: "actas" })).body.result).toEqual({ ok: false, reason: "unreachable" });
  const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => ["f" + i, "x"]));
  for (const bad of [
    { call: "manifest", extension: "other" },
    { call: "manifest", extension: "actas", screen: "home" },
    { call: "list", extension: "actas" },
    { call: "screen", extension: "actas" },
    { call: "screen", extension: "actas", screen: "Home" },
    { call: "screen", extension: "actas", screen: "home", params: { q: 1 } },
    { call: "screen", extension: "actas", screen: "home", params: ["x"] },
    { call: "screen", extension: "actas", screen: "home", params: { "bad-name": "x" } },
    { call: "screen", extension: "actas", screen: "home", ownerId },
    { call: "screen", extension: "actas", screen: "home", params: { q: "q".repeat(201) } },
    { call: "action", extension: "actas", action: "save" },
    { call: "action", extension: "actas", action: "save", input: { value: "x".repeat(65537) } },
    { call: "action", extension: "actas", action: "save", input: many },
    { call: "action", extension: "actas", action: "save", input: {}, screen: "home" },
    { call: "action", extension: "actas", action: "../vault", input: {} },
  ]) expect((await f.custody({ operation: "extension", ...bad })).body.error).toBe("Use the host ActAs extension request.");
  expect(extension).toHaveBeenCalledTimes(5);
});

it("answers not-loaded for an extension call when custody isn't loaded, without asking ActAs", async () => {
  fakeActAs();
  const f = await fixture([], {}, false);
  expect((await f.custody({ operation: "extension", call: "manifest", extension: "actas" })).body.result)
    .toEqual({ ok: false, reason: "not-loaded" });
  expect(extension).not.toHaveBeenCalled();
});

it("#240 R2-1 sends the custody use-check through the real native transport", async () => {
  fakeActAs();
  const fallback = seatCall.getMockImplementation()!;
  const native = await vi.importActual<typeof import("./ActAsNativeEnrollmentTransport.ts")>(
    "./ActAsNativeEnrollmentTransport.ts",
  );
  const send = vi.fn();
  const route = ["/api/v1", "vault", "use", "check"].join("/");
  const request = ((
    url: URL,
    options: { method: string },
    receive: (response: NodeStream.Readable) => void,
  ) => {
    const req = new NodeEvents.EventEmitter();
    return Object.assign(req, {
      destroy() {},
      end(body: string) {
        send(url.pathname, options.method, JSON.parse(body).action);
        const response = Object.assign(
          NodeStream.Readable.from([Buffer.from(JSON.stringify({ data: { allowed: true } }))]),
          { statusCode: 200 },
        );
        queueMicrotask(() => receive(response));
      },
    });
  }) as typeof NodeHttps.request;
  seatCall.mockImplementation((input) =>
    input.route === "/agent-access/self"
      ? fallback(input)
      : native.requestActAsNativeSeat(input, request),
  );
  const f = await fixture();
  const path = ["", "sample", "login"].join("/");
  const checked = await f.vault(seatA, { operation: "use-check", path, action: "reveal" });
  expect(checked.body.result).toEqual({ allowed: true, path });
  expect(send).toHaveBeenCalledExactlyOnceWith(route, "POST", "reveal");
});

it("asks ActAs's use check with the seat's own credential and names only its grant refusals as host_grant (#99)", async () => {
  const actas = fakeActAs(call => {
    if (call.route !== "/vault/use/check") return undefined;
    const path = (call.body as Record<string, unknown>).path;
    if (path === "/acme/site/login") return Response.json({ data: { allowed: true } });
    const code = String(path).split("/")[2]!;
    return Response.json({ error: { code, message: "private detail" } }, { status: code === "invalid_session" ? 422 : 403 });
  });
  const f = await fixture();
  const allowed = await f.vault(seatA, { operation: "use-check", path: "/acme/site/login", action: "reveal" });
  expect(allowed.body.result).toEqual({ allowed: true, path: "/acme/site/login" });
  expect(actas.seatCalls.find(call => call.route === "/vault/use/check")).toMatchObject({ method: "POST", seatId: seatA,
    body: { ownerId, productId: null, path: "/acme/site/login", action: "reveal" } });
  expect(Object.keys(actas.seatCalls.find(call => call.route === "/vault/use/check")!.body as object).sort())
    .toEqual(["action", "ownerId", "path", "productId"]);
  await f.vault(seatA, { operation: "use-check", path: "/acme/site/login", action: "reveal", field: "password" });
  expect(actas.seatCalls.filter(call => call.route === "/vault/use/check").at(-1)!.body)
    .toEqual({ ownerId, productId: null, path: "/acme/site/login", action: "reveal", field: "password" });
  for (const code of ["seat_vault_denied", "scope_denied", "account_secret_private", "session_grant_denied"]) {
    const denied = await f.vault(seatA, { operation: "use-check", path: "/acme/" + code + "/login", action: "reveal" });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ reasonCategory: "host_grant", reasonCode: code });
    expect(JSON.stringify(denied.body)).not.toContain("private detail");
  }
  for (const code of ["seat_credential_required", "passkeys_only", "invalid_session"]) {
    const other = await f.vault(seatA, { operation: "use-check", path: "/acme/" + code + "/login", action: "reveal" });
    expect(other.body).toMatchObject({ reasonCategory: "upstream_rejected", reasonCode: code });
  }
  const calls = actas.seatCalls.length;
  for (const input of [{ path: "/acme/site/login", action: "read" }, { path: "/acme/site/login" },
    { path: "/acme/" + "a".repeat(512) + "/login", action: "reveal" },
    { path: "/acme/site/login", action: "totp:code", field: "password" },
    { path: "/acme/site/login", action: "reveal", field: "*" },
    { path: "/acme/site/login", action: "reveal", field: 7 },
    { path: "/acme/site/login", action: "reveal", value: "x" }])
    expect((await f.vault(seatA, { operation: "use-check", ...input })).body).toMatchObject({ reasonCategory: "request_shape" });
  expect(actas.seatCalls.length).toBe(calls);
});

it.each([
  { scopes: ["emails:codes", "emails:read"], resourceIds: ["eml_approved"], allowed: false },
  { scopes: ["emails:codes"], resourceIds: ["eml_other"], allowed: false },
  { scopes: ["emails:codes"], resourceIds: ["eml_approved", "eml_other"], allowed: false },
  { scopes: ["emails:codes"], resourceIds: ["eml_approved"], allowed: true },
  {
    scopes: ["emails:codes"],
    resourceIds: ["eml_approved"],
    allowed: true,
    allowedResources: ["*"],
  },
])(
  "honors the configured code scope and inbox limit ($allowed)",
  async ({ scopes, resourceIds, allowed, allowedResources }) => {
    const template = {
      id: "client-codes",
      name: "fixture-codes",
      identityId: "identity-mail",
      ownerId,
      productId: null,
      scopes,
      resourceIds,
    };
    fakeActAs(undefined, {
      [seatB]: [
        {
          clientId: template.id,
          status: "active",
          actions: scopes,
          resourceIds: allowedResources ?? resourceIds,
        },
      ],
    });
    const f = await fixture([template], {}, true, true);
    const result = await f.custody({
      operation: "connect",
      connection: template.name,
      minutes: 5,
      threadId: seatB,
      scratch: await fs.realpath(f.root),
    });
    if (allowed) {
      expect(result.status).toBe(200);
      expect(f.minted).toEqual([expect.objectContaining({ scopes, resourceIds })]);
    } else {
      expect(result.body.error).toMatch(/approved single inbox and code-only scope/);
      expect(f.minted).toEqual([]);
    }
  },
);

it("lets a workflow seat act only for a live run of it, with that run's own capability, and revokes its copies when it ends", async () => {
  const template = { id: "client-mail", name: "mail", identityId: "identity-mail", ownerId, productId: null,
    scopes: ["emails:read"], resourceIds: ["*"] };
  const actas = fakeActAs(call => call.route.startsWith("/vault/entries") ? Response.json({ data: [] }) : undefined, {
    [workflowSeat]: [{ clientId: "client-mail", status: "active", actions: ["emails:read"], resourceIds: ["eml_one"] }],
  });
  const f = await fixture([template], { activeSeatIds: [infrastructure, seatA, seatB, unbound, workflowSeat] });
  const scratch = await fs.realpath(f.root);
  const list = { operation: "list", prefix: "/" };

  // A run that is not listed live holds nothing.
  expect((await f.vault(workflowRun, list, "run")).status).toBe(403);
  expect((await f.custody({ operation: "connect", connection: "mail", minutes: 5, threadId: workflowSeat, runId: workflowRun, scratch })).status)
    .toBe(400);

  const live = await f.custody({ operation: "workflow-runs", runs: { [workflowRun]: workflowSeat } });
  expect(live.body.result).toEqual({ live: 1, revoked: 0 });
  // Once listed, the workflow seat holds no capability of its own.
  expect((await f.vault(workflowSeat, list)).status).toBe(403);
  expect((await f.vault(workflowSeat, list, "fill")).status).toBe(403);
  // A run ID only ever names a live run of the seat it claims.
  expect((await f.custody({ operation: "connect", connection: "mail", minutes: 5, threadId: seatA, runId: workflowRun, scratch })).status).toBe(400);

  // Live: the run's capability reaches ActAs as the workflow seat. A seat-purpose token for the run does not.
  expect((await f.vault(workflowRun, list, "run")).status).toBe(200);
  expect(actas.seatCalls.filter(call => call.route.startsWith("/vault/entries")).map(call => call.seatId)).toEqual([workflowSeat]);
  expect((await f.vault(workflowRun, list, "seat")).status).toBe(403);
  // Never on its own, and never for another run.
  expect((await f.custody({ operation: "connect", connection: "mail", minutes: 5, threadId: workflowSeat, scratch })).status).toBe(400);
  expect((await f.custody({ operation: "connect", connection: "mail", minutes: 5, threadId: workflowSeat,
    runId: "agent-run-5f0c2a1e-0000-4000-8000-000000000002", scratch })).status).toBe(400);
  const ok = await f.custody({ operation: "connect", connection: "mail", minutes: 5, threadId: workflowSeat, runId: workflowRun, scratch });
  expect(ok.status).toBe(200);
  expect(f.minted).toHaveLength(1);
  expect(f.minted[0]).toMatchObject({ name: "turnless-run " + workflowRun + " mail", scopes: ["emails:read"], resourceIds: ["eml_one"] });
  await fs.access(ok.body.result.path);

  // The run ends: its copy goes at once, and its capability stops working.
  const ended = await f.custody({ operation: "workflow-runs", runs: {} });
  expect(ended.body.result).toEqual({ live: 0, revoked: 1 });
  expect(f.deleted).toContain(f.minted[0]!.id);
  await expect(fs.access(ok.body.result.path)).rejects.toThrow();
  expect((await f.vault(workflowRun, list, "run")).status).toBe(403);
  // With no run live, the workflow seat still never acts on its own.
  expect((await f.vault(workflowSeat, list)).status).toBe(403);
  expect((await f.custody({ operation: "connect", connection: "mail", minutes: 5, threadId: workflowSeat, scratch })).status).toBe(400);

  // Only run IDs mapped to UUID workflow seats are accepted.
  expect((await f.custody({ operation: "workflow-runs", runs: { [workflowRun]: "wf-mac-release" } })).status).toBe(400);
  expect((await f.custody({ operation: "workflow-runs", runs: { [seatA]: workflowSeat } })).status).toBe(400);
});
