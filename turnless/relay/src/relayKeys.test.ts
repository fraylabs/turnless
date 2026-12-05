// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vite-plus/test";

import { createPairingKeys } from "./e2e.ts";
import {
  fetchRelayKeys,
  publishRelayKey,
  relayKeyMessage,
  relayMacId,
  signRelayKey,
  verifyRelayKeyRecord,
} from "./relayKeys.ts";

const identity = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
};

/** The row shape GET /v1/relay-keys returns for a published body. */
const toRecord = (body: ReturnType<typeof signRelayKey>) => ({
  mac_id: body.macId,
  relay_slug: body.relaySlug,
  ed25519_public: body.ed25519Public,
  x25519_public: body.x25519Public,
  signature: body.signature,
  updated_at: 1,
});

const SLUG = "k7m2q9x4p8rt";

describe("relayKeys", () => {
  it("signs the X25519 key so the accounts check passes: macId, then signature over the canonical message", () => {
    const id = identity();
    const x25519 = createPairingKeys();
    const body = signRelayKey({ ...id, relaySlug: SLUG, x25519Public: x25519.publicKey });

    expect(body.macId).toBe(relayMacId(id.publicKeyPem));
    expect(body.macId).toHaveLength(43);

    const ok = verify(
      null,
      Buffer.from(relayKeyMessage(body.macId, body.relaySlug, body.x25519Public)),
      { key: Buffer.from(body.ed25519Public, "base64"), format: "der", type: "spki" },
      Buffer.from(body.signature, "base64"),
    );
    expect(ok).toBe(true);
  });

  it("a changed X25519 key no longer verifies", () => {
    const id = identity();
    const body = signRelayKey({ ...id, relaySlug: SLUG, x25519Public: createPairingKeys().publicKey });
    const swapped = relayKeyMessage(body.macId, body.relaySlug, createPairingKeys().publicKey);
    const ok = verify(
      null,
      Buffer.from(swapped),
      { key: Buffer.from(body.ed25519Public, "base64"), format: "der", type: "spki" },
      Buffer.from(body.signature, "base64"),
    );
    expect(ok).toBe(false);
  });

  it("publishes with the session token and the signed body", async () => {
    const id = identity();
    const body = signRelayKey({ ...id, relaySlug: SLUG, x25519Public: createPairingKeys().publicKey });
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: URL | string, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    await publishRelayKey({ baseUrl: "https://accounts.example", sessionToken: "t".repeat(43), body, fetch: fake });

    expect(calls).toHaveLength(1);
    const [sent] = calls;
    expect(sent?.url).toBe("https://accounts.example/v1/relay-keys");
    expect(sent?.init.method).toBe("PUT");
    expect((sent?.init.headers as Record<string, string>).authorization).toBe(`Bearer ${"t".repeat(43)}`);
    expect(JSON.parse(String(sent?.init.body))).toEqual(body);
  });

  it("throws when the accounts service refuses the key", async () => {
    const id = identity();
    const body = signRelayKey({ ...id, relaySlug: SLUG, x25519Public: createPairingKeys().publicKey });
    const refuse = (async () => new Response("{}", { status: 400 })) as typeof fetch;
    await expect(
      publishRelayKey({ baseUrl: "https://accounts.example", sessionToken: "t".repeat(43), body, fetch: refuse }),
    ).rejects.toThrow("relay key publish failed: 400");
  });

  it("a phone accepts a published key record that verifies", () => {
    const id = identity();
    const body = signRelayKey({ ...id, relaySlug: SLUG, x25519Public: createPairingKeys().publicKey });
    expect(verifyRelayKeyRecord(toRecord(body))).toBe(true);
  });

  it("a phone rejects a record whose X25519 key was swapped after signing", () => {
    const id = identity();
    const body = signRelayKey({ ...id, relaySlug: SLUG, x25519Public: createPairingKeys().publicKey });
    const swapped = { ...toRecord(body), x25519_public: createPairingKeys().publicKey };
    expect(verifyRelayKeyRecord(swapped)).toBe(false);
  });

  it("a phone rejects a record whose macId is not the hash of its Ed25519 key", () => {
    const id = identity();
    const body = signRelayKey({ ...id, relaySlug: SLUG, x25519Public: createPairingKeys().publicKey });
    const record = {
      mac_id: relayMacId(identity().publicKeyPem),
      relay_slug: SLUG,
      ed25519_public: body.ed25519Public,
      x25519_public: body.x25519Public,
      signature: body.signature,
      updated_at: 1,
    };
    expect(verifyRelayKeyRecord(record)).toBe(false);
  });

  it("fetch sends the session token and returns only the records that verify", async () => {
    const id = identity();
    const good = signRelayKey({ ...id, relaySlug: SLUG, x25519Public: createPairingKeys().publicKey });
    const bad = { ...good, x25519Public: createPairingKeys().publicKey };
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: URL | string, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      const keys = [
        { mac_id: good.macId, relay_slug: good.relaySlug, ed25519_public: good.ed25519Public, x25519_public: good.x25519Public, signature: good.signature, updated_at: 1 },
        { mac_id: bad.macId, relay_slug: bad.relaySlug, ed25519_public: bad.ed25519Public, x25519_public: bad.x25519Public, signature: bad.signature, updated_at: 2 },
      ];
      return new Response(JSON.stringify({ keys }), { status: 200 });
    }) as typeof fetch;

    const keys = await fetchRelayKeys({ baseUrl: "https://accounts.example", sessionToken: "t".repeat(43), fetch: fake });

    const [sent] = calls;
    expect(sent?.url).toBe("https://accounts.example/v1/relay-keys");
    expect((sent?.init.headers as Record<string, string>).authorization).toBe(`Bearer ${"t".repeat(43)}`);
    expect(keys.map((k) => k.mac_id)).toEqual([good.macId]);
  });
});
