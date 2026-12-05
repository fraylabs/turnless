import * as Schema from "effect/Schema";
import { ActAsIdentitySendingBodySchema } from "./actasManagementRequestSchema.ts";

const accessTables = ["binding", "resource", "identity-resource", "account", "account-grant", "vault-grant",
  "vault-entry", "session-binding", "source-client", "deletion"] as const;
const plain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null &&
  !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const threadId = (value: unknown): value is string => typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const installationId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const identityId = (value: unknown): value is string => typeof value === "string" && /^agt_[a-f0-9-]{36}$/.test(value);
const safePolicy = (value: unknown): boolean => {
  let nodes = 0;
  const visit = (item: unknown, depth: number): boolean => {
    if (++nodes > 100_000 || depth > 12) return false;
    if (item === null || typeof item === "boolean" || typeof item === "number") return true;
    if (typeof item === "string") return item.length <= 2048;
    if (Array.isArray(item)) return item.length <= 10_000 && item.every(child => visit(child, depth + 1));
    if (!plain(item)) return false;
    return Object.entries(item).every(([key, child]) =>
      !/(?:credential|secret|token|ciphertext|privatekey|password|bearer|handle|mailbox|sessionvalue)/i.test(key) && visit(child, depth + 1));
  };
  try { return visit(value, 0) && JSON.stringify(value).length <= 256 * 1024; } catch { return false; }
};

function isAccessEnrollmentBody(input: { action: unknown; id?: unknown; body?: unknown }): boolean {
  const { action, id, body } = input;
  if (!plain(body)) return false;
  if (action === "roster" && id === undefined && exactKeys(body, ["schemaVersion", "ownerId", "installationId",
    "rosterRevision", "complete", "activeSeatIds"])) {
    const seats = body.activeSeatIds;
    return body.schemaVersion === 1 && typeof body.ownerId === "string" && body.ownerId.length > 0 && body.ownerId.length <= 200 &&
      installationId(body.installationId) && Number.isSafeInteger(body.rosterRevision) && Number(body.rosterRevision) > 0 &&
      body.complete === true && Array.isArray(seats) && seats.length <= 500 && seats.every(threadId) &&
      new Set(seats).size === seats.length && [...seats].sort().every((seat, index) => seat === seats[index]);
  }
  if (action === "bindings" && typeof id === "string" && /^[A-Za-z0-9_-]{16,160}$/.test(id) &&
      exactKeys(body, ["schemaVersion", "ownerId", "installationId", "seatId", "identityId", "rosterRevision", "rosterDigest"])) {
    return body.schemaVersion === 1 && typeof body.ownerId === "string" && body.ownerId.length > 0 && body.ownerId.length <= 200 &&
      installationId(body.installationId) && threadId(body.seatId) && identityId(body.identityId) &&
      Number.isSafeInteger(body.rosterRevision) && Number(body.rosterRevision) > 0 &&
      typeof body.rosterDigest === "string" && /^[a-f0-9]{64}$/.test(body.rosterDigest);
  }
  // dryRun:true asks ActAs to preview the change (same checks, no write); it is the only optional key.
  if (action === "policy" && id === undefined && (exactKeys(body, ["schemaVersion", "expectedRevision", "policy"]) ||
      (exactKeys(body, ["schemaVersion", "expectedRevision", "policy", "dryRun"]) && body.dryRun === true))) {
    const policy = body.policy;
    return body.schemaVersion === 1 && Number.isSafeInteger(body.expectedRevision) && Number(body.expectedRevision) >= 0 &&
      plain(policy) && exactKeys(policy, ["schemaVersion", "ownerId", "revision", "bindings"]) &&
      policy.schemaVersion === 1 && typeof policy.ownerId === "string" && policy.ownerId.length > 0 && policy.ownerId.length <= 200 &&
      Number.isSafeInteger(policy.revision) && Number(policy.revision) >= 0 && Array.isArray(policy.bindings) &&
      policy.bindings.length <= 500 && Number(policy.revision) === Number(body.expectedRevision) + 1 && safePolicy(body);
  }
  return false;
}

