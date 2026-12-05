// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalDate:off globalTimers:off -- Synthetic loopback broker; native ActAs credential and seat calls are mocked.
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, expect, it, vi } from "vite-plus/test";

const oneClick = vi.hoisted(() => ({ options: undefined as undefined | { importConnection: (connection: unknown) => Promise<void> } }));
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
vi.mock("./ActAsOneClick.ts", () => ({
  createActAsOneClick: (options: { importConnection: (connection: unknown) => Promise<void> }) => {
    oneClick.options = options;
    return { close: () => {} };
  },
  setActAsOneClickHost: () => {},
}));
vi.mock("../settings/AgentBrowserProfile.ts", () => ({ resolveAgentProfileDirectory: async () => ({ refusal: "chrome_profile_unavailable" }) }));
vi.mock("./ActAsNativeEnrollmentTransport.ts", () => ({
  requestActAsNativeEnrollment: vi.fn(), requestActAsNativeSeat: vi.fn(), requestActAsNativeCredential: vi.fn(),
  requestActAsNativeExtension: vi.fn(),
}));
import * as companySettings from "../../../../turnless/modules/company-seat-settings.mjs";
import { startActAsCustody } from "./ActAsCustody.ts";
import { digestActiveSeats } from "./ActAsLegacyAccessSnapshot.ts";
import { requestActAsNativeCredential, requestActAsNativeEnrollment, requestActAsNativeSeat } from "./ActAsNativeEnrollmentTransport.ts";

const infrastructure = "b0000000-0000-4000-8000-000000000001";
const seatA = "c0d414df-0000-4000-8000-00000000000a";
const seatB = "c0d414df-0000-4000-8000-00000000000b";
const seats = [infrastructure, seatA, seatB].sort();
const ownerId = "f000000a-0000-4000-9000-00000000000a";
const installationId = "a".repeat(64);
const nativeProof = "c".repeat(64);
const apiUrl = "https://synthetic.invalid";
const bindingOf = (seatId: string) => "binding-" + seatId;
const credential = vi.mocked(requestActAsNativeCredential);
const seatCall = vi.mocked(requestActAsNativeSeat);
const enrollment = vi.mocked(requestActAsNativeEnrollment);
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  credential.mockReset();
  seatCall.mockReset();
  enrollment.mockReset();
  oneClick.options = undefined;
});

const policy = { data: { schemaVersion: 1, ownerId, revision: 3, bindings: seats.map(seatId => ({
  bindingId: bindingOf(seatId), seatId, installationId, identityId: "identity-" + seatId, status: "active", vault: [], connections: [],
})) } };
const mailClient = { id: "client-mail", name: "mail", identityId: "identity-mail", productId: null, scopes: ["emails:read"], resourceIds: ["*"] };

type SeatCall = { route: string; method: string; token: string; seatId: string; body?: unknown };

/** Synthetic ActAs: a seat credential per POST; every seat may run the mail connection; jobs echo the issuing seat. */
function fakeActAs(waits: Response[] = []) {
  let serial = 0;
  credential.mockImplementation(async input => {
    if (input.method === "DELETE") return Response.json({ data: { schemaVersion: 1, revoked: true } });
    const body = input.body as Record<string, unknown>;
    const credentialId = "credential-" + ++serial;
    return Response.json({ data: { schemaVersion: 1, kind: "seat", apiUrl, ownerId: body.ownerId, installationId: body.installationId,
      seatId: body.seatId, identityId: body.identityId, bindingId: bindingOf(String(body.seatId)), policyRevision: body.policyRevision,
      rosterRevision: body.rosterRevision, credentialId, issuedAt: Date.now(), expiresAt: body.expiresAt,
      credential: "actas_s_" + credentialId + ".SYNTHETIC_ONLY" } }, { status: 201 });
  });
  const seatCalls: SeatCall[] = [];
  seatCall.mockImplementation(async input => {
    const seatId = input.seat?.seatId ?? "";
    const call: SeatCall = { route: input.route, method: input.method ?? "GET", token: input.token, seatId,
      ...(input.body === undefined ? {} : { body: input.body }) };
    seatCalls.push(call);
    if (input.route === "/agent-access/self")
      return Response.json({ data: { schemaVersion: 1, ownerId, bindingId: bindingOf(seatId), installationId, seatId,
        identityId: "identity-" + seatId, status: "active", policyRevision: 3, rosterRevision: 1,
        rosterExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        rules: { vault: [], connections: [{ clientId: mailClient.id, status: "active", actions: ["emails:read"], resourceIds: ["*"] }] } } });
    if (input.route === "/agent-access/jobs" && input.method === "POST") {
      const request = input.body as Record<string, unknown>;
      return Response.json({ data: { schemaVersion: 1, kind: "connection-job", apiUrl, ownerId, seatId,
        identityId: mailClient.identityId, productId: null, bindingId: bindingOf(seatId), installationId,
        clientId: request.clientId, jobId: request.jobId, credentialId: "job-credential-" + seatCalls.length,
        credential: "actas_j_SYNTHETIC_ONLY_runner_job", policyRevision: request.policyRevision, issuedAt: Date.now(),
        expiresAt: request.expiresAt, actions: request.actions, resourceIds: request.resourceIds, origin: null, constraints: {} } },
      { status: 201 });
    }
    if (input.route === "/vault/new/wait")
      return waits.shift() ?? Response.json({ data: { status: "pending", cursor: 1, events: [] } });
    throw new Error("No other seat route in this fixture: " + input.route);
  });
  enrollment.mockImplementation(async () =>
    Response.json({ data: { rosterRevision: 1, digest: "e".repeat(64), expiresAt: Date.now() + 300_000 } }));
  return { seatCalls };
}

