// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";

/**
 * The phone's identity and pairing key, computed in JS so it runs on Hermes. It mirrors
 * turnless/relay/src/phoneKeys.ts byte for byte: the phone ID is the base64url SHA-256 of the
 * Ed25519 SPKI key, the signature covers the canonical JSON of { macId, x25519Public }, and the
 * Ed25519 key and signature travel as standard base64. A Mac checks all of this itself.
 */

/** The phone's two private halves. Stored on the device only, in secure storage. */
export interface PhoneIdentity {
  /** Ed25519 seed (32 bytes), base64url. */
  readonly ed25519Seed: string;
  /** X25519 private key (32 bytes), base64url. */
  readonly x25519Private: string;
}

/** The body the accounts Worker's PUT /v1/phone-keys expects. */
export interface PhoneKeyBody {
  readonly phoneId: string;
  readonly ed25519Public: string;
  readonly x25519Public: string;
  readonly signature: string;
}

/** Fixed SPKI prefix for an Ed25519 public key (RFC 8410). */
const ED25519_SPKI_PREFIX = Uint8Array.from([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

const STD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const URL_SAFE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const encodeBase64 = (bytes: Uint8Array, alphabet: string, pad: boolean): string => {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const chunk = (b0 << 16) | (b1 << 8) | b2;
    const remaining = bytes.length - i;
    out += alphabet[(chunk >> 18) & 63];
    out += alphabet[(chunk >> 12) & 63];
    out += remaining > 1 ? alphabet[(chunk >> 6) & 63] : pad ? "=" : "";
    out += remaining > 2 ? alphabet[chunk & 63] : pad ? "=" : "";
  }
  return out;
};

const decodeBase64Url = (text: string): Uint8Array => {
  const clean = text.replace(/=+$/, "");
  const bytes = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let index = 0;
  for (const char of clean) {
    const value = URL_SAFE.indexOf(char);
    if (value < 0) throw new Error("Invalid base64url text.");
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[index++] = (buffer >> bits) & 0xff;
    }
  }
  return bytes;
};

export const base64UrlEncode = (bytes: Uint8Array): string => encodeBase64(bytes, URL_SAFE, false);
export const base64Encode = (bytes: Uint8Array): string => encodeBase64(bytes, STD, true);
export const base64UrlDecode = decodeBase64Url;

const concat = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
};

/**
 * Where random bytes come from. The phone's engine (Hermes) has no global `crypto`, so nothing here
 * may reach for one: the caller passes the device's own source (deviceRandom.ts).
 */
export type RandomBytes = (length: number) => Uint8Array;

const KEY_BYTES = 32;

/** A fresh identity: an Ed25519 seed for signing and an X25519 key for sealing traffic. */
export const createPhoneIdentity = (randomBytes: RandomBytes): PhoneIdentity => ({
  ed25519Seed: base64UrlEncode(randomBytes(KEY_BYTES)),
  x25519Private: base64UrlEncode(randomBytes(KEY_BYTES)),
});

/** The X25519 public key (base64url, raw 32 bytes) a phone publishes and peers seal to. */
export const x25519PublicOf = (identity: PhoneIdentity): string =>
  base64UrlEncode(x25519.getPublicKey(decodeBase64Url(identity.x25519Private)));

/** The Ed25519 SPKI DER for a seed's public key. */
const spkiOf = (seed: Uint8Array): Uint8Array =>
  concat(ED25519_SPKI_PREFIX, ed25519.getPublicKey(seed));

/** The phone ID: base64url SHA-256 of the Ed25519 SPKI, the same derivation a Mac ID uses. */
export const phoneIdOf = (identity: PhoneIdentity): string =>
  base64UrlEncode(sha256(spkiOf(decodeBase64Url(identity.ed25519Seed))));

/** Signs the phone's X25519 key with its Ed25519 identity, ready for PUT /v1/phone-keys. */
export const signPhoneKey = (identity: PhoneIdentity): PhoneKeyBody => {
  const seed = decodeBase64Url(identity.ed25519Seed);
  const phoneId = phoneIdOf(identity);
  const x25519Public = x25519PublicOf(identity);
  const message = new TextEncoder().encode(JSON.stringify({ macId: phoneId, x25519Public }));
  return {
    phoneId,
    ed25519Public: base64Encode(spkiOf(seed)),
    x25519Public,
    signature: base64Encode(ed25519.sign(message, seed)),
  };
};
