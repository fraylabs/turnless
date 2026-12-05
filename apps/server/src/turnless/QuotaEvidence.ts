// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import {
  isConfirmedQuotaFailure,
  isConfirmedSignInFailure,
  ProviderDriverKind,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const encodeQuotaEvidence = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      provider: Schema.String,
      message: Schema.String,
    }),
  ),
);

const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      provider: ProviderDriverKind,
      message: Schema.optional(Schema.String),
      errorClass: Schema.optional(Schema.String),
    }),
  ),
);

function classify(
  payloads: readonly string[],
  sessionPayload: string | null,
  confirmed: typeof isConfirmedQuotaFailure,
): 1 | 0 | null {
  let known = false;
  for (const payload of [...payloads, ...(sessionPayload === null ? [] : [sessionPayload])]) {
    const decoded = decode(payload);
    if (Option.isNone(decoded)) continue;
    const evidence = decoded.value;
    if (evidence.message === undefined && evidence.errorClass === undefined) continue;
    known = true;
    if (
      confirmed({
        provider: evidence.provider,
        message: evidence.message ?? "",
        ...(evidence.errorClass === undefined ? {} : { errorClass: evidence.errorClass }),
      })
    )
      return 1;
  }
  return known ? 0 : null;
}

/** The same evidence classification is used by admission and Board observation.
 * Session evidence must already be scoped to the failed turn and timestamp. */
export function classifyQuotaEvidence(
  payloads: readonly string[],
  sessionPayload: string | null,
): 1 | 0 | null {
  return classify(payloads, sessionPayload, isConfirmedQuotaFailure);
}

/** A turn refused because its account is signed out or its credentials are invalid. */
export function classifySignInEvidence(payloads: readonly string[]): 1 | 0 | null {
  return classify(payloads, null, isConfirmedSignInFailure);
}
