import { validateCommand } from "../../../../../../turnless/modules/coordination/commands.mjs";
import * as Schema from "effect/Schema";
import * as Tool from "effect/unstable/ai/Tool";
import { expect, it } from "@effect/vitest";
import { safeManagementResult, safeSeatBearerCustodyResult, safeSeatBearerIssueResult } from "./actasConnect.ts";
import { ProjectBoardToolkit, TurnlessTool } from "./tools.ts";
import {
  findMissingMcpInputProperties,
  findUnknownMcpInputProperty,
} from "../../StrictMcpInput.ts";
it("exposes Turnless without legacy Board tools", () => {
  expect(Object.keys(ProjectBoardToolkit.tools)).toEqual(["turnless"]);
});

it("accepts the four runtime modes and rejects invalid or missing values", () => {
  const decode = Schema.decodeUnknownSync(TurnlessTool.parametersSchema);
  for (const runtimeMode of ["approval-required", "auto-accept-edits", "auto", "full-access"]) {
    const request = {command:"thread.runtime.set",threadId:"fixture",key:"mode",runtimeMode};
    expect(decode({request}).request).toEqual(request);
  }
  expect(() => decode({request:{command:"thread.runtime.set",threadId:"fixture",key:"mode",runtimeMode:"unknown"}})).toThrow();
  expect(() => decode({request:{command:"thread.runtime.set",threadId:"fixture",key:"mode"}})).toThrow();
});

it("rejects the removed post command", () => {
  expect(() => validateCommand({ command: "post", id: "old", title: "Old", body: "Old" })).toThrow(
    "Unsupported Board command",
  );
});

it("accepts waitForJob on a task.dispose request", () => {
  const request = Schema.decodeUnknownSync(TurnlessTool.parametersSchema)({
    request: {
      command: "task.dispose",
      key: "park",
      id: "task-1",
      expectedVersion: 2,
      disposition: "waiting",
      summary: "Review the remote run.",
      waitForJob: "rj-20261022-abc123",
      nextAction: "Review the job result.",
    },
  }).request;
  expect(request).toMatchObject({ waitForJob: "rj-20261022-abc123", disposition: "waiting" });
  expect(validateCommand(request)).toBeUndefined();
});

it("accepts named message and task waits on task.dispose", () => {
  const request = Schema.decodeUnknownSync(TurnlessTool.parametersSchema)({
    request: {
      command: "task.dispose",
      key: "wait",
      id: "task-1",
      expectedVersion: 2,
      disposition: "waiting",
      summary: "Review the release update.",
      waitForMessageFrom: "infra-thread",
      nextAction: "Review the release update.",
    },
  }).request;
  expect(request).toMatchObject({ waitForMessageFrom: "infra-thread" });
  expect(validateCommand(request)).toBeUndefined();
});

it("requires a named plain-language task summary", () => {
  expect(() =>
    validateCommand({
      command: "task.assign",
      key: "assign",
      id: "task-1",
      title: "Task",
      body: "Do the task",
      owner: "owner",
    }),
  ).toThrow("summary is required");
  expect(() =>
    validateCommand({
      command: "task.dispose",
      key: "dispose",
      id: "task-1",
      expectedVersion: 1,
      disposition: "done",
      summary: "First sentence. Second sentence.",
    }),
  ).toThrow(/summary must be one short plain-language sentence/);
  expect(() =>
    Schema.decodeUnknownSync(TurnlessTool.parametersSchema)({
      request: {
        command: "task.assign",
        key: "assign",
        id: "task-1",
        title: "Task",
        body: "Do the task",
        owner: "owner",
      },
    }),
  ).toThrow(/summary/);
  // A dispose without a summary keeps the task's latest one.
  expect(() =>
    Schema.decodeUnknownSync(TurnlessTool.parametersSchema)({
      request: { command: "task.dispose", id: "task-1", outcome: "done", result: "Done." },
    }),
  ).not.toThrow();
});

it("accepts a domain hostname ID and the allowlisted ownerId query", () => {
  const request = Schema.decodeUnknownSync(TurnlessTool.parametersSchema)({
    request: {
      command: "actas.management.request",
      resource: "domains",
      method: "GET",
      id: "example-shop.app",
      query: { ownerId: "owner-1" },
    },
  }).request;
  expect(request).toMatchObject({ id: "example-shop.app", query: { ownerId: "owner-1" } });
});

