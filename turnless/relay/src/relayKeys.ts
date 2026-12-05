// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";

/**
 * The Mac's relay key, signed by its Ed25519 identity so the accounts service can store it and a
 * phone can check it. The accounts Worker verifies the same bytes: macId must be the base64url
 * SHA-256 of the Ed25519 SPKI key, and the signature covers the canonical JSON of
 * { macId, x25519Public }. Keys are published with the account's session token; the relay never
 * sees the X25519 private half.
 */

/** The body the accounts Worker's PUT /v1/relay-keys expects. */
export interface RelayKeyBody {
  readonly macId: string;
  readonly relaySlug: string;
  readonly ed25519Public: string;
  readonly x25519Public: string;
  readonly signature: string;
}

const base64Url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

/** The canonical bytes a phone pairing key's signature covers. */
export const phoneKeyMessage = (macId: string, x25519Public: string): string =>
  JSON.stringify({ macId, x25519Public });

/**
 * The canonical bytes a Mac's relay key signature covers. The relay slug is signed too, so the
 * accounts service and phones can trust the slug the Mac routes to.
 */
export const relayKeyMessage = (macId: string, relaySlug: string, x25519Public: string): string =>
  JSON.stringify({ macId, relaySlug, x25519Public });

/** The Ed25519 SPKI DER behind a PEM public key, and the Mac ID derived from it. */
const spkiOf = (publicKeyPem: string): Buffer => createPublicKey(publicKeyPem).export({ format: "der", type: "spki" });

export const relayMacId = (publicKeyPem: string): string =>
  base64Url(createHash("sha256").update(spkiOf(publicKeyPem)).digest());

/** Signs the Mac's X25519 relay public key with its Ed25519 identity. */
export const signRelayKey = (input: {
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
  readonly relaySlug: string;
  readonly x25519Public: string;
}): RelayKeyBody => {
  const macId = relayMacId(input.publicKeyPem);
  const key = createPrivateKey(input.privateKeyPem);
  const signature = sign(
    null,
    Buffer.from(relayKeyMessage(macId, input.relaySlug, input.x25519Public)),
    key,
  );
  return {
    macId,
    relaySlug: input.relaySlug,
    ed25519Public: spkiOf(input.publicKeyPem).toString("base64"),
    x25519Public: input.x25519Public,
    signature: signature.toString("base64"),
  };
};

/** One row of GET /v1/relay-keys, as the accounts Worker returns it. */
export interface RelayKeyRecord {
  readonly mac_id: string;
  readonly relay_slug: string;
  readonly ed25519_public: string;
  readonly x25519_public: string;
  readonly signature: string;
  readonly updated_at: number;
}

/**
 * Phones check the Mac's key themselves rather than trusting the accounts service: macId must be
 * the hash of the Ed25519 key, and the signature must cover the X25519 key the phone will use.
 */
export const verifyRelayKeyRecord = (record: RelayKeyRecord): boolean => {
  const spki = Buffer.from(record.ed25519_public, "base64");
  if (base64Url(createHash("sha256").update(spki).digest()) !== record.mac_id) return false;
  return verify(
    null,
    Buffer.from(relayKeyMessage(record.mac_id, record.relay_slug, record.x25519_public)),
    { key: spki, format: "der", type: "spki" },
    Buffer.from(record.signature, "base64"),
  );
};

/**
 * Fetches the signed-in account's published Mac keys and returns only the ones that verify. A
 * record that fails the check is dropped, so a phone never pairs with a key the Mac did not sign.
 */
export const fetchRelayKeys = async (input: {
  readonly baseUrl: string;
  readonly sessionToken: string;
  readonly fetch?: typeof fetch | undefined;
}): Promise<readonly RelayKeyRecord[]> => {
  const send = input.fetch ?? fetch;
  const response = await send(new URL("/v1/relay-keys", input.baseUrl), {
    method: "GET",
    headers: { authorization: `Bearer ${input.sessionToken}` },
  });
  if (!response.ok) throw new Error(`relay key fetch failed: ${response.status}`);
  const { keys } = (await response.json()) as { keys: RelayKeyRecord[] };
  return keys.filter(verifyRelayKeyRecord);
};

/**
 * Publishes the signed key to the accounts service with the account's session token. The fetch is
 * injectable so tests can run without a network.
 */
export const publishRelayKey = async (input: {
  readonly baseUrl: string;
  readonly sessionToken: string;
  readonly body: RelayKeyBody;
  readonly fetch?: typeof fetch | undefined;
}): Promise<void> => {
  const send = input.fetch ?? fetch;
  const response = await send(new URL("/v1/relay-keys", input.baseUrl), {
    method: "PUT",
    headers: {
      authorization: `Bearer ${input.sessionToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(input.body),
  });
  if (!response.ok) throw new Error(`relay key publish failed: ${response.status}`);
};
