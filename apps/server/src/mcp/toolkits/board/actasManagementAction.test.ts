import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { isActAsInventoryRead, isSupportedActAsManagementAction,
  safeActAsInventoryResult } from "./actasManagementAction.ts";
import { custodyRefusalDetail, safeManagementResult } from "./actasConnect.ts";
import { ActAsIdentitySendingBodySchema, ActAsManagementRequestSchema } from "./actasManagementRequestSchema.ts";

it("accepts only POST domain verify with a hostname and exact ownerId body", () => {
  const request = Schema.decodeUnknownSync(ActAsManagementRequestSchema)({
    command: "actas.management.request",
    resource: "domains",
    method: "POST",
    id: "example-shop.app",
    action: "verify",
    body: { ownerId: "owner-1" },
  }) as { resource: string; method: string; id?: string; action?: string; body?: unknown };
  expect(isSupportedActAsManagementAction(request)).toBe(true);
  expect(isSupportedActAsManagementAction({ ...request, method: "GET" })).toBe(false);
  expect(isSupportedActAsManagementAction({ ...request, resource: "identities" })).toBe(false);
  expect(isSupportedActAsManagementAction({ ...request, id: "bad..example.com" })).toBe(false);
  expect(
    isSupportedActAsManagementAction({
      ...request,
      body: { ownerId: "owner-1", token: "must-not-pass" },
    }),
  ).toBe(false);
  expect(isSupportedActAsManagementAction({ ...request, body: { ownerId: "" } })).toBe(false);
});

it("keeps the tool schema action allowlist closed", () => {
  expect(() =>
    Schema.decodeUnknownSync(ActAsManagementRequestSchema)({
      command: "actas.management.request",
      resource: "domains",
      method: "POST",
      id: "example-shop.app",
      action: "delete",
      body: { ownerId: "owner-1" },
    }),
  ).toThrow();
});

it("allows only POST identities/{agt id}/resources/{resourceId} with no body or query", () => {
  const identity = "agt_0d3f6c1e-5a4b-4c3d-9e2f-1a2b3c4d5e6f";
  const resourceId = "f0000004-0000-4000-8000-000000000001";
  const request = Schema.decodeUnknownSync(ActAsManagementRequestSchema)({
    command: "actas.management.request", resource: "identities", method: "POST", id: identity, action: "resources", resourceId,
  }) as { resource: string; method: string; id?: string; action?: string; resourceId?: string; body?: unknown };
  expect(isSupportedActAsManagementAction(request)).toBe(true);
  expect(isSupportedActAsManagementAction({ ...request, method: "DELETE" })).toBe(false);
  expect(isSupportedActAsManagementAction({ ...request, method: "GET" })).toBe(false);
  expect(isSupportedActAsManagementAction({ ...request, resource: "clients" })).toBe(false);
  expect(isSupportedActAsManagementAction({ ...request, id: "agt_1" })).toBe(false);
  expect(isSupportedActAsManagementAction({ ...request, body: {} })).toBe(false);
  expect(isSupportedActAsManagementAction({ ...request, query: { ownerId: "owner-1" } })).toBe(false);
  expect(isSupportedActAsManagementAction({ ...request, resourceId: undefined })).toBe(false);
  expect(isSupportedActAsManagementAction({ ...request, action: "email" })).toBe(false);
  expect(isSupportedActAsManagementAction({ ...request, action: undefined })).toBe(false);
  expect(() => Schema.decodeUnknownSync(ActAsManagementRequestSchema)({
    command: "actas.management.request", resource: "identities", method: "POST", id: identity, action: "resources",
    resourceId: "../clients",
  })).toThrow();
});

it("allows only identity sending GET and an exact canSend PATCH body", () => {
  expect(Schema.decodeUnknownSync(ActAsIdentitySendingBodySchema)({ canSend: true })).toEqual({ canSend: true });
  expect(() => Schema.decodeUnknownSync(ActAsIdentitySendingBodySchema)({ canSend: true, token: "no" })).toThrow();
  const base = { resource: "identities", id: "agt_1", action: "sending" };
  expect(isSupportedActAsManagementAction({ ...base, method: "GET" })).toBe(true);
  expect(isSupportedActAsManagementAction({ ...base, method: "GET", body: {} })).toBe(false);
  expect(isSupportedActAsManagementAction({ ...base, method: "PATCH", body: { canSend: true } })).toBe(true);
  expect(isSupportedActAsManagementAction({ ...base, method: "PATCH", body: { canSend: false, token: "no" } })).toBe(false);
  expect(isSupportedActAsManagementAction({ ...base, method: "POST", body: { canSend: true } })).toBe(false);
  const request = Schema.decodeUnknownSync(ActAsManagementRequestSchema)({
    command: "actas.management.request", ...base, method: "PATCH", body: { canSend: true },
  }) as { resource: string; method: string; id?: string; action?: string; body?: unknown };
  expect(isSupportedActAsManagementAction(request)).toBe(true);
});

