// @effect-diagnostics globalFetchInEffect:off - host-only calls to local ActAs custody and its codes-only API.
// @effect-diagnostics globalDate:off - lease times are wall-clock values exchanged with ActAs.
// @effect-diagnostics globalTimers:off - a short wait between revoke re-checks inside a plain Promise provider.
import * as crypto from "node:crypto";
import type { ThreadId } from "@t3tools/contracts";
import { ComputerUseHumanStepRequired, ComputerUseSecretProviderFailure, type ComputerUseSecretProvider, type ComputerUseSecretProviderFailureCategory } from "./computerUse.ts";
import { codeHasAcceptedShape, codeLengthPattern, type ApplePurposeConfig, type ComputerUseApiKeyConfig, type ComputerUsePurposeConfig, type SiteSignInConfig } from "./computerUsePurposeConfig.ts";
import { generateNewPassword } from "../../../agentBrowser/newPasswordValue.ts";
import { readSeatActAsVault } from "../../McpProviderSession.ts";
import { ComputerUsePrivateHandleLedger } from "./computerUsePrivateHandleLedger.ts";

const MAX_VALUE_BYTES = 4096;

export interface AppleCodeFilter {
  readonly sender: string;
  readonly subject: string;
}

export interface ComputerUseActAsProviderOptions {
  /** Internal local custody broker; never surfaced to MCP. */
  readonly custodyUrl: string;
  readonly custodyToken: string;
  /** Private app-data path; the journal is encrypted and never exposed through receipts. */
  readonly privateHandleLedgerPath?: string;
  readonly purposeConfig?: ComputerUsePurposeConfig;
  readonly purposeConfigError?: string;
  readonly fetch?: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly now?: () => number;
  /** Waits before re-checking an unconfirmed copy revoke; tests pass short delays. */
  readonly revokeRetryDelaysMs?: readonly number[];
}

type ProviderLease = {
  readonly threadId: ThreadId;
  readonly jobId: string;
  readonly machineId: string;
  readonly accountRef: string;
  readonly flow?: "apple-sign-in" | "stripe-dashboard" | "app-api-key" | "site-sign-in";
  readonly apiKeyId?: string;
  readonly siteId?: string;
  readonly siteConfig?: SiteSignInConfig;
  readonly origin: string;
  readonly kind: "identifier" | "password" | "code" | "totp" | "api-key" | "verification-link" | "current-password" | "new-password";
  readonly expiresAt: number;
  readonly path?: string;
  readonly vaultAction?: "read" | "reveal" | "totp:code";
  readonly vaultField?: "email" | "username" | "password";
  readonly after: string;
  readonly codesConnection?: string;
  copyId?: string;
  identityId?: string;
  tokenBytes?: Uint8Array;
  state: "ready" | "consumed" | "revoking";
  lookupAbort?: AbortController;
};

const leases = new Map<string, ProviderLease>();
/** Regression-test hook representing a host process restart; never wired to an MCP tool. */
export function resetComputerUseActAsProviderForTests(): void {
  for (const lease of leases.values()) lease.tokenBytes?.fill(0);
  leases.clear();
}
const isAppleOrigin = (value: string) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && (!url.port || url.port === "443") &&
      (url.hostname === "apple.com" || url.hostname.endsWith(".apple.com"));
  } catch { return false; }
};
const validCodeFilter = (filter: AppleCodeFilter | undefined): filter is AppleCodeFilter =>
  !!filter && /^[^\s@]+@(?:[a-z0-9-]+\.)*apple\.com$/i.test(filter.sender) &&
  filter.sender.length <= 254 && filter.subject.trim().length > 0 && filter.subject.length <= 200;
const isStripeOrigin = (value: string) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && (!url.port || url.port === "443") &&
      (url.hostname === "stripe.com" || url.hostname.endsWith(".stripe.com"));
  } catch { return false; }
};
const isScopedVerificationUrl = (value: string, host: string, pathPrefix: string) => {
  try {
    const url = new URL(value);
    const prefixBoundary = pathPrefix.endsWith("/") ? pathPrefix : `${pathPrefix}/`;
    const blockedPath = /(?:^|\/)(?:connect|oauth|redirect)(?:\/|$)/i.test(url.pathname);
    // Redirect-style parameters may only send the browser back to the same host (e.g. Better Auth's callbackURL).
    const sameHost = (target: string) => { try { const next = new URL(target, url); return next.protocol === "https:" && next.host === url.host; } catch { return false; } };
    const blockedQuery = [...url.searchParams].some(([key, target]) => /(?:connect|continue|destination|next|oauth|redirect|return|target|url)/i.test(key) && !sameHost(target));
    const encodedPathSeparator = /%(?:2f|5c|2e)/i.test(url.pathname);
    return url.protocol === "https:" && !url.username && !url.password && (!url.port || url.port === "443") &&
      value.length <= 2048 && url.hostname.toLowerCase() === host.toLowerCase() &&
      (url.pathname === pathPrefix || url.pathname.startsWith(prefixBoundary)) && !blockedPath && !blockedQuery && !encodedPathSeparator;
  } catch { return false; }
};
/** A site marked runsOn "mac" can only be signed in to using the configured agent Chrome profile, never on a throwaway desktop. */
const macOnlyRefusal = (name: string, site: boolean) =>
  `${name} can only be signed in to using the configured agent Chrome profile on the Mac (runsOn "mac"), not on a throwaway desktop.${
    site ? " Use a tab already open in the agent profile window and the computer_chrome_secret tools for it; computer_chrome_window_open is turned off." : ""}`;
/** A site marked runsOn "turnless-browser" can only be signed in to using Turnless's own agent browser. */
const agentBrowserOnlyRefusal = (name: string) =>
  `${name} can only be signed in to using Turnless's own agent browser (runsOn "turnless-browser"), not on a throwaway desktop. Use browser_open and the browser_secret tools for it.`;
const privateHeaders = (token: string) => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });
const safeInboxQuery = (value: unknown) => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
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
  return result as unknown as import("./privateInputAttempt.ts").InboxQueryDiagnostics;
};

