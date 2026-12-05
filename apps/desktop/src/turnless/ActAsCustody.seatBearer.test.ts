// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalDate:off -- Synthetic loopback broker; native ActAs credential and seat calls are mocked.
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
import { seedCompanySeatSettings } from "../../../../turnless/modules/company-seat-settings.mjs";
import { startActAsCustody } from "./ActAsCustody.ts";
import { requestActAsNativeCredential, requestActAsNativeSeat } from "./ActAsNativeEnrollmentTransport.ts";

const infrastructure = "b0000000-0000-4000-8000-000000000001";
const ownerId = "f000000a-0000-4000-9000-00000000000a";
const bindingId = "f0000002-0000-4000-9000-000000000002";
const apiUrl = "https://synthetic.invalid";
const credential = vi.mocked(requestActAsNativeCredential);
const seatRequest = vi.mocked(requestActAsNativeSeat);
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  credential.mockReset();
  seatRequest.mockReset();
});

const policy = { data: { schemaVersion: 1, ownerId, revision: 3, bindings: [
  { bindingId, seatId: infrastructure, installationId: "a".repeat(64), identityId: "identity-1", status: "active", vault: [], connections: [] },
] } };

/** Synthetic ActAs: mints one credential per POST and revokes known ids. */
function fakeCredentials() {
  let serial = 0;
  const calls: string[] = [];
  credential.mockImplementation(async input => {
    calls.push(input.method + " " + input.route);
    if (input.method === "DELETE") return Response.json({ data: { schemaVersion: 1, revoked: true } });
    const body = input.body as Record<string, unknown>;
    const credentialId = "credential-" + ++serial;
    return Response.json({ data: { schemaVersion: 1, kind: "seat", apiUrl, ownerId: body.ownerId, installationId: body.installationId,
      seatId: body.seatId, identityId: body.identityId, bindingId, policyRevision: body.policyRevision, rosterRevision: body.rosterRevision,
      credentialId, issuedAt: Date.now(), expiresAt: body.expiresAt, credential: "actas_s_" + credentialId + ".SYNTHETIC_ONLY" } }, { status: 201 });
  });
  seatRequest.mockImplementation(async () => Response.json({ data: { schemaVersion: 1, ownerId, bindingId, installationId: "a".repeat(64),
    seatId: infrastructure, identityId: "identity-1", status: "active", policyRevision: 3, rosterRevision: 1,
    rosterExpiresAt: new Date(Date.now() + 60_000).toISOString(), rules: { vault: [], connections: [] } } }));
  return calls;
}

