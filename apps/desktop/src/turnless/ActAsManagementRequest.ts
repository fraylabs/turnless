export type ActAsManagementResource = "identities" | "clients" | "domains" | "handoffs" | "agent-access";
export type ActAsManagementMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type ActAsManagementAction = "email" | "verify" | "sending" | "policy" | "comparison" | "bindings" | "inventory" | "roster" | "credentials";

export type ActAsManagementQuery = { ownerId: string; table?: string; offset?: number };
const accessInventoryTables = ["binding", "resource", "identity-resource", "account", "account-grant",
  "vault-grant", "vault-entry", "session-binding", "source-client", "deletion"] as const;

export function isActAsAccessReadQuery(action: ActAsManagementAction | undefined, query: ActAsManagementQuery | undefined): boolean {
  if (!query || typeof query.ownerId !== "string" || query.ownerId.length < 1 || query.ownerId.length > 200 ||
      Object.getPrototypeOf(query) !== Object.prototype) return false;
  const keys = Object.keys(query);
  if (query.offset !== undefined && (!Number.isSafeInteger(query.offset) || query.offset < 0)) return false;
  if (action === "policy" || action === "comparison") return keys.length === 1 && query.table === undefined && query.offset === undefined;
  if (action === "bindings") return keys.every(key => key === "ownerId" || key === "offset") && query.table === undefined;
  if (action === "inventory") return keys.every(key => key === "ownerId" || key === "table" || key === "offset") &&
    typeof query.table === "string" && accessInventoryTables.includes(query.table as typeof accessInventoryTables[number]);
  return false;
}

const plain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null &&
  !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const threadId = (value: unknown): value is string => typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const installationId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const identityId = (value: unknown): value is string => typeof value === "string" && /^agt_[a-f0-9-]{36}$/.test(value);
const privateFieldName = /(?:credential|secret|token|ciphertext|privatekey|password|bearer|handle|mailbox|sessionvalue)/i;

function isSafeAccessPolicyMetadata(value: unknown): boolean {
  let nodes = 0;
  const visit = (item: unknown, depth: number): boolean => {
    if (++nodes > 100_000 || depth > 12) return false;
    if (item === null || typeof item === "boolean" || typeof item === "number") return true;
    if (typeof item === "string") return item.length <= 2048;
    if (Array.isArray(item)) return item.length <= 10_000 && item.every(child => visit(child, depth + 1));
    if (!plain(item)) return false;
    return Object.entries(item).every(([key, child]) => !privateFieldName.test(key) && visit(child, depth + 1));
  };
  try { return visit(value, 0) && JSON.stringify(value).length <= 256 * 1024; } catch { return false; }
}

/** Exact non-secret write shapes for the small native seat-enrollment surface. */
export function isActAsAccessEnrollmentBody(input: {
  action: ActAsManagementAction | undefined;
  id?: string;
  body: unknown;
}): boolean {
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
    if (body.schemaVersion !== 1 || !Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0 ||
        !plain(policy) || !exactKeys(policy, ["schemaVersion", "ownerId", "revision", "bindings"]) ||
        policy.schemaVersion !== 1 || typeof policy.ownerId !== "string" || policy.ownerId.length < 1 || policy.ownerId.length > 200 ||
        !Number.isSafeInteger(policy.revision) || Number(policy.revision) < 0 || !Array.isArray(policy.bindings) ||
        policy.bindings.length > 500 || !isSafeAccessPolicyMetadata(body)) return false;
    return Number(policy.revision) === Number(body.expectedRevision) + 1;
  }
  return false;
}

const managementId = /^[A-Za-z0-9_-]{1,160}$/;

/** The two custody-owner-only revocation routes: one id, no body, no query. */
export function isActAsAccessRevocation(input: {
  resource: unknown; method: unknown; action: unknown; id: unknown; body?: unknown; query?: unknown;
}): boolean {
  return input.resource === "agent-access" && input.method === "DELETE" &&
    (input.action === "bindings" || input.action === "credentials") && typeof input.id === "string" &&
    managementId.test(input.id) && input.body === undefined && input.query === undefined;
}

