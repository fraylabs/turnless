// @effect-diagnostics nodeBuiltinImport:off - Persist private computer-use receipts.
// @effect-diagnostics globalDate:off - Receipts include UTC timestamps.
// @effect-diagnostics globalTimers:off - Idle cleanup is an unref'd process timer; TTL is the backstop.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import { DEV_OPEN_MCP_INCLUDED, type ThreadId } from "@t3tools/contracts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { observeEphemeralComputerMachineById, startEphemeralComputerMachine, stopEphemeralComputerMachineById, type EphemeralComputerMachine } from "../../../coordination/RemoteRun.ts";
import { boatAvailability } from "../../../coordination/BoatAvailability.ts";
import { ProjectBoardFailure, type ProjectBoardScope } from "../../ProjectBoardService.ts";
import * as ProjectBoardService from "../../ProjectBoardService.ts";
import type * as McpInvocationContext from "../../McpInvocationContext.ts";
import { isPrivateCredentialKind, PrivateInputStepError, runPrivateInputAttempt, safeProviderErrorCode, safeProviderErrorName, type InboxQueryDiagnostics, type PrivateInputProviderFailureCategory } from "./privateInputAttempt.ts";
import { boundedDesktopDiagnosticTail, buildDesktopInitializationCommand, desktopInitializationFailure, desktopInitializationFailureDetail, keepFailedDesktopForDebug, verifyPrivateInputTransportForPurpose, type DesktopInitializationStage } from "./computerUseInitialization.ts";
import { appleOrdinaryTypeFailure, smsCode, buildAppWindowCheckCommand, buildDesktopPointerCommand, buildDesktopWindowFingerprintCommand, computerScrollButton, computerStopFailureSummary, desktopWindowFingerprint, privateFieldRedaction, privateFieldRedactionsForNewInput, typedFieldRedactionsAfterInput, privateInputDisplayFromAppWindowCheck, privateInputDisplayFromWindowCheck, privateInputScreenshotIsFresh, privateMaskRequiresClearBeforeViewportMotion, privateRedactionsForWindow, recordComputerActionFailure, recordComputerTypeFailure, windowCheckOutputDiagnostic } from "./computerUseTyping.ts";
import { buildComputerDragCommand } from "./computerUseDrag.ts";
import { decideSecretRedactionClear } from "./computerUseRedactionClear.ts";
import type { ComputerUsePurposeConfig, SiteSignInConfig } from "./computerUsePurposeConfig.ts";
import { boatMacSiteBlockScript, liveMacOnlySiteHosts } from "../../../coordination/BoatMacSiteBlock.ts";
import { buildRedactedScreenshotPipeline, decodeComputerScreenshot, MAX_JOB_SCREENSHOT_BYTES, nextScreenshotIndex, reconcileScreenshotFiles, screenshotBytes, screenshotStorageLimitExceeded, updatePointerIfOwned, xwdCoderPreflightCommand } from "./computerUseScreenshotRetention.ts";
import { absentInventorySettlementFor, acknowledgeUnverifiedReceipt, leaseWindowClosed, decodeNoLeaseCustodyEvidence, isAcknowledgedUnverified, isComputerReceiptSettled, missingSecretLeaseEvidence, reconcileAbsentInventoryReceipt, type AcknowledgableReceipt, type InventoryAbsenceSettlement, type NoLeaseCustodyEvidence } from "./computerUseReceiptAcknowledgement.ts";
import { computerUseTarget, refusedComputerUseTarget } from "./computerUseHolds.ts";
import { withComputerStartLock } from "./computerStartLock.ts";
import { computerStartLimitsUnreadable, computerStartRefusedBeforeCreate, missingObservedOrigin, unknownPrivateHandle } from "./computerUseErrors.ts";
import { computerUploadBusyMessage, computerUploadDestination, resolveComputerUploadSource, runComputerUploadWithTimeout } from "./computerUpload.ts";
import { nextStripeLoginField } from "./computerUseStripeLoginState.ts";
import { buildComputerUploadChooserCommand, buildComputerUploadDragCommand, buildComputerUploadFileManagerCommand, buildComputerUploadSelectionCommand, computerUploadDisplay, computerUploadFileManagerWindow, executeComputerUploadChooserOrFallback, isAllowedComputerUploadPath } from "./computerUseFileUpload.ts";

const DISPLAY = { width: 1920, height: 1080 };
const VERIFICATION_URL_REDACTION = { x: 60, y: 24, width: 1780, height: 48 };
const APPLE_SIGN_IN_URL = "https://appstoreconnect.apple.com/";
const STRIPE_DASHBOARD_URL = "https://dashboard.stripe.com/";
const MAX_TYPE_LENGTH = 2000;
const IDLE_STOP_MS = 5 * 60_000;
const nowIso = () => new Date().toISOString();
const isoAt = (milliseconds: number) => new Date(milliseconds).toISOString();
/**
 * When a start that never recorded a machine ID stops mattering: `boat new` gets
 * up to 600 s to answer, and Boat ends whatever it made 1800 s after creating it.
 */
const noMachineIdClearsAt = (startedAt: string) => Date.parse(startedAt) + (600 + 1800 + 120) * 1000;
const deadlineIso = (startedAt: string) => new Date(Date.parse(startedAt) + 30 * 60_000).toISOString();
const activePurpose = (purpose: string | undefined): Purpose | undefined =>
  purpose === "public" || purpose === "apple-asc" || purpose === "stripe-dashboard" || purpose === "site-sign-in" ? purpose : undefined;
const safeHttpUrl = (value: string): URL | undefined => {
  try {
    const url = new URL(value);
    return new Set(["http:", "https:"]).has(url.protocol) && !url.username && !url.password ? url : undefined;
  } catch {
    return undefined;
  }
};
type Operation = "start" | "screenshot" | "secret_redactions_cleared" | "click" | "move" | "drag" | "type" | "key" | "scroll" | "upload_file" | "upload_drag" | "open_url" | "stripe_pairing" | "stripe_key_capture" | "site_api_key_capture" | "site_password_promote" | "secret_create" | "secret_type" | "secret_submit" | "secret_open_link" | "upload" | "stop";
export type ComputerUseSecretProviderFailureCategory = PrivateInputProviderFailureCategory;
export class ComputerUseSecretProviderFailure extends Error {
  readonly category: ComputerUseSecretProviderFailureCategory;
  readonly inboxQuery: InboxQueryDiagnostics | undefined;
  readonly providerErrorName: "Error" | "TypeError" | "SyntaxError" | "AbortError" | "TimeoutError" | "ComputerUseSecretProviderFailure" | "OtherError" | undefined;
  readonly providerErrorCode: string | undefined;
  /** The ActAs connection that refused this seat, for connection_not_granted only. */
  readonly connection: string | undefined;
  /** CODE_LENGTH_NOT_ACCEPTED only: the digit count of the mailed code (4..12), never the code itself. */
  readonly codeLength: number | undefined;
  constructor(category: ComputerUseSecretProviderFailureCategory, inboxQuery?: InboxQueryDiagnostics, cause?: unknown, connection?: string, codeLength?: number) {
    super(`The host credential provider failed (${category}).`);
    this.name = "ComputerUseSecretProviderFailure";
    this.category = category;
    this.inboxQuery = inboxQuery;
    this.providerErrorName = safeProviderErrorName(cause) ?? "ComputerUseSecretProviderFailure";
    this.providerErrorCode = safeProviderErrorCode(cause);
    this.connection = category === "connection_not_granted" && connection && /^[a-z0-9][a-z0-9-]{0,79}$/.test(connection) ? connection : undefined;
    this.codeLength = this.providerErrorCode === "CODE_LENGTH_NOT_ACCEPTED" && Number.isInteger(codeLength) && codeLength! >= 4 && codeLength! <= 12 ? codeLength : undefined;
  }
}
type ReceiptOperation = { at: string; operation: Operation; copyPath?: "page_select" | "copy_button" | "field_select" } | { kind: "acknowledged_unverified"; by: string; evidence: string; evidenceSha256: string; inventoryEvidence: string; inventoryEvidenceSha256: string; actAsClientsEvidence?: string; actAsClientsEvidenceSha256?: string; actAsOwnerThread?: string; releaseLeaseAttestation?: string; actAsOwnerLeaseAttestation?: string; at: string } | { kind: "provider_inventory_absent"; at: string; machineId: string; settlement?: Exclude<InventoryAbsenceSettlement, "leases_expired">; inventoryEvidenceSha256: string } | { kind: "provider_stop_completed"; at: string; machineId: string; evidenceSha256?: string; stopOperationId?: string };
type Purpose = "public" | "apple-asc" | "stripe-dashboard" | "site-sign-in";
type SecretKind = "identifier" | "password" | "code" | "totp" | "api-key" | "verification-link" | "current-password" | "new-password";
type SecretField = "account-email" | "password" | "new-password" | "verification-code" | "api-key";
type SecretLease = {
  readonly localHandle: string;
  readonly providerHandle: string;
  readonly threadId: ThreadId;
  readonly machineId: string;
  readonly jobId: string;
  readonly origin: string;
  readonly kind: SecretKind;
  readonly expiresAt: number;
  state: "ready" | "consumed" | "revoked";
};
/** The host-only ActAs adapter must resolve and consume values in process memory. */
export interface ComputerUseSecretProvider {
  /** For `code`, bind to this active Apple sign-in attempt and one requested message only: exact sender + verified domain, expected subject and a code pattern; never list/read a general inbox. `revoke` must be idempotent. */
  create(input: { threadId: ThreadId; jobId: string; machineId: string; issuanceId?: string; accountRef: string; flow: "apple-sign-in" | "stripe-dashboard" | "app-api-key" | "site-sign-in"; apiKeyId?: string; siteId?: string; origin: string; kind: SecretKind; ttlSeconds: number; codeAfter?: string }): Promise<{ providerHandle: string; expiresAt: string }>;
  /** Remove any orphaned, job-scoped ActAs mail copies before settling an absent machine. */
  reconcileJobCopies(input: { threadId: ThreadId; jobId: string; flow: "apple-sign-in" | "stripe-dashboard" | "site-sign-in"; siteId?: string }): Promise<boolean>;
  /** Host-internal accounting summary; never returned directly by an MCP tool. */
  reconcileJobLeases?(input: { threadId: ThreadId; jobId: string; flow: "apple-sign-in" | "stripe-dashboard" | "app-api-key" | "site-sign-in"; siteId?: string }): Promise<{
    issuedCount: number; revokedCount: number; pendingCount: number; copiesAbsent: boolean;
  }>;
  accountRefFor(purpose: "apple-asc" | "stripe-dashboard"): string | undefined;
  configurationErrorFor(purpose: "apple-asc" | "stripe-dashboard"): string | undefined;
  siteConfigFor(siteId: string): SiteSignInConfig | undefined;
  siteConfigurationErrorFor(siteId: string): string | undefined;
  replacePurposeConfig(config: ComputerUsePurposeConfig): void;
  apiKeyConfigFor(apiKeyId: string): { readonly vaultPath: string; readonly target: { readonly kind: "app-window"; readonly processName: string } } | undefined;
  apiKeyConfigurationErrorFor(apiKeyId: string): string | undefined;
  /** Copy the site's generated newPassword into its login item's password, verify it, then delete the newPassword item. */
  promoteSitePassword?(input: { threadId: ThreadId; siteId: string; pendingPath?: string }): Promise<{ promoted: true; path: string; removed: string }>;
  consume(providerHandle: string, signal?: AbortSignal): Promise<Uint8Array>;
  revoke(providerHandle: string): Promise<boolean>;
}
export function computerUsePurposeConfigurationError(
  provider: Pick<ComputerUseSecretProvider, "configurationErrorFor"> | undefined,
  purpose: "apple-asc" | "stripe-dashboard",
): string | undefined {
  return provider
    ? provider.configurationErrorFor(purpose)
    : "The host computer-use purpose configuration is unavailable; private dashboard actions are disabled.";
}
export function computerUseApiKeyConfigurationError(
  provider: Pick<ComputerUseSecretProvider, "apiKeyConfigurationErrorFor"> | undefined,
  apiKeyId: string,
): string | undefined {
  // A configured entry deliberately returns undefined (no error). Keep the
  // missing-provider fallback separate from that success value; nullish
  // coalescing here would turn every valid API-key entry into a failure.
  return provider
    ? provider.apiKeyConfigurationErrorFor(apiKeyId)
    : "The host API-key configuration is unavailable; private app input is disabled.";
}
export function computerUseSiteConfigurationError(
  provider: Pick<ComputerUseSecretProvider, "siteConfigurationErrorFor"> | undefined,
  siteId: string,
): string | undefined {
  return provider ? provider.siteConfigurationErrorFor(siteId) : "The host site sign-in configuration is unavailable.";
}
/** A bounded, safe explanation that the next step belongs to a person. */
export class ComputerUseHumanStepRequired extends Error {}
let secretProvider: ComputerUseSecretProvider | undefined;
const secretLeases = new Map<string, SecretLease>();
/** Registered only by a host-side ActAs integration; absent means private input fails closed. */
export function registerComputerUseSecretProvider(provider: ComputerUseSecretProvider | undefined) {
  secretProvider = provider;
}
export function replaceComputerUsePurposeConfig(config: ComputerUsePurposeConfig): boolean {
  if (!secretProvider) return false;
  secretProvider.replacePurposeConfig(config);
  return true;
}
export function hasComputerUseSecretProvider(): boolean { return secretProvider !== undefined; }
/** The host's ActAs mail and vault provider, for the agent browser's emailed-link and code steps. */
export function computerUseSecretProvider(): ComputerUseSecretProvider | undefined { return secretProvider; }

/**
 * Admin-only, host-side diagnostic for the configured Render login identifier.
 * It deliberately exercises the same scoped provider create/consume path as
 * private input, without a desktop, and reports only booleans.
 */
export async function probeRenderLoginIdentifier(targetThreadId: ThreadId, loginPathDigest: string) {
  const provider = secretProvider;
  const config = provider?.siteConfigFor("render");
  const configured = Boolean(config && config.vaultPaths.login &&
    crypto.createHash("sha256").update(config.vaultPaths.login).digest("hex") === loginPathDigest &&
    config.vaultPaths.identifierField === "username" && config.allowedOrigins.length > 0);
  let handle: string | undefined;
  let bytes: Uint8Array | undefined;
  let created = false;
  let consumed = false;
  let valueNonEmpty = false;
  let valueWithinBounds = false;
  let valueControlFree = false;
  let valueZeroed = false;
  let revoked = false;
  if (provider && configured && config) {
    try {
      const origin = config.allowedOrigins.find((candidate) => {
        try { return new URL(candidate).protocol === "https:"; } catch { return false; }
      });
      if (!origin) throw new Error("no configured HTTPS origin");
      const lease = await provider.create({ threadId: targetThreadId,
        jobId: `host-probe-${crypto.randomBytes(16).toString("hex")}`, machineId: "host-probe",
        accountRef: config.accountRef, flow: "site-sign-in", siteId: "render", origin,
        kind: "identifier", ttlSeconds: 30 });
      handle = lease.providerHandle;
      created = Boolean(handle);
      bytes = await provider.consume(handle);
      consumed = true;
      valueNonEmpty = bytes.byteLength > 0;
      valueWithinBounds = bytes.byteLength <= 4096;
      valueControlFree = !bytes.some((byte) => byte < 0x20 || byte === 0x7f);
    } catch { /* Sanitized booleans below are the entire diagnostic result. */ }
    finally {
      if (bytes) {
        bytes.fill(0);
        valueZeroed = bytes.every((byte) => byte === 0);
      }
      if (handle) {
        try { revoked = await provider.revoke(handle); } catch { revoked = false; }
      }
    }
  }
  return { providerAvailable: Boolean(provider), configured, identifierFieldUsername: config?.vaultPaths.identifierField === "username",
    created, consumed, valueNonEmpty, valueWithinBounds, valueControlFree, valueZeroed, revoked };
}
type Receipt = {
  version: 3;
  threadId: string;
  jobId?: string;
  machineId?: string;
  startRequest: { type: "small"; ttlSeconds: 1800; noEnv: true; noSnapshots: true };
  // Persisted receipts outlive the purpose names supported by the current UI.
  // Unknown names are accepted only after their machine is safely settled.
  purpose?: Purpose;
  /** Older site-sign-in receipts retained this field after that flow was retired. */
  siteId?: string;
  apiKeyId?: string;
  providerCreateResponseFields?: ReadonlyArray<string>;
  providerSnapshotsDisabled?: boolean;
  providerEnvironmentExcluded?: boolean;
  privateStdinVerified?: boolean;
  preflightCommandId?: string;
  status: "starting" | "running" | "stopped" | "cleanup_failed";
  startedAt: string;
  deadlineAt: string;
  endedAt?: string;
  stopVerified?: boolean;
  stopRequested?: boolean;
  stopOperationId?: string;
  removalConfirmed?: boolean;
  stopSettlement?: InventoryAbsenceSettlement | "boat_ttl_elapsed_no_machine" | "boat_refused_before_create";
  terminalStopCompletion?: "completed" | "unknown" | "failed";
  diskErasure?: "unknown";
  finalBillingCutoff?: "unknown";
  profileWipeConfirmed?: boolean;
  /** Persisted before issuing any provider request; unknown means the lease may have been issued. */
  secretLeaseIssuance?: "not_requested" | "issued" | "unknown";
  privateHandleAccounting?: "durable_v1";
  /** Incremented synchronously as each provider lease is returned, without storing the handle. */
  issuedPrivateHandleCount?: number;
  secretLeaseIssuedAt?: string;
  providerCopySettlement?: "unknown" | "confirmed_absent";
  privateHandleRevocations?: Array<{ at: string; outcome: "confirmed" | "unknown" }>;
  stopError?: string;
  actionCount: number;
  durationSeconds?: number;
  screenshotRetention?: { maxImages: number; ttlHours: number };
  screenshots: Array<{ at: string; path: string; sha256: string; bytes?: number; retained?: boolean; expiresAt?: string }>;
  operations: ReceiptOperation[];
  failures: Array<{ at: string; operation: Operation; detail: string; providerCategory?: ComputerUseSecretProviderFailureCategory; providerErrorName?: "Error" | "TypeError" | "SyntaxError" | "AbortError" | "TimeoutError" | "ComputerUseSecretProviderFailure" | "OtherError"; providerErrorCode?: string; inboxQueryState?: "not_started" | "queried" | "unavailable"; inboxQuery?: InboxQueryDiagnostics; commandId?: string; step?: string; copyPath?: "page_select" | "copy_button" | "field_select"; exitCode?: number; stderrTail?: string; stdoutTail?: string }>;
};
type SiteApiKeyCapture = { readonly origin: string; readonly path: string; readonly redaction: { x: number; y: number; width: number; height: number }; used: boolean };
// A public desktop configured for native API-key input is still a private-input desktop.
function desktopMacOnlySiteHosts(receipt: Pick<Receipt, "purpose" | "apiKeyId">) {
  return receipt.purpose === "public" && receipt.apiKeyId === undefined
    ? undefined
    : liveMacOnlySiteHosts();
}

