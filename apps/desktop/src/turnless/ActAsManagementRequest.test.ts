import { describe, expect, it } from "vite-plus/test";
import { buildActAsCustodyManagementPath, buildActAsInventoryReadPath, buildActAsManagementPath, isActAsAccessEnrollmentBody, isActAsAccessRevocation,
  isDomainVerifyBody, isIdentitySendingBody, safeActAsAccessResult, safeIdentityAccounts,
  safeVaultEntryMetadata } from "./ActAsManagementRequest.ts";

describe("ActAs management routes", () => {
  it("accepts DNS hostnames as domain IDs", () => {
    expect(buildActAsManagementPath({ resource: "domains", method: "GET", id: "example-shop.app",
      query: { ownerId: "owner-1" } })).toBe("/domains/example-shop.app?ownerId=owner-1");
    expect(buildActAsManagementPath({ resource: "domains", method: "POST", id: "example.com" }))
      .toBe("/domains/example.com");
  });

  it("keeps non-domain IDs strict and rejects unsafe hostnames", () => {
    expect(buildActAsManagementPath({ resource: "identities", method: "GET", id: "identity.name" })).toBeUndefined();
    expect(buildActAsManagementPath({ resource: "domains", method: "GET", id: "bad..example.com" })).toBeUndefined();
    expect(buildActAsManagementPath({ resource: "domains", method: "GET", id: "../example.com" })).toBeUndefined();
  });

  it("allows only ownerId on GET and encodes its value", () => {
    expect(buildActAsManagementPath({ resource: "domains", method: "GET", query: { ownerId: "owner/1" } }))
      .toBe("/domains?ownerId=owner%2F1");
    expect(buildActAsManagementPath({ resource: "domains", method: "POST", query: { ownerId: "owner-1" } }))
      .toBeUndefined();
    expect(buildActAsManagementPath({ resource: "domains", method: "GET",
      query: { ownerId: "owner-1", token: "must-not-pass" } as { ownerId: string } })).toBeUndefined();
  });

  it("builds only the fixed POST domain verification route and exact body", () => {
    expect(buildActAsManagementPath({ resource: "domains", method: "POST", id: "example-shop.app", action: "verify" }))
      .toBe("/domains/example-shop.app/verify");
    expect(buildActAsManagementPath({ resource: "domains", method: "GET", id: "example-shop.app", action: "verify" }))
      .toBeUndefined();
    expect(buildActAsManagementPath({ resource: "identities", method: "POST", id: "identity-1", action: "verify" }))
      .toBeUndefined();
    expect(buildActAsManagementPath({ resource: "domains", method: "POST", action: "verify" })).toBeUndefined();
    expect(isDomainVerifyBody({ ownerId: "owner-1" })).toBe(true);
    expect(isDomainVerifyBody({ ownerId: "owner-1", token: "must-not-pass" })).toBe(false);
    expect(isDomainVerifyBody({ ownerId: "" })).toBe(false);
    expect(isDomainVerifyBody({ ownerId: 1 })).toBe(false);
    expect(buildActAsManagementPath({ resource: "identities", method: "GET", id: "agt_123", action: "sending" }))
      .toBe("/identities/agt_123/sending");
    expect(buildActAsManagementPath({ resource: "identities", method: "PATCH", id: "agt_123", action: "sending" }))
      .toBe("/identities/agt_123/sending");
    expect(buildActAsManagementPath({ resource: "domains", method: "GET", id: "example.com", action: "sending" }))
      .toBeUndefined();
    expect(isIdentitySendingBody({ canSend: true })).toBe(true);
    expect(isIdentitySendingBody({ canSend: false, ownerId: "should-not-pass" })).toBe(false);
    expect(isIdentitySendingBody({ canSend: "true" })).toBe(false);
  });

  it("exposes only bounded read-only policy, comparison and paged inventory routes", () => {
    expect(buildActAsManagementPath({ resource: "agent-access", method: "GET", action: "comparison",
      query: { ownerId: "owner/1" } })).toBe("/agent-access/comparison?ownerId=owner%2F1");
    expect(buildActAsManagementPath({ resource: "agent-access", method: "GET", action: "policy",
      query: { ownerId: "owner-1" } })).toBe("/agent-access/policy?ownerId=owner-1");
    expect(buildActAsManagementPath({ resource: "agent-access", method: "POST", action: "comparison",
      query: { ownerId: "owner-1" } })).toBeUndefined();
    expect(buildActAsManagementPath({ resource: "agent-access", method: "GET", action: "bindings",
      query: { ownerId: "owner-1" } })).toBe("/agent-access/bindings?ownerId=owner-1");
    expect(buildActAsManagementPath({ resource: "agent-access", method: "GET", action: "bindings",
      query: { ownerId: "owner-1", offset: 0 } })).toBe("/agent-access/bindings?ownerId=owner-1&offset=0");
    expect(buildActAsManagementPath({ resource: "agent-access", method: "GET", action: "inventory",
      query: { ownerId: "owner-1", table: "binding", offset: 500 } }))
      .toBe("/agent-access/inventory?ownerId=owner-1&table=binding&offset=500");
    expect(buildActAsManagementPath({ resource: "agent-access", method: "GET", action: "inventory",
      query: { ownerId: "owner-1", table: "credential" } })).toBeUndefined();
    expect(buildActAsManagementPath({ resource: "agent-access", method: "GET", action: "bindings",
      query: { ownerId: "owner-1", offset: -1 } })).toBeUndefined();
    expect(buildActAsManagementPath({ resource: "agent-access", method: "GET", action: "bindings",
      query: { ownerId: "owner-1", offset: 1.5 } })).toBeUndefined();
    expect(buildActAsManagementPath({ resource: "agent-access", method: "GET", action: "comparison",
      query: { ownerId: "owner-1", token: "no" } as { ownerId: string } })).toBeUndefined();
    expect(buildActAsManagementPath({ resource: "agent-access", method: "GET", action: "inventory",
      query: { ownerId: "owner-1", table: "binding", token: "no" } as never })).toBeUndefined();
  });

  it("forwards validated access actions through the host custody route builder", () => {
    for (const action of ["policy", "comparison"] as const) {
      expect(buildActAsCustodyManagementPath({ resource: "agent-access", method: "GET", action,
        query: { ownerId: "f000000a-0000-4000-9000-00000000000a" },
        domainVerifyAction: false, accessReadAction: true }))
        .toBe(`/agent-access/${action}?ownerId=f000000a-0000-4000-9000-00000000000a`);
    }
    expect(buildActAsCustodyManagementPath({ resource: "agent-access", method: "GET", action: "bindings",
      query: { ownerId: "f000000a-0000-4000-9000-00000000000a", offset: 0 },
      domainVerifyAction: false, accessReadAction: true }))
      .toBe("/agent-access/bindings?ownerId=f000000a-0000-4000-9000-00000000000a&offset=0");
    expect(buildActAsCustodyManagementPath({ resource: "agent-access", method: "GET", action: "inventory",
      query: { ownerId: "f000000a-0000-4000-9000-00000000000a", table: "binding", offset: 0 },
      domainVerifyAction: false, accessReadAction: true }))
      .toBe("/agent-access/inventory?ownerId=f000000a-0000-4000-9000-00000000000a&table=binding&offset=0");
    expect(buildActAsCustodyManagementPath({ resource: "agent-access", method: "GET", action: "policy",
      query: { ownerId: "owner-1" }, domainVerifyAction: false, accessReadAction: false })).toBeUndefined();
  });

  it("builds only the exact three native ActAs enrollment routes", () => {
    const ownerId = "f000000a-0000-4000-9000-00000000000a";
    const installationId = "a".repeat(64);
    const seatId = "f0000003-0000-8000-b000-000000000003";
    const identityId = "agt_123e4567-e89b-12d3-a456-426614174000";
    const roster = { schemaVersion: 1, ownerId, installationId, rosterRevision: 1, complete: true, activeSeatIds: [seatId] };
    const binding = { schemaVersion: 1, ownerId, installationId, seatId, identityId, rosterRevision: 1, rosterDigest: "b".repeat(64) };
    const policy = { schemaVersion: 1, expectedRevision: 0, policy: { schemaVersion: 1, ownerId, revision: 1, bindings: [] } };
    expect(isActAsAccessEnrollmentBody({ action: "roster", body: roster })).toBe(true);
    expect(buildActAsManagementPath({ resource: "agent-access", method: "PUT", action: "roster", body: roster }))
      .toBe("/agent-access/roster");
    expect(isActAsAccessEnrollmentBody({ action: "bindings", id: "binding_test_123456", body: binding })).toBe(true);
    expect(buildActAsCustodyManagementPath({ resource: "agent-access", method: "PUT", action: "bindings",
      id: "binding_test_123456", body: binding, domainVerifyAction: false, accessReadAction: false,
      accessEnrollmentAction: true })).toBe("/agent-access/bindings/binding_test_123456");
    expect(buildActAsManagementPath({ resource: "agent-access", method: "PUT", action: "policy", body: policy }))
      .toBe("/agent-access/policy");
    expect(buildActAsManagementPath({ resource: "identities", method: "PUT", id: "agt_123" })).toBeUndefined();
    expect(buildActAsCustodyManagementPath({ resource: "agent-access", method: "PUT", action: "policy", body: policy,
      domainVerifyAction: false, accessReadAction: false, accessEnrollmentAction: false })).toBeUndefined();
    expect(buildActAsManagementPath({ resource: "agent-access", method: "PUT", action: "roster",
      body: { ...roster, origin: "https://actas.dev" } })).toBeUndefined();
    expect(buildActAsManagementPath({ resource: "agent-access", method: "PUT", action: "bindings", id: "bad/id", body: binding }))
      .toBeUndefined();
    expect(isActAsAccessEnrollmentBody({ action: "policy", body: { ...policy, policy: { ...policy.policy,
      bindings: [{ ...binding, token: "must-not-pass" }] } } })).toBe(false);
  });

  it("38-A builds only the two agent-access DELETE revocation routes: one id, no body, no query", () => {
    const base = { resource: "agent-access" as const, method: "DELETE" as const };
    expect(buildActAsManagementPath({ ...base, action: "bindings", id: "binding_test_123456" }))
      .toBe("/agent-access/bindings/binding_test_123456");
    expect(buildActAsManagementPath({ ...base, action: "credentials", id: "credential-1" }))
      .toBe("/agent-access/credentials/credential-1");
    expect(buildActAsCustodyManagementPath({ ...base, action: "credentials", id: "credential-1", domainVerifyAction: false,
      accessReadAction: false, accessRevocationAction: true })).toBe("/agent-access/credentials/credential-1");
    // The custody flag is what lets the action through.
    expect(buildActAsCustodyManagementPath({ ...base, action: "bindings", id: "binding_test_123456",
      domainVerifyAction: false, accessReadAction: false, accessRevocationAction: false })).toBeUndefined();
    for (const bad of [
      { action: "bindings", id: undefined }, { action: "credentials", id: "bad/id" }, { action: "bindings", id: "bad.id" },
      { action: "bindings", id: "" }, { action: "bindings", id: "x".repeat(161) }, { action: "policy", id: "credential-1" },
      { action: "roster", id: "credential-1" }, { action: undefined, id: "credential-1" },
      { action: "bindings", id: "binding_test_123456", body: {} },
      { action: "credentials", id: "credential-1", query: { ownerId: "owner-1" } },
    ] as const) expect(buildActAsManagementPath({ ...base, ...bad } as never)).toBeUndefined();
    for (const resource of ["identities", "clients", "domains", "handoffs"] as const)
      expect(buildActAsManagementPath({ resource, method: "DELETE", action: "credentials" as never, id: "credential-1" })).toBeUndefined();
    expect(isActAsAccessRevocation({ resource: "agent-access", method: "DELETE", action: "bindings", id: "binding_test_123456" })).toBe(true);
    expect(isActAsAccessRevocation({ resource: "agent-access", method: "GET", action: "bindings", id: "binding_test_123456" })).toBe(false);
    expect(isActAsAccessRevocation({ resource: "agent-access", method: "DELETE", action: "bindings", id: "bad/id" })).toBe(false);
    expect(isActAsAccessRevocation({ resource: "agent-access", method: "DELETE", action: "bindings", id: "binding_test_123456",
      body: {} })).toBe(false);
  });

  it("keeps only bounded, non-secret access comparison data", () => {
    expect(safeActAsAccessResult({ schemaVersion: 1, ownerId: "o", revision: 3, bindings: [] }))
      .toEqual({ schemaVersion: 1, ownerId: "o", revision: 3, bindings: [] });
    expect(safeActAsAccessResult({ schemaVersion: 1, guardVersion: "agent-access-v1", ownerId: "o",
      digest: "abc", counts: { seats: 21 }, tuples: [{ seatId: "s", path: "/shared/", actions: ["vault.read"] }] }))
      .toEqual({ schemaVersion: 1, guardVersion: "agent-access-v1", ownerId: "o",
        digest: "abc", counts: { seats: 21 }, tuples: [{ seatId: "s", path: "/shared/", actions: ["vault.read"] }] });
    expect(safeActAsAccessResult({ schemaVersion: 1, guardVersion: "agent-access-v1", tuples: [{ token: "private" }] }))
      .toBeUndefined();
    expect(safeActAsAccessResult({ schemaVersion: 1, guardVersion: "agent-access-v1", tuples: ["x".repeat(3000)] }))
      .toBeUndefined();
  });
});