it("accepts identity revoke and vault-grants list, grant and revoke", () => {
  expect(isSupportedActAsManagementAction({ resource: "identities", method: "POST", id: "agt_1", action: "revoke" })).toBe(true);
  expect(isSupportedActAsManagementAction({ resource: "identities", method: "GET", id: "agt_1", action: "revoke" })).toBe(false);
  expect(Schema.is(ActAsManagementRequestSchema)({ command: "actas.management.request", resource: "vault-grants", method: "GET", query: { ownerId: "owner-1" } })).toBe(true);
  expect(isSupportedActAsManagementAction({ resource: "vault-grants", method: "GET" })).toBe(true);
  expect(isSupportedActAsManagementAction({ resource: "vault-grants", method: "POST", body: { ownerId: "o" } })).toBe(true);
  expect(isSupportedActAsManagementAction({ resource: "vault-grants", method: "POST" })).toBe(false);
  expect(isSupportedActAsManagementAction({ resource: "vault-grants", method: "DELETE", id: "grant-1" })).toBe(true);
  expect(isSupportedActAsManagementAction({ resource: "vault-grants", method: "DELETE" })).toBe(false);
  expect(isSupportedActAsManagementAction({ resource: "vault-grants", method: "PATCH", id: "grant-1" })).toBe(false);
  expect(isSupportedActAsManagementAction({ resource: "vault-grants", method: "GET", action: "revoke" })).toBe(false);
});

it("allows only bounded read-only policy, comparison, binding and inventory reads", () => {
  const comparison = { resource: "agent-access", method: "GET", action: "comparison", query: { ownerId: "owner-1" } };
  expect(Schema.is(ActAsManagementRequestSchema)({ command: "actas.management.request", ...comparison })).toBe(true);
  expect(isSupportedActAsManagementAction(comparison)).toBe(true);
  expect(isSupportedActAsManagementAction({ ...comparison, method: "POST" })).toBe(false);
  expect(isSupportedActAsManagementAction({ ...comparison, action: "bindings" })).toBe(true);
  expect(isSupportedActAsManagementAction({ ...comparison, query: { ownerId: "owner-1", token: "no" } })).toBe(false);
  expect(isSupportedActAsManagementAction({ resource: "agent-access", method: "GET", action: "policy" })).toBe(false);

  const bindings = { resource: "agent-access", method: "GET", action: "bindings", query: { ownerId: "owner-1", offset: 0 } };
  expect(Schema.is(ActAsManagementRequestSchema)({ command: "actas.management.request", ...bindings })).toBe(true);
  expect(isSupportedActAsManagementAction(bindings)).toBe(true);
  expect(isSupportedActAsManagementAction({ ...bindings, query: { ownerId: "owner-1", offset: -1 } })).toBe(false);
  expect(isSupportedActAsManagementAction({ ...bindings, query: { ownerId: "owner-1", offset: 1.5 } })).toBe(false);
  expect(isSupportedActAsManagementAction({ ...bindings, query: { ownerId: "owner-1", offset: 0, table: "binding" } })).toBe(false);
  expect(isSupportedActAsManagementAction({ ...bindings, action: "inventory", query: { ownerId: "owner-1", table: "binding", offset: 0 } })).toBe(true);
  expect(isSupportedActAsManagementAction({ ...bindings, action: "inventory", query: { ownerId: "owner-1", table: "credential", offset: 0 } })).toBe(false);
  expect(isSupportedActAsManagementAction({ ...bindings, action: "inventory", query: { ownerId: "owner-1", table: "binding", offset: 0, token: "no" } })).toBe(false);
  expect(isSupportedActAsManagementAction({ ...bindings, action: "inventory", query: { ownerId: "owner-1", table: "binding", offset: 0 }, method: "PATCH" })).toBe(false);
  expect(isSupportedActAsManagementAction({ resource: "domains", method: "GET", query: { ownerId: "owner-1", offset: 0 } })).toBe(false);
  expect(() => Schema.decodeUnknownSync(ActAsManagementRequestSchema)({
    command: "actas.management.request", resource: "agent-access", method: "GET", action: "inventory",
    query: { ownerId: "owner-1", table: "binding", offset: 0, token: "no" },
  })).toThrow();
});

