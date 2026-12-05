import { expect, it } from "@effect/vitest";
import { clientIssueVaultReceipt, issuedClientForVault, issueClientIntoVault, prepareClientIssueIntoVault } from "./ActAsClientIssue.ts";

const request = {
  name: "Acme sender",
  ownerId: "owner-123",
  productId: "acme",
  identityId: "agt_f000000b-0000-4000-9000-00000000000b",
  scopes: ["emails:send"],
  resourceIds: ["eml_00000000000000000000000000000001"],
  identityFields: [],
  vaultPath: "/acme/actas/SEND_KEY",
};

it("splits a product-scoped vault destination from an identity-client request", () => {
  expect(prepareClientIssueIntoVault(request)).toEqual({
    request: {
      name: request.name, ownerId: request.ownerId, productId: request.productId, identityId: request.identityId,
      scopes: request.scopes, resourceIds: request.resourceIds, identityFields: [],
    },
    ownerId: request.ownerId, productId: request.productId, scopes: request.scopes, path: request.vaultPath,
  });
});

it("supports a null-product identity only with an explicit narrow vault prefix", () => {
  const nullProductRequest = { ...request, productId: null, vaultPrefix: "/acme/" };
  expect(prepareClientIssueIntoVault(nullProductRequest)).toEqual({
    request: {
      name: request.name, ownerId: request.ownerId, productId: null, identityId: request.identityId,
      scopes: request.scopes, resourceIds: request.resourceIds, identityFields: [],
    },
    ownerId: request.ownerId, productId: null, scopes: request.scopes, path: request.vaultPath,
  });
  expect(prepareClientIssueIntoVault({ ...nullProductRequest, vaultPath: "/other/actas/SEND_KEY" })).toBeUndefined();
  expect(prepareClientIssueIntoVault({ ...nullProductRequest, vaultPrefix: "/acme/../" })).toBeUndefined();
  expect(prepareClientIssueIntoVault({ ...nullProductRequest, vaultPrefix: undefined })).toBeUndefined();
  expect(prepareClientIssueIntoVault({ ...request, vaultPrefix: "/acme/" })).toBeUndefined();
});

it.each([
  { ...request, vaultPath: "/other/actas/SEND_KEY" },
  { ...request, vaultPath: "/acme/../other/SEND_KEY" },
  { ...request, vaultPath: "/acme//SEND_KEY" },
  { ...request, token: "caller-supplied" },
  { ...request, resourceIds: [] },
])("rejects an invalid or widened client issue request: %o", value => {
  expect(prepareClientIssueIntoVault(value)).toBeUndefined();
});

it("extracts the one-time token in custody and returns only its safe receipt fields", () => {
  const parsed = issuedClientForVault({ token: "private-token", client: { id: "client_1", scopes: ["emails:send"], token: "ignore" } }, request.vaultPath, request.scopes);
  expect(parsed).toEqual({ token: "private-token", id: "client_1", scopes: ["emails:send"], path: request.vaultPath });
  expect(issuedClientForVault({ token: "private-token", client: { id: "client_1", scopes: "emails:send" } }, request.vaultPath, request.scopes))
    .toBeUndefined();
  expect(issuedClientForVault({ token: "private-token", client: { id: "client_1", scopes: ["emails:send", "emails:read"] } }, request.vaultPath, request.scopes))
    .toBeUndefined();
  const safeReceipt = parsed && clientIssueVaultReceipt(parsed);
  expect(safeReceipt).toEqual({ id: "client_1", scopes: ["emails:send"], path: request.vaultPath });
  expect(safeReceipt).not.toHaveProperty("token");
});

it("checks the destination, issues without forwarding vaultPath, stores the token, and returns no token", async () => {
  const calls: string[] = [];
  const receipt = await issueClientIntoVault({
    body: request,
    listPath: async (ownerId, path) => { calls.push(`list:${ownerId}:${path}`); return []; },
    issue: async body => {
      calls.push("issue");
      expect(body).not.toHaveProperty("vaultPath");
      return { token: "private-token", client: { id: "client_1", scopes: ["emails:send"] } };
    },
    store: async (ownerId, path, token) => { calls.push(`store:${ownerId}:${path}:${token}`); },
    revoke: async id => { calls.push(`revoke:${id}`); },
  });
  expect(calls).toEqual([
    "list:owner-123:/acme/actas/SEND_KEY", "issue", "store:owner-123:/acme/actas/SEND_KEY:private-token",
  ]);
  expect(receipt).toEqual({ id: "client_1", scopes: ["emails:send"], path: request.vaultPath });
  expect(receipt).not.toHaveProperty("token");
});

it("does not issue a client when its requested vault destination is already occupied", async () => {
  let issued = false;
  await expect(issueClientIntoVault({
    body: request,
    listPath: async () => [{ path: request.vaultPath }],
    issue: async () => { issued = true; return undefined; },
    store: async () => {},
    revoke: async () => {},
  })).rejects.toThrow("already occupied");
  expect(issued).toBe(false);
});

it("attempts to revoke a newly issued client when vault storage fails", async () => {
  const revoked: string[] = [];
  await expect(issueClientIntoVault({
    body: request,
    listPath: async () => [],
    issue: async () => ({ token: "private-token", client: { id: "client_1", scopes: ["emails:send"] } }),
    store: async () => { throw new Error("storage failed"); },
    revoke: async id => { revoked.push(id); },
  })).rejects.toThrow("issued client was revoked");
  expect(revoked).toEqual(["client_1"]);
});

it("accepts a resource-scoped client with no identity, like a phone codes client", () => {
  const { identityId: _identityId, ...noIdentity } = request;
  expect(prepareClientIssueIntoVault({ ...noIdentity, productId: null, vaultPrefix: "/turnless/", scopes: ["sms:codes"],
    resourceIds: ["f0000004-0000-4000-b000-000000000004"], vaultPath: "/turnless/actas/PHONE_CODES" })?.request)
    .not.toHaveProperty("identityId");
  expect(prepareClientIssueIntoVault({ ...noIdentity, identityId: "../x" })).toBeUndefined();
});