type Session = { machine: EphemeralComputerMachine; receipt: Receipt; receiptPath: string; pointerPath: string; screenshotsPath: string; busy: boolean; initialized: boolean; closing?: boolean; privateInputAbort?: AbortController; pendingUpload?: { startedAt: number } | undefined; pendingFileUpload?: { path: string; targetX: number; targetY: number; targetWindowId: number }; secretInputActive: boolean; secretInputFailed?: boolean; secretInputKind?: SecretKind; newPasswordTypedAt?: string; newPasswordConfirm?: { handle: string; origin: string; state: "waiting" | "issuing" | "issued" }; sitePasswordPromoted?: boolean; screenshotRequired?: boolean; appleCodeAfterAt?: string; stripePasswordSubmittedAt?: string; stripeVerificationClickAt?: string; siteLoginSubmittedAt?: string; siteVerificationClickAt?: string; stripeSignInSubmittedKinds?: Set<"identifier" | "password" | "totp">; stripePairingFailed?: boolean; stripeLoginStarted?: boolean; stripeKeyCaptured?: boolean; siteApiKeyCapture?: SiteApiKeyCapture; jobId: string; secretKindsCreated: Set<SecretKind>; secretKindsCreating: Set<SecretKind>; pendingProviderHandles: Set<string>; inFlightProviderHandle?: string; lastScreenshotAt?: number; lastScreenshotActionCount?: number; lastScreenshotWasMasked?: boolean; lastScreenshotWindowFingerprint?: string; typedFieldRedactions?: Array<{ x: number; y: number; width: number; height: number }>; secretRedactions?: Array<{ x: number; y: number; width: number; height: number }>; idleTimer?: ReturnType<typeof setTimeout> };
const sessions = new Map<string, Session>();
const starting = new Set<string>();
const invalid = (message: string) => new ProjectBoardFailure({ code: "work_conflict", detail: message });
// Revoking an ActAs copy is three sequential custody calls (list, delete, 401 probe), so allow
// time for all three; a short cap reported confirmed revocations as unknown.
const revokeProviderHandle = async (providerHandle: string, timeoutMs = 30_000) => {
  if (!secretProvider) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      secretProvider.revoke(providerHandle),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
  } catch { return false; }
  finally { if (timer) clearTimeout(timer); }
};
const reconcileUnknownProviderCopies = async (receipt: Receipt): Promise<boolean> => {
  if (receipt.secretLeaseIssuance !== "unknown" || !receipt.jobId || !secretProvider) return false;
  const flow = receipt.purpose === "site-sign-in" ? "site-sign-in" : receipt.purpose === "apple-asc" ? "apple-sign-in" : undefined;
  if (!flow) return false;
  try {
    const confirmed = await secretProvider.reconcileJobCopies({ threadId: receipt.threadId as ThreadId, jobId: receipt.jobId, flow,
      ...(receipt.siteId && flow === "site-sign-in" ? { siteId: receipt.siteId } : {}) });
    receipt.providerCopySettlement = confirmed ? "confirmed_absent" : "unknown";
    return confirmed;
  } catch {
    receipt.providerCopySettlement = "unknown";
    return false;
  }
};
const reconcileDurablePrivateHandles = async (receipt: Receipt): Promise<boolean> => {
  if (receipt.privateHandleAccounting !== "durable_v1" || !receipt.jobId || !secretProvider?.reconcileJobLeases) return false;
  const attempted = receipt.secretLeaseIssuance !== "not_requested" ||
    (receipt.operations as ReceiptOperation[]).some((operation) => "operation" in operation && operation.operation === "secret_create");
  if (!attempted) return true;
  const flow = receipt.apiKeyId ? "app-api-key" : receipt.purpose === "site-sign-in" ? "site-sign-in"
    : receipt.purpose === "apple-asc" ? "apple-sign-in" : receipt.purpose === "stripe-dashboard" ? "stripe-dashboard" : undefined;
  if (!flow) return false;
  try {
    const accounting = await secretProvider.reconcileJobLeases({ threadId: receipt.threadId as ThreadId, jobId: receipt.jobId, flow,
      ...(receipt.siteId && flow === "site-sign-in" ? { siteId: receipt.siteId } : {}) });
    if (!accounting.copiesAbsent || accounting.pendingCount !== 0 || accounting.revokedCount > accounting.issuedCount) return false;
    receipt.issuedPrivateHandleCount = accounting.issuedCount;
    receipt.secretLeaseIssuance = accounting.issuedCount > 0 ? "issued" : "not_requested";
    receipt.privateHandleRevocations = Array.from({ length: accounting.issuedCount }, (_, index) => ({
      at: receipt.secretLeaseIssuedAt ?? receipt.startedAt,
      outcome: index < accounting.revokedCount ? "confirmed" as const : "unknown" as const,
    }));
    receipt.providerCopySettlement = "confirmed_absent";
    return true;
  } catch { return false; }
};
const shellWord = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
const ReceiptSchema = Schema.Struct({
  version: Schema.Literals([2, 3]),
  threadId: Schema.String,
  jobId: Schema.optionalKey(Schema.String),
  machineId: Schema.optionalKey(Schema.String),
  startRequest: Schema.optionalKey(Schema.Struct({ type: Schema.Literal("small"), ttlSeconds: Schema.Literal(1800), noEnv: Schema.Literal(true), noSnapshots: Schema.Literal(true) })),
  purpose: Schema.optionalKey(Schema.Literals(["public", "apple-asc", "stripe-dashboard", "site-sign-in"])),
  siteId: Schema.optionalKey(Schema.String),
  apiKeyId: Schema.optionalKey(Schema.String),
  providerCreateResponseFields: Schema.optionalKey(Schema.Array(Schema.String)),
  providerSnapshotsDisabled: Schema.optionalKey(Schema.Boolean),
  providerEnvironmentExcluded: Schema.optionalKey(Schema.Boolean),
  privateStdinVerified: Schema.optionalKey(Schema.Boolean),
  preflightCommandId: Schema.optionalKey(Schema.String),
  status: Schema.Literals(["starting", "running", "stopped", "cleanup_failed"]),
  startedAt: Schema.String,
  deadlineAt: Schema.String,
  endedAt: Schema.optionalKey(Schema.String),
  stopVerified: Schema.optionalKey(Schema.Boolean),
  stopRequested: Schema.optionalKey(Schema.Boolean),
  stopOperationId: Schema.optionalKey(Schema.String),
  removalConfirmed: Schema.optionalKey(Schema.Boolean),
  stopSettlement: Schema.optionalKey(Schema.Literals(["complete_inventory_absent_no_secret", "complete_inventory_absent_secret_handles_revoked", "complete_inventory_absent_secret_handles_revoked_provider_copies_absent", "leases_expired", "boat_ttl_elapsed_no_machine", "boat_refused_before_create"])),
  terminalStopCompletion: Schema.optionalKey(Schema.Literals(["completed", "unknown", "failed"])),
  diskErasure: Schema.optionalKey(Schema.Literal("unknown")),
  finalBillingCutoff: Schema.optionalKey(Schema.Literal("unknown")),
  profileWipeConfirmed: Schema.optionalKey(Schema.Boolean),
  secretLeaseIssuance: Schema.optionalKey(Schema.Literals(["not_requested", "issued", "unknown"])),
  privateHandleAccounting: Schema.optionalKey(Schema.Literal("durable_v1")),
  issuedPrivateHandleCount: Schema.optionalKey(Schema.Number),
  secretLeaseIssuedAt: Schema.optionalKey(Schema.String),
  providerCopySettlement: Schema.optionalKey(Schema.Literals(["unknown", "confirmed_absent"])),
  privateHandleRevocations: Schema.optionalKey(Schema.Array(Schema.Struct({ at: Schema.String, outcome: Schema.Literals(["confirmed", "unknown"]) }))),
  stopError: Schema.optionalKey(Schema.String),
  actionCount: Schema.Number,
  durationSeconds: Schema.optionalKey(Schema.Number),
  screenshotRetention: Schema.optionalKey(Schema.Struct({ maxImages: Schema.Number, ttlHours: Schema.Number })),
  screenshots: Schema.Array(Schema.Struct({ at: Schema.String, path: Schema.String, sha256: Schema.String, bytes: Schema.optionalKey(Schema.Number), retained: Schema.optionalKey(Schema.Boolean), expiresAt: Schema.optionalKey(Schema.String) })),
  operations: Schema.Array(Schema.Union([
    Schema.Struct({ at: Schema.String, operation: Schema.Literals(["start", "screenshot", "secret_redactions_cleared", "click", "move", "drag", "type", "key", "scroll", "upload_file", "upload_drag", "open_url", "stripe_pairing", "stripe_key_capture", "site_api_key_capture", "site_password_promote", "secret_create", "secret_type", "secret_submit", "secret_open_link", "upload", "stop"]), copyPath: Schema.optionalKey(Schema.Literals(["page_select", "copy_button", "field_select"])) }),
    Schema.Struct({ kind: Schema.Literal("acknowledged_unverified"), by: Schema.String, evidence: Schema.String, evidenceSha256: Schema.String, inventoryEvidence: Schema.String, inventoryEvidenceSha256: Schema.String, actAsClientsEvidence: Schema.optionalKey(Schema.String), actAsClientsEvidenceSha256: Schema.optionalKey(Schema.String), actAsOwnerThread: Schema.optionalKey(Schema.String), releaseLeaseAttestation: Schema.optionalKey(Schema.String), actAsOwnerLeaseAttestation: Schema.optionalKey(Schema.String), custodyEvidenceRecord: Schema.optionalKey(Schema.String), custodyEvidenceRecordSha256: Schema.optionalKey(Schema.String), jobCopyHistoryComplete: Schema.optionalKey(Schema.Boolean), at: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("provider_inventory_absent"), at: Schema.String, machineId: Schema.String, settlement: Schema.optionalKey(Schema.Literals(["complete_inventory_absent_no_secret", "complete_inventory_absent_secret_handles_revoked", "complete_inventory_absent_secret_handles_revoked_provider_copies_absent"])), inventoryEvidenceSha256: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("provider_stop_completed"), at: Schema.String, machineId: Schema.String, evidenceSha256: Schema.optionalKey(Schema.String), stopOperationId: Schema.optionalKey(Schema.String) }),
  ])),
  failures: Schema.Array(Schema.Struct({ at: Schema.String, operation: Schema.Literals(["start", "screenshot", "secret_redactions_cleared", "click", "move", "drag", "type", "key", "scroll", "upload_file", "upload_drag", "open_url", "stripe_pairing", "stripe_key_capture", "site_api_key_capture", "site_password_promote", "secret_create", "secret_type", "secret_submit", "secret_open_link", "upload", "stop"]), detail: Schema.String, providerCategory: Schema.optionalKey(Schema.Literals(["connection_not_granted", "management_connection_missing", "actas_unavailable", "actas_rejected", "invalid_provider_response", "provider_unavailable", "unknown", "host_vault_capability_missing", "host_vault_unavailable", "host_vault_rejected", "mail_copy_unavailable", "mail_lookup_unavailable", "mail_lookup_rejected", "mail_code_unavailable", "mail_result_invalid", "provider_lease_expired", "connection_name_unknown", "identity_missing"])), providerErrorName: Schema.optionalKey(Schema.Literals(["Error", "TypeError", "SyntaxError", "AbortError", "TimeoutError", "ComputerUseSecretProviderFailure", "OtherError"])), providerErrorCode: Schema.optionalKey(Schema.String), inboxQueryState: Schema.optionalKey(Schema.Literals(["not_started", "queried", "unavailable"])), inboxQuery: Schema.optionalKey(Schema.Struct({ messagesScanned: Schema.Number, freshMessageCount: Schema.Number, senderMatchCount: Schema.Number, subjectMatchCount: Schema.Number, authenticatedSenderMatchCount: Schema.Number, codeMatchCount: Schema.Number, freshnessMatched: Schema.Boolean, senderMatched: Schema.Boolean, subjectMatched: Schema.Boolean })), commandId: Schema.optionalKey(Schema.String), step: Schema.optionalKey(Schema.String), copyPath: Schema.optionalKey(Schema.Literals(["page_select", "copy_button", "field_select"])), copyAt: Schema.optionalKey(Schema.Struct({ x: Schema.Number, y: Schema.Number })), fieldAt: Schema.optionalKey(Schema.Struct({ x: Schema.Number, y: Schema.Number })), exitCode: Schema.optionalKey(Schema.Number), stderrTail: Schema.optionalKey(Schema.String), stdoutTail: Schema.optionalKey(Schema.String) })),
});
const decodeReceipt = Schema.decodeUnknownSync(Schema.fromJsonString(ReceiptSchema));
const encodeReceipt = Schema.encodeSync(Schema.fromJsonString(ReceiptSchema));

const keyPattern = /^[A-Za-z0-9_+-]{1,24}$/;
const keys = new Set([
  "CTRL", "CONTROL", "ALT", "SHIFT", "META", "ENTER", "RETURN", "TAB", "ESC", "ESCAPE",
  "BACKSPACE", "DELETE", "SPACE", "UP", "DOWN", "LEFT", "RIGHT", "HOME", "END", "PAGEUP", "PAGEDOWN",
  "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
]);
const keyMap: Record<string, string> = {
  CTRL: "ctrl", CONTROL: "ctrl", ALT: "alt", SHIFT: "shift", META: "super",
  ENTER: "Return", RETURN: "Return", TAB: "Tab", ESC: "Escape", ESCAPE: "Escape",
  BACKSPACE: "BackSpace", DELETE: "Delete", SPACE: "space", UP: "Up", DOWN: "Down",
  LEFT: "Left", RIGHT: "Right", HOME: "Home", END: "End", PAGEUP: "Page_Up", PAGEDOWN: "Page_Down",
};
const viewportKeys = new Set(["UP", "DOWN", "HOME", "END", "PAGEUP", "PAGEDOWN", "SPACE", "TAB"]);

export function computerUseReceiptPointerPath(dataRoot: string, threadId: ThreadId) {
  const pointerFor = (root: string) => path.join(
    root,
    "computer-use",
    crypto.createHash("sha256").update(threadId).digest("hex"),
    "current.json",
  );
  const current = pointerFor(dataRoot);
  // Some desktop launches moved TURNLESS_EXPERIMENT_ROOT into t3/userdata,
  // while existing seat receipts remained beside that directory. Reuse that
  // pointer only when the configured-root pointer is absent and it exists.
  if (path.basename(dataRoot) === "userdata" && path.basename(path.dirname(dataRoot)) === "t3") {
    const previousRootPointer = pointerFor(path.dirname(path.dirname(dataRoot)));
    if (!fs.existsSync(current) && fs.existsSync(previousRootPointer)) return previousRootPointer;
  }
  return current;
}

/*
 * Keep all receipt reads and writes on the same resolved seat directory so an
 * existing pointer cannot be mistaken for a missing receipt and overwritten.
 */
function seatPathFor(dataRoot: string, threadId: ThreadId) {
  return path.dirname(computerUseReceiptPointerPath(dataRoot, threadId));
}

function dirs(dataRoot: string, threadId: ThreadId, machineId?: string) {
  const seat = seatPathFor(dataRoot, threadId);
  const pointerPath = computerUseReceiptPointerPath(dataRoot, threadId);
  const machine = machineId ? path.join(seat, "machines", machineId) : undefined;
  if (machine) fs.mkdirSync(path.join(machine, "screenshots"), { recursive: true, mode: 0o700 });
  else fs.mkdirSync(seat, { recursive: true, mode: 0o700 });
  return { seat, machine, pointerPath, receiptPath: machine ? path.join(machine, "session.json") : pointerPath, screenshots: machine ? path.join(machine, "screenshots") : undefined };
}

function save(session: Session) {
  const value = `${encodeReceipt(session.receipt)}\n`;
  fs.writeFileSync(session.receiptPath, value, { mode: 0o600 });
  updatePointerIfOwned(session.pointerPath, value, {
    ...(session.receipt.jobId ? { jobId: session.receipt.jobId } : {}),
    ...(session.receipt.machineId ? { machineId: session.receipt.machineId } : {}),
  });
}

function writeReceipt(receiptPath: string, receipt: Receipt) {
  fs.writeFileSync(receiptPath, `${encodeReceipt(receipt)}\n`, { mode: 0o600 });
}

export function parseComputerUseReceipt(contents: string, threadId: ThreadId): Receipt | undefined {
  try {
    const decoded = decodeReceipt(contents);
    if ((decoded.version !== 2 && decoded.version !== 3) || decoded.threadId !== threadId || (decoded.machineId !== undefined && !/^bx_[a-zA-Z0-9_-]{4,64}$/.test(decoded.machineId))) return undefined;
    // Site sign-in is retired for new work but legacy receipts must remain
    // readable so computer_stop can reconcile their provider lifecycle.
    const knownPurpose = decoded.purpose === undefined || decoded.purpose === "public" || decoded.purpose === "apple-asc" || decoded.purpose === "stripe-dashboard" || decoded.purpose === "site-sign-in";
    if (!knownPurpose && (decoded.status !== "stopped" || !isComputerReceiptSettled(decoded as unknown as AcknowledgableReceipt))) return undefined;
    const value = decoded.version === 2
      ? {
          ...decoded,
          version: 3 as const,
          startRequest: { type: "small" as const, ttlSeconds: 1800 as const, noEnv: true as const, noSnapshots: true as const },
          ...(decoded.status === "cleanup_failed"
            ? { stopRequested: true, terminalStopCompletion: "unknown" as const, diskErasure: "unknown" as const }
            : {}),
          ...(decoded.status === "stopped"
            ? {
                status: "cleanup_failed" as const,
                stopVerified: false,
                stopRequested: true,
                terminalStopCompletion: "unknown" as const,
                diskErasure: "unknown" as const,
                stopError: "Legacy receipt cannot distinguish inventory removal from terminal stop completion.",
              }
            : {}),
        }
      : decoded;
    // The codec validates external JSON; this private copy is mutated as the receipt advances.
    return value as unknown as Receipt;
  } catch {
    return undefined;
  }
}

/** Regression-test hook for legacy receipts written by earlier site-flow builds. */
export function computerUseReceiptIsReadable(contents: string, threadId: ThreadId): boolean {
  return parseComputerUseReceipt(contents, threadId) !== undefined;
}

function readReceipt(receiptPath: string, threadId: ThreadId): Receipt | undefined {
  try { return parseComputerUseReceipt(fs.readFileSync(receiptPath, "utf8"), threadId); }
  catch { return undefined; }
}

/**
 * Internal administrator-only control path. Intentionally not part of
 * `computerUse` or any MCP toolkit. It derives the actor from the authenticated
 * invocation and the administrator set from ProjectBoardService; it never calls Boat.
 */
export const acknowledgeUnverifiedComputerReceipt = Effect.fn("Turnless.computerUseAcknowledgeUnverifiedReceipt")(function* (scope: ProjectBoardScope, input: {
  dataRoot: string;
  companyRoot: string;
  targetThreadId: string;
  machineId: string;
  evidencePath: string;
  actAsClientsEvidencePath?: string;
  noLeaseCustodyEvidencePath?: string;
  at?: string;
}) {
  const board = yield* ProjectBoardService.ProjectBoardService;
  const admins = (yield* board.admins(scope, { command: "admins" })) as { administrators: ReadonlyArray<string> };
  if (!admins.administrators.includes(scope.invokingThreadId))
    return yield* new ProjectBoardFailure({ code: "permission_denied", detail: "Only roster administrators can acknowledge unverified computer receipts." });
  return yield* Effect.try({ try: () => acknowledgeUnverifiedComputerReceiptFiles({ ...input, threadId: input.targetThreadId as ThreadId, administratorThreadId: scope.invokingThreadId, administrators: admins.administrators }), catch: (cause) => new ProjectBoardFailure({ code: "work_conflict", detail: cause instanceof Error ? cause.message : "Could not acknowledge this computer-use receipt." }) });
});

