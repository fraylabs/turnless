// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalDate:off globalTimers:off globalConsole:off - isolated Electron main broker uses native OS encryption, timers/HTTP and a source-only startup log, outside the Effect runtime.
// The management connection never leaves Electron main. The backend receives only
// a private, per-launch broker capability in its inherited bootstrap descriptor.
import {
  chromeRunHoldRefusal,
  chromeRunHoldRequired,
  holdsSite,
  holdsVaultPath,
} from "@t3tools/shared/browserAccessHolds";
import { isSeatVaultOperation, seatVaultPostRoutes } from "./ActAsSeatVaultRoutes.ts";
import { requestActAsNativeCredential, requestActAsNativeEnrollment, requestActAsNativeExtension, requestActAsNativeSeat } from "./ActAsNativeEnrollmentTransport.ts";
import { app, safeStorage, shell } from "electron";
import { createActAsOneClick, setActAsOneClickHost } from "./ActAsOneClick.ts";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { createServer } from "node:http";
import * as path from "node:path";
import { actasRefusalCode, decodeHostVaultReadRequest, hostVaultFailureReason, hostVaultReadFailureReason, hostVaultRefusalMessage, safeActasReasonCode } from "./ActAsVaultRequest.ts";
import { createLocalSecretStorage, isLocalSecret } from "../electron/LocalSecretStorage.ts";
import { actasRefusalMessage } from "./ActAsErrorDetail.ts";
import { buildVaultDeleteRequest, buildVaultReadRequest, buildVaultSessionPutRequest, buildVaultSetRequest, CARD_FILL_FIELDS, cardFieldResult,
  vaultReadResult, vaultSessionResult, sessionLoginPath } from "./ActAsVaultBroker.ts";
import { actasManagementRoute, actasVaultGrantsRoute, safeVaultGrants } from "./actasManagementRoute.ts";
import { buildActAsCustodyManagementPath, buildActAsInventoryReadPath, isActAsAccessEnrollmentBody, isActAsAccessReadQuery, isActAsAccessRevocation, isDomainVerifyBody,
  isIdentitySendingBody, safeActAsAccessResult, safeIdentityAccounts, safeVaultEntryMetadata,
  type ActAsManagementAction, type ActAsManagementQuery } from "./ActAsManagementRequest.ts";
import { issueClientIntoVault } from "./ActAsClientIssue.ts";
import { parseActAsConnectionJobCredential, buildActAsConnectionJobRequest, actAsConnectionJobDenied,
  type ActAsConnectionJobCredential } from "./ActAsConnectionJob.ts";
import {
  issueActAsSeatBearer, parseActAsSeatBearerFile, parsePendingSeatBearerIssue, parseStoredActAsSeatBearer, requireActAsSeatBearerWriter,
  SeatBearerRetryMs, seatBearerRotationDelayMs, SeatBearerStepFailure, validateActAsSeatBearerSelf,
  type ActAsPendingSeatBearerIssue, type ActAsStoredSeatBearer,
} from "./ActAsSeatBearerCustody.ts";
import { openAgentProfileWindow, resolveAgentProfileDirectory, type AgentProfileRefusal, type AgentProfileResolution } from "../settings/AgentBrowserProfile.ts";
import { captureChromePageKey, chromePageKeyBaseline, ChromePrivateInputFailure, countChromeProfileWindows, isChromePrivateInputFailureCode, type ChromeProfileWindowCount, pageSwitchCodeKeys, typeChromePrivateValue, type ChromePageSwitch, type ChromePrivateInputFailureCode, type ChromeRefusalCheck } from "./ChromePrivateInput.ts";
import { chromeSiteRunsOn, resolveChromeSecretPolicy, resolveChromeSiteOrigin, resolveChromeSiteStartUrl } from "./ChromePrivateInputPolicy.ts";
import { custodyBodyTooLarge, readCustodyBody } from "./ActAsCustodyBody.ts";
import { nextRosterState, type LegacyAccessState } from "./ActAsLegacyAccessSnapshot.ts";
import { checkActAsRejectsSyntheticSeat } from "./ActAsAccessNegativeCheck.ts";
import { actAsManagementRequestHeaders, executeActAsAccessEnrollment, executeActAsAccessRevocation, keepActAsRosterAlive, ActAsEnrollmentRefusal } from "./ActAsAccessEnrollment.ts";
import { infrastructureSeat } from "./ActAsInfrastructureSeat.ts";
import { readCompanyMailCodeConnection, readCompanyServiceSeats } from "../../../../turnless/modules/company-seat-settings.mjs";
import { parseRunnerGrants, requireRunnerCustodyWriter, reconcileRunnerCopyMap, activeRunnerConnectionClient,
  runnerJobCeiling, withinDelegation, RunnerStepFailure, runnerFailureReason, type RunnerStep,
  parsePendingRunnerJobs, parsePendingRunnerRevocations,
  runnerCopyPathCanBeReplaced, runnerRetryDelayMs,
  scheduleRunnerRefresh as scheduleRunnerRefreshAtExpiry,
  type PendingRunnerJob, type PendingRunnerRevocation, type RunnerCopy, type RunnerGrant } from "./ActAsRunnerCustody.ts";

declare const __TURNLESS_DEV_BUILD__: boolean;

/** One armed key capture per seat: where the key goes and fingerprints of the keys the page showed when armed. */
type ChromeKeyCapture = { siteId: string; origin: string; path: string; baseline: readonly string[]; expiresAt: number };
type ChromeSecretLease = { threadId: string; siteId: string; origin: string; path: string; field?: "email" | "username" | "password"; kind: "email" | "password" | "code"; expiresAt: number };
type Custody = {
  version: 1;
  management: { apiUrl: string; token: string; label: string; ownerId?: string; managementId?: string; expiresAt?: number };
  /** Connection name to ActAs client id; ActAs policy decides which seats may use it. */
  connectionNames: Record<string, string>;
  runners: Record<string, RunnerGrant>;
  /** One ActAs seat bearer per seat threadId, issued through the management connection. */
  seatBearers?: Record<string, ActAsStoredSeatBearer>;
  pendingSeatBearerIssues?: Record<string, ActAsPendingSeatBearerIssue>;
  runnerCustodyMode?: boolean;
  runnerCopies?: Record<string, RunnerCopy>;
  pendingRunnerJobs?: Record<string, PendingRunnerJob>;
  pendingRunnerRevocations?: PendingRunnerRevocation[];
  copies?: Record<string, number>;
  custodyOwner?: string;
  agentAccess?: LegacyAccessState;
};
class ActAsSeatRequestFailure extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly transport: boolean;
  constructor(status?: number, code?: string, transport = false) {
    super("ActAs seat authorization failed.");
    this.status = status;
    this.code = code;
    this.transport = transport;
  }
}
const isTemporaryActAsSeatFailure = (error: unknown) => error instanceof ActAsSeatRequestFailure &&
  (error.transport || error.status === 429 || (error.status !== undefined && error.status >= 500));
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
function responseData(value: unknown): unknown {
  if (object(value) && Object.hasOwn(value, "data")) return value.data;
  if (object(value) || Array.isArray(value)) return value;
  return refuse("ActAs returned an invalid response.");
}
const namePattern = /^[a-z0-9][a-z0-9-]{0,79}$/;
/** ActAs /new/ limits for a secret the user adds: the value and its optional note. */
const ACTAS_NEW_SECRET_MAX_CHARS = 65536;
const ACTAS_NEW_SECRET_NOTE_MAX = 500;
const olderManagementRecordMessage = "ActAs management record is from an older version; re-import it.";
/** Extension params (each ≤200) and form input (each ≤65536) (docs/turnless-extension-blocks.md): string fields only. */
const extensionStrings = (value: unknown, max: number) => object(value) && Object.keys(value).length <= 50 &&
  Object.entries(value).every(([name, field]) => /^[a-z][a-zA-Z0-9_]{0,63}$/.test(name) &&
    typeof field === "string" && field.length <= max);
/** Show the user ActAs's refusal as plain text, up to 2,000 characters. */
const extensionErrorMessage = (value: unknown) => typeof value === "string" && value.trim() &&
  value.length <= 2000 ? value.replace(/[\x00-\x1f\x7f]+/g, " ").trim() : null;
const extensionId = /^[a-z][a-z0-9-]{0,63}$/;
// Refusals carry our own fixed wording (plus names/paths), never causes or credentials.
class CustodyRefusal extends Error {}
const refuse = (message: string): never => { throw new CustodyRefusal(message); };
/** The value-free runner reconcile summary, when that is what failed. */
const runnerReconcileDetail = (error: unknown) =>
  error instanceof AggregateError && error.message.startsWith("ActAs runner copies ") ? error.message : undefined;
/** Our own fixed custody sentences: safe to name in a runner failure because they never carry values. */
const runnerFixedSentence = (error: Error) => error instanceof CustodyRefusal || /^(ActAs |The ActAs |Could not )/.test(error.message);
type HostVaultReason = "auth" | "host_grant" | "request_shape" | "not_found" | "field_missing" | "upstream_rejected" | "upstream_unavailable";
function safeHostVaultReasonCode(code: string | undefined): string | undefined {
  return (
    safeActasReasonCode(code) ??
    (code === "chrome_profile_window_unconfirmed" ||
    code === "chrome_tab_count_unavailable" ||
    isChromePrivateInputFailureCode(code)
      ? code
      : undefined)
  );
}
class HostVaultFailure extends Error {
  readonly reasonCategory: HostVaultReason;
  readonly reasonCode: string | undefined;
  constructor(reasonCategory: HostVaultReason, message: string, reasonCode?: string) {
    super(message);
    this.reasonCategory = reasonCategory;
    this.reasonCode = safeHostVaultReasonCode(reasonCode);
  }
}
/** Sign in to sites without runsOn "mac" on a throwaway desktop, never in the agent Chrome profile. */
const throwawaySiteRefusal = "Sign in to this site on a throwaway desktop, not in the agent Chrome profile.";
const agentBrowserSiteRefusal = "Sign in to this site in Turnless's agent browser, not in the agent Chrome profile.";
/** What a seat is told when ActAs holds a login after a failed sign-in. */
const hostVaultFailure = (reasonCategory: HostVaultReason, message: string, reasonCode?: string): never => { throw new HostVaultFailure(reasonCategory, message, reasonCode); };
const isStringList = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

function requireChromeRunTarget(holds: unknown, siteId: string, path: string) {
  if (holds === undefined) return;
  if (!object(holds))
    return hostVaultFailure("request_shape", "Use the browser and account holds from the active run.");
  const { sites, vaultPaths } = holds;
  if ((sites !== undefined && !isStringList(sites)) ||
      (vaultPaths !== undefined && !isStringList(vaultPaths)))
    return hostVaultFailure("request_shape", "Use the browser and account holds from the active run.");
  const allowed = {
    ...(sites === undefined ? {} : { sites }),
    ...(vaultPaths === undefined ? {} : { vaultPaths }),
  };
  if (!holdsSite(allowed, siteId) || !holdsVaultPath(allowed, path))
    return hostVaultFailure("host_grant", chromeRunHoldRefusal, chromeRunHoldRequired);
}

export type PrivateChromeOperation = "create" | "type" | "window-open" | "key-arm" | "key-capture";
export type PrivateChromeDiagnosticCode = "site_config_unavailable" | "site_runs_on_throwaway" | "site_runs_on_turnless_browser" | "actas_custody_unavailable" | "chrome_profile_window_unconfirmed" | "chrome_tab_count_unavailable" | "chrome_tab_unconfirmed" | AgentProfileRefusal | "vault_unclassified_error" | "host_internal_error" | ChromePrivateInputFailureCode;
export function privateChromeDiagnosticLine(operation: PrivateChromeOperation, code: PrivateChromeDiagnosticCode, check?: ChromeRefusalCheck): string {
  const counts = check ? ` (${Object.entries(check).map(([key, count]) => `${key}=${count}`).join(" ")})` : "";
  return `[Turnless] private Chrome secret ${operation} failed at ${code}${counts}`;
}
export function privateChromeInputFailureReason(error: unknown): { readonly reasonCategory: "upstream_unavailable"; readonly reasonCode: ChromePrivateInputFailureCode } | undefined {
  return error instanceof ChromePrivateInputFailure
    ? { reasonCategory: "upstream_unavailable", reasonCode: error.reasonCode }
    : undefined;
}
export function privateChromePageSwitchLine(report: ChromePageSwitch, operation: PrivateChromeOperation = "type"): string {
  const codes = pageSwitchCodeKeys.flatMap(key => report[key] === undefined ? [] : [` ${key}=${report[key]}`]);
  return `[Turnless] private Chrome page switch for ${operation}: set=${report.set} restored=${report.restored}${codes.join("")}`;
}
/** Custody's folder under the desktop state dir: the sealed management file and its startup log. */
const CUSTODY_DIR_NAME = "actas-custody";
/** An expired copy that could not be removed or saved is tried again after this long. */
const COPY_EXPIRY_RETRY_MS = 30_000;
async function appendCustodyLog(stateDir: string, line: string) {
  try {
    const logPath = path.join(stateDir, CUSTODY_DIR_NAME, "startup.log");
    await fs.appendFile(logPath, `${line}\n`, { mode: 0o600 });
    await fs.chmod(logPath, 0o600);
  } catch { /* Diagnostics never change a fail-closed response. */ }
}
async function logPrivateChromeDiagnostic(stateDir: string, operation: PrivateChromeOperation, code: PrivateChromeDiagnosticCode, check?: ChromeRefusalCheck) {
  const line = privateChromeDiagnosticLine(operation, code, check);
  console.warn(line);
  await appendCustodyLog(stateDir, line);
}
const apiOrigin = (value: unknown) => {
  if (typeof value !== "string") return refuse("ActAs API URL is missing.");
  let url: URL;
  try { url = new URL(value); } catch { return refuse("ActAs API URL is invalid."); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    return refuse("ActAs API URL must be HTTPS without credentials, query or fragment.");
  return url.href.replace(/\/$/, "");
};
async function readDocument(file: string): Promise<unknown> {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024)
    return refuse("Use a regular connection file smaller than 1 MB.");
  try { return JSON.parse(await fs.readFile(file, "utf8")); }
  catch { return refuse("The connection file could not be read as JSON."); }
}
const threadKeyValid = (value: string) => /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value);
/** An applied workflow's own ActAs seat ID: a UUID the server derives from its wf- skill name. */
export const isWorkflowSeatId = (value: unknown): value is string => typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
/** A Turnless agent.run thread. */
export const isAgentRunId = (value: unknown): value is string =>
  typeof value === "string" && /^agent-run-[A-Za-z0-9-]{1,100}$/.test(value);
const validVaultPrefix = (value: unknown): value is string => typeof value === "string" &&
  value.startsWith("/") && value.length <= 1000 && !value.includes("\\") && !value.includes("\0") &&
  value.split("/").every((part, index, parts) => part !== "." && part !== ".." &&
    (part !== "" || index === 0 || (index === parts.length - 1 && value.endsWith("/"))));
const clientIdPattern = /^[A-Za-z0-9_-]{1,160}$/;
function parseConnectionNames(raw: unknown): Record<string, string> {
  const names: Record<string, string> = Object.create(null);
  if (raw === undefined) return names;
  if (!object(raw) || Object.keys(raw).length > 256) return refuse("ActAs connection names are invalid.");
  for (const [name, clientId] of Object.entries(raw).sort(([a], [b]) => a.localeCompare(b))) {
    if (!namePattern.test(name) || typeof clientId !== "string" || !clientIdPattern.test(clientId))
      return refuse("An ActAs connection name is invalid.");
    names[name] = clientId;
  }
  return names;
}
/** Active policy bindings by seat; bindings come only from ActAs policy, never from seat IDs. */
function activePolicyBindings(policy: unknown): { revision: number; bindings: Record<string, Record<string, unknown>> } {
  const data = object(policy) && object(policy.data) ? policy.data : policy;
  if (!object(data) || !Number.isSafeInteger(data.revision) || !Array.isArray(data.bindings))
    return refuse("ActAs returned an unreadable access policy.");
  const bindings: Record<string, Record<string, unknown>> = Object.create(null);
  for (const binding of data.bindings)
    if (object(binding) && binding.status === "active" && typeof binding.seatId === "string" && threadKeyValid(binding.seatId))
      bindings[binding.seatId] = binding;
  return { revision: Number(data.revision), bindings };
}
async function requireEncryption(devBuild: boolean, local: ReturnType<typeof createLocalSecretStorage>) {
  if (devBuild) {
    local.encrypt("turnless-dev-custody-key-check");
    return;
  }
  // DPAPI protects the Windows user, not this app from other same-user agents.
  // Linux providers also vary. Until an app-scoped implementation is proven
  // there, refuse rather than silently weaken management custody.
  if (process.platform !== "darwin")
    refuse("ActAs management custody currently requires app-scoped macOS Keychain storage.");
  if (!await safeStorage.isAsyncEncryptionAvailable())
    refuse("ActAs custody requires OS-backed encrypted storage. Unlock the system key store and try again.");
}
async function privateDirectory(dir: string) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
    (process.getuid && stat.uid !== process.getuid()))
    refuse("ActAs needs a private directory owned by this account.");
  await fs.chmod(dir, 0o700);
}
async function atomicWrite(file: string, content: Uint8Array | string) {
  const temporary = file + "." + randomBytes(12).toString("hex");
  try {
    await fs.writeFile(temporary, content, { mode: 0o600, flag: "wx" });
    await fs.rename(temporary, file);
    await fs.chmod(file, 0o600);
  } finally { await fs.unlink(temporary).catch(() => {}); }
}

