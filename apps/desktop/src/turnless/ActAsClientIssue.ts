type PlainObject = Record<string, unknown>;
const object = (value: unknown): value is PlainObject => typeof value === "object" && value !== null &&
  !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const clientId = /^[A-Za-z0-9_-]{1,160}$/;
const productId = /^[A-Za-z0-9_-]{1,160}$/;
const productVaultPrefix = (value: unknown): value is string => typeof value === "string" &&
  /^\/[A-Za-z0-9_-]{1,160}\/$/.test(value);
const vaultPath = (value: unknown): value is string => typeof value === "string" && value.startsWith("/") &&
  value.length <= 1000 && !value.includes("\\") && !value.includes("\0") && !value.endsWith("/") &&
  value.split("/").every((part, index) => (index === 0 ? part === "" : part !== "" && part !== "." && part !== ".."));

/** Split the host-only vault destination from the narrow identity-client issue request. */
export function prepareClientIssueIntoVault(value: unknown): {
  readonly request: PlainObject;
  readonly ownerId: string;
  readonly productId: string | null;
  readonly scopes: string[];
  readonly path: string;
} | undefined {
  if (!object(value) || Object.keys(value).some(key => ![
    "name", "ownerId", "productId", "vaultPrefix", "identityId", "scopes", "resourceIds", "identityFields", "vaultPath",
  ].includes(key))) return undefined;
  const { vaultPath: destination, ...request } = value;
  const { vaultPrefix: explicitVaultPrefix, ...clientRequest } = request;
  const prefix = value.productId === null
    ? explicitVaultPrefix
    : typeof value.productId === "string" && productId.test(value.productId) ? `/${value.productId}/` : undefined;
  if (typeof value.name !== "string" || value.name.trim() !== value.name || value.name.length < 1 || value.name.length > 160 ||
      typeof value.ownerId !== "string" || !clientId.test(value.ownerId) ||
      (value.productId !== null && (typeof value.productId !== "string" || !productId.test(value.productId))) ||
      (value.productId === null ? !productVaultPrefix(explicitVaultPrefix) : explicitVaultPrefix !== undefined) ||
      (value.identityId !== undefined && (typeof value.identityId !== "string" || !clientId.test(value.identityId))) ||
      !Array.isArray(value.scopes) || value.scopes.length < 1 || value.scopes.length > 32 ||
      !value.scopes.every(scope => typeof scope === "string" && /^[a-z][a-z0-9:_-]{0,63}$/.test(scope)) ||
      !Array.isArray(value.resourceIds) || value.resourceIds.length < 1 || value.resourceIds.length > 128 ||
      !value.resourceIds.every(id => typeof id === "string" && (id === "*" || clientId.test(id))) ||
      !Array.isArray(value.identityFields) || value.identityFields.length > 32 ||
      !value.identityFields.every(field => typeof field === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(field)) ||
      !vaultPath(destination) || typeof prefix !== "string" || !destination.startsWith(prefix)) return undefined;
  return { request: clientRequest, ownerId: value.ownerId, productId: value.productId, scopes: [...value.scopes], path: destination };
}

/** Parse the one-time token strictly in custody and construct a value-free MCP result. */
export function issuedClientForVault(value: unknown, destination: string, expectedScopes: readonly string[]): {
  readonly token: string;
  readonly id: string;
  readonly scopes: string[];
  readonly path: string;
} | undefined {
  if (!object(value) || typeof value.token !== "string" || value.token.length < 1 || value.token.length > 16_384 ||
      !object(value.client) || typeof value.client.id !== "string" || !clientId.test(value.client.id) ||
      !Array.isArray(value.client.scopes) || !value.client.scopes.every(scope => typeof scope === "string") ||
      value.client.scopes.length !== expectedScopes.length) return undefined;
  const returnedScopes = [...value.client.scopes].sort();
  const requestedScopes = [...expectedScopes].sort();
  if (returnedScopes.some((scope, index) => scope !== requestedScopes[index])) return undefined;
  return { token: value.token, id: value.client.id, scopes: [...value.client.scopes], path: destination };
}

export function clientIssueVaultReceipt(value: { id: string; scopes: string[]; path: string }) {
  return { id: value.id, scopes: value.scopes, path: value.path };
}

export async function issueClientIntoVault(input: {
  readonly body: unknown;
  readonly listPath: (ownerId: string, path: string) => Promise<readonly unknown[]>;
  readonly issue: (body: PlainObject) => Promise<unknown>;
  readonly store: (ownerId: string, path: string, token: string) => Promise<void>;
  readonly revoke: (id: string) => Promise<void>;
}): Promise<{ id: string; scopes: string[]; path: string }> {
  const prepared = prepareClientIssueIntoVault(input.body);
  if (!prepared) throw new Error("Use a valid identity client request (name, ownerId, productId, optional identityId, scopes, resourceIds, identityFields: []) and a vaultPath under /<productId>/; when productId is null, also send vaultPrefix like \"/turnless/\" and put vaultPath under it.");
  const entries = await input.listPath(prepared.ownerId, prepared.path);
  if (entries.some(entry => object(entry) && entry.path === prepared.path))
    throw new Error("The requested client token vault path is already occupied.");
  const issued = issuedClientForVault(await input.issue(prepared.request), prepared.path, prepared.scopes);
  if (!issued) throw new Error("ActAs returned an invalid issued client; its token was not stored.");
  try { await input.store(prepared.ownerId, prepared.path, issued.token); }
  catch {
    let revoked = false;
    try { await input.revoke(issued.id); revoked = true; } catch { /* report the uncertain client ID below */ }
    throw new Error(revoked
      ? "ActAs issued the client but token storage failed; the issued client was revoked."
      : "ActAs issued the client but token storage and client revocation could not be confirmed. Reconcile before retrying.");
  }
  return clientIssueVaultReceipt(issued);
}
