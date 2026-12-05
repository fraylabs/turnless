// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalDate:off -- Synthetic loopback broker; the native ActAs write is mocked.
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
vi.mock("./ActAsNativeEnrollmentTransport.ts", () => ({ requestActAsNativeEnrollment: vi.fn() }));
import { startActAsCustody } from "./ActAsCustody.ts";
import { digestActiveSeats } from "./ActAsLegacyAccessSnapshot.ts";
import { requestActAsNativeEnrollment } from "./ActAsNativeEnrollmentTransport.ts";

const infrastructure = "f0000009-0000-8000-8000-000000000009";
const seat = "f0000003-0000-8000-b000-000000000003";
const ownerId = "f000000a-0000-4000-9000-00000000000a";
const seats = [infrastructure, seat].sort();
const nativeProof = "c".repeat(64);
const native = vi.mocked(requestActAsNativeEnrollment);
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  native.mockReset();
});

async function fixture(agentAccess?: Record<string, unknown>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "custody-roster-keepalive-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  let closeHost = async () => {};
  cleanups.push(async () => {
    await closeHost();
    vi.unstubAllGlobals();
    Object.defineProperty(process, "platform", platform);
    await fs.rm(root, { recursive: true, force: true });
  });
  const encrypted = path.join(root, "actas-custody/management.enc");
  if (agentAccess) {
    await fs.mkdir(path.dirname(encrypted));
    await fs.writeFile(encrypted, JSON.stringify({
      version: 1, custodyOwner: infrastructure,
      management: { apiUrl: "https://synthetic.invalid", token: "DUMMY_ONLY_NO_SECRET_fixture", label: "fixture", ownerId },
      connectionNames: {}, runners: {}, agentAccess,
    }));
  }
  const actualFetch = globalThis.fetch;
  const fetchOnlyFixture = async (url: string, init?: RequestInit) => {
    if (new URL(url).hostname !== "127.0.0.1") throw new Error("No upstream request in this fixture");
    return actualFetch(url, init);
  };
  vi.stubGlobal("fetch", fetchOnlyFixture);
  const host = await startActAsCustody(root);
  closeHost = host.close;
  const keepalive = async (extra: Record<string, unknown> = {}) => {
    const response = await fetchOnlyFixture(host.bootstrap.url, {
      method: "POST", headers: { authorization: "Bearer " + host.bootstrap.token, "content-type": "application/json" },
      body: JSON.stringify({ operation: "agent-access-roster-keepalive", activeThreadIds: seats,
        nativeRosterProofDigest: nativeProof, ...extra }),
    });
    return { status: response.status, body: await response.json() as { result?: unknown; error?: string } };
  };
  const stored = async () => JSON.parse(await fs.readFile(encrypted, "utf8")) as { agentAccess?: Record<string, unknown> };
  return { keepalive, stored };
}

const enrolled = (extra: Record<string, unknown> = {}) => ({
  installationId: "a".repeat(64), rosterRevision: 1, rosterDigest: digestActiveSeats(seats).digest,
  nativeRosterProofDigest: nativeProof, activeSeatIds: seats,
  actAsRosterDigest: "d".repeat(64), actAsRosterExpiresAt: new Date(Date.now() + 60_000).toISOString(), ...extra,
});

it("refreshes the loaded enrolled roster through the native roster PUT and saves only the receipt", async () => {
  const f = await fixture(enrolled());
  native.mockImplementation(async () => Response.json({ data: { rosterRevision: 1, digest: "e".repeat(64), expiresAt: Date.now() + 300_000 } }));
  const { status, body } = await f.keepalive();
  expect(status).toBe(200);
  expect(body.result).toMatchObject({ refreshed: true, revision: 1 });
  expect(native).toHaveBeenCalledTimes(1);
  expect(native.mock.calls[0]![0]).toEqual({ apiUrl: "https://synthetic.invalid", route: "/agent-access/roster",
    token: "DUMMY_ONLY_NO_SECRET_fixture",
    body: { schemaVersion: 1, ownerId, installationId: "a".repeat(64), rosterRevision: 1, complete: true, activeSeatIds: seats } });
  expect((await f.stored()).agentAccess).toMatchObject({ rosterRevision: 1, actAsRosterDigest: "e".repeat(64) });
});

it("is a no-op before Infrastructure enrolled the roster, or with no loaded custody", async () => {
  const unenrolled = await fixture(enrolled({ actAsRosterDigest: undefined, actAsRosterExpiresAt: undefined }));
  expect((await unenrolled.keepalive()).body.result).toEqual({ refreshed: false, reason: "not-enrolled" });
  const missing = await fixture();
  expect((await missing.keepalive()).body.result).toEqual({ refreshed: false, reason: "not-loaded" });
  expect(native).not.toHaveBeenCalled();
});

it("refuses other fields and leaves the stored roster to lapse when ActAs cannot be reached", async () => {
  const f = await fixture(enrolled());
  const before = await f.stored();
  expect(await f.keepalive({ threadId: infrastructure })).toEqual({ status: 400,
    body: { error: "Use the host ActAs roster keepalive request." } });
  native.mockRejectedValue(new Error("offline"));
  expect(await f.keepalive()).toEqual({ status: 400,
    body: { error: "ActAs could not be reached. Check the configured API and try again." } });
  expect(await f.stored()).toEqual(before);
});
