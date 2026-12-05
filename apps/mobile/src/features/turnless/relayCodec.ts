// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { gcm } from "@noble/ciphers/aes.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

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
  const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(sealed)) as RelaySealed;
  return openRelay(key, parsed);
};
