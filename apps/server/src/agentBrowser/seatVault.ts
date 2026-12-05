// @effect-diagnostics globalFetch:off - the seat's own loopback vault capability, not a general network client.
import type { ThreadId } from "@t3tools/contracts";

import { readActAsVaultFill, readSeatActAsVault } from "../mcp/McpProviderSession.ts";
import { currentRunHolds, holdsVaultPath } from "../mcp/agentRunSeats.ts";

/** A vault refusal with only a fixed reason; never a value or ActAs's own text. */
export class SeatVaultError extends Error {
  readonly code: string;
  /** ActAs's own fixed refusal code (for example path_retired), when it gave one. */
  readonly reason: string | undefined;
  constructor(code: string, reason?: string) {
    super(code);
    this.code = code;
    this.reason = reason && /^[a-z][a-z0-9_]{0,31}$/.test(reason) ? reason : undefined;
  }
}

const SAFE_REASONS = new Set([
  "auth",
  "host_grant",
  "request_shape",
  "not_found",
  "field_missing",
  "upstream_rejected",
  "upstream_unavailable",
]);

async function vaultCall(
  threadId: ThreadId,
  body: Record<string, unknown>,
  fill = false,
  checkHolds = true,
): Promise<unknown> {
  // An agent run holding a vault list reaches only those items.
  const holds = currentRunHolds();
  if (
    checkHolds &&
    holds?.vaultPaths !== undefined &&
    (typeof body.path !== "string" || !holdsVaultPath(holds, body.path))
  )
    throw new SeatVaultError("vault_not_held");
  const capability = fill
    ? readActAsVaultFill(threadId)
    : readSeatActAsVault(threadId);
  if (!capability) throw new SeatVaultError("vault_unavailable");
  let response: Response;
  try {
    // The broker queues behind custody work whose ActAs steps may take 30 s each.
    response = await fetch(capability.url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
      headers: { Authorization: `Bearer ${capability.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new SeatVaultError("vault_unavailable");
  }
  const envelope: unknown = await response.json().catch(() => undefined);
  const record =
    typeof envelope === "object" && envelope !== null && !Array.isArray(envelope)
      ? (envelope as Record<string, unknown>)
      : {};
  if (!response.ok) {
    const reason = String(record.reasonCategory);
    // ActAs's fixed revision-check refusal: the caller re-reads and saves again.
    if (record.reasonCode === "session_conflict")
      throw new SeatVaultError("vault_session_conflict");
    throw new SeatVaultError(
      SAFE_REASONS.has(reason) ? `vault_${reason}` : "vault_refused",
      typeof record.reasonCode === "string" ? record.reasonCode : undefined,
    );
  }
  const result = record.result;
  if (typeof result !== "object" || result === null || Array.isArray(result))
    throw new SeatVaultError("vault_response_invalid");
  return result;
}

export type SeatVaultRead =
  | { readonly path: string; readonly action: "read" }
  | { readonly path: string; readonly action: "reveal"; readonly field: string }
  | { readonly path: string; readonly action: "totp:code" };

/** One value read with this seat's own ActAs bearer; ActAs decides whether the seat may. */
export async function readSeatVault(threadId: ThreadId, read: SeatVaultRead): Promise<string> {
  const result = (await vaultCall(threadId, {
    operation: "read",
    path: read.path,
    ...(read.action === "read" ? {} : { action: read.action }),
    ...(read.action === "reveal" ? { field: read.field } : {}),
  })) as Record<string, unknown>;
  const value =
    read.action === "totp:code"
      ? typeof result.code === "string" && /^\d{6}$/.test(result.code)
        ? result.code
        : undefined
      : typeof result.value === "string" && (read.action === "read" || result.field === read.field)
        ? result.value
        : undefined;
  if (
    value === undefined ||
    value.length < 1 ||
    value.length > 4096 ||
    /[\u0000-\u001f\u007f]/.test(value)
  )
    throw new SeatVaultError("vault_response_invalid");
  return value;
}

/**
 * Asks ActAs whether this seat may use one vault item; no value is read. A run's
 * vault list is not checked here: the check reads nothing, and the run's site
 * list already decided which sites it may open.
 */
export async function checkSeatVaultUse(
  threadId: ThreadId,
  path: string,
  action: "reveal" | "totp:code" | "session:use",
  field?: string,
): Promise<void> {
  const result = (await vaultCall(
    threadId,
    { operation: "use-check", path, action, ...(field === undefined ? {} : { field }) },
    false,
    false,
  )) as Record<string, unknown>;
  if (result.allowed !== true || result.path !== path)
    throw new SeatVaultError("vault_response_invalid");
}

export type CardField = "number" | "expiryMonth" | "expiryYear" | "cvc" | "cardholder";

/**
 * One field of a card item, through the server's fill-only capability: the seat's own
 * vault token can't ask for it. For browser_secret_fill alone; never returned to a seat.
 */
export async function readSeatCardField(
  threadId: ThreadId,
  path: string,
  field: CardField,
): Promise<string> {
  const result = (await vaultCall(
    threadId,
    { operation: "card-field", path, field },
    true,
  )) as Record<string, unknown>;
  const value =
    result.field === field && typeof result.value === "string" ? result.value : undefined;
  if (
    value === undefined ||
    value.length < 1 ||
    value.length > 64 ||
    /[\u0000-\u001f\u007f]/.test(value)
  )
    throw new SeatVaultError("vault_response_invalid");
  return value;
}

/** Writes a secret to a vault path with this seat's own bearer; the reply names the path only. */
export async function writeSeatVault(
  threadId: ThreadId,
  path: string,
  value: string,
): Promise<void> {
  const result = (await vaultCall(threadId, { operation: "write", path, value })) as Record<
    string,
    unknown
  >;
  if (result.saved !== true || result.path !== path)
    throw new SeatVaultError("vault_write_unconfirmed");
}

/** Merge a TOTP seed into an existing login with this seat's own vault capability. */
export async function mergeSeatTotp(threadId: ThreadId, path: string, totp: string): Promise<void> {
  const result = (await vaultCall(threadId, {
    operation: "write", path, kind: "login", merge: true, value: { totp },
  })) as Record<string, unknown>;
  if (result.saved !== true || result.path !== path)
    throw new SeatVaultError("vault_write_unconfirmed");
}

/** A pre-write check catches partial captures; ActAs does not make this check atomic. */
export async function mergeSeatBackupCodes(threadId: ThreadId, path: string, codes: readonly string[]): Promise<void> {
  const existing = (await vaultCall(threadId, {operation:"read", path, action:"reveal", field:"backupCodes"})) as Record<string, unknown>;
  if (existing.field !== "backupCodes" || typeof existing.value !== "string" || existing.value.length > 8192)
    throw new SeatVaultError("vault_response_invalid");
  const count = existing.value === "" ? 0 : existing.value.split("\n").length;
  if (count && count !== codes.length) throw new SeatVaultError("vault_backup_count_mismatch");
  const result = (await vaultCall(threadId, {operation:"write", path, kind:"login", merge:true, value:{backupCodes:codes}})) as Record<string, unknown>;
  if (result.saved !== true || result.path !== path) throw new SeatVaultError("vault_write_unconfirmed");
}

export interface SeatSession {
  readonly value: Record<string, unknown>;
  readonly revision: number;
}

/** The account's saved session at <folder>/session or session-<suffix>, or null when none is saved. */
export async function readSeatSession(
  threadId: ThreadId,
  path: string,
): Promise<SeatSession | null> {
  let result: Record<string, unknown>;
  try {
    result = (await vaultCall(threadId, { operation: "session-get", path })) as Record<
      string,
      unknown
    >;
  } catch (error) {
    if (error instanceof SeatVaultError && error.code === "vault_not_found") return null;
    throw error;
  }
  const value = result.value;
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    typeof result.revision !== "number" ||
    !Number.isSafeInteger(result.revision)
  )
    throw new SeatVaultError("vault_response_invalid");
  return { value: value as Record<string, unknown>, revision: result.revision };
}

/** Saves the session over expectedRevision (0 for the first save); returns the new revision. */
export async function writeSeatSession(
  threadId: ThreadId,
  path: string,
  expectedRevision: number,
  value: Record<string, unknown>,
): Promise<number> {
  const result = (await vaultCall(threadId, {
    operation: "session-put",
    path,
    expectedRevision,
    value,
  })) as Record<string, unknown>;
  if (result.saved !== true || result.path !== path || typeof result.revision !== "number")
    throw new SeatVaultError("vault_write_unconfirmed");
  return result.revision;
}

