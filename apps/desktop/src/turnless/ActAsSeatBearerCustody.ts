
export type ActAsSeatBearer = {
  apiUrl: string;
  ownerId: string;
  seatId: string;
  token: string;
};

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const refuse = (): never => { throw new Error("The ActAs seat-bearer custody file is invalid."); };
const safeId = (value: unknown): value is string => typeof value === "string" &&
  /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value);

export function parseActAsSeatBearerFile(input: {
  value: unknown;
  managementApiUrl: string;
  managementOwnerId: string | undefined;
  /** The custody map key (or Infra's own seat for a file); the file must name that seat. */
  seatId: string;
}): ActAsSeatBearer {
  const value = input.value;
  if (!object(value) || Object.keys(value).some(key => !["version", "apiUrl", "ownerId", "seatId", "token"].includes(key)) ||
      value.version !== 1 || typeof value.apiUrl !== "string" || typeof value.ownerId !== "string" ||
      value.ownerId !== input.managementOwnerId || typeof value.seatId !== "string" || value.seatId !== input.seatId ||
      typeof value.token !== "string" || value.token.length < 16 || value.token.length > 8192)
    return refuse();
  let apiUrl: URL;
  let managementApiUrl: URL;
  try {
    apiUrl = new URL(value.apiUrl);
    managementApiUrl = new URL(input.managementApiUrl);
  } catch { return refuse(); }
  if (apiUrl.protocol !== "https:" || apiUrl.username || apiUrl.password || apiUrl.search || apiUrl.hash ||
      apiUrl.pathname !== "/" || apiUrl.origin !== managementApiUrl.origin)
    return refuse();
  return { apiUrl: apiUrl.origin, ownerId: value.ownerId, seatId: value.seatId, token: value.token };
}

/** Refuse custody changes unless the caller is the selected custody seat. */
export function requireActAsSeatBearerWriter(threadId: unknown, custodyOwner?: string): asserts custodyOwner is string {
  if (custodyOwner === undefined || threadId !== custodyOwner)
    throw new Error("Only the ActAs custody seat may adopt or rotate the ActAs seat bearer.");
}

export function validateActAsSeatBearerSelf(value: unknown, expected: { ownerId: string; seatId: string }): void {
  const data = object(value) && object(value.data) ? value.data : undefined;
  if (!data || data.schemaVersion !== 1 || data.ownerId !== expected.ownerId || data.seatId !== expected.seatId ||
      !safeId(data.bindingId) || !safeId(data.installationId) || !safeId(data.identityId) ||
      data.status !== "active" ||
      !Number.isSafeInteger(data.policyRevision) || Number(data.policyRevision) < 0 ||
      !Number.isSafeInteger(data.rosterRevision) || Number(data.rosterRevision) < 0 ||
      !object(data.rules) || !Array.isArray(data.rules.vault) || !Array.isArray(data.rules.connections))
    refuse();
}

/** Issued bearers carry their ActAs credential metadata so custody can rotate them before expiry. */
export type ActAsStoredSeatBearer = ActAsSeatBearer & {
  bindingId?: string;
  credentialId?: string;
  issuedAt?: number;
  expiresAt?: number;
};

export type ActAsSeatBearerIssueRequest = {
  ownerId: string;
  installationId: string;
  seatId: string;
  identityId: string;
  policyRevision: number;
  rosterRevision: number;
  expiresAt: number;
  idempotencyKey: string;
};

/** Persisted before the POST so a retry within the ActAs recovery window replays the same request. */
export type ActAsPendingSeatBearerIssue = { bindingId: string; request: ActAsSeatBearerIssueRequest; startedAt: number };

export type ActAsSeatBearerStep = "binding lookup" | "revoke" | "issue" | "self check" | "save";

export class SeatBearerStepFailure extends Error {
  readonly step: ActAsSeatBearerStep;
  readonly reason: string;
  constructor(step: ActAsSeatBearerStep, reason: string) {
    super(`seat bearer failed at ${step} (${reason})`);
    this.step = step;
    this.reason = reason;
  }
}

export const SeatBearerMaxLifetimeMs = 86_400_000;
export const SeatBearerRecoveryMs = 120_000;
export const SeatBearerExpiryMarginMs = 5 * 60_000;
export const SeatBearerRotateLeadMs = 60 * 60_000;
export const SeatBearerRetryMs = 5 * 60_000;
/** Without a known management expiry, step down until ActAs accepts the requested lifetime. */
export const SeatBearerLifetimeStepsMs = [SeatBearerMaxLifetimeMs, 12 * 3_600_000, 6 * 3_600_000, 2 * 3_600_000, 3_600_000];

