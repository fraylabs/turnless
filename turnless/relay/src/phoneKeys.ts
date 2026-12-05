// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";

import { phoneKeyMessage, relayMacId } from "./relayKeys.ts";

/**
 * A phone's pairing key, signed by the phone's own Ed25519 identity. A phone signed in to an account
 * publishes it, and every Mac on that account links the phone automatically: the account session is
 * the trust anchor, and the signature proves the key belongs to the phone that published it. The
 * phone ID is the base64url SHA-256 of the phone's Ed25519 SPKI key, exactly as a Mac ID is.
 */

/** One row of GET /v1/phone-keys, as the accounts Worker returns it. */
export interface PhoneKeyRecord {
  readonly phone_id: string;
  readonly ed25519_public: string;
  readonly x25519_public: string;
  readonly signature: string;
  readonly updated_at: number;
}

/** The body the accounts Worker's PUT /v1/phone-keys expects. */
export interface PhoneKeyBody {
  readonly phoneId: string;
  readonly ed25519Public: string;
  readonly x25519Public: string;
  readonly signature: string;
}

/** Signs a phone's X25519 pairing key with its Ed25519 identity. */
export const signPhoneKey = (input: {
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
  readonly x25519Public: string;
}): PhoneKeyBody => {
  const phoneId = relayMacId(input.publicKeyPem);
  const key = createPrivateKey(input.privateKeyPem);
  const signature = sign(null, Buffer.from(phoneKeyMessage(phoneId, input.x25519Public)), key);
  const spki = createPublicKey(input.publicKeyPem).export({ format: "der", type: "spki" });
  return {
    phoneId,
    ed25519Public: spki.toString("base64"),
    x25519Public: input.x25519Public,
    signature: signature.toString("base64"),
  };
};

/** Checks a fetched record the same way a phone checks a Mac's key. Returns true only when it verifies. */
export const verifyPhoneKeyRecord = (record: PhoneKeyRecord): boolean => {
  const spki = Buffer.from(record.ed25519_public, "base64");
  if (createHash("sha256").update(spki).digest("base64url") !== record.phone_id) return false;
  return verify(
    null,
    Buffer.from(phoneKeyMessage(record.phone_id, record.x25519_public)),
    { key: spki, format: "der", type: "spki" },
    Buffer.from(record.signature, "base64"),
  );
};

/** Publishes the phone's signed pairing key under the account session. */
export const publishPhoneKey = async (input: {
  readonly baseUrl: string;
  readonly sessionToken: string;
  readonly body: PhoneKeyBody;
  readonly fetch?: typeof fetch | undefined;
}): Promise<void> => {
  const send = input.fetch ?? fetch;
  const response = await send(new URL("/v1/phone-keys", input.baseUrl), {
    method: "PUT",
    headers: {
      authorization: `Bearer ${input.sessionToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(input.body),
  });
  if (!response.ok) throw new Error(`phone key publish failed: ${response.status}`);
};

/**
 * The phones a Mac should link: every signed-in phone whose key verifies, minus the ones the user has
 * removed. A removed phone stays removed even though its key is still on the account.
 */
export const fetchLinkablePhones = async (input: {
  readonly baseUrl: string;
  readonly sessionToken: string;
  readonly removedPhoneIds: readonly string[];
  readonly fetch?: typeof fetch | undefined;
}): Promise<readonly PhoneKeyRecord[]> => {
  const send = input.fetch ?? fetch;
  const response = await send(new URL("/v1/phone-keys", input.baseUrl), {
    method: "GET",
    headers: { authorization: `Bearer ${input.sessionToken}` },
  });
  if (!response.ok) throw new Error(`phone key fetch failed: ${response.status}`);
  const { keys } = (await response.json()) as { keys: PhoneKeyRecord[] };
  return keys.filter((k) => verifyPhoneKeyRecord(k) && !input.removedPhoneIds.includes(k.phone_id));
};
