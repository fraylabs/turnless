import { expect, it } from "vite-plus/test";
import {
  type ActAsPendingSeatBearerIssue, type ActAsSeatBearerIssueRequest, type ActAsStoredSeatBearer, issueActAsSeatBearer,
  parseActAsSeatBearerFile, parseStoredActAsSeatBearer, requireActAsSeatBearerWriter, SeatBearerExpiryMarginMs,
  SeatBearerRotateLeadMs, seatBearerRotationDelayMs, validateActAsSeatBearerSelf,
} from "./ActAsSeatBearerCustody.ts";

const file = {
  version: 1,
  apiUrl: "https://actas.example/",
  ownerId: "owner-1",
  seatId: "b0000000-0000-4000-8000-000000000001",
  token: "bearer-secret-value-that-is-never-returned",
};

it("accepts an Infrastructure seat bearer only for the imported ActAs workspace", () => {
  expect(parseActAsSeatBearerFile({
    value: file,
    managementApiUrl: "https://actas.example",
    managementOwnerId: "owner-1",
    seatId: file.seatId,
  })).toEqual({
    apiUrl: "https://actas.example",
    ownerId: "owner-1",
    seatId: file.seatId,
    token: file.token,
  });
  expect(() => parseActAsSeatBearerFile({
    value: { ...file, apiUrl: "https://attacker.example" },
    managementApiUrl: "https://actas.example",
    managementOwnerId: "owner-1",
    seatId: file.seatId,
  })).toThrow("The ActAs seat-bearer custody file is invalid");
  expect(() => parseActAsSeatBearerFile({
    value: { ...file, ownerId: "another-owner" },
    managementApiUrl: "https://actas.example",
    managementOwnerId: "owner-1",
    seatId: file.seatId,
  })).toThrow("The ActAs seat-bearer custody file is invalid");
});

it("allows only Infrastructure to adopt or rotate the seat bearer", () => {
  requireActAsSeatBearerWriter(file.seatId, file.seatId);
  expect(() => requireActAsSeatBearerWriter("10000000-0000-4000-8000-000000000001")).toThrow(
    "Only the ActAs custody seat may adopt or rotate the ActAs seat bearer.",
  );
});

it("moves seat-bearer custody to the custody owner an administrator named", () => {
  const named = "c0d414df-0000-4000-8000-00000000000a";
  requireActAsSeatBearerWriter(named, named);
  expect(() => requireActAsSeatBearerWriter(file.seatId, named)).toThrow(
    "Only the ActAs custody seat may adopt or rotate the ActAs seat bearer.",
  );
  expect(() => requireActAsSeatBearerWriter(file.seatId, undefined)).toThrow("Only the ActAs custody seat may adopt or rotate the ActAs seat bearer.");
  expect(() => requireActAsSeatBearerWriter(named, undefined)).toThrow("Only the ActAs custody seat may adopt or rotate the ActAs seat bearer.");
});

it("requires a matching current-seat read before adopting or rotating a bearer", () => {
  const response = { data: {
    schemaVersion: 1, ownerId: "owner-1", bindingId: "binding-1", installationId: "install-1",
    seatId: file.seatId, identityId: "identity-1", status: "active", policyRevision: 4,
    rosterRevision: 2, rosterExpiresAt: "2026-10-26T00:00:00.000Z", rules: { vault: [], connections: [] },
  } };
  expect(() => validateActAsSeatBearerSelf(response, { ownerId: "owner-1", seatId: file.seatId })).not.toThrow();
  expect(() => validateActAsSeatBearerSelf(response, { ownerId: "wrong-owner", seatId: file.seatId })).toThrow();
  expect(() => validateActAsSeatBearerSelf({ data: { ...response.data, policyRevision: -1 } },
    { ownerId: "owner-1", seatId: file.seatId })).toThrow();
});

const bindingId = "f0000002-0000-4000-9000-000000000002";
const policy = { data: { schemaVersion: 1, ownerId: "owner-1", revision: 1, bindings: [
  { bindingId: "other-binding-0000", seatId: "10000000-0000-4000-8000-000000000001", installationId: "install-1", identityId: "identity-2", status: "active" },
  { bindingId, seatId: file.seatId, installationId: "install-1", identityId: "identity-1", status: "active" },
] } };
const hour = 3_600_000;

