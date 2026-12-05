import { describe, expect, it } from "vite-plus/test";
// @effect-diagnostics globalDate:off - fixed epoch fixtures exercise host receipt expiry behavior.
import { nextRosterState, type LegacyAccessState } from "./ActAsLegacyAccessSnapshot.ts";
import { actAsManagementRequestHeaders, executeActAsAccessEnrollment, keepActAsRosterAlive } from "./ActAsAccessEnrollment.ts";

const infrastructure = "b0000000-0000-4000-8000-000000000001";
const turnlessOwner = "10000000-0000-4000-8000-000000000001";
const ownerId = "f000000a-0000-4000-9000-00000000000a";
const installationId = "a".repeat(64);
const nativeProof = "c".repeat(64);
const now = 1_800_000_000_000;
const activeThreadIds = [infrastructure, turnlessOwner].sort();

function state(extra: Partial<LegacyAccessState> = {}): LegacyAccessState {
  return { ...nextRosterState(installationId, undefined, activeThreadIds, nativeProof), ...extra };
}

function routeInput(input: Partial<Parameters<typeof executeActAsAccessEnrollment>[0]> = {}) {
  return {
    action: "roster" as const,
    body: { schemaVersion: 1, ownerId, installationId, rosterRevision: 1, complete: true, activeSeatIds: activeThreadIds },
    threadId: infrastructure,
    custodyOwner: infrastructure,
    managementOwnerId: ownerId,
    currentState: state(),
    activeThreadIds,
    nativeRosterProofDigest: nativeProof,
    now,
    request: async () => ({ revision: 1, digest: "d".repeat(64), expiresAt: now + 300_000, credential: "must-not-return" }),
    save: async () => {},
    ...input,
  };
}