it("admits only exact native roster, binding, and policy enrollment writes", () => {
  const ownerId = "f000000a-0000-4000-9000-00000000000a";
  const installationId = "a".repeat(64);
  const seatId = "f0000003-0000-8000-b000-000000000003";
  const identityId = "agt_123e4567-e89b-12d3-a456-426614174000";
  const bindingId = "binding_test_123456";
  const roster = { schemaVersion: 1, ownerId, installationId, rosterRevision: 1, complete: true, activeSeatIds: [seatId] };
  const binding = { schemaVersion: 1, ownerId, installationId, seatId, identityId, rosterRevision: 1, rosterDigest: "b".repeat(64) };
  const policy = { schemaVersion: 1, expectedRevision: 0,
    policy: { schemaVersion: 1, ownerId, revision: 1, bindings: [] } };
  const validate = (action: string, body: unknown, id?: string) => {
    const request = { command: "actas.management.request", resource: "agent-access", method: "PUT",
      action, ...(id ? { id } : {}), body };
    if (!Schema.is(ActAsManagementRequestSchema)(request)) return false;
    return isSupportedActAsManagementAction(request);
  };

  expect(validate("roster", roster)).toBe(true);
  expect(validate("bindings", binding, bindingId)).toBe(true);
  expect(validate("policy", policy)).toBe(true);
  expect(validate("roster", { ...roster, token: "must-not-pass" })).toBe(false);
  expect(validate("roster", { ...roster, activeSeatIds: [seatId, seatId] })).toBe(false);
  expect(validate("bindings", { ...binding, credential: "must-not-pass" }, bindingId)).toBe(false);
  expect(validate("bindings", binding, "../unsafe")).toBe(false);
  expect(validate("policy", { ...policy, policy: { ...policy.policy, revision: 2 } })).toBe(false);
  expect(validate("policy", { ...policy, token: "must-not-pass" })).toBe(false);
  // A policy preview is the same body plus dryRun:true; nothing else is optional.
  expect(validate("policy", { ...policy, dryRun: true })).toBe(true);
  expect(validate("policy", { ...policy, dryRun: false })).toBe(false);
  expect(validate("policy", { ...policy, dryRun: "true" })).toBe(false);
  expect(validate("roster", { ...roster, dryRun: true })).toBe(false);
  expect(isSupportedActAsManagementAction({ resource: "identities", method: "PUT", id: "agt_1", body: {} })).toBe(false);
  expect(isSupportedActAsManagementAction({ resource: "agent-access", method: "PUT", action: "roster", body: roster, query: {} })).toBe(false);
});

it("removes credentials from enrollment responses before returning them to MCP", () => {
  expect(safeManagementResult({ bindingId: "binding_test_123456", seatId: "seat", identityId: "agt_x",
    status: "active", credential: "private", token: "private", bearer: "private" }))
    .toEqual({ bindingId: "binding_test_123456", seatId: "seat", identityId: "agt_x", status: "active" });
});

it("passes the full agent-access policy document through unchanged", () => {
  const policy = { schemaVersion: 1, ownerId: "owner-1", revision: 6, bindings: [{
    bindingId: "binding_test_123456", installationId: "a".repeat(64), seatId: "seat", identityId: "agt_x", status: "active",
    vault: [{ productId: null, path: "/actas/prod/x", match: "exact", actions: ["vault.reveal"], fields: ["*"], origin: "explicit" }],
    connections: [
      { clientId: "client-1", identityId: null, status: "active", defaultAccess: false, resourceIds: ["res-1"],
        actions: ["emails:links"], origin: "explicit", constraints: { productId: null, identityFields: [], origins: [],
          inbox: { resourceId: "res-1", sender: "s@example.com", subject: "Sign in", urlHost: "example.com", urlPathPrefix: "/app" } } },
      { clientId: "client-2", identityId: "agt_x", status: "active", defaultAccess: true, resourceIds: ["*"],
        actions: ["identity:read"], mode: "source-only", source: { productId: null, identityFields: ["name"] } },
    ],
  }] };
  expect(safeManagementResult(policy)).toEqual(policy);
});

