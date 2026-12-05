// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  ProviderCapacityWaitingActivityPayload,
  ProviderFailureActivityPayload,
  TurnlessToolReadinessCode,
} from "./providerActivity.ts";

const decodeFailure = Schema.decodeUnknownSync(ProviderFailureActivityPayload);
const decodeWaiting = Schema.decodeUnknownSync(ProviderCapacityWaitingActivityPayload);

describe("provider failure activity payload", () => {
  it("decodes rows written before codes existed, whose detail is the readiness code", () => {
    const legacy = {
      requestId: "message-1",
      detail: "turnless-server-unavailable",
      safeToRetry: true,
      toolReadinessBlocked: true,
    };
    expect(decodeFailure(legacy)).toEqual(legacy);
    expect(Schema.is(TurnlessToolReadinessCode)(legacy.detail)).toBe(true);
    expect(decodeFailure({ detail: "The app quit before this turn started" })).toEqual({
      detail: "The app quit before this turn started",
    });
  });

  it("keeps the code next to the raw detail", () => {
    const row = {
      requestId: "message-1",
      detail: "turnless-server-connecting",
      code: "turnless-server-connecting",
      safeToRetry: true,
      toolReadinessBlocked: true,
    };
    expect(decodeFailure(row)).toEqual(row);
    expect(Schema.is(TurnlessToolReadinessCode)(row.code)).toBe(true);
  });
});

describe("provider capacity waiting activity payload", () => {
  it("decodes rows written before blockers existed", () => {
    for (const legacy of [
      { eventId: "event-1", requestId: "message-1", reason: "capacity-unknown", nextCheckAt: null },
      {
        reason: "waiting-for-subscription-quota",
        nextCheckAt: 1_760_000_000_000,
        failedTurnId: "t",
      },
    ])
      expect(decodeWaiting(legacy)).toEqual(legacy);
  });

  it("keeps the blocker, with or without its raw detail", () => {
    for (const blocker of [
      { kind: "probe-failed", detail: "workspace routing discovery failed" },
      { kind: "signed-out" },
      { kind: "signed-out", providerInstanceId: "claudeAgent_work" },
    ]) {
      const row = {
        requestId: "message-1",
        reason: "capacity-unknown",
        nextCheckAt: null,
        blocker,
      };
      expect(decodeWaiting(row)).toEqual(row);
    }
  });

  it("refuses an invented blocker kind", () => {
    expect(() =>
      decodeWaiting({ reason: "capacity-unknown", nextCheckAt: null, blocker: { kind: "busy" } }),
    ).toThrow();
  });
});
