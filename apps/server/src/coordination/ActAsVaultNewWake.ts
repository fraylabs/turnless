// @effect-diagnostics globalFetchInEffect:off - narrow native request to Electron's inherited custody broker, as the roster keepalive does.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ServerConfig } from "../config.ts";

/**
 * When the user saves a key in ActAs without a path, ActAs saves it under /new/ and sends a signal. While host custody is loaded,
 * wait on that signal with the custody seat's seat bearer and wake the custody seat once per new key to file it. Custody
 * names the seat that waited; that seat (its custody owner) is the one woken.
 */
/** Back off after a refusal, a network failure or a wake that could not be queued. */
export const ACTAS_VAULT_NEW_RETRY_MS = 3 * 60_000;
/** Custody isn't loaded yet: ask again at the roster keepalive's check pace. */
export const ACTAS_VAULT_NEW_IDLE_MS = 30_000;

/** Only path, note and time: the event never carries a value. */
export type VaultNewEvent = { readonly path: string; readonly note?: string; readonly occurredAt: string };
export type VaultNewWaitOutcome =
  | { readonly kind: "matched" | "pending"; readonly cursor: number; readonly events: ReadonlyArray<VaultNewEvent>;
      /** The custody seat whose bearer waited. */
      readonly seatId?: string }
  | { readonly kind: "not-loaded" }
  | { readonly kind: "denied" | "unavailable"; readonly status?: number };

export const vaultNewWakeBody = (event: VaultNewEvent) =>
  `The user added ${event.path}${event.note ? ": " + event.note : ""}; file it using your company’s vault rules and the vault move command.\nSaved ${event.occurredAt}.`;

/** The custody reply as an outcome; any other field is dropped here too. */
export function custodyVaultNewOutcome(status: number, body: unknown): VaultNewWaitOutcome {
  const value = typeof body === "object" && body !== null ? (body as Record<string, unknown>).result : undefined;
  if (status < 200 || status >= 300 || typeof value !== "object" || value === null) return { kind: "unavailable" };
  const result = value as Record<string, unknown>;
  if (result.waited === false)
    return { kind: result.reason === "not-loaded" || result.reason === "denied" ? result.reason : "unavailable",
      ...(Number.isSafeInteger(result.status) ? { status: Number(result.status) } : {}) };
  if (result.waited !== true || (result.status !== "matched" && result.status !== "pending") ||
    !Number.isSafeInteger(result.cursor) || !Array.isArray(result.events)) return { kind: "unavailable" };
  const events = result.events.flatMap((event: unknown) => {
    if (typeof event !== "object" || event === null) return [];
    const { path, note, occurredAt } = event as Record<string, unknown>;
    return typeof path === "string" && typeof occurredAt === "string"
      ? [{ path, ...(typeof note === "string" && note ? { note } : {}), occurredAt }] : [];
  });
  const seatId = typeof result.seatId === "string" && result.seatId.length > 0 && result.seatId.length <= 200
    ? result.seatId : undefined;
  return { kind: result.status, cursor: Number(result.cursor), events, ...(seatId === undefined ? {} : { seatId }) };
}

/**
 * The loop: no cursor at first, so ActAs starts at its latest event and a restart replays nothing; afterwards
 * always the returned cursor. Matched wakes once per event; the cursor moves only after every wake is queued, and
 * each wake has a stable id, so a retry re-sends nothing. One log line per step change; it never stops for good.
 */
export const runActAsVaultNewWake = (deps: {
  readonly wait: (cursor: number | undefined) => Effect.Effect<VaultNewWaitOutcome>;
  readonly wake: (event: VaultNewEvent, seatId: string | undefined) => Effect.Effect<void, unknown>;
}): Effect.Effect<never> => {
  let cursor: number | undefined;
  let last: string | undefined;
  const note = (step: string, fields: Record<string, unknown> = {}) => {
    if (step === last) return Effect.void;
    last = step;
    return step === "waiting" || step === "not-loaded"
      ? Effect.logInfo("turnless.actas.vault-new-wake", { step, ...fields })
      : Effect.logWarning("turnless.actas.vault-new-wake", { step, ...fields });
  };
  const step: Effect.Effect<void> = Effect.gen(function* () {
    const outcome = yield* deps.wait(cursor);
    if (outcome.kind === "not-loaded") {
      yield* note("not-loaded");
      return yield* Effect.sleep(ACTAS_VAULT_NEW_IDLE_MS);
    }
    if (!("cursor" in outcome)) {
      yield* note(outcome.kind === "denied" ? "wait-denied" : "wait-unavailable",
        outcome.status === undefined ? {} : { status: outcome.status });
      return yield* Effect.sleep(ACTAS_VAULT_NEW_RETRY_MS);
    }
    for (const event of outcome.kind === "matched" ? outcome.events : []) {
      const woke = yield* deps.wake(event, outcome.seatId).pipe(Effect.as(true), Effect.orElseSucceed(() => false));
      if (!woke) {
        yield* note("wake-failed");
        return yield* Effect.sleep(ACTAS_VAULT_NEW_RETRY_MS);
      }
    }
    cursor = outcome.cursor;
    yield* note("waiting");
  }).pipe(Effect.catchCause(() => note("wait-failed").pipe(Effect.andThen(Effect.sleep(ACTAS_VAULT_NEW_RETRY_MS)))));
  return Effect.forever(step);
};

/** The live loop through the desktop custody broker. No broker (not the desktop app): nothing runs. */
export const makeActAsVaultNewWake = Effect.fn("Turnless.makeActAsVaultNewWake")(function* (input: {
  readonly wake: (event: VaultNewEvent, seatId: string | undefined) => Effect.Effect<void, unknown>;
}) {
  const broker = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig))?.actasCustody;
  if (!broker) return Effect.void as Effect.Effect<void>;
  const wait = (cursor: number | undefined): Effect.Effect<VaultNewWaitOutcome> =>
    Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({ operation: "vault-new-wait",
      ...(cursor === undefined ? {} : { cursor }) }).pipe(
      Effect.flatMap((body) => Effect.tryPromise(async () => {
        // The capability and the custody reply never reach logs; only the step does.
        const response = await fetch(broker.url, {
          method: "POST", headers: { Authorization: "Bearer " + broker.token, "Content-Type": "application/json" },
          body, signal: AbortSignal.timeout(90_000), redirect: "error",
        });
        return custodyVaultNewOutcome(response.status, await response.json().catch(() => undefined));
      })),
      Effect.orElseSucceed(() => ({ kind: "unavailable" as const })),
    );
  return runActAsVaultNewWake({ wait, wake: input.wake }) as Effect.Effect<void>;
});