const domainName = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$/;

/** Build a route only from fixed resource/method/action allowlists and bounded GET query shapes. */
export function buildActAsManagementPath(input: {
  resource: ActAsManagementResource;
  method: ActAsManagementMethod;
  id?: string;
  action?: ActAsManagementAction;
  query?: ActAsManagementQuery;
  body?: unknown;
}): string | undefined {
  const { resource, method, id, action, query, body } = input;
  if (resource === "agent-access") {
    if (method === "GET") {
      if (id !== undefined || body !== undefined || !isActAsAccessReadQuery(action, query)) return undefined;
      const accessQuery = query!;
      const parameters = new URLSearchParams({ ownerId: accessQuery.ownerId });
      if (action === "inventory") parameters.set("table", accessQuery.table!);
      if (accessQuery.offset !== undefined) parameters.set("offset", String(accessQuery.offset));
      return "/agent-access/" + action + "?" + parameters.toString();
    }
    // Revocation: DELETE one binding (and its bearers) or one credential, by id, with no body and no query.
    if (method === "DELETE") {
      if ((action !== "bindings" && action !== "credentials") || typeof id !== "string" || !managementId.test(id) ||
          query !== undefined || body !== undefined) return undefined;
      return "/agent-access/" + action + "/" + encodeURIComponent(id);
    }
    if (method !== "PUT" || query !== undefined || !isActAsAccessEnrollmentBody({ action,
      ...(id === undefined ? {} : { id }), body })) return undefined;
    if (action === "roster") return "/agent-access/roster";
    if (action === "bindings") return "/agent-access/bindings/" + encodeURIComponent(id!);
    if (action === "policy") return "/agent-access/policy";
    return undefined;
  }
  if (method === "PUT") return undefined;
  if (id !== undefined && !(resource === "domains" ? domainName.test(id) : managementId.test(id))) return undefined;
  if (action !== undefined && !(
    (action === "email" && resource === "identities" && method === "POST" && id !== undefined) ||
    (action === "verify" && resource === "domains" && method === "POST" && id !== undefined) ||
    (action === "sending" && resource === "identities" && (method === "GET" || method === "PATCH") && id !== undefined)
  )) return undefined;
  if (query !== undefined && (method !== "GET" || typeof query !== "object" || query === null ||
      Object.getPrototypeOf(query) !== Object.prototype || Object.keys(query).length !== 1 ||
      typeof query.ownerId !== "string" || query.ownerId.length < 1 || query.ownerId.length > 200)) return undefined;
  const path = "/" + resource + (id === undefined ? "" : "/" + encodeURIComponent(id)) +
    (action === "email" ? "/email" : action === "verify" ? "/verify" : action === "sending" ? "/sending" : "");
  return query === undefined ? path : path + "?ownerId=" + encodeURIComponent(query.ownerId);
}

/** Build a management route after the host has validated the operation kind. */
export function buildActAsCustodyManagementPath(input: {
  resource: ActAsManagementResource;
  method: ActAsManagementMethod;
  id?: string;
  action?: ActAsManagementAction;
  query?: ActAsManagementQuery;
  body?: unknown;
  domainVerifyAction: boolean;
  accessReadAction: boolean;
  accessEnrollmentAction?: boolean;
  accessRevocationAction?: boolean;
}): string | undefined {
  const action = input.domainVerifyAction ? "verify"
    : input.accessReadAction && (input.action === "policy" || input.action === "comparison" ||
      input.action === "bindings" || input.action === "inventory") ? input.action
      : input.accessEnrollmentAction && (input.action === "roster" || input.action === "bindings" || input.action === "policy")
        ? input.action
        : input.accessRevocationAction && (input.action === "bindings" || input.action === "credentials") ? input.action
          : undefined;
  return buildActAsManagementPath({
    resource: input.resource,
    method: input.method,
    ...(input.id === undefined ? {} : { id: input.id }),
    ...(action === undefined ? {} : { action }),
    ...(input.query === undefined ? {} : { query: input.query }),
    ...(input.body === undefined ? {} : { body: input.body }),
  });
}

