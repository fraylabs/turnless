// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { gcm } from "@noble/ciphers/aes.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

import { base64UrlDecode, base64UrlEncode, type RandomBytes } from "./phoneKeys.ts";

/**
 * Phone-to-Mac envelope for relay traffic, in JS so it runs on Hermes. It mirrors
 * turnless/relay/src/e2e.ts byte for byte: X25519 key agreement, HKDF-SHA256 with an empty salt and
 * the "turnless-relay-e2e v1" info, then AES-256-GCM with a fresh 12-byte nonce. The envelope is the
 * JSON of { iv, ciphertext, tag } in base64url, so it can ride in a body or a text frame.
 */

const INFO = "turnless-relay-e2e v1";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface RelaySealed {
  readonly iv: string;
  readonly ciphertext: string;
  readonly tag: string;
}

/** Both sides derive the same 32-byte AES key from their X25519 private key and the peer's public key. */
export const deriveRelayKey = (privateKey: string, peerPublicKey: string): Uint8Array => {
  const peer = base64UrlDecode(peerPublicKey);
  if (peer.length !== KEY_BYTES) throw new Error("Peer public key must be 32 bytes.");
  const secret = x25519.getSharedSecret(base64UrlDecode(privateKey), peer);
  return hkdf(sha256, secret, new Uint8Array(0), new TextEncoder().encode(INFO), KEY_BYTES);
};

/**
 * AES-256-GCM seal with a fresh nonce from the caller's random source (the phone has no global
 * `crypto`). The auth tag is split off the end of the cipher output.
 */
export const sealRelay = (
  key: Uint8Array,
  plaintext: Uint8Array,
  randomBytes: RandomBytes,
): RelaySealed => {
  const iv = randomBytes(IV_BYTES);
  const out = gcm(key, iv).encrypt(plaintext);
  return {
    iv: base64UrlEncode(iv),
    ciphertext: base64UrlEncode(out.subarray(0, out.length - TAG_BYTES)),
    tag: base64UrlEncode(out.subarray(out.length - TAG_BYTES)),
  };
};

/** Throws when the key is wrong or the message was changed, so a tampered frame is never read. */
export const openRelay = (key: Uint8Array, sealed: RelaySealed): Uint8Array => {
  const ciphertext = base64UrlDecode(sealed.ciphertext);
  const tag = base64UrlDecode(sealed.tag);
  const joined = new Uint8Array(ciphertext.length + tag.length);
  joined.set(ciphertext, 0);
  joined.set(tag, ciphertext.length);
  return gcm(key, base64UrlDecode(sealed.iv)).decrypt(joined);
};

/** A sealed message as bytes: the JSON of RelaySealed. */
export const sealRelayBytes = (
  key: Uint8Array,
  plaintext: Uint8Array,
  randomBytes: RandomBytes,
): Uint8Array => new TextEncoder().encode(JSON.stringify(sealRelay(key, plaintext, randomBytes)));

/** Opens sealRelayBytes output. Throws on a malformed envelope, a wrong key or a changed message. */
export const openRelayBytes = (key: Uint8Array, sealed: Uint8Array): Uint8Array => {
  const parsed = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(sealed),
  ) as RelaySealed;
  return openRelay(key, parsed);
};

/**
 * Relay sessions, version 2: a fresh key for every phone session, safe against a future quantum
 * computer. Mirrors apps/server/src/turnless/relaySession.ts byte for byte. The phone offers a fresh
 * X25519 key and a fresh ML-KEM-768 key; the Mac answers with its own fresh X25519 key and an ML-KEM
 * ciphertext. The session key mixes the pairing key (so only this phone and that Mac can make it),
 * the fresh X25519 secret (old traffic stays shut if a pairing key leaks later) and the ML-KEM
 * secret (recorded traffic stays shut against a quantum computer). The fresh private halves are
 * dropped once the session key is made.
 */

const SESSION_INFO = "turnless-relay-e2e v2";
const SESSION_TRANSCRIPT_LABEL = "turnless-relay-e2e v2 transcript";
/** What the Mac seals in its answer. Must match RELAY_SESSION_CONFIRM in relaySession.ts. */
export const RELAY_SESSION_CONFIRM = "turnless-relay-e2e v2 confirm";
/** What a sealed offer says it is. Must match RELAY_SESSION_ASK in relaySession.ts. */
export const RELAY_SESSION_ASK = "turnless-relay-e2e v2 offer";
const MLKEM_SEED_BYTES = 64;

/**
 * What a session is for: the phone's requests, or one WebSocket. The Mac keeps the two apart, so a
 * relay can never pass one kind of traffic off as the other. Must match relaySession.ts.
 */
export type RelaySessionPurpose = "http" | "ws";

/** Sent sealed under the pairing key, so only this phone can start a session with the Mac. */
export interface RelaySessionOffer {
  readonly ask: typeof RELAY_SESSION_ASK;
  readonly purpose: RelaySessionPurpose;
  readonly x25519: string;
  readonly mlkem: string;
}

export interface RelaySessionStart {
  readonly offer: RelaySessionOffer;
  readonly x25519Private: Uint8Array;
  readonly x25519Public: Uint8Array;
  readonly mlkemPublic: Uint8Array;
  readonly mlkemSecret: Uint8Array;
}

export interface RelaySession {
  readonly session: string;
  readonly key: Uint8Array;
}

