// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { base64, pemBody } from "./signing.ts";

/**
 * Apple Push Notification service over HTTP/2 (Workers' fetch negotiates it).
 * A provider token (ES256 JWT) is valid for up to an hour; reuse one for 50 minutes.
 */
export interface ApnsConfig {
  readonly keyP8: string;
  readonly keyId: string;
  readonly teamId: string;
  readonly topic: string;
}

export type ApnsEnvironment = "production" | "sandbox";

const TOKEN_REUSE_MS = 50 * 60_000;
const encoder = new TextEncoder();
let cachedToken: {
  readonly key: string;
  readonly token: string;
  readonly issuedAt: number;
} | null = null;

const base64Url = (bytes: ArrayBuffer | Uint8Array) =>
  base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const jsonBase64Url = (value: unknown) => base64Url(encoder.encode(JSON.stringify(value)));

export async function providerToken(config: ApnsConfig, now: number): Promise<string> {
  const cacheKey = `${config.teamId}:${config.keyId}`;
  if (
    cachedToken &&
    cachedToken.key === cacheKey &&
    now >= cachedToken.issuedAt &&
    now - cachedToken.issuedAt < TOKEN_REUSE_MS
  )
    return cachedToken.token;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemBody(config.keyP8),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const issuedAt = Math.floor(now / 1000);
  const unsigned = `${jsonBase64Url({ alg: "ES256", kid: config.keyId })}.${jsonBase64Url({
    iss: config.teamId,
    iat: issuedAt,
  })}`;
  // WebCrypto ECDSA signatures are already the raw r||s form JWS wants.
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    encoder.encode(unsigned),
  );
  const token = `${unsigned}.${base64Url(signature)}`;
  cachedToken = { key: cacheKey, token, issuedAt: now };
  return token;
}

export interface PushMessage {
  /** Short and content-free, e.g. "You have a question" or "Done: Ship the nightly build". */
  readonly title: string;
  /** Identifiers the app uses to open the right screen; never message text. */
  readonly data: Readonly<Record<string, string>>;
  readonly badge?: number;
  readonly collapseId?: string;
}

/** The APNs JSON payload: an alert title, the badge and the IDs, nothing else. */
export function apnsPayload(message: PushMessage): string {
  return JSON.stringify({
    aps: {
      alert: { title: message.title.slice(0, 120) },
      sound: "default",
      ...(message.badge === undefined ? {} : { badge: message.badge }),
    },
    ...message.data,
  });
}

export type SendResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: number;
      readonly reason: string;
      readonly unregistered: boolean;
    };

export async function sendPush(input: {
  readonly config: ApnsConfig;
  readonly deviceToken: string;
  readonly environment: ApnsEnvironment;
  readonly message: PushMessage;
  readonly now: number;
  readonly fetcher?: typeof fetch;
}): Promise<SendResult> {
  const host =
    input.environment === "sandbox"
      ? "https://api.sandbox.push.apple.com"
      : "https://api.push.apple.com";
  const response = await (input.fetcher ?? fetch)(`${host}/3/device/${input.deviceToken}`, {
    method: "POST",
    headers: {
      authorization: `bearer ${await providerToken(input.config, input.now)}`,
      "apns-topic": input.config.topic,
      "apns-push-type": "alert",
      "apns-priority": "10",
      ...(input.message.collapseId
        ? { "apns-collapse-id": input.message.collapseId.slice(0, 64) }
        : {}),
      "content-type": "application/json",
    },
    body: apnsPayload(input.message),
  });
  if (response.ok) return { ok: true };
  let reason = "unknown";
  try {
    reason = ((await response.json()) as { reason?: string }).reason ?? reason;
  } catch {
    // APNs always sends a JSON reason on error; keep "unknown" if it didn't.
  }
  return {
    ok: false,
    status: response.status,
    reason,
    // The token is no longer valid for this app: the Mac should forget it.
    unregistered:
      response.status === 410 || reason === "BadDeviceToken" || reason === "Unregistered",
  };
}