/** Admin-only reconciliation against the same host Boat account used by starts. */
export const reconcileComputerUseReceipt = Effect.fn("Turnless.computerUseReceiptReconcile")(function* (scope: ProjectBoardScope, input: {
  targetThreadId: string;
  machineId: string;
}) {
  const board = yield* ProjectBoardService.ProjectBoardService;
  const admins = (yield* board.admins(scope, { command: "admins" })) as { administrators: ReadonlyArray<string> };
  if (!admins.administrators.includes(scope.invokingThreadId))
    return yield* new ProjectBoardFailure({ code: "permission_denied", detail: "Only roster administrators can reconcile another seat's computer-use receipt." });
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.targetThreadId) ||
      !/^bx_[A-Za-z0-9_-]{4,64}$/.test(input.machineId))
    return yield* new ProjectBoardFailure({ code: "work_conflict", detail: "Supply the exact target seat and Boat machine ID." });
  if (sessions.has(input.targetThreadId as ThreadId))
    return yield* new ProjectBoardFailure({ code: "work_conflict", detail: "The target seat still has an in-process computer session; reconcile it through that session's stop path." });
  const dataRoot = process.env.TURNLESS_EXPERIMENT_ROOT;
  if (!dataRoot)
    return yield* new ProjectBoardFailure({ code: "board_unavailable", detail: "The computer-use receipt store is unavailable." });

  const seat = seatPathFor(dataRoot, input.targetThreadId as ThreadId);
  const machineDirectory = path.join(seat, "machines", input.machineId);
  const receiptPath = path.join(machineDirectory, "session.json");
  const pointerPath = computerUseReceiptPointerPath(dataRoot, input.targetThreadId as ThreadId);
  try {
    for (const directory of [seat, path.join(seat, "machines"), machineDirectory]) {
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(directory) !== path.resolve(directory))
        throw new Error("receipt directory is not a regular path");
    }
    const stat = fs.lstatSync(receiptPath);
    if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(receiptPath) !== path.resolve(receiptPath))
      throw new Error("receipt file is not a regular path");
  } catch {
    return yield* new ProjectBoardFailure({ code: "source_unavailable", detail: "The exact machine receipt is unavailable at its expected seat path." });
  }
  const receipt = readReceipt(receiptPath, input.targetThreadId as ThreadId);
  if (!receipt || receipt.machineId !== input.machineId)
    return yield* new ProjectBoardFailure({ code: "source_unavailable", detail: "The exact machine receipt is unreadable or does not match the requested machine." });
  if (isComputerReceiptSettled(receipt as unknown as AcknowledgableReceipt))
    return { reconciled: true, alreadySettled: true, machineId: input.machineId, stopVerified: receipt.stopVerified === true, receiptPath };
  if (receipt.status !== "cleanup_failed" && receipt.status !== "stopped")
    return yield* new ProjectBoardFailure({ code: "work_conflict", detail: "Only a stale failed or lease-incomplete stopped receipt can be reconciled." });

  const persist = () => {
    const bytes = `${encodeReceipt(receipt)}\n`;
    writeReceipt(receiptPath, receipt);
    updatePointerIfOwned(pointerPath, bytes, {
      ...(receipt.jobId ? { jobId: receipt.jobId } : {}),
      machineId: input.machineId,
    });
  };
  const durableAccountingApplied = receipt.privateHandleAccounting === "durable_v1"
    ? yield* Effect.promise(() => reconcileDurablePrivateHandles(receipt))
    : false;
  if (!durableAccountingApplied && receipt.secretLeaseIssuance === "unknown") {
    yield* Effect.promise(() => reconcileUnknownProviderCopies(receipt));
  }
  persist();
  const settlement = absentInventorySettlementFor(receipt);
  // If a previous inventory observation already proved machine absence, finish
  // only the independently verified lease settlement; never invent a new hash.
  const priorAbsence = [...receipt.operations].reverse().find((operation): operation is Extract<ReceiptOperation, { kind: "provider_inventory_absent" }> =>
    "kind" in operation && operation.kind === "provider_inventory_absent" && operation.machineId === input.machineId &&
    /^[a-f0-9]{64}$/i.test(operation.inventoryEvidenceSha256));
  if (receipt.stopVerified === true && priorAbsence && settlement) {
    receipt.stopSettlement = settlement;
    priorAbsence.settlement = settlement;
    persist();
  }
  const boat = yield* Effect.promise(boatAvailability);
  if (!boat.available || !boat.binary)
    return yield* new ProjectBoardFailure({ code: "board_unavailable", detail: boat.reason });
  const boatBinaryPath = boat.binary;
  let observation: Awaited<ReturnType<typeof observeEphemeralComputerMachineById>>;
  try {
    observation = yield* Effect.promise(() => observeEphemeralComputerMachineById(input.machineId, {
      boat: boatBinaryPath,
      environment: { ...process.env, ...(boat.home ? { HOME: boat.home } : {}) },
    }));
  } catch {
    receipt.status = "cleanup_failed";
    receipt.diskErasure ??= "unknown";
    receipt.finalBillingCutoff ??= "unknown";
    receipt.stopVerified = false;
    receipt.stopError = "boat_stop_unconfirmed";
    persist();
    return {
      reconciled: false,
      machineId: input.machineId,
      stopVerified: false,
      missingEvidence: receipt.stopError,
      receiptPath,
    };
  }

  if (observation.state === "present") {
    receipt.status = "cleanup_failed";
    receipt.stopVerified = false;
    receipt.stopError = "boat_machine_still_present";
    persist();
    return { reconciled: false, machineId: input.machineId, stopVerified: false, missingEvidence: receipt.stopError, receiptPath };
  }

  if (observation.state === "absent") {
    if (receipt.stopVerified !== true) Object.assign(receipt, reconcileAbsentInventoryReceipt({
      receipt: receipt as unknown as AcknowledgableReceipt,
      machineId: input.machineId,
      ...(settlement ? { settlement } : {}),
      inventoryEvidenceSha256: observation.evidenceSha256,
      at: nowIso(),
    }));
  } else {
    receipt.stopVerified = true;
    receipt.removalConfirmed = true;
    receipt.terminalStopCompletion = "completed";
    receipt.operations.push({ kind: "provider_stop_completed", at: nowIso(), machineId: input.machineId,
      evidenceSha256: observation.evidenceSha256,
      ...(receipt.stopOperationId ? { stopOperationId: receipt.stopOperationId } : {}) });
  }

  const missingEvidence = missingSecretLeaseEvidence(receipt as unknown as AcknowledgableReceipt);
  receipt.endedAt ??= nowIso();
  receipt.status = missingEvidence ? "cleanup_failed" : observation.state === "absent" ? "cleanup_failed" : "stopped";
  receipt.stopVerified = true;
  receipt.removalConfirmed = true;
  if (missingEvidence) receipt.stopError = missingEvidence;
  else delete receipt.stopError;
  persist();
  return {
    reconciled: missingEvidence === undefined && isComputerReceiptSettled(receipt as unknown as AcknowledgableReceipt),
    machineId: input.machineId,
    stopVerified: true,
    ...(receipt.stopSettlement ? { stopSettlement: receipt.stopSettlement } : {}),
    ...(missingEvidence ? { missingEvidence } : {}),
    receiptPath,
  };
});

/** Internal administrator-only control path. Deliberately absent from all seat toolkits. */
function acknowledgeUnverifiedComputerReceiptFiles(input: {
  dataRoot: string;
  companyRoot: string;
  targetThreadId: string;
  threadId: ThreadId;
  machineId: string;
  administratorThreadId: string;
  administrators: ReadonlyArray<string>;
  evidencePath: string;
  actAsClientsEvidencePath?: string;
  noLeaseCustodyEvidencePath?: string;
  at?: string;
}): { receiptPath: string; receipt: Receipt } {
  if (!/^bx_[a-zA-Z0-9_-]{4,64}$/.test(input.machineId)) throw new Error("Invalid computer machine ID.");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.targetThreadId)) throw new Error("Invalid target thread ID.");
  const liveSession = sessions.get(input.threadId);
  if (liveSession && (liveSession.receipt.status !== "cleanup_failed" || liveSession.busy || liveSession.pendingProviderHandles.size > 0))
    throw new Error("Only an idle cleanup_failed session with no pending private handles can be acknowledged.");
  const seat = path.join(input.dataRoot, "computer-use", crypto.createHash("sha256").update(input.threadId).digest("hex"));
  const machineDirectory = path.join(seat, "machines", input.machineId);
  const where = { receiptPath: path.join(machineDirectory, "session.json"), pointerPath: path.join(seat, "current.json") };
  for (const directory of [seat, path.join(seat, "machines"), machineDirectory]) {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(directory) !== path.resolve(directory))
      throw new Error("Receipt directories must be regular paths inside the computer-use data root.");
  }
  for (const file of [where.receiptPath, where.pointerPath]) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(file) !== path.resolve(file))
      throw new Error("Receipt and pointer must be regular files.");
  }
  const receiptBytes = fs.readFileSync(where.receiptPath);
  const receipt = parseComputerUseReceipt(receiptBytes.toString("utf8"), input.threadId);
  const pointer = readReceipt(where.pointerPath, input.threadId);
  if (!receipt || !pointer || receipt.machineId !== input.machineId || pointer.machineId !== input.machineId || receipt.jobId !== pointer.jobId)
    throw new Error("The machine receipt is missing or is not the current seat receipt.");
  const companyRoot = fs.realpathSync(input.companyRoot);
  const rootStat = fs.lstatSync(input.companyRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("Company root must be a regular directory.");
  if (path.isAbsolute(input.evidencePath)) throw new Error("Evidence path must be relative to the company folder.");
  const resolvedEvidencePath = path.resolve(companyRoot, input.evidencePath);
  const relativeEvidencePath = path.relative(companyRoot, resolvedEvidencePath);
  if (relativeEvidencePath.startsWith("..") || path.isAbsolute(relativeEvidencePath)) throw new Error("Evidence path must stay within the company folder.");
  const evidenceParts = relativeEvidencePath.split(path.sep);
  if (evidenceParts.length < 3 || evidenceParts.at(-2) !== input.machineId || !/^(documented-reconciliation|reconciliation)\.json$/.test(evidenceParts.at(-1) ?? ""))
    throw new Error("Evidence must be this machine's provider reconciliation file.");
  const readRegularFile = (file: string) => {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(file) !== file) throw new Error("Evidence and receipt paths must be regular files without symlink components.");
    return fs.readFileSync(file);
  };
  const receiptSha256 = crypto.createHash("sha256").update(receiptBytes).digest("hex");
  const evidenceBytes = readRegularFile(resolvedEvidencePath);
  const evidenceSha256 = crypto.createHash("sha256").update(evidenceBytes).digest("hex");
  const parsedEvidence = JSON.parse(evidenceBytes.toString("utf8")) as Record<string, unknown>;
  const inventoryEvidencePath = parsedEvidence.inventory ? resolvedEvidencePath : path.join(path.dirname(resolvedEvidencePath), "reconciliation.json");
  const inventoryBytes = inventoryEvidencePath === resolvedEvidencePath ? evidenceBytes : readRegularFile(inventoryEvidencePath);
  const inventoryEvidenceSha256 = crypto.createHash("sha256").update(inventoryBytes).digest("hex");
  const inventoryRecord = JSON.parse(inventoryBytes.toString("utf8")) as Record<string, unknown>;
  const actAsClientsEvidencePath = input.actAsClientsEvidencePath;
  let actAsClientsEvidence: Record<string, unknown> | undefined;
  let actAsClientsEvidenceSha256: string | undefined;
  let noLeaseCustodyEvidence: NoLeaseCustodyEvidence | undefined;
  let noLeaseCustodyEvidenceRecordPath: string | undefined;
  let noLeaseCustodyEvidenceRecordSha256: string | undefined;
  if (actAsClientsEvidencePath) {
    if (path.isAbsolute(actAsClientsEvidencePath)) throw new Error("ActAs custody evidence must be company-relative.");
    const resolvedActAsPath = path.resolve(companyRoot, actAsClientsEvidencePath);
    if (path.relative(companyRoot, resolvedActAsPath).startsWith("..")) throw new Error("ActAs custody evidence must stay within the company folder.");
    const bytes = readRegularFile(resolvedActAsPath);
    actAsClientsEvidenceSha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    actAsClientsEvidence = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    if (!input.noLeaseCustodyEvidencePath || path.isAbsolute(input.noLeaseCustodyEvidencePath)) throw new Error("A company-local custody evidence record is required with the ActAs client snapshot.");
    const resolvedManifest = path.resolve(companyRoot, input.noLeaseCustodyEvidencePath);
    if (path.relative(companyRoot, resolvedManifest).startsWith("..")) throw new Error("Custody evidence record must stay within the company folder.");
    const manifestBytes = readRegularFile(resolvedManifest);
    noLeaseCustodyEvidenceRecordPath = path.relative(companyRoot, resolvedManifest);
    noLeaseCustodyEvidenceRecordSha256 = crypto.createHash("sha256").update(manifestBytes).digest("hex");
    noLeaseCustodyEvidence = decodeNoLeaseCustodyEvidence(JSON.parse(manifestBytes.toString("utf8")) as unknown);
    if (path.isAbsolute(noLeaseCustodyEvidence.evidencePath)) throw new Error("Custody evidence snapshot path must be company-relative.");
    const manifestSnapshotPath = path.resolve(companyRoot, noLeaseCustodyEvidence.evidencePath);
    if (path.relative(companyRoot, manifestSnapshotPath).startsWith("..") || manifestSnapshotPath !== resolvedActAsPath)
      throw new Error("Custody evidence record must name the exact snapshot file being acknowledged.");
    noLeaseCustodyEvidence.evidencePath = path.relative(companyRoot, resolvedActAsPath);
  }
  const acknowledgementInput = {
    receipt: receipt as unknown as AcknowledgableReceipt,
    machineId: input.machineId,
    administratorThreadId: input.administratorThreadId,
    administrators: input.administrators,
    evidencePath: relativeEvidencePath,
    inventoryEvidencePath: path.relative(companyRoot, inventoryEvidencePath),
    receiptSha256,
    evidenceSha256,
    inventoryEvidenceSha256,
    evidence: parsedEvidence,
    inventoryEvidence: inventoryRecord,
    targetThreadId: input.targetThreadId,
    ...(actAsClientsEvidencePath ? { actAsClientsEvidencePath, actAsClientsEvidenceSha256: actAsClientsEvidenceSha256!, actAsClientsEvidence } : {}),
    ...(noLeaseCustodyEvidence ? { noLeaseCustodyEvidence, noLeaseCustodyEvidenceRecordPath: noLeaseCustodyEvidenceRecordPath!, noLeaseCustodyEvidenceRecordSha256: noLeaseCustodyEvidenceRecordSha256! } : {}),
    at: input.at ?? nowIso(),
  };
  const acknowledged = acknowledgeUnverifiedReceipt(acknowledgementInput) as unknown as Receipt;
  writeReceipt(where.receiptPath, acknowledged);
  updatePointerIfOwned(where.pointerPath, `${encodeReceipt(acknowledged)}\n`, {
    ...(acknowledged.jobId ? { jobId: acknowledged.jobId } : {}),
    ...(acknowledged.machineId ? { machineId: acknowledged.machineId } : {}),
  });
  if (liveSession) {
    if (liveSession.idleTimer) clearTimeout(liveSession.idleTimer);
    liveSession.closing = true;
    sessions.delete(input.threadId);
  }
  return { receiptPath: where.receiptPath, receipt: acknowledged };
}

function settled(receipt: Receipt): boolean {
  return isComputerReceiptSettled(receipt as unknown as AcknowledgableReceipt);
}

const checkReceiptHolds = Effect.fn("Turnless.computerUseReceiptHolds")(function* (
  invocation: McpInvocationContext.McpInvocationScope,
  receipt: Receipt,
) {
  const refusal = yield* refusedComputerUseTarget(invocation.agentRunThreadId, computerUseTarget(receipt));
  if (refusal !== undefined) return yield* invalid(refusal);
});

const active = Effect.fn("Turnless.activeComputerUse")(function* (
  dataRoot: string | undefined,
  invocation: McpInvocationContext.McpInvocationScope,
) {
  const { threadId } = invocation;
  if (!dataRoot) return yield* invalid("Computer use is unavailable because this Turnless seat has no data root.");
  const session = sessions.get(threadId);
  if (!session || session.receipt.status !== "running" || !session.initialized || session.closing) {
    const receiptPath = dataRoot ? dirs(dataRoot, threadId).pointerPath : "";
    const receipt = receiptPath ? readReceipt(receiptPath, threadId) : undefined;
    if (receiptPath && fs.existsSync(receiptPath) && !receipt)
      return yield* invalid("A computer-use receipt is unreadable; do not start or act until its machine is reconciled.");
    if ((receipt?.status === "starting" || receipt?.status === "running" || receipt?.status === "cleanup_failed") && !settled(receipt))
      return yield* invalid("A previous computer machine has a pending receipt; call computer.stop to reconcile it before starting another.");
    return yield* invalid("No active computer session. Call computer.start first.");
  }
  yield* checkReceiptHolds(invocation, session.receipt);
  return session;
});

function touch(session: Session) {
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => { void stopSession(session).catch(() => undefined); }, IDLE_STOP_MS);
  session.idleTimer.unref?.();
}

async function withSessionBusy<T>(session: Session, operation: () => Promise<T>): Promise<T> {
  if (session.pendingUpload) {
    throw invalid(computerUploadBusyMessage(session.pendingUpload.startedAt));
  }
  if (session.busy || session.closing) throw invalid("A computer action is already running or the job is closing; retry after it finishes.");
  session.busy = true;
  try { return await operation(); }
  finally { session.busy = false; }
}

const verificationLinkFailureSteps = new Set([
  "private screenshot window unavailable",
  "private Chrome profile unavailable",
  "managed Chrome window unavailable",
  "link consume or type failed",
  "link lookup failed",
  "link payload invalid",
  "link typing failed",
  "link opened but revoke unconfirmed",
]);
const verificationLinkAttemptStep = (failureStep: string | undefined) =>
  failureStep === "provider_consume" ? "link lookup failed"
  : failureStep === "payload_validation" ? "link payload invalid"
  : failureStep === "stdin_type" ? "link typing failed"
  : failureStep === "provider_revoke" ? "link opened but revoke unconfirmed"
  : "link consume or type failed";

function releaseSessionAfterConfirmedStop(session: Session) {
  if (session.receipt.stopVerified !== true || session.receipt.removalConfirmed !== true) return;
  session.closing = true;
  if (session.idleTimer) clearTimeout(session.idleTimer);
  if (sessions.get(session.receipt.threadId) === session) sessions.delete(session.receipt.threadId);
}

async function executeAction(session: Session, operation: Operation, command: string, redact?: string) {
  try {
    const output = await session.machine.execute(command, 45);
    session.receipt.actionCount += operation === "screenshot" ? 0 : 1;
    session.receipt.operations.push({ at: nowIso(), operation });
    save(session);
    touch(session);
    return output;
  } catch (cause) {
    const failure = recordComputerActionFailure(session.receipt, operation, nowIso(), cause, redact);
    save(session);
    throw Object.assign(new Error(failure.detail), failure);
  }
}

async function enter(session: Session, operation: Operation, command: string, redact?: string) {
  return withSessionBusy(session, () => executeAction(session, operation, command, redact));
}

// A second submit (e.g. computer_key Return, then computer_secret_submit) used to read like a failure.
function noPrivateFieldToSubmit(session: Session) {
  const last = [...session.receipt.operations].reverse().find((entry) => "operation" in entry && entry.operation !== "screenshot");
  return !session.secretInputFailed && last && "operation" in last && last.operation === "secret_submit"
    ? "That private field was already submitted; take a screenshot to see the page and do not submit again."
    : "There is no safe private field awaiting submission; stop the machine if the previous action failed.";
}

const submitPrivateField = Effect.fn("Turnless.submitPrivateField")(function* (session: Session) {
  if (!session.secretInputActive || session.secretInputFailed) return yield* invalid(noPrivateFieldToSubmit(session));
  yield* Effect.tryPromise({ try: async () => {
    try {
      if (session.secretInputKind === "password" && session.receipt.purpose === "apple-asc") session.appleCodeAfterAt = nowIso();
      if (session.secretInputKind === "password" && session.receipt.purpose === "stripe-dashboard") session.stripePasswordSubmittedAt = nowIso();
      if ((session.secretInputKind === "password" || session.secretInputKind === "identifier") && session.receipt.purpose === "site-sign-in") {
        // Enter on a private field can itself send the email (forgot-password, magic link); links must arrive after it.
        session.siteLoginSubmittedAt = nowIso();
        session.siteVerificationClickAt = session.siteLoginSubmittedAt;
      }
      await enter(session, "secret_submit", "xdotool key --clearmodifiers Return");
    }
    catch { session.secretInputFailed = true; throw new Error("Private field submission is uncertain; stop the machine."); }
  }, catch: () => invalid("Private field submission is uncertain; stop the machine.") });
  delete session.secretInputKind;
  session.secretInputActive = false;
  delete session.lastScreenshotAt;
  delete session.lastScreenshotActionCount;
  session.screenshotRequired = true;
  return { submitted: true as const, screenshotFieldRedactionActive: true as const };
});

async function acceptedAction(session: Session, operation: Operation, command: string, redact?: string) {
  if (session.screenshotRequired) throw invalid(session.receipt.purpose === "public" && session.receipt.apiKeyId
    ? "Take the required masked screenshot immediately after private API-key input."
    : "Take the required screenshot before another desktop action.");
  if (session.secretInputFailed) throw invalid("Private input is uncertain; only stop this machine.");
  if (session.secretInputActive) throw invalid("Private input is pending submission; screenshots and ordinary actions are paused. Call computer_secret_submit (presses Enter) or stop the machine.");
  await enter(session, operation, command, redact);
  return { accepted: true as const };
}

function appleOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443") ||
        (url.hostname !== "apple.com" && !url.hostname.endsWith(".apple.com"))) return undefined;
    return url.origin;
  } catch { return undefined; }
}

function stripeOrigin(value: string): string | undefined {
  const url = safeHttpUrl(value);
  if (!url || url.protocol !== "https:" || (url.hostname !== "stripe.com" && !url.hostname.endsWith(".stripe.com")) || (url.port && url.port !== "443")) return undefined;
  return url.origin;
}