/** Keep the deployed, non-secret comparison projection bounded before it crosses MCP. */
export function safeActAsAccessResult(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const root = value as Record<string, unknown>;
  const policyShape = Number.isSafeInteger(root.revision) && Array.isArray(root.bindings);
  if (root.schemaVersion !== 1 || (root.guardVersion !== "agent-access-v1" && !root.policy && !policyShape) ||
      (root.ownerId !== undefined && typeof root.ownerId !== "string")) return undefined;
  const forbidden = /(?:credential|secret|token|ciphertext|privatekey|password|accountlabel|accountname|email|mailbox|sessionvalue|bearer|handle)/i;
  let nodes = 0;
  const visit = (item: unknown, depth: number): unknown => {
    if (++nodes > 100_000 || depth > 12) throw new Error("comparison projection too large");
    if (item === null || typeof item === "boolean" || typeof item === "number") return item;
    if (typeof item === "string") {
      if (item.length > 2048) throw new Error("comparison string too large");
      return item;
    }
    if (Array.isArray(item)) {
      if (item.length > 10_000) throw new Error("comparison array too large");
      return item.map(value => visit(value, depth + 1));
    }
    if (typeof item !== "object") throw new Error("invalid comparison value");
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(item)) {
      if (forbidden.test(key)) throw new Error("sensitive comparison field");
      result[key] = visit(child, depth + 1);
    }
    return result;
  };
  try {
    const sanitized = visit(root, 0);
    if (JSON.stringify(sanitized).length > 512 * 1024) return undefined;
    return sanitized;
  } catch { return undefined; }
}

/** The only supported mutation body for an identity's sending policy. */
export function isIdentitySendingBody(value: unknown): value is { canSend: boolean } {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === 1 &&
    typeof (value as Record<string, unknown>).canSend === "boolean";
}

export function isDomainVerifyBody(value: unknown): value is { ownerId: string } {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === 1 &&
    typeof (value as Record<string, unknown>).ownerId === "string" &&
    (value as { ownerId: string }).ownerId.length >= 1 && (value as { ownerId: string }).ownerId.length <= 200;
}

/**
 * Read-only 2FA inventory. ActAs routes: GET /identities/{identityId}/accounts[?status=] and
 * GET /vault/entries?ownerId[&productId]. Only these exact shapes build a route.
 */
export const identityAccountStatuses = ["active", "pending", "closed", "detected"] as const;
const inventoryScopeId = /^[A-Za-z0-9_-]{1,160}$/;

export type ActAsInventoryRead =
  | { kind: "identity-accounts"; route: string }
  | { kind: "vault-entries"; route: string; productId: string | null };

export function buildActAsInventoryReadPath(input: {
  resource: unknown; method: unknown; id?: unknown; action?: unknown; query?: unknown; body?: unknown;
}): ActAsInventoryRead | undefined {
  const { resource, method, id, action, query, body } = input;
  if (method !== "GET" || body !== undefined) return undefined;
  if (resource === "identities" && action === "accounts") {
    if (!identityId(id)) return undefined;
    const route = "/identities/" + encodeURIComponent(id) + "/accounts";
    if (query === undefined) return { kind: "identity-accounts", route };
    if (!plain(query) || !exactKeys(query, ["status"]) ||
        !identityAccountStatuses.includes(query.status as typeof identityAccountStatuses[number])) return undefined;
    return { kind: "identity-accounts", route: route + "?status=" + String(query.status) };
  }
  if (resource === "vault-entries" && id === undefined && action === undefined && plain(query)) {
    if (Object.keys(query).some(key => key !== "ownerId" && key !== "productId") ||
        typeof query.ownerId !== "string" || !inventoryScopeId.test(query.ownerId) ||
        (query.productId !== undefined && (typeof query.productId !== "string" || !inventoryScopeId.test(query.productId))))
      return undefined;
    const parameters = new URLSearchParams({ ownerId: query.ownerId });
    if (typeof query.productId === "string") parameters.set("productId", query.productId);
    return { kind: "vault-entries", route: "/vault/entries?" + parameters.toString(),
      productId: typeof query.productId === "string" ? query.productId : null };
  }
  return undefined;
}

