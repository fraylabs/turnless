// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { describe, expect, it } from "vite-plus/test";

import { createPairingKeys, deriveSharedKey, loadPairingKeys, open, openBytes, seal, sealBytes, storePairingKeys } from "./e2e.ts";

describe("relayE2e", () => {
  it("both sides derive the same key from each other's public key", () => {
    const mac = createPairingKeys();
    const phone = createPairingKeys();
    const macKey = deriveSharedKey(mac.privateKey, phone.publicKey);
    const phoneKey = deriveSharedKey(phone.privateKey, mac.publicKey);
    expect(macKey.equals(phoneKey)).toBe(true);
    expect(macKey).toHaveLength(32);
  });

  it("a third party with a different key cannot open a sealed body", () => {
    const mac = createPairingKeys();
    const phone = createPairingKeys();
    const other = createPairingKeys();
    const key = deriveSharedKey(mac.privateKey, phone.publicKey);
    const wrong = deriveSharedKey(other.privateKey, phone.publicKey);
    const sealed = seal(key, new TextEncoder().encode('{"ok":true}'));
    expect(() => open(wrong, sealed)).toThrow();
  });

  it("round-trips a body and refuses a tampered one", () => {
    const mac = createPairingKeys();
    const phone = createPairingKeys();
    const key = deriveSharedKey(mac.privateKey, phone.publicKey);
    const sealed = seal(key, new TextEncoder().encode("hello phone"));
    expect(new TextDecoder().decode(open(key, sealed))).toBe("hello phone");
    const tampered = { ...sealed, ciphertext: Buffer.from("xxxxxxxxxx").toString("base64url") };
    expect(() => open(key, tampered)).toThrow();
  });

  it("uses a fresh nonce for every message", () => {
    const mac = createPairingKeys();
    const phone = createPairingKeys();
    const key = deriveSharedKey(mac.privateKey, phone.publicKey);
    const a = seal(key, new TextEncoder().encode("same"));
    const b = seal(key, new TextEncoder().encode("same"));
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
  });

  it("rejects a peer key that is not 32 bytes", () => {
    const mac = createPairingKeys();
    expect(() => deriveSharedKey(mac.privateKey, "AAAA")).toThrow("32 bytes");
  });

  it("a stored pairing key pair loads back to the same keys", () => {
    const mac = createPairingKeys();
    const phone = createPairingKeys();
    const loaded = loadPairingKeys(JSON.parse(JSON.stringify(storePairingKeys(mac))));
    expect(loaded.publicKey).toBe(mac.publicKey);
    const key = deriveSharedKey(loaded.privateKey, phone.publicKey);
    expect(key.equals(deriveSharedKey(phone.privateKey, mac.publicKey))).toBe(true);
  });

  it("sealed bytes round-trip and a changed envelope is refused", () => {
    const mac = createPairingKeys();
    const phone = createPairingKeys();
    const key = deriveSharedKey(mac.privateKey, phone.publicKey);
    const bytes = new Uint8Array([0, 1, 2, 255]);
    const sealed = sealBytes(key, bytes);
    expect(Array.from(openBytes(key, sealed))).toEqual([0, 1, 2, 255]);
    const parsed = JSON.parse(new TextDecoder().decode(sealed)) as Record<string, string>;
    const changed = new TextEncoder().encode(JSON.stringify({ ...parsed, tag: Buffer.alloc(16).toString("base64url") }));
    expect(() => openBytes(key, changed)).toThrow();
    expect(() => openBytes(key, new TextEncoder().encode("not json"))).toThrow();
  });
});