it("accepts read-only ActAs access snapshot and bounded negative-check commands", () => {
  for (const command of ["actas.access.snapshot", "actas.access.negativeCheck"] as const) {
    const request = Schema.decodeUnknownSync(TurnlessTool.parametersSchema)({ request: { command } }).request;
    expect(request).toEqual({ command });
  }
  expect(() => Schema.decodeUnknownSync(TurnlessTool.parametersSchema)({
    request: { command: "actas.access.snapshot", seatId: "caller-selected" },
  })).toThrow();
});

it("no longer accepts the removed grants.json commands", () => {
  for (const request of [
    { command: "actas.grants.reload", key: "reload-1" },
    { command: "actas.grants.reload", key: "reload-1", preview: true },
    { command: "actas.grants.list" },
    { command: "actas.grants.path.set", path: "/private/var/tmp/grants.json" },
  ]) expect(() => Schema.decodeUnknownSync(TurnlessTool.parametersSchema)({ request })).toThrow();
});

it("accepts only the explicit runner-custody adopt or complete-replacement shapes", () => {
  const adopt = Schema.decodeUnknownSync(TurnlessTool.parametersSchema)({
    request: { command: "actas.runners.custody", action: "adopt" },
  }).request;
  expect(adopt).toEqual({ command: "actas.runners.custody", action: "adopt" });
  const replace = Schema.decodeUnknownSync(TurnlessTool.parametersSchema)({
    request: { command: "actas.runners.custody", action: "replace",
      runners: { exporter: { connection: "shared", path: "/var/tmp/turnless/exporter.json", minutes: 10 } } },
  }).request;
  expect(replace).toMatchObject({ action: "replace", runners: { exporter: { minutes: 10 } } });
  expect(() => Schema.decodeUnknownSync(TurnlessTool.parametersSchema)({
    request: { command: "actas.runners.custody", action: "replace", runners: {}, extra: true },
  })).toThrow();
});

it("accepts only an Infra seat-bearer adopt or rotate command with a source file path", () => {
  for (const action of ["adopt", "rotate"] as const) {
    const request = Schema.decodeUnknownSync(TurnlessTool.parametersSchema)({
      request: { command: "actas.seatBearer.custody", action, path: "/private/var/tmp/actas-seat.json" },
    }).request;
    expect(request).toEqual({ command: "actas.seatBearer.custody", action, path: "/private/var/tmp/actas-seat.json" });
  }
  expect(() => Schema.decodeUnknownSync(TurnlessTool.parametersSchema)({
    request: { command: "actas.seatBearer.custody", action: "adopt", path: "/private/var/tmp/actas-seat.json", token: "secret" },
  })).toThrow();
});

it("returns only the safe receipt from a successful seat-bearer adoption", () => {
  expect(safeSeatBearerCustodyResult({ adopted: true, seatId: "seat-123", fingerprint: "a".repeat(20), token: "secret" }))
    .toEqual({ adopted: true, seatId: "seat-123", fingerprint: "a".repeat(20) });
  expect(safeSeatBearerCustodyResult({ adopted: true, seatId: "seat-123", fingerprint: "bad", credential: "secret" }))
    .toBeUndefined();
});

it("accepts an Infra seat-bearer issue with no path and an optional binding id", () => {
  for (const request of [
    { command: "actas.seatBearer.custody", action: "issue" },
    { command: "actas.seatBearer.custody", action: "issue", bindingId: "f0000002-0000-4000-9000-000000000002" },
    { command: "actas.seatBearer.custody", action: "issue", seatId: "seat-turnless-owner" },
  ]) expect(Schema.decodeUnknownSync(TurnlessTool.parametersSchema)({ request }).request).toEqual(request);
  for (const request of [
    { command: "actas.seatBearer.custody", action: "issue", path: "/private/var/tmp/actas-seat.json" },
    { command: "actas.seatBearer.custody", action: "issue", credential: "secret" },
  ]) expect(() => Schema.decodeUnknownSync(TurnlessTool.parametersSchema)({ request })).toThrow();
});

it("returns only identifiers, expiry and a fingerprint from a seat-bearer issue", () => {
  const receipt = { issued: true, seatId: "seat-123", bindingId: "binding-1", credentialId: "credential-1",
    expiresAt: 1_800_000_000_000, fingerprint: "a".repeat(20) };
  expect(safeSeatBearerIssueResult({ ...receipt, credential: "actas_s_secret", token: "secret" })).toEqual(receipt);
  expect(safeSeatBearerIssueResult({ ...receipt, fingerprint: "actas_s_secret" })).toBeUndefined();
  expect(safeSeatBearerIssueResult({ ...receipt, expiresAt: "soon" })).toBeUndefined();
});

