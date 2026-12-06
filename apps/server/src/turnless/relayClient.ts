// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { TURNLESS_DOMAINS } from "@t3tools/contracts";
import { macIdFromPublicKey, signRequest } from "../../../../turnless/relay/src/signing.ts";

/**
 * Calls the brand relay as this Mac, signed with the server's Ed25519 environment key
 * (the same signing code the Worker verifies with). See turnless/relay/README.md.
 */
export const DEFAULT_RELAY_ORIGIN = TURNLESS_DOMAINS.relay
  ? `https://${TURNLESS_DOMAINS.relay}`
  : "";

export interface RelayIdentity {
  readonly origin: string;
  /** SHA-256 of the public key: the only name the relay knows this Mac by. */
  readonly macId: string;
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
}

/** The relay identity for this Mac's environment key pair. */
export async function relayIdentity(input: {
  readonly origin: string;
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
}): Promise<RelayIdentity> {
  return { ...input, macId: await macIdFromPublicKey(input.publicKeyPem) };
}

export class RelayRequestError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(`Turnless relay refused the request (${status} ${code}).`);
    this.status = status;
    this.code = code;
  }
}

async function call<T>(
  identity: RelayIdentity,
  path: string,
  body: unknown,
  fetcher: typeof fetch,
): Promise<T> {
  const text = JSON.stringify(body);
  const headers = await signRequest({
    privateKeyPem: identity.privateKeyPem,
    method: "POST",
    path,
    macId: identity.macId,
    body: text,
  });
  const response = await fetcher(`${identity.origin}${path}`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: text,
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok && response.status !== 502)
    throw new RelayRequestError(response.status, json.error ?? "unknown");
  return json;
}

/** Binds this environment to its key on first use; safe to repeat. */
export function registerMac(identity: RelayIdentity, fetcher: typeof fetch = fetch) {
  return call<{ ok: boolean; macId?: string }>(
    identity,
    "/v1/macs",
    { publicKey: identity.publicKeyPem },
    fetcher,
  );
}

/**
 * This Mac's relay-carried address (stable per Mac) and the socket its connector holds
 * open. The launch path: no tunnel or DNS record per Mac.
 */
export function requestEndpoint(identity: RelayIdentity, fetcher: typeof fetch = fetch) {
  // `allowed` is false while the relay won't carry this Mac (no plan on its account yet). An
  // older or self-hosted relay doesn't say; read a missing value as allowed.
  return call<{ ok: true; url: string; connectUrl: string; allowed?: boolean }>(
    identity,
    "/v1/endpoint",
    {},
    fetcher,
  );
}

/** This Mac's named tunnel (internal testing): a stable public URL and the token cloudflared runs with. */
export function requestTunnel(
  identity: RelayIdentity,
  port: number,
  fetcher: typeof fetch = fetch,
) {
  return call<{ ok: true; url: string; connectorToken: string }>(
    identity,
    "/v1/tunnel",
    { port },
    fetcher,
  );
}

export interface PushRequest {
  readonly deviceToken: string;
  readonly environment: "production" | "sandbox";
  readonly title: string;
  readonly data: Readonly<Record<string, string>>;
  readonly collapseId?: string;
  readonly badge?: number;
}

/** Sends one push. `unregistered` means the phone uninstalled or reset: forget the token. */
export function sendPush(
  identity: RelayIdentity,
  push: PushRequest,
  fetcher: typeof fetch = fetch,
) {
  return call<{ ok: boolean; error?: string; unregistered?: boolean }>(
    identity,
    "/v1/push",
    push,
    fetcher,
  );
}
