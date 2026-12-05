import * as SecureStore from "expo-secure-store";

import { loadOrCreatePhoneIdentity } from "../turnless/phoneIdentityStore.ts";
import { signPhoneKey } from "../turnless/phoneKeys.ts";

// Turnless accounts service. The session is the only
// phone-side account secret; it lives in the Keychain and is removed on sign-out and deletion.
const SESSION_KEY = "turnless.account.session.v1";

export type AccountSession = {
  readonly session: string;
  readonly accountId: string;
  readonly expiresAt: string;
  // Kept locally for display only; the service's verify reply does not include it.
  readonly email?: string;
};

export class AccountApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`Turnless account request failed: ${code}`);
  }
}

/** A short cause a person can read out when sign-in fails: the phone keeps no log to send. */
export function failureReason(error: unknown): string {
  if (error instanceof AccountApiError) return `${error.status} ${error.code}`;
  const text = error instanceof Error ? error.message : "";
  return text.trim().slice(0, 80) || "unknown";
}

export function accountsBaseUrl(): string {
  const url = process.env.EXPO_PUBLIC_TURNLESS_ACCOUNTS_URL?.trim();
  if (!url) throw new Error("Turnless accounts URL is not configured.");
  return url.replace(/\/+$/, "");
}

// Only set for private simulator/test builds that reach a preview accounts service.
// Never configure it for shipped builds.
function previewHeaders(): Record<string, string> {
  const secret = process.env.EXPO_PUBLIC_TURNLESS_PREVIEW_SECRET?.trim();
  return secret ? { "X-Turnless-Preview": secret } : {};
}

async function request<T>(
  path: string,
  init: { method: "GET" | "POST" | "PUT" | "DELETE"; body?: unknown; session?: string },
): Promise<T> {
  const response = await fetch(accountsBaseUrl() + path, {
    method: init.method,
    headers: {
      "Content-Type": "application/json",
      ...previewHeaders(),
      ...(init.session ? { Authorization: `Bearer ${init.session}` } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const code = typeof json.error === "string" ? json.error : "request_failed";
    throw new AccountApiError(response.status, code);
  }
  return json as T;
}

// Always 202 for valid input, so the screen shows the same code step for every address.
export async function startEmailSignIn(email: string): Promise<void> {
  await request("/v1/auth/start", { method: "POST", body: { email } });
}

export async function verifyEmailCode(input: {
  readonly email: string;
  readonly code: string;
  readonly deviceName: string;
  readonly platform: "ios";
}): Promise<AccountSession> {
  const result = await request<AccountSession>("/v1/auth/verify", {
    method: "POST",
    body: {
      email: input.email,
      code: input.code,
      device: { name: input.deviceName, platform: input.platform },
    },
  });
  const session: AccountSession = {
    session: result.session,
    accountId: result.accountId,
    expiresAt: result.expiresAt,
    email: input.email,
  };
  await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(session));
  await publishPhoneKey(session);
  return session;
}

// The native sheet (Apple or Google) returns an ID token. rawNonce is the nonce the app generated
// for that sheet; the service hashes it (Apple) or compares it (Google) against the token's claim.
export async function signInWithProvider(input: {
  readonly provider: "apple" | "google";
  readonly idToken: string;
  readonly rawNonce: string;
  readonly authorizationCode?: string;
  readonly deviceName: string;
}): Promise<AccountSession> {
  const result = await request<AccountSession>(`/v1/auth/${input.provider}`, {
    method: "POST",
    body: {
      idToken: input.idToken,
      nonce: input.rawNonce,
      ...(input.authorizationCode ? { authorizationCode: input.authorizationCode } : {}),
      device: { name: input.deviceName, platform: "ios" },
    },
  });
  const session: AccountSession = {
    session: result.session,
    accountId: result.accountId,
    expiresAt: result.expiresAt,
  };
  await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(session));
  await publishPhoneKey(session);
  return session;
}

// Publishes this phone's signed pairing key under the session, so every Mac on the account can
// link it. PUT is idempotent, so it runs after every sign-in.
export async function publishPhoneKey(session: AccountSession): Promise<void> {
  const body = signPhoneKey(await loadOrCreatePhoneIdentity());
  await request("/v1/phone-keys", { method: "PUT", body, session: session.session });
}

export async function readAccountSession(): Promise<AccountSession | null> {
  const raw = await SecureStore.getItemAsync(SESSION_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as AccountSession;
    if (typeof parsed.session === "string" && typeof parsed.accountId === "string") return parsed;
  } catch {
    // Fall through: an unreadable entry is treated as signed out and removed below.
  }
  await SecureStore.deleteItemAsync(SESSION_KEY);
  return null;
}

export async function signOutLocally(): Promise<void> {
  await SecureStore.deleteItemAsync(SESSION_KEY);
}

// Server-side deletion first; the local session is dropped only after the service confirms.
export async function deleteAccount(session: AccountSession): Promise<{
  readonly appStoreSubscriptionActive: boolean;
}> {
  const result = await request<{ ok: boolean; appStoreSubscriptionActive: boolean }>(
    "/v1/account",
    { method: "DELETE", session: session.session, body: { confirm: "delete" } },
  );
  await signOutLocally();
  return { appStoreSubscriptionActive: result.appStoreSubscriptionActive };
}

// StoreKit appAccountToken is the UUID suffix of acc_<UUID>.
export function appAccountTokenFor(session: AccountSession | null): string | undefined {
  if (!session?.accountId.startsWith("acc_")) return undefined;
  return session.accountId.slice(4);
}