function originForPurpose(purpose: Purpose | undefined, value: string, siteId?: string): string | undefined {
  if (purpose === "site-sign-in") {
    const config = siteId ? secretProvider?.siteConfigFor(siteId) : undefined;
    const url = safeHttpUrl(value);
    return url && url.protocol === "https:" && (!url.port || url.port === "443") && config?.allowedOrigins.includes(url.origin) ? url.origin : undefined;
  }
  return purpose === "apple-asc" ? appleOrigin(value)
    : purpose === "stripe-dashboard" ? stripeOrigin(value)
      : undefined;
}

function privateProfileForPurpose(purpose: Purpose | undefined, siteId?: string): string | undefined {
  if (purpose === "site-sign-in" && siteId) return `/dev/shm/turnless-cu-site-${crypto.createHash("sha256").update(siteId).digest("hex").slice(0, 24)}`;
  return purpose === "apple-asc" ? "/dev/shm/turnless-cu-apple-profile"
    : purpose === "stripe-dashboard" ? "/dev/shm/turnless-cu-stripe-profile"
      : undefined;
}

function assertFreshVisualFocus(session: Session, input: { observedOrigin: string; focusedFieldConfirmed: boolean }) {
  if (!session.lastScreenshotAt || Date.now() - session.lastScreenshotAt > 60_000 || session.lastScreenshotActionCount !== session.receipt.actionCount)
    throw invalid("Take a fresh screenshot and verify the address bar and focused field immediately before private input.");
  if (!input.focusedFieldConfirmed)
    throw invalid("Private input requires visual confirmation of the configured HTTPS origin and focused field.");
  const origin = originForPurpose(activePurpose(session.receipt.purpose), input.observedOrigin, session.receipt.siteId);
  if (!origin) throw invalid("The visually confirmed origin is outside this job's HTTPS allowlist.");
  return origin;
}

function allSecretRedactions(session: Session) {
  return [...(session.typedFieldRedactions ?? []), ...(session.secretRedactions ?? [])];
}

async function captureWhileBusy(session: Session, input: { clearSecretRedactions?: boolean; confirmedNonSecretPage?: boolean } = {}) {
  if (session.secretInputFailed) throw invalid("Private input is uncertain; only stop this machine.");
  if (session.secretInputActive) throw invalid("Screenshots are paused until the private field has been submitted.");
  const clearSecretRedactions = input.clearSecretRedactions === true;
  const storedRedactions: ReadonlyArray<{ x: number; y: number; width: number; height: number }> = session.secretRedactions ?? [];
  const typedRedactions = session.typedFieldRedactions ?? [];
  let currentWindowFingerprint: string | undefined;
  if (storedRedactions.length || typedRedactions.length) {
    try { currentWindowFingerprint = desktopWindowFingerprint(await session.machine.execute(buildDesktopWindowFingerprintCommand(), 10)); }
    catch { /* Normal screenshots remain masked; clearing requires a verified fingerprint. */ }
  }
  // A changed active-window identity/title means the old field rectangle belongs to a
  // different page/window. Drop it before rendering that page so it cannot cover a
  // challenge or unrelated content. If identity cannot be checked, fail closed and keep it.
  const lifecycle = privateRedactionsForWindow({ redactions: storedRedactions,
    ...(session.lastScreenshotWindowFingerprint === undefined ? {} : { storedFingerprint: session.lastScreenshotWindowFingerprint }),
    ...(currentWindowFingerprint === undefined ? {} : { currentFingerprint: currentWindowFingerprint }) });
  const automaticClear = lifecycle.clear;
  if (clearSecretRedactions && (!automaticClear || typedRedactions.length > 0)) {
    const decision = decideSecretRedactionClear({
      secretInputActive: session.secretInputActive,
      secretInputFailed: false,
      pendingProviderHandleCount: session.pendingProviderHandles.size,
      providerHandleInFlight: session.inFlightProviderHandle !== undefined,
      siteApiKeyCaptureArmed: session.siteApiKeyCapture !== undefined,
      clearSecretRedactions,
      confirmedNonSecretPage: input.confirmedNonSecretPage === true,
      hasSecretRedactions: storedRedactions.length > 0 || typedRedactions.length > 0,
      lastScreenshotAt: session.lastScreenshotAt,
      lastScreenshotActionCount: session.lastScreenshotActionCount,
      actionCount: session.receipt.actionCount,
      now: Date.now(),
      lastScreenshotWasMasked: session.lastScreenshotWasMasked === true,
      lastScreenshotWindowFingerprint: session.lastScreenshotWindowFingerprint,
      currentWindowFingerprint,
    });
    if (!decision.allowed) throw invalid(`Private masks remain in place; ${decision.reason.replaceAll("_", " ")}.`);
  }
  // Typed boxes survive a window change; only a confirmed clear removes them.
  let redactions: ReadonlyArray<{ x: number; y: number; width: number; height: number }> =
    clearSecretRedactions ? [] : [...typedRedactions, ...(automaticClear ? [] : lifecycle.redactions)];
  // This explicit one-time-key mask is tied to the capture flow rather than a
  // page title. Keep it through masked screenshots until the copy is captured.
  // It is pixelated, not filled: the key stays unreadable but the Copy control stays locatable.
  // The whole display is pixelated, not just the armed box: sites repeat a new key elsewhere
  // (Cloudflare's sample curl command), and the value is unknown until capture, so it cannot be searched for.
  const pixelated = session.siteApiKeyCapture ? [{ x: 0, y: 0, width: DISPLAY.width, height: DISPLAY.height }] : [];
  const output = await executeAction(session, "screenshot", buildRedactedScreenshotPipeline(redactions, pixelated));
  if (clearSecretRedactions) {
    let afterFingerprint: string | undefined;
    try { afterFingerprint = desktopWindowFingerprint(await session.machine.execute(buildDesktopWindowFingerprintCommand(), 10)); }
    catch { /* Clearing is cancelled if the confirmed window cannot be rechecked. */ }
    if (!afterFingerprint || afterFingerprint !== currentWindowFingerprint)
      throw invalid("Private masks remain in place; the active window changed during the screenshot.");
  }
  let decoded: ReturnType<typeof decodeComputerScreenshot>;
  try { decoded = decodeComputerScreenshot(output, DISPLAY.width, DISPLAY.height); }
  catch { throw invalid("The computer did not return a complete PNG at the configured dimensions."); }
  const { bytes, base64, width, height } = decoded;
  const currentBytes = screenshotBytes(session.receipt.screenshots, session.screenshotsPath);
  if (screenshotStorageLimitExceeded(currentBytes, bytes.length)) {
    session.receipt.failures.push({ at: nowIso(), operation: "screenshot", detail: "job screenshot storage guard reached; prior records retained" });
    save(session);
    throw invalid(`This job reached its ${MAX_JOB_SCREENSHOT_BYTES} byte screenshot-storage guard. No new image was saved; prior records remain intact. Stop the job now.`);
  }
  const file = path.join(session.screenshotsPath, `${String(nextScreenshotIndex(session.screenshotsPath, session.receipt.screenshots)).padStart(3, "0")}.png`);
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  const at = nowIso();
  session.receipt.screenshots.push({ at, retained: true, bytes: bytes.length, path: file, sha256: crypto.createHash("sha256").update(bytes).digest("hex") });
  if (clearSecretRedactions || automaticClear) {
    session.secretRedactions = [];
    if (clearSecretRedactions) delete session.typedFieldRedactions;
    if (clearSecretRedactions) session.receipt.actionCount += 1;
    session.receipt.operations.push({ at, operation: "secret_redactions_cleared" });
  }
  save(session);
  session.lastScreenshotAt = Date.now();
  session.lastScreenshotActionCount = session.receipt.actionCount;
  session.lastScreenshotWasMasked = !clearSecretRedactions && redactions.length > 0;
  if (session.lastScreenshotWasMasked && currentWindowFingerprint) session.lastScreenshotWindowFingerprint = currentWindowFingerprint;
  else delete session.lastScreenshotWindowFingerprint;
  session.screenshotRequired = false;
  touch(session);
  return { mimeType: "image/png" as const, width, height, data: base64, screenshotCount: session.receipt.screenshots.length, screenshotBytes: currentBytes + bytes.length };
}

async function capture(session: Session, input: { clearSecretRedactions?: boolean; confirmedNonSecretPage?: boolean } = {}) {
  return withSessionBusy(session, () => captureWhileBusy(session, input));
}

async function stopSession(session: Session) {
  if (session.receipt.status === "stopped") {
    releaseSessionAfterConfirmedStop(session);
    return;
  }
  if (session.closing) throw invalid("Computer cleanup is already in progress; reconcile its existing receipt.");
  session.closing = true;
  session.privateInputAbort?.abort();
  if (session.idleTimer) clearTimeout(session.idleTimer);
  const waitStartedAt = Date.now();
  while (session.busy && Date.now() - waitStartedAt < 90_000)
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  if (session.busy) {
    session.closing = false;
    throw invalid("A private computer action did not settle before cleanup; the machine remains pending for stop retry.");
  }
  const leaseEntries = [...secretLeases.values()].filter((lease) => lease.threadId === session.receipt.threadId && lease.jobId === session.jobId && lease.state === "ready");
  for (const lease of leaseEntries) {
    // Invalidate local handles first; the provider copy is retried from pendingProviderHandles below.
    lease.state = "revoked";
    secretLeases.delete(lease.localHandle);
    session.pendingProviderHandles.add(lease.providerHandle);
  }
  if (session.inFlightProviderHandle) session.pendingProviderHandles.add(session.inFlightProviderHandle);
  for (const providerHandle of [...session.pendingProviderHandles]) {
    const confirmed = await revokeProviderHandle(providerHandle);
    (session.receipt.privateHandleRevocations ??= []).push({ at: nowIso(), outcome: confirmed ? "confirmed" : "unknown" });
    if (confirmed) session.pendingProviderHandles.delete(providerHandle);
    if (session.inFlightProviderHandle === providerHandle && confirmed) delete session.inFlightProviderHandle;
  }
  session.secretInputActive = false;
  session.receipt.stopRequested = true;
  session.receipt.terminalStopCompletion ??= "unknown";
  session.receipt.diskErasure ??= "unknown";
  session.receipt.operations.push({ at: nowIso(), operation: "stop" });
  save(session);
  try {
    if (session.receipt.purpose === "apple-asc" || session.receipt.purpose === "stripe-dashboard" || session.receipt.purpose === "site-sign-in") {
      try {
        const profile = privateProfileForPurpose(activePurpose(session.receipt.purpose), session.receipt.siteId)!;
        await session.machine.execute(`pkill -KILL -x chrome >/dev/null 2>&1 || true; pkill -KILL -x google-chrome >/dev/null 2>&1 || true; for n in $(seq 1 20); do if ! pgrep -x chrome >/dev/null 2>&1 && ! pgrep -x google-chrome >/dev/null 2>&1; then break; fi; sleep 0.25; done; if pgrep -x chrome >/dev/null 2>&1 || pgrep -x google-chrome >/dev/null 2>&1; then exit 23; fi; rm -rf ${profile}; test ! -e ${profile}`);
        session.receipt.profileWipeConfirmed = true;
      } catch {
        session.receipt.profileWipeConfirmed = false;
      }
      save(session);
    }
    const durableAccountingApplied = await reconcileDurablePrivateHandles(session.receipt);
    if (!durableAccountingApplied && session.receipt.secretLeaseIssuance === "unknown")
      await reconcileUnknownProviderCopies(session.receipt);
    save(session);
    const absentSettlement = absentInventorySettlementFor(session.receipt, session.pendingProviderHandles.size);
    await session.machine.stop(absentSettlement ? { allowAbsentInventory: absentSettlement } : {});
    session.receipt.stopVerified = true;
    session.receipt.removalConfirmed = true;
    session.receipt.terminalStopCompletion = session.receipt.stopSettlement ? "unknown" : "completed";
    if (session.receipt.stopSettlement) session.receipt.finalBillingCutoff ??= "unknown";
    const missingEvidence = missingSecretLeaseEvidence(session.receipt as unknown as AcknowledgableReceipt);
    session.receipt.status = missingEvidence ? "cleanup_failed" : "stopped";
    if (missingEvidence) session.receipt.stopError = missingEvidence;
    else delete session.receipt.stopError;
  } catch (cause) {
    session.closing = false;
    session.receipt.status = "cleanup_failed";
    if (session.receipt.stopVerified !== true) session.receipt.stopVerified = false;
    session.receipt.terminalStopCompletion ??= "unknown";
    session.receipt.diskErasure ??= "unknown";
    session.receipt.finalBillingCutoff ??= "unknown";
    session.receipt.stopError = missingSecretLeaseEvidence(session.receipt as unknown as AcknowledgableReceipt) ??
      (cause instanceof Error ? cause.message : String(cause)).slice(0, 300);
    save(session);
    throw invalid("Boat could not confirm machine cleanup; do not retry or start another machine until reconciled.");
  } finally {
    session.receipt.endedAt = nowIso();
    session.receipt.durationSeconds = Math.max(0, Math.round((Date.parse(session.receipt.endedAt) - Date.parse(session.receipt.startedAt)) / 1000));
    try { save(session); }
    finally { releaseSessionAfterConfirmedStop(session); }
  }
}

async function initializeDesktop(session: Session) {
  save(session);
  const preflightCommandId = crypto.randomUUID();
  session.receipt.preflightCommandId = preflightCommandId;
  save(session);
  let failureStage: DesktopInitializationStage = "desktop_command";
  let reportedFailure: string | undefined;
  try {
    if (session.receipt.purpose === "apple-asc" || session.receipt.purpose === "stripe-dashboard" || session.receipt.purpose === "site-sign-in" || session.receipt.apiKeyId) {
      failureStage = "private_stdin";
      if (session.receipt.apiKeyId) {
        await session.machine.verifyPrivateInputTransport();
        session.receipt.privateStdinVerified = true;
        save(session);
      } else {
        await verifyPrivateInputTransportForPurpose({
          purpose: activePurpose(session.receipt.purpose)!,
          verify: () => session.machine.verifyPrivateInputTransport(),
          markVerified: () => {
            session.receipt.privateStdinVerified = true;
            save(session);
          },
        });
      }
    }
    failureStage = "desktop_command";
    const macOnlyHosts = desktopMacOnlySiteHosts(session.receipt);
    if (macOnlyHosts === "unreadable")
      throw new Error("preflight:mac_site_block_failed Turnless can't read its site list, so it can't block Mac-only sites on this desktop.");
    const markedCommand = buildDesktopInitializationCommand({
      purpose: activePurpose(session.receipt.purpose) ?? "public",
      ...(session.receipt.siteId ? { siteId: session.receipt.siteId } : {}),
      ...(session.receipt.siteId && secretProvider?.siteConfigFor(session.receipt.siteId) ? {
        siteStartUrl: secretProvider.siteConfigFor(session.receipt.siteId)!.startUrl,
        siteAllowedOrigins: secretProvider.siteConfigFor(session.receipt.siteId)!.allowedOrigins,
        ...(secretProvider.siteConfigFor(session.receipt.siteId)!.unpackedExtensionIds
          ? { siteUnpackedExtensionIds: secretProvider.siteConfigFor(session.receipt.siteId)!.unpackedExtensionIds! } : {}),
      } : {}),
      commandId: preflightCommandId,
      appleSignInUrl: APPLE_SIGN_IN_URL,
      stripeDashboardUrl: STRIPE_DASHBOARD_URL,
      xwdCoderPreflight: xwdCoderPreflightCommand(),
      // Private desktops' own policy already refuses every other origin; a second URLBlocklist would replace it.
      ...(macOnlyHosts ? { macSiteBlock: boatMacSiteBlockScript(macOnlyHosts, { browserPolicy: (activePurpose(session.receipt.purpose) ?? "public") === "public" }) } : {}),
    });
    const rawResult = (await session.machine.execute(markedCommand)).trim();
    const stepMatches = [...rawResult.matchAll(/TURNLESS_DESKTOP_STEP=([a-z0-9_]+)/g)];
    const failingStep = stepMatches.at(-1)?.[1];
    const diagnosticExit = rawResult.match(/(?:^|\n)TURNLESS_DIAGNOSTIC_EXIT=(\d+)(?:\n|$)/)?.[1];
    const diagnosticStderrB64 = rawResult.match(/(?:^|\n)TURNLESS_DIAGNOSTIC_STDERR_B64=([A-Za-z0-9+/=]*)(?:\n|$)/)?.[1];
    const diagnosticStderrTail = diagnosticStderrB64 !== undefined
      ? boundedDesktopDiagnosticTail(Buffer.from(diagnosticStderrB64, "base64").toString("utf8"), 240)
      : undefined;
    const diagnosticStdoutTail = boundedDesktopDiagnosticTail(
      rawResult
        .replace(/(?:^|\n)TURNLESS_COMMAND_ID=[A-Za-z0-9-]+\n?/g, "\n")
        .replace(/(?:^|\n)TURNLESS_DIAGNOSTIC_EXIT=\d+\n?/g, "\n")
        .replace(/(?:^|\n)TURNLESS_DIAGNOSTIC_STDERR_B64=[A-Za-z0-9+/=]*\n?/g, "\n"),
    );
    const result = rawResult
      .replace(/TURNLESS_DESKTOP_STEP=[a-z0-9_]+\n?/g, "")
      .replace(/TURNLESS_COMMAND_ID=[A-Za-z0-9-]+\n?/g, "")
      .replace(/TURNLESS_DIAGNOSTIC_EXIT=\d+\n?/g, "")
      .replace(/TURNLESS_DIAGNOSTIC_STDERR_B64=[A-Za-z0-9+/=]*\n?/g, "")
      .trim();
    const expected = `geometry:${DISPLAY.width} ${DISPLAY.height}`;
    if (result !== expected) {
      reportedFailure = `${result.startsWith("preflight:") ? result : "preflight:unexpected_geometry"}${failingStep ? ` step=${failingStep}` : ""}`;
      session.receipt.failures.push({
        at: nowIso(), operation: "start", detail: reportedFailure,
        commandId: preflightCommandId,
        ...(failingStep ? { step: failingStep } : {}),
        ...(diagnosticExit ? { exitCode: Number(diagnosticExit) } : {}),
        ...(diagnosticStderrTail !== undefined ? { stderrTail: diagnosticStderrTail } : {}),
        ...(diagnosticStdoutTail !== undefined ? { stdoutTail: diagnosticStdoutTail } : {}),
      });
      save(session);
      throw new Error(reportedFailure);
    }
    touch(session);
    return { machineId: session.machine.id, machineSize: "small (2 vCPU, 4 GB RAM, 12 GB disk)", startedAt: session.receipt.startedAt, width: DISPLAY.width, height: DISPLAY.height, ttlSeconds: 1800 };
  } catch (cause) {
    if (!session.receipt.failures.some((failure) => failure.operation === "start")) {
      const diagnostic = desktopInitializationFailure(failureStage, cause, preflightCommandId);
      reportedFailure = diagnostic.detail;
      session.receipt.failures.push({ at: nowIso(), operation: "start", ...diagnostic });
      save(session);
    }
    if (keepFailedDesktopForDebug({
      purpose: activePurpose(session.receipt.purpose) ?? "public",
      devOpenMcp: DEV_OPEN_MCP_INCLUDED ? process.env.TURNLESS_DEV_OPEN_MCP : undefined,
      keepFailed: process.env.TURNLESS_COMPUTER_USE_DEBUG_KEEP_FAILED,
    })) {
      session.receipt.status = "running";
      save(session);
      throw new Error(reportedFailure ?? desktopInitializationFailureDetail(failureStage, cause));
    }
    try { await stopSession(session); } catch { /* Leave the failed cleanup receipt for reconciliation. */ }
    throw new Error(reportedFailure ?? desktopInitializationFailureDetail(failureStage, cause));
  }
}

// A new-password handle typed without confirmField may be typed once more, into the repeat box, in its own call:
// some forms move the repeat box when the new box gets text. The host re-reads the same item.
/** The host ledger's issuance ID: one per job and kind, plus the repeat-box copy and each TOTP. */
export const privateHandleIssuanceId = (jobId: string, kind: SecretKind, issuance: string) =>
  crypto.createHash("sha256").update(`${jobId}:${kind}:${issuance}`).digest("hex");
const confirmReissue = (session: Session, kind: SecretKind) => kind === "new-password" && session.newPasswordConfirm?.state === "issuing";

