// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - plain crypto test.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";

// The phone's own codec, so this test proves the phone and the Mac agree byte for byte.
import {
  finishRelaySession,
  openRelayBytes,
  sealRelayBytes,
  startRelaySession,
} from "../../../mobile/src/features/turnless/relayCodec.ts";
import { answerRelaySession, makeRelaySessions, RELAY_SESSION_MAX_AGE_MS } from "./relaySession.ts";

const randomBytes = (length: number) => new Uint8Array(NodeCrypto.randomBytes(length));
const encodeText = (text: string) => new TextEncoder().encode(text);
const PHONE = "phone-a";
const pairingKey = NodeCrypto.randomBytes(32);

const handshake = (macPairing: Buffer = pairingKey, phonePairing: Uint8Array = pairingKey) => {
  const start = startRelaySession(randomBytes, "http");
  const mac = answerRelaySession({ phoneId: PHONE, pairingKey: macPairing, offer: start.offer });
  return {
    start,
    mac,
    finish: () =>
      finishRelaySession({ start, pairingKey: phonePairing, phoneId: PHONE, answer: mac.answer }),
  };
};

describe("relay sessions (X25519 + ML-KEM-768)", () => {
  it("the phone and the Mac agree on a session key, and it opens both ways", () => {
    const { mac, finish } = handshake();
    const phone = finish();
    expect(phone.session).toBe(mac.answer.session);
    expect(Buffer.from(phone.key).equals(mac.key)).toBe(true);
    const fromPhone = sealRelayBytes(phone.key, encodeText("to mac"), randomBytes);
    expect(new TextDecoder().decode(openRelayBytes(mac.key, fromPhone))).toBe("to mac");
  });

  it("makes a new key every session, never the pairing key itself", () => {
    const a = handshake().mac.key;
    const b = handshake().mac.key;
    expect(a.equals(b)).toBe(false);
    expect(a.equals(pairingKey)).toBe(false);
    expect(b.equals(pairingKey)).toBe(false);
    // Traffic sealed under the pairing key alone does not open under a session key.
    const old = sealRelayBytes(pairingKey, encodeText("old"), randomBytes);
    expect(() => openRelayBytes(a, old)).toThrow();
  });

  it("offers keys of the sizes ML-KEM-768 and X25519 use", () => {
    const { start, mac } = handshake();
    expect(Buffer.from(start.offer.x25519, "base64url")).toHaveLength(32);
    expect(Buffer.from(start.offer.mlkem, "base64url")).toHaveLength(1184);
    expect(Buffer.from(mac.answer.x25519, "base64url")).toHaveLength(32);
    expect(Buffer.from(mac.answer.ciphertext, "base64url")).toHaveLength(1088);
  });

  it("a phone without the Mac's pairing key cannot finish: someone in the middle is caught", () => {
    const { finish } = handshake(pairingKey, NodeCrypto.randomBytes(32));
    expect(finish).toThrow("did not check out");
  });

  it("refuses an answer the relay changed: the Mac's key, the ciphertext or the session name", () => {
    const changes = [
      (answer: Record<string, string>) => ({
        ...answer,
        x25519: Buffer.from(randomBytes(32)).toString("base64url"),
      }),
      (answer: Record<string, string>) => {
        const bytes = Buffer.from(answer.ciphertext!, "base64url");
        bytes[0]! ^= 1;
        return { ...answer, ciphertext: bytes.toString("base64url") };
      },
      (answer: Record<string, string>) => ({ ...answer, session: "someone-else" }),
    ];
    for (const change of changes) {
      const { start, mac } = handshake();
      const answer = change({ ...mac.answer });
      expect(() => finishRelaySession({ start, pairingKey, phoneId: PHONE, answer })).toThrow();
    }
  });

  it("seals the confirm under its own key, never the traffic key", () => {
    const { mac } = handshake();
    expect(() => openRelayBytes(mac.key, encodeText(mac.answer.confirm))).toThrow();
  });

  it("the key is bound to what the session is for: a request session is no socket's", () => {
    const start = startRelaySession(randomBytes, "ws");
    const mac = answerRelaySession({
      phoneId: PHONE,
      pairingKey,
      offer: { ...start.offer, purpose: "http" },
    });
    expect(mac.purpose).toBe("http");
    expect(() =>
      finishRelaySession({ start, pairingKey, phoneId: PHONE, answer: mac.answer }),
    ).toThrow("did not check out");
  });

  it("the key is bound to the phone that offered it", () => {
    const { start, mac } = handshake();
    expect(() =>
      finishRelaySession({ start, pairingKey, phoneId: "phone-b", answer: mac.answer }),
    ).toThrow("did not check out");
  });

  it("refuses a malformed offer", () => {
    const good = startRelaySession(randomBytes, "http").offer;
    const { purpose: _purpose, ...unsaid } = good;
    for (const offer of [
      null,
      {},
      { ...good, x25519: "AAAA" },
      { ...good, mlkem: "AAAA" },
      { ...good, mlkem: `${good.mlkem}=` },
      { ...good, ask: "pairing-pass" },
      unsaid,
      { ...good, purpose: "both" },
    ])
      expect(() => answerRelaySession({ phoneId: PHONE, pairingKey, offer })).toThrow();
  });
});