describe("host ActAs enrollment flow", () => {
  it("omits Origin and Fetch Metadata for native enrollment writes", () => {
    const headers = actAsManagementRequestHeaders("https://actas.example", "private-management-bearer", true);
    expect(headers).toEqual({ Authorization: "Bearer private-management-bearer", "Content-Type": "application/json" });
    expect(Object.keys(headers).some(key => /^sec-fetch-/i.test(key))).toBe(false);
  });

  it("persists a numeric roster receipt and returns metadata only", async () => {
    let saved: LegacyAccessState | undefined;
    let requests = 0;
    const result = await executeActAsAccessEnrollment(routeInput({
      request: async (route, body, nativeWrite) => {
        requests++;
        expect(route).toBe("/agent-access/roster");
        expect(body).toEqual(routeInput().body);
        expect(nativeWrite).toBe(true);
        return { schemaVersion: 1, ownerId, installationId, rosterRevision: 1,
          digest: "d".repeat(64), expiresAt: now + 300_000, credential: "must-not-return" };
      },
      save: async next => { saved = next; },
    }));
    expect(requests).toBe(1);
    expect(saved?.actAsRosterDigest).toBe("d".repeat(64));
    expect(saved?.actAsRosterExpiresAt).toBe(new Date(now + 300_000).toISOString());
    expect(result).toEqual({ data: { revision: 1, digest: "d".repeat(64), expiresAt: new Date(now + 300_000).toISOString() } });
    expect(JSON.stringify(result)).not.toContain("credential");
  });

  it("forwards binding and exact nested-policy CAS bodies as native writes", async () => {
    const currentState = state({ actAsRosterDigest: "d".repeat(64),
      actAsRosterExpiresAt: new Date(now + 120_000).toISOString() });
    const identityId = "agt_123e4567-e89b-12d3-a456-426614174000";
    let requests = 0;
    const bindingBody = { schemaVersion: 1, ownerId, installationId, seatId: turnlessOwner, identityId,
      rosterRevision: currentState.rosterRevision, rosterDigest: currentState.actAsRosterDigest };
    const binding = await executeActAsAccessEnrollment(routeInput({ action: "bindings", id: "binding_owner_123456",
      body: bindingBody, currentState, request: async (route, body, nativeWrite) => {
        requests++;
        expect(route).toBe("/agent-access/bindings/binding_owner_123456");
        expect(body).toEqual(bindingBody);
        expect(nativeWrite).toBe(true);
        return { status: "active", credential: "must-not-return" };
      } }));
    expect(binding).toEqual({ data: { bindingId: "binding_owner_123456", seatId: turnlessOwner, identityId, status: "active" } });

    const policyBody = { schemaVersion: 1, expectedRevision: 0, policy: { schemaVersion: 1, ownerId, revision: 1,
      bindings: [{ bindingId: "binding_owner_123456", installationId, seatId: turnlessOwner, identityId,
        status: "active", vault: [], connections: [] }] } };
    const policy = await executeActAsAccessEnrollment(routeInput({ action: "policy", body: policyBody,
      currentState, request: async (route, body, nativeWrite) => {
        requests++;
        expect(route).toBe("/agent-access/policy");
        expect(body).toEqual(policyBody);
        expect(nativeWrite).toBe(true);
        return { revision: 1, token: "must-not-return" };
      } }));
    expect(policy).toEqual({ data: { revision: 1, accepted: true } });
    expect(requests).toBe(2);
  });

  it("forwards a dryRun policy body and returns only ActAs's named preview (rev 23 case)", async () => {
    const currentState = state({ actAsRosterDigest: "d".repeat(64),
      actAsRosterExpiresAt: new Date(now + 120_000).toISOString() });
    const identityId = "agt_123e4567-e89b-12d3-a456-426614174000";
    const policyBody = { schemaVersion: 1, expectedRevision: 22, dryRun: true, policy: { schemaVersion: 1, ownerId, revision: 23,
      bindings: [{ bindingId: "binding_owner_123456", installationId, seatId: turnlessOwner, identityId,
        status: "active", vault: [], connections: [] }] } };
    const preview = { dryRun: true, revision: { from: 22, to: 23 },
      summary: { seatsChanged: 1, itemsGaining: 0, itemsLosing: 15, runnersLosingAccess: 0, sharedLogins: 0 },
      warnings: ["Turnless Owner loses the whole folder /turnless/ (15 items)."],
      seats: [{ agent: "Turnless Owner", status: "unchanged", itemsGaining: 0, itemsLosing: 15,
        rules: [{ change: "removed", path: "/turnless/", scope: "folder", items: 15, gains: [], loses: ["read", "use"],
          actionsGained: [], actionsLost: ["vault.list", "vault.reveal"] }],
        items: [{ path: "/turnless/x/login", title: "X", gains: [], loses: ["read", "use"] }] }],
      runners: [{ agent: "Turnless Owner", runner: "acme-post", change: "narrowed", actionsGained: [], actionsLost: ["emails:links"],
        resourcesGained: 0, resourcesLost: 1 }],
      sharedLogins: [{ title: "Expo", agents: ["Infrastructure", "Turnless Owner"] }] };
    let sent: unknown;
    const result = await executeActAsAccessEnrollment(routeInput({ action: "policy", body: policyBody, currentState,
      request: async (route, body, nativeWrite) => {
        sent = body;
        expect(route).toBe("/agent-access/policy");
        expect(nativeWrite).toBe(true);
        return { ...preview, token: "must-not-return",
          seats: preview.seats.map(seat => ({ ...seat, secret: "must-not-return" })) };
      } }));
    expect(sent).toEqual(policyBody);
    expect(result).toEqual({ data: preview });
    expect(JSON.stringify(result)).not.toContain("must-not-return");

    // A preview whose fields have the wrong type, or a plain write receipt, never passes as a preview.
    for (const reply of [{ revision: 23 }, { ...preview, summary: { ...preview.summary, itemsLosing: "15" } },
      { ...preview, seats: [{ ...preview.seats[0], items: [{ path: "/turnless/x/login", title: 7, gains: [], loses: [] }] }] }]) {
      await expect(executeActAsAccessEnrollment(routeInput({ action: "policy", body: policyBody, currentState,
        request: async () => reply }))).rejects.toThrow(/invalid policy preview/);
    }

    // dryRun is only ever true; false or any other extra key is not the enrollment shape.
    for (const body of [{ ...policyBody, dryRun: false }, { ...policyBody, preview: true }]) {
      await expect(executeActAsAccessEnrollment(routeInput({ action: "policy", body, currentState,
        request: async () => { throw new Error("must not send"); } }))).rejects.toThrow(/exact validated/);
    }
  });

  it("fails closed on auth, owner/install, expired or stale roster, wrong revision, and bad receipts", async () => {
    let requests = 0;
    const noRequest = async () => { requests++; return {}; };
    const call = (overrides: Partial<Parameters<typeof executeActAsAccessEnrollment>[0]>) =>
      executeActAsAccessEnrollment(routeInput({ request: noRequest, ...overrides }));
    const base = state({ actAsRosterDigest: "d".repeat(64), actAsRosterExpiresAt: new Date(now + 60_000).toISOString() });
    const binding = { schemaVersion: 1, ownerId, installationId, seatId: turnlessOwner,
      identityId: "agt_123e4567-e89b-12d3-a456-426614174000", rosterRevision: base.rosterRevision, rosterDigest: "d".repeat(64) };
    await expect(call({ threadId: turnlessOwner })).rejects.toThrow(/Only the ActAs custody seat/);
    await expect(call({ custodyOwner: turnlessOwner })).rejects.toThrow(/Only the ActAs custody seat/);
    const { custodyOwner: _unset, ...noOwner } = routeInput({ request: noRequest });
    await expect(executeActAsAccessEnrollment(noOwner)).rejects.toThrow(/Only the ActAs custody seat/);
    await expect(call({ action: "bindings", id: "binding_owner_123456", body: { ...binding, ownerId: "wrong" }, currentState: base }))
      .rejects.toThrow(/owner or installation/);
    await expect(call({ action: "bindings", id: "binding_owner_123456", body: { ...binding, installationId: "b".repeat(64) }, currentState: base }))
      .rejects.toThrow(/owner or installation/);
    await expect(call({ action: "bindings", id: "binding_owner_123456", body: { ...binding, rosterRevision: 2 }, currentState: base }))
      .rejects.toThrow(/fresh ActAs roster/);
    await expect(call({ action: "bindings", id: "binding_owner_123456", body: binding, currentState: base,
      now: now + 60_001 })).rejects.toThrow(/Refresh the complete ActAs roster/);
    await expect(call({ action: "bindings", id: "binding_owner_123456", body: binding, currentState: base,
      activeThreadIds: [infrastructure] })).rejects.toThrow(/Refresh the complete ActAs roster/);
    await expect(call({ action: "roster", body: { schemaVersion: 1, ownerId: "wrong", installationId,
      rosterRevision: 1, complete: true, activeSeatIds: activeThreadIds } }))
      .rejects.toThrow(/owner or installation/);
    await expect(call({ action: "policy", body: { schemaVersion: 1, expectedRevision: 0,
      policy: { schemaVersion: 1, ownerId: "wrong", revision: 1, bindings: [] } }, currentState: base }))
      .rejects.toThrow(/owner or installation/);
    await expect(call({ action: "policy", body: { schemaVersion: 1, expectedRevision: 0,
      policy: { schemaVersion: 1, ownerId, revision: 1, bindings: [{ installationId, seatId: "00000000-0000-4000-8000-000000000000",
        identityId: "agt_123e4567-e89b-12d3-a456-426614174000", bindingId: "binding_unknown_12345",
        status: "active", vault: [], connections: [] }] } }, currentState: base }))
      .rejects.toThrow(/invalid binding/);
    let badReceiptAttempts = 0;
    await expect(call({ action: "roster", request: async () => {
      badReceiptAttempts++;
      return { revision: 1, digest: "d".repeat(64), expiresAt: new Date(now + 300_000).toISOString() };
    } })).rejects.toThrow(/invalid roster receipt/);
    expect(badReceiptAttempts).toBe(1);
    expect(requests).toBe(0);
  });
});