const computerSecretCreate = Effect.fn("Turnless.computerSecretCreate")(function* (invocation: McpInvocationContext.McpInvocationScope, input: { kind: SecretKind; observedOrigin?: string; observedAppWindow?: string; emailVerificationSentConfirmed?: boolean }) {
    const session = yield* active(process.env.TURNLESS_EXPERIMENT_ROOT, invocation);
    const apiKeyId = session.receipt.apiKeyId;
    const apiKeyConfig = apiKeyId ? secretProvider?.apiKeyConfigFor(apiKeyId) : undefined;
    const isApiKey = input.kind === "api-key";
    if (isApiKey) {
      if (session.receipt.purpose !== "public" || !apiKeyId || !apiKeyConfig || input.observedAppWindow !== apiKeyId || input.observedOrigin !== undefined)
        return yield* invalid("The configured app-window API-key entry is unavailable or does not match this desktop.");
    }
    const siteId = session.receipt.siteId;
    const siteConfig = session.receipt.purpose === "site-sign-in" && siteId ? secretProvider?.siteConfigFor(siteId) : undefined;
    if (session.receipt.purpose === "site-sign-in" && !siteConfig)
      return yield* invalid("The configured site sign-in entry is unavailable for this computer job.");
    if (session.receipt.purpose !== "site-sign-in" && !isApiKey && session.receipt.purpose !== "apple-asc" && session.receipt.purpose !== "stripe-dashboard")
      return yield* invalid("Private input is available only in a configured sign-in job.");
    if (!isApiKey && (input.kind !== "verification-link" && !isPrivateCredentialKind(input.kind)) ||
        (session.receipt.purpose === "apple-asc" && (input.kind === "totp" || input.kind === "verification-link")) ||
        (session.receipt.purpose === "stripe-dashboard" && input.kind === "code") ||
        (session.receipt.purpose === "site-sign-in" && ((input.kind === "totp" && !siteConfig?.vaultPaths.login) || input.kind === "api-key" ||
          (input.kind === "code" && siteConfig?.verification?.kind !== "code") ||
          (input.kind === "verification-link" && siteConfig?.verification?.kind !== "link"))))
      return yield* invalid("This credential kind is not available for the active sign-in purpose.");
    // Password change: only for a site whose config names where the new password goes; one of each per machine.
    if ((input.kind === "current-password" || input.kind === "new-password") && !siteConfig?.vaultPaths.newPassword)
      return yield* invalid("Password change is not configured for this site: its config names no newPassword vault item.");
    if (session.receipt.purpose === "stripe-dashboard" && (input.kind === "identifier" || input.kind === "password" || input.kind === "totp")) {
      const submitted = session.stripeSignInSubmittedKinds;
      const expected = submitted && nextStripeLoginField(submitted);
      if (!expected) return yield* invalid("All configured Stripe login-item fields have already been submitted; take a screenshot before continuing.");
      if (input.kind !== expected) return yield* invalid(`Stripe login-item fields must be submitted in order; request ${expected} next.`);
    }
    if (!isApiKey && !input.observedOrigin) return yield* invalid(missingObservedOrigin);
    const origin = isApiKey ? `app-window:${apiKeyId}` : input.observedOrigin ? originForPurpose(activePurpose(session.receipt.purpose), input.observedOrigin, siteId) : undefined;
    if (!origin) return yield* invalid("The visually observed origin is outside this purpose's HTTPS allowlist.");
    const now = yield* Clock.currentTimeMillis;
    if (input.kind === "verification-link" && (!input.emailVerificationSentConfirmed || !session.siteVerificationClickAt || !privateInputScreenshotIsFresh({
      lastScreenshotAt: session.lastScreenshotAt, lastScreenshotActionCount: session.lastScreenshotActionCount,
      actionCount: session.receipt.actionCount, now,
    }))) return yield* invalid("A fresh screenshot must confirm that the site sent the verification email before requesting its link handle.");
    if (session.screenshotRequired) return yield* invalid("Take the required screenshot before requesting another private handle.");
    if (session.secretInputFailed) return yield* invalid("A previous private step on this machine failed; its error names the cause. Stop this machine before requesting another value.");
    if (session.secretInputActive) return yield* invalid("Private input must be submitted or the machine stopped before requesting another value.");
    if (!secretProvider) return yield* invalid("No approved host-side ActAs secret provider is installed; no credential was requested.");
    if ((input.kind !== "totp" && session.secretKindsCreated.has(input.kind) && !confirmReissue(session, input.kind)) || session.secretKindsCreating.has(input.kind)) return yield* invalid("This machine already issued a handle for that credential kind; type the handle you hold with computer_secret_type. A new machine gets a new one.");
    const remainingSeconds = Math.floor((Date.parse(session.receipt.deadlineAt) - now) / 1000);
    if (remainingSeconds < 1) return yield* invalid("The computer job has expired.");
    const ttlSeconds = Math.min(900, remainingSeconds);
    let providerFailureRecorded = false;
    return yield* Effect.tryPromise({
      try: () => withSessionBusy(session, async () => {
        if ((input.kind !== "totp" && session.secretKindsCreated.has(input.kind) && !confirmReissue(session, input.kind)) || session.secretKindsCreating.has(input.kind)) throw invalid("This machine already issued a handle for that credential kind; type the handle you hold with computer_secret_type. A new machine gets a new one.");
        // Local admission failures must not consume a kind or poison the session before any provider request.
        if (input.kind === "code" && !(session.receipt.purpose === "site-sign-in" ? session.siteLoginSubmittedAt : session.appleCodeAfterAt)) throw invalid("Sign-in code has no recorded submit attempt.");
        if (input.kind === "verification-link" && !session.siteVerificationClickAt) throw invalid("Verification link has no recorded post-login email request.");
        const purpose = session.receipt.purpose === "apple-asc" ? "apple-asc" : "stripe-dashboard";
        const flow = isApiKey ? "app-api-key" : session.receipt.purpose === "site-sign-in" ? "site-sign-in" : purpose === "apple-asc" ? "apple-sign-in" : "stripe-dashboard";
        const accountRef = isApiKey ? apiKeyId : session.receipt.purpose === "site-sign-in" ? siteConfig?.accountRef : secretProvider!.accountRefFor(purpose);
        if (!accountRef) throw invalid("The configured host account reference is unavailable.");
        session.secretKindsCreating.add(input.kind);
        session.secretKindsCreated.add(input.kind);
        try {
          let issued: { providerHandle: string; expiresAt: string };
          try {
            // Record an indeterminate side effect only immediately before the host call.
            // Configuration and local validation failures therefore remain known no-lease.
            session.receipt.secretLeaseIssuance = "unknown";
            save(session);
            // The repeat-box copy is its own issuance; reusing the first one's ID finds that spent lease.
            const issuanceId = privateHandleIssuanceId(session.jobId, input.kind,
              input.kind === "totp" ? crypto.randomUUID() : confirmReissue(session, input.kind) ? "confirm" : "single");
            issued = await secretProvider!.create({ threadId: invocation.threadId, jobId: session.jobId, machineId: session.machine.id, issuanceId, accountRef, flow, origin, kind: input.kind, ttlSeconds,
              ...(apiKeyId ? { apiKeyId } : {}),
              ...(input.kind === "code" ? { codeAfter: session.receipt.purpose === "site-sign-in" ? session.siteLoginSubmittedAt : session.appleCodeAfterAt } : {}),
              ...(input.kind === "verification-link" ? { codeAfter: session.siteVerificationClickAt } : {}),
              ...(siteId ? { siteId } : {}) });
            session.receipt.secretLeaseIssuance = "issued";
            session.receipt.issuedPrivateHandleCount = (session.receipt.issuedPrivateHandleCount ?? 0) + 1;
            session.receipt.secretLeaseIssuedAt = nowIso();
            session.inFlightProviderHandle = issued.providerHandle;
            session.pendingProviderHandles.add(issued.providerHandle);
            save(session);
          } catch (cause) {
            session.secretInputFailed = true;
            if (cause instanceof ComputerUseHumanStepRequired) throw cause;
            const providerCategory: ComputerUseSecretProviderFailureCategory = cause instanceof ComputerUseSecretProviderFailure
              ? cause.category : "unknown";
            const providerErrorCode = cause instanceof ComputerUseSecretProviderFailure ? cause.providerErrorCode : safeProviderErrorCode(cause);
            const at = nowIso();
            session.receipt.operations.push({ at, operation: "secret_create" });
            session.receipt.failures.push({ at, operation: "secret_create", detail: "provider_handle_creation_failed", providerCategory,
              providerErrorName: cause instanceof ComputerUseSecretProviderFailure ? cause.providerErrorName ?? "OtherError" : safeProviderErrorName(cause) ?? "OtherError",
              ...(providerErrorCode ? { providerErrorCode } : {}), step: "provider_handle_create",
              inboxQueryState: "not_started" });
            save(session);
            providerFailureRecorded = true;
            throw new ComputerUseSecretProviderFailure(providerCategory, undefined, cause,
              cause instanceof ComputerUseSecretProviderFailure ? cause.connection : undefined);
          }
          // Retain the opaque provider handle until it is either safely leased or
          // confirmed revoked. If validation/revocation is uncertain, stop can
          // make one idempotent cleanup attempt without recreating the secret.
          // ActAs mail copies may end up to a minute past the requested TTL (the provider allows the same
          // slack); keep that lease but expire the local handle at the requested TTL.
          const providerExpiresAt = Date.parse(issued.expiresAt);
          const expiresAt = Math.min(providerExpiresAt, now + ttlSeconds * 1000);
          if (!issued.providerHandle || issued.providerHandle.length > 512 || !Number.isFinite(providerExpiresAt) || providerExpiresAt <= now || providerExpiresAt > now + ttlSeconds * 1000 + 60_000) {
            const confirmed = issued.providerHandle ? await revokeProviderHandle(issued.providerHandle) : false;
            (session.receipt.privateHandleRevocations ??= []).push({ at: nowIso(), outcome: confirmed ? "confirmed" : "unknown" });
            if (confirmed && session.inFlightProviderHandle === issued.providerHandle) delete session.inFlightProviderHandle;
            if (confirmed) session.pendingProviderHandles.delete(issued.providerHandle);
            save(session);
            session.secretInputFailed = true;
            throw new Error("provider returned an invalid or overlong lease");
          }
          // 144 random bits in 24 characters: models copy this handle back verbatim, and a shorter one is copied wrong less often.
          const localHandle = crypto.randomBytes(18).toString("base64url");
          secretLeases.set(localHandle, { localHandle, providerHandle: issued.providerHandle, threadId: invocation.threadId, machineId: session.machine.id, jobId: session.jobId, origin, kind: input.kind, expiresAt, state: "ready" });
          delete session.inFlightProviderHandle;
          return { handle: localHandle, expiresAt: isoAt(expiresAt), kind: input.kind };
        } finally { session.secretKindsCreating.delete(input.kind); }
      }),
      catch: (cause) => {
        if (Schema.is(ProjectBoardFailure)(cause)) return cause;
        if (!(cause instanceof ComputerUseHumanStepRequired) && !providerFailureRecorded) {
          const providerCategory: ComputerUseSecretProviderFailureCategory = cause instanceof ComputerUseSecretProviderFailure ? cause.category : "unknown";
          const providerErrorCode = cause instanceof ComputerUseSecretProviderFailure ? cause.providerErrorCode : safeProviderErrorCode(cause);
          const at = nowIso();
          session.receipt.operations.push({ at, operation: "secret_create" });
          session.receipt.failures.push({ at, operation: "secret_create", detail: "provider_handle_creation_failed", providerCategory,
            providerErrorName: cause instanceof ComputerUseSecretProviderFailure ? cause.providerErrorName ?? "OtherError" : safeProviderErrorName(cause) ?? "OtherError",
            ...(providerErrorCode ? { providerErrorCode } : {}), step: "provider_handle_create",
            inboxQueryState: "not_started" });
          try { save(session); } catch { /* preserve the sanitized error even when receipt persistence is unavailable */ }
        }
        if (cause instanceof ComputerUseHumanStepRequired) return invalid(cause.message);
        const category = cause instanceof ComputerUseSecretProviderFailure ? cause.category : "unknown";
        const errorName = cause instanceof ComputerUseSecretProviderFailure
          ? cause.providerErrorName ?? "OtherError" : safeProviderErrorName(cause) ?? "OtherError";
        const errorCode = cause instanceof ComputerUseSecretProviderFailure ? cause.providerErrorCode : safeProviderErrorCode(cause);
        if (category === "connection_not_granted") {
          const connection = cause instanceof ComputerUseSecretProviderFailure ? cause.connection : undefined;
          return invalid(`Private handle creation failed (provider_handle_create, connection_not_granted): this seat has no ActAs grant for the ${connection ? `connection ${connection}` : "connection this step needs"}; ask the ActAs custody owner to approve it. Stop this machine without retrying.`);
        }
        return invalid(`Private handle creation failed (provider_handle_create, ${category}, ${errorName}${errorCode ? `, ${errorCode}` : ""}; inbox query not started). Stop this machine without retrying.`);
      },
    });
  });