/** Custody naming `custodyOwner` (or no owner), with a fresh enrolled roster and the mail connection. */
async function fixture(custodyOwner: string | undefined, stored = true) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "custody-infrastructure-owner-")));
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
  if (stored) await fs.writeFile(encrypted, JSON.stringify({
    version: 1, ...(custodyOwner === undefined ? {} : { custodyOwner }),
    management: { apiUrl, token: "DUMMY_ONLY_NO_SECRET_fixture", label: "fixture", ownerId, expiresAt: Date.now() + 30 * 86_400_000 },
    connectionNames: { mail: mailClient.id }, runners: {},
    agentAccess: { installationId, rosterRevision: 1, rosterDigest: digestActiveSeats(seats).digest, nativeRosterProofDigest: nativeProof,
      activeSeatIds: seats, actAsRosterDigest: "d".repeat(64), actAsRosterExpiresAt: new Date(Date.now() + 600_000).toISOString() },
  }));
  const actualFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const target = new URL(url);
    if (target.hostname === "127.0.0.1") return actualFetch(url, init);
    if (target.origin === apiUrl && target.pathname === "/api/v1/agent-access/policy" && target.searchParams.get("ownerId") === ownerId)
      return Response.json(policy);
    if (target.origin === apiUrl && target.pathname === "/api/v1/clients" && (init?.method ?? "GET") === "GET")
      return Response.json({ data: [mailClient] });
    throw new Error("No other upstream request in this fixture");
  });
  const companyRoot = await fs.realpath(root);
  companySettings.seedCompanySeatSettings(companyRoot, {
    lead: seatA,
    recovery: infrastructure,
    vault: infrastructure,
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
  const loaded = async () => {
    while ((await custody({ operation: "status", administrator: true })).body.result.loaded !== true)
      await new Promise(resolve => setTimeout(resolve, 5));
  };
  const read = async () => JSON.parse(await fs.readFile(encrypted, "utf8")) as Record<string, any>;
  const runners = { mail: { connection: "mail", path: path.join(root, "runners", "mail.json"), minutes: 5 } };
  const roster = { operation: "management-call", resource: "agent-access", method: "PUT", action: "roster",
    body: { schemaVersion: 1, ownerId, installationId, rosterRevision: 1, complete: true, activeSeatIds: seats },
    activeThreadIds: seats, nativeRosterProofDigest: nativeProof };
  return { custody, loaded, read, runners, roster, root };
}

it("gives every Infrastructure power to the custody owner an administrator named, and refuses the previous seat", async () => {
  const actas = fakeActAs([Response.json({ data: { status: "matched", cursor: 2, events: [] } })]);
  const f = await fixture(seatA);
  await f.loaded();
  expect((await f.custody({ operation: "infrastructure-seat" })).body.result).toEqual({ seatId: seatA });

  // Seat-bearer custody.
  const oldBearer = await f.custody({ operation: "seat-bearer-custody", threadId: infrastructure, action: "issue" });
  expect(oldBearer.status).toBe(400);
  expect(oldBearer.body.error).toBe("Only the ActAs custody seat may adopt or rotate the ActAs seat bearer.");
  const issued = await f.custody({ operation: "seat-bearer-custody", threadId: seatA, action: "issue" });
  expect(issued.status).toBe(200);
  expect(issued.body.result).toMatchObject({ issued: true, seatId: seatA, bindingId: bindingOf(seatA) });

  // Runner custody: the named seat replaces the runner map and its copies are issued with its own bearer.
  const oldRunners = await f.custody({ operation: "runner-custody", threadId: infrastructure, action: "replace", runners: f.runners });
  expect(oldRunners.status).toBe(400);
  expect(oldRunners.body.error).toBe("Only the ActAs custody seat may change ActAs runner custody.");
  const replaced = await f.custody({ operation: "runner-custody", threadId: seatA, action: "replace", runners: f.runners });
  expect(replaced.status).toBe(200);
  expect(replaced.body.result).toEqual({ active: true, runnerCount: 1 });
  const saved = await f.read();
  const jobs = actas.seatCalls.filter(call => call.route === "/agent-access/jobs");
  expect(jobs.map(call => [call.seatId, call.token])).toEqual([[seatA, saved.seatBearers[seatA].token]]);
  expect(saved.seatBearers[infrastructure]).toBeUndefined();
  expect(JSON.parse(await fs.readFile(f.runners.mail.path, "utf8"))).toMatchObject({ version: 2, seatId: seatA });
  expect(JSON.stringify(replaced.body) + JSON.stringify(issued.body)).not.toContain("SYNTHETIC_ONLY");

  // Enrollment: the roster PUT goes through for the named seat only.
  const oldRoster = await f.custody({ ...f.roster, threadId: infrastructure });
  expect(oldRoster.status).toBe(400);
  expect(enrollment).not.toHaveBeenCalled();
  const roster = await f.custody({ ...f.roster, threadId: seatA });
  expect(roster.status).toBe(200);
  expect(roster.body.result.data).toMatchObject({ revision: 1, digest: "e".repeat(64) });
  expect(enrollment.mock.calls.map(([input]) => input.route)).toEqual(["/agent-access/roster"]);

  // Keepalive and the new-key wait run as the named seat.
  expect((await f.custody({ operation: "agent-access-roster-keepalive", activeThreadIds: seats, nativeRosterProofDigest: nativeProof })).body.result)
    .toMatchObject({ refreshed: true, revision: 1 });
  expect((await f.custody({ operation: "vault-new-wait", cursor: 1 })).body.result)
    .toEqual({ waited: true, status: "matched", cursor: 2, events: [], seatId: seatA });
  expect(actas.seatCalls.filter(call => call.route === "/vault/new/wait").map(call => call.seatId)).toEqual([seatA]);
});

it("with no custody owner named, the configured vault seat keeps runner and seat-bearer custody and nobody enrolls", async () => {
  const actas = fakeActAs();
  const f = await fixture(undefined);
  await f.loaded();
  expect((await f.custody({ operation: "infrastructure-seat" })).body.result).toEqual({ seatId: infrastructure });

  expect((await f.custody({ operation: "seat-bearer-custody", threadId: seatA, action: "issue" })).status).toBe(400);
  expect((await f.custody({ operation: "seat-bearer-custody", threadId: infrastructure, action: "issue" })).body.result)
    .toMatchObject({ issued: true, seatId: infrastructure });

  expect((await f.custody({ operation: "runner-custody", threadId: seatA, action: "replace", runners: f.runners })).status).toBe(400);
  const replaced = await f.custody({ operation: "runner-custody", threadId: infrastructure, action: "replace", runners: f.runners });
  expect(replaced.body.result).toEqual({ active: true, runnerCount: 1 });
  const saved = await f.read();
  expect(actas.seatCalls.filter(call => call.route === "/agent-access/jobs").map(call => [call.seatId, call.token]))
    .toEqual([[infrastructure, saved.seatBearers[infrastructure].token]]);

  // Unchanged: management calls, and so enrollment, need a named custody owner.
  const roster = await f.custody({ ...f.roster, threadId: infrastructure });
  expect(roster.status).toBe(400);
  expect(roster.body.error).toBe("ActAs management calls require the named custody owner.");
  expect((await f.custody({ operation: "agent-access-roster-keepalive", activeThreadIds: seats, nativeRosterProofDigest: nativeProof })).body.result)
    .toEqual({ refreshed: false, reason: "not-owner" });
  expect(enrollment).not.toHaveBeenCalled();
  expect((await f.custody({ operation: "vault-new-wait" })).body.result).toMatchObject({ waited: true, seatId: infrastructure });
});

it("moves the powers in one step when an administrator names another owner; nobody else can rename it", async () => {
  fakeActAs();
  const f = await fixture(infrastructure);
  await f.loaded();
  for (const extra of [{}, { administrator: false }, { administrator: "true" }]) {
    const refused = await f.custody({ operation: "set-custody-owner", custodyOwner: seatA, ...extra });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe("ActAs custody owner changes require a company administrator.");
  }
  expect((await f.read()).custodyOwner).toBe(infrastructure);
  expect((await f.custody({ operation: "infrastructure-seat" })).body.result).toEqual({ seatId: infrastructure });

  expect((await f.custody({ operation: "set-custody-owner", custodyOwner: seatA, administrator: true })).body.result)
    .toEqual({ custodyOwner: seatA });
  expect((await f.custody({ operation: "infrastructure-seat" })).body.result).toEqual({ seatId: seatA });
  expect((await f.custody({ operation: "seat-bearer-custody", threadId: infrastructure, action: "issue" })).status).toBe(400);
  expect((await f.custody({ operation: "runner-custody", threadId: infrastructure, action: "replace", runners: f.runners })).status).toBe(400);
  expect((await f.custody({ ...f.roster, threadId: infrastructure })).status).toBe(400);
  expect((await f.custody({ operation: "seat-bearer-custody", threadId: seatA, action: "issue" })).body.result)
    .toMatchObject({ issued: true, seatId: seatA });
});

it("keeps the named custody owner when ActAs is reconnected, and names f0000009 only for new custody", async () => {
  const connection = { version: 1, kind: "management", apiUrl, ownerId, managementId: "management-1", token: "DUMMY_ONLY_NO_SECRET_reconnect" };
  const named = await fixture(seatA);
  await named.loaded();
  await oneClick.options!.importConnection({ ...connection });
  expect((await named.read()).custodyOwner).toBe(seatA);

  const fresh = await fixture(undefined, false);
  await oneClick.options!.importConnection({ ...connection });
  expect((await fresh.read()).custodyOwner).toBe(infrastructure);
});

it("38-C lets only the custody owner DELETE one binding or credential, and refuses bad ids, a body or a query", async () => {
  fakeActAs();
  const f = await fixture(infrastructure);
  await f.loaded();
  credential.mockReset();
  credential.mockImplementation(async input => input.route.startsWith("/agent-access/bindings/")
    ? Response.json({ data: { schemaVersion: 1, revoked: true, status: "revoked", credential: "actas_s_SYNTHETIC_ONLY", token: "SYNTHETIC_ONLY" } })
    : new Response(null, { status: 204 }));
  const revoke = (extra: Record<string, unknown>) => f.custody({ operation: "management-call", resource: "agent-access",
    method: "DELETE", threadId: infrastructure, ...extra });

  const binding = await revoke({ action: "bindings", id: "binding-" + seatA });
  expect(binding.status).toBe(200);
  expect(binding.body.result).toEqual({ data: { id: "binding-" + seatA, revoked: true, status: "revoked" } });
  expect(JSON.stringify(binding.body)).not.toContain("SYNTHETIC_ONLY");
  const single = await revoke({ action: "credentials", id: "credential-1" });
  expect(single.status).toBe(200);
  expect(single.body.result).toEqual({ data: { id: "credential-1", revoked: true } });
  expect(credential.mock.calls.map(([input]) => [input.method, input.route])).toEqual([
    ["DELETE", "/agent-access/bindings/binding-" + seatA], ["DELETE", "/agent-access/credentials/credential-1"]]);
  expect(credential.mock.calls.every(([input]) => input.body === undefined)).toBe(true);

  // Another seat is refused before ActAs is called.
  const calls = credential.mock.calls.length;
  for (const threadId of [seatA, seatB]) {
    const other = await revoke({ action: "bindings", id: "binding-" + seatB, threadId });
    expect(other.status).toBe(400);
    expect(other.body.error).toBe("ActAs management calls require the named custody owner.");
  }
  // Bad ids, a body, a query or any other action are refused.
  for (const extra of [
    { action: "bindings", id: "bad/id" }, { action: "credentials", id: "bad.id" }, { action: "bindings" },
    { action: "credentials", id: "x".repeat(161) },
    { action: "bindings", id: "binding-" + seatA, body: {} },
    { action: "credentials", id: "credential-1", query: { ownerId } },
    { action: "policy", id: "credential-1" }, { action: "roster", id: "credential-1" }, { id: "credential-1" },
  ]) expect((await revoke(extra)).status).toBe(400);
  expect(credential.mock.calls.length).toBe(calls);
  expect(enrollment).not.toHaveBeenCalled();
});

it("38-C with no custody owner named, nobody revokes", async () => {
  fakeActAs();
  const f = await fixture(undefined);
  await f.loaded();
  credential.mockClear();
  const refused = await f.custody({ operation: "management-call", resource: "agent-access", method: "DELETE",
    action: "bindings", id: "binding-" + seatA, threadId: infrastructure });
  expect(refused.status).toBe(400);
  expect(credential).not.toHaveBeenCalled();
});
