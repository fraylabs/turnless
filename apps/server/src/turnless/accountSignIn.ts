// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { createHash, randomBytes } from "node:crypto";
// @effect-diagnostics nodeBuiltinImport:off - the OAuth redirect must bind an ephemeral loopback HTTP listener.
import { createServer, type Server } from "node:http";

import { GOOGLE_DESKTOP_CLIENT_JSON, TURNLESS_DOMAINS } from "@t3tools/contracts";

import { publishRelayKey, signRelayKey } from "../../../../turnless/relay/src/relayKeys.ts";

/**
 * Google sign-in for the Mac app. The Mac opens the system browser to Google with PKCE and a nonce,
 * receives the code on a loopback redirect, exchanges it for an ID token, and trades that token for
 * an accounts session at POST /v1/auth/google. The Mac then publishes its signed relay key with that
 * session so a phone signed into the same account can find it.
 *
 * The Desktop client ID and secret are embedded at build time from the vault (see
 * readGoogleDesktopClient), so swapping the Google client is a vault write and a rebuild, not a code change.
 */

export class AccountSignInError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** The plain-language reason a Mac sign-in failed, for the settings row. */
export const signInFailureReason = (cause: unknown): string => {
  const inner = cause instanceof AccountSignInError ? cause : (cause as { cause?: unknown } | null)?.cause;
  const code = inner instanceof AccountSignInError ? inner.code : "";
  if (code === "google_client_unconfigured") return "Google sign-in isn't set up in this build.";
  if (code === "accounts_unconfigured") return "Turnless accounts aren't set up in this build.";
  if (code === "google_sign_in_cancelled") return "Sign-in was cancelled.";
  if (code === "google_sign_in_timed_out") return "Sign-in timed out. Try again.";
  return "Couldn't sign in to Turnless. Try again.";
};

export interface GoogleDesktopClient {
  readonly clientId: string;
  readonly clientSecret: string;
}

const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";

const base64Url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

/**
 * The Desktop client embedded at build time (GOOGLE_DESKTOP_CLIENT_JSON, from the vault via
 * turnless/build.mjs). Pass a JSON string to read another one, such as in tests.
 */
export const readGoogleDesktopClient = (json: string = GOOGLE_DESKTOP_CLIENT_JSON): GoogleDesktopClient => {
  if (!json) throw new AccountSignInError("google_client_unconfigured");
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new AccountSignInError("google_client_unconfigured");
  }
  const { clientId, clientSecret } = (parsed ?? {}) as Record<string, unknown>;
  if (typeof clientId !== "string" || !clientId || typeof clientSecret !== "string" || !clientSecret)
    throw new AccountSignInError("google_client_unconfigured");
  return { clientId, clientSecret };
};

/** The accounts origin: TURNLESS_ACCOUNTS_ORIGIN, else the brand's accounts host. */
export const readAccountsOrigin = (
  env: NodeJS.ProcessEnv = process.env,
  brandHost: string | undefined = TURNLESS_DOMAINS.accounts,
): string => {
  const origin = env.TURNLESS_ACCOUNTS_ORIGIN?.trim() || (brandHost ? `https://${brandHost}` : "");
  if (!origin) throw new AccountSignInError("accounts_unconfigured");
  return origin;
};

export interface AuthorizationRequest {
  readonly url: string;
  readonly verifier: string;
  readonly nonce: string;
  readonly state: string;
}

/** One sign-in attempt's PKCE verifier, nonce, and state, plus the Google URL that starts it. */
export const buildAuthorizationRequest = (input: {
  readonly client: GoogleDesktopClient;
  readonly redirectUri: string;
}): AuthorizationRequest => {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  const nonce = base64Url(randomBytes(16));
  const state = base64Url(randomBytes(16));
  const url = new URL(GOOGLE_AUTHORIZE);
  url.search = new URLSearchParams({
    client_id: input.client.clientId,
    redirect_uri: input.redirectUri,
    response_type: "code",
    scope: "openid email profile",
    code_challenge: challenge,
    code_challenge_method: "S256",
    nonce,
    state,
    prompt: "select_account",
  }).toString();
  return { url: url.href, verifier, nonce, state };
};

/** Exchanges the loopback authorization code for Google's ID token. */
export const exchangeGoogleCode = async (input: {
  readonly client: GoogleDesktopClient;
  readonly code: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly fetch?: typeof fetch | undefined;
}): Promise<string> => {
  const send = input.fetch ?? fetch;
  const response = await send(GOOGLE_TOKEN, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: input.code,
      client_id: input.client.clientId,
      client_secret: input.client.clientSecret,
      redirect_uri: input.redirectUri,
      grant_type: "authorization_code",
      code_verifier: input.verifier,
    }).toString(),
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await response.json().catch(() => ({}))) as { id_token?: unknown };
  if (!response.ok || typeof body.id_token !== "string")
    throw new AccountSignInError("google_token_exchange_failed");
  return body.id_token;
};

export interface AccountSession {
  readonly session: string;
  readonly accountId: string;
  readonly expiresAt: string;
}

/**
 * The email address in a Google ID token, for showing who is signed in. Accounts verifies the token;
 * this only reads the claim, so it is never used to decide access.
 */
export const emailFromIdToken = (idToken: string): string | null => {
  try {
    const claims = JSON.parse(
      Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8"),
    ) as {
      email?: unknown;
    };
    return typeof claims.email === "string" && claims.email.includes("@") ? claims.email : null;
  } catch {
    return null;
  }
};

/** What this Mac keeps after a sign-in. Older stores hold only the origin and session. */
export interface StoredAccount {
  readonly accountsOrigin: string;
  readonly session: string;
  readonly email?: string | null;
  readonly expiresAt?: string | null;
}

