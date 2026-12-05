export interface PrivateInputAttemptResult {
  readonly accepted: boolean;
  readonly failed: boolean;
  readonly revokeConfirmed: boolean;
  readonly failureStep?: string;
  readonly providerCategory?: PrivateInputProviderFailureCategory;
  readonly providerErrorName?: "Error" | "TypeError" | "SyntaxError" | "AbortError" | "TimeoutError" | "ComputerUseSecretProviderFailure" | "OtherError";
  readonly providerErrorCode?: string;
  /** With CODE_LENGTH_NOT_ACCEPTED only: how many digits the mailed code had. Never the code. */
  readonly providerCodeLength?: number;
  readonly inboxQuery?: InboxQueryDiagnostics;
  readonly exitCode?: number;
  readonly stderrTail?: string;
}

export interface InboxQueryDiagnostics {
  readonly messagesScanned: number;
  readonly freshMessageCount: number;
  readonly senderMatchCount: number;
  readonly subjectMatchCount: number;
  readonly authenticatedSenderMatchCount: number;
  readonly codeMatchCount: number;
  readonly freshnessMatched: boolean;
  readonly senderMatched: boolean;
  readonly subjectMatched: boolean;
}

export type PrivateInputProviderFailureCategory = "connection_not_granted" | "management_connection_missing" | "actas_unavailable" |
  "actas_rejected" | "invalid_provider_response" | "provider_unavailable" | "unknown" | "host_vault_capability_missing" |
  "host_vault_unavailable" | "host_vault_rejected" | "mail_copy_unavailable" | "mail_lookup_unavailable" |
  "mail_lookup_rejected" | "mail_code_unavailable" | "mail_result_invalid" | "provider_lease_expired" | "connection_name_unknown" | "identity_missing";
const safeProviderCategories = new Set<PrivateInputProviderFailureCategory>([
  "connection_not_granted", "management_connection_missing", "actas_unavailable", "actas_rejected", "invalid_provider_response",
  "provider_unavailable", "unknown", "host_vault_capability_missing", "host_vault_unavailable", "host_vault_rejected",
  "mail_copy_unavailable", "mail_lookup_unavailable", "mail_lookup_rejected", "mail_code_unavailable", "mail_result_invalid",
  "provider_lease_expired", "connection_name_unknown", "identity_missing",
]);

function providerFailureCategory(cause: unknown): PrivateInputProviderFailureCategory | undefined {
  if (typeof cause !== "object" || cause === null || !("category" in cause)) return undefined;
  const category = cause.category;
  return typeof category === "string" && safeProviderCategories.has(category as PrivateInputProviderFailureCategory)
    ? category as PrivateInputProviderFailureCategory : undefined;
}

export function safeProviderErrorName(cause: unknown): PrivateInputAttemptResult["providerErrorName"] {
  if (!(cause instanceof Error)) return undefined;
  const allowed = new Set(["Error", "TypeError", "SyntaxError", "AbortError", "TimeoutError", "ComputerUseSecretProviderFailure"]);
  return allowed.has(cause.name) ? cause.name as NonNullable<PrivateInputAttemptResult["providerErrorName"]> : "OtherError";
}
const safeProviderErrorNames = new Set(["Error", "TypeError", "SyntaxError", "AbortError", "TimeoutError", "ComputerUseSecretProviderFailure"]);
function validatedProviderErrorName(value: unknown): PrivateInputAttemptResult["providerErrorName"] | undefined {
  if (typeof value !== "string") return undefined;
  return safeProviderErrorNames.has(value) ? value as NonNullable<PrivateInputAttemptResult["providerErrorName"]> : "OtherError";
}

const safeNetworkCodes = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "EPIPE", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_CLOSED", "UND_ERR_ABORTED", "UND_ERR_REQ_RETRY"]);
const safeHostVaultReasonCodes = new Set(["auth", "host_grant", "request_shape", "not_found", "field_missing", "upstream_rejected", "upstream_unavailable"]);
export function safeProviderErrorCode(cause: unknown, depth = 0): string | undefined {
  if (typeof cause !== "object" || cause === null) return undefined;
  // fetch throws TypeError("fetch failed") and keeps the network code on its cause.
  if (!("code" in cause)) return depth < 2 && "cause" in cause ? safeProviderErrorCode((cause as { cause?: unknown }).cause, depth + 1) : undefined;
  const code = (cause as { code?: unknown }).code;
  if (typeof code === "string" && safeNetworkCodes.has(code)) return code;
  if (typeof code === "string" && safeHostVaultReasonCodes.has(code)) return code;
  if (typeof code === "string" && /^HTTP_[45]\d\d$/.test(code)) return code;
  if (typeof code === "string" && /^LINK_[A-Z_]{1,32}$/.test(code)) return code;
  if (typeof code === "string" && ["CODE_NO_MAIL_AFTER", "CODE_SENDER_UNVERIFIED", "CODE_SENDER_MISMATCH", "CODE_SUBJECT_MISMATCH", "CODE_NO_TEXT_PART", "CODE_NO_PATTERN_MATCH", "CODE_MESSAGE_HELD", "CODE_LENGTH_NOT_ACCEPTED", "CODE_BEFORE_REQUEST", "CODE_FROM_FUTURE"].includes(code)) return code;
  if (typeof code === "number" && Number.isInteger(code) && code >= 400 && code <= 599) return `HTTP_${code}`;
  return undefined;
}

