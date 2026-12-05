// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { createHash, randomBytes, verify } from "node:crypto";
import { describe, expect, it } from "vite-plus/test";

import {
  base64Encode,
  base64UrlDecode,
  base64UrlEncode,
  createPhoneIdentity,
  phoneIdOf,
  signPhoneKey,
  x25519PublicOf,
} from "./phoneKeys.ts";

const nodeRandom = (length: number) => new Uint8Array(randomBytes(length));

/** Mirrors the relay's verifier (turnless/relay/src/phoneKeys.ts), so this test needs no relay checkout. */
const verifyPhoneKeyRecord = (record: {
  phone_id: string;
  ed25519_public: string;
  x25519_public: string;
  signature: string;
}): boolean => {
  const spki = Buffer.from(record.ed25519_public, "base64");
  if (createHash("sha256").update(spki).digest("base64url") !== record.phone_id) return false;
  const message = Buffer.from(JSON.stringify({ macId: record.phone_id, x25519Public: record.x25519_public }));
  return verify(null, message, { key: spki, format: "der", type: "spki" }, Buffer.from(record.signature, "base64"));
};

describe("phone identity", () => {
  // The phone's engine (Hermes) has no global `crypto`. Build 23 reached for one here, so every
  // sign-in failed right after the account accepted it. Both keys must come from the source the
  // caller passes and from nowhere else.
  it("takes both keys from the given random source", () => {
    const asked: number[] = [];
    const source = (length: number) => {
      asked.push(length);
      return new Uint8Array(length).fill(asked.length);
    };
    const identity = createPhoneIdentity(source);
    expect(asked).toEqual([32, 32]);
    expect(identity.ed25519Seed).toBe(base64UrlEncode(new Uint8Array(32).fill(1)));
    expect(identity.x25519Private).toBe(base64UrlEncode(new Uint8Array(32).fill(2)));
  });

  it("creates distinct identities", () => {
    const a = createPhoneIdentity(nodeRandom);
    const b = createPhoneIdentity(nodeRandom);
    expect(a.ed25519Seed).not.toBe(b.ed25519Seed);
    expect(a.x25519Private).not.toBe(b.x25519Private);
  });

  it("derives a phone ID from the Ed25519 key and keeps it stable", () => {
    const identity = createPhoneIdentity(nodeRandom);
    expect(phoneIdOf(identity)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(phoneIdOf(identity)).toBe(phoneIdOf(identity));
  });

  it("publishes an X25519 public key of 32 raw bytes", () => {
    expect(base64UrlDecode(x25519PublicOf(createPhoneIdentity(nodeRandom)))).toHaveLength(32);
  });
});

describe("signPhoneKey", () => {
  it("produces a key the relay's verifier accepts", () => {
    const body = signPhoneKey(createPhoneIdentity(nodeRandom));
    const record = {
      phone_id: body.phoneId,
      ed25519_public: body.ed25519Public,
      x25519_public: body.x25519Public,
      signature: body.signature,
    };
    expect(verifyPhoneKeyRecord(record)).toBe(true);
  });

  it("refuses a tampered X25519 key", () => {
    const body = signPhoneKey(createPhoneIdentity(nodeRandom));
    const other = signPhoneKey(createPhoneIdentity(nodeRandom));
    const record = {
      phone_id: body.phoneId,
      ed25519_public: body.ed25519Public,
      x25519_public: other.x25519Public,
      signature: body.signature,
    };
    expect(verifyPhoneKeyRecord(record)).toBe(false);
  });

  it("uses the same base64 forms as the relay: standard for key and signature, url-safe for IDs", () => {
    const body = signPhoneKey(createPhoneIdentity(nodeRandom));
    expect(Buffer.from(body.ed25519Public, "base64")).toHaveLength(44);
    expect(Buffer.from(body.signature, "base64")).toHaveLength(64);
    expect(base64UrlEncode(base64UrlDecode(body.x25519Public))).toBe(body.x25519Public);
  });
});

describe("base64 helpers", () => {
  it("match Node's encodings", () => {
    const bytes = Uint8Array.from([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    expect(base64Encode(bytes)).toBe(Buffer.from(bytes).toString("base64"));
    expect(base64UrlEncode(bytes)).toBe(Buffer.from(bytes).toString("base64url"));
    expect(Array.from(base64UrlDecode(Buffer.from(bytes).toString("base64url")))).toEqual(Array.from(bytes));
  });
});
