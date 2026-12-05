// @effect-diagnostics globalDate:off - host receipt validation uses bounded epoch timestamps outside Effect.
import { buildActAsManagementPath, isActAsAccessEnrollmentBody, isActAsAccessRevocation, type ActAsManagementAction } from "./ActAsManagementRequest.ts";
import { nextRosterState, type LegacyAccessState } from "./ActAsLegacyAccessSnapshot.ts";

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const validNativeSeat = (value: unknown): value is string => typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const validIdentity = (value: unknown): value is string => typeof value === "string" && /^agt_[a-f0-9-]{36}$/.test(value);

/** Our own fixed refusal wording; the custody server shows it instead of a generic error. */
export class ActAsEnrollmentRefusal extends Error {}
const refuse = (message: string): never => { throw new ActAsEnrollmentRefusal(message); };

export type ActAsAccessEnrollmentAction = "roster" | "bindings" | "policy";
export type ActAsAccessEnrollmentResult = { data: Record<string, unknown> };
export type ActAsRosterKeepaliveResult =
  | { refreshed: true; revision: number; expiresAt: string }
  | { refreshed: false; reason: "not-owner" | "not-enrolled" };
type RosterWriteHost = {
  now: number;
  request: (route: string, body: unknown, nativeManagementWrite: true) => Promise<unknown>;
  save: (nextState: LegacyAccessState) => Promise<void>;
};

function currentNativeRoster(activeThreadIds: unknown, nativeRosterProofDigest: unknown) {
  const seats = Array.isArray(activeThreadIds) && activeThreadIds.length <= 500 &&
    activeThreadIds.every(validNativeSeat) ? [...new Set(activeThreadIds)].sort() :
    refuse("The current native roster is unavailable.");
  if (typeof nativeRosterProofDigest !== "string" || !/^[a-f0-9]{64}$/.test(nativeRosterProofDigest))
    return refuse("The current native roster proof is unavailable.");
  return { activeThreadIds: seats, nativeRosterProofDigest };
}

/** The one roster PUT: the exact complete native roster at its current revision, then only a valid receipt is saved. */
async function writeActAsRoster(route: string, body: Record<string, unknown>, currentRoster: LegacyAccessState,
  host: RosterWriteHost): Promise<{ revision: number; digest: string; expiresAt: string }> {
  if (body.complete !== true || body.rosterRevision !== currentRoster.rosterRevision ||
      !Array.isArray(body.activeSeatIds) || JSON.stringify(body.activeSeatIds) !== JSON.stringify(currentRoster.activeSeatIds))
    return refuse("The roster write must match the current complete native Board roster and revision.");
  const result = await host.request(route, body, true);
  if (!object(result)) return refuse("ActAs returned an invalid roster receipt; reconcile the roster before retrying.");
  const acceptedRevision = result.revision ?? result.rosterRevision;
  const acceptedDigest = result.digest ?? result.rosterDigest;
  const expiry = result.expiresAt;
  if (acceptedRevision !== currentRoster.rosterRevision || typeof acceptedDigest !== "string" ||
      !/^[a-f0-9]{64}$/.test(acceptedDigest) || !Number.isSafeInteger(expiry) ||
      Number(expiry) <= host.now || Number(expiry) > host.now + 5 * 60_000 + 30_000)
    return refuse("ActAs returned an invalid roster receipt; reconcile the roster before retrying.");
  const savedRoster = { ...currentRoster, actAsRosterDigest: acceptedDigest,
    actAsRosterExpiresAt: new Date(Number(expiry)).toISOString(), actAsRosterEnrolled: true as const };
  await host.save(savedRoster);
  return { revision: currentRoster.rosterRevision, digest: acceptedDigest, expiresAt: savedRoster.actAsRosterExpiresAt };
}

export function actAsManagementRequestHeaders(apiUrl: string, token: string, nativeManagementWrite: boolean): Record<string, string> {
  const headers: Record<string, string> = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  if (!nativeManagementWrite) headers.Origin = new URL(apiUrl).origin;
  return headers;
}

