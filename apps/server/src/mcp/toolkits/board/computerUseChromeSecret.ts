// @effect-diagnostics globalFetch:off -- This short-lived loopback call is the host-only private vault capability, not a general network client.
import * as Data from "effect/Data";
import type { ThreadId } from "@t3tools/contracts";
import { chromeRunHoldRequired, type BrowserAccessHolds } from "@t3tools/shared/browserAccessHolds";
import { readSeatActAsVault } from "../../McpProviderSession.ts";

export class ComputerChromePrivateInputError extends Data.TaggedError(
  "ComputerChromePrivateInputError",
)<{
  readonly message: string;
}> {}

type FieldKind = "email" | "password" | "code";
const safeRefusals = new Set([
  "auth",
  "host_grant",
  "request_shape",
  "upstream_rejected",
  "upstream_unavailable",
]);
/** Fixed, non-secret host diagnostic codes that may cross into seat-visible errors. */
export const chromePrivateInputReasonCodes: ReadonlySet<string> = new Set([
  chromeRunHoldRequired,
  "site_config_unavailable",
  "site_runs_on_throwaway",
  "site_runs_on_turnless_browser",
  "actas_custody_unavailable",
  "chrome_profile_unavailable",
  "chrome_profile_folder_missing",
  "chrome_profile_folder_unreadable",
  "chrome_profile_window_unconfirmed",
  "chrome_tab_count_unavailable",
  "chrome_window_open_disabled",
  "host_internal_error",
  "private_handle_wrong_seat",
  "accessibility_unavailable",
  "site_configuration_invalid",
  "chrome_window_unavailable",
  "chrome_window_not_on_current_space",
  "selected_chrome_profile_not_confirmed",
  "origin_not_allowed",
  "focused_field_not_supported",
  "focus_changed",
  "input_unavailable",
  "private_input_helper_start_failed",
  "private_input_helper_timeout",
  "private_input_helper_exit_unexpected",
  "private_input_helper_response_invalid",
  "private_input_payload_invalid",
  "page_key_not_found",
  "page_key_ambiguous",
  "page_text_unavailable",
]);

async function hostRequest(threadId: ThreadId, body: Record<string, unknown>, timeoutMs = 15_000): Promise<unknown> {
  const capability = readSeatActAsVault(threadId);
  if (!capability) throw new Error("Private Chrome input is unavailable for this seat.");
  let response: Response;
  try {
    response = await fetch(capability.url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Bearer ${capability.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error("The host could not complete private Chrome input.");
  }
  const envelope: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const body =
      typeof envelope === "object" && envelope !== null && !Array.isArray(envelope)
        ? (envelope as Record<string, unknown>)
        : undefined;
    const reason = body?.reasonCategory;
    const reasonCode = body?.reasonCode;
    const safeReason = typeof reason === "string" && safeRefusals.has(reason) ? reason : undefined;
    const safeCode =
      typeof reasonCode === "string" && chromePrivateInputReasonCodes.has(reasonCode)
        ? reasonCode
        : undefined;
    throw new Error(
      `Private Chrome input was refused${safeReason ? ` (${safeReason}${safeCode ? `:${safeCode}` : ""})` : ""}.`,
    );
  }
  if (
    typeof envelope !== "object" ||
    envelope === null ||
    Array.isArray(envelope) ||
    !Object.hasOwn(envelope, "result")
  )
    throw new Error("The host returned an invalid private Chrome input response.");
  return (envelope as { result: unknown }).result;
}

export async function computerChromeSecretCreate(input: {
  readonly threadId: ThreadId;
  readonly siteId: string;
  readonly kind: FieldKind;
  readonly observedOrigin: string;
}): Promise<{ readonly handle: string; readonly expiresAt: string; readonly kind: FieldKind }> {
  const result = await hostRequest(input.threadId, {
    operation: "chrome-secret-create",
    siteId: input.siteId,
    kind: input.kind,
    observedOrigin: input.observedOrigin,
  });
  if (typeof result !== "object" || result === null || Array.isArray(result))
    throw new Error("The host did not issue a private Chrome input handle.");
  const value = result as Record<string, unknown>;
  if (
    typeof value.handle !== "string" ||
    !/^[A-Za-z0-9_-]{40,64}$/.test(value.handle) ||
    typeof value.expiresAt !== "string" ||
    value.kind !== input.kind
  )
    throw new Error("The host did not issue a valid private Chrome input handle.");
  return { handle: value.handle, expiresAt: value.expiresAt, kind: input.kind };
}

export interface ChromeProfileCheck {
  readonly avatarWindowsBefore: number | null;
  readonly avatarWindowsAfter: number | null;
  readonly chromeWindowsBefore: number | null;
  readonly chromeWindowsAfter: number | null;
  readonly newWindowKind: "browser" | "dialog" | "other" | null;
  readonly newWindowAvatar: string | null;
}

const tally = (value: unknown): value is number | null =>
  value === null || (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 64);

/** The host's matcher view, passed through only when every field is well formed. */
function chromeProfileCheck(value: unknown): ChromeProfileCheck | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const check = value as Record<string, unknown>;
  const counts = [check.avatarWindowsBefore, check.avatarWindowsAfter, check.chromeWindowsBefore, check.chromeWindowsAfter];
  const kind = check.newWindowKind, avatar = check.newWindowAvatar;
  if (!counts.every(tally) || !(kind === null || kind === "browser" || kind === "dialog" || kind === "other") ||
      !(avatar === null || (typeof avatar === "string" && avatar.length <= 80))) return undefined;
  return {
    avatarWindowsBefore: counts[0] as number | null, avatarWindowsAfter: counts[1] as number | null,
    chromeWindowsBefore: counts[2] as number | null, chromeWindowsAfter: counts[3] as number | null, newWindowKind: kind,
    // Chrome's profile button can name the signed-in account; never pass an email on.
    newWindowAvatar: avatar === null ? null : avatar.replace(/[^\s@()<>,]+@[^\s@()<>,]+/g, "[email]"),
  };
}

