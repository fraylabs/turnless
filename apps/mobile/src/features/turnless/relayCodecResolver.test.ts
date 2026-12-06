// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { beforeEach, vi } from "vite-plus/test";

import { x25519 } from "@noble/curves/ed25519.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

import {
  base64UrlDecode,
  base64UrlEncode,
  createPhoneIdentity,
  phoneIdOf,
  x25519PublicOf,
} from "./phoneKeys";
import {
  deriveRelayKey,
  openRelayBytes,
  RELAY_SESSION_ASK,
  RELAY_SESSION_CONFIRM,
  type RelaySessionOffer,
  relaySessionKeys,
  relaySessionTranscript,
  sealRelayBytes,
} from "./relayCodec";
import {
  forgetRelayRoute,
  PHONE_ID_HEADER,
  RELAY_ROUTE_MAX_AGE_MS,
  RELAY_SESSION_HEADER,
  verifiedRelayRoute,
} from "./relayRoutes";

const SLUG = "k7m2q9x4p8rt";
const SOCKET_URL = `wss://${SLUG}-m.relay.example.test/ws?wsTicket=test`;
const SESSION = { session: "session-1", accountId: "acc_1", expiresAt: "2099-01-01T00:00:00Z" };
const PHONE = createPhoneIdentity((length) => new Uint8Array(length).fill(11));
const MAC = createPhoneIdentity((length) => new Uint8Array(length).fill(13));
const PAIRING_KEY = deriveRelayKey(MAC.x25519Private, x25519PublicOf(PHONE));
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const fixedRandom = (length: number) => new Uint8Array(length).fill(3);

const state = {
  // What the device holds from an earlier run, and whether any screen has read it yet.
  saved: SESSION as typeof SESSION | null,
  loaded: false,
  accountSlugs: [SLUG],
  keyFetches: [] as string[],
  reported: [] as Array<[string, string]>,
  // What the Mac does with a session offer: answer it, or refuse with a status and body.
  macRefuses: null as { status: number; body: string } | null,
  sessions: [] as Array<{
    url: string;
    phoneId: string | null;
    session: string;
    purpose: string;
    key: Uint8Array;
  }>,
  // Bodies the Mac received, as sent.
  bodies: [] as string[],
};

/** The Mac's half of the handshake, as relaySession.ts does it, from the phone's own primitives. */
const macAnswers = (offer: RelaySessionOffer, phoneId: string) => {
  const macPrivate = new Uint8Array(32).fill(state.sessions.length + 21);
  const macX25519 = x25519.getPublicKey(macPrivate);
  const phoneX25519 = base64UrlDecode(offer.x25519);
  const phoneMlkem = base64UrlDecode(offer.mlkem);
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(
    phoneMlkem,
    new Uint8Array(32).fill(9),
  );
  const session = `session-${state.sessions.length + 1}`;
  const { key, confirmKey } = relaySessionKeys({
    pairingKey: PAIRING_KEY,
    x25519Secret: x25519.getSharedSecret(macPrivate, phoneX25519),
    mlkemSecret: sharedSecret,
    transcript: relaySessionTranscript({
      phoneId,
      session,
      purpose: offer.purpose,
      phoneX25519,
      phoneMlkem,
      macX25519,
      ciphertext: cipherText,
    }),
  });
  return {
    key,
    answer: {
      session,
      x25519: base64UrlEncode(macX25519),
      ciphertext: base64UrlEncode(cipherText),
      confirm: decoder.decode(
        sealRelayBytes(confirmKey, encoder.encode(RELAY_SESSION_CONFIRM), fixedRandom),
      ),
    },
  };
};

vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
  if (state.macRefuses)
    return new Response(state.macRefuses.body, { status: state.macRefuses.status });
  const headers = init.headers as Record<string, string>;
  const phoneId = headers[PHONE_ID_HEADER] ?? null;
  state.bodies.push(String(init.body));
  // The offer comes sealed under the pairing key, as the Mac requires.
  const offer = JSON.parse(
    decoder.decode(openRelayBytes(PAIRING_KEY, encoder.encode(String(init.body)))),
  ) as RelaySessionOffer;
  if (offer.ask !== RELAY_SESSION_ASK) return new Response("{}", { status: 400 });
  const { key, answer } = macAnswers(offer, phoneId ?? "");
  state.sessions.push({ url, phoneId, session: answer.session, purpose: offer.purpose, key });
  return new Response(JSON.stringify(answer), { status: 200 });
});

vi.mock("../../lib/faults", () => ({
  reportFault: (error: unknown, where: string) => {
    state.reported.push([error instanceof Error ? error.message : String(error), where]);
  },
}));
vi.mock("../account/accountClient", () => ({
  accountsBaseUrl: () => "https://accounts.example.test",
}));
vi.mock("../account/useAccountSession", () => ({
  ensureAccountSessionLoaded: async () => {
    state.loaded = true;
  },
  currentAccountSession: () => (state.loaded ? state.saved : null),
}));
vi.mock("./deviceRandom", () => ({
  deviceRandomBytes: (length: number) => new Uint8Array(length).fill(5),
}));
vi.mock("./phoneIdentityStore", () => ({
  loadOrCreatePhoneIdentity: async () => PHONE,
}));
vi.mock("./relayKeys", () => ({
  fetchVerifiedRelayKeys: async (input: { readonly sessionToken: string }) => {
    state.keyFetches.push(input.sessionToken);
    return state.accountSlugs.map((relaySlug) => ({
      macId: "mac-1",
      relaySlug,
      x25519Public: x25519PublicOf(MAC),
    }));
  },
}));

