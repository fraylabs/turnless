import { expect, it } from "vite-plus/test";
import {
  actAsConnectionJobDenied,
  buildActAsConnectionJobRequest,
  parseActAsConnectionJobCredential,
} from "./ActAsConnectionJob.ts";
import { activeRunnerConnectionClient } from "./ActAsRunnerCustody.ts";

const request = buildActAsConnectionJobRequest({
  clientId: "source-client-1",
  jobId: "job-20261025-1",
  policyRevision: 7,
  actions: ["secrets:reveal", "resources:read"],
  resourceIds: ["resource-1", "*"],
  origin: null,
  expiresAt: 10_000,
  idempotencyKey: "test_idempotency_key_1234567890abc",
  now: 1_000,
});

it("builds a scoped job using only the existing actions and resources", () => {
  expect(request).toEqual({
    schemaVersion: 1,
    clientId: "source-client-1",
    jobId: "job-20261025-1",
    policyRevision: 7,
    actions: ["resources:read", "secrets:reveal"],
    resourceIds: ["*", "resource-1"],
    origin: null,
    expiresAt: 10_000,
    idempotencyKey: "test_idempotency_key_1234567890abc",
  });
});

it("accepts only a matching scoped child credential envelope", () => {
  const credential = parseActAsConnectionJobCredential({
    apiUrl: "https://actas.example",
    ownerId: "owner-1",
    seatId: "seat-1",
    identityId: "agt_12345678-1234-4234-8234-123456789abc",
    productId: "acme-post",
    request,
    now: 2_000,
    value: { data: {
      schemaVersion: 1,
      kind: "connection-job",
      apiUrl: "https://actas.example",
      ownerId: "owner-1",
      bindingId: "binding-1",
      installationId: "install-1",
      seatId: "seat-1",
      identityId: "agt_12345678-1234-4234-8234-123456789abc",
      productId: "acme-post",
      clientId: request.clientId,
      jobId: request.jobId,
      credentialId: "credential-1",
      policyRevision: request.policyRevision,
      issuedAt: 1_500,
      expiresAt: request.expiresAt,
      actions: [...request.actions].reverse(),
      resourceIds: [...request.resourceIds].reverse(),
      constraints: {},
      origin: null,
      credential: "scoped-child-credential-value",
    } },
  });
  expect(credential).toMatchObject({
    apiUrl: "https://actas.example",
    clientId: request.clientId,
    jobId: request.jobId,
    credentialId: "credential-1",
    policyRevision: 7,
    origin: null,
  });
  expect(credential.credential).toBe("scoped-child-credential-value");
  expect(() => parseActAsConnectionJobCredential({
    apiUrl: "https://actas.example",
    ownerId: "owner-1",
    seatId: "seat-1",
    identityId: "agt_12345678-1234-4234-8234-123456789abc",
    productId: "acme-post",
    request,
    now: 2_000,
    value: { data: { ...credential, kind: "connection-job", schemaVersion: 1, jobId: "different-job" } },
  })).toThrow("ActAs did not return a matching scoped connection job");
});

it("preserves exact nullable template values and accepts wildcard only from the supplied ceiling", () => {
  const nullableRequest = buildActAsConnectionJobRequest({
    clientId: "source-client-1", jobId: "job-null-template", policyRevision: 8,
    actions: ["resources:read"], resourceIds: ["*"], origin: null, expiresAt: 10_000,
    idempotencyKey: "nullable_idempotency_key_1234567890", now: 1_000,
  });
  const parsed = parseActAsConnectionJobCredential({
    apiUrl: "https://actas.example", ownerId: "owner-1", seatId: "seat-1",
    identityId: null, productId: null, request: nullableRequest, now: 2_000,
    value: { data: {
      schemaVersion: 1, kind: "connection-job", apiUrl: "https://actas.example", ownerId: "owner-1",
      seatId: "seat-1", identityId: null, productId: null, bindingId: "binding-1", installationId: "install-1",
      clientId: nullableRequest.clientId, jobId: nullableRequest.jobId, credentialId: "credential-1",
      credential: "scoped-child-credential-value", policyRevision: nullableRequest.policyRevision,
      issuedAt: 1_500, expiresAt: nullableRequest.expiresAt, actions: nullableRequest.actions,
      resourceIds: ["*"], origin: null, constraints: {},
    } },
  });
  expect(parsed).toMatchObject({ identityId: null, productId: null, resourceIds: ["*"] });
  const limitedParent = buildActAsConnectionJobRequest({
    clientId: "source-client-1", jobId: "job-limited-template", policyRevision: 8,
    actions: ["resources:read"], resourceIds: ["resource-1"], origin: null, expiresAt: 10_000,
    idempotencyKey: "limited_idempotency_key_1234567890", now: 1_000,
  });
  expect(limitedParent.resourceIds).toEqual(["resource-1"]);
  expect(limitedParent.actions).toEqual(["resources:read"]);
  expect(() => buildActAsConnectionJobRequest({
    clientId: "source-client-1", jobId: "job-bad-scope", policyRevision: 8,
    actions: ["vault.read"], resourceIds: ["*"], origin: null, expiresAt: 10_000,
    idempotencyKey: "nullable_idempotency_key_1234567890", now: 1_000,
  })).toThrow("connection-job request is invalid");
  expect(() => buildActAsConnectionJobRequest({
    clientId: "source-client-1", jobId: "job-bad-resource", policyRevision: 8,
    actions: ["resources:read"], resourceIds: ["bad/resource"], origin: null, expiresAt: 10_000,
    idempotencyKey: "nullable_idempotency_key_1234567890", now: 1_000,
  })).toThrow("connection-job request is invalid");
});

it("recognizes policy denial without treating an active source client as authorization", () => {
  const activeParent = activeRunnerConnectionClient([{ id: "source-client-1", revokedAt: null }], "source-client-1");
  expect(activeParent).toBeDefined();
  expect(actAsConnectionJobDenied(403, { error: { code: "agent_connection_denied" } })).toBe(true);
  expect(actAsConnectionJobDenied(403, { error: { code: "source_client_revoked" } })).toBe(false);
  expect(actAsConnectionJobDenied(200, { error: { code: "agent_connection_denied" } })).toBe(false);
});