/** The write flow used by the Electron host; dependencies make the trust boundary directly testable. */
export async function executeActAsAccessEnrollment(input: {
  action: ActAsAccessEnrollmentAction;
  id?: string;
  body: unknown;
  threadId: string;
  custodyOwner?: string;
  managementOwnerId?: string;
  currentState?: LegacyAccessState;
  activeThreadIds: unknown;
  nativeRosterProofDigest: unknown;
} & RosterWriteHost): Promise<ActAsAccessEnrollmentResult> {
  // As with other management calls, enrollment requires a named custody owner.
  if (input.custodyOwner === undefined || input.threadId !== input.custodyOwner)
    return refuse("Only the ActAs custody seat may enroll ActAs seat access.");
  if (!isActAsAccessEnrollmentBody({ action: input.action as ActAsManagementAction,
      ...(input.id === undefined ? {} : { id: input.id }), body: input.body }))
    return refuse("Use the exact validated ActAs enrollment request body.");
  const { activeThreadIds, nativeRosterProofDigest } = currentNativeRoster(input.activeThreadIds, input.nativeRosterProofDigest);
  if (!input.currentState || !input.managementOwnerId)
    return refuse("Run actas.access.snapshot before enrolling seat access.");

  const now = input.now;
  const currentRoster = nextRosterState(input.currentState.installationId, input.currentState,
    activeThreadIds, nativeRosterProofDigest);
  const body = input.body as Record<string, unknown>;
  const policy = input.action === "policy" && object(body.policy) ? body.policy : undefined;
  const expectedOwner = input.action === "policy" ? policy?.ownerId : body.ownerId;
  const expectedInstallation = input.action === "policy" ? undefined : body.installationId;
  if (expectedOwner !== input.managementOwnerId ||
      (expectedInstallation !== undefined && expectedInstallation !== currentRoster.installationId))
    return refuse("ActAs enrollment owner or installation does not match protected host custody.");

  const route = buildActAsManagementPath({ resource: "agent-access", method: "PUT", action: input.action,
    ...(input.id === undefined ? {} : { id: input.id }), body });
  if (!route) return refuse("Use the validated ActAs enrollment route.");

  if (input.action === "roster") return { data: await writeActAsRoster(route, body, currentRoster, input) };

  const rosterIsCurrent = currentRoster.rosterRevision === input.currentState.rosterRevision &&
    currentRoster.rosterDigest === input.currentState.rosterDigest &&
    currentRoster.nativeRosterProofDigest === input.currentState.nativeRosterProofDigest &&
    JSON.stringify(currentRoster.activeSeatIds) === JSON.stringify(input.currentState.activeSeatIds);
  const actAsExpiry = Date.parse(input.currentState.actAsRosterExpiresAt ?? "");
  if (!rosterIsCurrent || !input.currentState.actAsRosterDigest || !Number.isFinite(actAsExpiry) || actAsExpiry <= now)
    return refuse("Refresh the complete ActAs roster before enrolling a binding or policy.");

  if (input.action === "bindings" && (body.installationId !== currentRoster.installationId ||
      body.rosterRevision !== currentRoster.rosterRevision || body.rosterDigest !== input.currentState.actAsRosterDigest ||
      typeof body.seatId !== "string" || !activeThreadIds.includes(body.seatId)))
    return refuse("The binding must match a current active native seat and fresh ActAs roster.");
  if (input.action === "policy") {
    const bindings = policy?.bindings;
    const invalidBinding = Array.isArray(bindings) && bindings.some((binding) => {
      if (!object(binding)) return true;
      if (binding.installationId !== currentRoster.installationId) return false;
      return !validNativeSeat(binding.seatId) || !validIdentity(binding.identityId) ||
        (binding.status !== "active" && binding.status !== "revoked") ||
        (binding.status === "active" && !activeThreadIds.includes(binding.seatId));
    });
    if (!Array.isArray(bindings) || invalidBinding)
      return refuse("The policy contains an invalid binding for this installation or active roster.");
  }

  const result = await input.request(route, body, true);
  if (input.action === "bindings") {
    return { data: { bindingId: input.id!, seatId: body.seatId, identityId: body.identityId,
      ...(object(result) && typeof result.status === "string" ? { status: result.status } : {}) } };
  }
  if (body.dryRun === true) {
    const preview = safePolicyPreview(result);
    if (!preview) return refuse("ActAs returned an invalid policy preview; nothing was written.");
    return { data: preview };
  }
  const policyRevision = object(result) && Number.isSafeInteger(result.revision) ? result.revision : undefined;
  return { data: { ...(policyRevision === undefined ? {} : { revision: policyRevision }), accepted: true } };
}

/**
 * The custody seat's two revocations: DELETE one binding (with its bearers) or one credential. The id is the only input;
 * the reply keeps only the id, the revoked flag and a short status word.
 */
export async function executeActAsAccessRevocation(input: {
  action: unknown;
  id: unknown;
  body?: unknown;
  query?: unknown;
  threadId: string;
  custodyOwner?: string;
  request: (route: string) => Promise<unknown>;
}): Promise<ActAsAccessEnrollmentResult> {
  if (input.custodyOwner === undefined || input.threadId !== input.custodyOwner)
    return refuse("Only the ActAs custody seat may revoke ActAs seat access.");
  if (!isActAsAccessRevocation({ resource: "agent-access", method: "DELETE", action: input.action, id: input.id,
      body: input.body, query: input.query }))
    return refuse("Revocation takes one binding or credential id, with no body and no query.");
  const route = buildActAsManagementPath({ resource: "agent-access", method: "DELETE",
    action: input.action as ActAsManagementAction, id: input.id as string });
  if (!route) return refuse("Use the validated ActAs revocation route.");
  const reply = await input.request(route);
  const receipt = object(reply) ? reply : {};
  const status = typeof receipt.status === "string" && /^[a-z][a-z0-9_-]{0,39}$/.test(receipt.status) ? receipt.status : undefined;
  return { data: { id: input.id as string, revoked: receipt.revoked === true, ...(status === undefined ? {} : { status }) } };
}