/** A synthetic ActAs: one live credential per binding and idempotent replay of a key for 120 s. */
function fakeActAs(start: number) {
  let now = start;
  let serial = 0;
  let policyRevision = 1;
  const live = new Map<string, number>();
  const issued = new Map<string, { status: number; value: unknown }>();
  const calls: string[] = [];
  const failNextPost: Array<"transport" | "conflict"> = [];
  let persistedPending: ActAsPendingSeatBearerIssue | undefined;
  let persisted: ActAsStoredSeatBearer | undefined;
  const deps = (current: ActAsStoredSeatBearer | undefined, extra: { managementExpiresAt?: number; pending?: ActAsPendingSeatBearerIssue } = {}) => ({
    now: () => now,
    randomKey: () => "key-" + String(++serial).padStart(40, "0"),
    apiUrl: "https://actas.example",
    ownerId: "owner-1",
    seatId: file.seatId,
    managementExpiresAt: extra.managementExpiresAt,
    rosterRevision: 7,
    current,
    pending: extra.pending,
    readPolicy: async () => { calls.push("policy"); return { data: { ...policy.data, revision: policyRevision } }; },
    postCredential: async (id: string, request: ActAsSeatBearerIssueRequest) => {
      calls.push("post " + request.idempotencyKey);
      const replay = issued.get(request.idempotencyKey);
      const mode = failNextPost.shift();
      if (mode === "conflict") { policyRevision++; return { status: 409, value: { error: { code: "agent_issuance_uncertain" } } }; }
      if (replay) { if (mode === "transport") throw new Error("socket"); return replay; }
      if (request.policyRevision !== policyRevision) return { status: 409, value: { error: { code: "agent_issuance_uncertain" } } };
      if ([...live.values()].some(expiry => expiry > now)) return { status: 409, value: { error: { code: "agent_issuance_uncertain" } } };
      if (extra.managementExpiresAt === undefined && request.expiresAt > start + 3 * hour)
        return { status: 422, value: { error: { code: "invalid_agent_expiry" } } };
      const credentialId = "credential-" + serial;
      live.set(credentialId, request.expiresAt);
      const result = { status: 201, value: { data: { schemaVersion: 1, kind: "seat", apiUrl: "https://actas.example",
        ownerId: request.ownerId, installationId: request.installationId, seatId: request.seatId, identityId: request.identityId,
        bindingId: id, policyRevision, rosterRevision: request.rosterRevision, credentialId, issuedAt: now,
        expiresAt: request.expiresAt, credential: "actas_s_" + credentialId + ".synthetic-secret" } } };
      issued.set(request.idempotencyKey, result);
      if (mode === "transport") throw new Error("socket");
      return result;
    },
    revokeCredential: async (credentialId: string) => {
      calls.push("revoke " + credentialId);
      if (!live.has(credentialId)) return { status: 401, value: { error: { code: "agent_credential_unavailable" } } };
      live.set(credentialId, 0);
      return { status: 200, value: { data: { revoked: true } } };
    },
    persistPending: async (pending: ActAsPendingSeatBearerIssue | undefined) => { persistedPending = pending; calls.push(pending ? "pending" : "clear"); },
    verifySelf: async () => { calls.push("self"); },
    persistBearer: async (bearer: ActAsStoredSeatBearer) => { persisted = bearer; persistedPending = undefined; calls.push("save"); },
  });
  return { deps, calls, failNextPost, live, advance: (ms: number) => { now += ms; },
    get now() { return now; }, get persisted() { return persisted; }, get pending() { return persistedPending; } };
}

it("issues the caller seat's bearer within one day and the management expiry, and stores only the credential metadata", async () => {
  const start = Date.UTC(2026, 9, 28);
  const actas = fakeActAs(start);
  const bearer = await issueActAsSeatBearer(actas.deps(undefined, { managementExpiresAt: start + 10 * hour }), {});
  expect(bearer).toMatchObject({ seatId: file.seatId, bindingId, credentialId: "credential-1",
    expiresAt: start + 10 * hour - SeatBearerExpiryMarginMs });
  expect(actas.persisted?.token).toBe("actas_s_credential-1.synthetic-secret");
  expect(actas.pending).toBeUndefined();
  expect(actas.calls).toEqual(["policy", "pending", "post key-0000000000000000000000000000000000000001", "self", "save"]);
  await expect(issueActAsSeatBearer(actas.deps(undefined), { bindingId: "other-binding-0000" }))
    .rejects.toThrow("seat bearer failed at binding lookup (binding belongs to another seat)");
});