describe("relay session store", () => {
  const pairing = NodeCrypto.randomBytes(32);

  it("gives a session's key only to the phone that opened it, under the same pairing key", () => {
    const sessions = makeRelaySessions();
    const key = NodeCrypto.randomBytes(32);
    sessions.add("s1", PHONE, key, pairing, "http");
    expect(sessions.key("s1", PHONE, pairing, "http")?.equals(key)).toBe(true);
    expect(sessions.key("s1", "phone-b", pairing, "http")).toBeNull();
    expect(sessions.key("s2", PHONE, pairing, "http")).toBeNull();
    // The phone's key changed (say, after a theft): its old sessions are gone with it.
    expect(sessions.key("s1", PHONE, NodeCrypto.randomBytes(32), "http")).toBeNull();
  });

  it("keeps request sessions and socket sessions apart", () => {
    const sessions = makeRelaySessions();
    sessions.add("requests", PHONE, NodeCrypto.randomBytes(32), pairing, "http");
    sessions.add("socket", PHONE, NodeCrypto.randomBytes(32), pairing, "ws");
    expect(sessions.key("requests", PHONE, pairing, "ws")).toBeNull();
    expect(sessions.key("socket", PHONE, pairing, "http")).toBeNull();
    // Asking with the wrong purpose takes nothing away.
    expect(sessions.key("requests", PHONE, pairing, "http")).not.toBeNull();
    expect(sessions.key("socket", PHONE, pairing, "ws")).not.toBeNull();
  });

  it("hands a WebSocket's session out once, and a request session as often as asked", () => {
    const sessions = makeRelaySessions();
    sessions.add("s1", PHONE, NodeCrypto.randomBytes(32), pairing, "ws");
    expect(sessions.key("s1", PHONE, pairing, "ws")).not.toBeNull();
    expect(sessions.key("s1", PHONE, pairing, "ws")).toBeNull();
    sessions.add("s2", PHONE, NodeCrypto.randomBytes(32), pairing, "http");
    expect(sessions.key("s2", PHONE, pairing, "http")).not.toBeNull();
    expect(sessions.key("s2", PHONE, pairing, "http")).not.toBeNull();
  });

  it("lets a session run out", () => {
    let now = 0;
    const sessions = makeRelaySessions(() => now);
    sessions.add("s1", PHONE, NodeCrypto.randomBytes(32), pairing, "http");
    now = RELAY_SESSION_MAX_AGE_MS - 1;
    expect(sessions.key("s1", PHONE, pairing, "http")).not.toBeNull();
    now = RELAY_SESSION_MAX_AGE_MS;
    expect(sessions.key("s1", PHONE, pairing, "http")).toBeNull();
    expect(sessions.size()).toBe(0);
  });

  it("refuses an offer the phone already sent", () => {
    const sessions = makeRelaySessions();
    expect(sessions.offerSeen(PHONE, "offer-1")).toBe(false);
    sessions.recordOffer(PHONE, "offer-1");
    expect(sessions.offerSeen(PHONE, "offer-1")).toBe(true);
    expect(sessions.offerSeen("phone-b", "offer-1")).toBe(false);
  });

  it("keeps each phone's newest 16 sessions and leaves other phones' alone", () => {
    const sessions = makeRelaySessions();
    sessions.add("other", "phone-b", NodeCrypto.randomBytes(32), pairing, "http");
    for (let index = 0; index < 20; index++)
      sessions.add(`s${index}`, PHONE, NodeCrypto.randomBytes(32), pairing, "http");
    expect(sessions.size()).toBe(17);
    expect(sessions.key("s3", PHONE, pairing, "http")).toBeNull();
    expect(sessions.key("s4", PHONE, pairing, "http")).not.toBeNull();
    expect(sessions.key("other", "phone-b", pairing, "http")).not.toBeNull();
  });
});