const text = (value: unknown, max = 2000): string | null => typeof value === "string" && value.length <= max ? value : null;
const filled = (value: unknown): boolean => typeof value === "string" && value.length > 0;
/** A short lowercase word such as `password`, `sso`, `totp` or `sms`; anything else is dropped. */
const word = (value: unknown): string | null => typeof value === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(value) ? value : null;

/** Account registry rows, rebuilt field by field. Grants, closure checklists and phone numbers are dropped. */
export function safeIdentityAccounts(value: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(value) || value.length > 10_000) return undefined;
  return value.flatMap(row => {
    if (!plain(row) || text(row.id, 200) === null) return [];
    return [{
      id: row.id, identityId: text(row.identityId, 200), service: text(row.service, 200),
      serviceVerification: text(row.serviceVerification, 40), username: text(row.username, 320), email: text(row.email, 320),
      status: text(row.status, 40), source: text(row.source, 40), detected: row.detected === true,
      createdAt: text(row.createdAt, 64), closedAt: text(row.closedAt, 64),
      savedLogin: text(row.savedLogin, 200), vaultItem: text(row.vaultItem, 512), vaultRef: text(row.vaultRef, 512),
      phoneId: plain(row.phone) ? text(row.phone.id, 200) : null,
    }];
  });
}

/**
 * Vault entry metadata only. Field names, flags and the backup-code count come from ActAs's value-free listing;
 * nothing is decrypted, and no value, seed, URI or code is copied.
 */
export function safeVaultEntryMetadata(value: unknown, productId: string | null): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(value) || value.length > 10_000) return undefined;
  return value.flatMap(row => {
    if (!plain(row) || text(row.id, 200) === null || text(row.path, 512) === null ||
        typeof row.kind !== "string" || !/^[a-z]{1,32}$/.test(row.kind)) return [];
    const login = row.kind === "login" && plain(row.login) ? row.login : undefined;
    const backupCodeCount = login && Number.isSafeInteger(login.backupCodes) && Number(login.backupCodes) >= 0
      ? Number(login.backupCodes) : 0;
    const delivery = login && plain(login.codeDelivery) ? login.codeDelivery : undefined;
    const fieldNames = row.kind === "secret" ? ["value"] : row.kind === "totp" ? ["totp"] : login ? [
      ...(filled(login.title) ? ["title"] : []), ...(filled(login.url) ? ["url"] : []),
      ...(filled(login.signInMethod) ? ["signInMethod"] : []), ...(filled(login.ssoAccountId) ? ["ssoAccountId"] : []),
      ...(filled(login.phoneId) ? ["phoneId"] : []),
      ...(delivery && filled(delivery.via) && delivery.via !== "none" ? ["codeDelivery"] : []),
      ...(filled(login.identifier) ? ["identifier"] : []), ...(login.hasStoredPassword === true ? ["password"] : []),
      ...(login.hasTotp === true ? ["totp"] : []), ...(backupCodeCount > 0 ? ["backupCodes"] : []),
    ] : [];
    return [{
      id: row.id, path: row.path, kind: row.kind, productId, title: login ? text(login.title, 200) : null, fieldNames,
      hasTotp: row.kind === "totp" || login?.hasTotp === true, hasPasskey: login?.has_passkey === true, backupCodeCount,
      signInMethod: login ? word(login.signInMethod) : null, codeDeliveryVia: delivery ? word(delivery.via) : null,
      totpIssuer: row.kind === "totp" ? text(row.issuer, 200) : null,
      totpLabel: row.kind === "totp" ? text(row.label, 200) : null,
    }];
  });
}