async function fixture(seatBearer?: Record<string, unknown>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "custody-seat-bearer-"));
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
  await fs.writeFile(encrypted, JSON.stringify({
    version: 1, custodyOwner: infrastructure,
    management: { apiUrl, token: "DUMMY_ONLY_NO_SECRET_fixture", label: "fixture", ownerId, expiresAt: Date.now() + 30 * 86_400_000 },
    connectionNames: {}, runners: {},
    agentAccess: { installationId: "a".repeat(64), rosterRevision: 1, rosterDigest: "b".repeat(64), activeSeatIds: [infrastructure] },
    ...(seatBearer ? { seatBearer } : {}),
  }));
  const actualFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const target = new URL(url);
    if (target.hostname === "127.0.0.1") return actualFetch(url, init);
    if (target.origin === apiUrl && target.pathname === "/api/v1/agent-access/policy" && target.searchParams.get("ownerId") === ownerId)
      return Response.json(policy);
    throw new Error("No other upstream request in this fixture");
  });
  const start = async () => {
    const companyRoot = await fs.realpath(root);
    seedCompanySeatSettings(companyRoot, {
      lead: "fixture-lead",
      recovery: infrastructure,
      vault: infrastructure,
    });
    const host = await startActAsCustody(root, companyRoot);
    closers.push(host.close);
    const call = async (body: Record<string, unknown>) => {
      const response = await actualFetch(host.bootstrap.url, {
        method: "POST", headers: { authorization: "Bearer " + host.bootstrap.token, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() as { result?: unknown; error?: string } };
    };
    return call;
  };
  const stored = async () => JSON.parse(await fs.readFile(encrypted, "utf8")) as Record<string, any>;
  const startupLog = () => fs.readFile(path.join(root, "actas-custody/startup.log"), "utf8").catch(() => "");
  return { start, stored, startupLog };
}

it("issues the Infrastructure bearer through the management connection and returns only non-secret fields", async () => {
  const calls = fakeCredentials();
  const f = await fixture();
  const call = await f.start();
  const refused = await call({ operation: "seat-bearer-custody", threadId: "10000000-0000-4000-8000-000000000001", action: "issue" });
  expect(refused.status).toBe(400);
  const { status, body } = await call({ operation: "seat-bearer-custody", threadId: infrastructure, action: "issue" });
  expect(status).toBe(200);
  expect(body.result).toEqual({ issued: true, seatId: infrastructure, bindingId, credentialId: "credential-1",
    expiresAt: expect.any(Number), fingerprint: expect.stringMatching(/^[a-f0-9]{20}$/) });
  expect(JSON.stringify(body)).not.toContain("SYNTHETIC_ONLY");
  expect(calls).toEqual(["POST /agent-access/bindings/" + bindingId + "/credential"]);
  const sent = credential.mock.calls[0]![0].body as Record<string, unknown>;
  expect(Object.keys(sent).sort()).toEqual(["expiresAt", "idempotencyKey", "identityId", "installationId", "ownerId",
    "policyRevision", "rosterRevision", "schemaVersion", "seatId"]);
  expect(sent).toMatchObject({ policyRevision: 3, rosterRevision: 1, seatId: infrastructure, identityId: "identity-1" });
  const saved = await f.stored();
  expect(saved.seatBearers[infrastructure]).toMatchObject({ seatId: infrastructure, bindingId, credentialId: "credential-1" });
  expect(saved.pendingSeatBearerIssues ?? {}).toEqual({});
  // Custody with an issued bearer reloads; a second issue revokes the first before minting.
  const again = await call({ operation: "seat-bearer-custody", threadId: infrastructure, action: "issue" });
  expect(again.body.result).toMatchObject({ issued: true, credentialId: "credential-2" });
  expect(calls.slice(1)).toEqual(["DELETE /agent-access/credentials/credential-1", "POST /agent-access/bindings/" + bindingId + "/credential"]);
});

it("migrates the old single bearer to the configured vault seat, rotates it at startup, and logs one named-step line when rotation fails", async () => {
  const calls = fakeCredentials();
  const expired = { apiUrl, ownerId, seatId: infrastructure, token: "actas_s_old.SYNTHETIC_ONLY", bindingId,
    credentialId: "credential-old", issuedAt: Date.now() - 2 * 86_400_000, expiresAt: Date.now() - 86_400_000 };
  const f = await fixture(expired);
  const call = await f.start();
  await call({ operation: "status" });
  await call({ operation: "seat-bearer-custody", threadId: infrastructure, action: "noop" });
  expect(calls).toEqual(["DELETE /agent-access/credentials/credential-old", "POST /agent-access/bindings/" + bindingId + "/credential"]);
  const saved = await f.stored();
  expect(saved.seatBearer).toBeUndefined();
  expect(saved.seatBearers[infrastructure].credentialId).toBe("credential-1");
  expect(saved.seatBearers[infrastructure].expiresAt).toBeGreaterThan(Date.now() + 22 * 3_600_000);

  credential.mockImplementation(async () => Response.json({ error: { code: "upstream_unavailable" } }, { status: 503 }));
  const broken = await fixture(expired);
  const callBroken = await broken.start();
  await callBroken({ operation: "seat-bearer-custody", threadId: infrastructure, action: "noop" });
  const log = await broken.startupLog();
  expect(log).toMatch(new RegExp("\\[Turnless\\] \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z seat bearer " + infrastructure + " failed at revoke \\(ActAs 503 upstream_unavailable\\)\n"));
  expect(log).not.toContain("SYNTHETIC_ONLY");
  // The access snapshot shows the expired, unreplaced bearer as failing, not issued.
  const snapshot = await callBroken({ operation: "legacy-access-snapshot", administrator: true,
    activeThreadIds: [infrastructure], nativeRosterProofDigest: "c".repeat(64) });
  expect((snapshot.body.result as { seats: unknown[] }).seats).toEqual([{ seatId: infrastructure, hasBinding: true, issued: false,
    state: "expired", expiresAt: new Date(expired.expiresAt).toISOString(), failing: "revoke (ActAs 503 upstream_unavailable)" }]);
});