describe("host ActAs roster keepalive", () => {
  const enrolled = () => state({ actAsRosterDigest: "d".repeat(64), actAsRosterExpiresAt: new Date(now + 60_000).toISOString() });
  type KeepaliveInput = Parameters<typeof keepActAsRosterAlive>[0];
  const keepalive = (input: { [K in keyof KeepaliveInput]?: KeepaliveInput[K] | undefined } = {}) => keepActAsRosterAlive({
    custodyOwner: infrastructure, managementOwnerId: ownerId, currentState: enrolled(), activeThreadIds,
    nativeRosterProofDigest: nativeProof, now,
    request: async () => ({ rosterRevision: 1, digest: "e".repeat(64), expiresAt: now + 300_000 }),
    save: async () => {}, ...input,
  } as KeepaliveInput);

  it("is a no-op until Infrastructure enrolled the roster, and while custody names no owner", async () => {
    let calls = 0;
    const count = async () => { calls++; };
    expect(await keepalive({ currentState: state(), request: count, save: count }))
      .toEqual({ refreshed: false, reason: "not-enrolled" });
    expect(await keepalive({ currentState: undefined, request: count, save: count }))
      .toEqual({ refreshed: false, reason: "not-enrolled" });
    expect(await keepalive({ managementOwnerId: undefined, request: count, save: count }))
      .toEqual({ refreshed: false, reason: "not-enrolled" });
    expect(await keepalive({ custodyOwner: undefined, request: count, save: count }))
      .toEqual({ refreshed: false, reason: "not-owner" });
    expect(calls).toBe(0);
  });

  it("keeps the roster alive for whichever seat an administrator named as custody owner", async () => {
    let requests = 0;
    expect(await keepalive({ custodyOwner: turnlessOwner, request: async () => {
      requests++;
      return { rosterRevision: 1, digest: "e".repeat(64), expiresAt: now + 300_000 };
    } })).toEqual({ refreshed: true, revision: 1, expiresAt: new Date(now + 300_000).toISOString() });
    expect(requests).toBe(1);
  });

  it("re-sends the unchanged roster at its revision through the roster PUT and saves the new receipt", async () => {
    let saved: LegacyAccessState | undefined;
    const result = await keepalive({
      request: async (route, body, nativeWrite) => {
        expect(route).toBe("/agent-access/roster");
        expect(body).toEqual({ schemaVersion: 1, ownerId, installationId, rosterRevision: 1, complete: true, activeSeatIds: activeThreadIds });
        expect(nativeWrite).toBe(true);
        return { rosterRevision: 1, digest: "e".repeat(64), expiresAt: now + 300_000, credential: "must-not-return" };
      },
      save: async next => { saved = next; },
    });
    expect(result).toEqual({ refreshed: true, revision: 1, expiresAt: new Date(now + 300_000).toISOString() });
    expect(saved).toEqual({ ...state(), actAsRosterDigest: "e".repeat(64), actAsRosterExpiresAt: new Date(now + 300_000).toISOString(),
      actAsRosterEnrolled: true });
  });

  it("keeps refreshing after a snapshot of a changed roster drops the stale receipt", async () => {
    // actas.access.snapshot saves nextRosterState for the new roster: the old receipt goes, the enrollment stays.
    const afterSnapshot = nextRosterState(installationId, enrolled(), [infrastructure], "f".repeat(64));
    expect(afterSnapshot.actAsRosterDigest).toBeUndefined();
    expect(afterSnapshot.actAsRosterEnrolled).toBe(true);
    let sent: unknown;
    const result = await keepalive({ currentState: afterSnapshot, activeThreadIds: [infrastructure], nativeRosterProofDigest: "f".repeat(64),
      request: async (_route, body) => { sent = body; return { revision: 2, digest: "e".repeat(64), expiresAt: now + 300_000 }; } });
    expect(sent).toMatchObject({ rosterRevision: 2, activeSeatIds: [infrastructure] });
    expect(result).toMatchObject({ refreshed: true, revision: 2 });
  });

  it("sends a changed roster at the next revision so an archived seat drops at once", async () => {
    let sent: unknown;
    let saved: LegacyAccessState | undefined;
    const result = await keepalive({ activeThreadIds: [infrastructure], nativeRosterProofDigest: "f".repeat(64),
      request: async (_route, body) => { sent = body; return { revision: 2, digest: "e".repeat(64), expiresAt: now + 300_000 }; },
      save: async next => { saved = next; } });
    expect(sent).toEqual({ schemaVersion: 1, ownerId, installationId, rosterRevision: 2, complete: true, activeSeatIds: [infrastructure] });
    expect(result).toMatchObject({ refreshed: true, revision: 2 });
    expect(saved).toMatchObject({ rosterRevision: 2, activeSeatIds: [infrastructure], nativeRosterProofDigest: "f".repeat(64),
      actAsRosterDigest: "e".repeat(64) });
  });

  it("leaves the stored roster untouched when ActAs or the receipt fails, or the native roster is unreadable", async () => {
    let saves = 0;
    const save = async () => { saves++; };
    await expect(keepalive({ save, request: async () => { throw new Error("ActAs could not be reached."); } }))
      .rejects.toThrow(/could not be reached/);
    await expect(keepalive({ save, request: async () => ({ revision: 2, digest: "e".repeat(64), expiresAt: now + 300_000 }) }))
      .rejects.toThrow(/invalid roster receipt/);
    await expect(keepalive({ save, request: async () => ({ revision: 1, digest: "e".repeat(64), expiresAt: now }) }))
      .rejects.toThrow(/invalid roster receipt/);
    let requests = 0;
    await expect(keepalive({ save, activeThreadIds: ["not-a-seat"], request: async () => { requests++; return {}; } }))
      .rejects.toThrow(/native roster is unavailable/);
    await expect(keepalive({ save, nativeRosterProofDigest: "nope", request: async () => { requests++; return {}; } }))
      .rejects.toThrow(/native roster proof is unavailable/);
    expect(requests).toBe(0);
    expect(saves).toBe(0);
  });
});

describe("host ActAs enrollment by the named custody owner", () => {
  it("lets the seat an administrator named as custody owner enroll, and refuses the previous seat once it is not the owner", async () => {
    let requests = 0;
    const request = async () => { requests++; return { revision: 1, digest: "d".repeat(64), expiresAt: now + 300_000 }; };
    expect(await executeActAsAccessEnrollment(routeInput({ threadId: turnlessOwner, custodyOwner: turnlessOwner, request })))
      .toEqual({ data: { revision: 1, digest: "d".repeat(64), expiresAt: new Date(now + 300_000).toISOString() } });
    expect(requests).toBe(1);
    await expect(executeActAsAccessEnrollment(routeInput({ threadId: infrastructure, custodyOwner: turnlessOwner, request })))
      .rejects.toThrow("Only the ActAs custody seat may enroll ActAs seat access.");
    expect(requests).toBe(1);
  });
});
