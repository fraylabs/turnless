// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vite-plus/test";

import { createPairingKeys } from "./e2e.ts";
import { fetchLinkablePhones, publishPhoneKey, signPhoneKey, verifyPhoneKeyRecord } from "./phoneKeys.ts";

const identity = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
};

const toRecord = (body: ReturnType<typeof signPhoneKey>) => ({
  phone_id: body.phoneId,
  ed25519_public: body.ed25519Public,
  x25519_public: body.x25519Public,
  signature: body.signature,
  updated_at: 1,
});

const jsonFetch = (keys: unknown[]) =>
  (async () => new Response(JSON.stringify({ keys }), { status: 200 })) as typeof fetch;

describe("phoneKeys", () => {
  it("a phone's signed key verifies, and a swapped X25519 key does not", () => {
    const body = signPhoneKey({ ...identity(), x25519Public: createPairingKeys().publicKey });
    expect(verifyPhoneKeyRecord(toRecord(body))).toBe(true);
    expect(verifyPhoneKeyRecord({ ...toRecord(body), x25519_public: createPairingKeys().publicKey })).toBe(false);
  });

  it("publishes under the session token", async () => {
    const body = signPhoneKey({ ...identity(), x25519Public: createPairingKeys().publicKey });
    let url = "";
    let auth = "";
    const fake = (async (u: URL | string, init?: RequestInit) => {
      url = String(u);
      auth = (init?.headers as Record<string, string>).authorization ?? "";
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    await publishPhoneKey({ baseUrl: "https://accounts.example", sessionToken: "t".repeat(43), body, fetch: fake });
    expect(url).toBe("https://accounts.example/v1/phone-keys");
    expect(auth).toBe(`Bearer ${"t".repeat(43)}`);
  });

  it("links every verifying phone on the account, and skips phones the user removed", async () => {
    const first = signPhoneKey({ ...identity(), x25519Public: createPairingKeys().publicKey });
    const second = signPhoneKey({ ...identity(), x25519Public: createPairingKeys().publicKey });
    const forged = { ...toRecord(second), x25519_public: createPairingKeys().publicKey };
    const keys = [toRecord(first), toRecord(second), forged];

    const linked = await fetchLinkablePhones({
      baseUrl: "https://accounts.example",
      sessionToken: "t".repeat(43),
      removedPhoneIds: [],
      fetch: jsonFetch(keys),
    });
    expect(linked.map((k) => k.phone_id)).toEqual([first.phoneId, second.phoneId]);

    const afterRemoval = await fetchLinkablePhones({
      baseUrl: "https://accounts.example",
      sessionToken: "t".repeat(43),
      removedPhoneIds: [first.phoneId],
      fetch: jsonFetch(keys),
    });
    expect(afterRemoval.map((k) => k.phone_id)).toEqual([second.phoneId]);
  });

  it("throws when the account refuses the fetch", async () => {
    const refuse = (async () => new Response("{}", { status: 401 })) as typeof fetch;
    await expect(
      fetchLinkablePhones({ baseUrl: "https://accounts.example", sessionToken: "t".repeat(43), removedPhoneIds: [], fetch: refuse }),
    ).rejects.toThrow("phone key fetch failed: 401");
  });
});
