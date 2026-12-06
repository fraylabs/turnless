// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import type { KeyObject } from "node:crypto";

/**
 * End-to-end keys for phone-to-Mac traffic over the relay. The relay routes by host and path and
 * sees the ciphertext of bodies and WebSocket frames, never the keys. A phone's public key comes
 * from its signed account listing (phoneKeys.ts); both sides derive the same AES key.
 */

const INFO = "turnless-relay-e2e v1";
const RAW_KEY_BYTES = 32;

export interface PairingKeys {
  readonly publicKey: string;
  readonly privateKey: KeyObject;
}

const base64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

/** A fresh X25519 pair. The public half is 32 raw bytes, base64url. */
export const createPairingKeys = (): PairingKeys => {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-RAW_KEY_BYTES);
  return { publicKey: base64url(raw), privateKey };
};

/** A pairing key pair as the server's secret store keeps it: base64url, private half as PKCS8. */
export interface StoredPairingKeys {
  readonly publicKey: string;
  readonly privateKey: string;
}

export const storePairingKeys = (keys: PairingKeys): StoredPairingKeys => ({
  publicKey: keys.publicKey,
  privateKey: keys.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
});

export const loadPairingKeys = (stored: StoredPairingKeys): PairingKeys => ({
  publicKey: stored.publicKey,
  privateKey: createPrivateKey({
    key: Buffer.from(stored.privateKey, "base64url"),
    format: "der",
    type: "pkcs8",
  }),
});

/** Reads a peer's raw X25519 public key (base64url) back into a key object. */
const peerKey = (publicKey: string): KeyObject => {
  const raw = Buffer.from(publicKey, "base64url");
  if (raw.length !== RAW_KEY_BYTES) throw new Error("Peer public key must be 32 bytes.");
  // SPKI prefix for X25519: 302a300506032b656e032100.
  const spki = Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), raw]);
  return createPublicKey({ key: spki, format: "der", type: "spki" });
};

/** Both sides derive the same 32-byte AES key from their private key and the peer's public key. */
export const deriveSharedKey = (privateKey: KeyObject, peerPublicKey: string): Buffer => {
  const secret = diffieHellman({ privateKey, publicKey: peerKey(peerPublicKey) });
  return Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), INFO, RAW_KEY_BYTES));
};

export interface Sealed {
  readonly iv: string;
  readonly ciphertext: string;
  readonly tag: string;
}

/** AES-256-GCM with a fresh 12-byte nonce per message. */
export const seal = (key: Buffer, plaintext: Uint8Array): Sealed => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv: base64url(iv), ciphertext: base64url(ciphertext), tag: base64url(cipher.getAuthTag()) };
};

/** Throws when the key is wrong or the message was changed, so a tampered frame is never read. */
export const open = (key: Buffer, sealed: Sealed): Uint8Array => {
  // The tag is always the full 16 bytes: a shortened one is refused, never checked in part.
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64url"), {
    authTagLength: 16,
  });
  decipher.setAuthTag(Buffer.from(sealed.tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, "base64url")), decipher.final()]);
};

/** A sealed message as bytes: the JSON of Sealed, so it can ride in a body or a text frame. */
export const sealBytes = (key: Buffer, plaintext: Uint8Array): Uint8Array =>
  new TextEncoder().encode(JSON.stringify(seal(key, plaintext)));

/** Opens sealBytes output. Throws on a malformed envelope, a wrong key or a changed message. */
export const openBytes = (key: Buffer, sealed: Uint8Array): Uint8Array => {
  const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(sealed)) as Sealed;
  return open(key, parsed);
};