it("rejects unapproved ActAs management query parameters", () => {
  expect(() =>
    Schema.decodeUnknownSync(TurnlessTool.parametersSchema)({
      request: {
        command: "actas.management.request",
        resource: "domains",
        method: "GET",
        query: { ownerId: "owner-1", token: "not-allowed" },
      },
    }),
  ).toThrow();
});

it("returns DNS record fields for domains while continuing to remove credentials", () => {
  expect(
    safeManagementResult(
      {
        domains: [
          {
            domain: "example-shop.app",
            token: "never-return",
            records: [
              {
                type: "TXT",
                name: "_verify.example-shop.app",
                value: "public-dns-value",
                priority: 10,
                password: "never-return",
              },
            ],
          },
        ],
      },
      true,
    ),
  ).toEqual({
    domains: [
      {
        domain: "example-shop.app",
        records: [
          { type: "TXT", name: "_verify.example-shop.app", value: "public-dns-value", priority: 10 },
        ],
      },
    ],
  });
  expect(
    safeManagementResult({
      domain: "example-shop.app",
      records: [{ value: "not-in-domain-response" }],
    }),
  ).toEqual({ domain: "example-shop.app" });
});

it("sanitizes sending policy results and keeps only the intended issued-client receipt", () => {
  expect(
    safeManagementResult({
      canSend: true,
      pausedReason: null,
      today: 2,
      dailyCap: 50,
      token: "hidden",
    }),
  ).toEqual({ canSend: true, pausedReason: null, today: 2, dailyCap: 50 });
  expect(
    safeManagementResult({
      id: "client_1",
      scopes: ["emails:send"],
      path: "/acme/actas/SEND_KEY",
      token: "hidden",
    }),
  ).toEqual({ id: "client_1", scopes: ["emails:send"], path: "/acme/actas/SEND_KEY" });
});

it("preserves bounded binding inventory metadata while excluding credential fields", () => {
  expect(safeManagementResult({
    schemaVersion: 1, guardVersion: "agent-access-v1", ownerId: "owner-1", table: "binding", offset: 0,
    pageSize: 500, pageRows: 1, totalRows: 1, nextOffset: null, complete: true,
    consistency: "page-only-repeat-full-traversal", policyRevision: 2, policyDigest: "digest",
    rows: [{ binding_id: "b_1", owner_id: "owner-1", installation_id: "i_1", seat_id: "s_1",
      identity_id: "a_1", status: "active", created_at: "2026-10-23T00:00:00Z", revoked_at: null,
      identity_owner_id: "owner-1", identity_product_id: null, identity_status: "active", token: "hidden" }],
    tuples: ["tuple"], pageDigest: "page-digest", bearer: "hidden",
  })).toEqual({
    schemaVersion: 1, guardVersion: "agent-access-v1", ownerId: "owner-1", table: "binding", offset: 0,
    pageSize: 500, pageRows: 1, totalRows: 1, nextOffset: null, complete: true,
    consistency: "page-only-repeat-full-traversal", policyRevision: 2, policyDigest: "digest",
    rows: [{ binding_id: "b_1", owner_id: "owner-1", installation_id: "i_1", seat_id: "s_1",
      identity_id: "a_1", status: "active", created_at: "2026-10-23T00:00:00Z", revoked_at: null,
      identity_owner_id: "owner-1", identity_product_id: null, identity_status: "active" }],
    tuples: ["tuple"], pageDigest: "page-digest",
  });
});

it("keeps client resourceIds and identity mailbox metadata", () => {
  expect(
    safeManagementResult({
      items: [{ id: "client_1", resourceIds: ["eml_1", "*"], secret: "hidden" }],
      mailbox: { resourceId: "eml_1", address: "a@mail.actas.dev", token: "hidden" },
    }),
  ).toEqual({
    items: [{ id: "client_1", resourceIds: ["eml_1", "*"] }],
    mailbox: { resourceId: "eml_1", address: "a@mail.actas.dev" },
  });
});

