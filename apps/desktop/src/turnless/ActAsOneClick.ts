// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalTimers:off globalDate:off - Electron main owns private device authorization and PKCE.
import { createHash, randomBytes } from "node:crypto";
import { DeviceApprovalStopped, DevicePollTransportError, waitForDeviceApproval } from "./ActAsDevicePolling.ts";
export type ConnectStatus = {
  state: "disconnected" | "awaiting-consent" | "connecting" | "connected" | "cancelled" | "failed" | "uncertain";
  message: string; userCode?: string; verificationUri?: string;
};
export type ManagementConnection = {
  version: 1; kind: "management"; apiUrl: string; ownerId: string; managementId: string; token: string; expiresAt?: number;
};
const ORIGIN = "https://actas.dev";
const APPROVE = ORIGIN + "/app/connect/turnless";
const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Invalid response.");
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const next = await reader.read(); if (next.done) break;
      size += next.value.length;
      if (size > 32768) throw new Error("Invalid response.");
      chunks.push(next.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { chunks.forEach(chunk => chunk.fill(0)); await reader.cancel().catch(() => {}); }
}
export function decodeDeviceStart(value: unknown) {
  const data = plain(value) ? value.data : undefined;
  if (!plain(data) || typeof data.deviceCode !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(data.deviceCode) ||
      typeof data.userCode !== "string" || !/^[A-Z0-9]{4}-?[A-Z0-9]{4}$/.test(data.userCode) ||
      data.verificationUri !== APPROVE || typeof data.verificationUriComplete !== "string" ||
      data.expiresIn !== 300 || data.interval !== 5) throw new Error("Invalid device response.");
  const complete = new URL(data.verificationUriComplete);
  if (complete.origin + complete.pathname !== APPROVE || complete.username || complete.password || complete.hash ||
      [...complete.searchParams.keys()].length !== 1 || complete.searchParams.get("user_code") !== data.userCode)
    throw new Error("Invalid approval URL.");
  return { deviceCode: data.deviceCode, userCode: data.userCode, verificationUri: APPROVE,
    verificationUriComplete: complete.href, expiresIn: data.expiresIn, interval: data.interval };
}
export function decodeConnectResponse(value: unknown): ManagementConnection {
  const raw = plain(value) && plain(value.data) ? value.data.connection : undefined;
  const metadata = plain(value) && plain(value.data) ? value.data.management : undefined;
  if (!plain(raw) || raw.version !== 1 || raw.kind !== "management" || raw.apiUrl !== ORIGIN ||
    typeof raw.ownerId !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(raw.ownerId) ||
    typeof raw.managementId !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(raw.managementId) ||
    typeof raw.token !== "string" || raw.token.length < 16 || raw.token.length > 8192)
    throw new Error("Invalid connection response.");
  if (!plain(metadata) || metadata.id !== raw.managementId || metadata.ownerId !== raw.ownerId ||
    metadata.revokedAt !== null || typeof metadata.expiresAt !== "number" || !Number.isFinite(metadata.expiresAt) ||
    metadata.expiresAt <= Date.now() || !Array.isArray(metadata.scopes) ||
    !metadata.scopes.includes("secrets:reveal") || !metadata.scopes.includes("session:use"))
    throw new Error("Connection access is incomplete.");
  return { version: 1, kind: "management", apiUrl: ORIGIN, ownerId: raw.ownerId, managementId: raw.managementId, token: raw.token,
    ...(Number.isSafeInteger(metadata.expiresAt) ? { expiresAt: metadata.expiresAt } : {}) };
}
export function createActAsOneClick(options: {
  openExternal: (url: string) => Promise<void>;
  sourceManagementId: () => Promise<string | undefined>;
  expectedOwnerId?: () => Promise<string | undefined>;
  importConnection: (connection: ManagementConnection) => Promise<void>;
  unresolvedExchange?: () => Promise<boolean>;
  beginExchange?: (attemptFingerprint: string) => Promise<void>;
  finishExchange?: () => Promise<void>;
  isConnected?: () => boolean;
  fetch?: typeof fetch;
  now?: () => number;
  delay?: (ms: number, signal: AbortSignal) => Promise<void>;
}) {
  let status: ConnectStatus = { state: "disconnected", message: "Connect ActAs to manage agent access." };
  let busy = false, closed = false;
  let controller: AbortController | undefined;
  const now = options.now ?? Date.now;
  const uncertainStatus = (): ConnectStatus => ({ state: "uncertain", message: "Connection could not be confirmed. Reconcile it in ActAs before trying again." });
  async function post(path: string, body: string, signal: AbortSignal) {
    return (options.fetch ?? fetch)(ORIGIN + path, { method: "POST", redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      headers: { "Content-Type": "application/json" }, body });
  }
  return {
    async refresh() {
      if (status.state === "disconnected" && await options.unresolvedExchange?.()) status = uncertainStatus();
    },
    status: () => status.state === "disconnected" && options.isConnected?.()
      ? { state: "connected" as const, message: "ActAs connected. Manage agent access in ActAs." } : ({ ...status }),
    async start(): Promise<ConnectStatus> {
      if (closed || busy || status.state === "uncertain") return { ...status };
      busy = true; controller = new AbortController();
      const abort = controller;
      let verifier = randomBytes(32).toString("base64url"), deviceCode = "";
      status = { state: "connecting", message: "Opening ActAs…" };
      try {
        if (await options.unresolvedExchange?.()) { status = uncertainStatus(); busy = false; return { ...status }; }
        const source = await options.sourceManagementId();
        const expectedOwnerId = await options.expectedOwnerId?.();
        const response = await post("/api/turnless-connect/device", JSON.stringify({
          codeChallenge: createHash("sha256").update(verifier).digest("base64url"), codeChallengeMethod: "S256",
          ...(source ? { sourceManagementId: source } : {}),
          ...(expectedOwnerId ? { expectedOwnerId } : {}),
        }), abort.signal);
        if (!response.ok) throw new Error("Device authorization unavailable.");
        const device = decodeDeviceStart(await boundedJson(response));
        deviceCode = device.deviceCode; device.deviceCode = "";
        const expiresAt = now() + device.expiresIn * 1000;
        status = { state: "awaiting-consent", message: "Approve this code in ActAs. You can use another browser or your phone.",
          userCode: device.userCode, verificationUri: device.verificationUri };
        // An unavailable local browser does not prevent approval on another device.
        await options.openExternal(device.verificationUriComplete).catch(() => {});
        if (abort.signal.aborted) throw new DeviceApprovalStopped("cancelled");
        void (async () => {
          let marker = false, uncertain = false, recoveryUsed = false;
          const body = JSON.stringify({ deviceCode, codeVerifier: verifier });
          try {
            await waitForDeviceApproval({ intervalSeconds: device.interval, expiresAt, signal: abort.signal, now, ...(options.delay ? { delay: options.delay } : {}),
              poll: async signal => {
                if (!marker) {
                  await options.beginExchange?.(createHash("sha256").update(deviceCode).digest("hex")); marker = true;
                }
                let reply: Response, value: unknown;
                try { reply = await post("/api/turnless-connect/device/token", body, signal); value = await boundedJson(reply); }
                catch {
                  uncertain = true;
                  if (recoveryUsed) throw new Error("Uncertain exchange.");
                  recoveryUsed = true; throw new DevicePollTransportError();
                }
                if (reply.status === 200 || reply.status === 201) {
                  const connection = decodeConnectResponse(value);
                  if (expectedOwnerId && connection.ownerId !== expectedOwnerId) {
                    connection.token = ""; throw new Error("ActAs workspace differs from existing custody.");
                  }
                  try { await options.importConnection(connection); } finally { connection.token = ""; }
                  await options.finishExchange?.(); marker = false; return "approved";
                }
                const code = plain(value) ? value.error : undefined;
                if (reply.status === 400 && ["authorization_pending", "slow_down", "access_denied", "expired_token", "invalid_grant"].includes(String(code)) && !uncertain) {
                  await options.finishExchange?.(); marker = false;
                  if (code === "authorization_pending") return "pending";
                  if (code === "slow_down") return "slow_down";
                  if (code === "access_denied") return "denied";
                  if (code === "expired_token") return "expired";
                }
                throw new Error("Invalid token response.");
              } });
            status = { state: "connected", message: "ActAs connected. Manage agent access in ActAs." };
          } catch (error) {
            if (marker) status = uncertainStatus();
            else if (error instanceof DeviceApprovalStopped && ["cancelled", "denied"].includes(error.reason))
              status = { state: "cancelled", message: "Connection cancelled. Your existing access is unchanged." };
            else status = { state: "failed", message: "Connection expired or was declined. Connect again when ready." };
          } finally { verifier = ""; deviceCode = ""; busy = false; }
        })();
      } catch {
        verifier = ""; deviceCode = ""; busy = false;
        status = { state: abort.signal.aborted ? "cancelled" : "failed", message: "Could not start ActAs approval. Connect again when ready." };
      }
      return { ...status };
    },
    cancel() { controller?.abort(); return { ...status }; },
    close() { closed = true; controller?.abort(); },
  };
}
let host: ReturnType<typeof createActAsOneClick> | undefined;
export function setActAsOneClickHost(value: typeof host) { host = value; }
export async function actAsOneClick(action: "start" | "status" | "cancel"): Promise<ConnectStatus> {
  if (!host) return { state: "failed", message: "Connect ActAs from the Turnless Mac app." };
  await host.refresh();
  return action === "start" ? host.start() : action === "cancel" ? host.cancel() : host.status();
}
