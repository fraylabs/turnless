// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as NodeCrypto from "node:crypto";

import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

import { sealBytes } from "../../../../turnless/relay/src/e2e.ts";

/**
 * Relay sessions, version 2: a fresh key for every phone session, safe against a future quantum
 * computer. The phone sends a fresh X25519 key and a fresh ML-KEM-768 key; the Mac answers with its
 * own fresh X25519 key and an ML-KEM ciphertext. The session key mixes three secrets with HKDF:
 *
 * - the pairing key both sides already share (it proves each side is who the account says),
 * - the fresh X25519 secret (old traffic stays shut even if a pairing key leaks later),
 * - the ML-KEM secret (recorded traffic stays shut even against a quantum computer).
 *
 * All the fresh halves are thrown away after the handshake. Everything sent is bound into the salt,
 * so a relay that swaps any piece ends up with a key that does not match. The offer itself is sealed
 * under the pairing key, so only the linked phone can make the Mac do the work or hold a session.
 * A session is for the phone's requests or for one WebSocket, never both, so a relay cannot pass
 * one kind of traffic off as the other or spend a request session on a socket.
 * Mirrored on the phone in apps/mobile/src/features/turnless/relayCodec.ts; the two must stay byte
 * for byte the same.
 */

/** Where the phone starts a session. The connector answers it itself; it never reaches the server. */
export const RELAY_SESSION_PATH = "/turnless-e2e/v2/session";
/** The session a request or WebSocket is sealed under. Without it, the pairing key alone is used. */
export const RELAY_SESSION_HEADER = "x-turnless-e2e-session";

const INFO = "turnless-relay-e2e v2";
const TRANSCRIPT_LABEL = "turnless-relay-e2e v2 transcript";
export const RELAY_SESSION_CONFIRM = "turnless-relay-e2e v2 confirm";
/** What a sealed offer says it is, so nothing else sealed under the pairing key passes for one. */
export const RELAY_SESSION_ASK = "turnless-relay-e2e v2 offer";
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const X25519_BYTES = 32;
const SESSION_ID_BYTES = 16;

/** What a session is for: the phone's requests, or one WebSocket. */
export type RelaySessionPurpose = "http" | "ws";
const PURPOSES: ReadonlySet<string> = new Set(["http", "ws"]);

export interface RelaySessionOffer {
  readonly purpose: RelaySessionPurpose;
  /** The phone's fresh X25519 public key, base64url. */
  readonly x25519: string;
  /** The phone's fresh ML-KEM-768 public key, base64url. */
  readonly mlkem: string;
}

export interface RelaySessionAnswer {
  readonly session: string;
  /** The Mac's fresh X25519 public key, base64url. */
  readonly x25519: string;
  /** The ML-KEM-768 ciphertext to the phone's key, base64url. */
  readonly ciphertext: string;
  /** A fixed text sealed under the session key, so the phone knows at once both sides agree. */
  readonly confirm: string;
}

const decodeExact = (value: unknown, length: number, what: string): Buffer => {
  if (typeof value !== "string") throw new Error(`${what} is missing.`);
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length !== length || bytes.toString("base64url") !== value)
    throw new Error(`${what} must be ${length} bytes of base64url.`);
  return bytes;
};

/** The SHA-256 of everything both sides sent, used as the HKDF salt. */
export const relaySessionTranscript = (input: {
  readonly phoneId: string;
  readonly session: string;
  readonly purpose: RelaySessionPurpose;
  readonly phoneX25519: Uint8Array;
  readonly phoneMlkem: Uint8Array;
  readonly macX25519: Uint8Array;
  readonly ciphertext: Uint8Array;
}): Buffer =>
  NodeCrypto.createHash("sha256")
    .update(TRANSCRIPT_LABEL)
    .update(Buffer.from([0]))
    .update(input.phoneId)
    .update(Buffer.from([0]))
    .update(input.session)
    .update(Buffer.from([0]))
    .update(input.purpose)
    .update(Buffer.from([0]))
    .update(input.phoneX25519)
    .update(input.phoneMlkem)
    .update(input.macX25519)
    .update(input.ciphertext)
    .digest();

/**
 * The session's keys from the pairing key, the fresh X25519 secret and the ML-KEM secret: the
 * 32-byte traffic key, and a separate 32-byte key that seals only the confirm, so the confirm can
 * never be passed off as traffic.
 */
export const relaySessionKeys = (input: {
  readonly pairingKey: Uint8Array;
  readonly x25519Secret: Uint8Array;
  readonly mlkemSecret: Uint8Array;
  readonly transcript: Uint8Array;
}): { readonly key: Buffer; readonly confirmKey: Buffer } => {
  const ikm = Buffer.concat([input.pairingKey, input.x25519Secret, input.mlkemSecret]);
  const both = Buffer.from(NodeCrypto.hkdfSync("sha256", ikm, input.transcript, INFO, 64));
  ikm.fill(0);
  return { key: Buffer.from(both.subarray(0, 32)), confirmKey: Buffer.from(both.subarray(32)) };
};

/**
 * The Mac's half of the handshake. Throws on a malformed offer. Returns the answer for the phone and
 * the session key; the Mac's fresh private keys go out of scope here and are never stored.
 */