/** Parse the bearer stored inside encrypted custody (file-adopted or issued). */
export function parseStoredActAsSeatBearer(input: {
  value: unknown;
  managementApiUrl: string;
  managementOwnerId: string | undefined;
  seatId: string;
}): ActAsStoredSeatBearer {
  const value = input.value;
  const issuedKeys = ["bindingId", "credentialId", "issuedAt", "expiresAt"];
  if (!object(value) || Object.keys(value).some(key => !["version", "apiUrl", "ownerId", "seatId", "token", ...issuedKeys].includes(key)))
    return refuse();
  const issued = issuedKeys.some(key => key in value);
  if (issued && (!safeId(value.bindingId) || !safeId(value.credentialId) || !Number.isSafeInteger(value.issuedAt) ||
      !Number.isSafeInteger(value.expiresAt) || Number(value.issuedAt) >= Number(value.expiresAt)))
    return refuse();
  const base = parseActAsSeatBearerFile({ ...input, value: { version: 1, apiUrl: value.apiUrl, ownerId: value.ownerId,
    seatId: value.seatId, token: value.token } });
  return issued ? { ...base, bindingId: value.bindingId as string, credentialId: value.credentialId as string,
    issuedAt: Number(value.issuedAt), expiresAt: Number(value.expiresAt) } : base;
}

export function parsePendingSeatBearerIssue(value: unknown): ActAsPendingSeatBearerIssue | undefined {
  if (!object(value) || !safeId(value.bindingId) || !Number.isSafeInteger(value.startedAt) || !object(value.request)) return undefined;
  const r = value.request;
  if (!safeId(r.ownerId) || !safeId(r.installationId) || !safeId(r.seatId) || !safeId(r.identityId) ||
      !Number.isSafeInteger(r.policyRevision) || !Number.isSafeInteger(r.rosterRevision) || !Number.isSafeInteger(r.expiresAt) ||
      typeof r.idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(r.idempotencyKey))
    return undefined;
  return { bindingId: value.bindingId, startedAt: Number(value.startedAt), request: {
    ownerId: r.ownerId, installationId: r.installationId, seatId: r.seatId, identityId: r.identityId,
    policyRevision: Number(r.policyRevision), rosterRevision: Number(r.rosterRevision), expiresAt: Number(r.expiresAt),
    idempotencyKey: r.idempotencyKey } };
}

/** Requested credential expiry: one day at most, never past the management connection, minus a safety margin. */
export function seatBearerRequestedExpiry(now: number, managementExpiresAt: number | undefined,
  lifetimeMs = SeatBearerMaxLifetimeMs): number {
  return Math.min(now + lifetimeMs, managementExpiresAt ?? Number.POSITIVE_INFINITY) - SeatBearerExpiryMarginMs;
}

/** Only issued bearers rotate; a file-adopted bearer has no credential id or expiry to act on. */
export function seatBearerRotationDelayMs(bearer: ActAsStoredSeatBearer | undefined, now: number): number | undefined {
  if (!bearer?.credentialId || bearer.expiresAt === undefined) return undefined;
  return Math.max(0, bearer.expiresAt - SeatBearerRotateLeadMs - now);
}

/** Resolve the caller seat's active binding from the current ActAs policy. */
export function resolveActAsSeatBinding(policy: unknown, expected: { ownerId: string; seatId: string; bindingId?: string }) {
  const data = object(policy) && object(policy.data) ? policy.data : policy;
  if (!object(data) || data.ownerId !== expected.ownerId || !Number.isSafeInteger(data.revision) || !Array.isArray(data.bindings))
    throw new SeatBearerStepFailure("binding lookup", "ActAs policy unreadable");
  const bindings = data.bindings.filter(object);
  const binding = expected.bindingId === undefined
    ? bindings.find(b => b.seatId === expected.seatId && b.status === "active")
    : bindings.find(b => b.bindingId === expected.bindingId);
  if (!binding) throw new SeatBearerStepFailure("binding lookup", "no active binding for this seat");
  if (binding.seatId !== expected.seatId) throw new SeatBearerStepFailure("binding lookup", "binding belongs to another seat");
  if (binding.status !== "active") throw new SeatBearerStepFailure("binding lookup", "binding is not active");
  if (!safeId(binding.bindingId) || !safeId(binding.installationId) || !safeId(binding.identityId))
    throw new SeatBearerStepFailure("binding lookup", "ActAs policy unreadable");
  return { bindingId: binding.bindingId, installationId: binding.installationId, identityId: binding.identityId,
    policyRevision: Number(data.revision) };
}

