// @effect-diagnostics nodeBuiltinImport:off - Pure validation for the Electron custody broker.

export type ActAsConnectionJobRequest = {
  schemaVersion: 1;
  clientId: string;
  jobId: string;
  policyRevision: number;
  actions: string[];
  resourceIds: string[];
  origin: string | null;
  expiresAt: number;
  idempotencyKey: string;
};

export type ActAsConnectionJobCredential = {
  apiUrl: string;
  ownerId: string;
  seatId: string;
  identityId: string | null;
  productId: string | null;
  bindingId: string;
  installationId: string;
  clientId: string;
  jobId: string;
  credentialId: string;
  credential: string;
  policyRevision: number;
  issuedAt: number;
  expiresAt: number;
  actions: string[];
  resourceIds: string[];
  origin: string | null;
  constraints: Record<string, unknown>;
};

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const safeId = (value: unknown): value is string => typeof value === "string" &&
  /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value);
const actionScopes = new Set(["resources:read", "resources:write", "secrets:reveal", "identity:read", "emails:provision", "emails:read"]);
const safeActions = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 &&
  value.length <= actionScopes.size && value.every(item => typeof item === "string" && actionScopes.has(item)) &&
  new Set(value).size === value.length;
const safeResourceId = (value: unknown): value is string => typeof value === "string" &&
  (value === "*" || /^[A-Za-z0-9_-]{1,160}$/.test(value));
const safeResources = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 &&
  value.length <= 256 && value.every(safeResourceId) && new Set(value).size === value.length;
const canonical = (value: readonly string[]) => [...new Set(value)].sort((a, b) => a.localeCompare(b));
const safeOrigin = (value: unknown): value is string | null => {
  if (value === null) return true;
  if (typeof value !== "string") return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.origin === value && !parsed.username && !parsed.password;
  } catch { return false; }
};
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

export function buildActAsConnectionJobRequest(input: {
  clientId: unknown;
  jobId: unknown;
  policyRevision: unknown;
  actions: unknown;
  resourceIds: unknown;
  origin: unknown;
  expiresAt: unknown;
  idempotencyKey: unknown;
  now: number;
}): ActAsConnectionJobRequest {
  if (!safeId(input.clientId) || !safeId(input.jobId) || !Number.isSafeInteger(input.policyRevision) ||
      Number(input.policyRevision) < 0 || !safeActions(input.actions) || !safeResources(input.resourceIds) ||
      !safeOrigin(input.origin) || !Number.isSafeInteger(input.expiresAt) ||
      Number(input.expiresAt) <= input.now || Number(input.expiresAt) > input.now + 15 * 60_000 ||
      typeof input.idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(input.idempotencyKey))
    throw new Error("The ActAs connection-job request is invalid.");
  return {
    schemaVersion: 1,
    clientId: input.clientId,
    jobId: input.jobId,
    policyRevision: Number(input.policyRevision),
    actions: canonical(input.actions),
    resourceIds: canonical(input.resourceIds),
    origin: input.origin,
    expiresAt: Number(input.expiresAt),
    idempotencyKey: input.idempotencyKey,
  };
}

export function parseActAsConnectionJobCredential(input: {
  value: unknown;
  apiUrl: string;
  ownerId: string;
  seatId: string;
  identityId: string | null;
  productId: string | null;
  request: ActAsConnectionJobRequest;
  now: number;
}): ActAsConnectionJobCredential {
  const envelope = object(input.value) && object(input.value.data) ? input.value.data : undefined;
  if (!envelope || envelope.schemaVersion !== 1 || envelope.kind !== "connection-job" ||
      envelope.apiUrl !== input.apiUrl || envelope.ownerId !== input.ownerId || envelope.seatId !== input.seatId ||
      envelope.identityId !== input.identityId || envelope.productId !== input.productId ||
      !safeId(envelope.bindingId) || !safeId(envelope.installationId) || envelope.clientId !== input.request.clientId ||
      envelope.jobId !== input.request.jobId || typeof envelope.credentialId !== "string" ||
      !safeId(envelope.credentialId) || typeof envelope.credential !== "string" || envelope.credential.length < 16 ||
      envelope.credential.length > 8192 || !Number.isSafeInteger(envelope.policyRevision) ||
      envelope.policyRevision !== input.request.policyRevision || !Number.isSafeInteger(envelope.issuedAt) ||
      Number(envelope.issuedAt) > input.now + 30_000 || !Number.isSafeInteger(envelope.expiresAt) ||
      Number(envelope.expiresAt) <= input.now || Number(envelope.expiresAt) > input.request.expiresAt ||
      !safeActions(envelope.actions) || !safeResources(envelope.resourceIds) ||
      !same(canonical(envelope.actions), canonical(input.request.actions)) ||
      !same(canonical(envelope.resourceIds), canonical(input.request.resourceIds)) ||
      envelope.origin !== input.request.origin || !object(envelope.constraints))
    throw new Error("ActAs did not return a matching scoped connection job.");
  return {
    apiUrl: input.apiUrl,
    ownerId: input.ownerId,
    seatId: input.seatId,
    identityId: input.identityId,
    productId: input.productId,
    bindingId: envelope.bindingId,
    installationId: envelope.installationId,
    clientId: input.request.clientId,
    jobId: input.request.jobId,
    credentialId: envelope.credentialId,
    credential: envelope.credential,
    policyRevision: Number(envelope.policyRevision),
    issuedAt: Number(envelope.issuedAt),
    expiresAt: Number(envelope.expiresAt),
    actions: canonical(input.request.actions),
    resourceIds: canonical(input.request.resourceIds),
    origin: input.request.origin,
    constraints: envelope.constraints,
  };
}

export function actAsConnectionJobDenied(status: number, value: unknown): boolean {
  return status === 403 && object(value) && object(value.error) &&
    value.error.code === "agent_connection_denied";
}