export const answerRelaySession = (input: {
  readonly phoneId: string;
  readonly pairingKey: Uint8Array;
  readonly offer: unknown;
}): {
  readonly answer: RelaySessionAnswer;
  readonly key: Buffer;
  readonly purpose: RelaySessionPurpose;
} => {
  const offer = (input.offer ?? {}) as Partial<RelaySessionOffer> & { readonly ask?: unknown };
  if (offer.ask !== RELAY_SESSION_ASK) throw new Error("Not a session offer.");
  if (typeof offer.purpose !== "string" || !PURPOSES.has(offer.purpose))
    throw new Error("The offer does not say what the session is for.");
  const purpose = offer.purpose;
  const phoneX25519 = decodeExact(offer.x25519, X25519_BYTES, "The phone's X25519 key");
  const phoneMlkem = decodeExact(
    offer.mlkem,
    ml_kem768.lengths.publicKey!,
    "The phone's ML-KEM key",
  );

  const mine = NodeCrypto.generateKeyPairSync("x25519");
  const macX25519 = mine.publicKey
    .export({ format: "der", type: "spki" })
    .subarray(X25519_SPKI_PREFIX.length);
  const x25519Secret = NodeCrypto.diffieHellman({
    privateKey: mine.privateKey,
    publicKey: NodeCrypto.createPublicKey({
      key: Buffer.concat([X25519_SPKI_PREFIX, phoneX25519]),
      format: "der",
      type: "spki",
    }),
  });
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(phoneMlkem);
  const session = NodeCrypto.randomBytes(SESSION_ID_BYTES).toString("base64url");
  const transcript = relaySessionTranscript({
    phoneId: input.phoneId,
    session,
    purpose,
    phoneX25519,
    phoneMlkem,
    macX25519,
    ciphertext: cipherText,
  });
  const { key, confirmKey } = relaySessionKeys({
    pairingKey: input.pairingKey,
    x25519Secret,
    mlkemSecret: sharedSecret,
    transcript,
  });
  sharedSecret.fill(0);
  x25519Secret.fill(0);
  const confirm = Buffer.from(
    sealBytes(confirmKey, new TextEncoder().encode(RELAY_SESSION_CONFIRM)),
  ).toString("utf8");
  confirmKey.fill(0);
  return {
    answer: {
      session,
      x25519: Buffer.from(macX25519).toString("base64url"),
      ciphertext: Buffer.from(cipherText).toString("base64url"),
      confirm,
    },
    key,
    purpose,
  };
};

const MAX_SESSIONS_PER_PHONE = 16;
/** A session is good for this long; the phone starts a new one well before (relayRoutes.ts). */
export const RELAY_SESSION_MAX_AGE_MS = 2 * 60 * 60 * 1000;
/** How many of each phone's recent offers are remembered, so a replayed one is refused. */
const SEEN_OFFERS_PER_PHONE = 64;

interface StoredSession {
  readonly phoneId: string;
  readonly purpose: RelaySessionPurpose;
  readonly key: Buffer;
  /** The pairing key the session was made under; a phone whose key changed loses its sessions. */
  readonly pairingKey: Buffer;
  readonly at: number;
}

/**
 * Session keys held in memory only. A restart drops them all, and the phone starts a new session.
 * Each phone keeps its newest few, each for a limited time; an open WebSocket holds its own key, so
 * dropping a session never cuts a live socket. Age is wall-clock time, which keeps running while the
 * Mac sleeps.
 */
export const makeRelaySessions = (now: () => number = () => Date.now()) => {
  const sessions = new Map<string, StoredSession>();
  const seenOffers = new Map<string, Array<string>>();
  const live = (entry: StoredSession) => now() - entry.at < RELAY_SESSION_MAX_AGE_MS;
  return {
    /** Whether this phone sent this offer lately: checked before any work, so a replay costs nothing. */
    offerSeen: (phoneId: string, offerKey: string): boolean =>
      seenOffers.get(phoneId)?.includes(offerKey) === true,
    /** Records an offer once it has started a session. */
    recordOffer: (phoneId: string, offerKey: string) => {
      const seen = seenOffers.get(phoneId) ?? [];
      seenOffers.set(phoneId, [...seen, offerKey].slice(-SEEN_OFFERS_PER_PHONE));
    },
    add: (
      session: string,
      phoneId: string,
      key: Buffer,
      pairingKey: Uint8Array,
      purpose: RelaySessionPurpose,
    ) => {
      for (const [name, entry] of sessions) if (!live(entry)) sessions.delete(name);
      sessions.set(session, {
        phoneId,
        purpose,
        key,
        pairingKey: Buffer.from(pairingKey),
        at: now(),
      });
      const mine = [...sessions].filter(([, entry]) => entry.phoneId === phoneId);
      for (const [old] of mine.slice(0, Math.max(0, mine.length - MAX_SESSIONS_PER_PHONE)))
        sessions.delete(old);
    },
    /**
     * The key for a session, only when the same phone opened it for this purpose under the pairing
     * key it has now, and the session hasn't run out. A WebSocket's session is taken: used once.
     */
    key: (
      session: string,
      phoneId: string,
      pairingKey: Uint8Array,
      purpose: RelaySessionPurpose,
    ): Buffer | null => {
      const entry = sessions.get(session);
      if (!entry) return null;
      if (!live(entry)) {
        sessions.delete(session);
        return null;
      }
      if (entry.phoneId !== phoneId || entry.purpose !== purpose) return null;
      if (
        entry.pairingKey.length !== pairingKey.length ||
        !NodeCrypto.timingSafeEqual(entry.pairingKey, pairingKey)
      )
        return null;
      if (purpose === "ws") sessions.delete(session);
      return entry.key;
    },
    size: () => sessions.size,
  };
};
