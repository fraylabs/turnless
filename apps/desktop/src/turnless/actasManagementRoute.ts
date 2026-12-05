export function actasManagementRoute(input: {
  resource: unknown;
  method: unknown;
  id: unknown;
  action: unknown;
}): string | undefined {
  const { resource, method, id, action } = input;
  const hostname = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$/;
  if (!(resource === "identities" || resource === "clients" || resource === "domains" || resource === "handoffs") ||
    !(method === "GET" || method === "POST" || method === "PATCH" || method === "DELETE") ||
    (id !== undefined && (typeof id !== "string" || !(resource === "domains" ? hostname.test(id) : /^[A-Za-z0-9_-]{1,160}$/.test(id))))) return undefined;
  if (action !== undefined && !(
    (action === "email" && resource === "identities" && method === "POST" && typeof id === "string") ||
    (action === "verify" && resource === "domains" && method === "POST" && typeof id === "string") ||
    (action === "sending" && resource === "identities" && (method === "GET" || method === "PATCH") && typeof id === "string") ||
    (action === "revoke" && resource === "identities" && method === "POST" && typeof id === "string")
  ))
    return undefined;
  return "/" + resource + (id === undefined ? "" : "/" + encodeURIComponent(id as string)) +
    (action === "email" ? "/email" : action === "verify" ? "/verify" : action === "sending" ? "/sending" : action === "revoke" ? "/revoke" : "");
}

const grantActions = ["read", "write", "reveal", "run", "totp:code", "session:use"];
const grantBodyKeys = ["ownerId", "productId", "path", "principalKind", "principalId", "action", "actions", "folder"];
const plain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const managementIdPattern = /^[A-Za-z0-9_-]{1,160}$/;

/** ActAs vault grants: list (GET ?ownerId), grant (POST body) or revoke (DELETE id). Values never pass. */
export function actasVaultGrantsRoute(input: {
  method: unknown;
  id: unknown;
  action: unknown;
  query: unknown;
  body: unknown;
}): string | undefined {
  const { method, id, action, query, body } = input;
  if (action !== undefined) return undefined;
  if (method === "GET") {
    if (id !== undefined || body !== undefined || !plain(query) || Object.keys(query).length !== 1 ||
      typeof query.ownerId !== "string" || !managementIdPattern.test(query.ownerId)) return undefined;
    return "/vault/grants?ownerId=" + encodeURIComponent(query.ownerId);
  }
  if (method === "DELETE") {
    if (typeof id !== "string" || !managementIdPattern.test(id) || query !== undefined || body !== undefined) return undefined;
    return "/vault/grants/" + encodeURIComponent(id);
  }
  if (method !== "POST" || id !== undefined || query !== undefined || !plain(body) ||
    Object.keys(body).some(key => !grantBodyKeys.includes(key))) return undefined;
  const actions = body.actions ?? [body.action];
  if ((body.action !== undefined) === (body.actions !== undefined) || !Array.isArray(actions) ||
    actions.length < 1 || actions.some(entry => typeof entry !== "string" || !grantActions.includes(entry)) ||
    typeof body.ownerId !== "string" || !managementIdPattern.test(body.ownerId) ||
    !(body.productId === null || (typeof body.productId === "string" && managementIdPattern.test(body.productId))) ||
    typeof body.path !== "string" || !body.path.startsWith("/") || body.path.length > 1000 ||
    (body.principalKind !== "identity" && body.principalKind !== "client") ||
    typeof body.principalId !== "string" || !managementIdPattern.test(body.principalId) ||
    (body.folder !== undefined && typeof body.folder !== "boolean")) return undefined;
  return "/vault/grants";
}

const grantFields = new Set(["id", "ids", "path", "action", "principalKind", "principalId", "principal_kind", "principal_id",
  "folder", "owner_id", "product_id", "created_at", "revoked_at", "revoked", "grantor_name"]);
/** Grant listings and receipts carry no secret values; keep only the known grant fields. */
export function safeVaultGrants(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(safeVaultGrants);
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return value.length <= 2000 ? value : undefined;
  if (!plain(value)) return undefined;
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value))
    if (grantFields.has(key)) { const safe = safeVaultGrants(child); if (safe !== undefined) result[key] = safe; }
  return result;
}
