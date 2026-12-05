// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";

import { base64UrlDecode, base64UrlEncode } from "./phoneKeys.ts";

/**
 * A Mac's signed relay key, checked in JS so it runs on Hermes. It mirrors turnless/relay/src/relayKeys.ts:
 * the Mac ID is the base64url SHA-256 of its Ed25519 SPKI key, and the signature covers the canonical JSON
 * of { macId, relaySlug, x25519Public }. A phone seals to the x25519Public only after this check passes,
 * and reaches the Mac at https://<relaySlug>-m.<zone>.
 */

/** One row of GET /v1/relay-keys, as the accounts Worker returns it. */
export interface RelayKeyRecord {
  readonly mac_id: string;
  readonly relay_slug: string;
  readonly ed25519_public: string;
  readonly x25519_public: string;
  readonly signature: string;
  readonly updated_at: number;
}

/** A relay key a phone has verified and may use. */
export interface VerifiedRelayKey {
  readonly macId: string;
  readonly relaySlug: string;
  readonly x25519Public: string;
}

/** Standard base64 as the Mac sends it: the URL-safe decoder accepts the same bytes once + and / are swapped. */
const base64Decode = (text: string): Uint8Array =>
  base64UrlDecode(text.replace(/\+/g, "-").replace(/\//g, "_"));

const SLUG_PATTERN = /^[a-z2-9]{12}$/;
/** Ed25519 SPKI is a 12-byte prefix before the 32 raw key bytes. */
const ED25519_SPKI_BYTES = 44;

/** Checks one record: the Mac ID is the hash of its key, and the signature covers its slug and X25519 key. */
export const verifyRelayKeyRecord = (record: RelayKeyRecord): VerifiedRelayKey | undefined => {
  if (!SLUG_PATTERN.test(record.relay_slug)) return undefined;
  const spki = base64Decode(record.ed25519_public);
  if (spki.length !== ED25519_SPKI_BYTES) return undefined;
  if (base64UrlEncode(sha256(spki)) !== record.mac_id) return undefined;
  const message = new TextEncoder().encode(
    JSON.stringify({ macId: record.mac_id, relaySlug: record.relay_slug, x25519Public: record.x25519_public }),
  );
  const ok = ed25519.verify(base64Decode(record.signature), message, spki.subarray(ED25519_SPKI_BYTES - 32));
  if (!ok) return undefined;
  return { macId: record.mac_id, relaySlug: record.relay_slug, x25519Public: record.x25519_public };
};

/** The relay keys on the account that verify. A record that fails any check is dropped, never used. */
export const fetchVerifiedRelayKeys = async (input: {
  readonly baseUrl: string;
  readonly sessionToken: string;
  readonly fetch?: typeof fetch | undefined;
}): Promise<readonly VerifiedRelayKey[]> => {
  const send = input.fetch ?? fetch;
  const response = await send(new URL("/v1/relay-keys", input.baseUrl), {
    method: "GET",
    headers: { authorization: `Bearer ${input.sessionToken}` },
  });
  if (!response.ok) throw new Error(`relay key fetch failed: ${response.status}`);
  const { keys } = (await response.json()) as { keys: RelayKeyRecord[] };
  return keys.flatMap((k) => {
    const verified = verifyRelayKeyRecord(k);
    return verified ? [verified] : [];
  });
};