describe("ActAs 2FA inventory reads", () => {
  const identity = "agt_0d3f6c1e-5a4b-4c3d-9e2f-1a2b3c4d5e6f";

  it("builds only the GET identity accounts route with an optional status", () => {
    expect(buildActAsInventoryReadPath({ resource: "identities", method: "GET", id: identity, action: "accounts" }))
      .toEqual({ kind: "identity-accounts", route: "/identities/" + identity + "/accounts" });
    expect(buildActAsInventoryReadPath({ resource: "identities", method: "GET", id: identity, action: "accounts",
      query: { status: "active" } })).toEqual({ kind: "identity-accounts", route: "/identities/" + identity + "/accounts?status=active" });
    for (const refused of [
      { method: "POST", id: identity },
      { method: "DELETE", id: identity },
      { method: "GET", id: "identity-1" },
      { method: "GET", id: "../" + identity },
      { method: "GET" },
      { method: "GET", id: identity, query: { status: "everything" } },
      { method: "GET", id: identity, query: { status: "active", source: "manual" } },
      { method: "GET", id: identity, query: { ownerId: "owner-1" } },
      { method: "GET", id: identity, body: {} },
    ]) expect(buildActAsInventoryReadPath({ resource: "identities", action: "accounts", ...refused })).toBeUndefined();
  });

  it("builds only the GET vault entries route scoped by ownerId and optional productId", () => {
    expect(buildActAsInventoryReadPath({ resource: "vault-entries", method: "GET", query: { ownerId: "owner-1" } }))
      .toEqual({ kind: "vault-entries", route: "/vault/entries?ownerId=owner-1", productId: null });
    expect(buildActAsInventoryReadPath({ resource: "vault-entries", method: "GET", query: { ownerId: "owner-1", productId: "acme" } }))
      .toEqual({ kind: "vault-entries", route: "/vault/entries?ownerId=owner-1&productId=acme", productId: "acme" });
    for (const refused of [
      { method: "POST", query: { ownerId: "owner-1" } },
      { method: "PATCH", query: { ownerId: "owner-1" } },
      { method: "GET" },
      { method: "GET", query: { productId: "acme" } },
      { method: "GET", query: { ownerId: "owner-1", path: "/acme" } },
      { method: "GET", query: { ownerId: "owner/1" } },
      { method: "GET", query: { ownerId: "owner-1", productId: "acme&reveal=1" } },
      { method: "GET", id: "entry-1", query: { ownerId: "owner-1" } },
      { method: "GET", action: "reveal", query: { ownerId: "owner-1" } },
      { method: "GET", query: { ownerId: "owner-1" }, body: {} },
    ]) expect(buildActAsInventoryReadPath({ resource: "vault-entries", ...refused })).toBeUndefined();
  });

  it("projects vault entries to metadata and drops every value", () => {
    const listed = [
      { id: "res-login", path: "/acme/github/login", kind: "login", updatedAt: "2026-10-01T00:00:00Z", password: "SYNTH-PASSWORD",
        login: { title: "GitHub", url: "https://github.com/login", signInMethod: "password", ssoAccountId: null, phoneId: null,
          codeDelivery: { via: "totp", emailId: null, phoneId: null }, session: null, identifier: "ops@example.invalid",
          hasPassword: true, hasStoredPassword: true, hasTotp: true, has_passkey: true, backupCodes: 8,
          password: "SYNTH-PASSWORD", totp: { seed: "JBSWY3DPEHPK3PXP", issuer: "GitHub", label: "ops" },
          backupCodeValues: ["SYNTH-BACKUP-1"], otpauth: "otpauth://totp/GitHub:ops?secret=JBSWY3DPEHPK3PXP" } },
      { id: "res-totp", path: "/acme/x/totp", kind: "totp", issuer: "X", label: "acmehq", seed: "JBSWY3DPEHPK3PXP",
        value: "otpauth://totp/X:acmehq?secret=JBSWY3DPEHPK3PXP" },
      { id: "res-secret", path: "/acme/stripe/API_KEY", kind: "secret", value: "SYNTH-SECRET-VALUE" },
      "not-an-entry",
    ];
    const projected = safeVaultEntryMetadata(listed, "acme");
    expect(projected).toEqual([
      { id: "res-login", path: "/acme/github/login", kind: "login", productId: "acme", title: "GitHub",
        fieldNames: ["title", "url", "signInMethod", "codeDelivery", "identifier", "password", "totp", "backupCodes"],
        hasTotp: true, hasPasskey: true, backupCodeCount: 8, signInMethod: "password", codeDeliveryVia: "totp", totpIssuer: null, totpLabel: null },
      { id: "res-totp", path: "/acme/x/totp", kind: "totp", productId: "acme", title: null, fieldNames: ["totp"],
        hasTotp: true, hasPasskey: false, backupCodeCount: 0, signInMethod: null, codeDeliveryVia: null, totpIssuer: "X", totpLabel: "acmehq" },
      { id: "res-secret", path: "/acme/stripe/API_KEY", kind: "secret", productId: "acme", title: null, fieldNames: ["value"],
        hasTotp: false, hasPasskey: false, backupCodeCount: 0, signInMethod: null, codeDeliveryVia: null, totpIssuer: null, totpLabel: null },
    ]);
    const serialized = JSON.stringify(projected);
    for (const secret of ["SYNTH-PASSWORD", "JBSWY3DPEHPK3PXP", "otpauth", "SYNTH-BACKUP-1", "SYNTH-SECRET-VALUE", "ops@example.invalid"])
      expect(serialized).not.toContain(secret);
    expect(safeVaultEntryMetadata({ data: [] }, null)).toBeUndefined();
    // Methods are kept only as short lowercase words; free text never passes as a method.
    const odd = safeVaultEntryMetadata([{ id: "res-odd", path: "/acme/odd/login", kind: "login",
      login: { title: "Odd", signInMethod: "SYNTH-PASSWORD", codeDelivery: { via: "sms to +15550000000" } } }], null);
    expect(odd?.[0]).toMatchObject({ signInMethod: null, codeDeliveryVia: null });
  });

  it("projects account registry rows field by field", () => {
    const projected = safeIdentityAccounts([{ id: "acct-1", identityId: identity, service: "github", serviceVerification: "known",
      username: "acme-agents", email: "ops@example.invalid", status: "active", source: "manual", detected: false,
      detection: null, createdAt: "2026-10-01T00:00:00Z", closedAt: null, savedLogin: "res-login", vaultRef: null,
      vaultItem: "/acme/github/login", phone: { id: "phone-1", label: "Ops", number: "+15550000000", status: "active" },
      grants: [{ principal_id: "client-1" }], providerAction: null, closure: { checklist: ["x"] }, password: "SYNTH-PASSWORD" }]);
    expect(projected).toEqual([{ id: "acct-1", identityId: identity, service: "github", serviceVerification: "known",
      username: "acme-agents", email: "ops@example.invalid", status: "active", source: "manual", detected: false,
      createdAt: "2026-10-01T00:00:00Z", closedAt: null, savedLogin: "res-login", vaultItem: "/acme/github/login",
      vaultRef: null, phoneId: "phone-1" }]);
    const serialized = JSON.stringify(projected);
    for (const dropped of ["SYNTH-PASSWORD", "+15550000000", "client-1", "checklist"]) expect(serialized).not.toContain(dropped);
    expect(safeIdentityAccounts("nope")).toBeUndefined();
  });
});