function responseFailure(response: Response, rejected: ComputerUseSecretProviderFailureCategory,
  unavailable: ComputerUseSecretProviderFailureCategory): ComputerUseSecretProviderFailure {
  return new ComputerUseSecretProviderFailure(response.status >= 500 ? unavailable : rejected, undefined,
    Object.assign(new Error("ActAs mail API response"), { code: response.status }));
}

async function privateResponseObject(response: Response, rejected: ComputerUseSecretProviderFailureCategory,
  unavailable: ComputerUseSecretProviderFailureCategory): Promise<Record<string, unknown>> {
  if (!response.ok) throw responseFailure(response, rejected, unavailable);
  let body: unknown;
  try { body = await response.json(); }
  catch { throw new ComputerUseSecretProviderFailure("invalid_provider_response"); }
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new ComputerUseSecretProviderFailure("invalid_provider_response");
  return body as Record<string, unknown>;
}

function base32Bytes(value: Uint8Array): Buffer {
  const text = Buffer.from(value).toString("ascii").replace(/[\s=-]+$/g, "").toUpperCase();
  if (!/^[A-Z2-7]{16,128}$/.test(text)) throw new Error("The configured TOTP secret is not valid base32.");
  let bits = 0, accumulator = 0;
  const output: number[] = [];
  for (const char of text) {
    accumulator = (accumulator << 5) | "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(char);
    bits += 5;
    if (bits >= 8) { bits -= 8; output.push((accumulator >>> bits) & 0xff); }
  }
  if (output.length < 10 || output.length > 80) throw new Error("The configured TOTP secret has an unsupported length.");
  return Buffer.from(output);
}

function totpBytes(secret: Uint8Array, nowMs: number): Buffer {
  const key = base32Bytes(secret);
  try {
    const counter = Math.floor(nowMs / 30_000);
    const message = Buffer.alloc(8);
    message.writeBigUInt64BE(BigInt(counter));
    const digest = crypto.createHmac("sha1", key).update(message).digest();
    const offset = digest[digest.length - 1]! & 0x0f;
    const binary = ((digest[offset]! & 0x7f) << 24) | (digest[offset + 1]! << 16) | (digest[offset + 2]! << 8) | digest[offset + 3]!;
    digest.fill(0);
    message.fill(0);
    return Buffer.from(String(binary % 1_000_000).padStart(6, "0"), "ascii");
  } finally { key.fill(0); }
}

async function jsonResponse(response: Response): Promise<Record<string, unknown>> {
  if (!response.ok) throw new Error("ActAs request refused.");
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Error("ActAs returned an invalid response.");
  return body as Record<string, unknown>;
}

