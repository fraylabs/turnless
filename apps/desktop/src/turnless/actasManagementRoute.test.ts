import { expect, it } from "@effect/vitest";
import { actasManagementRoute, actasVaultGrantsRoute, safeVaultGrants } from "./actasManagementRoute.ts";

it("routes only the identified identity email provisioning action", () => {
  const identity = "agt_synthetic_identity_01";
  expect(actasManagementRoute({ resource: "identities", method: "POST", id: identity, action: "email" }))
    .toBe(`/identities/${identity}/email`);
  expect(actasManagementRoute({ resource: "identities", method: "GET", id: identity, action: "email" })).toBeUndefined();
  expect(actasManagementRoute({ resource: "clients", method: "POST", id: identity, action: "email" })).toBeUndefined();
  expect(actasManagementRoute({ resource: "identities", method: "POST", id: undefined, action: "email" })).toBeUndefined();
  expect(actasManagementRoute({ resource: "identities", method: "POST", id: identity, action: "other" })).toBeUndefined();
  expect(actasManagementRoute({ resource: "identities", method: "GET", id: identity, action: undefined }))
    .toBe(`/identities/${identity}`);
});

it("routes domain verify only as POST /domains/:hostname/verify", () => {
  expect(actasManagementRoute({ resource: "domains", method: "POST", id: "example-shop.app", action: "verify" }))
    .toBe("/domains/example-shop.app/verify");
  expect(actasManagementRoute({ resource: "identities", method: "GET", id: "agt_123", action: "sending" }))
    .toBe("/identities/agt_123/sending");
  expect(actasManagementRoute({ resource: "identities", method: "PATCH", id: "agt_123", action: "sending" }))
    .toBe("/identities/agt_123/sending");
  expect(actasManagementRoute({ resource: "domains", method: "GET", id: "example-shop.app", action: "verify" })).toBeUndefined();
  expect(actasManagementRoute({ resource: "identities", method: "POST", id: "identity-1", action: "verify" })).toBeUndefined();
  expect(actasManagementRoute({ resource: "domains", method: "POST", id: "bad..example.com", action: "verify" })).toBeUndefined();
  expect(actasManagementRoute({ resource: "domains", method: "POST", id: undefined, action: "verify" })).toBeUndefined();
  expect(actasManagementRoute({ resource: "domains", method: "POST", id: "example-shop.app", action: "other" })).toBeUndefined();
  expect(actasManagementRoute({ resource: "domains", method: "POST", id: "example-shop.app", action: "sending" })).toBeUndefined();
});

it("routes only an identified identity revoke", () => {
  expect(actasManagementRoute({ resource: "identities", method: "POST", id: "idn_1", action: "revoke" }))
    .toBe("/identities/idn_1/revoke");
  expect(actasManagementRoute({ resource: "identities", method: "GET", id: "idn_1", action: "revoke" })).toBeUndefined();
  expect(actasManagementRoute({ resource: "clients", method: "POST", id: "idn_1", action: "revoke" })).toBeUndefined();
  expect(actasManagementRoute({ resource: "identities", method: "POST", id: undefined, action: "revoke" })).toBeUndefined();
});

it("routes vault grants only as list, value-free grant, or revoke", () => {
  const grant = { ownerId: "owner-1", productId: null, path: "/turnless/session-qa/session", principalKind: "identity",
    principalId: "agt_1", action: "session:use" };
  const route = (input: Partial<Parameters<typeof actasVaultGrantsRoute>[0]>) =>
    actasVaultGrantsRoute({ method: undefined, id: undefined, action: undefined, query: undefined, body: undefined, ...input });
  expect(route({ method: "GET", query: { ownerId: "owner-1" } })).toBe("/vault/grants?ownerId=owner-1");
  expect(route({ method: "GET" })).toBeUndefined();
  expect(route({ method: "POST", body: grant })).toBe("/vault/grants");
  const { action: _action, ...withoutAction } = grant;
  expect(route({ method: "POST", body: { ...withoutAction, actions: ["read", "session:use"] } })).toBe("/vault/grants");
  expect(route({ method: "POST", body: { ...grant, value: "secret" } })).toBeUndefined();
  expect(route({ method: "POST", body: { ...grant, action: "admin" } })).toBeUndefined();
  expect(route({ method: "POST", body: { ...grant, principalKind: "user" } })).toBeUndefined();
  expect(route({ method: "POST", body: grant, id: "x" })).toBeUndefined();
  expect(route({ method: "DELETE", id: "grant_1" })).toBe("/vault/grants/grant_1");
  expect(route({ method: "DELETE", id: "../x" })).toBeUndefined();
  expect(route({ method: "DELETE", id: "grant_1", action: "revoke" })).toBeUndefined();
  expect(safeVaultGrants({ grants: [{ id: "g", path: "/p", action: "read", value: "secret" }] })).toEqual({});
  expect(safeVaultGrants([{ id: "g", path: "/p", action: "read", value: "secret" }])).toEqual([{ id: "g", path: "/p", action: "read" }]);
});