/** The phone's fresh keys for one session, from the caller's random source (Hermes has no `crypto`). */
export const startRelaySession = (
  randomBytes: RandomBytes,
  purpose: RelaySessionPurpose,
): RelaySessionStart => {
  const x25519Private = randomBytes(KEY_BYTES);
  const x25519Public = x25519.getPublicKey(x25519Private);
  // The seed can remake the ML-KEM secret key, so it is wiped as soon as the key is made.
  const seed = randomBytes(MLKEM_SEED_BYTES);
  const { publicKey, secretKey } = ml_kem768.keygen(seed);
  seed.fill(0);
  return {
    offer: {
      ask: RELAY_SESSION_ASK,
      purpose,
      x25519: base64UrlEncode(x25519Public),
      mlkem: base64UrlEncode(publicKey),
    },
    x25519Private,
    x25519Public,
    mlkemPublic: publicKey,
    mlkemSecret: secretKey,
  };
};

const ZERO = new Uint8Array([0]);

/** The SHA-256 of everything both sides sent, used as the HKDF salt. */
export const relaySessionTranscript = (input: {
  readonly phoneId: string;
  readonly session: string;
  readonly purpose: RelaySessionPurpose;
  readonly phoneX25519: Uint8Array;
  readonly phoneMlkem: Uint8Array;
  readonly macX25519: Uint8Array;
  readonly ciphertext: Uint8Array;
}): Uint8Array => {
  const encoder = new TextEncoder();
  return sha256
    .create()
    .update(encoder.encode(SESSION_TRANSCRIPT_LABEL))
    .update(ZERO)
    .update(encoder.encode(input.phoneId))
    .update(ZERO)
    .update(encoder.encode(input.session))
    .update(ZERO)
    .update(encoder.encode(input.purpose))
    .update(ZERO)
    .update(input.phoneX25519)
    .update(input.phoneMlkem)
    .update(input.macX25519)
    .update(input.ciphertext)
    .digest();
};

/**
 * The session's keys from the pairing key, the fresh X25519 secret and the ML-KEM secret: the
 * 32-byte traffic key, and a separate 32-byte key that seals only the confirm.
 */
export const relaySessionKeys = (input: {
  readonly pairingKey: Uint8Array;
  readonly x25519Secret: Uint8Array;
  readonly mlkemSecret: Uint8Array;
  readonly transcript: Uint8Array;
}): { readonly key: Uint8Array; readonly confirmKey: Uint8Array } => {
  const ikm = new Uint8Array(
    input.pairingKey.length + input.x25519Secret.length + input.mlkemSecret.length,
  );
  ikm.set(input.pairingKey, 0);
  ikm.set(input.x25519Secret, input.pairingKey.length);
  ikm.set(input.mlkemSecret, input.pairingKey.length + input.x25519Secret.length);
  const both = hkdf(
    sha256,
    ikm,
    input.transcript,
    new TextEncoder().encode(SESSION_INFO),
    KEY_BYTES * 2,
  );
  ikm.fill(0);
  const keys = { key: both.slice(0, KEY_BYTES), confirmKey: both.slice(KEY_BYTES) };
  both.fill(0);
  return keys;
};

const decodeExact = (value: unknown, length: number, what: string): Uint8Array => {
  if (typeof value !== "string") throw new Error(`The Mac's ${what} is missing.`);
  const bytes = base64UrlDecode(value);
  if (bytes.length !== length) throw new Error(`The Mac's ${what} is the wrong size.`);
  return bytes;
};

/**
 * The phone's half of the handshake, from the Mac's answer. Throws unless the Mac's sealed check
 * opens under the new key, so a relay that changed anything is caught before any traffic is sent.
 */
export const finishRelaySession = (input: {
  readonly start: RelaySessionStart;
  readonly pairingKey: Uint8Array;
  readonly phoneId: string;
  readonly answer: unknown;
}): RelaySession => {
  let x25519Secret: Uint8Array | undefined;
  let mlkemSecret: Uint8Array | undefined;
  let confirmKey: Uint8Array | undefined;
  try {
    const answer = (input.answer ?? {}) as Record<string, unknown>;
    const session = answer.session;
    if (typeof session !== "string" || session.length === 0)
      throw new Error("The Mac's session answer has no session.");
    const macX25519 = decodeExact(answer.x25519, KEY_BYTES, "session key");
    const ciphertext = decodeExact(
      answer.ciphertext,
      ml_kem768.lengths.cipherText!,
      "session ciphertext",
    );
    const confirm = answer.confirm;
    if (typeof confirm !== "string") throw new Error("The Mac's session answer has no check.");
    x25519Secret = x25519.getSharedSecret(input.start.x25519Private, macX25519);
    mlkemSecret = ml_kem768.decapsulate(ciphertext, input.start.mlkemSecret);
    const keys = relaySessionKeys({
      pairingKey: input.pairingKey,
      x25519Secret,
      mlkemSecret,
      transcript: relaySessionTranscript({
        phoneId: input.phoneId,
        session,
        purpose: input.start.offer.purpose,
        phoneX25519: input.start.x25519Public,
        phoneMlkem: input.start.mlkemPublic,
        macX25519,
        ciphertext,
      }),
    });
    confirmKey = keys.confirmKey;
    let confirmed = "";
    try {
      confirmed = new TextDecoder().decode(
        openRelayBytes(confirmKey, new TextEncoder().encode(confirm)),
      );
    } catch {
      // Falls through to the error below.
    }
    if (confirmed !== RELAY_SESSION_CONFIRM) {
      keys.key.fill(0);
      throw new Error("The Mac's session answer did not check out.");
    }
    return { session, key: keys.key };
  } finally {
    x25519Secret?.fill(0);
    mlkemSecret?.fill(0);
    confirmKey?.fill(0);
    input.start.x25519Private.fill(0);
    input.start.mlkemSecret.fill(0);
  }
};
