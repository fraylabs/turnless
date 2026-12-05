// @effect-diagnostics globalFetchInEffect:off - narrow native request to Electron's inherited custody broker, as Add secret does.
import type {
  TurnlessExtensionActionInput,
  TurnlessExtensionActionResult,
  TurnlessExtensionManifestResult,
  TurnlessExtensionScreenInput,
  TurnlessExtensionScreenResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ServerConfig } from "../config.ts";
import { secretsAddNotLoaded } from "./secretsAdd.ts";

/**
 * Extension screens (docs/turnless-extension-blocks.md): the phone asks here, the desktop's custody
 * calls ActAs with its own key, and the JSON passes through for the phone to validate. Params and
 * form input are never logged or traced.
 */
export const extensionNotHere = "Extensions need Turnless on the Mac with ActAs connected.";
export const extensionNotLoaded = secretsAddNotLoaded;
export const extensionUnreachable =
  "ActAs could not be reached. Check the configured API and try again.";
export const extensionMacUnreachable = "Turnless on the Mac didn't answer.";
export const extensionInvalid = "ActAs returned an invalid response.";
export const extensionTooLarge = "ActAs returned too large a screen.";
const MAX_JSON_BYTES = 64 * 1024;

export type ExtensionOutcome = "ok" | "refused" | "not-loaded" | "unreachable";
export interface ExtensionRecord {
  readonly extension: string;
  readonly screen: string;
  readonly action: string;
  readonly outcome: ExtensionOutcome;
  readonly httpStatus: number | null;
  readonly code: string | null;
}

/** One `turnless.extension` span per call: ids, outcome, ActAs's status and code. Never params or input. */
export const recordExtension = (record: ExtensionRecord) =>
  Effect.withSpan(Effect.void, "turnless.extension", {
    attributes: {
      "extension.id": record.extension,
      "extension.screen": record.screen,
      "extension.action": record.action,
      "extension.outcome": record.outcome,
      "extension.http_status": record.httpStatus ?? "",
      "extension.code": record.code ?? "",
    },
  });

type Outcome = { data: unknown; reason: null } | { data: null; reason: string };
type Call = Omit<ExtensionRecord, "outcome" | "httpStatus" | "code">;

const CODE = /^[a-z][a-z0-9_]{0,31}$/;

/** Custody's reply as data or a plain reason, with the record it leaves. */
export function custodyExtensionResult(
  status: number | null,
  body: unknown,
): { outcome: Outcome; record: Omit<ExtensionRecord, keyof Call> } {
  const fail = (
    reason: string,
    outcome: ExtensionOutcome,
    httpStatus: number | null = null,
    code: string | null = null,
  ) => ({
    outcome: { data: null, reason } as Outcome,
    record: { outcome, httpStatus, code },
  });
  if (status === null) return fail(extensionMacUnreachable, "unreachable");
  const reply = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const result =
    typeof reply.result === "object" && reply.result !== null
      ? (reply.result as Record<string, unknown>)
      : undefined;
  if (status < 200 || status >= 300 || !result) return fail(extensionInvalid, "refused");
  const actasStatus =
    typeof result.status === "number" && Number.isInteger(result.status) ? result.status : null;
  if (result.ok === true) {
    if (result.data === undefined) return fail(extensionInvalid, "refused", actasStatus);
    if (new TextEncoder().encode(JSON.stringify(result.data)).length > MAX_JSON_BYTES)
      return fail(extensionTooLarge, "refused", actasStatus);
    return {
      outcome: { data: result.data, reason: null },
      record: { outcome: "ok", httpStatus: actasStatus, code: null },
    };
  }
  if (result.reason === "not-loaded") return fail(extensionNotLoaded, "not-loaded");
  if (result.reason === "unreachable") return fail(extensionUnreachable, "unreachable");
  if (result.reason === "invalid" || actasStatus === null)
    return fail(extensionInvalid, "refused", actasStatus);
  const code = typeof result.code === "string" && CODE.test(result.code) ? result.code : null;
  // ActAs's own message and code when it sent them; the record keeps the code only.
  const message =
    typeof result.message === "string" && result.message.trim() && result.message.length <= 2000
      ? result.message.trim()
      : null;
  return fail(
    message
      ? message + " (" + (code ?? "HTTP " + actasStatus) + ")"
      : "ActAs refused it (HTTP " + actasStatus + (code ? ", " + code : "") + ").",
    "refused",
    actasStatus,
    code,
  );
}

const callCustody = Effect.fn("Turnless.extensionCall")(function* (
  call: Call,
  request: Record<string, unknown>,
) {
  const broker = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig))?.actasCustody;
  if (!broker) {
    yield* recordExtension({ ...call, outcome: "unreachable", httpStatus: null, code: null });
    return { data: null, reason: extensionNotHere } as Outcome;
  }
  const body = JSON.stringify({ operation: "extension", extension: call.extension, ...request });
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
  const { outcome, record } = custodyExtensionResult(reply?.status ?? null, reply?.body);
  yield* recordExtension({ ...call, ...record });
  return outcome;
});

export const extensionManifest = () =>
  callCustody({ extension: "actas", screen: "", action: "" }, { call: "manifest" }).pipe(
    Effect.map(({ data, reason }): TurnlessExtensionManifestResult => ({ manifest: data, reason })),
  );

export const extensionScreen = (input: TurnlessExtensionScreenInput) =>
  callCustody(
    { extension: input.extension, screen: input.screen, action: "" },
    { call: "screen", screen: input.screen, ...(input.params ? { params: input.params } : {}) },
  ).pipe(Effect.map(({ data, reason }): TurnlessExtensionScreenResult => ({ screen: data, reason })));

export const extensionAction = (input: TurnlessExtensionActionInput) =>
  callCustody(
    { extension: input.extension, screen: "", action: input.action },
    { call: "action", action: input.action, input: input.input },
  ).pipe(Effect.map(({ data, reason }): TurnlessExtensionActionResult => ({ reply: data, reason })));