const domainName =
  /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$/;

export function isSupportedActAsManagementAction(input: {
  resource: unknown;
  method: unknown;
  id?: unknown;
  action?: unknown;
  body?: unknown;
  query?: unknown;
  resourceId?: unknown;
}): boolean {
  const { resource, method, id, action, body, query, resourceId } = input;
  // Attach one resource to one identity (POST identities/{id}/resources/{resourceId}); nothing else takes a resourceId.
  if (action === "resources" || resourceId !== undefined)
    return action === "resources" && resource === "identities" && method === "POST" && identityId(id) &&
      typeof resourceId === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(resourceId) && body === undefined && query === undefined;
  if (resource === "agent-access") {
    if (method === "PUT") return query === undefined && isAccessEnrollmentBody({ action, id, body });
    // The custody seat's revocations: DELETE one binding (with its bearers) or one credential by id; no body, no query.
    if (method === "DELETE")
      return (action === "bindings" || action === "credentials") && typeof id === "string" &&
        /^[A-Za-z0-9_-]{1,160}$/.test(id) && body === undefined && query === undefined;
    if (method !== "GET" || id !== undefined || body !== undefined || typeof query !== "object" || query === null ||
        Array.isArray(query) || Object.getPrototypeOf(query) !== Object.prototype) return false;
    const q = query as Record<string, unknown>;
    if (typeof q.ownerId !== "string" || q.ownerId.length < 1 || q.ownerId.length > 200) return false;
    if (action === "policy" || action === "comparison") return Object.keys(q).length === 1;
    if (action !== "bindings" && action !== "inventory") return false;
    const expectedKeys = action === "bindings" ? ["ownerId", "offset"] : ["ownerId", "table", "offset"];
    if (Object.keys(q).some((key) => !expectedKeys.includes(key))) return false;
    if (action === "inventory" && !accessTables.includes(String(q.table) as typeof accessTables[number])) return false;
    if (q.offset !== undefined && (typeof q.offset !== "number" || !Number.isSafeInteger(q.offset) || q.offset < 0)) return false;
    return true;
  }
  if (resource === "vault-entries" || action === "accounts") return isActAsInventoryRead(input);
  if (method !== "GET" && method !== "POST" && method !== "PATCH" && method !== "DELETE") return false;
  if (query !== undefined && (method !== "GET" || typeof query !== "object" || query === null || Array.isArray(query) ||
      Object.getPrototypeOf(query) !== Object.prototype || Object.keys(query).length !== 1 ||
      typeof (query as Record<string, unknown>).ownerId !== "string" ||
      ((query as { ownerId: string }).ownerId.length < 1 || (query as { ownerId: string }).ownerId.length > 200))) return false;
  if (resource === "vault-grants")
    return action === undefined && (method === "GET" || method === "POST" || method === "DELETE") &&
      (method === "DELETE") === (typeof id === "string") && (method === "POST") === (body !== undefined);
  if (action === undefined) return true;
  if (action === "email" || action === "revoke")
    return resource === "identities" && method === "POST" && typeof id === "string";
  if (action === "sending") {
    if (resource !== "identities" || typeof id !== "string") return false;
    if (method === "GET") return body === undefined;
    return method === "PATCH" && Schema.is(ActAsIdentitySendingBodySchema)(body) &&
      typeof body === "object" && body !== null && Object.keys(body).length === 1;
  }
  if (
    action !== "verify" ||
    resource !== "domains" ||
    method !== "POST" ||
    typeof id !== "string" ||
    !domainName.test(id)
  )
    return false;
  return (
    typeof body === "object" &&
    body !== null &&
    !Array.isArray(body) &&
    Object.getPrototypeOf(body) === Object.prototype &&
    Object.keys(body).length === 1 &&
    typeof (body as Record<string, unknown>).ownerId === "string" &&
    (body as { ownerId: string }).ownerId.length >= 1 &&
    (body as { ownerId: string }).ownerId.length <= 200
  );
}

