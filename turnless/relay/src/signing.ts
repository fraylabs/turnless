// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics globalDate:off - a Cloudflare Worker, not Effect code.
/**
 * Request signing between a Turnless Mac and relay.turnless.sh.
 *
 * Each Turnless server holds an Ed25519 key (PEM, SPKI/PKCS8). The relay knows a Mac
 * only by its Mac ID: the SHA-256 of that public key. An ID therefore can't be claimed
 * by anyone without the key, and the environment ID never reaches the relay.
 *
 * A request carries the Mac ID, a timestamp, a single-use nonce and a signature over a
 * canonical string. The relay refuses stale timestamps and any nonce it has seen before.
 */

export const SIGNATURE_HEADER = "x-turnless-signature";
export const MAC_ID_HEADER = "x-turnless-mac";
export const TIMESTAMP_HEADER = "x-turnless-timestamp";
export const NONCE_HEADER = "x-turnless-nonce";
/** Signed requests older or newer than this are refused; nonces are kept this long. */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;
/** base64url of a SHA-256: 43 characters. */
export const MAC_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

const encoder = new TextEncoder();

export function base64(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const base64Url = (bytes: ArrayBuffer | Uint8Array) =>
  base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function pemBody(pem: string): Uint8Array<ArrayBuffer> {
  return fromBase64(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""));
}

async function sha256Hex(body: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(body)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** This Mac's relay identity: base64url(SHA-256(SPKI DER of its public key)). */
export async function macIdFromPublicKey(spkiPem: string): Promise<string> {
  return base64Url(await crypto.subtle.digest("SHA-256", pemBody(spkiPem)));
}

/** method, path, Mac ID, timestamp, nonce and the body's SHA-256, one per line. */
export async function canonicalRequest(input: {
  readonly method: string;
  readonly path: string;
  readonly macId: string;
  readonly timestamp: string;
  readonly nonce: string;
  readonly body: string;
}): Promise<string> {
  return [
    input.method.toUpperCase(),
    input.path,
    input.macId,
    input.timestamp,
    input.nonce,
    await sha256Hex(input.body),
  ].join("\n");
}

export async function importPublicKey(spkiPem: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("spki", pemBody(spkiPem), { name: "Ed25519" }, false, ["verify"]);
}

export async function importPrivateKey(pkcs8Pem: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("pkcs8", pemBody(pkcs8Pem), { name: "Ed25519" }, false, ["sign"]);
}

const newNonce = () => base64Url(crypto.getRandomValues(new Uint8Array(18)));

/** Signs a request the way the Mac does; used by the server and by tests. */
export async function signRequest(input: {
  readonly privateKeyPem: string;
  readonly method: string;
  readonly path: string;
  readonly macId: string;
  readonly body: string;
  readonly now?: number;
  readonly nonce?: string;
}): Promise<Record<string, string>> {
  const timestamp = String(input.now ?? Date.now());
  const nonce = input.nonce ?? newNonce();
  const canonical = await canonicalRequest({ ...input, timestamp, nonce });
  const key = await importPrivateKey(input.privateKeyPem);
  const signature = await crypto.subtle.sign("Ed25519", key, encoder.encode(canonical));
  return {
    [MAC_ID_HEADER]: input.macId,
    [TIMESTAMP_HEADER]: timestamp,
    [NONCE_HEADER]: nonce,
    [SIGNATURE_HEADER]: base64(signature),
  };
}

export type VerifyResult =
  | {
      readonly ok: true;
      readonly macId: string;
      readonly nonce: string;
      readonly timestamp: number;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Checks headers, freshness, that the Mac ID is this key's hash, and the Ed25519
 * signature. Nonce reuse is the caller's check, against storage.
 */
export async function verifyRequest(input: {
  readonly headers: Headers;
  readonly method: string;
  readonly path: string;
  readonly body: string;
  readonly publicKeyPem: string;
  readonly now: number;
}): Promise<VerifyResult> {
  const macId = input.headers.get(MAC_ID_HEADER);
  const timestamp = input.headers.get(TIMESTAMP_HEADER);
  const nonce = input.headers.get(NONCE_HEADER);
  const signature = input.headers.get(SIGNATURE_HEADER);
  if (!macId || !timestamp || !nonce || !signature) return { ok: false, reason: "unsigned" };
  if (!MAC_ID_PATTERN.test(macId) || !NONCE_PATTERN.test(nonce))
    return { ok: false, reason: "malformed" };
  const at = Number(timestamp);
  if (!/^\d{1,16}$/.test(timestamp) || Math.abs(input.now - at) > MAX_CLOCK_SKEW_MS)
    return { ok: false, reason: "stale" };
  let key: CryptoKey;
  let signatureBytes: Uint8Array<ArrayBuffer>;
  try {
    if ((await macIdFromPublicKey(input.publicKeyPem)) !== macId)
      return { ok: false, reason: "key-mismatch" };
    key = await importPublicKey(input.publicKeyPem);
    signatureBytes = fromBase64(signature);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const canonical = await canonicalRequest({
    method: input.method,
    path: input.path,
    macId,
    timestamp,
    nonce,
    body: input.body,
  });
  const valid = await crypto.subtle.verify(
    "Ed25519",
    key,
    signatureBytes,
    encoder.encode(canonical),
  );
  return valid ? { ok: true, macId, nonce, timestamp: at } : { ok: false, reason: "bad-signature" };
}