/** computer_chrome_window_open refuses before reaching Chrome until a fix is proven on a real call. */
export const chromeWindowOpenDisabled = true;
export const chromeWindowOpenDisabledMessage = "Private Chrome input was refused (host_grant:chrome_window_open_disabled).";

export async function computerChromeWindowOpen(input: {
  readonly threadId: ThreadId;
  readonly siteId: string;
}): Promise<{ readonly opened: true; readonly openedAs?: "tab" | "window"; readonly profileConfirmed: boolean; readonly profileCheck?: ChromeProfileCheck }> {
  // The host may make 13 avatar checks (each bounded at 10 seconds), plus
  // twelve half-second polling intervals, before confirming a cold window.
  const result = await hostRequest(input.threadId, { operation: "chrome-window-open", siteId: input.siteId }, 180_000);
  if (typeof result !== "object" || result === null || Array.isArray(result) ||
      (result as Record<string, unknown>).opened !== true)
    throw new Error("The host did not confirm the private Chrome window.");
  // Require the host's avatar count to confirm the window belongs to the agent profile.
  const record = result as Record<string, unknown>;
  const profileCheck = chromeProfileCheck(record.profileCheck);
  const openedAs = record.openedAs === "tab" || record.openedAs === "window" ? record.openedAs : undefined;
  return { opened: true, ...(openedAs ? { openedAs } : {}), profileConfirmed: record.profileConfirmed === true,
    ...(profileCheck ? { profileCheck } : {}) };
}

/** A seat's confirmed window, rechecked by the host against its current avatar. */
export async function computerChromeDesktopWindow(threadId: ThreadId): Promise<string | null> {
  const result = await hostRequest(threadId, { operation: "chrome-desktop-window" });
  if (typeof result !== "object" || result === null || Array.isArray(result))
    throw new Error("The host could not verify the agent profile window.");
  const id = (result as Record<string, unknown>).windowId;
  if (id === null) return null;
  if (typeof id !== "string" || !/^w-[1-9]\d{0,9}$/.test(id) || Number(id.slice(2)) > 0xffff_ffff)
    throw new Error("The host returned an invalid agent profile window.");
  return id;
}

export async function computerChromeSecretType(input: {
  readonly threadId: ThreadId;
  readonly handle: string;
  readonly holds?: BrowserAccessHolds | undefined;
}): Promise<{ readonly typed: true }> {
  const result = await hostRequest(input.threadId, {
    operation: "chrome-secret-type",
    handle: input.handle,
    holds: input.holds,
  });
  if (
    typeof result !== "object" ||
    result === null ||
    Array.isArray(result) ||
    (result as Record<string, unknown>).typed !== true
  )
    throw new Error("The host did not confirm private Chrome input.");
  return { typed: true };
}

/** Arm a key capture on the allowed page before the key is revealed; nothing is read back to the seat. */
export async function computerChromeKeyCaptureArm(input: {
  readonly threadId: ThreadId;
  readonly siteId: string;
  readonly observedOrigin: string;
  readonly path: string;
}): Promise<{ readonly armed: true; readonly expiresAt: string }> {
  const result = await hostRequest(input.threadId, {
    operation: "chrome-key-arm",
    siteId: input.siteId,
    observedOrigin: input.observedOrigin,
    path: input.path,
  }, 45_000);
  if (typeof result !== "object" || result === null || Array.isArray(result) ||
      (result as Record<string, unknown>).armed !== true || typeof (result as Record<string, unknown>).expiresAt !== "string")
    throw new Error("The host did not confirm the key capture was armed.");
  return { armed: true, expiresAt: (result as Record<string, unknown>).expiresAt as string };
}

/** Capture the one key shown since arming straight into the armed vault path; only the path comes back. */
export async function computerChromeKeyCapture(input: {
  readonly threadId: ThreadId;
  readonly observedOrigin: string;
  readonly holds?: BrowserAccessHolds | undefined;
}): Promise<{ readonly stored: true; readonly path: string }> {
  const result = await hostRequest(input.threadId, {
    operation: "chrome-key-capture",
    observedOrigin: input.observedOrigin,
    holds: input.holds,
  }, 45_000);
  if (typeof result !== "object" || result === null || Array.isArray(result) ||
      (result as Record<string, unknown>).stored !== true || typeof (result as Record<string, unknown>).path !== "string")
    throw new Error("The host did not confirm the key was stored.");
  return { stored: true, path: (result as Record<string, unknown>).path as string };
}