/** The digit count a CODE_LENGTH_NOT_ACCEPTED failure carries; only a whole number 4..12 passes. */
export function safeCodeLength(cause: unknown): number | undefined {
  if (typeof cause !== "object" || cause === null || !("codeLength" in cause)) return undefined;
  const length = (cause as { codeLength?: unknown }).codeLength;
  return typeof length === "number" && Number.isInteger(length) && length >= 4 && length <= 12 ? length : undefined;
}

function safeInboxQuery(cause: unknown): InboxQueryDiagnostics | undefined {
  if (typeof cause !== "object" || cause === null || !("inboxQuery" in cause)) return undefined;
  const value = cause.inboxQuery;
  if (typeof value !== "object" || value === null) return undefined;
  const fields = ["messagesScanned", "freshMessageCount", "senderMatchCount", "subjectMatchCount", "authenticatedSenderMatchCount", "codeMatchCount"] as const;
  const result: Record<string, number | boolean> = {};
  for (const field of fields) {
    const count = (value as Record<string, unknown>)[field];
    if (!Number.isInteger(count) || (count as number) < 0 || (count as number) > 20) return undefined;
    result[field] = count as number;
  }
  for (const field of ["freshnessMatched", "senderMatched", "subjectMatched"] as const) {
    const matched = (value as Record<string, unknown>)[field];
    if (typeof matched !== "boolean") return undefined;
    result[field] = matched;
  }
  return result as unknown as InboxQueryDiagnostics;
}

/** A deliberately small, non-secret diagnostic emitted by the fixed SSH typing path. */
export class PrivateInputStepError extends Error {
  readonly step: string;
  readonly exitCode: number | undefined;
  readonly stderrTail: string | undefined;

  constructor(
    step: string,
    exitCode?: number,
    stderrTail?: string,
  ) {
    super(`private input step failed: ${step}`);
    this.step = step;
    this.exitCode = exitCode;
    this.stderrTail = stderrTail;
  }
}

export const isPrivateCredentialKind = (kind: string): kind is "identifier" | "password" | "code" | "totp" | "api-key" | "current-password" | "new-password" =>
  kind === "identifier" || kind === "password" || kind === "code" || kind === "totp" || kind === "api-key" || kind === "current-password" || kind === "new-password";

function safeStderrTail(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const safe = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\b(?:bearer\s+)?[A-Za-z0-9_-]{32,}\b/gi, "[redacted]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted-email]")
    .replace(/\s+/g, " ").trim();
  return safe.slice(-240) || undefined;
}

/** Keep consume, typing, byte clearing, and upstream revoke in one real JS finally. */
export async function runPrivateInputAttempt(
  consume: () => Promise<Uint8Array>,
  type: (bytes: Uint8Array) => Promise<void>,
  revoke: () => Promise<boolean>,
): Promise<PrivateInputAttemptResult> {
  let bytes: Uint8Array | undefined;
  let accepted = false;
  let failed = false;
  let revokeConfirmed = false;
  let failureStep: string | undefined;
  let providerCategory: PrivateInputProviderFailureCategory | undefined;
  let providerErrorName: PrivateInputAttemptResult["providerErrorName"];
  let providerErrorCode: string | undefined;
  let providerCodeLength: number | undefined;
  let inboxQuery: InboxQueryDiagnostics | undefined;
  let exitCode: number | undefined;
  let stderrTail: string | undefined;
  try {
    failureStep = "provider_consume";
    bytes = await consume();
    failureStep = "payload_validation";
    if (bytes.byteLength < 1 || bytes.byteLength > 4096 ||
      Array.from(bytes).some((value) => value < 0x20 || value === 0x7f))
      throw new PrivateInputStepError("payload_validation");
    failureStep = "stdin_type";
    await type(bytes);
    accepted = true;
    failureStep = undefined;
  } catch (cause) {
    failed = true;
    providerCategory = providerFailureCategory(cause);
    providerErrorName = typeof cause === "object" && cause !== null && "providerErrorName" in cause
      ? validatedProviderErrorName((cause as { providerErrorName?: unknown }).providerErrorName) ?? safeProviderErrorName(cause)
      : safeProviderErrorName(cause);
    providerErrorCode = typeof cause === "object" && cause !== null && "providerErrorCode" in cause
      ? safeProviderErrorCode({ code: (cause as { providerErrorCode?: unknown }).providerErrorCode }) ?? safeProviderErrorCode(cause)
      : safeProviderErrorCode(cause);
    providerCodeLength = providerErrorCode === "CODE_LENGTH_NOT_ACCEPTED" ? safeCodeLength(cause) : undefined;
    inboxQuery = safeInboxQuery(cause);
    if (cause instanceof PrivateInputStepError) {
      failureStep = cause.step;
      exitCode = cause.exitCode;
      stderrTail = safeStderrTail(cause.stderrTail);
    }
  } finally {
    bytes?.fill(0);
    try {
      revokeConfirmed = await revoke();
      if (!revokeConfirmed && !failureStep) failureStep = "provider_revoke";
    } catch {
      revokeConfirmed = false;
      if (!failureStep) failureStep = "provider_revoke";
    }
  }
  return {
    accepted,
    failed: failed || !revokeConfirmed,
    revokeConfirmed,
    ...(failureStep ? { failureStep } : {}),
    ...(providerCategory ? { providerCategory } : {}),
    ...(providerErrorName ? { providerErrorName } : {}),
    ...(providerErrorCode ? { providerErrorCode } : {}),
    ...(providerCodeLength !== undefined ? { providerCodeLength } : {}),
    ...(inboxQuery ? { inboxQuery } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(stderrTail ? { stderrTail } : {}),
  };
}
