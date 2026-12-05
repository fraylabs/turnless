import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  InboxDeliveryStatus,
  OrchestrationAdmissionsPausedError,
  OrchestrationThreadNotIdleError,
  EnvironmentAuthInvalidError,
  EnvironmentInternalError,
  EnvironmentOperationForbiddenError,
  EnvironmentRequestInvalidError,
  EnvironmentResourceNotFoundError,
  EnvironmentScopeRequiredError,
} from "./environmentHttp.ts";

const traceId = "trace-1";
const decodeMaintenanceError = Schema.decodeUnknownSync(OrchestrationAdmissionsPausedError);

describe("environment HTTP errors", () => {
  it("explains a maintenance rejection after decoding the wire error", () => {
    const error = decodeMaintenanceError({
      _tag: "OrchestrationAdmissionsPausedError",
      commandId: "maintenance-test",
      generation: 2,
      noWrite: true,
    });
    expect(error.message).toContain("paused for maintenance");
    expect(error.message).toContain("not sent");
    expect(error.noWrite).toBe(true);
  });

  // A client squashes the cause and shows `message`; an empty one becomes a generic
  // "The environment request failed." that names nothing the reader can act on.
  it("each carries a message that names its reason", () => {
    const errors = [
      new EnvironmentRequestInvalidError({
        code: "invalid_request",
        reason: "invalid_command",
        traceId,
      }),
      new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: "missing_credential",
        traceId,
      }),
      new EnvironmentScopeRequiredError({
        code: "insufficient_scope",
        requiredScope: "orchestration:read",
        traceId,
      }),
      new EnvironmentOperationForbiddenError({
        code: "operation_forbidden",
        reason: "current_session_revoke_not_allowed",
        traceId,
      }),
      new EnvironmentResourceNotFoundError({
        code: "not_found",
        reason: "thread_not_found",
        traceId,
      }),
      new EnvironmentInternalError({
        code: "internal_error",
        reason: "orchestration_snapshot_failed",
        traceId,
      }),
    ] as const;
    const details = [
      "invalid_command",
      "missing_credential",
      "orchestration:read",
      "current_session_revoke_not_allowed",
      "thread_not_found",
      "orchestration_snapshot_failed",
    ];
    errors.forEach((error, index) => {
      expect(error.message).toContain(details[index]);
    });
  });
});

describe("inbox status wire boundary", () => {
  const decode = Schema.decodeUnknownOption(InboxDeliveryStatus);
  it("refuses invented states and invalid counters", () => {
    const base = {
      state: "off",
      problems: [],
      heartbeat: 0,
    };
    expect(decode(base)._tag).toBe("Some");
    for (const value of [
      { ...base, state: "healthy" },
      { ...base, heartbeat: -1 },
      { ...base, heartbeat: 1.5 },
      { ...base, problems: [{ cause: "missing fix field" }] },
    ])
      expect(decode(value)._tag).toBe("None");
  });

  it("keeps a problem's code and raw detail, and decodes problems without them", () => {
    const status = {
      state: "problem",
      problems: [
        {
          cause: "Example Owner hasn't received a message since 09:00 (2 attempts).",
          code: "turnless-server-connecting",
          detail: "turnless-server-connecting",
          fix: { id: "session:thread-1", label: "Restart agent" },
        },
        { cause: "Delivery paused", fix: null },
      ],
      heartbeat: 3,
    };
    expect(Schema.decodeUnknownSync(InboxDeliveryStatus)(status)).toEqual(status);
  });
});

it("keeps executor refusal distinct from content drift across the wire", () => {
  const decode = Schema.decodeUnknownSync(OrchestrationThreadNotIdleError);
  for (const reason of ["inbox-executor-unavailable", "inbox-source-changed"] as const) {
    const wire = {
      _tag: "OrchestrationThreadNotIdleError",
      commandId: "bounded-refusal",
      threadId: "recipient",
      noWrite: true,
      reason,
    };
    expect(decode(JSON.parse(JSON.stringify(wire)))).toMatchObject(wire);
  }
  expect(() =>
    decode({
      _tag: "OrchestrationThreadNotIdleError",
      commandId: "bounded-refusal",
      threadId: "recipient",
      noWrite: true,
      reason: "private holder path / command / environment",
    }),
  ).toThrow();
});