/** The stored account while its session is still good; an expired session reads as signed out. */
export const liveAccount = (stored: StoredAccount | null, nowMs: number): StoredAccount | null => {
  if (
    stored === null ||
    typeof stored.session !== "string" ||
    typeof stored.accountsOrigin !== "string"
  )
    return null;
  const expires = stored.expiresAt ? Date.parse(stored.expiresAt) : Number.NaN;
  return Number.isFinite(expires) && expires <= nowMs ? null : stored;
};

/** The signed-in state the sidebar's account button shows. */
export const accountState = (
  stored: StoredAccount | null,
  nowMs: number,
): { readonly signedIn: boolean; readonly email: string | null } => {
  const live = liveAccount(stored, nowMs);
  return { signedIn: live !== null, email: live?.email ?? null };
};

/** Trades a Google ID token for an accounts session. The nonce must match the one sent to Google. */
export const signInWithGoogle = async (input: {
  readonly accountsOrigin: string;
  readonly idToken: string;
  readonly nonce: string;
  readonly deviceName: string;
  readonly fetch?: typeof fetch | undefined;
}): Promise<AccountSession> => {
  const send = input.fetch ?? fetch;
  const response = await send(new URL("/v1/auth/google", input.accountsOrigin), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      idToken: input.idToken,
      nonce: input.nonce,
      device: { name: input.deviceName, platform: "macos" },
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await response.json().catch(() => ({}))) as Partial<AccountSession> & { error?: string };
  if (!response.ok || typeof body.session !== "string" || typeof body.accountId !== "string")
    throw new AccountSignInError(body.error ?? `accounts_sign_in_failed_${response.status}`);
  return { session: body.session, accountId: body.accountId, expiresAt: String(body.expiresAt) };
};

/** Waits on 127.0.0.1 for Google's redirect and resolves with the code and state it carries. */
export const receiveAuthorizationCode = (input: {
  readonly path: string;
  readonly timeoutMs: number;
}): Promise<{ readonly redirectUri: string; readonly code: Promise<{ code: string; state: string }>; readonly close: () => void }> =>
  new Promise((resolveStart, rejectStart) => {
    let finish: (value: { code: string; state: string }) => void;
    let fail: (error: Error) => void;
    const code = new Promise<{ code: string; state: string }>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const server: Server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== input.path) {
        response.writeHead(404).end();
        return;
      }
      const error = url.searchParams.get("error");
      const received = url.searchParams.get("code");
      const state = url.searchParams.get("state") ?? "";
      response.writeHead(200, { "content-type": "text/plain" }).end(
        error || !received ? "Sign-in was cancelled. You can close this tab." : "Signed in to Turnless. You can close this tab.",
      );
      if (error || !received) fail(new AccountSignInError("google_sign_in_cancelled"));
      else finish({ code: received, state });
      server.close();
    });
    server.once("error", rejectStart);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        rejectStart(new AccountSignInError("loopback_unavailable"));
        return;
      }
      // @effect-diagnostics globalTimers:off - this timer bounds the callback-based loopback listener lifetime.
      const timer = setTimeout(() => {
        fail(new AccountSignInError("google_sign_in_timed_out"));
        server.close();
      }, input.timeoutMs);
      code.finally(() => clearTimeout(timer)).catch(() => {});
      resolveStart({
        redirectUri: `http://127.0.0.1:${address.port}${input.path}`,
        code,
        close: () => server.close(),
      });
    });
  });

/**
 * One Google sign-in: open the browser, wait for the loopback redirect, exchange the code, and
 * sign in to accounts. The state check stops a redirect from another attempt being accepted here.
 */
export const signInWithGoogleInBrowser = async (input: {
  readonly client: GoogleDesktopClient;
  readonly accountsOrigin: string;
  readonly deviceName: string;
  readonly openUrl: (url: string) => Promise<void>;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch | undefined;
}): Promise<AccountSession & { readonly email: string | null }> => {
  const path = "/google-callback";
  const receiver = await receiveAuthorizationCode({ path, timeoutMs: input.timeoutMs ?? 5 * 60_000 });
  try {
    const request = buildAuthorizationRequest({ client: input.client, redirectUri: receiver.redirectUri });
    await input.openUrl(request.url);
    const { code, state } = await receiver.code;
    if (state !== request.state) throw new AccountSignInError("google_state_mismatch");
    const idToken = await exchangeGoogleCode({
      client: input.client,
      code,
      verifier: request.verifier,
      redirectUri: receiver.redirectUri,
      fetch: input.fetch,
    });
    const session = await signInWithGoogle({
      accountsOrigin: input.accountsOrigin,
      idToken,
      nonce: request.nonce,
      deviceName: input.deviceName,
      fetch: input.fetch,
    });
    return { ...session, email: emailFromIdToken(idToken) };
  } finally {
    receiver.close();
  }
};

/**
 * Publishes this Mac's relay key to accounts under the signed-in session. The Mac's Ed25519 identity
 * signs the X25519 key, so a phone can check the key it fetches came from this Mac.
 */
export const publishMacRelayKey = (input: {
  readonly accountsOrigin: string;
  readonly session: string;
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
  readonly relaySlug: string;
  readonly x25519Public: string;
  readonly fetch?: typeof fetch | undefined;
}): Promise<void> =>
  publishRelayKey({
    baseUrl: input.accountsOrigin,
    sessionToken: input.session,
    body: signRelayKey({
      publicKeyPem: input.publicKeyPem,
      privateKeyPem: input.privateKeyPem,
      relaySlug: input.relaySlug,
      x25519Public: input.x25519Public,
    }),
    fetch: input.fetch,
  });