const { relayCodecForSocketUrl, relayRouteForSlug, relaySessionRefusal } =
  await import("./relayCodecResolver");
const ORIGIN = `https://${SLUG}-m.relay.example.test`;

/** Opens the codec's socket against a fake WebSocket and returns what it was opened with. */
const openSockets = (codec: unknown) => {
  const opened: Array<{ url: string; headers: Record<string, string> | undefined }> = [];
  function FakeSocket(
    url: string,
    _protocols?: unknown,
    options?: { readonly headers?: Record<string, string> },
  ) {
    opened.push({ url, headers: options?.headers });
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  try {
    const make = (codec as { webSocketConstructor?: (url: string) => unknown } | undefined)
      ?.webSocketConstructor;
    if (!make) throw new Error("The codec should open its own socket.");
    make(SOCKET_URL);
  } finally {
    globalThis.WebSocket = original;
  }
  return opened;
};

beforeEach(() => {
  forgetRelayRoute(SLUG);
  state.saved = SESSION;
  state.loaded = false;
  state.accountSlugs = [SLUG];
  state.keyFetches = [];
  state.reported = [];
  state.macRefuses = null;
  state.sessions = [];
  state.bodies = [];
  vi.useRealTimers();
});

describe("relayCodecForSocketUrl", () => {
  it.effect("gives no codec to an address that is not a relay address, and reads no account", () =>
    Effect.gen(function* () {
      const codec = yield* relayCodecForSocketUrl("wss://mac.example.test:3773/ws?wsTicket=test");
      expect(codec).toBeUndefined();
      expect(state.loaded).toBe(false);
      expect(state.keyFetches).toEqual([]);
    }),
  );

  it.effect(
    "reads the saved sign-in itself and seals under a fresh session with the Mac, so a paired Mac connects before any screen has loaded the account",
    () =>
      Effect.gen(function* () {
        const codec = yield* relayCodecForSocketUrl(SOCKET_URL);
        if (codec === undefined) throw new Error("Expected a codec for a relay address.");

        expect(state.keyFetches).toEqual([SESSION.session]);
        expect(state.sessions.map(({ url, phoneId }) => ({ url, phoneId }))).toEqual([
          {
            url: `https://${SLUG}-m.relay.example.test/turnless-e2e/v2/session`,
            phoneId: phoneIdOf(PHONE),
          },
        ]);
        const macKey = state.sessions[0]!.key;
        // The Mac opens what the phone seals, and the phone opens what the Mac seals.
        const fromPhone = openRelayBytes(macKey, encoder.encode(codec.seal('{"hello":"mac"}')));
        expect(decoder.decode(fromPhone)).toBe('{"hello":"mac"}');
        const fromMac = decoder.decode(
          sealRelayBytes(macKey, encoder.encode('{"hello":"phone"}'), fixedRandom),
        );
        expect(codec.open(fromMac)).toBe('{"hello":"phone"}');
        // Nothing is sealed under the pairing key alone.
        expect(() => openRelayBytes(PAIRING_KEY, encoder.encode(codec.seal("x")))).toThrow();
        // The offer never goes out in the clear.
        expect(state.bodies[0]).not.toContain(RELAY_SESSION_ASK);
        // The codec opens its own socket, carrying this phone's ID and this session.
        const opened = openSockets(codec);
        expect(opened).toEqual([
          {
            url: SOCKET_URL,
            headers: { [PHONE_ID_HEADER]: phoneIdOf(PHONE), [RELAY_SESSION_HEADER]: "session-1" },
          },
        ]);
        // A socket's session is its own: requests do not pick it up.
        expect(verifiedRelayRoute(SLUG)).toBeUndefined();
      }),
  );

  it.effect("starts a new session for every socket, without reading the account again", () =>
    Effect.gen(function* () {
      const first = yield* relayCodecForSocketUrl(SOCKET_URL);
      const second = yield* relayCodecForSocketUrl(SOCKET_URL);
      expect(state.keyFetches).toHaveLength(1);
      expect(state.sessions.map(({ session }) => session)).toEqual(["session-1", "session-2"]);
      expect(state.sessions[0]!.key).not.toEqual(state.sessions[1]!.key);
      // Each socket carries its own session, even when opened after the other's handshake.
      const sessionOf = (codec: typeof first) =>
        openSockets(codec)[0]?.headers?.[RELAY_SESSION_HEADER];
      expect(sessionOf(second)).toBe("session-2");
      expect(sessionOf(first)).toBe("session-1");
    }),
  );

  it.effect("asks for a Mac update when the Mac is too old to start a session", () =>
    Effect.gen(function* () {
      state.macRefuses = { status: 404, body: '{"error":"not-available-remotely"}' };
      const error = yield* Effect.flip(relayCodecForSocketUrl(SOCKET_URL));
      expect(error).toMatchObject({
        _tag: "ConnectionBlockedError",
        reason: "unsupported",
        message: "Update Turnless on this Mac to reach it from this phone.",
      });
      expect(verifiedRelayRoute(SLUG)).toBeUndefined();
    }),
  );

  it.effect("retries, reading the account again, when the Mac's answer does not check out", () =>
    Effect.gen(function* () {
      state.macRefuses = {
        status: 200,
        body: '{"session":"s","x25519":"AAAA","ciphertext":"AAAA","confirm":"{}"}',
      };
      const error = yield* Effect.flip(relayCodecForSocketUrl(SOCKET_URL));
      expect(error).toMatchObject({ _tag: "ConnectionTransientError" });
      state.macRefuses = null;
      yield* relayCodecForSocketUrl(SOCKET_URL);
      expect(state.keyFetches).toHaveLength(2);
    }),
  );

  it.effect(
    "blocks with a plain reason when the phone is signed out, and reports each cause once",
    () =>
      Effect.gen(function* () {
        state.saved = null;
        const first = yield* Effect.flip(relayCodecForSocketUrl(SOCKET_URL));
        yield* Effect.flip(relayCodecForSocketUrl(SOCKET_URL));
        expect(first).toMatchObject({
          _tag: "ConnectionBlockedError",
          message: "Sign in to Turnless to reach this Mac.",
        });
        expect(state.reported).toEqual([["Sign in to Turnless to reach this Mac.", "relay route"]]);
      }),
  );

  it.effect("blocks when the Mac is not on the account this phone is signed in to", () =>
    Effect.gen(function* () {
      state.accountSlugs = ["z9z9z9z9z9z9"];
      const error = yield* Effect.flip(relayCodecForSocketUrl(SOCKET_URL));
      expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "authentication" });
      expect(error.message).toContain("same account");
      expect(verifiedRelayRoute(SLUG)).toBeUndefined();
      expect(state.reported.map(([, where]) => where)).toEqual(["relay route"]);
    }),
  );
});