/**
 * Read-only 2FA inventory: GET identities/{identityId}/accounts with optional {status}, and GET
 * vault-entries with {ownerId, productId?}. No other method, action, id or query key is accepted.
 */
const accountStatuses = ["active", "pending", "closed", "detected"];
const scopeId = /^[A-Za-z0-9_-]{1,160}$/;
export function isActAsInventoryRead(input: {
  resource: unknown; method: unknown; id?: unknown; action?: unknown; body?: unknown; query?: unknown;
}): boolean {
  const { resource, method, id, action, body, query } = input;
  if (method !== "GET" || body !== undefined) return false;
  if (resource === "identities" && action === "accounts")
    return identityId(id) && (query === undefined ||
      (plain(query) && exactKeys(query, ["status"]) && accountStatuses.includes(String(query.status))));
  if (resource !== "vault-entries" || id !== undefined || action !== undefined || !plain(query)) return false;
  return Object.keys(query).every(key => key === "ownerId" || key === "productId") &&
    typeof query.ownerId === "string" && scopeId.test(query.ownerId) &&
    (query.productId === undefined || (typeof query.productId === "string" && scopeId.test(query.productId)));
}

const text = (value: unknown, max = 2000): string | null => typeof value === "string" && value.length <= max ? value : null;
const word = (value: unknown): string | null => typeof value === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(value) ? value : null;
const vaultFieldNames = new Set(["value", "totp", "title", "url", "signInMethod", "ssoAccountId", "phoneId", "codeDelivery",
  "identifier", "password", "backupCodes"]);

/**
 * The host already projected these rows; rebuild them here from the same fixed field list so nothing else
 * reaches MCP and no listed field is silently lost. Returns undefined for an unexpected shape.
 */
export function safeActAsInventoryResult(kind: "identity-accounts" | "vault-entries", value: unknown): unknown[] | undefined {
  if (!Array.isArray(value) || value.length > 10_000) return undefined;
  return value.flatMap((row): Array<Record<string, unknown>> => {
    if (!plain(row) || text(row.id, 200) === null) return [];
    if (kind === "identity-accounts") return [{
      id: row.id, identityId: text(row.identityId, 200), service: text(row.service, 200),
      serviceVerification: text(row.serviceVerification, 40), username: text(row.username, 320), email: text(row.email, 320),
      status: text(row.status, 40), source: text(row.source, 40), detected: row.detected === true,
      createdAt: text(row.createdAt, 64), closedAt: text(row.closedAt, 64), savedLogin: text(row.savedLogin, 200),
      vaultItem: text(row.vaultItem, 512), vaultRef: text(row.vaultRef, 512), phoneId: text(row.phoneId, 200),
    }];
    if (text(row.path, 512) === null || typeof row.kind !== "string" || !/^[a-z]{1,32}$/.test(row.kind)) return [];
    return [{
      id: row.id, path: row.path, kind: row.kind, productId: text(row.productId, 160), title: text(row.title, 200),
      fieldNames: Array.isArray(row.fieldNames)
        ? row.fieldNames.filter((name): name is string => typeof name === "string" && vaultFieldNames.has(name)) : [],
      hasTotp: row.hasTotp === true, hasPasskey: row.hasPasskey === true,
      backupCodeCount: Number.isSafeInteger(row.backupCodeCount) && Number(row.backupCodeCount) >= 0 ? Number(row.backupCodeCount) : 0,
      signInMethod: word(row.signInMethod), codeDeliveryVia: word(row.codeDeliveryVia),
      totpIssuer: text(row.totpIssuer, 200), totpLabel: text(row.totpLabel, 200),
    }];
  });
}
