// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as Schema from "effect/Schema";
import { ProviderInstanceId } from "./providerInstance.ts";

/**
 * Payloads of the `provider.*.failed` and `provider.capacity.waiting` thread
 * activities. `OrchestrationThreadActivity.payload` stays `Unknown`; these are
 * what the server writes and what delivery and the UI may decode. Fields added
 * later are optional, so rows written by older builds still decode.
 */

/** Why a turn that needs the Turnless tool was refused before anything was sent. */
export const TurnlessToolReadinessCode = Schema.Literals([
  // The provider is still connecting the `t3-code` MCP server.
  "turnless-server-connecting",
  // `t3-code` failed to connect and reconnecting it did not help.
  "turnless-server-disconnected",
  // The session lists no `t3-code` server.
  "turnless-server-missing",
  "turnless-tool-not-registered",
  "session-tool-inventory-unavailable",
  "session-tool-inventory-unsupported",
  "host-tool-attachment-missing",
  "current-session-tool-unverified",
  "provider-instance-unavailable",
  "provider-instance-disabled",
  // Written before 0.0.132 split it into connecting, disconnected and missing.
  "turnless-server-unavailable",
]);
export type TurnlessToolReadinessCode = typeof TurnlessToolReadinessCode.Type;

export const ProviderFailureActivityPayload = Schema.Struct({
  /** The raw failure text. Delivery compares it, so it is never reworded for people. */
  detail: Schema.String,
  /** A `TurnlessToolReadinessCode` or the error's `_tag`. Absent before 0.0.132. */
  code: Schema.optionalKey(Schema.String),
  requestId: Schema.optionalKey(Schema.String),
  /** Nothing reached the provider, so the same work can be sent again. */
  safeToRetry: Schema.optionalKey(Schema.Literal(true)),
  /** Refused because the Turnless tool wasn't ready; `code` says why. */
  toolReadinessBlocked: Schema.optionalKey(Schema.Literal(true)),
});
export type ProviderFailureActivityPayload = typeof ProviderFailureActivityPayload.Type;

/** Why account capacity admission is holding a turn. */
export const ProviderCapacityWaitReason = Schema.Literals([
  "capacity-unknown",
  "no-compatible-account",
  "capacity-exhausted",
  "waiting-for-subscription-quota",
]);
export type ProviderCapacityWaitReason = typeof ProviderCapacityWaitReason.Type;

/** What keeps the wait from clearing on the accounts that could run the turn. */
export const ProviderCapacityBlockerKind = Schema.Literals([
  "probe-failed",
  "signed-out",
  "model-not-offered",
  "over-quota",
]);
export type ProviderCapacityBlockerKind = typeof ProviderCapacityBlockerKind.Type;

export const ProviderCapacityBlocker = Schema.Struct({
  kind: ProviderCapacityBlockerKind,
  /** Raw text behind the blocker, such as a probe's error message. */
  detail: Schema.optionalKey(Schema.String),
  /** Exact signed-out account to reopen from a pooled wait. */
  providerInstanceId: Schema.optionalKey(ProviderInstanceId),
});
export type ProviderCapacityBlocker = typeof ProviderCapacityBlocker.Type;

export const ProviderCapacityWaitingActivityPayload = Schema.Struct({
  reason: ProviderCapacityWaitReason,
  /** Epoch milliseconds of the next known reset, or null when none is known. */
  nextCheckAt: Schema.NullOr(Schema.Number),
  /** Absent before 0.0.132. */
  blocker: Schema.optionalKey(ProviderCapacityBlocker),
  /** The held turn-start request's event and message. */
  eventId: Schema.optionalKey(Schema.String),
  requestId: Schema.optionalKey(Schema.String),
  /** The quota-failed turn whose work is waiting to be resumed elsewhere. */
  failedTurnId: Schema.optionalKey(Schema.String),
  /** Why that failed turn stopped on its account. */
  cause: Schema.optionalKey(Schema.Literals(["usage-limit", "signed-out"])),
});
export type ProviderCapacityWaitingActivityPayload =
  typeof ProviderCapacityWaitingActivityPayload.Type;