export const computerUse = {
  start: Effect.fn("Turnless.computerStart")(function* (invocation: McpInvocationContext.McpInvocationScope, input: { purpose?: Purpose; apiKeyId?: string; siteId?: string }) {
    const dataRoot = process.env.TURNLESS_EXPERIMENT_ROOT;
    if (!dataRoot) return yield* new ProjectBoardFailure({ code: "board_unavailable", detail: "No Turnless data root is configured." });
    if (input.purpose === "stripe-dashboard" || input.purpose === "apple-asc") {
      const configError = computerUsePurposeConfigurationError(secretProvider, input.purpose);
      if (configError) return yield* invalid(configError);
    }
    if (input.purpose === "site-sign-in") {
      if (!input.siteId || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(input.siteId)) return yield* invalid("A configured site id is required for site sign-in.");
      const configError = computerUseSiteConfigurationError(secretProvider, input.siteId);
      if (configError) return yield* invalid(configError);
    } else if (input.siteId !== undefined) return yield* invalid("siteId is accepted only with site-sign-in purpose.");
    if (input.apiKeyId !== undefined) {
      if (input.purpose !== undefined && input.purpose !== "public") return yield* invalid("apiKeyId is accepted only with the public desktop purpose.");
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(input.apiKeyId)) return yield* invalid("A configured app API-key entry ID is required.");
      const configError = computerUseApiKeyConfigurationError(secretProvider, input.apiKeyId);
      if (configError) return yield* invalid(configError);
    }
    return yield* withComputerStartLock(
      starting,
      invocation.threadId,
      Effect.gen(function* () {
      const where = dirs(dataRoot, invocation.threadId);
      const existing = sessions.get(invocation.threadId);
      if (existing?.receipt.status === "running") return yield* invalid("This seat already owns a computer session; reuse it or call computer_stop.");
      if (existing?.receipt.status === "cleanup_failed" && !settled(existing.receipt)) return yield* invalid("The previous computer machine has an unresolved cleanup receipt; reconcile it before starting another.");
      const previous = readReceipt(where.pointerPath, invocation.threadId);
      if (fs.existsSync(where.pointerPath) && !previous)
        return yield* invalid("The previous computer-use receipt is unreadable; do not start another machine until reconciled.");
      if (previous?.machineId) {
        const previousDirs = dirs(dataRoot, invocation.threadId, previous.machineId);
        const legacyPolicyPresent = previous.screenshotRetention !== undefined;
        delete previous.screenshotRetention;
        if (reconcileScreenshotFiles(previous.screenshots, previousDirs.screenshots!) || legacyPolicyPresent) {
          writeReceipt(previousDirs.receiptPath, previous);
          writeReceipt(where.pointerPath, previous);
        }
      }
      if ((previous?.status === "starting" || previous?.status === "running" || previous?.status === "cleanup_failed") && !settled(previous))
        return yield* invalid("A previous computer machine has a pending receipt; call computer_stop to reconcile it before starting another.");
      const boat = yield* Effect.promise(boatAvailability);
      if (!boat.available) {
        yield* Effect.logWarning("computer_start refused: Boat check failed", { failedCheck: boat.failedCheck ?? "unknown" });
        return yield* new ProjectBoardFailure({ code: "board_unavailable", detail: boat.reason });
      }
      const startedAt = nowIso();
      const receipt: Receipt = {
        version: 3, threadId: invocation.threadId, jobId: crypto.randomUUID(), status: "starting", startedAt,
        startRequest: { type: "small", ttlSeconds: 1800, noEnv: true, noSnapshots: true },
        purpose: input.purpose ?? "public",
        ...(input.apiKeyId ? { apiKeyId: input.apiKeyId } : {}),
        ...(input.siteId ? { siteId: input.siteId } : {}),
        deadlineAt: deadlineIso(startedAt), actionCount: 0, screenshots: [], secretLeaseIssuance: "not_requested", privateHandleAccounting: "durable_v1",
        operations: [{ at: startedAt, operation: "start" }], failures: [],
      };
      writeReceipt(where.pointerPath, receipt);
      const machine = yield* Effect.tryPromise({
        try: () => startEphemeralComputerMachine({
          ...(boat.binary ? { boat: boat.binary } : {}),
          ...(boat.home ? { environment: { ...process.env, HOME: boat.home } } : {}),
          ttlSeconds: 1800,
          onLifecycle: (event) => {
            if (event.type === "created") {
              receipt.machineId = event.machineId;
              receipt.deadlineAt = event.deadlineAt;
              receipt.providerCreateResponseFields = event.providerCreateResponseFields;
              if (typeof event.providerSnapshotsDisabled === "boolean") receipt.providerSnapshotsDisabled = event.providerSnapshotsDisabled;
              if (typeof event.providerEnvironmentExcluded === "boolean") receipt.providerEnvironmentExcluded = event.providerEnvironmentExcluded;
            } else if (event.type === "stop-requested") {
              receipt.stopRequested = true;
              receipt.terminalStopCompletion ??= "unknown";
              receipt.diskErasure ??= "unknown";
            } else if (event.type === "stop-operation") {
              receipt.stopOperationId = event.operationId;
            } else if (event.type === "removal-confirmed") {
              if (absentInventorySettlementFor(receipt)) receipt.removalConfirmed = true;
              else Object.assign(receipt, reconcileAbsentInventoryReceipt({
                receipt: receipt as unknown as AcknowledgableReceipt,
                machineId: event.machineId,
                inventoryEvidenceSha256: event.inventoryEvidenceSha256,
                at: nowIso(),
              }));
            } else if (event.type === "stopped") {
              receipt.removalConfirmed = true;
              receipt.terminalStopCompletion = "completed";
              receipt.stopVerified = true;
              receipt.operations.push({ kind: "provider_stop_completed", at: nowIso(), machineId: event.machineId,
                ...(receipt.stopOperationId ? { stopOperationId: receipt.stopOperationId } : {}) });
            } else if (event.type === "settled-absent") {
              Object.assign(receipt, reconcileAbsentInventoryReceipt({
                receipt: receipt as unknown as AcknowledgableReceipt,
                machineId: event.machineId,
                settlement: event.settlement,
                inventoryEvidenceSha256: event.inventoryEvidenceSha256,
                at: nowIso(),
              }));
            }
            writeReceipt(where.pointerPath, receipt);
          },
        }),
        catch: (cause) => {
          if (receipt.machineId) {
            const missingEvidence = missingSecretLeaseEvidence(receipt as unknown as AcknowledgableReceipt);
            receipt.status = receipt.stopVerified && !missingEvidence ? "stopped" : "cleanup_failed";
            if (missingEvidence) receipt.stopError = missingEvidence;
            else if (receipt.stopVerified) delete receipt.stopError;
            else receipt.stopError = "boat_stop_unconfirmed";
            writeReceipt(where.pointerPath, receipt);
          } else {
            const detail = (cause instanceof Error ? cause.message : "Boat did not start a computer-use machine.").slice(0, 500);
            receipt.failures.push({ at: nowIso(), operation: "start", detail });
            const notCreated = cause instanceof Error && cause.name === "ComputerMachineNotCreatedError";
            if (notCreated) {
              // Boat was never asked for a machine, so nothing can be running; the next start is free to go.
              receipt.status = "stopped";
              receipt.stopSettlement = "boat_refused_before_create";
            }
            writeReceipt(where.pointerPath, receipt);
            // Caller-visible text is fixed; the raw Boat message stays in the private receipt.
            if (notCreated)
              return invalid(detail.startsWith("boat refused a new machine") || detail.startsWith("boat start limits could not be verified")
                ? computerStartRefusedBeforeCreate : computerStartLimitsUnreadable);
            return invalid(`Boat did not confirm a new computer machine; Boat ends any machine it made by ${isoAt(noMachineIdClearsAt(receipt.startedAt))}. Call computer_stop after that, then computer_start.`);
          }
          return invalid(cause instanceof Error ? cause.message : "Boat did not start a computer-use machine.");
        },
      });
      const machineDirs = dirs(dataRoot, invocation.threadId, machine.id);
      receipt.machineId = machine.id;
      receipt.status = "running";
      const session: Session = {
        machine, receiptPath: machineDirs.receiptPath, pointerPath: machineDirs.pointerPath,
        screenshotsPath: machineDirs.screenshots!, busy: false, initialized: false, secretInputActive: false, receipt, jobId: receipt.jobId!, secretKindsCreated: new Set(), secretKindsCreating: new Set(), pendingProviderHandles: new Set(), stripeSignInSubmittedKinds: new Set(),
      };
      save(session);
      sessions.set(invocation.threadId, session);
      const initialized = yield* Effect.tryPromise({ try: () => initializeDesktop(session), catch: (cause) => invalid(cause instanceof Error ? cause.message : "Desktop startup failed and machine cleanup needs reconciliation.") });
      session.initialized = true;
      return { ...initialized, purpose: receipt.purpose ?? "public" };
      }),
      () => invalid("A desktop start is already in progress for this seat."),
    );
  }),
  upload: Effect.fn("Turnless.computerUpload")(function* (invocation: McpInvocationContext.McpInvocationScope, input: { path: string; dest?: string }) {
    const dataRoot = process.env.TURNLESS_EXPERIMENT_ROOT;
    const session = yield* active(dataRoot, invocation);
    if (session.screenshotRequired) return yield* invalid("Take the required masked screenshot immediately after private API-key input.");
    if (session.secretInputFailed) return yield* invalid("Private input is uncertain; only stop this machine.");
    if (session.secretInputActive) return yield* invalid("Private input is pending; upload is paused until the field is verified or the machine is stopped.");
    const query = yield* ProjectionSnapshotQuery;
    const snapshot = yield* query.getShellSnapshot().pipe(Effect.mapError((cause) => new ProjectBoardFailure({ code: "query_failed", detail: "Could not read your project workspace.", cause })));
    const thread = snapshot.threads.find((item) => item.id === invocation.threadId);
    const project = snapshot.projects.find((item) => item.id === thread?.projectId);
    if (!project) return yield* invalid("The calling seat's project workspace is unavailable.");
    return yield* Effect.tryPromise({
      try: async () => {
        if (session.pendingUpload) throw invalid(computerUploadBusyMessage(session.pendingUpload.startedAt));
        if (session.pendingFileUpload) throw invalid("A file-manager upload is open; finish computer_upload_file_drop or stop this machine before uploading another file.");
        if (session.busy || session.closing) throw invalid("A computer action is already running or the job is closing; retry after it finishes.");
        // Source and destination checks fail with their own message; nothing was sent yet.
        const source = await resolveComputerUploadSource({ requestedPath: input.path, projectRoots: [project.workspaceRoot, ...(thread?.worktreePath ? [thread.worktreePath] : [])], threadId: invocation.threadId });
        const remotePath = computerUploadDestination(input.dest, source.path);
        return await runComputerUploadWithTimeout(session, async () => {
          let step = "copy";
          try {
            const tempPath = `/home/user/.turnless-upload-${crypto.randomUUID()}`;
            await session.machine.uploadFile(source.path, tempPath);
            step = "verify";
            const verifyAndMove = [
              "set -eu",
              `tmp=${shellWord(tempPath)}`,
              `dest=${shellWord(remotePath)}`,
              `expected=${shellWord(source.sha256)}`,
              `trap 'rm -f -- "$tmp"' EXIT`,
              "actual=$(sha256sum -- \"$tmp\" | cut -d ' ' -f 1)",
              "if [ \"$actual\" != \"$expected\" ]; then rm -f -- \"$tmp\"; exit 41; fi",
              // -f: a retry after a lost reply replaces the earlier verified copy.
              "ln -f -- \"$tmp\" \"$dest\"",
              "rm -- \"$tmp\"",
              "sha256sum -- \"$dest\" | cut -d ' ' -f 1",
            ].join("; ");
            const remoteHash = (await session.machine.execute(verifyAndMove, 60)).trim();
            if (remoteHash !== source.sha256) throw new Error("The uploaded file did not match its local SHA-256; it was not accepted.");
            session.receipt.actionCount += 1;
            session.receipt.operations.push({ at: nowIso(), operation: "upload" });
            save(session);
            touch(session);
            return { path: remotePath, sha256: source.sha256, bytes: source.bytes };
          } catch (cause) {
            const exitCode = (cause as { exitCode?: unknown } | undefined)?.exitCode;
            const stderrTail = (cause as { stderrTail?: unknown } | undefined)?.stderrTail;
            const detail = step === "copy"
              ? "Boat could not copy the file to this desktop; retry computer_upload."
              : exitCode === 41 ? "The copy on the desktop did not match the local SHA-256; retry computer_upload."
                : "The desktop did not confirm the copied file's SHA-256; retry computer_upload.";
            session.receipt.failures.push({ at: nowIso(), operation: "upload", detail, step, ...(typeof exitCode === "number" ? { exitCode } : {}), ...(typeof stderrTail === "string" && stderrTail ? { stderrTail: stderrTail.slice(-500) } : {}) });
            save(session);
            throw invalid(detail);
          }
        });
      },
      catch: (cause) => Schema.is(ProjectBoardFailure)(cause) ? cause : invalid(cause instanceof Error ? cause.message : "The file could not be uploaded."),
    });
  }),
  screenshot: Effect.fn("Turnless.computerScreenshot")(function* (invocation: McpInvocationContext.McpInvocationScope, input: { clearSecretRedactions?: boolean; confirmedNonSecretPage?: boolean } = {}) {
    const session = yield* active(process.env.TURNLESS_EXPERIMENT_ROOT, invocation);
    return yield* Effect.tryPromise({ try: () => capture(session, input), catch: (cause) => invalid(cause instanceof Error ? cause.message : "Screenshot failed.") });
  }),
  click: Effect.fn("Turnless.computerClick")(function* (invocation: McpInvocationContext.McpInvocationScope, input: { x: number; y: number; button: "left" | "right" | "middle" }) {
    if (!Number.isInteger(input.x) || input.x < 0 || input.x >= DISPLAY.width || !Number.isInteger(input.y) || input.y < 0 || input.y >= DISPLAY.height) return yield* invalid("Click coordinates are outside the desktop.");
    const session = yield* active(process.env.TURNLESS_EXPERIMENT_ROOT, invocation);
    const stripeVerificationClickAt = session.receipt.purpose === "stripe-dashboard" && session.stripePasswordSubmittedAt ? nowIso() : undefined;
    const siteVerificationClickAt = session.receipt.purpose === "site-sign-in" && session.siteLoginSubmittedAt ? nowIso() : undefined;
    if (stripeVerificationClickAt) session.stripeVerificationClickAt = stripeVerificationClickAt;
    if (siteVerificationClickAt) session.siteVerificationClickAt = siteVerificationClickAt;
    return yield* Effect.tryPromise({ try: async () => {
      try {
        return await acceptedAction(session, "click", buildDesktopPointerCommand("click", input.x, input.y, input.button === "right" ? 3 : input.button === "middle" ? 2 : 1));
      } catch (cause) {
        if (stripeVerificationClickAt && session.stripeVerificationClickAt === stripeVerificationClickAt) delete session.stripeVerificationClickAt;
        if (siteVerificationClickAt && session.siteVerificationClickAt === siteVerificationClickAt) delete session.siteVerificationClickAt;
        throw cause;
      }
    }, catch: (cause) => invalid(cause instanceof Error ? cause.message : "Click failed.") });
  }),
  move: Effect.fn("Turnless.computerMove")(function* (invocation: McpInvocationContext.McpInvocationScope, input: { x: number; y: number }) {
    if (!Number.isInteger(input.x) || input.x < 0 || input.x >= DISPLAY.width || !Number.isInteger(input.y) || input.y < 0 || input.y >= DISPLAY.height) return yield* invalid("Pointer coordinates are outside the desktop.");
    const session = yield* active(process.env.TURNLESS_EXPERIMENT_ROOT, invocation);
    return yield* Effect.tryPromise({ try: () => acceptedAction(session, "move", buildDesktopPointerCommand("move", input.x, input.y)), catch: (cause) => invalid(cause instanceof Error ? cause.message : "Pointer move failed.") });
  }),
  drag: Effect.fn("Turnless.computerDrag")(function* (invocation: McpInvocationContext.McpInvocationScope, input: { startX: number; startY: number; endX: number; endY: number; steps: number }) {
    let command: string;
    try { command = buildComputerDragCommand(input); }
    catch { return yield* invalid("Drag points must be inside the desktop and movement steps must be between 2 and 40."); }
    const session = yield* active(process.env.TURNLESS_EXPERIMENT_ROOT, invocation);
    if (privateMaskRequiresClearBeforeViewportMotion(allSecretRedactions(session))) return yield* invalid("Confirm a known non-secret page and clear the field mask before dragging, which can move page content.");
    return yield* Effect.tryPromise({ try: async () => {
      await acceptedAction(session, "drag", command);
      return { dragged: true as const };
    }, catch: (cause) => invalid(cause instanceof Error ? cause.message : "Pointer drag failed.") });
  }),
  type: Effect.fn("Turnless.computerType")(function* (invocation: McpInvocationContext.McpInvocationScope, input: { text: string }) {
    if (input.text.length > MAX_TYPE_LENGTH) return yield* invalid("Text input is too long.");
    const session = yield* active(process.env.TURNLESS_EXPERIMENT_ROOT, invocation);
    if (session.receipt.purpose === "apple-asc") {
      const rejection = appleOrdinaryTypeFailure(input.text);
      if (rejection) {
        recordComputerTypeFailure(session.receipt, nowIso(), rejection);
        save(session);
        return yield* invalid(rejection);
      }
    } else if (session.receipt.purpose === "stripe-dashboard" && !smsCode.test(input.text)) return yield* invalid("Use private handles for Stripe account input; ordinary typing accepts only a phone code a person sent you.");
    const failureCount = session.receipt.failures.length;
    return yield* Effect.tryPromise({
      try: async () => {
        try {
          await acceptedAction(session, "type", `xdotool type --clearmodifiers --delay 1 -- ${shellWord(input.text)}`, input.text);
          return { accepted: true as const };
        } catch (cause) {
          const newFailures = session.receipt.failures.slice(failureCount);
          const recorded = newFailures.at(-1)?.operation === "type" ? newFailures.at(-1) : undefined;
          throw invalid(recorded?.detail ?? (cause instanceof Error ? cause.message : "Text input failed."));
        }
      },
      catch: (cause) => Schema.is(ProjectBoardFailure)(cause) ? cause : invalid(cause instanceof Error ? cause.message : "Text input failed."),
    });
  }),
  key: Effect.fn("Turnless.computerKey")(function* (invocation: McpInvocationContext.McpInvocationScope, input: { keys?: ReadonlyArray<string>; key?: string }) {
    if ((input.keys === undefined) === (input.key === undefined)) return yield* invalid('Supply either keys:["Return"] or key:"Return", not both.');
    const requestedKeys = input.keys ?? [input.key!];
    if (requestedKeys.length < 1 || requestedKeys.length > 4 || !requestedKeys.every((key) => keyPattern.test(key) && (keys.has(key.toUpperCase()) || /^[A-Za-z0-9]$/.test(key)))) return yield* invalid("Unsupported key combination.");
    const session = yield* active(process.env.TURNLESS_EXPERIMENT_ROOT, invocation);
    if (session.receipt.purpose === "apple-asc" || session.receipt.purpose === "stripe-dashboard" || session.receipt.purpose === "site-sign-in") {
      const chord = requestedKeys.map((key) => key.toUpperCase() === "CONTROL" ? "CTRL" : key.toUpperCase()).sort().join("+");
      if (requestedKeys.some((key) => key.toUpperCase() === "F12") || new Set(["CTRL+SHIFT+C", "CTRL+SHIFT+I", "CTRL+SHIFT+J", "CTRL+SHIFT+M"]).has(chord))
        return yield* invalid("Developer Tools shortcuts are disabled for this private dashboard job.");
    }
    if (privateMaskRequiresClearBeforeViewportMotion(allSecretRedactions(session)) &&
        requestedKeys.some((key) => viewportKeys.has(key.toUpperCase())))
      return yield* invalid("Confirm a known non-secret page and clear the field mask before moving the viewport.");
    if (session.secretInputActive && requestedKeys.length === 1 && /^(?:ENTER|RETURN)$/i.test(requestedKeys[0]!)) {
      yield* submitPrivateField(session);
      return { accepted: true as const };
    }
    const mapped = requestedKeys.map((key) => keyMap[key.toUpperCase()] ?? key);
    return yield* Effect.tryPromise({ try: () => acceptedAction(session, "key", `xdotool key --clearmodifiers ${mapped.join("+")}`), catch: (cause) => invalid(cause instanceof Error ? cause.message : "Key input failed.") });
  }),
  scroll: Effect.fn("Turnless.computerScroll")(function* (invocation: McpInvocationContext.McpInvocationScope, input: { x: number; y: number; deltaY: number }) {
    if (!Number.isInteger(input.x) || input.x < 0 || input.x >= DISPLAY.width || !Number.isInteger(input.y) || input.y < 0 || input.y >= DISPLAY.height || !Number.isFinite(input.deltaY) || Math.abs(input.deltaY) > 1200) return yield* invalid("Unsupported scroll coordinates or distance.");
    const session = yield* active(process.env.TURNLESS_EXPERIMENT_ROOT, invocation);
    if (privateMaskRequiresClearBeforeViewportMotion(allSecretRedactions(session))) return yield* invalid("Confirm a known non-secret page and clear the field mask before scrolling; the field may move out of view.");
    const button = computerScrollButton(input.deltaY);
    const clicks = Math.min(Math.max(Math.ceil(Math.abs(input.deltaY) / 100), 1), 12);
    return yield* Effect.tryPromise({ try: () => acceptedAction(session, "scroll", buildDesktopPointerCommand("scroll", input.x, input.y, button, clicks)), catch: (cause) => invalid(cause instanceof Error ? cause.message : "Scroll failed.") });
  }),
  uploadFile: Effect.fn("Turnless.computerUploadFile")(function* (invocation: McpInvocationContext.McpInvocationScope, input: { x: number; y: number; path: string }) {
    if (!isAllowedComputerUploadPath(input.path) || !Number.isInteger(input.x) || input.x < 0 || input.x >= DISPLAY.width ||
        !Number.isInteger(input.y) || input.y < 0 || input.y >= DISPLAY.height) return yield* invalid("Choose a regular file under /home/user and coordinates inside the desktop.");
    const session = yield* active(process.env.TURNLESS_EXPERIMENT_ROOT, invocation);
    if (!privateInputScreenshotIsFresh({
      lastScreenshotAt: session.lastScreenshotAt,
      lastScreenshotActionCount: session.lastScreenshotActionCount,
      actionCount: session.receipt.actionCount,
      now: yield* Clock.currentTimeMillis,
    })) return yield* invalid("Take a fresh screenshot immediately before selecting the upload control.");
    if (session.secretInputFailed || session.secretInputActive || session.screenshotRequired)
      return yield* invalid("A private input or required screenshot is pending; finish it or stop this machine before uploading a file.");
    if (session.pendingFileUpload) return yield* invalid("A local upload folder is already open; take a fresh screenshot and use computer_upload_file_drop or stop this machine.");
    const profilePath = privateProfileForPurpose(session.receipt.purpose, session.receipt.siteId);
    const profile = profilePath?.split("/").at(-1);
    const chooserCommand = buildComputerUploadChooserCommand({ path: input.path, ...(profile ? { profile } : {}), x: input.x, y: input.y });
    const fileManagerCommand = buildComputerUploadFileManagerCommand({ path: input.path, ...(profile ? { profile } : {}) });
    const selectionCommand = buildComputerUploadSelectionCommand(profile);
    const bytes = Buffer.from(input.path, "utf8");
    return yield* Effect.tryPromise({
      try: () => withSessionBusy(session, async () => {
        try {
          const chooserAttempt = await executeComputerUploadChooserOrFallback({
            chooser: () => session.machine.execute(chooserCommand, 15),
            fallback: () => session.machine.execute(fileManagerCommand, 20),
            onChooserFailure: (failure) => {
              session.receipt.failures.push({
                at: nowIso(),
                operation: "upload_file",
                detail: "Native chooser did not open; using file-manager fallback.",
                step: "desktop_command",
                exitCode: failure.exitCode,
                stdoutTail: failure.stdoutTail,
              });
              save(session);
            },
          });
          if (chooserAttempt.kind === "fallback") {
            const manager = chooserAttempt.output;
            const targetWindowId = computerUploadFileManagerWindow(manager);
            if (targetWindowId === undefined) throw new Error("upload_file_manager_not_open");
            session.pendingFileUpload = { path: input.path, targetX: input.x, targetY: input.y, targetWindowId };
            session.receipt.actionCount += 1;
            session.receipt.operations.push({ at: nowIso(), operation: "upload_file" });
            delete session.lastScreenshotAt;
            delete session.lastScreenshotActionCount;
            save(session);
            touch(session);
            return { selected: false as const, fileManagerOpened: true as const };
          }
          const display = chooserAttempt.display;
          if (!session.receipt.privateStdinVerified) {
            await session.machine.verifyPrivateInputTransport();
            session.receipt.privateStdinVerified = true;
            save(session);
          }
          await session.machine.execute("xdotool key --clearmodifiers ctrl+l; sleep 0.15", 10);
          await session.machine.typeTextFromStdin(bytes, display);
          const selection = await session.machine.execute(selectionCommand, 15);
          if (selection.trim() !== "upload_file_selected") throw new Error("upload_selection_unconfirmed");
          session.receipt.actionCount += 1;
          session.receipt.operations.push({ at: nowIso(), operation: "upload_file" });
          save(session);
          touch(session);
          return { selected: true as const, fileManagerOpened: false as const };
        } catch (cause) {
          const diagnostic = typeof cause === "object" && cause !== null ? cause as Record<string, unknown> : {};
          const stdout = typeof diagnostic.stdoutTail === "string" ? diagnostic.stdoutTail : "";
          const message = cause instanceof Error ? cause.message : "";
          const marker = `${stdout}\n${message}`.match(/(?:^|\n)(upload_[a-z_]+|managed_chrome_not_active)(?:\r?\n|$)/)?.[1];
          const detail = marker ?? "computer_upload_failed";
          const step = typeof diagnostic.step === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(diagnostic.step)
            ? diagnostic.step
            : "desktop_command";
          const exitCode = typeof diagnostic.exitCode === "number" && Number.isInteger(diagnostic.exitCode)
            ? diagnostic.exitCode
            : undefined;
          session.receipt.failures.push({
            at: nowIso(), operation: "upload_file", detail, step,
            ...(exitCode === undefined ? {} : { exitCode }),
            ...(marker ? { stdoutTail: marker } : {}),
          });
          save(session);
          throw invalid(detail === "upload_chooser_not_open"
            ? "The native file chooser did not open. Take a fresh screenshot, check the upload control, then retry once."
            : detail === "upload_selection_unconfirmed"
              ? "File selection could not be confirmed; inspect the current screen before retrying."
              : "The local file could not be selected; check the machine path and upload chooser.");
        } finally {
          bytes.fill(0);
        }
      }),
      catch: (cause) => Schema.is(ProjectBoardFailure)(cause) ? cause : invalid("Computer file upload failed; inspect the private receipt before retrying."),
    });
  }),
  uploadFileDrop: Effect.fn("Turnless.computerUploadFileDrop")(function* (invocation: McpInvocationContext.McpInvocationScope, input: { sourceX: number; sourceY: number }) {
    const session = yield* active(process.env.TURNLESS_EXPERIMENT_ROOT, invocation);
    const pending = session.pendingFileUpload;
    if (!pending) return yield* invalid("First call computer_upload_file to open a validated local file folder.");
    if (session.secretInputFailed || session.secretInputActive || session.screenshotRequired)
      return yield* invalid("A private input or required screenshot is pending; finish it or stop this machine before uploading a file.");
    if (!Number.isInteger(input.sourceX) || input.sourceX < 0 || input.sourceX >= 780 ||
        !Number.isInteger(input.sourceY) || input.sourceY < 0 || input.sourceY >= DISPLAY.height)
      return yield* invalid("Choose the visible file icon in the left-side file manager window.");
    if (allSecretRedactions(session).some((rect) => input.sourceX >= rect.x && input.sourceX < rect.x + rect.width && input.sourceY >= rect.y && input.sourceY < rect.y + rect.height))
      return yield* invalid("The file source is covered by a private-field redaction; choose a visible file icon.");
    if (allSecretRedactions(session).some((rect) => pending.targetX >= rect.x && pending.targetX < rect.x + rect.width && pending.targetY >= rect.y && pending.targetY < rect.y + rect.height))
      return yield* invalid("The upload target is covered by a private-field redaction; choose a visible part of the upload area.");
    if (!privateInputScreenshotIsFresh({
      lastScreenshotAt: session.lastScreenshotAt,
      lastScreenshotActionCount: session.lastScreenshotActionCount,
      actionCount: session.receipt.actionCount,
      now: yield* Clock.currentTimeMillis,
    })) return yield* invalid("Take a fresh screenshot immediately before dragging the file into the upload area.");
    const profilePath = privateProfileForPurpose(session.receipt.purpose, session.receipt.siteId);
    const profile = profilePath?.split("/").at(-1);
    let command: string;
    try {
      command = buildComputerUploadDragCommand({
        ...(profile ? { profile } : {}),
        sourceX: input.sourceX,
        sourceY: input.sourceY,
        targetX: pending.targetX,
        targetY: pending.targetY,
        targetWindowId: pending.targetWindowId,
      });
    } catch { return yield* invalid("Choose visible file and upload-area points within the desktop."); }
    try {
      return yield* Effect.tryPromise({
        try: () => withSessionBusy(session, async () => {
          try {
            const result = await session.machine.execute(command, 15);
            if (result.trim() !== "upload_file_dropped") throw new Error(result.trim() || "upload_drag_unconfirmed");
            delete session.pendingFileUpload;
            session.receipt.actionCount += 1;
            session.receipt.operations.push({ at: nowIso(), operation: "upload_drag" });
            delete session.lastScreenshotAt;
            delete session.lastScreenshotActionCount;
            save(session);
            touch(session);
            // Input completion is not evidence that the page accepted a file.
            return { dropped: true as const, attachmentVerified: false as const };
          } catch (cause) {
            const diagnostic = typeof cause === "object" && cause !== null ? cause as Record<string, unknown> : {};
            const stdout = typeof diagnostic.stdoutTail === "string" ? diagnostic.stdoutTail : "";
            const detail = stdout.match(/(?:upload_[a-z_]+|managed_chrome_not_active)/)?.[0]
              ?? (cause instanceof Error && /^(?:upload_[a-z_]+|managed_chrome_not_active)$/.test(cause.message) ? cause.message : "upload_drag_failed");
            recordComputerActionFailure(session.receipt, "upload_drag", nowIso(), new Error(detail));
            save(session);
            throw invalid("The visual file drag did not complete; inspect the screen before deciding whether to retry.");
          }
        }),
        catch: (cause) => Schema.is(ProjectBoardFailure)(cause) ? cause : invalid("Computer file drag failed; inspect the private receipt before retrying."),
      });
    } catch (cause) {
      throw cause;
    }
  }),
  openUrl: Effect.fn("Turnless.computerOpenUrl")(function* (invocation: McpInvocationContext.McpInvocationScope, input: { url: string }) {
    const url = safeHttpUrl(input.url);
    if (!url) return yield* invalid("Enter an absolute credential-free HTTP or HTTPS URL.");
    const session = yield* active(process.env.TURNLESS_EXPERIMENT_ROOT, invocation);
    const macOnly = desktopMacOnlySiteHosts(session.receipt);
    if (macOnly === "unreadable")
      return yield* invalid("Turnless can't read its site list, so it can't check for Mac-only sites; nothing was opened.");
    const blocked = macOnly && [...macOnly.network, ...macOnly.browserOnly].find(({ host }) => host === url.hostname.toLowerCase());
    if (blocked)
      return yield* invalid(`${blocked.host} belongs to the Mac-only site ${blocked.site}. Boat machines can't reach Mac-only sites; sign-ins happen on the Mac.`);
    if (session.receipt.purpose === "apple-asc" &&
        !appleOrigin(url.toString()))
      return yield* invalid("This Apple sign-in job can navigate only to HTTPS hosts under apple.com.");
    if (session.receipt.purpose === "stripe-dashboard" && !stripeOrigin(url.toString()))
      return yield* invalid("This Stripe job can navigate only to HTTPS hosts under stripe.com.");
    if (session.receipt.purpose === "site-sign-in" && !originForPurpose(session.receipt.purpose, url.toString(), session.receipt.siteId))
      return yield* invalid("This site sign-in job can navigate only to its configured HTTPS origins.");
    const command = `xdotool key --clearmodifiers ctrl+l; sleep 0.15; xdotool type --clearmodifiers --delay 1 -- ${shellWord(url.toString())}; xdotool key Return`;
    return yield* Effect.tryPromise({ try: () => acceptedAction(session, "open_url", command), catch: (cause) => invalid(cause instanceof Error ? cause.message : "Navigation failed.") });
  }),
  secretCreate: computerSecretCreate,
  secretOpenLink: Effect.fn("Turnless.computerSecretOpenLink")(function* (invocation: McpInvocationContext.McpInvocationScope, input: { handle: string; observedOrigin: string; verificationPromptConfirmed: boolean }) {
    const session = yield* active(process.env.TURNLESS_EXPERIMENT_ROOT, invocation);
    const now = yield* Clock.currentTimeMillis;
    if (!secretProvider || (session.receipt.purpose !== "stripe-dashboard" && session.receipt.purpose !== "site-sign-in")) return yield* invalid("Host-only verification links are available only in a configured sign-in purpose.");
    if (!privateInputScreenshotIsFresh({ lastScreenshotAt: session.lastScreenshotAt, lastScreenshotActionCount: session.lastScreenshotActionCount, actionCount: session.receipt.actionCount, now })) return yield* invalid("Take a fresh screenshot of the verification-sent prompt immediately before opening its private link.");
    if (!input.verificationPromptConfirmed) return yield* invalid("Visually confirm the verification-sent prompt before opening a private link.");
    const origin = originForPurpose(activePurpose(session.receipt.purpose), input.observedOrigin, session.receipt.siteId);
    if (!origin) return yield* invalid("The visually confirmed origin is outside this job's HTTPS allowlist.");
    if (session.secretInputActive || session.secretInputFailed) return yield* invalid("Private input is pending or uncertain; stop this machine before opening a link.");
    const lease = secretLeases.get(input.handle);
    if (!lease || lease.kind !== "verification-link" || lease.state !== "ready" || lease.threadId !== invocation.threadId || lease.machineId !== session.machine.id || lease.jobId !== session.jobId || lease.expiresAt <= now || lease.origin !== origin) return yield* invalid("The verification-link handle is expired, used, or outside its seat, job, machine, or origin scope.");
    return yield* Effect.tryPromise({ try: (signal) => withSessionBusy(session, async () => {
      // Read-only target checks precede lease consumption, so a known refusal keeps the owner's handle.
      const display = await (async () => {
        try {
          const windowFingerprint = desktopWindowFingerprint(await session.machine.execute(buildDesktopWindowFingerprintCommand(), 10));
          if (!windowFingerprint) throw invalid("The private screenshot window is unavailable; no link was requested or opened.");
          const profile = privateProfileForPurpose(activePurpose(session.receipt.purpose), session.receipt.siteId);
          if (!profile) throw invalid("The configured private Chrome profile is unavailable; no link was requested or opened.");
          const check = await session.machine.execute(`wid=$(xdotool getactivewindow); pid=$(xdotool getwindowpid "$wid"); while [ "$pid" -gt 1 ]; do if ps -p "$pid" -o args= | grep -Fq -- '--user-data-dir=${profile}'; then case "$DISPLAY" in :[0-9]*|:[0-9]*.[0-9]*) printf 'chrome-profile|%s' "$DISPLAY"; exit 0;; esac; exit 24; fi; pid=$(ps -p "$pid" -o ppid= | tr -d ' '); done; exit 23`);
          const display = privateInputDisplayFromWindowCheck(check);
          if (!display || session.closing) throw invalid("The private Chrome window/profile check was not confirmed; no link was requested or opened.");
          return display;
        } catch (cause) {
          if (Schema.is(ProjectBoardFailure)(cause)) throw cause;
          throw invalid("The private verification-link target check could not be completed; no link was requested or opened.");
        }
      })();
      if (session.closing || session.secretInputActive || session.secretInputFailed || lease.state !== "ready" || secretLeases.get(input.handle) !== lease || lease.expiresAt <= Date.now())
        throw invalid("The verification-link handle is no longer available; no link was requested or opened.");
      lease.state = "consumed";
      secretLeases.delete(lease.localHandle);
      session.secretInputActive = true;
      session.inFlightProviderHandle = lease.providerHandle;
      session.privateInputAbort = new AbortController();
      const privateInputSignal = AbortSignal.any([signal, session.privateInputAbort.signal]);
      session.secretRedactions = [VERIFICATION_URL_REDACTION];
      let providerDiagnostics: Pick<Receipt["failures"][number], "providerCategory" | "providerErrorName" | "providerErrorCode" | "exitCode" | "stderrTail"> = {};
      try {
        const attempt = await runPrivateInputAttempt(() => secretProvider!.consume(lease.providerHandle, privateInputSignal), async (bytes) => {
          privateInputSignal.throwIfAborted();
          if (session.closing) throw new Error("job is closing");
          await session.machine.execute("xdotool key --clearmodifiers ctrl+l; sleep 0.15");
          privateInputSignal.throwIfAborted();
          if (session.closing) throw new Error("job is closing");
          await session.machine.typeTextFromStdin(bytes, display);
          privateInputSignal.throwIfAborted();
          if (session.closing) throw new Error("job is closing");
          await session.machine.execute("xdotool key --clearmodifiers alt+Return");
        }, () => revokeProviderHandle(lease.providerHandle));
        delete session.privateInputAbort;
        (session.receipt.privateHandleRevocations ??= []).push({ at: nowIso(), outcome: attempt.revokeConfirmed ? "confirmed" : "unknown" });
        if (attempt.revokeConfirmed) session.pendingProviderHandles.delete(lease.providerHandle);
        if (session.inFlightProviderHandle === lease.providerHandle) delete session.inFlightProviderHandle;
        session.secretInputActive = false;
        if (attempt.failed) {
          const providerCategory = attempt.failureStep === "provider_consume" ? attempt.providerCategory ?? "unknown" : attempt.providerCategory;
          providerDiagnostics = {
            ...(providerCategory ? { providerCategory } : {}),
            ...(attempt.providerErrorName ? { providerErrorName: attempt.providerErrorName } : {}),
            ...(attempt.providerErrorCode ? { providerErrorCode: attempt.providerErrorCode } : {}),
            ...(attempt.exitCode !== undefined ? { exitCode: attempt.exitCode } : {}),
            ...(attempt.stderrTail ? { stderrTail: attempt.stderrTail } : {}),
          };
          throw new Error(verificationLinkAttemptStep(attempt.failureStep));
        }
        session.receipt.actionCount += 1;
        session.receipt.operations.push({ at: nowIso(), operation: "secret_open_link" });
        // The new tab contains the private URL. The first masked frame establishes
        // its own fingerprint; do not compare it with the sending page's title.
        delete session.lastScreenshotWindowFingerprint;
        session.screenshotRequired = true;
        delete session.lastScreenshotAt;
        delete session.lastScreenshotActionCount;
        save(session); touch(session);
        return { opened: true as const, screenshotRequired: true as const };
      } catch (cause) {
        session.secretInputActive = false;
        session.secretInputFailed = true;
        // Host-authored step names only; the link bytes never reach these messages.
        const step = cause instanceof Error && verificationLinkFailureSteps.has(cause.message) ? cause.message : "link_open_uncertain";
        session.receipt.failures.push({ at: nowIso(), operation: "secret_open_link", detail: step, step: step.replace(/[^a-z_]/gi, "_").slice(0, 64), ...providerDiagnostics });
        save(session);
        const diagnostic = [providerDiagnostics.providerErrorName, providerDiagnostics.providerErrorCode].filter(Boolean).join(", ");
        throw new Error(`The private verification-link action failed (${step})${diagnostic ? `, ${diagnostic}` : ""}; stop this machine without retrying.`);
      }
    }), catch: (cause) => Schema.is(ProjectBoardFailure)(cause) ? cause : invalid(cause instanceof Error && /^The private verification-link action failed \([a-z_ ]+\)(?:, (?:Error|TypeError|SyntaxError|AbortError|TimeoutError|ComputerUseSecretProviderFailure|OtherError))?(?:, (?:LINK_[A-Z_]{1,32}|HTTP_[45]\d\d|E[A-Z_]{2,24}|UND_ERR_[A-Z_]{1,24}|auth|host_grant|request_shape|not_found|field_missing|upstream_rejected|upstream_unavailable))?; stop this machine without retrying\.$/i.test(cause.message)
      ? cause.message
      : "The private verification-link action failed or became uncertain; stop this machine without retrying.") });
  }),
  secretType: Effect.fn("Turnless.computerSecretType")(function* (invocation: McpInvocationContext.McpInvocationScope, input: { handle: string; observedOrigin?: string; observedAppWindow?: string; focusedField: SecretField; focusedFieldConfirmed: boolean; x: number; y: number; width: number; height: number; confirmField?: { x: number; y: number; width: number; height: number } }) {
    const session = yield* active(process.env.TURNLESS_EXPERIMENT_ROOT, invocation);
    const now = yield* Clock.currentTimeMillis;
    const apiKeyId = session.receipt.apiKeyId;
    const apiKeyConfig = apiKeyId ? secretProvider?.apiKeyConfigFor(apiKeyId) : undefined;
    if (((session.receipt.purpose !== "apple-asc" && session.receipt.purpose !== "stripe-dashboard" && session.receipt.purpose !== "site-sign-in") && !(session.receipt.purpose === "public" && apiKeyId && apiKeyConfig)) || !secretProvider) return yield* invalid("No approved private-input route is active for this job.");
    if (session.screenshotRequired) return yield* invalid("Take the required masked screenshot immediately after private API-key or password-change input.");
    if (session.secretInputActive || session.secretInputFailed) return yield* invalid("A prior private-input step is still pending or uncertain; stop this machine.");
    let fieldRedaction: { x: number; y: number; width: number; height: number };
    try { fieldRedaction = privateFieldRedaction({ x: input.x, y: input.y, width: input.width, height: input.height }, DISPLAY); }
    catch { return yield* invalid("Use the visible secret field rectangle only; the mask must be small and inside the desktop."); }
    let confirmRedaction: { x: number; y: number; width: number; height: number } | undefined;
    if (input.confirmField) {
      try { confirmRedaction = privateFieldRedaction(input.confirmField, DISPLAY); }
      catch { return yield* invalid("Use the visible repeat-password field rectangle only; the mask must be small and inside the desktop."); }
    }
    if (!privateInputScreenshotIsFresh({ lastScreenshotAt: session.lastScreenshotAt,
      lastScreenshotActionCount: session.lastScreenshotActionCount, actionCount: session.receipt.actionCount, now })) {
      const reason = "fresh_screenshot_required" as const;
      session.receipt.failures.push({ at: nowIso(), operation: "secret_type",
        detail: "Take a fresh screenshot after the field click, then retry private typing.", step: reason });
      save(session);
      return { typed: false as const, screenshotPaused: false as const, failureReason: reason };
    }
    const observedOriginForLease = (() => {
      if (input.observedAppWindow !== undefined) {
        if (!apiKeyId) throw invalid("observedAppWindow is accepted only for an API-key handle; for a website field pass observedOrigin only.");
        if (!apiKeyConfig || input.observedAppWindow !== apiKeyId || input.observedOrigin !== undefined || !input.focusedFieldConfirmed)
          throw invalid("A fresh screenshot must confirm the configured app window and focused API-key field.");
        return `app-window:${apiKeyId}`;
      }
      if (!input.observedOrigin) throw invalid(missingObservedOrigin);
      return assertFreshVisualFocus(session, { observedOrigin: input.observedOrigin, focusedFieldConfirmed: input.focusedFieldConfirmed });
    })();
    const confirm = session.newPasswordConfirm;
    if (!secretLeases.has(input.handle) && confirm?.handle === input.handle && confirm.state === "waiting") {
      if (input.focusedField !== "new-password" || input.confirmField || observedOriginForLease !== confirm.origin)
        return yield* invalid("Type this new-password handle again only into the repeat box: focusedField new-password, the box's rectangle, no confirmField, same site.");
      confirm.state = "issuing";
      const reissued = yield* computerSecretCreate(invocation, { kind: "new-password", ...(input.observedOrigin ? { observedOrigin: input.observedOrigin } : {}) })
        .pipe(Effect.ensuring(Effect.sync(() => { confirm.state = "issued"; })));
      const fresh = secretLeases.get(reissued.handle);
      secretLeases.delete(reissued.handle);
      if (fresh) secretLeases.set(input.handle, { ...fresh, localHandle: input.handle });
    }
    const lease = secretLeases.get(input.handle);
    if (!lease) return yield* invalid(unknownPrivateHandle);
    const appKeyInput = lease?.kind === "api-key";
    if (appKeyInput && (session.receipt.purpose !== "public" || !apiKeyId || !apiKeyConfig || input.observedAppWindow !== apiKeyId))
      return yield* invalid("The configured app-window API-key entry is unavailable or does not match this desktop.");
    if (!appKeyInput && input.observedAppWindow !== undefined) return yield* invalid("observedAppWindow is accepted only for an API-key handle.");
    if (confirmRedaction && lease?.kind !== "password" && lease?.kind !== "new-password") return yield* invalid("confirmField is accepted only with a password or new-password handle.");
    // Password-change boxes are typed without Enter: the form has more boxes, and the agent clicks its own save button.
    const changeInput = lease?.kind === "current-password" || lease?.kind === "new-password";
    const fieldMatches = lease?.kind === "identifier"
      ? input.focusedField === "account-email"
      : lease?.kind === "password" || lease?.kind === "current-password"
        ? input.focusedField === "password"
        : lease?.kind === "new-password"
          ? input.focusedField === "new-password"
          : lease?.kind === "api-key"
            ? input.focusedField === "api-key"
            : input.focusedField === "verification-code";
    if (!lease || lease.state !== "ready" || lease.threadId !== invocation.threadId || lease.machineId !== session.machine.id || lease.jobId !== session.jobId || lease.expiresAt <= now || lease.origin !== observedOriginForLease || !fieldMatches)
      return yield* invalid("The private-input handle is expired, used, or outside its seat, job, machine, field, or origin scope.");
    return yield* Effect.tryPromise({
      try: (signal) => withSessionBusy(session, async () => {
        if (session.secretInputActive || session.secretInputFailed || lease.state !== "ready" || secretLeases.get(input.handle) !== lease)
          throw new Error("private input is already pending or this handle was used");
        // Window/profile checks are read-only admission. No handle is consumed until they succeed.
        let redactionFingerprint: string | undefined;
        let windowReady = false;
        let privateInputDisplay: string | undefined;
        let windowFailure: { exitCode?: number; stderrTail?: string } | undefined;
        // Names which part of the window check failed, so a failed attempt is diagnosable.
        let windowStep = "window_fingerprint";
        try {
          redactionFingerprint = desktopWindowFingerprint(await session.machine.execute(buildDesktopWindowFingerprintCommand(), 10));
          if (!redactionFingerprint) throw new Error("private screenshot window unavailable");
          windowStep = "window_profile_check";
          if (appKeyInput) {
            const processName = apiKeyConfig?.target.processName;
            if (!processName) throw new Error("configured app process is unavailable");
            const windowCheck = await session.machine.execute(buildAppWindowCheckCommand(processName));
            privateInputDisplay = privateInputDisplayFromAppWindowCheck(windowCheck, processName);
          } else {
            const profile = privateProfileForPurpose(activePurpose(session.receipt.purpose), session.receipt.siteId);
            if (!profile) throw new Error("private Chrome profile is unavailable");
            const windowCheck = await session.machine.execute(`wid=$(xdotool getactivewindow); pid=$(xdotool getwindowpid \"$wid\"); while [ \"$pid\" -gt 1 ]; do if ps -p \"$pid\" -o args= | grep -Fq -- '--user-data-dir=${profile}'; then case \"$DISPLAY\" in :[0-9]*|:[0-9]*.[0-9]*) printf 'chrome-profile|%s' \"$DISPLAY\"; exit 0;; esac; exit 24; fi; pid=$(ps -p \"$pid\" -o ppid= | tr -d ' '); done; exit 23`);
            privateInputDisplay = privateInputDisplayFromWindowCheck(windowCheck);
            if (privateInputDisplay === undefined) windowFailure = { stderrTail: windowCheckOutputDiagnostic(windowCheck) };
          }
          windowStep = privateInputDisplay === undefined ? "window_display_unrecognized" : "window_job_closing";
          windowReady = !session.closing && privateInputDisplay !== undefined;
        } catch (cause) {
          windowReady = false;
          const diagnostic = typeof cause === "object" && cause !== null ? cause as Record<string, unknown> : {};
          const message = cause instanceof Error ? cause.message : "";
          windowStep += message === "Boat desktop command request failed" ? "_boat_request"
            : message === "Boat returned no desktop command output" ? "_boat_no_output"
              : message === "private screenshot window unavailable" ? "_unrecognized"
                : message === "private Chrome profile is unavailable" ? "_no_profile"
                  : message.startsWith("desktop command exited") ? "_exit"
                    : "_other";
          windowFailure = {
            ...(typeof diagnostic.exitCode === "number" && Number.isInteger(diagnostic.exitCode) ? { exitCode: diagnostic.exitCode } : {}),
            ...(typeof diagnostic.stderrTail === "string" ? { stderrTail: diagnostic.stderrTail } : {}),
          };
        }
        if (!windowReady || redactionFingerprint === undefined) throw invalid(`Private input refused at ${windowStep}; no value was requested or typed.`);
        // Focus the masked field ourselves. After a Return the page keeps focus where it was, so a
        // password typed without a click landed in the unmasked email box.
        try {
          await session.machine.execute(buildDesktopPointerCommand("click",
            Math.floor(fieldRedaction.x + fieldRedaction.width / 2), Math.floor(fieldRedaction.y + fieldRedaction.height / 2), 1), 10);
        } catch { throw invalid("Private input refused at field_focus_click; no value was requested or typed."); }
        if (session.closing || session.secretInputActive || session.secretInputFailed || lease.state !== "ready" || secretLeases.get(input.handle) !== lease || lease.expiresAt <= Date.now())
          throw invalid("Private input is already pending or this handle is no longer available.");
        // Consume immediately before resolving. Once a provider read or type starts, uncertainty is never retried.
        lease.state = "consumed";
        secretLeases.delete(lease.localHandle);
        session.secretInputActive = true;
        session.inFlightProviderHandle = lease.providerHandle;
        session.privateInputAbort = new AbortController();
        const privateInputSignal = AbortSignal.any([signal, session.privateInputAbort.signal]);
        session.secretRedactions = confirmRedaction
          ? [...privateFieldRedactionsForNewInput(fieldRedaction), confirmRedaction]
          : privateFieldRedactionsForNewInput(fieldRedaction);
        session.typedFieldRedactions = typedFieldRedactionsAfterInput(session.typedFieldRedactions ?? [],
          confirmRedaction ? [fieldRedaction, confirmRedaction] : [fieldRedaction]);
        session.lastScreenshotWindowFingerprint = redactionFingerprint;
        const attempt = await runPrivateInputAttempt(
          () => {
            if (!windowReady || session.closing) throw new PrivateInputStepError(
              windowStep, windowFailure?.exitCode, windowFailure?.stderrTail,
            );
            return secretProvider!.consume(lease.providerHandle, privateInputSignal);
          },
          async (bytes) => {
            privateInputSignal.throwIfAborted();
            if (session.closing) throw new Error("job is closing");
            if (!privateInputDisplay) throw new Error("desktop display is unavailable for private input");
            try {
              await session.machine.typeTextFromStdin(bytes, privateInputDisplay);
              // Repeat-password forms: same value, click the repeat box, type again; never submit here.
              // A click, not Tab: Tab lands on a show-password eye button first.
              if (confirmRedaction) {
                privateInputSignal.throwIfAborted();
                if (session.closing) throw new Error("job is closing");
                await session.machine.execute(buildDesktopPointerCommand("click",
                  Math.floor(confirmRedaction.x + confirmRedaction.width / 2), Math.floor(confirmRedaction.y + confirmRedaction.height / 2), 1), 10);
                privateInputSignal.throwIfAborted();
                if (session.closing) throw new Error("job is closing");
                await session.machine.typeTextFromStdin(bytes, privateInputDisplay);
              }
            } catch (cause) {
              if (privateInputSignal.aborted) throw new PrivateInputStepError("interrupted");
              if (session.closing) throw new PrivateInputStepError("job_closing");
              const diagnostic = typeof cause === "object" && cause !== null ? cause as Record<string, unknown> : {};
              throw new PrivateInputStepError(
                typeof diagnostic.step === "string" ? diagnostic.step : "stdin_type",
                typeof diagnostic.exitCode === "number" && Number.isInteger(diagnostic.exitCode) ? diagnostic.exitCode : undefined,
                typeof diagnostic.stderrTail === "string" ? diagnostic.stderrTail : undefined,
              );
            }
          },
          () => revokeProviderHandle(lease.providerHandle),
        );
        delete session.privateInputAbort;
        let inputFailed = attempt.failed;
        const revokeConfirmed = attempt.revokeConfirmed;
        const providerCategory = attempt.failureStep === "provider_consume"
          ? attempt.providerCategory ?? "unknown"
          : attempt.providerCategory;
        if (inputFailed) {
          session.secretInputFailed = true;
          const failureStep = attempt.failureStep ?? "private_input_uncertain";
          session.receipt.failures.push({
            at: nowIso(), operation: "secret_type",
            detail: `private input failed at ${failureStep}`,
            step: failureStep,
            ...(providerCategory ? { providerCategory } : {}),
            ...(attempt.providerErrorName ? { providerErrorName: attempt.providerErrorName } : {}),
            ...(attempt.providerErrorCode ? { providerErrorCode: attempt.providerErrorCode } : {}),
            ...(lease.kind === "code" ? { inboxQueryState: attempt.inboxQuery ? "queried" as const : "unavailable" as const } : {}),
            ...(attempt.inboxQuery ? { inboxQuery: attempt.inboxQuery } : {}),
            ...(attempt.exitCode !== undefined ? { exitCode: attempt.exitCode } : {}),
            ...(attempt.stderrTail ? { stderrTail: attempt.stderrTail } : {}),
          });
        }
        (session.receipt.privateHandleRevocations ??= []).push({ at: nowIso(), outcome: revokeConfirmed ? "confirmed" : "unknown" });
        if (revokeConfirmed) session.pendingProviderHandles.delete(lease.providerHandle);
        if (revokeConfirmed && session.inFlightProviderHandle === lease.providerHandle) delete session.inFlightProviderHandle;
        save(session);
        const typeAccepted = attempt.accepted;
        if (typeAccepted && !appKeyInput && !changeInput) session.secretInputKind = lease.kind;
        if (typeAccepted) {
          session.receipt.actionCount += 1;
          session.receipt.operations.push({ at: nowIso(), operation: "secret_type" });
          if (lease.kind === "new-password") {
            session.newPasswordTypedAt = nowIso();
            if (!confirmRedaction && !session.newPasswordConfirm) session.newPasswordConfirm = { handle: input.handle, origin: lease.origin, state: "waiting" };
          }
          if (appKeyInput || changeInput) {
            session.secretInputActive = false;
            session.screenshotRequired = true;
            delete session.lastScreenshotAt;
            delete session.lastScreenshotActionCount;
          }
          save(session);
          touch(session);
        }
        if (inputFailed) {
          const inboxSummary = attempt.inboxQuery
            ? `; inbox scanned=${attempt.inboxQuery.messagesScanned}, fresh=${attempt.inboxQuery.freshMessageCount}, sender=${attempt.inboxQuery.senderMatched ? "match" : "no-match"}, subject=${attempt.inboxQuery.subjectMatched ? "match" : "no-match"}, freshness=${attempt.inboxQuery.freshnessMatched ? "match" : "no-match"}`
            : lease.kind === "code" ? "; inbox query diagnostics unavailable" : "";
          const identifierField = session.receipt.siteId
            ? secretProvider?.siteConfigFor(session.receipt.siteId)?.vaultPaths.identifierField ?? "email"
            : "email";
          const vaultFailureHint = attempt.providerErrorCode === "host_grant"
            ? "; this seat has no ActAs vault grant for this site's login path, ask the ActAs custody owner to add it"
            : attempt.providerErrorCode === "not_found"
              ? "; no login item at this site's vault path, ask the ActAs custody owner to create it"
              : attempt.providerErrorCode === "field_missing"
                ? `; the login item has no ${lease.kind === "identifier" ? identifierField : "password"}`
                : "";
          throw invalid(`Private input failed at ${attempt.failureStep ?? "private_input_uncertain"}${providerCategory ? ` (${providerCategory})` : ""}${attempt.providerErrorName ? `, ${attempt.providerErrorName}` : ""}${attempt.providerErrorCode ? `, ${attempt.providerErrorCode}` : ""}${attempt.providerCodeLength !== undefined ? ` (the mailed code has ${attempt.providerCodeLength} digits; set the site's verification.codeLength)` : ""}${vaultFailureHint}${inboxSummary}; stop this machine without retrying.`);
        }
        return { typed: true as const, screenshotPaused: !changeInput, providerHandleRevoked: revokeConfirmed };
      }),
      catch: (cause) => Schema.is(ProjectBoardFailure)(cause) ? cause : invalid("Private input failed or became uncertain; stop this machine without retrying."),
    });
  }),
  secretSubmit: Effect.fn("Turnless.computerSecretSubmit")(function* (invocation: McpInvocationContext.McpInvocationScope) {
    const session = yield* active(process.env.TURNLESS_EXPERIMENT_ROOT, invocation);
    if (!session.secretInputActive || session.secretInputFailed) return yield* invalid(noPrivateFieldToSubmit(session));
    yield* Effect.tryPromise({ try: async () => {
      try {
        await enter(session, "secret_submit", "xdotool key --clearmodifiers Return");
        if (session.secretInputKind === "password" && session.receipt.purpose === "apple-asc") session.appleCodeAfterAt = nowIso();
        if (session.receipt.purpose === "stripe-dashboard" && (session.secretInputKind === "identifier" || session.secretInputKind === "password" || session.secretInputKind === "totp")) {
          (session.stripeSignInSubmittedKinds ??= new Set()).add(session.secretInputKind);
          if (session.secretInputKind === "password") session.stripePasswordSubmittedAt = nowIso();
        }
        if ((session.secretInputKind === "password" || session.secretInputKind === "identifier") && session.receipt.purpose === "site-sign-in") {
          session.siteLoginSubmittedAt = nowIso();
          session.siteVerificationClickAt = session.siteLoginSubmittedAt;
        }
      }
      catch { session.secretInputFailed = true; throw new Error("Private field submission is uncertain; stop the machine."); }
    }, catch: () => invalid("Private field submission is uncertain; stop the machine.") });
    delete session.secretInputKind;
    session.secretInputActive = false;
    delete session.lastScreenshotAt;
    delete session.lastScreenshotActionCount;
    return { submitted: true as const, screenshotFieldRedactionActive: true as const };
  }),
  stop: Effect.fn("Turnless.computerStop")(function* (invocation: McpInvocationContext.McpInvocationScope) {
    const session = sessions.get(invocation.threadId);
    const dataRoot = process.env.TURNLESS_EXPERIMENT_ROOT;
    if (!dataRoot) return { stopped: true, alreadyStopped: true };
    const where = dirs(dataRoot, invocation.threadId);
    const receipt = session?.receipt ?? readReceipt(where.receiptPath, invocation.threadId);
    if (!session && fs.existsSync(where.receiptPath) && !receipt)
      return yield* invalid("The computer-use receipt is unreadable; do not assume the machine stopped.");
    if (receipt && isAcknowledgedUnverified(receipt as unknown as AcknowledgableReceipt))
      return { stopped: false, cleanupAcknowledged: true, ...(receipt.machineId ? { machineId: receipt.machineId, receiptPath: path.join(where.seat, "machines", receipt.machineId, "session.json") } : { receiptPath: where.receiptPath }) };
    if (!receipt || (receipt.status === "stopped" && isComputerReceiptSettled(receipt as unknown as AcknowledgableReceipt))) return { stopped: true, alreadyStopped: true };
    yield* checkReceiptHolds(invocation, receipt);
    if (!session && receipt.machineId && leaseWindowClosed(receipt as unknown as AcknowledgableReceipt)) {
      receipt.status = "stopped";
      receipt.stopSettlement = "leases_expired";
      delete receipt.stopError;
      receipt.operations.push({ at: nowIso(), operation: "stop" });
      writeReceipt(dirs(dataRoot, invocation.threadId, receipt.machineId).receiptPath, receipt);
      writeReceipt(where.pointerPath, receipt);
      return { stopped: true, alreadyStopped: true, machineId: receipt.machineId, stopSettlement: "leases_expired" as const };
    }
    if (!receipt.machineId) {
      // No machine ID means no session ever ran, so no private handle was issued.
      const noLeases = receipt.secretLeaseIssuance === "not_requested" && (receipt.issuedPrivateHandleCount ?? 0) === 0;
      const clearsAt = noMachineIdClearsAt(receipt.startedAt);
      if (!session && noLeases && (yield* Clock.currentTimeMillis) > clearsAt) {
        receipt.status = "stopped";
        receipt.stopSettlement = "boat_ttl_elapsed_no_machine";
        delete receipt.stopError;
        receipt.operations.push({ at: nowIso(), operation: "stop" });
        writeReceipt(where.pointerPath, receipt);
        return { stopped: true, alreadyStopped: true, stopSettlement: "boat_ttl_elapsed_no_machine" as const };
      }
      return yield* invalid(noLeases && Number.isFinite(clearsAt)
        ? `A computer start never recorded its machine ID; Boat ends any machine it made by ${isoAt(clearsAt)}. Call computer_stop after that, then computer_start.`
        : "A computer start never recorded its machine ID and its private-input record is inconsistent; do not replay the start until it is reconciled.");
    }
    if (session) {
      const stopExit = yield* Effect.exit(Effect.tryPromise({
        try: () => stopSession(session),
        catch: (cause) => invalid(cause instanceof Error ? cause.message : "Machine cleanup failed."),
      }));
      if (stopExit._tag === "Failure" || session.receipt.status === "cleanup_failed") return computerStopFailureSummary({
        ...session.receipt,
        ...(missingSecretLeaseEvidence(session.receipt as unknown as AcknowledgableReceipt)
          ? { missingEvidence: missingSecretLeaseEvidence(session.receipt as unknown as AcknowledgableReceipt)! }
          : {}),
      });
    } else {
      const machineDirs = dirs(dataRoot, invocation.threadId, receipt.machineId);
      if (reconcileScreenshotFiles(receipt.screenshots, machineDirs.screenshots!)) {
        writeReceipt(machineDirs.receiptPath, receipt);
        updatePointerIfOwned(where.pointerPath, `${encodeReceipt(receipt)}\n`, {
          ...(receipt.jobId ? { jobId: receipt.jobId } : {}), machineId: receipt.machineId,
        });
      }
      if (receipt.secretLeaseIssuance === "unknown") {
        yield* Effect.tryPromise({ try: () => reconcileUnknownProviderCopies(receipt), catch: () => false });
        writeReceipt(machineDirs.receiptPath, receipt);
        writeReceipt(where.pointerPath, receipt);
      }
      receipt.operations.push({ at: nowIso(), operation: "stop" });
      try {
        yield* Effect.tryPromise({
          try: () => stopEphemeralComputerMachineById(receipt.machineId!, {
            ...(receipt.stopOperationId ? { stopOperationId: receipt.stopOperationId } : {}),
            ...((receipt.stopRequested || receipt.status === "cleanup_failed") ? { stopAlreadyRequested: true } : {}),
            ...(absentInventorySettlementFor(receipt) ? { allowAbsentInventory: absentInventorySettlementFor(receipt)! } : {}),
            onLifecycle: (event) => {
              if (event.type === "stop-requested") receipt.stopRequested = true;
              else if (event.type === "stop-operation") { receipt.stopOperationId = event.operationId; receipt.stopRequested = true; }
              else if (event.type === "removal-confirmed") {
                if (absentInventorySettlementFor(receipt)) receipt.removalConfirmed = true;
                else Object.assign(receipt, reconcileAbsentInventoryReceipt({
                  receipt: receipt as unknown as AcknowledgableReceipt,
                  machineId: event.machineId,
                  inventoryEvidenceSha256: event.inventoryEvidenceSha256,
                  at: nowIso(),
                }));
              }
              else if (event.type === "stopped") {
                receipt.removalConfirmed = true;
                receipt.terminalStopCompletion = "completed";
                receipt.stopVerified = true;
                receipt.operations.push({ kind: "provider_stop_completed", at: nowIso(), machineId: event.machineId,
                  ...(receipt.stopOperationId ? { stopOperationId: receipt.stopOperationId } : {}) });
              }
              else if (event.type === "settled-absent") Object.assign(receipt, reconcileAbsentInventoryReceipt({
                receipt: receipt as unknown as AcknowledgableReceipt,
                machineId: event.machineId,
                settlement: event.settlement,
                inventoryEvidenceSha256: event.inventoryEvidenceSha256,
                at: nowIso(),
              }));
              writeReceipt(where.pointerPath, receipt);
            },
          }),
          catch: (cause) => {
            receipt.status = "cleanup_failed";
            if (receipt.stopVerified !== true) receipt.stopVerified = false;
            receipt.terminalStopCompletion ??= "unknown";
            receipt.diskErasure ??= "unknown";
            receipt.finalBillingCutoff ??= "unknown";
            receipt.stopError = missingSecretLeaseEvidence(receipt as unknown as AcknowledgableReceipt) ??
              (cause instanceof Error ? cause.message : "boat_stop_unconfirmed").slice(0, 300);
            writeReceipt(where.pointerPath, receipt);
            return invalid(cause instanceof Error ? cause.message : "Machine cleanup failed.");
          },
        });
        const missingEvidence = missingSecretLeaseEvidence(receipt as unknown as AcknowledgableReceipt);
        receipt.status = missingEvidence ? "cleanup_failed" : "stopped";
        receipt.stopVerified = true;
        receipt.removalConfirmed = true;
        receipt.terminalStopCompletion = receipt.stopSettlement ? "unknown" : "completed";
        if (receipt.stopSettlement) receipt.finalBillingCutoff ??= "unknown";
        receipt.endedAt = nowIso();
        receipt.durationSeconds = Math.max(0, Math.round((Date.parse(receipt.endedAt) - Date.parse(receipt.startedAt)) / 1000));
        if (missingEvidence) receipt.stopError = missingEvidence;
        else delete receipt.stopError;
        writeReceipt(machineDirs.receiptPath, receipt);
        writeReceipt(where.pointerPath, receipt);
      } catch {
        return computerStopFailureSummary({
          ...receipt,
          ...(missingSecretLeaseEvidence(receipt as unknown as AcknowledgableReceipt)
            ? { missingEvidence: missingSecretLeaseEvidence(receipt as unknown as AcknowledgableReceipt)! }
            : {}),
        });
      }
      if (receipt.status === "cleanup_failed") return computerStopFailureSummary({
        ...receipt,
        ...(missingSecretLeaseEvidence(receipt as unknown as AcknowledgableReceipt)
          ? { missingEvidence: missingSecretLeaseEvidence(receipt as unknown as AcknowledgableReceipt)! }
          : {}),
      });
    }
    return {
      stopped: true,
      machineId: receipt.machineId,
      screenshots: receipt.screenshots.length,
      screenshotBytes: receipt.machineId ? screenshotBytes(receipt.screenshots, path.join(dirs(dataRoot, invocation.threadId, receipt.machineId).machine!, "screenshots")) : 0,
      actionCount: receipt.actionCount,
      ...(typeof receipt.durationSeconds === "number" ? { durationSeconds: receipt.durationSeconds } : {}),
      ...(receipt.stopSettlement ? { stopSettlement: receipt.stopSettlement } : {}),
      receiptPath: session?.receiptPath ?? (receipt.machineId ? dirs(dataRoot, invocation.threadId, receipt.machineId).receiptPath : where.pointerPath),
    };
  }),

};

export type ComputerUseHandlers = typeof computerUse;