/** Accept only the documented envelope for the binding and request that was sent. */
export function parseActAsSeatBearerIssue(value: unknown, expected: { apiUrl: string; bindingId: string;
  request: ActAsSeatBearerIssueRequest }): ActAsStoredSeatBearer & Required<Pick<ActAsStoredSeatBearer, "bindingId" | "credentialId" | "issuedAt" | "expiresAt">> {
  const data = object(value) && object(value.data) ? value.data : undefined;
  const r = expected.request;
  let apiOrigin: string | undefined;
  try { apiOrigin = typeof data?.apiUrl === "string" ? new URL(data.apiUrl).origin : undefined; } catch { apiOrigin = undefined; }
  if (!data || data.schemaVersion !== 1 || data.kind !== "seat" || apiOrigin !== new URL(expected.apiUrl).origin ||
      data.ownerId !== r.ownerId || data.installationId !== r.installationId || data.seatId !== r.seatId ||
      data.identityId !== r.identityId || data.bindingId !== expected.bindingId || !safeId(data.credentialId) ||
      !Number.isSafeInteger(data.issuedAt) || data.expiresAt !== r.expiresAt || Number(data.issuedAt) >= r.expiresAt ||
      typeof data.credential !== "string" || data.credential.length < 16 || data.credential.length > 8192)
    throw new SeatBearerStepFailure("issue", "ActAs returned an invalid credential envelope");
  return { apiUrl: apiOrigin, ownerId: r.ownerId, seatId: r.seatId, token: data.credential, bindingId: expected.bindingId,
    credentialId: data.credentialId, issuedAt: Number(data.issuedAt), expiresAt: r.expiresAt };
}

export type SeatBearerHttpResult = { status: number; value: unknown };

export type SeatBearerIssueDeps = {
  now: () => number;
  randomKey: () => string;
  apiUrl: string;
  ownerId: string;
  seatId: string;
  managementExpiresAt: number | undefined;
  rosterRevision: number | undefined;
  current: ActAsStoredSeatBearer | undefined;
  pending: ActAsPendingSeatBearerIssue | undefined;
  readPolicy: () => Promise<unknown>;
  postCredential: (bindingId: string, request: ActAsSeatBearerIssueRequest) => Promise<SeatBearerHttpResult>;
  revokeCredential: (credentialId: string) => Promise<SeatBearerHttpResult>;
  persistPending: (pending: ActAsPendingSeatBearerIssue | undefined) => Promise<void>;
  verifySelf: (bearer: ActAsStoredSeatBearer) => Promise<void>;
  persistBearer: (bearer: ActAsStoredSeatBearer) => Promise<void>;
};

const errorCode = (value: unknown) =>
  object(value) && object(value.error) && typeof value.error.code === "string" ? value.error.code : undefined;
const httpReason = (result: SeatBearerHttpResult) => {
  const code = errorCode(result.value);
  return "ActAs " + result.status + (code ? " " + code : "");
};

/**
 * Issue (or rotate) the caller seat's bearer with the management connection. Revoke-then-issue
 * for a known credential; replay the persisted key and request after an interrupted POST;
 * recover a 409 by re-reading policy once.
 */