export async function startActAsCustody(stateDir: string, companyRoot?: string) {
  let vaultSeat: string | undefined;
  try {
    if (companyRoot) vaultSeat = readCompanyServiceSeats(companyRoot).vault;
  } catch {
    // An unreadable seat configuration grants no fallback authority.
  }
  const devBuild = typeof __TURNLESS_DEV_BUILD__ !== "undefined" && __TURNLESS_DEV_BUILD__;
  const local = createLocalSecretStorage(stateDir);
  const storageDir = path.join(stateDir, CUSTODY_DIR_NAME);
  const storageFile = path.join(storageDir, "management.enc");
  const configuredApi = process.env.TURNLESS_ACTAS_API_URL;
  const capability = randomBytes(32).toString("hex");
  let current: Custody | undefined;
  let pending: string | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const copyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const runnerTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const runnerRetryAttempts = new Map<string, number>();
  let seatBearerTimer: ReturnType<typeof setTimeout> | undefined;
  const seatBearerIssues = new Map<string, Promise<ActAsStoredSeatBearer>>();
  const seatBearerRetryAt = new Map<string, number>();
  const seatBearerFailures = new Map<string, string>();
  // The keepalive skips unloaded custody, so ActAs's five-minute roster lapses across a restart. Keep its
  // newest native roster so a seat's first issue can renew the roster before asking ActAs for a bearer.
  let latestNativeRoster: { activeThreadIds: unknown; nativeRosterProofDigest: unknown } | undefined;
  let rosterRenewal: Promise<unknown> | undefined;
  // Live workflow runs as the server last listed them: run thread ID to workflow seat (wf-<name>). A workflow
  // seat acts only for a run listed here; memory only, so after a relaunch none acts until the server lists again.
  let liveWorkflowRuns = new Map<string, string>();
  // Every workflow seat the server has listed since launch. A seat here never acts on its own (no seat or fill
  // capability, no plain connect), even once its last run ended.
  const knownWorkflowSeats = new Set<string>();
  const workflowSeat = (threadId: unknown) => typeof threadId === "string" && knownWorkflowSeats.has(threadId);
  /** Per live workflow run, the connection copies it was handed; revoked when the run leaves the list. */
  const workflowRunCopies = new Map<string, Array<{ file: string; clientId: string }>>();
  const chromeSecretLeases = new Map<string, ChromeSecretLease>();
  /** Per seat, the window number its last window-open confirmed; a private type goes only into that window. */
  const confirmedChromeWindows = new Map<string, number>();
  const chromeKeyCaptures = new Map<string, ChromeKeyCapture>();
  // A new Chrome window shows its toolbar within a second or two; give it up to six.
  const chromeWindowConfirmAttempts = 12, chromeWindowConfirmIntervalMs = 500;
  const chromePrivateInputHelper = app.isPackaged
    ? path.join(process.resourcesPath, "chrome-private-input", "turnless-chrome-private-input")
    : path.resolve(process.cwd(), "prod-resources", "chrome-private-input", "turnless-chrome-private-input");
  let closing = false;
  async function load(): Promise<Custody> {
    if (current) return current;
    try {
      const stat = await fs.lstat(storageFile);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32 * 1024 * 1024)
        return refuse("ActAs encrypted custody is invalid; import it again.");
      const encryptedBytes = await fs.readFile(storageFile);
      let plaintext: string;
      let shouldReEncrypt = false;
      if (devBuild) {
        if (!isLocalSecret(encryptedBytes)) return refuse("Dev custody must use the private local key, not Keychain storage.");
        plaintext = local.decrypt(encryptedBytes);
      } else {
        await requireEncryption(false, local);
        const decrypted = await safeStorage.decryptStringAsync(encryptedBytes);
        plaintext = decrypted.result;
        shouldReEncrypt = decrypted.shouldReEncrypt;
      }
      const decoded: unknown = JSON.parse(plaintext);
      if (!object(decoded) || decoded.version !== 1 || !object(decoded.management) ||
        typeof decoded.management.token !== "string" || typeof decoded.management.apiUrl !== "string" ||
        typeof decoded.management.label !== "string" ||
        (decoded.runnerCustodyMode !== undefined && typeof decoded.runnerCustodyMode !== "boolean"))
        return refuse("ActAs encrypted custody is invalid; import it again.");
      // Older custody kept grants.json connection grants; only their name-to-client mapping carries over.
      const connectionNames = parseConnectionNames(decoded.connectionNames !== undefined ? decoded.connectionNames
        : object(decoded.grants) ? Object.fromEntries(Object.entries(decoded.grants).map(([name, grant]) =>
          [name, object(grant) ? grant.clientId : undefined])) : undefined);
      const runners = parseRunnerGrants(decoded.runners, connectionNames);
      const managementApiUrl = decoded.management.apiUrl;
      const managementOwnerId = typeof decoded.management.ownerId === "string" ? decoded.management.ownerId : undefined;
      const seatBearers: Record<string, ActAsStoredSeatBearer> = Object.create(null);
      for (const [seatId, value] of Object.entries(object(decoded.seatBearers) ? decoded.seatBearers : {}))
        if (threadKeyValid(seatId)) seatBearers[seatId] = parseStoredActAsSeatBearer({ value, managementApiUrl, managementOwnerId, seatId });
      // The old single bearer belongs only to the configured legacy vault seat.
      if (vaultSeat && decoded.seatBearer !== undefined && !seatBearers[vaultSeat])
        seatBearers[vaultSeat] = parseStoredActAsSeatBearer({ value: decoded.seatBearer,
          managementApiUrl, managementOwnerId, seatId: vaultSeat });
      const rawAgentAccess = object(decoded.agentAccess) ? decoded.agentAccess : undefined;
      const agentAccess = rawAgentAccess && typeof rawAgentAccess.installationId === "string" && /^[a-f0-9]{64}$/.test(rawAgentAccess.installationId) &&
        Number.isSafeInteger(rawAgentAccess.rosterRevision) && Number(rawAgentAccess.rosterRevision) > 0 &&
        typeof rawAgentAccess.rosterDigest === "string" && /^[a-f0-9]{64}$/.test(rawAgentAccess.rosterDigest) &&
        Array.isArray(rawAgentAccess.activeSeatIds) && rawAgentAccess.activeSeatIds.length <= 500 &&
        rawAgentAccess.activeSeatIds.every((seatId) => typeof seatId === "string" && threadKeyValid(seatId))
        ? { installationId: rawAgentAccess.installationId, rosterRevision: Number(rawAgentAccess.rosterRevision),
          rosterDigest: rawAgentAccess.rosterDigest,
          nativeRosterProofDigest: typeof rawAgentAccess.nativeRosterProofDigest === "string" && /^[a-f0-9]{64}$/.test(rawAgentAccess.nativeRosterProofDigest)
            ? rawAgentAccess.nativeRosterProofDigest : createHash("sha256").update("[]").digest("hex"),
          activeSeatIds: [...new Set(rawAgentAccess.activeSeatIds as string[])].sort(),
          ...(typeof rawAgentAccess.actAsRosterDigest === "string" && /^[a-f0-9]{64}$/.test(rawAgentAccess.actAsRosterDigest) &&
            typeof rawAgentAccess.actAsRosterExpiresAt === "string" && Number.isFinite(Date.parse(rawAgentAccess.actAsRosterExpiresAt))
            ? { actAsRosterDigest: rawAgentAccess.actAsRosterDigest, actAsRosterExpiresAt: rawAgentAccess.actAsRosterExpiresAt } : {}),
          ...(rawAgentAccess.actAsRosterEnrolled === true ? { actAsRosterEnrolled: true as const } : {}) }
        : undefined;
      const copyEntries = object(decoded.copies) ? Object.entries(decoded.copies) : [];
      const copies = Object.fromEntries(
        copyEntries.slice(-2048).filter(([file, expiry]) =>
          path.isAbsolute(file) && file.length <= 4096 && Number.isSafeInteger(expiry) && Number(expiry) > 0),
      ) as Record<string, number>;
      const runnerCopies: Record<string, RunnerCopy> = Object.create(null);
      if (object(decoded.runnerCopies)) for (const [name, value] of Object.entries(decoded.runnerCopies)) {
        if (namePattern.test(name) && object(value) && typeof value.path === "string" && path.isAbsolute(value.path) &&
          typeof value.connection === "string" && namePattern.test(value.connection) &&
          Number.isSafeInteger(value.expiresAt) && Number(value.expiresAt) > 0 &&
          ((typeof value.jobId === "string" && /^[A-Za-z0-9._:-]{1,200}$/.test(value.jobId) &&
            typeof value.credentialId === "string" && /^[A-Za-z0-9._:-]{1,200}$/.test(value.credentialId) &&
            typeof value.seatBearerHash === "string" && /^[a-f0-9]{64}$/.test(value.seatBearerHash) &&
            Number.isSafeInteger(value.issuedAt) && Number(value.issuedAt) < Number(value.expiresAt)) ||
            (typeof value.clientId === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(value.clientId))) &&
          typeof value.tokenHash === "string" && /^[a-f0-9]{64}$/.test(value.tokenHash))
          runnerCopies[name] = { path: value.path, connection: value.connection,
            expiresAt: Number(value.expiresAt), ...(typeof value.jobId === "string" ? { jobId: value.jobId } : {}),
            ...(Number.isSafeInteger(value.issuedAt) ? { issuedAt: Number(value.issuedAt) } : {}),
            ...(typeof value.credentialId === "string" ? { credentialId: value.credentialId } : {}),
            ...(typeof value.seatBearerHash === "string" ? { seatBearerHash: value.seatBearerHash } : {}),
            ...(typeof value.clientId === "string" ? { clientId: value.clientId } : {}), tokenHash: value.tokenHash };
      }
      const pendingRunnerJobs = parsePendingRunnerJobs(decoded.pendingRunnerJobs);
      const pendingRunnerRevocations = parsePendingRunnerRevocations(decoded.pendingRunnerRevocations);
      const pendingSeatBearerIssues: Record<string, ActAsPendingSeatBearerIssue> = Object.create(null);
      for (const value of [...Object.values(object(decoded.pendingSeatBearerIssues) ? decoded.pendingSeatBearerIssues : {}),
        decoded.pendingSeatBearerIssue]) {
        const issue = parsePendingSeatBearerIssue(value);
        if (issue && threadKeyValid(issue.request.seatId)) pendingSeatBearerIssues[issue.request.seatId] ??= issue;
      }
      const custody: Custody = { version: 1, management: {
        token: decoded.management.token, apiUrl: apiOrigin(decoded.management.apiUrl), label: decoded.management.label,
        ...(typeof decoded.management.ownerId === "string" ? { ownerId: decoded.management.ownerId } : {}),
        ...(typeof decoded.management.managementId === "string" ? { managementId: decoded.management.managementId } : {}),
        ...(Number.isSafeInteger(decoded.management.expiresAt) ? { expiresAt: Number(decoded.management.expiresAt) } : {}),
      }, connectionNames, runners, runnerCustodyMode: decoded.runnerCustodyMode === true,
        runnerCopies, seatBearers, pendingSeatBearerIssues,
        ...(Object.keys(pendingRunnerJobs).length ? { pendingRunnerJobs } : {}),
        ...(pendingRunnerRevocations.length ? { pendingRunnerRevocations } : {}),
        copies,
        ...(typeof decoded.custodyOwner === "string" ? { custodyOwner: decoded.custodyOwner } : {}),
        ...(agentAccess ? { agentAccess } : {}),
      };
      current = custody;
      if (shouldReEncrypt) await save(custody);
      return custody;
    } catch {
      current = undefined;
      return refuse("No readable management connection is loaded. A company administrator must import it.");
    }
  }
  /** Bearer maps change only through the bearer helpers (replaceBearers); every other writer keeps the latest maps. */
  async function save(custody: Custody, replaceBearers = false) {
    if (!replaceBearers && current) custody = { ...custody, seatBearers: current.seatBearers ?? {},
      pendingSeatBearerIssues: current.pendingSeatBearerIssues ?? {} };
    await privateDirectory(storageDir);
    await requireEncryption(devBuild, local);
    const encrypted = devBuild
      ? local.encrypt(JSON.stringify(custody))
      : await safeStorage.encryptStringAsync(JSON.stringify(custody));
    await atomicWrite(storageFile, encrypted);
    current = custody;
  }
  const oneClick = createActAsOneClick({
    openExternal: url => shell.openExternal(url),
    isConnected: () => current !== undefined,
    unresolvedExchange: async () => {
      const file = path.join(storageDir, "connect-pending.json");
      const stored = await fs.lstat(file).then(() => true).catch(error => {
        if (error?.code === "ENOENT") return false;
        throw new Error("ActAs connection receipt is unreadable.");
      });
      if (!stored) return false;
      const receipt = await readDocument(file);
      if (object(receipt) && typeof receipt.managementId === "string" && typeof receipt.fingerprint === "string") {
        const custody = await load();
        if (custody.management.managementId === receipt.managementId &&
          createHash("sha256").update(custody.management.token).digest("hex") === receipt.fingerprint) {
          await fs.unlink(file); return false; // Import succeeded before a crash in acknowledgement.
        }
      }
      return true;
    },
    beginExchange: async attemptFingerprint => {
      await privateDirectory(storageDir);
      await atomicWrite(path.join(storageDir, "connect-pending.json"), JSON.stringify({ attemptFingerprint, state: "exchange-started" }));
    },
    finishExchange: () => fs.unlink(path.join(storageDir, "connect-pending.json")),
    sourceManagementId: async () => {
      const stored = await fs.lstat(storageFile).then(() => true).catch(error => {
        if (error?.code === "ENOENT") return false;
        throw new Error("ActAs custody is unreadable.");
      });
      return stored ? (await load()).management.managementId : undefined;
    },
    expectedOwnerId: async () => {
      const stored = await fs.lstat(storageFile).then(() => true).catch(error => {
        if (error?.code === "ENOENT") return false;
        throw new Error("ActAs custody is unreadable.");
      });
      return stored ? (await load()).management.ownerId : undefined;
    },
    importConnection: async connection => {
      const operation = queue.then(async () => {
        if (closing) throw new Error("ActAs custody is closing.");
        let previous: Custody | undefined;
        const stored = await fs.lstat(storageFile).then(() => true).catch(error => {
          if (error?.code === "ENOENT") return false;
          throw new Error("ActAs custody is unreadable.");
        });
        if (stored) previous = await load();
        const custodyOwner = infrastructureSeat(previous?.custodyOwner, vaultSeat);
        const custody: Custody = {
          ...(previous ?? { version: 1, connectionNames: {}, runners: {} }),
          management: { apiUrl: connection.apiUrl, ownerId: connection.ownerId,
            managementId: connection.managementId, token: connection.token, label: "ActAs management",
            ...(connection.expiresAt === undefined ? {} : { expiresAt: connection.expiresAt }) },
          ...(custodyOwner === undefined ? {} : { custodyOwner }),
        };
        // Never transfer one workspace's custody to another workspace.
        if (previous?.management.ownerId && previous.management.ownerId !== connection.ownerId)
          throw new Error("ActAs workspace differs from existing custody.");
        await atomicWrite(path.join(storageDir, "connect-pending.json"), JSON.stringify({
          state: "import-started", managementId: connection.managementId,
          fingerprint: createHash("sha256").update(connection.token).digest("hex"),
        }));
        await save(custody);
      });
      queue = operation.catch(() => {});
      await operation;
    },
  });
  setActAsOneClickHost(oneClick);
  async function removeExpiredCopy(file: string, expectedExpiry: number): Promise<boolean> {
    try {
      const directory = path.dirname(file);
      const dirStat = await fs.lstat(directory);
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink() ||
        (process.getuid && dirStat.uid !== process.getuid()) || await fs.realpath(directory) !== directory)
        return false;
      const stat = await fs.lstat(file);
      if (stat.isSymbolicLink()) {
        await fs.unlink(file);
        return true;
      }
      if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid()) || stat.size > 64 * 1024) return false;
      const raw: unknown = JSON.parse(await fs.readFile(file, "utf8"));
      if (!object(raw) || raw.expiresAt !== expectedExpiry || expectedExpiry > Date.now()) return false;
      await fs.unlink(file);
      return true;
    } catch (error) {
      if (object(error) && error.code === "ENOENT") return true;
      return false;
    }
  }
  function scheduleCopyExpiry(file: string, expiresAt: number, retryDelayMs = 0) {
    const existing = copyTimers.get(file);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      copyTimers.delete(file);
      queue = queue.then(async () => {
        pending = "expire-copy";
        try {
          const custody = await load();
          if (custody.copies?.[file] !== expiresAt) return;
          if (expiresAt > Date.now()) { scheduleCopyExpiry(file, expiresAt); return; }
          if (!await removeExpiredCopy(file, expiresAt)) { scheduleCopyExpiry(file, expiresAt, COPY_EXPIRY_RETRY_MS); return; }
          const copies = { ...custody.copies };
          delete copies[file];
          try { await save({ ...custody, copies }); }
          catch (error) { scheduleCopyExpiry(file, expiresAt, COPY_EXPIRY_RETRY_MS); throw error; }
        } finally { pending = undefined; }
      }).catch(() => {});
    }, retryDelayMs || Math.max(0, expiresAt - Date.now()));
    timer.unref?.();
    copyTimers.set(file, timer);
  }
  async function sweepExpiredCopies(custody: Custody) {
    let changed = false;
    const copies = { ...custody.copies };
    for (const [file, expiresAt] of Object.entries(copies)) {
      if (expiresAt > Date.now()) { scheduleCopyExpiry(file, expiresAt); continue; }
      if (await removeExpiredCopy(file, expiresAt)) { delete copies[file]; changed = true; }
      else scheduleCopyExpiry(file, expiresAt, COPY_EXPIRY_RETRY_MS);
    }
    if (changed) await save({ ...custody, copies });
  }
  // The seat's own capability, and the server's fill-only one for card fields; the seat never holds the second.
  const seatCapability = (threadId: string, purpose: "seat" | "fill" | "run" = "seat") => {
    const signature = createHmac("sha256", capability).update("actas-vault-" + purpose + ":" + threadId).digest("base64url");
    return threadId + "." + signature;
  };
  function authenticatedVaultSeat(authorization: string): { threadId: string; fill: boolean } | undefined {
    if (!authorization.startsWith("Bearer ")) return undefined;
    const value = authorization.slice(7);
    const split = value.lastIndexOf(".");
    if (split <= 0) return undefined;
    const threadId = value.slice(0, split);
    if (!threadKeyValid(threadId)) return undefined;
    // A workflow seat holds no capability of its own: only its live runs act as it, each with a run capability.
    if (workflowSeat(threadId)) return undefined;
    const workflow = liveWorkflowRuns.get(threadId);
    if (isAgentRunId(threadId) && workflow === undefined) return undefined;
    const supplied = Buffer.from(value.slice(split + 1));
    for (const purpose of workflow === undefined ? ["seat", "fill"] as const : ["run", "fill"] as const) {
      const expected = Buffer.from(seatCapability(threadId, purpose).slice(split + 1));
      if (supplied.length === expected.length && timingSafeEqual(supplied, expected))
        return { threadId: workflow ?? threadId, fill: purpose === "fill" };
    }
    return undefined;
  }
  function validateVaultPath(value: unknown): string {
    if (!validVaultPrefix(value) || value.length < 2 || value.endsWith("/"))
      return refuse("Use a canonical absolute ActAs vault path.");
    return value;
  }
  async function actasRequest(custody: Custody, route: string, method = "GET", body?: unknown,
    nativeManagementWrite = false): Promise<unknown> {
    let response: Response;
    try {
      response = nativeManagementWrite
        ? await requestActAsNativeEnrollment({ apiUrl: custody.management.apiUrl, route, token: custody.management.token, body })
        : await fetch(custody.management.apiUrl + "/api/v1" + route, {
        method, redirect: "error", signal: AbortSignal.timeout(30000),
        headers: actAsManagementRequestHeaders(custody.management.apiUrl, custody.management.token, nativeManagementWrite),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      return refuse("ActAs could not be reached. Check the configured API and try again.");
    }
    if (!response.ok) {
      // Return only the ActAs code to the phone after the user adds a secret.
      if (route === "/vault/new") {
        let parsed: unknown;
        try { parsed = JSON.parse(await response.text()); } catch { parsed = undefined; }
        const code = safeActasReasonCode(actasRefusalCode(parsed));
        return refuse("ActAs refused it (HTTP " + response.status + (code ? ", " + code : "") + ").");
      }
      const sent = object(body) ? body.value : undefined;
      const sentValues = typeof sent === "string" ? [sent]
        : object(sent) ? Object.values(sent).filter((v): v is string => typeof v === "string") : [];
      return refuse(actasRefusalMessage(response.status, await response.text().catch(() => ""), sentValues));
    }
    let result: unknown;
    try { result = await response.json(); } catch { return refuse("ActAs returned an invalid response."); }
    return responseData(result);
  }
  const readPolicy = (custody: Custody) => custody.management.ownerId
    ? actasRequest(custody, "/agent-access/policy?ownerId=" + encodeURIComponent(custody.management.ownerId))
    : refuse(olderManagementRecordMessage);
  const selectedCustodySeat = (custody: Custody | undefined) =>
    infrastructureSeat(custody?.custodyOwner, vaultSeat);
  function infrastructureSeatId(): string {
    return selectedCustodySeat(current) ?? refuse("Set a company vault seat or name an ActAs custody owner.");
  }
  /** Act as one seat with that seat's own bearer; a stale credential is dropped and reissued once. */
  async function seatRequest(seatId: string, method: "GET" | "POST" | "DELETE", route: string, body?: unknown): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const bearer = await seatBearerFor(seatId);
      let response: Response;
      try {
        response = await requestActAsNativeSeat({ apiUrl: bearer.apiUrl, route, method, token: bearer.token,
          ...(body === undefined ? {} : { body }),
          seat: { seatId, installationId: current?.agentAccess?.installationId } });
      } catch {
        throw new ActAsSeatRequestFailure(undefined, undefined, true);
      }
      const value = await response.json().catch(() => undefined);
      if (response.ok) return value;
      const code = actasRefusalCode(value);
      if (attempt === 0 && response.status === 401 && code === "agent_credential_unavailable") {
        const latest = current ?? await load();
        if (latest.seatBearers?.[seatId]?.token === bearer.token) {
          const seatBearers = { ...latest.seatBearers };
          delete seatBearers[seatId];
          await save({ ...latest, seatBearers }, true);
        }
        continue;
      }
      throw new ActAsSeatRequestFailure(response.status, code);
    }
  }
  async function appendStartupLine(detail: string) {
    console.warn("[Turnless] " + detail);
    await fs.appendFile(path.join(storageDir, "startup.log"), `[Turnless] ${detail}\n`, { mode: 0o600 }).catch(() => {});
  }
  function renewRoster(custody: Custody, roster: { activeThreadIds: unknown; nativeRosterProofDigest: unknown }) {
    return keepActAsRosterAlive({
      ...(custody.custodyOwner === undefined ? {} : { custodyOwner: custody.custodyOwner }),
      ...(custody.management.ownerId === undefined ? {} : { managementOwnerId: custody.management.ownerId }),
      ...(custody.agentAccess === undefined ? {} : { currentState: custody.agentAccess }),
      activeThreadIds: roster.activeThreadIds, nativeRosterProofDigest: roster.nativeRosterProofDigest,
      now: Date.now(),
      request: (target, requestBody, nativeManagementWrite) =>
        actasRequest(custody, target, "PUT", requestBody, nativeManagementWrite),
      save: (agentAccess) => save({ ...(current ?? custody), agentAccess }) });
  }
  /** Renew a lapsed or nearly lapsed ActAs roster once, shared by concurrent first calls. Best effort. */
  async function renewLapsedRoster(custody: Custody) {
    const expiresAt = Date.parse(custody.agentAccess?.actAsRosterExpiresAt ?? "");
    if (Number.isFinite(expiresAt) && expiresAt - Date.now() > 60_000) return;
    // Before the keepalive's first send, re-assert the roster ActAs last accepted; the keepalive corrects any change.
    const roster = latestNativeRoster ?? (custody.agentAccess &&
      { activeThreadIds: custody.agentAccess.activeSeatIds, nativeRosterProofDigest: custody.agentAccess.nativeRosterProofDigest });
    if (!roster) return;
    rosterRenewal ??= renewRoster(custody, roster).catch(() => undefined).finally(() => { rosterRenewal = undefined; });
    await rosterRenewal;
  }
  /** One timestamped line per seat each time its failing step or reason changes; reasons are status codes, never values. */
  async function noteSeatBearerFailure(seatId: string, error: unknown) {
    const detail = error instanceof SeatBearerStepFailure ? `${error.step} (${error.reason})` : "issue";
    if (seatBearerFailures.get(seatId) === detail) return;
    seatBearerFailures.set(seatId, detail);
    await appendStartupLine(`${new Date().toISOString()} seat bearer ${seatId} failed at ${detail}`);
  }
  /** The seat's stored bearer, or a newly issued one when it is missing or inside the rotate lead. Fails closed. */
  async function seatBearerFor(seatId: string): Promise<ActAsStoredSeatBearer> {
    const custody = current ?? await load();
    const stored = custody.seatBearers?.[seatId];
    if (stored && (seatBearerRotationDelayMs(stored, Date.now()) ?? 1) > 0) return stored;
    await renewLapsedRoster(custody);
    try { return await issueOnce(seatId); }
    catch (error) {
      if (!(error instanceof SeatBearerStepFailure)) throw error;
      // The same one line per seat and step that rotation writes.
      await noteSeatBearerFailure(seatId, error);
      return refuse(error.message.replace(/^seat bearer failed at /, "ActAs seat access unavailable at ") + ".");
    }
  }
  /** One issue in flight per seat, so concurrent callers share it. */
  function issueOnce(seatId: string, bindingId?: string): Promise<ActAsStoredSeatBearer> {
    const running = seatBearerIssues.get(seatId);
    if (running) return running;
    const issue = issueSeatBearer(seatId, bindingId).then(bearer => {
      seatBearerRetryAt.delete(seatId);
      seatBearerFailures.delete(seatId);
      scheduleSeatBearerRotation();
      return bearer;
    }).finally(() => seatBearerIssues.delete(seatId));
    seatBearerIssues.set(seatId, issue);
    return issue;
  }
  /** Issue one seat's bearer with the management connection; only metadata leaves custody. */
  async function issueSeatBearer(seatId: string, bindingId?: string): Promise<ActAsStoredSeatBearer> {
    if (!threadKeyValid(seatId)) return refuse("Use a valid seat id.");
    const custody = current ?? await load();
    const ownerId = custody.management.ownerId;
    if (!ownerId) return refuse("ActAs management custody needs a workspace owner before issuing a seat bearer.");
    await requireEncryption(devBuild, local);
    const { apiUrl, token } = custody.management;
    const http = async (response: Response) => ({ status: response.status, value: await response.json().catch(() => undefined) });
    const store = async (update: (bearers: Record<string, ActAsStoredSeatBearer>, pending: Record<string, ActAsPendingSeatBearerIssue>) => void) => {
      const latest = current ?? custody;
      const seatBearers = { ...latest.seatBearers };
      const pendingSeatBearerIssues = { ...latest.pendingSeatBearerIssues };
      update(seatBearers, pendingSeatBearerIssues);
      await save({ ...latest, seatBearers, pendingSeatBearerIssues }, true);
    };
    return issueActAsSeatBearer({
      now: () => Date.now(),
      randomKey: () => randomBytes(48).toString("base64url"),
      apiUrl, ownerId, seatId,
      managementExpiresAt: custody.management.expiresAt,
      rosterRevision: custody.agentAccess?.rosterRevision,
      current: custody.seatBearers?.[seatId],
      pending: custody.pendingSeatBearerIssues?.[seatId],
      readPolicy: () => readPolicy(custody),
      postCredential: async (id, request) => http(await requestActAsNativeCredential({ apiUrl, token, method: "POST",
        route: "/agent-access/bindings/" + encodeURIComponent(id) + "/credential", body: { schemaVersion: 1, ...request } })),
      revokeCredential: async credentialId => http(await requestActAsNativeCredential({ apiUrl, token, method: "DELETE",
        route: "/agent-access/credentials/" + encodeURIComponent(credentialId) })),
      persistPending: pending => store((_, issues) => { if (pending) issues[seatId] = pending; else delete issues[seatId]; }),
      verifySelf: async candidate => {
        const response = await requestActAsNativeSeat({ apiUrl: candidate.apiUrl, route: "/agent-access/self", method: "GET",
          token: candidate.token, seat: { seatId, installationId: custody.agentAccess?.installationId } });
        if (!response.ok) throw new Error("self check refused");
        const value: unknown = await response.json();
        validateActAsSeatBearerSelf(value, { ownerId, seatId: candidate.seatId });
        if (!object(value) || !object(value.data) || value.data.bindingId !== candidate.bindingId) throw new Error("binding differs");
      },
      persistBearer: candidate => store((bearers, issues) => { bearers[seatId] = candidate; delete issues[seatId]; }),
    }, bindingId === undefined ? {} : { bindingId });
  }
  /** One timer for the earliest due bearer; failed seats wait SeatBearerRetryMs. */
  function scheduleSeatBearerRotation() {
    if (seatBearerTimer) clearTimeout(seatBearerTimer);
    seatBearerTimer = undefined;
    const now = Date.now();
    const due = Object.entries(current?.seatBearers ?? {}).flatMap(([seatId, bearer]) => {
      const delay = seatBearerRotationDelayMs(bearer, now);
      return delay === undefined ? [] : [Math.max(delay, (seatBearerRetryAt.get(seatId) ?? now) - now)];
    });
    if (!due.length || closing) return;
    seatBearerTimer = setTimeout(() => {
      seatBearerTimer = undefined;
      const run = queue.then(async () => {
        if (closing) return;
        if (!await rotateDueSeatBearers()) return;
        try { await reconcileRunnerCopies(current ?? await load()); }
        catch (error) { const detail = runnerReconcileDetail(error); if (detail) await appendStartupLine(detail); }
      });
      queue = run.catch(() => {});
    }, Math.min(...due, 2 ** 31 - 1));
    seatBearerTimer.unref();
  }
  /** Revoke-then-issue each due bearer; a failure logs one seat-and-step line and retries later. True when Infra's rotated. */
  async function rotateDueSeatBearers(): Promise<boolean> {
    let infrastructureRotated = false;
    const now = Date.now();
    for (const [seatId, bearer] of Object.entries((current ?? await load()).seatBearers ?? {})) {
      if (seatBearerRotationDelayMs(bearer, now) !== 0 || (seatBearerRetryAt.get(seatId) ?? 0) > now) continue;
      try {
        await issueOnce(seatId);
        infrastructureRotated ||= seatId === selectedCustodySeat(current);
      } catch (error) {
        seatBearerRetryAt.set(seatId, now + SeatBearerRetryMs);
        await noteSeatBearerFailure(seatId, error);
      }
    }
    scheduleSeatBearerRotation();
    return infrastructureRotated;
  }
  async function revokeRunnerClient(custody: Custody, clientId: string) {
    try { await actasRequest(custody, "/clients/" + encodeURIComponent(clientId), "DELETE"); } catch { /* short expiry remains the backstop */ }
  }
  async function revokeRunnerJob(custody: Custody, jobId: string, credentialId: string): Promise<Custody> {
    const existing = custody.pendingRunnerRevocations ?? [];
    const pending = existing.some(item => item.credentialId === credentialId)
      ? existing : [...existing, { jobId, credentialId }];
    const queued: Custody = { ...custody, pendingRunnerRevocations: pending };
    await save(queued);
    try {
      const response = await seatRequest(infrastructureSeatId(), "DELETE", "/agent-access/jobs/" + encodeURIComponent(credentialId));
      const data = object(response) && object(response.data) ? response.data : undefined;
      if (!data || data.schemaVersion !== 1 || data.credentialId !== credentialId || data.revoked !== true) return queued;
      const cleaned: Custody = { ...queued,
        pendingRunnerRevocations: pending.filter(item => item.credentialId !== credentialId) };
      if (!cleaned.pendingRunnerRevocations?.length) delete cleaned.pendingRunnerRevocations;
      await save(cleaned);
      return current ?? cleaned;
    } catch { return queued; }
  }
  async function retryPendingRunnerRevocations(custody: Custody): Promise<Custody> {
    let next = custody;
    for (const item of custody.pendingRunnerRevocations ?? [])
      next = await revokeRunnerJob(next, item.jobId, item.credentialId);
    return next;
  }
  async function reconcileUncertainRunnerJob(pending: PendingRunnerJob): Promise<boolean> {
    try {
      const response = await seatRequest(infrastructureSeatId(), "POST", "/agent-access/jobs/reconcile", {
        schemaVersion: 1, clientId: pending.request.clientId, jobId: pending.request.jobId,
      });
      const data = object(response) && object(response.data) ? response.data : undefined;
      if (!data || data.schemaVersion !== 1 || data.clientId !== pending.request.clientId ||
          data.jobId !== pending.request.jobId || data.confirmedAbsent !== true || data.matchingActiveJobs !== 0 ||
          (data.state !== "revoked" && data.state !== "absent")) return false;
      return true;
    } catch { return false; }
  }
  async function clearPendingRunnerJob(custody: Custody, name: string): Promise<Custody> {
    const pendingRunnerJobs = { ...(custody.pendingRunnerJobs ?? {}) };
    delete pendingRunnerJobs[name];
    const updated: Custody = { ...custody, pendingRunnerJobs };
    if (!Object.keys(pendingRunnerJobs).length) delete updated.pendingRunnerJobs;
    await save(updated);
    return current ?? updated;
  }
  async function removeRunnerFile(file: string): Promise<boolean> {
    try {
      const directory = path.dirname(file);
      const dirStat = await fs.lstat(directory);
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || (process.getuid && dirStat.uid !== process.getuid()) ||
        await fs.realpath(directory) !== directory) return false;
      const stat = await fs.lstat(file);
      if (stat.isSymbolicLink()) { await fs.unlink(file); return true; }
      if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) return false;
      await fs.unlink(file);
      return true;
    } catch (error) {
      return object(error) && error.code === "ENOENT";
    }
  }
  async function ensureRunnerDirectory(directory: string) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid()) ||
      (stat.mode & 0o777) !== 0o700 || await fs.realpath(directory) !== directory)
      return refuse("The runner directory must be a private, non-symlink directory owned by this account.");
  }
  function scheduleRunnerRefresh(name: string, config: RunnerGrant, copy: RunnerCopy) {
    const previous = runnerTimers.get(name);
    if (previous) clearTimeout(previous);
    const timer = scheduleRunnerRefreshAtExpiry({
      expiresAt: copy.expiresAt, ...(copy.issuedAt === undefined ? {} : { issuedAt: copy.issuedAt }),
      now: Date.now(), configuredMinutes: config.minutes,
      schedule: (delay, run) => {
        const scheduled = setTimeout(run, delay);
        scheduled.unref?.();
        return scheduled;
      },
      refresh: async () => {
        runnerTimers.delete(name);
        if (closing) return;
        const refresh = queue.then(async () => {
          const custody = await load();
          const latest = custody.runners[name];
          if (!latest || latest.path !== config.path || latest.connection !== config.connection) return;
          const currentCopy = custody.runnerCopies?.[name];
          if (!currentCopy || currentCopy.expiresAt !== copy.expiresAt) return;
          try { await mintRunnerCopy(custody, name, latest, currentCopy); }
          catch (error) {
            if (isTemporaryActAsSeatFailure(error) && currentCopy.expiresAt > Date.now()) {
              scheduleRunnerRetry(name, latest, currentCopy);
              return;
            }
            throw error;
          }
        });
        queue = refresh.catch(() => {});
        await refresh;
      },
      failClosed: async () => {
        runnerTimers.delete(name);
        const cleanup = queue.then(async () => {
          const custody = current ?? await load();
          const latest = custody.runners[name];
          const activeCopy = custody.runnerCopies?.[name];
          if (latest?.path === config.path && latest.connection === config.connection &&
              activeCopy?.expiresAt === copy.expiresAt)
            await failClosedRunnerCopy(custody, name, activeCopy);
        });
        queue = cleanup.catch(() => {});
        await cleanup;
      },
    }) as ReturnType<typeof setTimeout>;
    runnerTimers.set(name, timer);
  }
  function scheduleRunnerRetry(name: string, config: RunnerGrant, copy: RunnerCopy) {
    const existing = runnerTimers.get(name);
    if (existing) clearTimeout(existing);
    const attempt = runnerRetryAttempts.get(name) ?? 0;
    const delay = runnerRetryDelayMs(attempt, copy.expiresAt, Date.now());
    runnerRetryAttempts.set(name, attempt + 1);
    const timer = setTimeout(() => {
      runnerTimers.delete(name);
      if (closing) return;
      const refresh = queue.then(async () => {
        const custody = await load();
        const latest = custody.runners[name];
        const activeCopy = custody.runnerCopies?.[name];
        if (!latest || latest.path !== config.path || latest.connection !== config.connection ||
            activeCopy?.expiresAt !== copy.expiresAt) return;
        if (Date.now() >= copy.expiresAt) {
          await failClosedRunnerCopy(custody, name, activeCopy);
          return;
        }
        try { await mintRunnerCopy(custody, name, latest, activeCopy); }
        catch (error) {
          if (isTemporaryActAsSeatFailure(error) && activeCopy.expiresAt > Date.now()) {
            scheduleRunnerRetry(name, latest, activeCopy);
            return;
          }
          await failClosedRunnerCopy(custody, name, activeCopy);
        }
      });
      queue = refresh.catch(() => {});
      void refresh.catch(() => {});
    }, delay);
    timer.unref?.();
    runnerTimers.set(name, timer);
  }
  async function mintRunnerCopy(custody: Custody, name: string, config: RunnerGrant, previous?: RunnerCopy): Promise<RunnerCopy> {
    const progress: { step: RunnerStep } = { step: "connection check" };
    try { return await mintRunnerCopyStep(custody, name, config, previous, progress); }
    catch (error) {
      if (error instanceof RunnerStepFailure) throw error;
      throw new RunnerStepFailure(name, progress.step, runnerFailureReason(error, runnerFixedSentence));
    }
  }
  async function mintRunnerCopyStep(custody: Custody, name: string, config: RunnerGrant, previous: RunnerCopy | undefined,
    progress: { step: RunnerStep }): Promise<RunnerCopy> {
    const clientId = custody.connectionNames[config.connection];
    if (!clientId) return refuse("Runner " + name + " refers to an unknown ActAs connection name.");
    if (previous && previous.path !== config.path) {
      await failClosedRunnerCopy(custody, name, previous);
      custody = current ?? await load();
      previous = undefined;
    }
    const directory = path.dirname(config.path);
    await ensureRunnerDirectory(directory);
    const existing = await fs.lstat(config.path).catch(error => {
      if (object(error) && error.code === "ENOENT") return undefined;
      throw error;
    });
    if (existing?.isSymbolicLink()) return refuse("The runner copy path must not be a symlink.");
    if (existing && (!existing.isFile() ||
      (process.getuid && existing.uid !== process.getuid()) || (existing.mode & 0o777) !== 0o600))
      return refuse("The runner copy path is already occupied by an untracked file.");
    if (!runnerCopyPathCanBeReplaced(Boolean(existing), previous, config.path))
      return refuse("The runner copy path is already occupied by an untracked file.");
    let pending = custody.pendingRunnerJobs?.[name];
    if (pending && (pending.connection !== config.connection || pending.path !== config.path)) {
      if (!await reconcileUncertainRunnerJob(pending)) {
        if (previous && previous.expiresAt > Date.now()) {
          scheduleRunnerRetry(name, config, previous);
          return previous;
        }
        return refuse("An earlier ActAs runner issue is unresolved; do not create another job.");
      }
      custody = await clearPendingRunnerJob(custody, name);
      pending = undefined;
    }
    const clients = await actasRequest(custody, "/clients");
    if (!Array.isArray(clients)) return refuse("ActAs returned an invalid runner connection list.");
    const template = activeRunnerConnectionClient(clients, clientId);
    if (!template || !(typeof template.identityId === "string" || template.identityId === null))
      return refuse("ActAs denied this runner because its parent connection is revoked or unavailable.");
    if (!(typeof template.identityId === "string" || template.identityId === null) ||
        !(typeof template.productId === "string" || template.productId === null) ||
        !Array.isArray(template.scopes) || !template.scopes.every(scope => typeof scope === "string") ||
        !Array.isArray(template.resourceIds) || !template.resourceIds.every(id => typeof id === "string"))
      return refuse("ActAs source-client metadata is missing the exact job actions or resources.");
    let request: ReturnType<typeof buildActAsConnectionJobRequest> | undefined;
    if (pending) {
      if (Date.now() - pending.createdAt > 120_000) {
        if (!await reconcileUncertainRunnerJob(pending)) {
          if (previous && previous.expiresAt > Date.now()) {
            scheduleRunnerRetry(name, config, previous);
            return previous;
          }
          return refuse("An earlier ActAs runner issue is unresolved; wait for its expiry or reconcile it.");
        }
        custody = await clearPendingRunnerJob(custody, name);
        pending = undefined;
      } else request = pending.request;
    }
    if (!pending) {
      const selfResponse = await seatRequest(infrastructureSeatId(), "GET", "/agent-access/self");
      const self = object(selfResponse) && object(selfResponse.data) ? selfResponse.data : undefined;
      if (!self || !Number.isSafeInteger(self.policyRevision) || Number(self.policyRevision) < 0)
        return refuse("ActAs did not return the current seat policy revision.");
      const now = Date.now();
      const requestedExpiry = now + config.minutes * 60_000;
      const parentExpiry = typeof template.expiresAt === "number" ? template.expiresAt
        : typeof template.expiresAt === "string" ? Date.parse(template.expiresAt) : undefined;
      if (template.expiresAt !== undefined && (!Number.isFinite(parentExpiry) || parentExpiry! <= now))
        return refuse("The current source connection has no usable expiry ceiling.");
      const expiresAt = Math.min(requestedExpiry, parentExpiry ?? requestedExpiry);
      // Request the seat rule's effective ceiling for this connection. ActAs refuses anything wider, and the
      // source client's own scopes and resources can be wider than the rule.
      const ceiling = runnerJobCeiling(self, template, clientId);
      if (!ceiling) return refuse("ActAs denied this runner because its connection is not permitted by current policy.");
      request = buildActAsConnectionJobRequest({ clientId,
        jobId: "runner-" + name + "-" + randomBytes(16).toString("hex"),
        policyRevision: self.policyRevision, actions: ceiling.actions, resourceIds: ceiling.resourceIds,
        // This runner has no target website origin; null is the exact source-only request shape.
        origin: null, expiresAt, idempotencyKey: randomBytes(32).toString("base64url"), now });
      pending = { connection: config.connection, path: config.path, createdAt: now, request };
      const pendingRunnerJobs = { ...(custody.pendingRunnerJobs ?? {}), [name]: pending };
      await save({ ...custody, pendingRunnerJobs });
      custody = current ?? { ...custody, pendingRunnerJobs };
    }
    if (!request) return refuse("The ActAs runner job request could not be prepared safely.");
    progress.step = "job issue";
    let issued: unknown;
    try {
      issued = await seatRequest(infrastructureSeatId(), "POST", "/agent-access/jobs", request);
    } catch (error) {
      const failure = error instanceof ActAsSeatRequestFailure ? error : undefined;
      if (failure?.code === "agent_connection_denied") {
        custody = await clearPendingRunnerJob(custody, name);
        if (previous) await failClosedRunnerCopy(custody, name, previous);
        return refuse("ActAs denied this runner because its connection is not permitted by current policy.");
      }
      if (!failure?.transport && failure?.status !== undefined && failure.status < 500 && failure.status !== 429) {
        custody = await clearPendingRunnerJob(custody, name);
      } else if (previous && previous.expiresAt > Date.now()) {
        scheduleRunnerRetry(name, config, previous);
        return previous;
      } else if (pending && await reconcileUncertainRunnerJob(pending)) {
        custody = await clearPendingRunnerJob(custody, name);
      }
      if (previous) await failClosedRunnerCopy(custody, name, previous);
      throw error;
    }
    const issuingSeatBearer = (current ?? custody).seatBearers?.[infrastructureSeatId()];
    if (!issuingSeatBearer) return refuse("The custody seat's ActAs seat bearer is unavailable for runner delivery.");
    let credential: ActAsConnectionJobCredential;
    try {
      credential = parseActAsConnectionJobCredential({ value: issued, apiUrl: issuingSeatBearer.apiUrl,
        ownerId: issuingSeatBearer.ownerId, seatId: issuingSeatBearer.seatId, identityId: template.identityId,
        productId: template.productId, request, now: Date.now() });
    } catch { if (previous) await failClosedRunnerCopy(custody, name, previous);
      throw new Error("ActAs returned an invalid scoped runner credential; the pending issue is retained for reconciliation."); }
    const body = JSON.stringify({ version: 2, ...credential }, null, 2) + "\n";
    progress.step = "write";
    try { await atomicWrite(config.path, body); }
    catch {
      const pendingRunnerRevocations = [...(custody.pendingRunnerRevocations ?? []),
        { jobId: credential.jobId, credentialId: credential.credentialId }];
      await save({ ...custody, pendingRunnerRevocations });
      custody = current ?? { ...custody, pendingRunnerRevocations };
      await retryPendingRunnerRevocations(custody);
      if (previous) await failClosedRunnerCopy(custody, name, previous);
      throw new Error("Could not safely write the ActAs runner credential; cleanup is queued.");
    }
    const copy: RunnerCopy = { path: config.path, connection: config.connection,
      issuedAt: credential.issuedAt, expiresAt: credential.expiresAt, jobId: credential.jobId, credentialId: credential.credentialId,
      seatBearerHash: createHash("sha256").update(issuingSeatBearer.token).digest("hex"),
      tokenHash: createHash("sha256").update(credential.credential).digest("hex") };
    runnerRetryAttempts.delete(name);
    const runnerCopies = { ...custody.runnerCopies, [name]: copy };
    const pendingRunnerJobs = { ...(custody.pendingRunnerJobs ?? {}) };
    delete pendingRunnerJobs[name];
    const pendingRunnerRevocations = previous?.credentialId
      ? [...(custody.pendingRunnerRevocations ?? []), { jobId: previous.jobId!, credentialId: previous.credentialId }]
      : custody.pendingRunnerRevocations ?? [];
    const updated: Custody = { ...custody, runnerCopies,
      ...(Object.keys(pendingRunnerJobs).length ? { pendingRunnerJobs } : {}), pendingRunnerRevocations };
    if (!Object.keys(pendingRunnerJobs).length) delete updated.pendingRunnerJobs;
    if (!pendingRunnerRevocations.length) delete updated.pendingRunnerRevocations;
    await save(updated);
    custody = current ?? updated;
    progress.step = "revoke";
    if (previous?.clientId) await revokeRunnerClient(custody, previous.clientId);
    if (previous?.credentialId && previous.jobId !== credential.jobId)
      custody = await revokeRunnerJob(custody, previous.jobId!, previous.credentialId);
    await retryPendingRunnerRevocations(custody);
    scheduleRunnerRefresh(name, config, copy);
    return copy;
  }
  async function failClosedRunnerCopy(custody: Custody, name: string, copy: RunnerCopy): Promise<void> {
    const retryTimer = runnerTimers.get(name);
    if (retryTimer) clearTimeout(retryTimer);
    runnerTimers.delete(name);
    runnerRetryAttempts.delete(name);
    if (!await removeRunnerFile(copy.path))
      throw new Error("Could not remove the expired ActAs runner credential; refusing continued use.");
    const runnerCopies = { ...(custody.runnerCopies ?? {}) };
    delete runnerCopies[name];
    let pendingRunnerRevocations = custody.pendingRunnerRevocations ?? [];
    if (copy.jobId && copy.credentialId) {
      pendingRunnerRevocations = [...pendingRunnerRevocations,
        { jobId: copy.jobId, credentialId: copy.credentialId }]
        .filter((item, index, all) => all.findIndex(other => other.credentialId === item.credentialId) === index);
    }
    custody = { ...custody, runnerCopies,
      ...(pendingRunnerRevocations.length ? { pendingRunnerRevocations } : {}) };
    if (!pendingRunnerRevocations.length) delete custody.pendingRunnerRevocations;
    await save(custody);
    custody = current ?? custody;
    if (copy.jobId && copy.credentialId) await retryPendingRunnerRevocations(custody);
    else if (copy.clientId) await revokeRunnerClient(custody, copy.clientId);
  }
  async function reconcileRunnerCopies(custody: Custody) {
    let next: Custody = custody;
    const runnerCopies = await reconcileRunnerCopyMap({
      runners: custody.runners,
      copies: custody.runnerCopies ?? {},
      isCurrent: async (_name, config, previous) => {
        if (previous.path !== config.path || previous.connection !== config.connection || previous.expiresAt <= Date.now()) return false;
        try {
          const stat = await fs.lstat(previous.path);
          const body: unknown = stat.isFile() && !stat.isSymbolicLink() && (!process.getuid || stat.uid === process.getuid()) &&
            (stat.mode & 0o777) === 0o600 && stat.size <= 64 * 1024
            ? JSON.parse(await fs.readFile(previous.path, "utf8")) : undefined;
          const bearer = (current ?? next).seatBearers?.[infrastructureSeatId()];
          if (!(object(body) && body.version === 2 && body.apiUrl === bearer?.apiUrl &&
            body.jobId === previous.jobId && body.credentialId === previous.credentialId &&
            previous.seatBearerHash === createHash("sha256").update(bearer?.token ?? "").digest("hex") &&
            body.expiresAt === previous.expiresAt && typeof body.credential === "string" &&
            createHash("sha256").update(body.credential).digest("hex") === previous.tokenHash)) return false;
          const clientId = next.connectionNames[config.connection];
          if (!clientId) return false;
          let clients: unknown;
          try { clients = await actasRequest(next, "/clients"); } catch { return false; }
          return Array.isArray(clients) && activeRunnerConnectionClient(clients, clientId) !== undefined;
        } catch { return false; }
      },
      keep: (name, config, copy) => scheduleRunnerRefresh(name, config, copy),
      removeAndRevoke: async (name, copy) => {
        try { await removeAndRevokeRunnerCopy(name, copy); }
        catch (error) { throw new RunnerStepFailure(name, "revoke", runnerFailureReason(error, runnerFixedSentence)); }
      },
      write: async (name, config, previous) => {
        try {
          const copy = await mintRunnerCopy(next, name, config, previous);
          next = current ?? next;
          return copy;
        } catch (error) {
          if (previous) {
            try { await failClosedRunnerCopy(current ?? next, name, previous); }
            catch (cleanup) { throw new RunnerStepFailure(name, "revoke", runnerFailureReason(cleanup, runnerFixedSentence)); }
          }
          throw error;
        }
      },
    });
    async function removeAndRevokeRunnerCopy(name: string, copy: RunnerCopy) {
      const timer = runnerTimers.get(name);
      if (timer) clearTimeout(timer);
      runnerTimers.delete(name);
      if (!await removeRunnerFile(copy.path))
        throw new Error("Could not remove the expired ActAs runner credential; refusing continued use.");
      if (copy.jobId && copy.credentialId) next = await revokeRunnerJob(next, copy.jobId, copy.credentialId);
      else if (copy.clientId) await revokeRunnerClient(next, copy.clientId);
    }
    next = { ...next, runnerCopies };
    if (JSON.stringify(next.runnerCopies ?? {}) !== JSON.stringify(custody.runnerCopies ?? {})) await save(next);
  }
  async function chromeSecretConfig(input: Record<string, unknown>): Promise<Omit<ChromeSecretLease, "threadId" | "expiresAt">> {
    if (process.platform !== "darwin" || typeof input.siteId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(input.siteId) ||
        (input.kind !== "email" && input.kind !== "password" && input.kind !== "code") || typeof input.observedOrigin !== "string")
      return hostVaultFailure("request_shape", "Use a configured site, vault field and exact HTTPS origin for private Chrome input.");
    let raw: unknown;
    try { raw = await readDocument(path.join(stateDir, "computer-use.json")); }
    catch {
      await logPrivateChromeDiagnostic(stateDir, "create", "site_config_unavailable");
      return hostVaultFailure("upstream_unavailable", "Private Chrome site configuration is unavailable.", "site_config_unavailable");
    }
    const runsOn = chromeSiteRunsOn(raw, input.siteId);
    if (runsOn === "throwaway" || runsOn === "turnless-browser") {
      const code = runsOn === "throwaway" ? "site_runs_on_throwaway" : "site_runs_on_turnless_browser";
      await logPrivateChromeDiagnostic(stateDir, "create", code);
      return hostVaultFailure("host_grant", code === "site_runs_on_throwaway" ? throwawaySiteRefusal : agentBrowserSiteRefusal, code);
    }
    const policy = resolveChromeSecretPolicy({ rawConfig: raw, siteId: input.siteId, kind: input.kind, observedOrigin: input.observedOrigin });
    if (!policy) return hostVaultFailure("request_shape", "The configured site, origin or vault field is invalid.");
    // ActAs decides the seat's read when the handle is typed.
    try { await load(); }
    catch {
      await logPrivateChromeDiagnostic(stateDir, "create", "actas_custody_unavailable");
      return hostVaultFailure("upstream_unavailable", "ActAs custody is unavailable for private Chrome input.", "actas_custody_unavailable");
    }
    await configuredAgentProfile("create");
    return policy;
  }
  /**
   * The agent profile's directory and the avatar label its windows show, resolved for each step;
   * a refusal is logged and nothing opens or types.
   */
  async function configuredAgentProfile(operation: PrivateChromeOperation): Promise<{ directory: string; avatarLabel: string }> {
    let resolved: AgentProfileResolution;
    try { resolved = await resolveAgentProfileDirectory(os.homedir(), process.platform, stateDir); }
    catch { resolved = { refusal: "chrome_profile_unavailable" }; }
    if ("refusal" in resolved) {
      await logPrivateChromeDiagnostic(stateDir, operation, resolved.refusal);
      return hostVaultFailure("upstream_unavailable", "No single Chrome profile matching the agent browser settings with a readable folder was found.", resolved.refusal);
    }
    return { directory: resolved.directory, avatarLabel: resolved.avatarLabel ?? resolved.name };
  }
  async function executeChromePrivateInput(threadId: string, input: unknown): Promise<unknown> {
    if (!object(input) || typeof input.operation !== "string")
      return hostVaultFailure("request_shape", "Use a supported private Chrome input request.");
    if (input.operation === "chrome-desktop-window") {
      if (process.platform !== "darwin" || Object.keys(input).some(key => key !== "operation"))
        return hostVaultFailure("request_shape", "Use the confirmed agent profile window.");
      const number = confirmedChromeWindows.get(threadId);
      if (number === undefined) return { windowId: null };
      const { avatarLabel } = await configuredAgentProfile("window-open");
      const current = await countChromeProfileWindows({ helperPath: chromePrivateInputHelper, profileName: avatarLabel });
      if (!current.windowNumbers.includes(number)) {
        confirmedChromeWindows.delete(threadId);
        return { windowId: null };
      }
      return { windowId: `w-${number}` };
    }
    if (input.operation === "chrome-window-open") {
      // Refuse a cold or unconfirmed profile before launching: starting it may restore old windows.
      if (process.platform !== "darwin" || Object.keys(input).some(key => !["operation", "siteId"].includes(key)) ||
          typeof input.siteId !== "string")
        return hostVaultFailure("request_shape", "Opening a private Chrome window needs a configured site.");
      let raw: unknown;
      try { raw = await readDocument(path.join(stateDir, "computer-use.json")); }
      catch { return hostVaultFailure("upstream_unavailable", "Private Chrome site configuration is unavailable.", "site_config_unavailable"); }
      const runsOn = chromeSiteRunsOn(raw, input.siteId);
      if (runsOn === "throwaway" || runsOn === "turnless-browser") {
        const code = runsOn === "throwaway" ? "site_runs_on_throwaway" : "site_runs_on_turnless_browser";
        await logPrivateChromeDiagnostic(stateDir, "window-open", code);
        return hostVaultFailure("host_grant", code === "site_runs_on_throwaway" ? throwawaySiteRefusal : agentBrowserSiteRefusal, code);
      }
      const startUrl = resolveChromeSiteStartUrl(raw, input.siteId);
      if (!startUrl) return hostVaultFailure("request_shape", "The configured site or its start page is invalid.");
      const { directory, avatarLabel } = await configuredAgentProfile("window-open");
      // Chrome takes --profile-directory on trust, so the host counts the profile's avatar windows and each
      // one's tabs before and after: only one existing agent profile window gaining exactly one tab, with no
      // window added anywhere in Chrome, proves the page landed there. Nothing unchanged, no new window and
      // no count the helper can't take confirms anything.
      const count = () => countChromeProfileWindows({ helperPath: chromePrivateInputHelper, profileName: avatarLabel })
        .catch(async (error: unknown) => {
          await logPrivateChromeDiagnostic(stateDir, "window-open",
            error instanceof ChromePrivateInputFailure ? error.reasonCode : "host_internal_error");
          return undefined;
        });
      const before = await count();
      if (!before || before.count < 1) {
        confirmedChromeWindows.delete(threadId);
        await logPrivateChromeDiagnostic(stateDir, "window-open", "chrome_profile_window_unconfirmed");
        return hostVaultFailure("upstream_unavailable", "No open Chrome window for the agent profile could be confirmed.", "chrome_profile_window_unconfirmed");
      }
      const tabsBefore = new Map(before.windowNumbers.map((number, index) => [number, before.tabCounts[index] ?? null]));
      if (![...tabsBefore.values()].some(tabs => tabs !== null)) {
        await logPrivateChromeDiagnostic(stateDir, "window-open", "chrome_tab_count_unavailable");
        return hostVaultFailure("upstream_unavailable", "The agent profile window's tabs could not be counted.", "chrome_tab_count_unavailable");
      }
      const openAs = "tab";
      let opened: boolean;
      try { opened = await openAgentProfileWindow(process.platform, directory, startUrl, openAs); } catch { opened = false; }
      if (!opened) {
        await logPrivateChromeDiagnostic(stateDir, "window-open", "chrome_profile_unavailable");
        return hostVaultFailure("upstream_unavailable", "Chrome could not open a window for the agent profile.", "chrome_profile_unavailable");
      }
      // The one existing window that gained exactly one tab while every other window and Chrome's window
      // total stayed the same; anything else names no window.
      const landedIn = (next: ChromeProfileWindowCount): number | undefined => {
        if (next.windows !== before.windows || next.count !== before.count ||
            next.windowNumbers.some(number => !tabsBefore.has(number))) return undefined;
        const gained = next.windowNumbers.filter((number, index) => {
          const was = tabsBefore.get(number), now = next.tabCounts[index];
          return was !== null && was !== undefined && now !== null && now !== undefined && now === was + 1;
        });
        const unchanged = next.windowNumbers.every((number, index) =>
          gained.includes(number) || tabsBefore.get(number) === next.tabCounts[index]);
        return gained.length === 1 && unchanged ? gained[0] : undefined;
      };
      // Poll until a tab lands or Chrome shows something it shouldn't: a new window, or an agent profile
      // window changing beyond one tab. A poll can briefly see the second Chrome process and refuse;
      // it proves nothing either way, so keep waiting.
      let confirmedNumber: number | undefined;
      let after: Awaited<ReturnType<typeof count>>;
      for (let attempt = 0; attempt < chromeWindowConfirmAttempts; attempt++) {
        await new Promise(resolve => setTimeout(resolve, chromeWindowConfirmIntervalMs));
        const next = await count();
        if (next === undefined) continue;
        after = next;
        confirmedNumber = landedIn(next);
        if (confirmedNumber !== undefined || next.windows > before.windows || next.count !== before.count) break;
      }
      const profileConfirmed = confirmedNumber !== undefined;
      if (!profileConfirmed) await logPrivateChromeDiagnostic(stateDir, "window-open", "chrome_tab_unconfirmed");
      // Remember the exact window the tab landed in, so this seat's next private type goes only there.
      // An open that confirms nothing keeps the seat's earlier window while it is still showing.
      if (confirmedNumber !== undefined) confirmedChromeWindows.set(threadId, confirmedNumber);
      else {
        const kept = confirmedChromeWindows.get(threadId);
        if (kept !== undefined && !(after ?? before).windowNumbers.includes(kept)) confirmedChromeWindows.delete(threadId);
      }
      // What the matcher saw, so a seat can tell a wrong folder from a wrong match: the new window's
      // avatar names the profile it opened in. Nothing else from the toolbar or page is returned.
      return { opened: true, openedAs: openAs, profileConfirmed, profileCheck: {
        avatarWindowsBefore: before?.count ?? null, avatarWindowsAfter: after?.count ?? null,
        chromeWindowsBefore: before?.windows ?? null, chromeWindowsAfter: after?.windows ?? null,
        newWindowKind: after?.frontKind ?? null, newWindowAvatar: after?.frontAvatar ?? null,
        windowRemembered: confirmedNumber !== undefined,
      } };
    }
    if (input.operation === "chrome-secret-create") {
      if (Object.keys(input).some(key => !["operation", "siteId", "kind", "observedOrigin"].includes(key)) ||
          !Object.hasOwn(input, "siteId") || !Object.hasOwn(input, "kind") || !Object.hasOwn(input, "observedOrigin"))
        return hostVaultFailure("request_shape", "Private Chrome input needs a site, field and exact origin.");
      const config = await chromeSecretConfig(input);
      const now = Date.now();
      for (const [handle, lease] of chromeSecretLeases) if (lease.expiresAt <= now) chromeSecretLeases.delete(handle);
      const handle = randomBytes(32).toString("base64url");
      const expiresAt = now + 90_000;
      chromeSecretLeases.set(handle, { ...config, threadId, expiresAt });
      return { handle, expiresAt: new Date(expiresAt).toISOString(), kind: config.kind };
    }
    if (input.operation === "chrome-key-arm" || input.operation === "chrome-key-capture")
      return chromeKeyCapture(threadId, input);
    if (input.operation !== "chrome-secret-type" || Object.keys(input).some(key => !["operation", "handle", "holds"].includes(key)) ||
        typeof input.handle !== "string" || !/^[A-Za-z0-9_-]{40,64}$/.test(input.handle))
      return hostVaultFailure("request_shape", "Use one opaque handle for private Chrome input.");
    const lease = chromeSecretLeases.get(input.handle);
    if (!lease || lease.expiresAt <= Date.now())
      return hostVaultFailure("request_shape", "The private Chrome input handle is missing, expired or already used.");
    if (lease.threadId !== threadId)
      return hostVaultFailure("host_grant", "This seat does not own the private Chrome input handle.", "private_handle_wrong_seat");
    requireChromeRunTarget(input.holds, lease.siteId, lease.path);
    const { avatarLabel } = await configuredAgentProfile("type");
    // Admission refusals leave the owner's handle intact. Once the helper starts,
    // consume it before any value can be read; an uncertain type is never retried.
    chromeSecretLeases.delete(input.handle);
    try {
      const typed = await typeChromePrivateValue({
        helperPath: chromePrivateInputHelper,
        profileName: avatarLabel,
        allowedOrigin: lease.origin,
        windowNumber: confirmedChromeWindows.get(threadId),
        readValue: async () => {
          const revealed = await executeVault(threadId, { operation: "read", path: lease.path,
            action: "reveal", ...(lease.field ? { field: lease.field } : {}) });
          if (!object(revealed) || typeof revealed.value !== "string")
            return hostVaultFailure("upstream_rejected", "ActAs did not return the configured private field.");
          return revealed.value;
        },
      });
      // Whether Chrome's page switch was used and turned back off is logged; the seat sees only that it typed.
      if (typed.pageSwitch) await appendCustodyLog(stateDir, privateChromePageSwitchLine(typed.pageSwitch));
      return { typed: true };
    } catch (error) {
      if (error instanceof ChromePrivateInputFailure && error.pageSwitch)
        await appendCustodyLog(stateDir, privateChromePageSwitchLine(error.pageSwitch));
      const privateInputFailure = privateChromeInputFailureReason(error);
      const reasonCode = privateInputFailure ? privateInputFailure.reasonCode
        : error instanceof HostVaultFailure ? safeHostVaultReasonCode(error.reasonCode) ?? "host_internal_error"
          : "host_internal_error";
      await logPrivateChromeDiagnostic(stateDir, "type", reasonCode as PrivateChromeDiagnosticCode,
        error instanceof ChromePrivateInputFailure ? error.originCheck ?? error.windowCheck : undefined);
      if (privateInputFailure)
        return hostVaultFailure(privateInputFailure.reasonCategory, "Private Chrome input helper refused the request.", privateInputFailure.reasonCode);
      throw error;
    }
  }
  /**
   * Arms capture for a tab in the agent browser. It checks the page origin and requires a visible
   * agent browser window, and keeps fingerprints of the keys that page already shows. Capture runs the same checks, takes
   * the one key shown since, and writes it to the seat's named vault path with the seat's own bearer. The key is
   * read only inside the helper and this broker; it is never returned, logged or kept after the write.
   */
  async function chromeKeyCapture(threadId: string, input: Record<string, unknown>): Promise<unknown> {
    const arming = input.operation === "chrome-key-arm";
    const operation: PrivateChromeOperation = arming ? "key-arm" : "key-capture";
    if (process.platform !== "darwin" || typeof input.observedOrigin !== "string" ||
        Object.keys(input).some(key => !(arming ? ["operation", "siteId", "observedOrigin", "path"] : ["operation", "observedOrigin", "holds"]).includes(key)) ||
        (arming && typeof input.siteId !== "string"))
      return hostVaultFailure("request_shape", arming ? "Arming key capture needs a configured site, the exact HTTPS origin and a vault path."
        : "Key capture needs the exact HTTPS origin it was armed on.");
    let vaultPath = "";
    if (arming) {
      try { vaultPath = validateVaultPath(input.path); }
      catch { return hostVaultFailure("request_shape", "Use a canonical absolute ActAs vault path."); }
      // A key capture never fills a payment card.
      if (/(?:^|\/)payments(?:\/|$)/i.test(vaultPath) || /payment-card/i.test(vaultPath))
        return hostVaultFailure("request_shape", "Use a canonical absolute ActAs vault path.");
    }
    const armed = arming ? undefined : chromeKeyCaptures.get(threadId);
    if (!arming && (!armed || armed.expiresAt <= Date.now()))
      return hostVaultFailure("request_shape", "Use a key capture that was armed for this seat before the key was shown.");
    if (armed) requireChromeRunTarget(input.holds, armed.siteId, armed.path);
    const siteId = armed?.siteId ?? input.siteId as string;
    let raw: unknown;
    try { raw = await readDocument(path.join(stateDir, "computer-use.json")); }
    catch {
      await logPrivateChromeDiagnostic(stateDir, operation, "site_config_unavailable");
      return hostVaultFailure("upstream_unavailable", "Private Chrome site configuration is unavailable.", "site_config_unavailable");
    }
    const runsOn = chromeSiteRunsOn(raw, siteId);
    if (runsOn === "throwaway" || runsOn === "turnless-browser") {
      const code = runsOn === "throwaway" ? "site_runs_on_throwaway" : "site_runs_on_turnless_browser";
      await logPrivateChromeDiagnostic(stateDir, operation, code);
      return hostVaultFailure("host_grant", code === "site_runs_on_throwaway" ? throwawaySiteRefusal : agentBrowserSiteRefusal, code);
    }
    const origin = resolveChromeSiteOrigin(raw, siteId, input.observedOrigin);
    if (!origin || (armed && origin !== armed.origin))
      return hostVaultFailure("request_shape", "The configured site or origin is invalid.");
    const { avatarLabel } = await configuredAgentProfile(operation);
    // One arming per seat: a new arm replaces the old. A refused capture keeps it, so the seat can focus the key's
    // box and try again; once a key is read it is used up, whatever the vault write does.
    if (arming) chromeKeyCaptures.delete(threadId);
    const target = { helperPath: chromePrivateInputHelper, profileName: avatarLabel, allowedOrigin: origin,
      windowNumber: confirmedChromeWindows.get(threadId) };
    let step: { readonly baseline?: readonly string[]; readonly key?: string; readonly pageSwitch?: ChromePageSwitch };
    try {
      step = armed ? await captureChromePageKey({ ...target, baseline: armed.baseline }) : await chromePageKeyBaseline(target);
    } catch (error) {
      if (error instanceof ChromePrivateInputFailure && error.pageSwitch)
        await appendCustodyLog(stateDir, privateChromePageSwitchLine(error.pageSwitch, operation));
      const failure = privateChromeInputFailureReason(error);
      await logPrivateChromeDiagnostic(stateDir, operation, failure?.reasonCode ?? "host_internal_error",
        error instanceof ChromePrivateInputFailure ? error.originCheck ?? error.windowCheck ?? error.keyCheck : undefined);
      if (failure) return hostVaultFailure(failure.reasonCategory, "Private Chrome input helper refused the request.", failure.reasonCode);
      throw error;
    }
    if (step.pageSwitch) await appendCustodyLog(stateDir, privateChromePageSwitchLine(step.pageSwitch, operation));
    if (armed) chromeKeyCaptures.delete(threadId);
    if (!armed) {
      const expiresAt = Date.now() + 600_000;
      chromeKeyCaptures.set(threadId, { siteId, origin, path: vaultPath, baseline: step.baseline ?? [], expiresAt });
      return { armed: true, expiresAt: new Date(expiresAt).toISOString() };
    }
    try {
      await executeVault(threadId, { operation: "write", path: armed.path, kind: "secret", value: step.key });
    } catch (error) {
      await logPrivateChromeDiagnostic(stateDir, operation, "vault_unclassified_error");
      if (error instanceof HostVaultFailure)
        return hostVaultFailure(error.reasonCategory, "ActAs refused the vault write, so the key was not stored.", error.reasonCode);
      throw new Error("The key was read but could not be stored.");
    }
    return { stored: true, path: armed.path };
  }
  async function executeVault(threadId: string, input: unknown, fill = false): Promise<unknown> {
    // Card fields go only to the server's fill, which puts one into one focused field; the fill capability does nothing else.
    if (fill !== (object(input) && input.operation === "card-field"))
      return hostVaultFailure("request_shape", fill ? "Use the fill capability only for card-field." : "Use browser_secret_fill for card fields.");
    if (object(input) && (input.operation === "chrome-secret-create" || input.operation === "chrome-secret-type" || input.operation === "chrome-window-open" || input.operation === "chrome-desktop-window" ||
        input.operation === "chrome-key-arm" || input.operation === "chrome-key-capture"))
      return executeChromePrivateInput(threadId, input);
    if (!object(input) || (input.operation !== "list" && (input.operation === "vault-new-wait" || !isSeatVaultOperation(input.operation))))
      return hostVaultFailure("request_shape", "Use read, list, write, delete, move, session-get, session-put or use-check for the ActAs vault route.");
    let hostRead: ReturnType<typeof decodeHostVaultReadRequest> | undefined;
    if (input.operation === "read") {
      try { hostRead = decodeHostVaultReadRequest(input); }
      catch (error) { return hostVaultFailure("request_shape", error instanceof Error ? error.message : "Use a supported ActAs vault read."); }
    }
    const required = input.operation === "list" ? ["operation", "prefix"]
      : input.operation === "read" || input.operation === "delete" || input.operation === "session-get" ? ["operation", "path"]
      : input.operation === "move" ? ["operation", "from", "to"]
      : input.operation === "session-put" ? ["operation", "path", "expectedRevision", "value"]
      : input.operation === "card-field" ? ["operation", "path", "field"]
      : input.operation === "use-check" ? ["operation", "path", "action"] : ["operation", "path", "value"];
    const optional = input.operation === "read" ? ["action", "field"]
      : input.operation === "write" ? ["kind", "merge"]
      : input.operation === "use-check" ? ["field"] : [];
    if (Object.keys(input).some(key => !required.includes(key) && !optional.includes(key)) || required.some(key => !Object.hasOwn(input, key)))
      return hostVaultFailure("request_shape", "The ActAs vault request has unknown or missing fields.");
    const ownerId = (await load()).management.ownerId;
    if (!ownerId) return hostVaultFailure("host_grant", olderManagementRecordMessage);
    // The caller seat's own bearer: ActAs alone decides what this seat may read, list, write, delete or move.
    const vault = async (route: string, method: "GET" | "POST", body?: unknown, read = false): Promise<unknown> => {
      let value: unknown;
      try {
        // Reads and listings are safe to repeat: one network failure, 429 or ActAs 5xx gets a single retry.
        try { value = await seatRequest(threadId, method, route, body); }
        catch (error) {
          if (!(read || method === "GET") || !isTemporaryActAsSeatFailure(error)) throw error;
          await new Promise(resolve => setTimeout(resolve, 1000));
          value = await seatRequest(threadId, method, route, body);
        }
      } catch (error) {
        if (error instanceof CustodyRefusal) return hostVaultFailure("host_grant", error.message, "seat_bearer_unavailable");
        if (!(error instanceof ActAsSeatRequestFailure) || error.transport || error.status === undefined)
          return hostVaultFailure("upstream_unavailable", "ActAs could not be reached. Check the configured API and try again.", "actas_unreachable");
        const { status, code } = error;
        // use-check also names ActAs's per-action refusals: a private account secret, an ungranted session.
        if (status === 403 && (code === "seat_vault_denied" || code === "scope_denied" ||
          (input.operation === "use-check" && (code === "account_secret_private" || code === "session_grant_denied"))))
          return hostVaultFailure("host_grant", "ActAs refused this vault request (" + code + ").", code);
        return hostVaultFailure(read ? hostVaultReadFailureReason(status, code) : status >= 500 ? "upstream_unavailable" : "upstream_rejected",
          "ActAs vault request was refused" + (code ? " (" + code + ")." : "."),
          status >= 500 ? "actas_server_error" : read && input.operation !== "session-get" ? undefined :
            input.operation === "session-get" && (code?.length ?? 0) > 31 ? undefined : safeActasReasonCode(code));
      }
      try { return responseData(value); }
      catch { return hostVaultFailure("upstream_unavailable", "ActAs returned an invalid response."); }
    };
    if (input.operation === "list") {
      const prefix = input.prefix;
      if (!validVaultPrefix(prefix)) return refuse("Use a canonical absolute ActAs vault path prefix.");
      const entries = await vault("/vault/entries?" + new URLSearchParams({ ownerId,
        path: prefix.length > 1 ? prefix.replace(/\/$/, "") : prefix }).toString(), "GET");
      if (!Array.isArray(entries)) return refuse("ActAs returned an invalid vault listing.");
      return { paths: entries.flatMap(entry => object(entry) && typeof entry.path === "string" ? [entry.path] : []) };
    }
    if (input.operation === "move") {
      const from = validateVaultPath(input.from);
      const to = validateVaultPath(input.to);
      if (from === to) return refuse("ActAs vault move source and destination must be different paths.");
      await vault(seatVaultPostRoutes.move, "POST", { schemaVersion: 1, ownerId, productId: null, source: from, destination: to,
        idempotencyKey: randomBytes(32).toString("base64url") });
      return { moved: true, from, to };
    }
    let vaultPath: string;
    try { vaultPath = validateVaultPath(input.path); }
    catch { return hostVaultFailure("request_shape", "Use a canonical absolute ActAs vault path."); }
    if (input.operation === "use-check") {
      // Asks ActAs whether this seat may use the item, without reading any value.
      if (vaultPath.length > 512 || typeof input.action !== "string" || !["reveal", "totp:code", "session:use"].includes(input.action))
        return hostVaultFailure("request_shape", "Use use-check with a vault path of at most 512 characters and action reveal, totp:code or session:use.");
      // A field asks what a reveal of that one field would answer; only reveal takes one.
      if (input.field !== undefined && (input.action !== "reveal" || typeof input.field !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(input.field)))
        return hostVaultFailure("request_shape", "Use use-check's field only with action reveal, as one field name.");
      const checked = await vault(seatVaultPostRoutes["use-check"], "POST", { ownerId, productId: null, path: vaultPath, action: input.action,
        ...(input.field === undefined ? {} : { field: input.field }) });
      if (!object(checked) || checked.allowed !== true) return hostVaultFailure("upstream_unavailable", "ActAs returned an invalid response.");
      return { allowed: true, path: vaultPath };
    }
    if (input.operation === "card-field") {
      if (typeof input.field !== "string" || !CARD_FILL_FIELDS.has(input.field))
        return hostVaultFailure("request_shape", "Use a card field: number, expiryMonth, expiryYear, cvc or cardholder.");
      return cardFieldResult(await vault(seatVaultPostRoutes["card-field"], "POST", { ownerId, productId: null, path: vaultPath, action: "card:field", field: input.field }, true), input.field);
    }
    if (input.operation === "read") {
      const readRequest = buildVaultReadRequest({ ownerId, path: vaultPath, action: input.action, field: input.field });
      return vaultReadResult(await vault(seatVaultPostRoutes.read, "POST", readRequest, true), readRequest.action, readRequest.field);
    }
    if (input.operation === "session-get" || input.operation === "session-put") {
      if (!sessionLoginPath(vaultPath)) return hostVaultFailure("request_shape", "Use the account's <folder>/session or <folder>/session-<suffix> vault path.");
      if (input.operation === "session-get")
        return vaultSessionResult(await vault(seatVaultPostRoutes["session-get"], "POST", { ownerId, productId: null, path: vaultPath }, true));
      let putRequest: ReturnType<typeof buildVaultSessionPutRequest>;
      try { putRequest = buildVaultSessionPutRequest({ ownerId, path: vaultPath, expectedRevision: input.expectedRevision, value: input.value }); }
      catch (error) { return hostVaultFailure("request_shape", error instanceof Error ? error.message : "Use a supported ActAs session write."); }
      const saved = await vault(seatVaultPostRoutes["session-put"], "POST", putRequest);
      if (!object(saved) || typeof saved.revision !== "number" || !Number.isSafeInteger(saved.revision))
        return hostVaultFailure("upstream_unavailable", "ActAs returned an invalid response.");
      return { saved: true, path: vaultPath, revision: saved.revision };
    }
    if (input.operation === "delete") {
      await vault(seatVaultPostRoutes.delete, "POST", buildVaultDeleteRequest({ ownerId, path: vaultPath }));
      return { deleted: true, path: vaultPath };
    }
    await vault(seatVaultPostRoutes.write, "POST", buildVaultSetRequest({ ownerId, path: vaultPath,
      kind: input.kind, value: input.value, merge: input.merge }));
    return { saved: true, path: vaultPath };
  }
  async function execute(input: Record<string, unknown>) {
    if (input.operation === "vault-availability") {
      // Check the account record without decrypting it or asking for system approval.
      if (current !== undefined) return { connected: true };
      const stored = await fs.lstat(storageFile).then(stat => stat.isFile()).catch(error => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
      return { connected: stored };
    }
    if (input.operation === "status") {
      if (input.administrator !== true) return refuse("ActAs custody status requires a company administrator.");
      const stored = await fs.lstat(storageFile).then(s => s.isFile() && !s.isSymbolicLink()).catch(() => false);
      return { stored, loaded: current !== undefined, pending: pending ?? null,
        ...(current ? { label: current.management.label, fingerprint: createHash("sha256").update(current.management.token).digest("hex").slice(0, 20) } : {}),
        ...(current ? { custodyOwner: current.custodyOwner ?? null } : {}),
        ...(current ? { seatBearers: Object.entries(current.seatBearers ?? {}).map(([seatId, bearer]) => ({ seatId,
          fingerprint: createHash("sha256").update(bearer.token).digest("hex").slice(0, 20),
          expiresAt: bearer.expiresAt === undefined ? null : new Date(bearer.expiresAt).toISOString() })) } : {}),
      };
    }
    if (input.operation === "agent-access-roster-keepalive") {
      if (Object.keys(input).some(key => !["operation", "activeThreadIds", "nativeRosterProofDigest"].includes(key)))
        return refuse("Use the host ActAs roster keepalive request.");
      // Background refresh of loaded custody only: never decrypts, so never asks for Keychain access.
      latestNativeRoster = { activeThreadIds: input.activeThreadIds, nativeRosterProofDigest: input.nativeRosterProofDigest };
      const custody = current;
      if (!custody) return { refreshed: false, reason: "not-loaded" };
      return renewRoster(custody, latestNativeRoster);
    }
    if (input.operation === "workflow-runs") {
      const runs = input.runs;
      if (Object.keys(input).some(key => !["operation", "runs"].includes(key)) || !object(runs) ||
        Object.keys(runs).length > 500 ||
        Object.entries(runs).some(([run, seat]) => !isAgentRunId(run) || typeof seat !== "string" || !isWorkflowSeatId(seat)))
        return refuse("Use the host workflow runs request.");
      const next = new Map(Object.entries(runs as Record<string, string>));
      for (const seat of next.values()) knownWorkflowSeats.add(seat);
      const ended = [...liveWorkflowRuns.keys()].filter(run => next.get(run) !== liveWorkflowRuns.get(run));
      liveWorkflowRuns = next;
      // A run that ended loses its copies now, not at their expiry.
      let revoked = 0;
      for (const run of ended) {
        const copies = workflowRunCopies.get(run) ?? [];
        workflowRunCopies.delete(run);
        for (const copy of copies) {
          await fs.unlink(copy.file).catch(() => {});
          if (!current) continue;
          try { await actasRequest(current, "/clients/" + encodeURIComponent(copy.clientId), "DELETE"); revoked++; }
          catch { /* its short expiry remains the fallback */ }
        }
      }
      return { live: next.size, revoked };
    }
    if (input.operation === "vault-new-wait") {
      if (Object.keys(input).some(key => !["operation", "cursor"].includes(key)) ||
        (input.cursor !== undefined && (!Number.isSafeInteger(input.cursor) || Number(input.cursor) < 0)))
        return refuse("Use the host ActAs new-key wait request.");
      // Like the keepalive: loaded custody only, so it never asks for Keychain access.
      const custody = current;
      if (!custody?.management.ownerId) return { waited: false, reason: "not-loaded" };
      const seatId = selectedCustodySeat(custody);
      if (!seatId) return { waited: false, reason: "unavailable" };
      let value: unknown;
      try {
        value = responseData(await seatRequest(seatId, "POST", seatVaultPostRoutes["vault-new-wait"], {
          ownerId: custody.management.ownerId, ...(input.cursor === undefined ? {} : { cursor: input.cursor }), timeoutMs: 55_000 }));
      } catch (error) {
        const status = error instanceof ActAsSeatRequestFailure ? error.status : undefined;
        return { waited: false, reason: status === 403 ? "denied" : "unavailable", ...(status === undefined ? {} : { status }) };
      }
      if (!object(value) || (value.status !== "matched" && value.status !== "pending") ||
        !Number.isSafeInteger(value.cursor) || !Array.isArray(value.events))
        return { waited: false, reason: "unavailable" };
      // Only path, note and time leave custody; an event never carries a value.
      const events = value.events.flatMap(event => object(event) && event.type === "vault.new" &&
        typeof event.path === "string" && typeof event.occurredAt === "string"
        ? [{ path: event.path, ...(typeof event.note === "string" && event.note ? { note: event.note } : {}), occurredAt: event.occurredAt }] : []);
      // The seat that waited (the custody seat) is the one to wake.
      return { waited: true, status: value.status, cursor: value.cursor, events, seatId };
    }
    if (input.operation === "infrastructure-seat") {
      if (Object.keys(input).some(key => key !== "operation")) return refuse("Use the host ActAs custody seat request.");
      // Like the keepalive: loaded custody only, so it never asks for Keychain access. Only a thread ID leaves custody.
      return { seatId: current ? selectedCustodySeat(current) ?? null : null };
    }
    if (input.operation === "secrets-add") {
      if (Object.keys(input).some(key => !["operation", "value", "note"].includes(key)) ||
        typeof input.value !== "string" || input.value.length === 0 || input.value.length > ACTAS_NEW_SECRET_MAX_CHARS ||
        input.value.includes("\0") || (input.note !== undefined && (typeof input.note !== "string" ||
        input.note.length > ACTAS_NEW_SECRET_NOTE_MAX || /[\x00-\x08\x0b-\x1f\x7f]/.test(input.note))))
        return refuse("Use the host ActAs add-secret request.");
      // The user adds the secret as the management principal. Use loaded custody to avoid a Keychain prompt.
      const custody = current;
      if (!custody?.management.ownerId) return { saved: false, reason: "not-loaded" };
      const note = typeof input.note === "string" ? input.note.trim() : "";
      // ActAs refuses this route with any browser header (Origin, Sec-Fetch-*), so it goes over native HTTPS.
      const value = responseData(await actasRequest(custody, "/vault/new", "POST",
        { ownerId: custody.management.ownerId, value: input.value, ...(note ? { note } : {}) }, true));
      // Only the path leaves custody; the value never comes back.
      if (!object(value) || typeof value.path !== "string" || !value.path.startsWith("/new/"))
        return refuse("ActAs returned an invalid response.");
      return { saved: true, path: value.path };
    }
    if (input.operation === "extension") {
      const keys = input.call === "manifest" ? ["operation", "call", "extension"]
        : input.call === "screen" ? ["operation", "call", "extension", "screen", "params"]
        : ["operation", "call", "extension", "action", "input"];
      if (Object.keys(input).some(key => !keys.includes(key)) || input.extension !== "actas" ||
        input.call === "screen" && (typeof input.screen !== "string" || !extensionId.test(input.screen) ||
          input.params !== undefined && !extensionStrings(input.params, 200)) ||
        input.call === "action" && (typeof input.action !== "string" || !extensionId.test(input.action) ||
          !extensionStrings(input.input, ACTAS_NEW_SECRET_MAX_CHARS)) ||
        input.call !== "manifest" && input.call !== "screen" && input.call !== "action")
        return refuse("Use the host ActAs extension request.");
      // The user's screens run as the management principal. Use loaded custody to avoid a Keychain prompt.
      const custody = current;
      if (!custody?.management.ownerId) return { ok: false, reason: "not-loaded" };
      let response: Response;
      try {
        response = await requestActAsNativeExtension(input.call === "manifest"
          ? { apiUrl: custody.management.apiUrl, route: "/turnless/extension", method: "GET", token: custody.management.token }
          : { apiUrl: custody.management.apiUrl, route: input.call === "screen" ? "/turnless/screen" : "/turnless/action", method: "POST", token: custody.management.token,
            body: input.call === "screen"
              ? { screen: input.screen, ...(input.params === undefined ? {} : { params: input.params }) }
              : { action: input.action, input: input.input } });
      } catch {
        return { ok: false, reason: "unreachable" };
      }
      let data: unknown;
      try { data = JSON.parse(await response.text()); } catch { data = undefined; }
      // The reply passes through for the phone to validate; a refusal keeps ActAs's {error:{code, message}}.
      if (!response.ok) {
        const error = object(data) && object(data.error) ? data.error : {};
        return { ok: false, status: response.status,
          code: typeof error.code === "string" ? safeActasReasonCode(error.code) ?? null : null,
          message: extensionErrorMessage(error.message) };
      }
      if (data === undefined) return { ok: false, status: response.status, reason: "invalid" };
      return { ok: true, status: response.status, data };
    }
    if (input.operation === "management-call") {
      const custody = await load();
      if (input.threadId !== custody.custodyOwner)
        return refuse("ActAs management calls require the named custody owner.");
      const method = input.method;
      const resource = input.resource;
      const action = input.action;
      const accessEnrollmentAction = resource === "agent-access" && method === "PUT" &&
        (input.id === undefined || typeof input.id === "string") &&
        input.query === undefined && isActAsAccessEnrollmentBody({ action: action as ActAsManagementAction | undefined,
          ...(typeof input.id === "string" ? { id: input.id } : {}), body: input.body });
      // The caller is the named custody owner.
      if (resource === "agent-access" && method === "PUT" && !accessEnrollmentAction)
        return refuse("Use the validated custody-owner-only ActAs enrollment route.");
      // The same custody-owner gate: DELETE one binding or credential by id, no body, no query.
      const accessRevocationAction = isActAsAccessRevocation({ resource, method, action, id: input.id,
        body: input.body, query: input.query });
      if (resource === "agent-access" && method === "DELETE" && !accessRevocationAction)
        return refuse("Use the validated custody-owner-only ActAs revocation route.");
      if (resource === "vault-grants") {
        const grantRoute = actasVaultGrantsRoute({ method, id: input.id, action, query: input.query, body: input.body });
        if (!grantRoute) return refuse("vault-grants supports GET with query {ownerId}, POST with body {ownerId, productId, path, principalKind: identity or client, principalId, action or actions, folder?}, and DELETE with a grant id.");
        const granted = await actasRequest(custody, grantRoute, method as string, method === "POST" ? input.body : undefined);
        return { data: safeVaultGrants(granted) };
      }
      if (resource === "vault-entries" || (resource === "identities" && action === "accounts")) {
        const read = buildActAsInventoryReadPath({ resource, method, id: input.id, action, query: input.query, body: input.body });
        if (!read) return refuse(resource === "vault-entries"
          ? "vault-entries supports only GET with query {ownerId, productId?}."
          : "identities accounts supports only GET with an identity id and optional query {status: active, pending, closed or detected}.");
        const listed = await actasRequest(custody, read.route);
        // Rebuilt here so only allowlisted metadata crosses IPC; values never leave this process.
        const projected = read.kind === "vault-entries" ? safeVaultEntryMetadata(listed, read.productId) : safeIdentityAccounts(listed);
        if (!projected) return refuse(read.kind === "vault-entries" ? "ActAs returned an invalid vault entry listing."
          : "ActAs returned an invalid account registry listing.");
        return { data: projected };
      }
      // Attach one resource to one identity; the only management call that takes a resourceId.
      if (action === "resources" || input.resourceId !== undefined) {
        if (!(action === "resources" && resource === "identities" && method === "POST" &&
            typeof input.id === "string" && /^agt_[a-f0-9-]{36}$/.test(input.id) &&
            typeof input.resourceId === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(input.resourceId) &&
            input.body === undefined && input.query === undefined))
          return refuse("resources supports only POST identities with an agt_ identity id, a resourceId and no body.");
        const attached = await actasRequest(custody, "/identities/" + encodeURIComponent(input.id) + "/resources/" +
          encodeURIComponent(input.resourceId), "POST", {});
        const receipt = object(attached) ? attached : {};
        return { data: {
          ...(typeof receipt.identityId === "string" ? { identityId: receipt.identityId } : {}),
          ...(typeof receipt.resourceId === "string" ? { resourceId: receipt.resourceId } : {}) } };
      }
      const identityEmailAction = (action === "email" || action === "revoke") && resource === "identities" &&
        method === "POST" && typeof input.id === "string";
      const domainVerifyAction = action === "verify" && resource === "domains" && method === "POST" &&
        typeof input.id === "string" && isDomainVerifyBody(input.body);
      const identitySendingAction = action === "sending" && resource === "identities" &&
        typeof input.id === "string" && (method === "GET" ? input.body === undefined
          : method === "PATCH" && isIdentitySendingBody(input.body));
      const accessReadAction = resource === "agent-access" && method === "GET" && input.id === undefined &&
        input.body === undefined && object(input.query) && isActAsAccessReadQuery(
          action as ActAsManagementAction | undefined, input.query as ActAsManagementQuery);
      const issueClientWithVault = resource === "clients" && method === "POST" && object(input.body) &&
        Object.hasOwn(input.body, "vaultPath");
      const hasVaultPath = object(input.body) && Object.hasOwn(input.body, "vaultPath");
      if (!(method === "GET" || method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE") ||
        (method === "PUT" && !accessEnrollmentAction) ||
        !["identities", "clients", "domains", "handoffs", "agent-access"].includes(String(resource)) ||
        (action !== undefined && !identityEmailAction && !domainVerifyAction && !identitySendingAction && !accessReadAction && !accessEnrollmentAction && !accessRevocationAction) ||
        (input.query !== undefined && method !== "GET") ||
        (identitySendingAction && input.query !== undefined) ||
        (hasVaultPath && !issueClientWithVault) ||
        ((method === "POST" || method === "PUT" || method === "PATCH") && !identityEmailAction && !domainVerifyAction &&
          (!object(input.body) || JSON.stringify(input.body).length > (action === "policy" ? 256 : 16) * 1024)))
        return refuse("Use a supported ActAs management resource and method.");
      const route = identityEmailAction || identitySendingAction
        ? actasManagementRoute({ resource, method, id: input.id, action })
        : buildActAsCustodyManagementPath({
          resource: resource as "identities" | "clients" | "domains" | "handoffs" | "agent-access",
          method: method as "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
          ...(input.id === undefined ? {} : { id: input.id as string }),
          ...(typeof action === "string" ? { action: action as ActAsManagementAction } : {}),
          ...(input.query === undefined ? {} : { query: input.query as ActAsManagementQuery }),
          ...(input.body === undefined ? {} : { body: input.body }),
          domainVerifyAction,
          accessReadAction,
          accessEnrollmentAction,
          accessRevocationAction,
        });
      if (!route) return refuse("Use a supported ActAs management resource and method.");
      if (accessRevocationAction) {
        return executeActAsAccessRevocation({ action, id: input.id, body: input.body, query: input.query,
          threadId: input.threadId as string,
          ...(custody.custodyOwner === undefined ? {} : { custodyOwner: custody.custodyOwner }),
          request: async target => {
            let response: Response;
            try {
              response = await requestActAsNativeCredential({ apiUrl: custody.management.apiUrl, token: custody.management.token,
                method: "DELETE", route: target });
            } catch {
              return refuse("ActAs could not be reached. Check the configured API and try again.");
            }
            if (!response.ok)
              return refuse(actasRefusalMessage(response.status, await response.text().catch(() => ""), []));
            if (response.status === 204 || response.status === 205) return { revoked: true };
            const parsed: unknown = await response.json().catch(() => ({}));
            return responseData(parsed);
          } });
      }
      if (accessEnrollmentAction) {
        return executeActAsAccessEnrollment({ action: action as "roster" | "bindings" | "policy",
          ...(typeof input.id === "string" ? { id: input.id } : {}), body: input.body,
          threadId: input.threadId as string,
          ...(custody.custodyOwner === undefined ? {} : { custodyOwner: custody.custodyOwner }),
          ...(custody.management.ownerId === undefined ? {} : { managementOwnerId: custody.management.ownerId }),
          ...(custody.agentAccess === undefined ? {} : { currentState: custody.agentAccess }),
          activeThreadIds: input.activeThreadIds, nativeRosterProofDigest: input.nativeRosterProofDigest,
          now: Date.now(),
          request: (target, requestBody, nativeManagementWrite) =>
            actasRequest(custody, target, "PUT", requestBody, nativeManagementWrite),
          save: (agentAccess) => save({ ...custody, agentAccess }) });
      }
      let data: unknown;
      if (issueClientWithVault) {
        const receipt = await issueClientIntoVault({
          body: input.body,
          listPath: async (ownerId, vaultPath) => {
            const query = new URLSearchParams({ ownerId, path: vaultPath });
            const entries = await actasRequest(custody, "/vault/entries?" + query.toString());
            if (!Array.isArray(entries)) return refuse("ActAs returned an invalid vault path listing.");
            return entries;
          },
          issue: body => actasRequest(custody, route, method, body),
          store: async (ownerId, vaultPath, token) => {
            await actasRequest(custody, "/vault/set", "POST", buildVaultSetRequest({
              ownerId, path: vaultPath, kind: "secret", value: token,
            }));
          },
          revoke: async id => { await actasRequest(custody, "/clients/" + encodeURIComponent(id), "DELETE"); },
        });
        return { data: receipt };
      }
      const body = identityEmailAction ? {} : method === "GET" || method === "DELETE" ? undefined : input.body;
      data = await actasRequest(custody, route, method, body);
      if (accessReadAction) {
        const safe = safeActAsAccessResult(data);
        if (safe === undefined) return refuse("ActAs returned invalid or sensitive access comparison metadata.");
        return { data: safe };
      }
      const safeFields = new Set(["id", "name", "ownerId", "productId", "identityId", "localPart", "scopes", "resourceIds",
        "createdAt", "updatedAt", "lastUsedAt", "expiresAt", "revokedAt", "kind", "type", "status", "domain", "domains",
        "email", "address", "label", "title", "description", "purpose", "health", "count", "total", "items",
        "canSend", "pausedReason", "today", "dailyCap", "path", "mailbox", "resourceId",
        "ids", "action", "principalKind", "principalId", "principal_kind", "principal_id", "folder",
        "owner_id", "product_id", "created_at", "revoked_at", "revoked", "grantor_name"]);
      const safe = (value: unknown, includeDnsRecords = resource === "domains"): unknown => {
        if (Array.isArray(value)) return value.map(entry => safe(entry, includeDnsRecords));
        // Strings inside arrays too (resourceIds); keys are already filtered.
        if (typeof value === "string") return value.length <= 2000 ? value : undefined;
        if (!object(value)) return typeof value === "number" || typeof value === "boolean" || value === null ? value : undefined;
        const result: Record<string, unknown> = {};
        for (const [key, child] of Object.entries(value)) {
          if (includeDnsRecords && key === "records" && Array.isArray(child)) {
            result.records = child.flatMap(record => {
              if (!object(record)) return [];
              const dnsRecord: Record<string, string | number> = {};
              for (const field of ["type", "name", "value", "priority"] as const) {
                const entry = record[field];
                if (field === "priority" && typeof entry === "number") dnsRecord[field] = entry;
                else if (field !== "priority" && typeof entry === "string" && entry.length <= 2000) dnsRecord[field] = entry;
              }
              return [dnsRecord];
            });
            continue;
          }
          if (!safeFields.has(key)) continue;
          if (key === "scopes" && Array.isArray(child)) {
            result[key] = child.filter((scope): scope is string => typeof scope === "string" && scope.length <= 200);
            continue;
          }
          const sanitized = typeof child === "string" ? (child.length <= 2000 ? child : undefined) : safe(child, includeDnsRecords);
          if (sanitized !== undefined) result[key] = sanitized;
        }
        return result;
      };
      return { data: safe(data) };
    }
    if (input.operation === "human-permissions") {
      const threadIds = Array.isArray(input.activeThreadIds) && input.activeThreadIds.length <= 500 &&
        input.activeThreadIds.every(id => typeof id === "string" && threadKeyValid(id))
        ? [...new Set(input.activeThreadIds as string[])] : refuse("Use active roster thread IDs.");
      const custody = await load();
      // A read-only view of ActAs policy; ActAs, not this list, enforces it.
      const { bindings } = activePolicyBindings(await readPolicy(custody));
      const names = new Map(Object.entries(custody.connectionNames).map(([name, clientId]) => [clientId, name]));
      const vaultPaths = (rules: unknown, actions: string[]) => Array.isArray(rules) ? [...new Set(rules.flatMap(rule =>
        object(rule) && typeof rule.path === "string" && Array.isArray(rule.actions) && rule.actions.some(action => actions.includes(action))
          ? [rule.path] : []))].sort() : [];
      const seats = Object.fromEntries(threadIds.map(threadId => {
        const binding = bindings[threadId];
        const connections = Array.isArray(binding?.connections) ? [...new Set(binding.connections.flatMap(rule =>
          object(rule) && rule.status === "active" && typeof rule.clientId === "string" ? [names.get(rule.clientId) ?? rule.clientId] : []))].sort() : [];
        return [threadId, { connections, vaultRead: vaultPaths(binding?.vault, ["vault.read", "vault.reveal", "vault.list"]),
          vaultWrite: vaultPaths(binding?.vault, ["vault.write", "vault.delete", "vault.move"]) }];
      }));
      return { seats };
    }
    if (input.operation === "legacy-access-snapshot") {
      if (input.administrator !== true) return refuse("ActAs access comparison requires a company administrator.");
      const activeThreadIds = Array.isArray(input.activeThreadIds) && input.activeThreadIds.length <= 500 &&
        input.activeThreadIds.every((seatId) => typeof seatId === "string" && threadKeyValid(seatId))
        ? [...new Set(input.activeThreadIds as string[])].sort() : refuse("Use the current active company roster.");
      if (typeof input.nativeRosterProofDigest !== "string" || !/^[a-f0-9]{64}$/.test(input.nativeRosterProofDigest))
        return refuse("The current native roster proof is unavailable.");
      const custody = await load();
      const installationId = custody.agentAccess?.installationId ?? randomBytes(32).toString("hex");
      const agentAccess = nextRosterState(installationId, custody.agentAccess, activeThreadIds, input.nativeRosterProofDigest);
      if (!custody.agentAccess || JSON.stringify(custody.agentAccess) !== JSON.stringify(agentAccess)) {
        await save({ ...custody, agentAccess });
      }
      const policy = await readPolicy(custody);
      const { revision, bindings } = activePolicyBindings(policy);
      return {
        schemaVersion: 1,
        adapterStatus: "actas-enforced",
        installationId: agentAccess.installationId,
        rosterRevision: agentAccess.rosterRevision,
        rosterDigest: agentAccess.rosterDigest,
        // ActAs's own digest of the accepted roster: a binding PUT sends this one as its rosterDigest.
        actAsRosterDigest: agentAccess.actAsRosterDigest ?? null,
        actAsRosterExpiresAt: agentAccess.actAsRosterExpiresAt ?? null,
        nativeRosterProofDigest: agentAccess.nativeRosterProofDigest,
        activeSeatIds: agentAccess.activeSeatIds,
        policy: { revision, digest: createHash("sha256").update(JSON.stringify(object(policy) && object(policy.data) ? policy.data : policy)).digest("hex") },
        seats: agentAccess.activeSeatIds.map(seatId => {
          const bearer = (current ?? custody).seatBearers?.[seatId];
          // An expired bearer is not issued; the last failed step and reason show why it wasn't replaced.
          const state = !bearer ? "none" : bearer.expiresAt !== undefined && bearer.expiresAt <= Date.now() ? "expired" : "live";
          return { seatId, hasBinding: bindings[seatId] !== undefined, issued: state === "live", state,
            expiresAt: bearer?.expiresAt === undefined ? null : new Date(bearer.expiresAt).toISOString(),
            failing: seatBearerFailures.get(seatId) ?? null };
        }),
        negativeCheck: { supported: true, command: "actas.access.negativeCheck", requestCount: 1,
          method: "GET /api/v1/agent-access/self with a synthetic non-roster seat and deliberately invalid bearer; expected 401." },
      };
    }
    if (input.operation === "agent-access-negative-check") {
      if (input.administrator !== true) return refuse("ActAs access checks require a company administrator.");
      const custody = await load();
      if (!custody.agentAccess) return refuse("Run actas.access.snapshot before the ActAs synthetic negative check.");
      return { check: await checkActAsRejectsSyntheticSeat(custody.management.apiUrl,
        custody.agentAccess.installationId, custody.agentAccess.activeSeatIds) };
    }
    if (input.operation === "import") {
      if (input.administrator !== true) return refuse("ActAs management import requires a company administrator.");
      if (typeof input.path !== "string" || !path.isAbsolute(input.path))
        return refuse("Use an absolute path to the management connection file.");
      let previous = current;
      if (!previous) {
        try { previous = await load(); } catch { previous = undefined; }
      }
      await requireEncryption(devBuild, local);
      const raw = await readDocument(input.path);
      if (!object(raw) || typeof raw.token !== "string" || raw.token.length < 16 || raw.token.length > 8192)
        return refuse("The management connection file is invalid.");
      const rawLabel = raw.label ?? raw.name;
      const label = typeof rawLabel === "string" && rawLabel.length <= 200 && !rawLabel.includes(raw.token)
        ? rawLabel : "ActAs management";
      const apiUrl = apiOrigin(configuredApi ?? raw.apiUrl);
      const custody: Custody = { version: 1, management: {
        apiUrl, token: raw.token, label,
        ...(typeof raw.ownerId === "string" && raw.ownerId.length <= 200 ? { ownerId: raw.ownerId } : {}),
      }, connectionNames: previous?.connectionNames ?? Object.create(null) as Record<string, string>,
        runners: previous?.runners ?? Object.create(null) as Record<string, RunnerGrant>,
        ...(previous?.runnerCustodyMode ? { runnerCustodyMode: true } : {}),
        // Seat bearers survive only within the same workspace and API.
        seatBearers: Object.fromEntries(Object.entries(previous?.seatBearers ?? {}).filter(([, bearer]) =>
          bearer.ownerId === raw.ownerId && bearer.apiUrl === apiUrl)),
        ...(previous?.runnerCopies ? { runnerCopies: previous.runnerCopies } : {}),
        ...(previous?.copies ? { copies: previous.copies } : {}),
        ...(previous?.agentAccess ? { agentAccess: previous.agentAccess } : {}),
        ...(typeof input.custodyOwner === "string" ? { custodyOwner: input.custodyOwner } : {}),
      };
      await save(custody, true);
      await reconcileRunnerCopies(custody);
      return { label, fingerprint: createHash("sha256").update(raw.token).digest("hex").slice(0, 20) };
    }
    if (input.operation === "set-custody-owner") {
      if (input.administrator !== true) return refuse("ActAs custody owner changes require a company administrator.");
      if (input.custodyOwner !== null && (typeof input.custodyOwner !== "string" || input.custodyOwner.length < 1 || input.custodyOwner.length > 200))
        return refuse("Choose an active company seat as the ActAs custody owner, or null to clear it.");
      const custody = await load();
      const { custodyOwner: _oldOwner, ...withoutOwner } = custody;
      const updated: Custody = input.custodyOwner === null
        ? withoutOwner
        : { ...custody, custodyOwner: input.custodyOwner as string };
      await save(updated);
      return { custodyOwner: updated.custodyOwner ?? null };
    }
    if (input.operation === "runner-custody") {
      let custody = await load();
      requireRunnerCustodyWriter(input.threadId, selectedCustodySeat(custody));
      if (input.action === "adopt") {
        if (input.runners !== undefined) return refuse("Adopt runner custody without a runner map.");
        if (!custody.runnerCustodyMode) return refuse("ActAs runner definitions must be supplied with action replace.");
        try { await reconcileRunnerCopies(custody); }
        catch (error) {
          const detail = runnerReconcileDetail(error);
          // Adoption is saved; only the copies failed, and they retry on the next reconcile.
          if (detail) return refuse("ActAs runner custody is adopted, but its " + detail.replace(/^ActAs /, ""));
          throw error;
        }
        custody = current ?? custody;
        return { active: true, runnerCount: Object.keys(custody.runners).length };
      }
      if (input.action !== "replace" || !object(input.runners))
        return refuse("Supply ActAs runner definitions with action replace.");
      const runners = parseRunnerGrants(input.runners, custody.connectionNames);
      const updated: Custody = { ...custody, runners, runnerCustodyMode: true };
      await save(updated);
      await reconcileRunnerCopies(updated);
      return { active: true, runnerCount: Object.keys(runners).length };
    }
    if (input.operation === "seat-bearer-custody") {
      const infrastructure = selectedCustodySeat(await load());
      requireActAsSeatBearerWriter(input.threadId, infrastructure);
      if (input.action === "issue") {
        const seatId = input.seatId ?? input.threadId;
        if (input.path !== undefined || typeof seatId !== "string" || !threadKeyValid(seatId) || (input.bindingId !== undefined &&
            (typeof input.bindingId !== "string" || !/^[A-Za-z0-9_-]{16,160}$/.test(input.bindingId))))
          return refuse("Use issue without a path, optionally with a seatId and that seat's ActAs bindingId.");
        let bearer: ActAsStoredSeatBearer;
        try { bearer = await issueOnce(seatId, input.bindingId as string | undefined); }
        catch (error) {
          if (error instanceof SeatBearerStepFailure) return refuse("ActAs " + error.message + ".");
          throw error;
        }
        if (seatId === infrastructure) try { await reconcileRunnerCopies(current ?? await load()); }
        catch (error) {
          const detail = runnerReconcileDetail(error);
          // The bearer is saved; only the copies failed, and they retry on the next reconcile.
          if (detail) return refuse("ActAs seat bearer is issued, but its " + detail.replace(/^ActAs /, ""));
          throw error;
        }
        return { issued: true, seatId: bearer.seatId, bindingId: bearer.bindingId, credentialId: bearer.credentialId,
          expiresAt: bearer.expiresAt, fingerprint: createHash("sha256").update(bearer.token).digest("hex").slice(0, 20) };
      }
      if ((input.action !== "adopt" && input.action !== "rotate") || typeof input.path !== "string" ||
          !path.isAbsolute(input.path) || input.path !== path.resolve(input.path) || input.path.includes("\0"))
        return refuse("Use a private absolute seat-bearer file and choose adopt or rotate.");
      // The file flow is for the custody seat’s own bearer.
      const custody = await load();
      const ownBearer = custody.seatBearers?.[infrastructure];
      if (input.action === "adopt" && ownBearer)
        return refuse("An ActAs seat bearer is already adopted; use rotate to replace it.");
      if (input.action === "rotate" && !ownBearer)
        return refuse("Adopt an ActAs seat bearer before rotating it.");
      if (!custody.management.ownerId)
        return refuse("ActAs management custody needs a workspace owner before adopting a seat bearer.");
      await requireEncryption(devBuild, local);
      const sourceDirectory = path.dirname(input.path);
      const directoryStat = await fs.lstat(sourceDirectory).catch(() => undefined);
      if (!directoryStat || !directoryStat.isDirectory() || directoryStat.isSymbolicLink() ||
          (process.getuid && directoryStat.uid !== process.getuid()) || (directoryStat.mode & 0o777) !== 0o700 ||
          await fs.realpath(sourceDirectory).catch(() => "") !== sourceDirectory)
        return refuse("The seat-bearer file must be directly inside a private, owned, non-symlink directory.");
      let value: unknown;
      const source = await fs.open(input.path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW).catch(() => undefined);
      if (!source) return refuse("The private ActAs seat-bearer file is unavailable.");
      let sourceIdentity: { dev: number; ino: number };
      try {
        const stat = await source.stat();
        if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid()) ||
            (stat.mode & 0o777) !== 0o600 || stat.size > 64 * 1024)
          return refuse("Use a regular 0600 seat-bearer file owned by this account.");
        sourceIdentity = { dev: stat.dev, ino: stat.ino };
        value = JSON.parse(await source.readFile("utf8"));
      } catch {
        return refuse("The private ActAs seat-bearer file is invalid.");
      } finally { await source.close().catch(() => {}); }
      // Keep the one-use plaintext file intact on parse or validation failure so Infra can
      // diagnose and safely retry; consume it only after encrypted custody is saved.
      const seatBearer = parseActAsSeatBearerFile({ value, managementApiUrl: custody.management.apiUrl,
        managementOwnerId: custody.management.ownerId, seatId: infrastructure });
      try {
        const selfResponse = await requestActAsNativeSeat({ apiUrl: seatBearer.apiUrl,
          route: "/agent-access/self", method: "GET", token: seatBearer.token });
        if (!selfResponse.ok) return refuse("The replacement seat bearer was not accepted by its current ActAs workspace.");
        validateActAsSeatBearerSelf(await selfResponse.json(), { ownerId: seatBearer.ownerId, seatId: seatBearer.seatId });
      } catch {
        return refuse("The replacement seat bearer could not be validated; existing encrypted custody was preserved.");
      }
      const updated: Custody = { ...custody, seatBearers: { ...custody.seatBearers, [infrastructure]: seatBearer } };
      await save(updated, true);
      // The one-use source file is removed after the encrypted custody write succeeds.
      try {
        const currentFile = await fs.lstat(input.path);
        if (currentFile.isSymbolicLink() || currentFile.dev !== sourceIdentity!.dev || currentFile.ino !== sourceIdentity!.ino)
          throw new Error("seat-bearer file changed during adoption");
        await fs.unlink(input.path);
      } catch {
        await save({ ...updated, seatBearers: custody.seatBearers ?? {} }, true);
        return refuse("Could not safely consume the seat-bearer file; the previous custody value was preserved.");
      }
      // A file-adopted bearer has no credential id, so it is not rotated.
      scheduleSeatBearerRotation();
      await reconcileRunnerCopies(updated);
      return { adopted: true, seatId: seatBearer.seatId,
        fingerprint: createHash("sha256").update(seatBearer.token).digest("hex").slice(0, 20) };
    }
    if ((input.operation !== "connect" && input.operation !== "connect-host" && input.operation !== "revoke-host-copy" && input.operation !== "reconcile-host-copies") || typeof input.connection !== "string" ||
      !namePattern.test(input.connection) || typeof input.threadId !== "string" ||
      (input.operation !== "revoke-host-copy" && input.operation !== "reconcile-host-copies" && (!Number.isInteger(input.minutes) || Number(input.minutes) < 1 || Number(input.minutes) > 15)) ||
      (input.operation === "connect" && (typeof input.scratch !== "string" || !path.isAbsolute(input.scratch))) ||
      // A workflow seat connects only for one of its live runs, never on its own or through a host job.
      ((workflowSeat(input.threadId) || input.runId !== undefined) && (input.operation !== "connect" ||
        typeof input.runId !== "string" || liveWorkflowRuns.get(input.runId) !== input.threadId)) ||
      (input.operation === "revoke-host-copy" && (typeof input.jobId !== "string" || typeof input.copyId !== "string" || typeof input.token !== "string")) ||
      (input.operation === "reconcile-host-copies" && (typeof input.jobId !== "string" || !/^[A-Za-z0-9_-]{20,100}$/.test(input.jobId))))
      return refuse("The ActAs connection request is invalid.");
    let custody = await load();
    const manager = custody.management;
    const api = (route: string, method = "GET", body?: unknown) => actasRequest(custody, route, method, body);
    const clients = await api("/clients");
    if (!Array.isArray(clients)) return refuse("ActAs returned an invalid connection list.");
    let clientId = custody.connectionNames[input.connection];
    // A remembered client that was revoked or deleted no longer owns the name; look it up again.
    if (clientId && !clients.some(c => object(c) && c.id === clientId && !c.revokedAt)) clientId = undefined;
    if (!clientId) {
      const unrevoked = (name: string) => clients.filter((c): c is Record<string, unknown> => object(c) && c.name === name && !c.revokedAt &&
        typeof c.id === "string" && clientIdPattern.test(c.id));
      // An exact name wins; only when nothing carries it, the one 'template <name>' client does. The space in that
      // name is why the name pattern never matched it, so it is looked up here and never accepted as input.
      const exact = unrevoked(input.connection);
      const named = exact.length > 0 ? exact : unrevoked("template " + input.connection);
      if (named.length !== 1) return refuse("Unknown ActAs connection name.");
      clientId = named[0]!.id as string;
      custody = { ...custody, connectionNames: { ...custody.connectionNames, [input.connection]: clientId } };
      await save(custody);
    }
    const template = clients.find(c => object(c) && c.id === clientId && !c.revokedAt);
    if (!object(template) || typeof template.identityId !== "string")
      return refuse("The named connection is revoked, missing or not an identity connection.");
    let mailCodes: ReturnType<typeof readCompanyMailCodeConnection>;
    try {
      mailCodes = companyRoot ? readCompanyMailCodeConnection(companyRoot) : undefined;
    } catch {
      return refuse("The company mail-code connection settings are invalid.");
    }
    const restrictedInbox = mailCodes?.connection === input.connection ? mailCodes.inboxId : undefined;
    if (restrictedInbox &&
      (JSON.stringify(template.scopes) !== JSON.stringify(["emails:codes"]) ||
        JSON.stringify(template.resourceIds) !== JSON.stringify([restrictedInbox])))
      return refuse("The named mail-code connection is not limited to the approved single inbox and code-only scope.");
    if (input.operation === "revoke-host-copy") {
      const jobId = input.jobId as string;
      const copyId = input.copyId as string;
      const token = input.token as string;
      if (!/^[A-Za-z0-9_-]{20,100}$/.test(jobId) || !/^[0-9a-f-]{36}$/i.test(copyId) || token.length < 16 || token.length > 8192)
        return refuse("The private ActAs copy reference is invalid.");
      const label = "turnless-job " + input.threadId + " " + jobId + " " + input.connection;
      const clients = await api("/clients");
      if (!Array.isArray(clients)) return refuse("ActAs returned an invalid private-copy list.");
      let deletionAccepted = false;
      const matchingId = clients.find(c => object(c) && c.id === copyId);
      if (matchingId !== undefined && (!object(matchingId) || matchingId.name !== label || matchingId.identityId !== template.identityId))
        return refuse("The private ActAs copy is not owned by this job.");
      if (object(matchingId) && matchingId.revokedAt) deletionAccepted = true; // idempotent retry after a prior revoke
      // A copy missing from the list may sit on a later page, so delete it by ID; 404 means already gone.
      else try {
        const response = await fetch(manager.apiUrl + "/api/v1/clients/" + encodeURIComponent(copyId), {
          method: "DELETE", redirect: "error", signal: AbortSignal.timeout(15000),
          headers: { Authorization: "Bearer " + manager.token, Origin: new URL(manager.apiUrl).origin,
            "Content-Type": "application/json" },
        });
        deletionAccepted = response.ok || response.status === 404;
      } catch { deletionAccepted = false; }
      let unauthorized = false;
      try {
        const probe = await fetch(manager.apiUrl + "/api/v1/identities/" + encodeURIComponent(template.identityId) + "/resources", {
          method: "GET", redirect: "error", signal: AbortSignal.timeout(10000),
          headers: { Authorization: "Bearer " + token, Origin: new URL(manager.apiUrl).origin },
        });
        unauthorized = probe.status === 401;
      } catch { unauthorized = false; }
      if (!deletionAccepted || !unauthorized) return refuse("ActAs copy deletion was not confirmed by an unauthorized token probe.");
      return { revoked: true, provider401: true };
    }
    if (input.operation === "reconcile-host-copies") {
      const jobId = input.jobId as string;
      const label = "turnless-job " + input.threadId + " " + jobId + " " + input.connection;
      const current = await api("/clients");
      if (!Array.isArray(current)) return refuse("ActAs returned an invalid private-copy list.");
      const labelled = current.filter((client): client is Record<string, unknown> => object(client) && client.name === label && !client.revokedAt);
      if (labelled.some(client => client.identityId !== template.identityId || typeof client.id !== "string"))
        return refuse("ActAs found a job-scoped copy that does not match its granted connection.");
      for (const client of labelled) {
        try {
          const response = await fetch(manager.apiUrl + "/api/v1/clients/" + encodeURIComponent(String(client.id)), {
            method: "DELETE", redirect: "error", signal: AbortSignal.timeout(15000),
            headers: { Authorization: "Bearer " + manager.token, Origin: new URL(manager.apiUrl).origin,
              "Content-Type": "application/json" },
          });
          if (!response.ok && response.status !== 404) return refuse("ActAs could not confirm removal of the job-scoped copy.");
        } catch { return refuse("ActAs could not confirm removal of the job-scoped copy."); }
      }
      const remaining = await api("/clients");
      if (!Array.isArray(remaining) || remaining.some(client => object(client) && client.name === label && !client.revokedAt))
        return refuse("ActAs could not confirm that the job-scoped copies are absent.");
      return { confirmedAbsent: true };
    }
    const label = input.operation === "connect-host"
      ? "turnless-job " + input.threadId + " " + String(input.jobId ?? "") + " " + input.connection
      : typeof input.runId === "string"
        ? "turnless-run " + String(input.runId) + " " + input.connection
        : "turnless-seat " + input.threadId + " " + input.connection;
    if (input.operation === "connect-host" && (typeof input.jobId !== "string" || !/^[A-Za-z0-9_-]{20,100}$/.test(input.jobId)))
      return refuse("The private ActAs job reference is invalid.");
    const oldClientIds = new Set(clients.filter(old => object(old) && old.name === label && !old.revokedAt &&
      typeof old.id === "string").map(old => (old as Record<string, unknown>).id as string));
    // ActAs enforces the seat's connection rule; the copy carries exactly that rule's ceiling.
    let self: unknown;
    try { self = await seatRequest(input.threadId, "GET", "/agent-access/self"); }
    catch (error) {
      if (error instanceof CustodyRefusal) throw error;
      return refuse("ActAs could not confirm this seat's access" + (error instanceof ActAsSeatRequestFailure && error.code ? " (" + error.code + ")." : "."));
    }
    const ceiling = runnerJobCeiling(object(self) ? self.data : undefined, template, clientId);
    // A copy can only carry scopes the connection itself holds.
    const scopes = ceiling?.actions.filter(action => withinDelegation(template.scopes as string[], action)) ?? [];
    if (!ceiling || !scopes.length) return refuse("ActAs does not permit this seat that connection.");
    const resourceIds = restrictedInbox ? [restrictedInbox] : ceiling.resourceIds;
    if (restrictedInbox && !ceiling.resourceIds.includes(restrictedInbox) && !ceiling.resourceIds.includes("*"))
      return refuse("ActAs does not permit this seat the approved mail-code inbox.");
    custody = current ?? custody;
    const expiresAt = Date.now() + Number(input.minutes) * 60000;
    const minted = await api("/clients", "POST", {
      name: label, ownerId: template.ownerId, productId: template.productId,
      identityId: template.identityId, scopes, resourceIds,
      identityFields: template.identityFields, expiresAt,
    });
    if (!object(minted) || typeof minted.token !== "string") {
      // A mint may succeed even if an intermediary changes the response
      // envelope. Revoke that just-created client so a failed call leaves no
      // live orphan until its expiry.
      const issuedId = object(minted) && object(minted.client) && typeof minted.client.id === "string"
        ? minted.client.id : undefined;
      if (issuedId && !oldClientIds.has(issuedId)) await api("/clients/" + encodeURIComponent(issuedId), "DELETE").catch(() => {});
      else {
        try {
          const after = await api("/clients");
          if (Array.isArray(after)) {
            const orphan = after.find(client => object(client) && client.name === label && !client.revokedAt &&
              typeof client.id === "string" && !oldClientIds.has(client.id));
            if (object(orphan) && typeof orphan.id === "string")
              await api("/clients/" + encodeURIComponent(orphan.id), "DELETE");
          }
        } catch { /* the short expiry remains the fallback */ }
      }
      const fields = object(minted)
        ? Object.keys(minted).filter(key => /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key)).sort().join(",") || "none"
        : Array.isArray(minted) ? "array" : typeof minted;
      return refuse("ActAs did not return a short-lived connection (response fields: " + fields + ").");
    }
    const mintedId = typeof minted.id === "string" ? minted.id
      : object(minted.client) && typeof minted.client.id === "string" ? minted.client.id : undefined;
    if (!mintedId || oldClientIds.has(mintedId)) return refuse("ActAs did not return a short-lived connection id.");
    // Confirm the service persisted the requested bound before handing out a token.
    const refreshed = await api("/clients");
    const copy = Array.isArray(refreshed)
      ? refreshed.find(c => object(c) && c.id === mintedId && c.name === label && !c.revokedAt && c.identityId === template.identityId)
      : undefined;
    const persistedExpiry = object(copy)
      ? (typeof copy.expiresAt === "number" ? copy.expiresAt : typeof copy.expiresAt === "string" ? Date.parse(copy.expiresAt) : NaN)
      : NaN;
    if (!Number.isFinite(persistedExpiry) || persistedExpiry <= Date.now() || persistedExpiry > expiresAt ||
      !object(copy) || copy.id !== mintedId) {
      const failedId = object(copy) && typeof copy.id === "string" ? copy.id : mintedId;
      if (failedId && !oldClientIds.has(failedId)) await api("/clients/" + encodeURIComponent(failedId), "DELETE").catch(() => {});
      return refuse("ActAs did not confirm the requested short-lived expiry.");
    }
    if (input.operation === "connect-host") {
      for (const oldId of oldClientIds)
        await api("/clients/" + encodeURIComponent(oldId), "DELETE").catch(() => {});
      return { token: minted.token, copyId: mintedId, identityId: template.identityId,
        expiresAt: new Date(persistedExpiry).toISOString() };
    }
    if (typeof input.scratch !== "string" || !path.isAbsolute(input.scratch))
      return refuse("The connection copy needs a private absolute seat scratch folder.");
    const scratch = path.resolve(input.scratch);
    await privateDirectory(scratch);
    if (await fs.realpath(scratch) !== scratch) return refuse("The seat temporary folder must not contain symlinks.");
    const dir = path.join(scratch, "actas");
    await privateDirectory(dir);
    const file = path.join(dir, input.connection + ".json");
      const copies = { ...custody.copies, [file]: persistedExpiry };
      if (Object.keys(copies).length > 2048) return refuse("ActAs has too many tracked short-lived copies; wait for expiry cleanup and retry.");
    await save({ ...custody, copies });
    scheduleCopyExpiry(file, persistedExpiry);
    await atomicWrite(file, JSON.stringify({ version: 1, apiUrl: manager.apiUrl,
      identityId: template.identityId, token: minted.token, expiresAt: persistedExpiry }, null, 2) + "\n");
    for (const oldId of oldClientIds)
      await api("/clients/" + encodeURIComponent(oldId), "DELETE").catch(() => {});
    if (typeof input.runId === "string") {
      const run = input.runId;
      if (liveWorkflowRuns.get(run) !== input.threadId) {
        // The run ended while the copy was made: take it back at once.
        await fs.unlink(file).catch(() => {});
        await api("/clients/" + encodeURIComponent(mintedId), "DELETE").catch(() => {});
        return refuse("The workflow run ended before its connection was ready.");
      }
      workflowRunCopies.set(run, [...(workflowRunCopies.get(run) ?? []).filter(copy => copy.file !== file),
        { file, clientId: mintedId }]);
    }
    return { path: file, expiresAt: new Date(persistedExpiry).toISOString() };
  }
  const server = createServer(async (request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.method === "POST" && request.url === "/vault") {
      const seat = authenticatedVaultSeat(request.headers.authorization ?? "");
      if (!seat) { response.writeHead(403).end(JSON.stringify({ error: "ActAs vault access refused.", reasonCategory: "auth" })); return; }
      const threadId = seat.threadId;
      let bytes = 0;
      const chunks: Buffer[] = [];
      try {
        for await (const chunk of request) {
          bytes += chunk.length;
          if (bytes > 1024 * 1024 + 16 * 1024) { response.writeHead(413).end(JSON.stringify({ reasonCategory: "request_shape" })); return; }
          chunks.push(Buffer.from(chunk));
        }
      } catch { response.destroy(); return; }
      let input: unknown;
      try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { response.writeHead(400).end(JSON.stringify({ error: "Invalid ActAs vault request.", reasonCategory: "request_shape" })); return; }
      // Queue wait and call time per slow or failed request: operation name, seat and milliseconds only.
      const arrived = Date.now();
      let started = 0;
      const timing = (outcome: string) => {
        const ended = Date.now();
        if (outcome === "ok" && ended - arrived < 10_000) return;
        const name = object(input) && typeof input.operation === "string" && /^[a-z-]{1,40}$/.test(input.operation) ? input.operation : "unknown";
        void appendStartupLine(`${new Date(arrived).toISOString()} vault ${name} for seat ${threadId} ${outcome}: queued ${(started || ended) - arrived} ms, ran ${started ? ended - started : 0} ms`);
      };
      const operation = queue.then(() => { started = Date.now(); return executeVault(threadId, input, seat.fill); });
      queue = operation.catch(() => {});
      try {
        const result = await operation;
        // A caller that timed out has closed its connection: drop the late value, never write or keep it.
        if (!response.socket || response.socket.destroyed) { timing("caller_gone"); response.destroy(); return; }
        timing("ok");
        response.end(JSON.stringify({ result }));
      } catch (error) {
        const detail = error instanceof Error && (error.message === olderManagementRecordMessage || /^This seat |^Use |^ActAs (could not|refused|returned|seat access)|^The ActAs vault request|^ActAs vault (kind|merge|secret|login|read|field|card)|^No readable management connection/.test(error.message))
          ? error.message : "ActAs vault request could not be completed.";
        const reasonCategory = hostVaultFailureReason(detail, error instanceof HostVaultFailure ? error.reasonCategory : undefined);
        const reasonCode = error instanceof HostVaultFailure ? safeHostVaultReasonCode(error.reasonCode) : "host_internal_error";
        timing(reasonCategory);
        if (input && object(input) && input.operation === "chrome-secret-create" && !(error instanceof HostVaultFailure))
          await logPrivateChromeDiagnostic(stateDir, "create", "vault_unclassified_error");
        // The seat-access step is fixed wording with no values; show it so a refusal names where issuing stopped.
        const shown = /^ActAs seat access unavailable at /.test(detail) && detail.length <= 300 ? detail
          : hostVaultRefusalMessage(reasonCategory, error instanceof HostVaultFailure ? reasonCode : undefined);
        response.writeHead(403).end(JSON.stringify({ error: shown, reasonCategory, ...(reasonCode ? { reasonCode } : {}) }));
      }
      return;
    }
    const authorization = request.headers.authorization ?? "";
    const expected = "Bearer " + capability;
    const suppliedBytes = Buffer.from(authorization);
    const expectedBytes = Buffer.from(expected);
    if (suppliedBytes.length !== expectedBytes.length || !timingSafeEqual(suppliedBytes, expectedBytes)) {
      response.writeHead(403).end(JSON.stringify({ error: "ActAs custody access refused." }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/custody") { response.writeHead(404).end(); return; }
    let body: Awaited<ReturnType<typeof readCustodyBody>>;
    try { body = await readCustodyBody(request); }
    catch { response.destroy(); return; }
    if (!body.ok) {
      response.writeHead(413, { "Content-Type": "application/json", Connection: "close" }).end(JSON.stringify(custodyBodyTooLarge));
      return;
    }
    let input: unknown;
    try { input = JSON.parse(body.text); }
    catch { response.writeHead(400).end(JSON.stringify({ error: "Invalid custody request." })); return; }
    if (!object(input)) { response.writeHead(400).end(); return; }
    const executeQueued = async () => {
      pending = typeof input.operation === "string" ? input.operation : undefined;
      try { return await execute(input); } finally { pending = undefined; }
    };
    // Status must remain readable while an OS approval waits on an import; the new-key wait holds up to 55 s.
    const readOnly = input.operation === "status" || input.operation === "vault-availability" || input.operation === "human-permissions" || input.operation === "vault-new-wait" ||
      input.operation === "infrastructure-seat";
    const result = readOnly ? execute(input) : queue.then(executeQueued);
    if (!readOnly) queue = result.catch(() => {});
    try { response.end(JSON.stringify({ result: await result })); }
    catch (error) {
      // Do not serialize causes, file contents, API bodies or credentials.
      const detail = error instanceof CustodyRefusal || error instanceof ActAsEnrollmentRefusal || error instanceof Error && /^(ActAs |This seat |No readable |Use |Configure |Only the ActAs custody seat |The (connection|management|configured|granted|ActAs|seat))/.test(error.message)
        ? error.message : "ActAs custody could not complete this request.";
      response.writeHead(400).end(JSON.stringify({ error: detail }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  queue = queue.then(async () => {
    try {
      const custody = await load();
      await privateDirectory(storageDir);
      if (!custody.management.ownerId) await appendStartupLine(olderManagementRecordMessage);
      await sweepExpiredCopies(custody);
      await retryPendingRunnerRevocations(current ?? custody);
      // Expired or nearly expired issued bearers rotate before runner delivery uses them.
      await rotateDueSeatBearers();
      await reconcileRunnerCopies(current ?? custody);
    } catch (error) {
      const detail = runnerReconcileDetail(error);
      if (detail) await appendStartupLine(detail);
    }
  }).catch(() => {});
  const address = server.address();
  if (!address || typeof address === "string") throw Error("ActAs custody did not start.");
  return {
    bootstrap: { url: "http://127.0.0.1:" + address.port + "/custody", token: capability,
      vaultUrl: "http://127.0.0.1:" + address.port + "/vault" },
    close: async () => {
      oneClick.close();
      setActAsOneClickHost(undefined);
      closing = true;
      const activeCustody = current;
      current = undefined;
      chromeSecretLeases.clear();
      for (const timer of copyTimers.values()) clearTimeout(timer);
      copyTimers.clear();
      for (const timer of runnerTimers.values()) clearTimeout(timer);
      runnerTimers.clear();
      if (seatBearerTimer) clearTimeout(seatBearerTimer);
      seatBearerTimer = undefined;
      try {
        const custody = activeCustody ?? await load();
        for (const copy of Object.values(custody.runnerCopies ?? {})) await removeRunnerFile(copy.path);
        const pendingRunnerRevocations = [
          ...(custody.pendingRunnerRevocations ?? []),
          ...Object.values(custody.runnerCopies ?? {}).flatMap(copy =>
            copy.jobId && copy.credentialId ? [{ jobId: copy.jobId, credentialId: copy.credentialId }] : []),
        ].filter((item, index, all) => all.findIndex(other => other.credentialId === item.credentialId) === index);
        const cleared: Custody = { ...custody, runnerCopies: {}, pendingRunnerRevocations };
        if (!pendingRunnerRevocations.length) delete cleared.pendingRunnerRevocations;
        await save(cleared);
        await retryPendingRunnerRevocations(current ?? cleared);
      } catch { /* the on-disk copy remains short-lived if cleanup cannot complete */ }
      current = undefined;
      server.closeAllConnections(); server.close();
    },
  };
}