it("rejects unknown fields on every command, naming them", () => {
  type Variant = {
    readonly propertySignatures: ReadonlyArray<{
      readonly name: string;
      readonly type: { readonly literal?: unknown };
    }>;
  };
  const schema = TurnlessTool.parametersSchema as unknown as {
    readonly fields: {
      readonly request: { readonly ast: { readonly types: ReadonlyArray<Variant> } };
    };
  };
  const commands = schema.fields.request.ast.types.map((variant) => {
    const properties = Object.fromEntries(variant.propertySignatures.map(({ name }) => [name, {}]));
    const command = variant.propertySignatures.find(({ name }) => name === "command")?.type.literal;
    return { command, properties: { ...properties, command: { const: command } } };
  });
  const union = { anyOf: commands };

  for (const { command } of commands) {
    expect(findUnknownMcpInputProperty(union, { command, bogus: 1 }, "$.request")).toBe(
      "$.request.bogus",
    );
  }
  expect(
    findUnknownMcpInputProperty(
      union,
      {
        command: "schedule.get",
        id: "memory-duplicate-todos-weekly",
        bogus: 1,
      },
      "$.request",
    ),
  ).toBe("$.request.bogus");
  expect(
    findUnknownMcpInputProperty(
      union,
      {
        command: "task.dispose",
        id: "task-1",
        state: "done",
      },
      "$.request",
    ),
  ).toBe("$.request.state");
  expect(
    findUnknownMcpInputProperty(
      union,
      { command: "notes.write", text: "x", mode: "append" },
      "$.request",
    ),
  ).toBe("$.request.mode");
  expect(
    findUnknownMcpInputProperty(union, { command: "notes.write", text: "x", extra: 1 }, "$"),
  ).toBe("$.extra");
});

it("names every missing required field at once, on the served schema", () => {
  const served = Tool.getJsonSchema(TurnlessTool) as Parameters<
    typeof findMissingMcpInputProperties
  >[0];
  const missing = (request: Record<string, unknown>) =>
    findMissingMcpInputProperties(served, { request });
  expect(missing({ command: "decision.record" })).toEqual(["$.request.key", "$.request.text"]);
  // decidedBy is optional: left out, the decision is the calling seat's own.
  expect(missing({ command: "decision.record", key: "k", text: "Ship." })).toEqual([]);
  expect(missing({ command: "task.assign", key: "k", title: "T" })).toEqual([
    "$.request.id",
    "$.request.body",
    "$.request.owner",
    "$.request.summary",
  ]);
  expect(missing({ command: "task.cancel", id: "task-1" })).toEqual([
    "$.request.key",
    "$.request.expectedVersion",
    "$.request.reason",
  ]);
  expect(missing({ command: "task.answer", id: "task-1" })).toEqual([
    "$.request.key",
    "$.request.expectedVersion",
    "$.request.questionId",
    "$.request.answer",
  ]);
  // An owner's dispose needs only the task; an unknown command is left to the decoder.
  expect(missing({ command: "task.dispose", id: "task-1", outcome: "done" })).toEqual([]);
  expect(missing({ command: "no.such.command" })).toEqual([]);
  expect(findMissingMcpInputProperties(served, {})).toEqual(["$.request"]);
});

it("passes free-form bodies through and still names excess fields, on the served schema", () => {
  const served = Tool.getJsonSchema(TurnlessTool) as Parameters<
    typeof findUnknownMcpInputProperty
  >[0];
  expect(
    findUnknownMcpInputProperty(served, {
      request: {
        command: "actas.management.request",
        resource: "identities",
        method: "POST",
        body: {
          name: "Turnless QA",
          ownerId: "owner-1",
          productId: null,
          localPart: "turnless-qa",
        },
      },
    }),
  ).toBeUndefined();
  expect(
    findUnknownMcpInputProperty(served, {
      request: {
        command: "actas.management.request",
        resource: "identities",
        method: "POST",
        body: {},
        bogus: 1,
      },
    }),
  ).toBe("$.request.bogus");
  expect(
    findUnknownMcpInputProperty(served, {
      request: { command: "task.dispose", id: "t", state: "done" },
    }),
  ).toBe("$.request.state");
});


it("preserves agent-access inventory login-parent metadata while dropping secrets", () => {
  const row = {
    management_id: "management_opaque_1",
    management_parent_exists: false,
    created_at: "2026-10-25T00:00:00Z",
    expires_at: "2026-10-25T00:15:00Z",
  };
  expect(safeManagementResult({ rows: [{ ...row, token: "hidden", secret: "hidden" }] }))
    .toEqual({ rows: [row] });
});