it("passes ActAs's policy dry-run preview through and still drops credential fields", () => {
  const preview = { dryRun: true, revision: { from: 22, to: 23 },
    summary: { seatsChanged: 1, itemsGaining: 0, itemsLosing: 15, runnersLosingAccess: 1, sharedLogins: 1 },
    warnings: ["Turnless Owner loses the whole folder /turnless/ (15 items)."],
    seats: [{ agent: "Turnless Owner", status: "unchanged", itemsGaining: 0, itemsLosing: 15,
      rules: [{ change: "removed", path: "/turnless/", scope: "folder", items: 15, gains: [], loses: ["read"],
        actionsGained: [], actionsLost: ["vault.list"] }],
      items: [{ path: "/turnless/x/login", title: "X", gains: [], loses: ["read"] }] }],
    runners: [{ agent: "Turnless Owner", runner: "acme-post", change: "narrowed", actionsGained: [], actionsLost: ["emails:links"],
      resourcesGained: 0, resourcesLost: 1 }],
    sharedLogins: [{ title: "Expo", agents: ["Infrastructure", "Turnless Owner"] }] };
  expect(safeManagementResult(preview)).toEqual(preview);
  expect(safeManagementResult({ ...preview, token: "private", seats: [{ ...preview.seats[0], secret: "private" }] })).toEqual(preview);
});

it("names an oversized custody request instead of the generic custody error", () => {
  expect(custodyRefusalDetail(413, { error: "ActAs custody request is too large.", code: "custody_body_too_large", limitBytes: 1048576 }))
    .toBe("ActAs custody request too large (custody_body_too_large, limit 1048576 bytes).");
  expect(custodyRefusalDetail(413, undefined)).toBe("ActAs custody request too large (custody_body_too_large).");
  expect(custodyRefusalDetail(400, { error: "Use a supported request." })).toBe("Use a supported request.");
  expect(custodyRefusalDetail(403, undefined)).toBe("ActAs custody refused the request.");
});

const inventoryIdentity = "agt_0d3f6c1e-5a4b-4c3d-9e2f-1a2b3c4d5e6f";

it("accepts only GET identity accounts with an optional status and GET vault-entries scoped by owner", () => {
  const decode = Schema.decodeUnknownSync(ActAsManagementRequestSchema);
  for (const request of [
    { resource: "identities", method: "GET", id: inventoryIdentity, action: "accounts" },
    { resource: "identities", method: "GET", id: inventoryIdentity, action: "accounts", query: { status: "active" } },
    { resource: "vault-entries", method: "GET", query: { ownerId: "owner-1" } },
    { resource: "vault-entries", method: "GET", query: { ownerId: "owner-1", productId: "acme" } },
  ]) expect(isSupportedActAsManagementAction(decode({ command: "actas.management.request", ...request }))).toBe(true);
  for (const request of [
    { resource: "identities", method: "POST", id: inventoryIdentity, action: "accounts" },
    { resource: "identities", method: "GET", id: "identity-1", action: "accounts" },
    { resource: "identities", method: "GET", action: "accounts" },
    { resource: "identities", method: "GET", id: inventoryIdentity, action: "accounts", query: { status: "active", ownerId: "owner-1" } },
    { resource: "clients", method: "GET", id: inventoryIdentity, action: "accounts" },
    { resource: "vault-entries", method: "POST", query: { ownerId: "owner-1" } },
    { resource: "vault-entries", method: "DELETE", id: "entry-1" },
    { resource: "vault-entries", method: "GET" },
    { resource: "vault-entries", method: "GET", query: { productId: "acme" } },
    { resource: "vault-entries", method: "GET", query: { ownerId: "owner-1", table: "vault-entry" } },
    { resource: "vault-entries", method: "GET", query: { ownerId: "owner/1" } },
    { resource: "vault-entries", method: "GET", id: "entry-1", query: { ownerId: "owner-1" } },
    { resource: "vault-entries", method: "GET", action: "revoke", query: { ownerId: "owner-1" } },
  ]) expect(isSupportedActAsManagementAction(request)).toBe(false);
  expect(isActAsInventoryRead({ resource: "identities", method: "GET", id: inventoryIdentity, action: "accounts",
    query: { status: "everything" } })).toBe(false);
  expect(() => decode({ command: "actas.management.request", resource: "vault-entries", method: "GET",
    query: { ownerId: "owner-1", reveal: true } })).toThrow();
  // The new optional query keys do not loosen the existing ownerId-only routes.
  expect(isSupportedActAsManagementAction({ resource: "domains", method: "GET", query: { ownerId: "o", productId: "p" } })).toBe(false);
  expect(isSupportedActAsManagementAction({ resource: "domains", method: "GET", query: { status: "active" } })).toBe(false);
});

