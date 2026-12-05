export type LoginField = "email" | "username" | "password";
export type HostVaultReadRequest = { readonly path: string; readonly action: "read" | "reveal" | "totp:code"; readonly field?: LoginField };
export type HostVaultReadFailureReason = "not_found" | "field_missing" | "upstream_rejected" | "upstream_unavailable";
export type HostVaultFailureReason = "auth" | "host_grant" | "request_shape" | HostVaultReadFailureReason;

/** Classify only known safe host-vault errors; unknown failures stay unavailable. */
export function hostVaultFailureReason(message: string, explicitCategory?: HostVaultFailureReason): HostVaultFailureReason {
  if (explicitCategory) return explicitCategory;
  if (/^Use |^Invalid ActAs vault request\./.test(message)) return "request_shape";
  // A card on a plain read is a fixed refusal, not an outage to retry.
  if (/^ActAs vault card items are read only by browser_secret_fill\./.test(message)) return "host_grant";
  if (/grant|granted|read permission|no ActAs vault/i.test(message)) return "host_grant";
  // A malformed upstream response is not an upstream refusal. Other surfaced
  // ActAs refusal/status errors were historically retry-safe rejections.
  if (/^ActAs returned an invalid response\./.test(message)) return "upstream_unavailable";
  if (/^ActAs (?:refused|returned|could not)\b/.test(message)) return "upstream_rejected";
  return "upstream_unavailable";
}

/** Reduce ActAs vault read failures to the small set safe to expose to computer-use callers. */
export function hostVaultReadFailureReason(status: number, code?: string): HostVaultReadFailureReason {
  if (status >= 500) return "upstream_unavailable";
  if (code === "field_missing") return "field_missing";
  if (status === 404) return "not_found";
  return "upstream_rejected";
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Validate the deliberately small private host-vault protocol accepted from provider child processes. */
export function decodeHostVaultReadRequest(input: unknown): HostVaultReadRequest {
  if (!isRecord(input) || input.operation !== "read" || typeof input.path !== "string" ||
      Object.keys(input).some((key) => !["operation", "path", "action", "field"].includes(key)))
    throw new Error("Use a supported read action for the ActAs vault route.");
  if (input.action === undefined && input.field === undefined) return { path: input.path, action: "read" };
  if (input.action === "reveal" && (input.field === "email" || input.field === "username" || input.field === "password"))
    return { path: input.path, action: "reveal", field: input.field };
  if (input.action === "totp:code" && input.field === undefined) return { path: input.path, action: "totp:code" };
  throw new Error("Use reveal with one login field or totp:code without a field.");
}

/** ActAs refusals carry a fixed error code ({error:{code}}); return it only when it is code-shaped. */
export function actasRefusalCode(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : undefined;
}

/** Only short fixed upstream tokens may accompany a host-broker refusal. */
export function safeActasReasonCode(code: string | undefined): string | undefined {
  return code && /^[a-z][a-z0-9_]{0,31}$/.test(code) ? code : undefined;
}

/** The refusal a vault caller sees: ActAs's own plain code is named, never a value, path or body text. Ordinary secret reads carry no upstream code. */
export function hostVaultRefusalMessage(category: HostVaultFailureReason, actasCode: string | undefined): string {
  return category === "upstream_rejected" && safeActasReasonCode(actasCode)
    ? `ActAs vault request refused (${actasCode}).` : "ActAs vault request refused.";
}