it("rotates an issued bearer across its expiry by revoking it and issuing a fresh key", async () => {
  const start = Date.UTC(2026, 9, 28);
  const actas = fakeActAs(start);
  const first = await issueActAsSeatBearer(actas.deps(undefined, { managementExpiresAt: start + 30 * 24 * hour }), {});
  expect(seatBearerRotationDelayMs(first, actas.now)).toBe(24 * hour - SeatBearerExpiryMarginMs - SeatBearerRotateLeadMs);
  const { credentialId: _credentialId, ...fileAdopted } = first;
  expect(seatBearerRotationDelayMs(fileAdopted, actas.now)).toBeUndefined();
  actas.advance(25 * hour);
  expect(seatBearerRotationDelayMs(first, actas.now)).toBe(0);
  actas.calls.length = 0;
  const second = await issueActAsSeatBearer(actas.deps(first, { managementExpiresAt: start + 30 * 24 * hour }), {});
  expect(actas.calls).toEqual(["policy", "revoke credential-1", "pending", "post key-0000000000000000000000000000000000000002", "self", "save"]);
  expect(second.credentialId).toBe("credential-2");
  expect(second.token).not.toBe(first.token);
  expect(second.expiresAt).toBe(actas.now + 24 * hour - SeatBearerExpiryMarginMs);
  // Rotating while the old bearer is still live also revokes first, so ActAs never sees two.
  const third = await issueActAsSeatBearer(actas.deps(second, { managementExpiresAt: start + 30 * 24 * hour }), {});
  expect(actas.live.get("credential-2")).toBe(0);
  expect(third.credentialId).toBe("credential-3");
});

it("recovers a 409 by re-reading policy once, and replays an interrupted issue with the same key", async () => {
  const start = Date.UTC(2026, 9, 28);
  const actas = fakeActAs(start);
  actas.failNextPost.push("conflict");
  const bearer = await issueActAsSeatBearer(actas.deps(undefined, { managementExpiresAt: start + 48 * hour }), {});
  expect(bearer.credentialId).toBe("credential-2");
  expect(actas.calls.filter(call => call === "policy")).toHaveLength(2);

  const lost = fakeActAs(start);
  lost.failNextPost.push("transport");
  const replayed = await issueActAsSeatBearer(lost.deps(undefined, { managementExpiresAt: start + 48 * hour }), {});
  const posts = lost.calls.filter(call => call.startsWith("post "));
  expect(posts).toEqual(["post key-0000000000000000000000000000000000000001", "post key-0000000000000000000000000000000000000001"]);
  expect(replayed.credentialId).toBe("credential-1");

  // A crash after the POST: the persisted pending issue is replayed inside 120 s, not re-keyed.
  const crashed = fakeActAs(start);
  crashed.failNextPost.push("transport", "transport", "transport");
  await expect(issueActAsSeatBearer(crashed.deps(undefined, { managementExpiresAt: start + 48 * hour }), {}))
    .rejects.toThrow("seat bearer failed at issue (ActAs unreachable)");
  const pending = crashed.pending!;
  expect(pending.request.idempotencyKey).toBe("key-0000000000000000000000000000000000000001");
  crashed.advance(60_000);
  const recovered = await issueActAsSeatBearer(crashed.deps(undefined, { managementExpiresAt: start + 48 * hour, pending }), {});
  expect(recovered.credentialId).toBe("credential-1");
  expect(crashed.calls.filter(call => call.startsWith("post ")).every(call => call.endsWith("0001"))).toBe(true);

  // A second 409 is a named failure, never a loop.
  const stuck = fakeActAs(start);
  stuck.live.set("unrecorded", start + 20 * hour);
  await expect(issueActAsSeatBearer(stuck.deps(undefined, { managementExpiresAt: start + 48 * hour }), {}))
    .rejects.toThrow("seat bearer failed at issue (ActAs 409 agent_issuance_uncertain");
});

it("steps the lifetime down when the management expiry is unknown and ActAs refuses it", async () => {
  const start = Date.UTC(2026, 9, 28);
  const actas = fakeActAs(start);
  const bearer = await issueActAsSeatBearer(actas.deps(undefined), {});
  expect(bearer.expiresAt).toBe(start + 2 * hour - SeatBearerExpiryMarginMs);
  expect(actas.calls.filter(call => call.startsWith("post "))).toHaveLength(4);
});

it("reads both file-adopted and issued bearers back from encrypted custody", () => {
  const base = { managementApiUrl: "https://actas.example", managementOwnerId: "owner-1", seatId: file.seatId };
  const { version: _version, ...adopted } = { ...file, apiUrl: "https://actas.example" };
  expect(parseStoredActAsSeatBearer({ ...base, value: adopted })).toEqual({ ...adopted });
  const issued = { ...adopted, bindingId, credentialId: "credential-1", issuedAt: 1, expiresAt: 2 };
  expect(parseStoredActAsSeatBearer({ ...base, value: issued })).toEqual(issued);
  expect(() => parseStoredActAsSeatBearer({ ...base, value: { ...issued, expiresAt: undefined } })).toThrow();
});