it("passes every host-projected inventory field through and drops anything else", () => {
  const entry = { id: "res-login", path: "/acme/github/login", kind: "login", productId: "acme", title: "GitHub",
    fieldNames: ["title", "url", "signInMethod", "codeDelivery", "identifier", "password", "totp", "backupCodes"],
    hasTotp: true, hasPasskey: true, backupCodeCount: 8, signInMethod: "password", codeDeliveryVia: "totp",
    totpIssuer: null, totpLabel: null };
  const totp = { id: "res-totp", path: "/acme/x/totp", kind: "totp", productId: null, title: null, fieldNames: ["totp"],
    hasTotp: true, hasPasskey: false, backupCodeCount: 0, signInMethod: null, codeDeliveryVia: null,
    totpIssuer: "X", totpLabel: "acmehq" };
  expect(safeActAsInventoryResult("vault-entries", [entry, totp])).toEqual([entry, totp]);
  const leaky = safeActAsInventoryResult("vault-entries", [{ ...entry, password: "SYNTH-PASSWORD", seed: "JBSWY3DPEHPK3PXP",
    uri: "otpauth://totp/X:acmehq?secret=JBSWY3DPEHPK3PXP", backupCodes: ["SYNTH-BACKUP-1"],
    fieldNames: [...entry.fieldNames, "SYNTH-SECRET-VALUE"], login: { password: "SYNTH-PASSWORD" } }]);
  expect(leaky).toEqual([entry]);
  const serialized = JSON.stringify(leaky);
  for (const secret of ["SYNTH-PASSWORD", "JBSWY3DPEHPK3PXP", "otpauth", "SYNTH-BACKUP-1", "SYNTH-SECRET-VALUE"])
    expect(serialized).not.toContain(secret);
  const account = { id: "acct-1", identityId: inventoryIdentity, service: "github", serviceVerification: "known",
    username: "acme-agents", email: "ops@example.invalid", status: "active", source: "manual", detected: false,
    createdAt: "2026-10-01T00:00:00Z", closedAt: null, savedLogin: "res-login", vaultItem: "/acme/github/login",
    vaultRef: null, phoneId: "phone-1" };
  expect(safeActAsInventoryResult("identity-accounts", [{ ...account, password: "SYNTH-PASSWORD", grants: [{ principal_id: "c" }] }]))
    .toEqual([account]);
  expect(safeActAsInventoryResult("vault-entries", { data: [] })).toBeUndefined();
});

it("38-B allows DELETE agent-access only for bindings or credentials with one plain id, no body and no query", () => {
  const decode = (fields: Record<string, unknown>) => Schema.decodeUnknownSync(ActAsManagementRequestSchema)({
    command: "actas.management.request", resource: "agent-access", method: "DELETE", ...fields }) as {
    resource: string; method: string; id?: string; action?: string; body?: unknown; query?: unknown };
  expect(isSupportedActAsManagementAction(decode({ action: "bindings", id: "binding_test_123456" }))).toBe(true);
  expect(isSupportedActAsManagementAction(decode({ action: "credentials", id: "credential-1" }))).toBe(true);
  for (const fields of [
    { action: "bindings" }, { action: "credentials" }, { id: "credential-1" },
    { action: "policy", id: "credential-1" }, { action: "roster", id: "credential-1" }, { action: "revoke", id: "credential-1" },
    { action: "credentials", id: "bad.id" }, { action: "credentials", id: "x".repeat(161) },
    { action: "bindings", id: "binding_test_123456", body: {} },
    { action: "credentials", id: "credential-1", query: { ownerId: "owner-1" } },
  ]) expect(isSupportedActAsManagementAction(decode(fields))).toBe(false);
  // Nothing else on agent-access opens: credentials is no read or PUT action, and no other resource takes it.
  expect(isSupportedActAsManagementAction({ resource: "agent-access", method: "GET", action: "credentials",
    query: { ownerId: "owner-1" } })).toBe(false);
  expect(isSupportedActAsManagementAction({ resource: "agent-access", method: "PUT", action: "credentials", id: "credential-1",
    body: {} })).toBe(false);
  expect(isSupportedActAsManagementAction({ resource: "agent-access", method: "POST", action: "credentials",
    id: "credential-1" })).toBe(false);
  for (const resource of ["identities", "clients", "domains", "handoffs"])
    expect(isSupportedActAsManagementAction({ resource, method: "DELETE", action: "credentials", id: "credential-1" })).toBe(false);
});