describe("relayRouteForSlug", () => {
  it("shares one handshake between requests made together, and keeps it for later ones", async () => {
    const routes = await Promise.all([
      relayRouteForSlug(SLUG, ORIGIN),
      relayRouteForSlug(SLUG, ORIGIN),
      relayRouteForSlug(SLUG, ORIGIN),
    ]);
    expect(state.sessions).toHaveLength(1);
    expect(routes.map((route) => route.session)).toEqual(["session-1", "session-1", "session-1"]);
    expect((await relayRouteForSlug(SLUG, ORIGIN)).session).toBe("session-1");
    // A socket's own session leaves the requests' one alone, and the Mac is told it is a socket's.
    await relayRouteForSlug(SLUG, ORIGIN, { socket: true });
    expect(verifiedRelayRoute(SLUG)?.session).toBe("session-1");
    expect(state.sessions.map((session) => session.purpose)).toEqual(["http", "ws"]);
  });

  it("starts a new session for requests once the old one has been used for a while", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    expect((await relayRouteForSlug(SLUG, ORIGIN)).session).toBe("session-1");
    vi.setSystemTime(1_000_000 + RELAY_ROUTE_MAX_AGE_MS - 1);
    expect((await relayRouteForSlug(SLUG, ORIGIN)).session).toBe("session-1");
    vi.setSystemTime(1_000_000 + RELAY_ROUTE_MAX_AGE_MS);
    expect((await relayRouteForSlug(SLUG, ORIGIN)).session).toBe("session-2");
  });

  it("says why a session was not started, and does not report the relay not carrying the Mac", async () => {
    const refusalOf = async (send: typeof fetch) => {
      const error = await relayRouteForSlug(SLUG, ORIGIN, { send }).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      return relaySessionRefusal(error);
    };
    const answers = (status: number, body: string) =>
      (async () => new Response(body, { status })) as unknown as typeof fetch;
    expect(await refusalOf(answers(404, '{"ok":false,"error":"not-found"}'))).toMatchObject({
      status: 404,
      macOwn404: false,
    });
    expect(state.reported).toEqual([]);
    expect(await refusalOf(answers(404, '{"error":"not-available-remotely"}'))).toMatchObject({
      status: 404,
      macOwn404: true,
    });
    expect(await refusalOf(answers(403, "{}"))).toMatchObject({ status: 403, badAnswer: false });
    expect(await refusalOf(answers(200, "{}"))).toMatchObject({ status: 200, badAnswer: true });
    const offline = (async () => {
      throw new TypeError("Network request failed");
    }) as unknown as typeof fetch;
    expect(await refusalOf(offline)).toMatchObject({ status: 0 });
    // A refusal before any offer is made carries no reason of this kind.
    state.saved = null;
    expect(await refusalOf(answers(200, "{}"))).toBeUndefined();
  });
});
