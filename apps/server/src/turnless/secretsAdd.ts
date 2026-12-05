// @effect-diagnostics globalFetchInEffect:off - narrow native request to Electron's inherited custody broker, as the vault-new wake does.
import { VAULT_ACCOUNT_REQUIRED, type TurnlessSecretsAddInput, type TurnlessSecretsAddResult } from "@t3tools/contracts";
import { probeVaultAccount } from "../coordination/VaultAvailability.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ServerConfig } from "../config.ts";

/**
 * The user adds a secret from the phone or the Mac. The value and optional note go one way
 * through the desktop's ActAs custody, as the user's management principal, into /new/; ActAs wakes
 * the custody seat to file it. Only the path comes back. The value is never logged, traced or returned.
 */
export const secretsAddNotHere = VAULT_ACCOUNT_REQUIRED;
export const secretsAddNotLoaded =
  "ActAs isn't unlocked on the Mac yet. Open Turnless on the Mac, then try again.";
export const secretsAddFailed = "ActAs didn't save it.";

const saved = (path: string): TurnlessSecretsAddResult => ({ path, reason: null });
const refused = (reason: string): TurnlessSecretsAddResult => ({ path: null, reason });

/** The custody reply as a result; any other field, and any echo of the value, is dropped here. */
export function custodySecretsAddResult(status: number, body: unknown): TurnlessSecretsAddResult {
  const reply = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const result =
    typeof reply.result === "object" && reply.result !== null
      ? (reply.result as Record<string, unknown>)
      : undefined;
  if (status >= 200 && status < 300 && result) {
    if (result.saved === true && typeof result.path === "string" && result.path.startsWith("/new/"))
      return saved(result.path);
    if (result.saved === false && result.reason === "not-loaded")
      return refused(secretsAddNotLoaded);
  }
  // Custody only sends back its own fixed sentences, never the request body.
  return refused(
    typeof reply.error === "string" && reply.error.startsWith("ActAs ")
      ? reply.error
      : secretsAddFailed,
  );
}

export type SecretsAddOutcome = "saved" | "refused" | "not-loaded" | "unreachable";
export interface SecretsAddRecord {
  readonly outcome: SecretsAddOutcome;
  readonly httpStatus: number | null;
  readonly code: string | null;
}

/** Custody's fixed refusal sentence carries ActAs's own HTTP status and code. */
const ACTAS_REFUSAL = /^ActAs refused it \(HTTP (\d{3})(?:, ([a-z][a-z0-9_]{0,31}))?\)\.$/;

/**
 * What one attempt did, for the local record: the outcome, an HTTP status and ActAs's code.
 * Never the value, the note, the path or any header. A null status means no custody reply.
 */
export function secretsAddRecord(status: number | null, body: unknown): SecretsAddRecord {
  if (status === null) return { outcome: "unreachable", httpStatus: null, code: null };
  const result = custodySecretsAddResult(status, body);
  if (result.path !== null) return { outcome: "saved", httpStatus: status, code: null };
  if (result.reason === secretsAddNotLoaded)
    return { outcome: "not-loaded", httpStatus: status, code: null };
  const refusal = result.reason?.match(ACTAS_REFUSAL);
  if (refusal)
    return { outcome: "refused", httpStatus: Number(refusal[1]), code: refusal[2] ?? null };
  if (result.reason?.startsWith("ActAs could not be reached"))
    return { outcome: "unreachable", httpStatus: status, code: null };
  return { outcome: "refused", httpStatus: status, code: null };
}

/** One `turnless.secrets.add` span per attempt: kept in server.trace.ndjson, unlike log lines. */
export const recordSecretsAdd = (record: SecretsAddRecord) =>
  Effect.withSpan(Effect.void, "turnless.secrets.add", {
    attributes: {
      "secrets.outcome": record.outcome,
      "secrets.http_status": record.httpStatus ?? "",
      "secrets.code": record.code ?? "",
    },
  });

export const addSecret = Effect.fn("Turnless.addSecret")(function* (
  input: TurnlessSecretsAddInput,
) {
  const broker = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig))?.actasCustody;
  if (!broker) {
    yield* recordSecretsAdd({ outcome: "unreachable", httpStatus: null, code: null });
    return refused(secretsAddNotHere);
  }
  const connected = yield* Effect.promise(() => probeVaultAccount(broker, 10_000));
  if (connected !== true) {
    yield* recordSecretsAdd({ outcome: "unreachable", httpStatus: null, code: null });
    return refused(connected === false ? secretsAddNotHere : secretsAddFailed);
  }
  const note = input.note?.trim();
  const body = JSON.stringify({
    operation: "secrets-add",
    value: input.value,
    ...(note ? { note } : {}),
  });
  const reply = yield* Effect.tryPromise(async () => {
    const response = await fetch(broker.url, {
      method: "POST",
      headers: { Authorization: "Bearer " + broker.token, "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(45_000),
      redirect: "error",
    });
    return { status: response.status, body: await response.json().catch(() => undefined) };
  }).pipe(Effect.orElseSucceed(() => null));
  yield* recordSecretsAdd(secretsAddRecord(reply?.status ?? null, reply?.body));
  return reply ? custodySecretsAddResult(reply.status, reply.body) : refused(secretsAddFailed);
});