export async function issueActAsSeatBearer(deps: SeatBearerIssueDeps, input: { bindingId?: string }) {
  const post = async (pending: ActAsPendingSeatBearerIssue): Promise<SeatBearerHttpResult> => {
    // A transport failure replays the same key and request, which ActAs answers idempotently.
    for (let attempt = 0; ; attempt++) {
      try { return await deps.postCredential(pending.bindingId, pending.request); }
      catch {
        if (attempt >= 2 || deps.now() - pending.startedAt >= SeatBearerRecoveryMs)
          throw new SeatBearerStepFailure("issue", "ActAs unreachable");
      }
    }
  };
  const revoke = async (credentialId: string) => {
    let result: SeatBearerHttpResult;
    try { result = await deps.revokeCredential(credentialId); }
    catch { throw new SeatBearerStepFailure("revoke", "ActAs unreachable"); }
    // 401 agent_credential_unavailable means ActAs no longer knows a live credential with this id.
    if (result.status >= 300 && !(result.status === 401 && errorCode(result.value) === "agent_credential_unavailable"))
      throw new SeatBearerStepFailure("revoke", httpReason(result));
  };
  const finish = async (pending: ActAsPendingSeatBearerIssue, result: SeatBearerHttpResult) => {
    let bearer: ReturnType<typeof parseActAsSeatBearerIssue>;
    try { bearer = parseActAsSeatBearerIssue(result.value, { apiUrl: deps.apiUrl, bindingId: pending.bindingId, request: pending.request }); }
    catch (error) {
      // A minted but unusable credential would block the binding until expiry; revoke it.
      const minted = object(result.value) && object(result.value.data) ? result.value.data.credentialId : undefined;
      if (safeId(minted)) await deps.revokeCredential(minted).catch(() => undefined);
      await deps.persistPending(undefined).catch(() => undefined);
      throw error;
    }
    try { await deps.verifySelf(bearer); }
    catch {
      await deps.revokeCredential(bearer.credentialId).catch(() => undefined);
      await deps.persistPending(undefined).catch(() => undefined);
      throw new SeatBearerStepFailure("self check", "the issued bearer was not accepted");
    }
    try { await deps.persistBearer(bearer); }
    catch { throw new SeatBearerStepFailure("save", "encrypted custody write failed"); }
    return bearer;
  };

  // An interrupted issue inside the recovery window is replayed exactly, never re-keyed.
  if (deps.pending && deps.now() - deps.pending.startedAt < SeatBearerRecoveryMs &&
      (input.bindingId === undefined || input.bindingId === deps.pending.bindingId)) {
    const result = await post(deps.pending);
    if (result.status === 200 || result.status === 201) return finish(deps.pending, result);
  }
  if (deps.pending) await deps.persistPending(undefined);

  if (deps.rosterRevision === undefined)
    throw new SeatBearerStepFailure("binding lookup", "Turnless has not synced the ActAs roster");
  const lookup = async () => {
    let policy: unknown;
    try { policy = await deps.readPolicy(); }
    catch { throw new SeatBearerStepFailure("binding lookup", "ActAs policy unreadable"); }
    return resolveActAsSeatBinding(policy, { ownerId: deps.ownerId, seatId: deps.seatId,
      ...(input.bindingId === undefined ? {} : { bindingId: input.bindingId }) });
  };
  let binding = await lookup();
  // ActAs allows one live bearer per binding: revoke the known one, then issue.
  if (deps.current?.credentialId) await revoke(deps.current.credentialId);

  let recovered = false;
  const steps = deps.managementExpiresAt === undefined ? SeatBearerLifetimeStepsMs : [SeatBearerMaxLifetimeMs];
  for (let step = 0; step < steps.length;) {
    const now = deps.now();
    const expiresAt = seatBearerRequestedExpiry(now, deps.managementExpiresAt, steps[step]);
    if (expiresAt <= now) throw new SeatBearerStepFailure("issue", "the management connection expires too soon; import it again");
    const pending: ActAsPendingSeatBearerIssue = { bindingId: binding.bindingId, startedAt: now, request: {
      ownerId: deps.ownerId, installationId: binding.installationId, seatId: deps.seatId, identityId: binding.identityId,
      policyRevision: binding.policyRevision, rosterRevision: deps.rosterRevision, expiresAt, idempotencyKey: deps.randomKey() } };
    await deps.persistPending(pending);
    const result = await post(pending);
    if (result.status === 200 || result.status === 201) return finish(pending, result);
    await deps.persistPending(undefined);
    const code = errorCode(result.value);
    if (result.status === 422 && code === "invalid_agent_expiry" && step + 1 < steps.length) { step++; continue; }
    if (result.status === 409 && code === "agent_issuance_uncertain" && !recovered) {
      // One recovery: policy may have moved between the read and the issue, so re-read and retry.
      recovered = true;
      binding = await lookup();
      continue;
    }
    if (result.status === 409 && code === "agent_issuance_uncertain")
      throw new SeatBearerStepFailure("issue", "ActAs 409 agent_issuance_uncertain after a policy re-read; ActAs holds this binding under another management connection, roster or policy revision, or with a live bearer");
    throw new SeatBearerStepFailure("issue", httpReason(result));
  }
  throw new SeatBearerStepFailure("issue", "ActAs refused every requested lifetime");
}