const text = (value: unknown): value is string => typeof value === "string" && value.length <= 2048;
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const texts = (value: unknown, max = 500): string[] | undefined =>
  Array.isArray(value) && value.length <= max && value.every(text) ? value : undefined;
const list = <T,>(value: unknown, max: number, map: (entry: Record<string, unknown>) => T | undefined): T[] | undefined => {
  if (!Array.isArray(value) || value.length > max) return undefined;
  const out: T[] = [];
  for (const entry of value) { const mapped = object(entry) ? map(entry) : undefined; if (mapped === undefined) return undefined; out.push(mapped); }
  return out;
};

/**
 * ActAs's dry-run reply for a policy PUT, rebuilt from named fields only: agent and runner names, item paths and
 * titles, permission words and counts. Anything else in the reply, or any field of the wrong type, refuses it.
 */
export function safePolicyPreview(value: unknown): Record<string, unknown> | undefined {
  if (!object(value) || value.dryRun !== true || !object(value.revision) || !object(value.summary)) return undefined;
  const { from, to } = value.revision, summary = value.summary;
  const summaryKeys = ["seatsChanged", "itemsGaining", "itemsLosing", "runnersLosingAccess", "sharedLogins"] as const;
  if (!count(from) || !count(to) || !summaryKeys.every(key => count(summary[key]))) return undefined;
  const seats = list(value.seats, 500, seat => {
    const rules = list(seat.rules, 1000, rule => {
      const gains = texts(rule.gains), loses = texts(rule.loses), gained = texts(rule.actionsGained), lost = texts(rule.actionsLost);
      return text(rule.change) && text(rule.path) && text(rule.scope) && count(rule.items) && gains && loses && gained && lost
        ? { change: rule.change, path: rule.path, scope: rule.scope, items: rule.items, gains, loses, actionsGained: gained, actionsLost: lost }
        : undefined;
    });
    const items = list(seat.items, 1000, item => {
      const gains = texts(item.gains), loses = texts(item.loses);
      return text(item.path) && text(item.title) && gains && loses ? { path: item.path, title: item.title, gains, loses } : undefined;
    });
    return text(seat.agent) && text(seat.status) && count(seat.itemsGaining) && count(seat.itemsLosing) && rules && items
      ? { agent: seat.agent, status: seat.status, rules, itemsGaining: seat.itemsGaining, itemsLosing: seat.itemsLosing, items }
      : undefined;
  });
  const runners = list(value.runners, 2000, runner => {
    const gained = texts(runner.actionsGained), lost = texts(runner.actionsLost);
    return text(runner.agent) && text(runner.runner) && text(runner.change) && gained && lost &&
      count(runner.resourcesGained) && count(runner.resourcesLost)
      ? { agent: runner.agent, runner: runner.runner, change: runner.change, actionsGained: gained, actionsLost: lost,
        resourcesGained: runner.resourcesGained, resourcesLost: runner.resourcesLost }
      : undefined;
  });
  const sharedLogins = list(value.sharedLogins, 1000, login => {
    const agents = texts(login.agents);
    return text(login.title) && agents ? { title: login.title, agents } : undefined;
  });
  const warnings = texts(value.warnings, 5000);
  if (!seats || !runners || !sharedLogins || !warnings) return undefined;
  return { dryRun: true, revision: { from, to },
    summary: Object.fromEntries(summaryKeys.map(key => [key, summary[key]])), warnings, seats, runners, sharedLogins };
}

/**
 * Host-internal refresh of the roster the custody seat already enrolled: the same body, route, receipt checks and
 * saved receipt as its roster PUT, for the current complete native roster. No seat calls this; nothing to refresh
 * until the custody seat's first successful roster PUT.
 */
export async function keepActAsRosterAlive(input: {
  custodyOwner?: string;
  managementOwnerId?: string;
  currentState?: LegacyAccessState;
  activeThreadIds: unknown;
  nativeRosterProofDigest: unknown;
} & RosterWriteHost): Promise<ActAsRosterKeepaliveResult> {
  // Only the named custody owner can enroll the roster.
  if (input.custodyOwner === undefined) return { refreshed: false, reason: "not-owner" };
  if (!input.managementOwnerId || !(input.currentState?.actAsRosterEnrolled || input.currentState?.actAsRosterDigest))
    return { refreshed: false, reason: "not-enrolled" };
  const { activeThreadIds, nativeRosterProofDigest } = currentNativeRoster(input.activeThreadIds, input.nativeRosterProofDigest);
  const currentRoster = nextRosterState(input.currentState.installationId, input.currentState,
    activeThreadIds, nativeRosterProofDigest);
  const body = { schemaVersion: 1, ownerId: input.managementOwnerId, installationId: currentRoster.installationId,
    rosterRevision: currentRoster.rosterRevision, complete: true, activeSeatIds: currentRoster.activeSeatIds };
  const route = buildActAsManagementPath({ resource: "agent-access", method: "PUT", action: "roster", body });
  if (!route) return refuse("Use the validated ActAs enrollment route.");
  const receipt = await writeActAsRoster(route, body, currentRoster, input);
  return { refreshed: true, revision: receipt.revision, expiresAt: receipt.expiresAt };
}