/** Host-side provider. It never returns credential bytes except to computerUse's private stdin path. */
export function createComputerUseActAsSecretProvider(options: ComputerUseActAsProviderOptions): ComputerUseSecretProvider {
  const request = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const revokeRetryDelaysMs = options.revokeRetryDelaysMs ?? [2_000, 5_000];
  const ledger = options.privateHandleLedgerPath
    ? new ComputerUsePrivateHandleLedger(options.privateHandleLedgerPath)
    : undefined;

  async function custodyRequest(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await request(options.custodyUrl, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: privateHeaders(options.custodyToken), body: JSON.stringify(body),
      });
    } catch {
      throw new ComputerUseSecretProviderFailure("actas_unavailable");
    }
    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      const detail = (() => { try { const parsed: unknown = JSON.parse(bodyText); return typeof parsed === "object" && parsed !== null && "error" in parsed && typeof parsed.error === "string" ? parsed.error : ""; } catch { return ""; } })();
      // Custody's fixed sentence for a name that matches no ActAs connection: a naming slip, not ActAs refusing.
      const category = detail.startsWith("ActAs does not permit this seat that connection") || detail.startsWith("ActAs seat access unavailable") ? "connection_not_granted"
        : response.status === 400 && detail === "Unknown ActAs connection name." ? "connection_name_unknown"
        // No identity to act as: the named connection is gone or has none, or no management connection is loaded.
        : response.status === 400 && detail === "The named connection is revoked, missing or not an identity connection." ? "identity_missing"
        : response.status === 400 && detail.startsWith("No readable management connection is loaded.") ? "management_connection_missing"
        : response.status === 403 ? "management_connection_missing"
        : response.status >= 500 ? "actas_unavailable" : "actas_rejected";
      // Name the refused connection from the request ActAs refused, never from configuration.
      throw new ComputerUseSecretProviderFailure(category, undefined, undefined,
        typeof body.connection === "string" ? body.connection : undefined);
    }
    let envelope: Record<string, unknown>;
    try { envelope = await jsonResponse(response); }
    catch { throw new ComputerUseSecretProviderFailure("invalid_provider_response"); }
    const result = envelope.result;
    if (typeof result !== "object" || result === null || Array.isArray(result))
      throw typeof body.jobId === "string" && body.jobId.startsWith("turnless-browser-code-")
        ? new ComputerUseSecretProviderFailure("invalid_provider_response")
        : new Error("Custody returned an invalid result.");
    return result as Record<string, unknown>;
  }

  async function vaultRead(threadId: ThreadId, path: string, action: "read" | "reveal" | "totp:code" = "read",
    field?: "email" | "username" | "password"): Promise<Uint8Array> {
    const capability = readSeatActAsVault(threadId);
    if (!capability) throw new ComputerUseSecretProviderFailure("host_vault_capability_missing");
    let response: Response;
    try {
      // The desktop broker queues each vault request behind custody work (runner copies, roster
      // renewal, bearer rotation) whose ActAs steps may each take 30 s; 15 s gave up while queued.
      response = await request(capability.url, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(60_000),
        headers: privateHeaders(capability.token), body: JSON.stringify({ operation: "read", path, ...(action !== "read" ? { action } : {}), ...(field ? { field } : {}) }),
      });
    // Keep the safe error class and code so a timeout reads differently from a refused connection.
    } catch (cause) { throw new ComputerUseSecretProviderFailure("host_vault_unavailable", undefined, cause); }
    let envelope: Record<string, unknown>;
    if (!response.ok) {
      let reasonCategory: unknown;
      try {
        const body: unknown = await response.json();
        if (typeof body === "object" && body !== null && !Array.isArray(body))
          reasonCategory = (body as Record<string, unknown>).reasonCategory;
      } catch { /* response details are deliberately discarded */ }
      const safeReason = ["auth", "host_grant", "request_shape", "not_found", "field_missing", "upstream_rejected", "upstream_unavailable"].includes(String(reasonCategory))
        ? String(reasonCategory) : undefined;
      const httpCode = Object.assign(new Error("host vault response"), { code: safeReason ?? `HTTP_${response.status}` });
      throw new ComputerUseSecretProviderFailure(response.status >= 500 ? "host_vault_unavailable" : "host_vault_rejected", undefined, httpCode);
    }
    try { envelope = await privateResponseObject(response, "host_vault_rejected", "host_vault_unavailable"); }
    catch { throw new ComputerUseSecretProviderFailure("invalid_provider_response"); }
    const result = envelope.result;
    if (typeof result !== "object" || result === null || Array.isArray(result)) throw new ComputerUseSecretProviderFailure("invalid_provider_response");
    const value = result as Record<string, unknown>;
    let text: string;
    if (action === "totp:code") {
      if (typeof value.code !== "string" || !/^\d{6}$/.test(value.code) || !Number.isInteger(value.secondsRemaining) ||
          (value.secondsRemaining as number) < 1 || (value.secondsRemaining as number) > 30)
        throw new ComputerUseSecretProviderFailure("invalid_provider_response");
      text = value.code;
    } else {
      if (typeof value.value !== "string" || (action === "reveal" && value.field !== field))
        throw new ComputerUseSecretProviderFailure("invalid_provider_response");
      text = value.value;
    }
    const bytes = Buffer.from(text, "utf8");
    if (bytes.byteLength < 1 || bytes.byteLength > MAX_VALUE_BYTES || bytes.some((byte) => byte < 0x20 || byte === 0x7f)) {
      bytes.fill(0);
      throw new ComputerUseSecretProviderFailure("invalid_provider_response");
    }
    return bytes;
  }

  /** Write or delete through the seat's host vault route; the reply names the path only, never a value. */
  async function vaultChange(threadId: ThreadId, body: Record<string, unknown>): Promise<void> {
    const capability = readSeatActAsVault(threadId);
    if (!capability) throw new ComputerUseSecretProviderFailure("host_vault_capability_missing");
    let response: Response;
    try {
      response = await request(capability.url, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(60_000),
        headers: privateHeaders(capability.token), body: JSON.stringify(body),
      });
    } catch (cause) { throw new ComputerUseSecretProviderFailure("host_vault_unavailable", undefined, cause); }
    if (!response.ok) {
      let reasonCategory: unknown;
      try {
        const reply: unknown = await response.json();
        if (typeof reply === "object" && reply !== null && !Array.isArray(reply)) reasonCategory = (reply as Record<string, unknown>).reasonCategory;
      } catch { /* response details are deliberately discarded */ }
      const code = typeof reasonCategory === "string" && /^[a-z_]{1,40}$/.test(reasonCategory) ? reasonCategory : `HTTP_${response.status}`;
      throw new ComputerUseSecretProviderFailure(response.status >= 500 ? "host_vault_unavailable" : "host_vault_rejected", undefined,
        Object.assign(new Error("host vault response"), { code }));
    }
    let envelope: Record<string, unknown>;
    try { envelope = await jsonResponse(response); }
    catch { throw new ComputerUseSecretProviderFailure("invalid_provider_response"); }
    const result = envelope.result;
    const confirmed = typeof result === "object" && result !== null && !Array.isArray(result) && (result as Record<string, unknown>).path === body.path &&
      (body.operation === "delete" ? (result as Record<string, unknown>).deleted === true : (result as Record<string, unknown>).saved === true);
    if (!confirmed) throw new ComputerUseSecretProviderFailure("invalid_provider_response");
  }

  /**
   * Password change: the new password is generated here and written straight to the site's newPassword
   * item, so no agent ever sees it. An existing value is kept, never replaced: an earlier attempt may
   * already have set it on the site.
   */
  async function ensureNewPassword(threadId: ThreadId, path: string): Promise<void> {
    try { (await vaultRead(threadId, path)).fill(0); return; }
    catch (cause) {
      if (!(cause instanceof ComputerUseSecretProviderFailure) || cause.providerErrorCode !== "not_found") throw cause;
    }
    const generated = Buffer.from(generateNewPassword(), "ascii");
    try {
      await vaultChange(threadId, { operation: "write", path, value: generated.toString("ascii") });
      const readback = await vaultRead(threadId, path);
      try {
        if (readback.byteLength !== generated.byteLength || !crypto.timingSafeEqual(readback, generated))
          throw new ComputerUseSecretProviderFailure("invalid_provider_response");
      } finally { readback.fill(0); }
    } finally { generated.fill(0); }
  }

  let purposeConfig = options.purposeConfig;
  let purposeConfigError = options.purposeConfigError;

  return {
    replacePurposeConfig(config) { purposeConfig = config; purposeConfigError = undefined; },
    accountRefFor(purpose) {
      return purpose === "apple-asc" ? purposeConfig?.apple?.accountRef : purposeConfig?.stripe?.accountRef;
    },
    siteConfigFor(siteId) { return purposeConfig?.sites?.[siteId]; },
    siteConfigurationErrorFor(siteId) {
      const site = purposeConfig?.sites?.[siteId];
      if (!site) return `computer-use.json has no complete site sign-in entry for ${siteId}; private actions are disabled.`;
      return site.runsOn === "mac" ? macOnlyRefusal(`Site ${siteId}`, true)
        : site.runsOn === "turnless-browser" ? agentBrowserOnlyRefusal(`Site ${siteId}`) : undefined;
    },
    configurationErrorFor(purpose) {
      if (purposeConfigError) return purposeConfigError;
      const configured = purpose === "apple-asc" ? purposeConfig?.apple : purposeConfig?.stripe;
      if (!configured) return `computer-use.json has no valid ${purpose === "apple-asc" ? "apple" : "stripe"} section; private dashboard actions are disabled.`;
      return configured.runsOn === "mac" ? macOnlyRefusal(purpose === "apple-asc" ? "Apple" : "Stripe", false)
        : configured.runsOn === "turnless-browser" ? agentBrowserOnlyRefusal(purpose === "apple-asc" ? "Apple" : "Stripe") : undefined;
    },
    apiKeyConfigFor(apiKeyId) { return purposeConfig?.apiKeys?.[apiKeyId]; },
    apiKeyConfigurationErrorFor(apiKeyId) {
      return purposeConfig?.apiKeys?.[apiKeyId] ? undefined : `computer-use.json has no complete app API-key entry for ${apiKeyId}; private input is disabled.`;
    },
    async reconcileJobCopies(input) {
      if (!/^[A-Za-z0-9_-]{20,100}$/.test(input.jobId) || !input.threadId) return false;
      const connection = input.flow === "site-sign-in"
        ? (input.siteId ? purposeConfig?.sites?.[input.siteId]?.verification?.connection : undefined)
        : input.flow === "stripe-dashboard"
          ? purposeConfig?.stripe?.verificationLink?.connection
          : purposeConfig?.apple?.codes?.connection;
      if (!connection) return false;
      try {
        const result = await custodyRequest({ operation: "reconcile-host-copies", connection,
          threadId: input.threadId, jobId: input.jobId });
        return result.confirmedAbsent === true;
    } catch { return false; }
    },
    async reconcileJobLeases(input) {
      if (!ledger) return { issuedCount: 0, revokedCount: 0, pendingCount: 1, copiesAbsent: false };
      let summary = ledger.summary(input.threadId, input.jobId);
      let copiesAbsent = !summary.copyCleanupRequired;
      if (summary.copyCleanupRequired) {
        if (input.flow === "app-api-key") copiesAbsent = false;
        else copiesAbsent = await this.reconcileJobCopies({ ...input, flow: input.flow as "apple-sign-in" | "stripe-dashboard" | "site-sign-in" });
      }
      if (copiesAbsent) {
        let allRevoked = true;
        for (const handle of ledger.handlesForJob(input.threadId, input.jobId)) {
          if (!await this.revoke(handle)) allRevoked = false;
        }
        if (allRevoked) ledger.markJobRevoked(input.threadId, input.jobId);
      }
      summary = ledger.summary(input.threadId, input.jobId);
      return { issuedCount: summary.issuedCount, revokedCount: summary.revokedCount, pendingCount: summary.pendingCount,
        copiesAbsent: copiesAbsent && summary.revokedCount === summary.issuedCount && summary.pendingCount === 0 };
    },
    async promoteSitePassword(input) {
      const config = purposeConfig?.sites?.[input.siteId];
      const login = config?.vaultPaths.login;
      const newPassword = config?.vaultPaths.newPassword;
      if (!login || !newPassword) throw new Error("This site has no configured password change.");
      // The own browser stages each rotation at a dated name in a '-staged' folder next to the configured one.
      const pending = input.pendingPath ?? newPassword;
      if (pending !== newPassword && !(pending.startsWith(`${newPassword}-staged/`) && /^\d{8}-[0-9a-f]{6}$/.test(pending.slice(newPassword.length + 8))))
        throw new Error("The pending new-password path isn't one of this site's.");
      const value = await vaultRead(input.threadId, pending);
      try {
        await vaultChange(input.threadId, { operation: "write", path: login, kind: "login", merge: true, value: { password: Buffer.from(value).toString("utf8") } });
        const readback = await vaultRead(input.threadId, login, "reveal", "password");
        try {
          if (readback.byteLength !== value.byteLength || !crypto.timingSafeEqual(readback, value))
            throw new ComputerUseSecretProviderFailure("invalid_provider_response");
        } finally { readback.fill(0); }
      } finally { value.fill(0); }
      // The login item now holds the value; the pending copy is removed so only one remains.
      await vaultChange(input.threadId, { operation: "delete", path: pending });
      return { promoted: true as const, path: login, removed: pending };
    },
    async create(input) {
      if (!Number.isInteger(input.ttlSeconds) || input.ttlSeconds < 1 || input.ttlSeconds > 900 ||
        !/^[A-Za-z0-9_-]{20,100}$/.test(input.jobId) || !input.machineId || input.machineId.length > 160)
        throw new Error("The bounded computer-use lease is invalid.");
      const issuanceId = input.issuanceId ?? crypto.randomBytes(24).toString("base64url");
      if (!/^[A-Za-z0-9_-]{20,100}$/.test(issuanceId)) throw new Error("The private-handle issuance reference is invalid.");
      if (ledger) {
        const prior = ledger.get(issuanceId);
        if (prior) {
          const live = prior.providerHandle ? leases.get(prior.providerHandle) : undefined;
          if (prior.state === "issued" && live?.state === "ready")
            return { providerHandle: prior.providerHandle!, expiresAt: new Date(live.expiresAt).toISOString() };
          throw new ComputerUseSecretProviderFailure("provider_lease_expired");
        }
      }
      const reserve = () => ledger?.reserve({ issuanceId, threadId: input.threadId, jobId: input.jobId,
        machineId: input.machineId, flow: input.flow, kind: input.kind, issuedAt: new Date(now()).toISOString() });
      let lease: ProviderLease;
      if (input.flow === "app-api-key") {
        const apiKeyId = input.apiKeyId;
        const config: ComputerUseApiKeyConfig | undefined = apiKeyId ? purposeConfig?.apiKeys?.[apiKeyId] : undefined;
        if (input.kind !== "api-key" || !apiKeyId || input.accountRef !== apiKeyId || input.origin !== `app-window:${apiKeyId}` || !config)
          throw new Error("The configured native app API-key entry is unavailable.");
        lease = { ...input, flow: input.flow, apiKeyId, path: config.vaultPath,
          after: new Date(now()).toISOString(), expiresAt: now() + input.ttlSeconds * 1000, state: "ready" };
      } else if (input.flow === "site-sign-in") {
        const siteId = input.siteId;
        const config = siteId ? purposeConfig?.sites?.[siteId] : undefined;
        let origin: URL | undefined;
        try { origin = new URL(input.origin); } catch { /* fail closed */ }
        if (!siteId || !config || input.accountRef !== config.accountRef || !origin || origin.protocol !== "https:" ||
            (origin.port && origin.port !== "443") || !config.allowedOrigins.includes(origin.origin))
          throw input.machineId === "turnless-browser" && input.kind === "code"
            ? new ComputerUseHumanStepRequired("The configured site sign-in entry, account or exact HTTPS origin is unavailable.")
            : new Error("The configured site sign-in entry, account or exact HTTPS origin is unavailable.");
        if (input.kind === "current-password" || input.kind === "new-password") {
          const loginItem = config.vaultPaths.login;
          const newPassword = config.vaultPaths.newPassword;
          if (!loginItem || !newPassword) throw new Error("This site has no configured password change.");
          if (input.kind === "new-password") await ensureNewPassword(input.threadId, newPassword);
          lease = { ...input, flow: input.flow, siteId, siteConfig: config,
            ...(input.kind === "current-password" ? { path: loginItem, vaultAction: "reveal" as const, vaultField: "password" as const } : { path: newPassword }),
            after: new Date(now()).toISOString(), expiresAt: now() + input.ttlSeconds * 1000, state: "ready" };
        } else if (input.kind === "identifier" || input.kind === "password") {
          const loginItem = config.vaultPaths.login;
          lease = { ...input, flow: input.flow, siteId, siteConfig: config,
            path: loginItem ?? (input.kind === "identifier" ? config.vaultPaths.identifier! : config.vaultPaths.password!),
            ...(loginItem ? { vaultAction: "reveal" as const,
              vaultField: input.kind === "password" ? "password" as const : config.vaultPaths.identifierField ?? "email" as const } : {}),
            after: new Date(now()).toISOString(), expiresAt: now() + input.ttlSeconds * 1000, state: "ready" };
        } else if (input.kind === "totp" && config.vaultPaths.login) {
          lease = { ...input, flow: input.flow, siteId, siteConfig: config, path: config.vaultPaths.login,
            vaultAction: "totp:code", after: new Date(now()).toISOString(), expiresAt: now() + input.ttlSeconds * 1000, state: "ready" };
        } else {
          const verification = config.verification;
          if (!verification || (input.kind === "code" && verification.kind !== "code") ||
              (input.kind === "verification-link" && verification.kind !== "link") || input.kind === "totp")
            throw new ComputerUseHumanStepRequired("This site has no matching verified code or link configuration; stop and ask the account owner.");
          const after = input.codeAfter;
          if (!after || !Number.isFinite(Date.parse(after)) || Date.parse(after) > now() || input.ttlSeconds < 60)
            throw input.machineId === "turnless-browser" && input.kind === "code"
              ? new ComputerUseHumanStepRequired("The configured site verification request has no fresh sign-in action or sufficient remaining lifetime.")
              : new Error("The configured site verification request has no fresh sign-in action or sufficient remaining lifetime.");
          reserve();
          const created = await custodyRequest({ operation: "connect-host", connection: verification.connection,
            threadId: input.threadId, jobId: input.jobId,
            minutes: Math.max(1, Math.min(15, Math.floor(input.ttlSeconds / 60))) });
          if (typeof created.token !== "string" || created.token.length < 16 || created.token.length > 8192 ||
              typeof created.copyId !== "string" || !/^[0-9a-f-]{36}$/i.test(created.copyId) ||
              typeof created.identityId !== "string" || typeof created.expiresAt !== "string")
            throw input.machineId === "turnless-browser" && input.kind === "code"
              ? new ComputerUseSecretProviderFailure("invalid_provider_response")
              : new Error("Custody did not confirm an expiring, scoped mail copy.");
          const expiresAt = Date.parse(created.expiresAt);
          if (!Number.isFinite(expiresAt) || expiresAt <= now() || expiresAt > now() + input.ttlSeconds * 1000 + 60_000) {
            const tokenBytes = Buffer.from(created.token, "utf8");
            await custodyRequest({ operation: "revoke-host-copy", connection: verification.connection, threadId: input.threadId,
              jobId: input.jobId, copyId: created.copyId, token: tokenBytes.toString("utf8") }).catch(() => undefined);
            tokenBytes.fill(0);
            throw input.machineId === "turnless-browser" && input.kind === "code"
              ? new ComputerUseSecretProviderFailure("invalid_provider_response")
              : new Error("Custody returned an invalid mail-copy expiry.");
          }
          lease = { ...input, flow: input.flow, siteId, siteConfig: config, after,
            codesConnection: verification.connection, expiresAt, copyId: created.copyId, identityId: created.identityId,
            tokenBytes: Buffer.from(created.token, "utf8"), state: "ready" };
        }
      } else if (input.flow === "stripe-dashboard" && input.kind === "verification-link") {
        const linkConfig = purposeConfig?.stripe?.verificationLink;
        const linkAfter = input.codeAfter;
        if (!linkConfig || input.accountRef !== purposeConfig?.stripe?.accountRef || !isStripeOrigin(input.origin) ||
            !linkAfter || !Number.isFinite(Date.parse(linkAfter)) || Date.parse(linkAfter) > now() || input.ttlSeconds < 60)
          throw new ComputerUseHumanStepRequired("Stripe's verified-email link flow is not configured for this sign-in; stop and use the human pairing route.");
        const mintMinutes = Math.max(1, Math.min(15, Math.floor(input.ttlSeconds / 60)));
        reserve();
        const created = await custodyRequest({ operation: "connect-host", connection: linkConfig.connection,
          threadId: input.threadId, jobId: input.jobId, minutes: mintMinutes });
        if (typeof created.token !== "string" || created.token.length < 16 || created.token.length > 8192 ||
            typeof created.copyId !== "string" || !/^[0-9a-f-]{36}$/i.test(created.copyId) ||
            typeof created.identityId !== "string" || typeof created.expiresAt !== "string")
          throw new Error("Custody did not confirm an expiring Stripe verification-link copy.");
        const expiresAt = Date.parse(created.expiresAt);
        if (!Number.isFinite(expiresAt) || expiresAt <= now() || expiresAt > now() + input.ttlSeconds * 1000 + 60_000) {
          const tokenBytes = Buffer.from(created.token, "utf8");
          await custodyRequest({ operation: "revoke-host-copy", connection: linkConfig.connection, threadId: input.threadId,
            jobId: input.jobId, copyId: created.copyId, token: tokenBytes.toString("utf8") }).catch(() => undefined);
          tokenBytes.fill(0);
          throw new Error("Custody returned an invalid Stripe verification-link copy expiry.");
        }
        lease = { ...input, after: linkAfter, codesConnection: linkConfig.connection, expiresAt, copyId: created.copyId,
          identityId: created.identityId, tokenBytes: Buffer.from(created.token, "utf8"), state: "ready" };
      } else if (input.flow === "stripe-dashboard") {
        const config = purposeConfig?.stripe;
        if (!config || input.accountRef !== config.accountRef || !isStripeOrigin(input.origin) || input.kind === "code")
          throw new Error("The configured Stripe dashboard lease is invalid.");
        const loginItem = config.vaultPaths.login;
        const path = loginItem ?? (input.kind === "identifier" ? config.vaultPaths.email!
          : input.kind === "password" ? config.vaultPaths.password! : config.vaultPaths.totpSecret!);
        lease = { ...input, path,
          ...(loginItem ? { vaultAction: input.kind === "totp" ? "totp:code" as const : "reveal" as const,
            ...(input.kind !== "totp" ? { vaultField: input.kind === "password" ? "password" as const : config.vaultPaths.identifierField ?? "email" as const } : {}) } : {}),
          after: new Date(now()).toISOString(), expiresAt: now() + input.ttlSeconds * 1000, state: "ready" };
      } else if (input.flow === "apple-sign-in" && purposeConfig?.apple && input.accountRef === purposeConfig.apple.accountRef && isAppleOrigin(input.origin) &&
          (input.kind === "identifier" || input.kind === "password")) {
        const apple = purposeConfig.apple;
        lease = { ...input, path: input.kind === "identifier" ? apple.vaultPaths.email : apple.vaultPaths.password,
          after: new Date(now()).toISOString(), expiresAt: now() + input.ttlSeconds * 1000, state: "ready" };
      } else if (input.flow === "apple-sign-in" && purposeConfig?.apple && input.accountRef === purposeConfig.apple.accountRef && isAppleOrigin(input.origin) && input.kind === "code") {
        const apple = purposeConfig.apple;
        const codes = apple.codes;
        if (!validCodeFilter(codes)) throw new ComputerUseHumanStepRequired("Apple's codes-only inbox is not configured; stop and request the verification code from the account owner.");
        const codeAfter = input.codeAfter;
        if (!codeAfter || !Number.isFinite(Date.parse(codeAfter)) || Date.parse(codeAfter) > now() || input.ttlSeconds < 60)
          throw new Error("The Apple code lease has no valid sign-in submit time or sufficient remaining lifetime.");
        const mintMinutes = Math.max(1, Math.min(15, Math.floor(input.ttlSeconds / 60)));
        reserve();
        const created = await custodyRequest({ operation: "connect-host", connection: codes.connection,
          threadId: input.threadId, jobId: input.jobId, minutes: mintMinutes });
        if (typeof created.token !== "string" || created.token.length < 16 || created.token.length > 8192 ||
          typeof created.copyId !== "string" || !/^[0-9a-f-]{36}$/i.test(created.copyId) ||
          typeof created.identityId !== "string" || typeof created.expiresAt !== "string")
          throw new Error("Custody did not confirm an expiring codes-only copy.");
        const expiresAt = Date.parse(created.expiresAt);
        if (!Number.isFinite(expiresAt) || expiresAt <= now() || expiresAt > now() + input.ttlSeconds * 1000 + 60_000) {
          const tokenBytes = Buffer.from(created.token, "utf8");
          await custodyRequest({ operation: "revoke-host-copy", connection: codes.connection, threadId: input.threadId,
            jobId: input.jobId, copyId: created.copyId, token: tokenBytes.toString("utf8") }).catch(() => undefined);
          tokenBytes.fill(0);
          throw new Error("Custody returned an invalid private-copy expiry.");
        }
        lease = { ...input, after: codeAfter, codesConnection: codes.connection, expiresAt, copyId: created.copyId,
          identityId: created.identityId, tokenBytes: Buffer.from(created.token, "utf8"), state: "ready" };
      } else throw new Error("The computer-use purpose, account or origin is not configured.");
      const providerHandle = crypto.randomBytes(32).toString("base64url");
      if (!ledger?.get(issuanceId)) reserve();
      try { ledger?.complete(issuanceId, providerHandle, lease.copyId); }
      catch (cause) {
        try { if (!lease.copyId) ledger?.markNoLease(issuanceId); }
        catch { /* the pending record remains conservative evidence for reconciliation */ }
        finally { lease.tokenBytes?.fill(0); }
        throw new ComputerUseSecretProviderFailure("unknown", undefined, cause);
      }
      leases.set(providerHandle, lease);
      return { providerHandle, expiresAt: new Date(lease.expiresAt).toISOString() };
    },

    async consume(providerHandle, signal) {
      const lease = leases.get(providerHandle);
      if (!lease || lease.state !== "ready") throw new ComputerUseSecretProviderFailure("provider_lease_expired");
      if (lease.expiresAt <= now()) throw new ComputerUseSecretProviderFailure("provider_lease_expired");
      lease.state = "consumed";
      lease.lookupAbort = new AbortController();
      const lookupSignal = signal ? AbortSignal.any([signal, lease.lookupAbort.signal]) : lease.lookupAbort.signal;
      const lookupMail = async (path: string, token: string, filters: Record<string, unknown>, immediate = false) => {
        // The Codex MCP timeout also reserves time for setup and copy cleanup around this wait.
        const deadline = Math.min(now() + 180_000, lease.expiresAt);
        let lastResult: Record<string, unknown> = { status: "pending", reason: "no_mail_after" };
        let first = true;
        while (first || deadline - now() > 15_000) {
          signal?.throwIfAborted();
          if (leases.get(providerHandle) !== lease || lease.state !== "consumed") throw new ComputerUseSecretProviderFailure("provider_lease_expired");
          const remaining = Math.floor(deadline - now());
          if (remaining <= 0) throw new ComputerUseSecretProviderFailure("provider_lease_expired");
          // An immediate lookup asks about mail already stored and never waits for more.
          const timeoutMs = immediate ? 0 : Math.max(0, Math.min(60_000, remaining - 15_000));
          first = false;
          let response: Response;
          try {
            const timeout = AbortSignal.timeout(Math.min(remaining, timeoutMs + 15_000));
            response = await request(path, { method: "POST", redirect: "error", signal: AbortSignal.any([timeout, lookupSignal]),
              headers: { ...privateHeaders(token), Origin: "https://actas.dev" }, body: JSON.stringify({ ...filters, timeoutMs }) });
          } catch (cause) {
            if (lease.lookupAbort?.signal.aborted) throw new ComputerUseSecretProviderFailure("provider_lease_expired");
            throw new ComputerUseSecretProviderFailure("mail_lookup_unavailable", undefined, cause);
          }
          const payload = await privateResponseObject(response, "mail_lookup_rejected", "mail_lookup_unavailable");
          if (leases.get(providerHandle) !== lease || lease.state !== "consumed") throw new ComputerUseSecretProviderFailure("provider_lease_expired");
          const value = payload.data ?? payload.result;
          if (typeof value !== "object" || value === null || Array.isArray(value)) return payload;
          lastResult = value as Record<string, unknown>;
          const retry = lastResult.status !== "matched" && (lastResult.reason === "no_mail_after" ||
            (lastResult.status === "pending" && lastResult.reason == null));
          if (!retry || immediate) return payload;
          if (deadline - now() <= 15_000) return { data: { ...lastResult, reason: "no_mail_after" } };
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => { clearTimeout(timer); reject(lease.lookupAbort?.signal.aborted ? new ComputerUseSecretProviderFailure("provider_lease_expired") : lookupSignal.reason); };
            const timer = setTimeout(() => { lookupSignal.removeEventListener("abort", onAbort); resolve(); }, Math.min(2_000, Math.max(0, deadline - now() - 15_000)));
            lookupSignal.addEventListener("abort", onAbort, { once: true });
            if (lookupSignal.aborted) onAbort();
          });
        }
        return { data: { ...lastResult, reason: "no_mail_after" } };
      };
      if (lease.kind === "totp") {
        if (lease.vaultAction === "totp:code") {
          const code = await vaultRead(lease.threadId, lease.path!, "totp:code");
          if (lease.expiresAt <= now()) { code.fill(0); throw new ComputerUseSecretProviderFailure("provider_lease_expired"); }
          return code;
        }
        const secret = await vaultRead(lease.threadId, lease.path!);
        try {
          if (lease.expiresAt <= now()) throw new ComputerUseSecretProviderFailure("provider_lease_expired");
          return totpBytes(secret, now());
        } finally { secret.fill(0); }
      }
      if (lease.kind === "verification-link") {
        const siteVerification = lease.flow === "site-sign-in" ? lease.siteConfig?.verification : undefined;
        const linkConfig = lease.flow === "site-sign-in" && siteVerification?.kind === "link"
          ? siteVerification : purposeConfig?.stripe?.verificationLink;
        if (!linkConfig || !lease.tokenBytes || !lease.after) throw new ComputerUseSecretProviderFailure("mail_copy_unavailable");
        const token = Buffer.from(lease.tokenBytes).toString("utf8");
        const payload = await lookupMail(`https://actas.dev/api/v1/emails/${encodeURIComponent(linkConfig.inboxId)}/link`, token,
          { sender: linkConfig.sender, subject: linkConfig.subject, after: lease.after, urlHost: linkConfig.urlHost, urlPathPrefix: linkConfig.urlPathPrefix });
        const resultValue = payload.data ?? payload.result;
        // Each rejection names which check failed (never the URL) so a failed link is diagnosable without a retry.
        const invalidLink = (code: string) => new ComputerUseSecretProviderFailure("mail_result_invalid", undefined, { code });
        if (typeof resultValue !== "object" || resultValue === null || Array.isArray(resultValue)) throw invalidLink("LINK_RESULT_SHAPE");
        const result = resultValue as Record<string, unknown>;
        // ActAs says why nothing matched (no new mail, a sender that failed its check, another sender or subject).
        const missReasons = ["no_mail_after", "sender_unverified", "sender_mismatch", "subject_mismatch"];
        if (result.status !== "matched")
          throw invalidLink(missReasons.includes(String(result.reason)) ? `LINK_${String(result.reason).toUpperCase()}` : "LINK_NOT_MATCHED");
        if (typeof result.url !== "string" || typeof result.receivedAt !== "string" || !Number.isFinite(Date.parse(result.receivedAt))) throw invalidLink("LINK_RESULT_SHAPE");
        if (Date.parse(result.receivedAt) < Date.parse(lease.after)) throw invalidLink("LINK_BEFORE_REQUEST");
        if (Date.parse(result.receivedAt) > now() + 5000) throw invalidLink("LINK_FROM_FUTURE");
        if (!isScopedVerificationUrl(result.url, linkConfig.urlHost, linkConfig.urlPathPrefix)) throw invalidLink("LINK_OUT_OF_SCOPE");
        if (lease.expiresAt <= now()) throw new ComputerUseSecretProviderFailure("provider_lease_expired");
        return Buffer.from(result.url, "utf8");
      }
      if (lease.kind !== "code") {
        const bytes = await vaultRead(lease.threadId, lease.path!, lease.vaultAction ?? "read", lease.vaultField);
        if (lease.expiresAt <= now()) { bytes.fill(0); throw new Error("The host secret lease expired during lookup."); }
        return bytes;
      }
      const siteVerification = lease.flow === "site-sign-in" ? lease.siteConfig?.verification : undefined;
      const apple: ApplePurposeConfig | undefined = lease.flow === "apple-sign-in" ? purposeConfig?.apple : undefined;
      const codes = lease.flow === "site-sign-in" && siteVerification?.kind === "code" ? siteVerification : apple?.codes;
      if (!codes || !lease.tokenBytes) throw new ComputerUseSecretProviderFailure("mail_copy_unavailable");
      const token = Buffer.from(lease.tokenBytes).toString("utf8");
      // A site entry says how many digits its mailed code has; Apple's and the default stay 6.
      const codeLength = siteVerification?.kind === "code" ? siteVerification.codeLength : undefined;
      const codesPath = `https://actas.dev/api/v1/emails/${encodeURIComponent(codes.inboxId)}/code`;
      const codesFilters = { sender: codes.sender, subject: codes.subject,
        after: lease.machineId === "turnless-browser" ? new Date(Date.parse(lease.after) - 5000).toISOString() : lease.after };
      const resultOf = (payload: Record<string, unknown>) => {
        const data = payload.data ?? payload.result;
        return typeof data === "object" && data !== null && !Array.isArray(data) ? data as Record<string, unknown> : payload;
      };
      const payload = await lookupMail(codesPath, token, { ...codesFilters, codePattern: codeLengthPattern(codeLength) });
      const result = resultOf(payload);
      const inboxQuery = safeInboxQuery(result.inboxQuery);
      // ActAs answers subject_mismatch when a {code} subject carries a code of another length. Ask once more for any
      // 4-12 digits; a match means the length was the miss, and only its length is kept (the code is zeroed unread).
      if (result.status !== "matched" && result.reason === "subject_mismatch" && (codes.subject ?? "").includes("{code}") &&
          codeLengthPattern(codeLength) !== "\\d{4,12}") {
        const wider = await lookupMail(codesPath, token, { ...codesFilters, codePattern: "\\d{4,12}" }, true).then(resultOf, () => undefined);
        if (wider?.status === "matched" && typeof wider.code === "string") {
          const other = Buffer.from(wider.code, "utf8");
          const digits = /^\d{4,12}$/.test(wider.code) ? other.byteLength : undefined;
          other.fill(0);
          if (digits !== undefined && !codeHasAcceptedShape(wider.code, codeLength))
            throw new ComputerUseSecretProviderFailure("mail_code_unavailable", inboxQuery, { code: "CODE_LENGTH_NOT_ACCEPTED" }, undefined, digits);
        }
      }
      if (result.status !== "matched" || typeof result.code !== "string" || !codeHasAcceptedShape(result.code, codeLength) ||
        typeof result.receivedAt !== "string" || !Number.isFinite(Date.parse(result.receivedAt)))
        throw new ComputerUseSecretProviderFailure(result.status === "matched" ? "mail_result_invalid" : "mail_code_unavailable", inboxQuery,
          result.status !== "matched" && ["no_mail_after", "sender_unverified", "sender_mismatch", "subject_mismatch", "no_text_part", "no_pattern_match", "message_held"].includes(String(result.reason))
            ? { code: `CODE_${String(result.reason).toUpperCase()}` } : undefined);
      if (lease.machineId === "turnless-browser" && Date.parse(result.receivedAt as string) < Date.parse(lease.after) - 5000)
        throw new ComputerUseSecretProviderFailure("mail_result_invalid", undefined, { code: "CODE_BEFORE_REQUEST" });
      if (lease.machineId === "turnless-browser" && Date.parse(result.receivedAt as string) > now() + 5000)
        throw new ComputerUseSecretProviderFailure("mail_result_invalid", undefined, { code: "CODE_FROM_FUTURE" });
      const bytes = Buffer.from(result.code, "utf8");
      if (lease.expiresAt <= now()) { bytes.fill(0); throw new ComputerUseSecretProviderFailure("provider_lease_expired"); }
      return bytes;
    },

    async revoke(providerHandle) {
      const lease = leases.get(providerHandle);
      if (!lease) return true;
      lease.state = "revoking";
      lease.lookupAbort?.abort();
      if ((lease.kind !== "code" && lease.kind !== "verification-link") || !lease.copyId || !lease.tokenBytes) {
        leases.delete(providerHandle);
        ledger?.markRevoked(providerHandle);
        return true; // Vault reveal is an in-memory value, with no upstream credential copy.
      }
      const token = Buffer.from(lease.tokenBytes).toString("utf8");
      // ActAs can briefly accept a just-deleted token (seen once: unconfirmed at open, absent at stop 12s later),
      // so re-check before calling the revoke unconfirmed. Deleting an already-deleted copy is idempotent.
      for (const delayMs of [0, ...revokeRetryDelaysMs]) {
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        try {
          const result = await custodyRequest({ operation: "revoke-host-copy", connection: lease.codesConnection,
            threadId: lease.threadId, jobId: lease.jobId, copyId: lease.copyId, token });
          if (result.revoked === true && result.provider401 === true) {
            lease.tokenBytes.fill(0);
            leases.delete(providerHandle);
            ledger?.markRevoked(providerHandle);
            return true;
          }
        } catch { /* retry below */ }
      }
      return false;
    },
  };
}
