// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { beforeEach, vi } from "vite-plus/test";

import { createPhoneIdentity, phoneIdOf, x25519PublicOf } from "./phoneKeys";
import { deriveRelayKey, openRelayBytes, sealRelayBytes } from "./relayCodec";
import { forgetRelayRoute, verifiedRelayRoute } from "./relayRoutes";

const SLUG = "k7m2q9x4p8rt";
const SOCKET_URL = `wss://${SLUG}-m.relay.example.test/ws?wsTicket=test`;
const SESSION = { session: "session-1", accountId: "acc_1", expiresAt: "2099-01-01T00:00:00Z" };
const PHONE = createPhoneIdentity((length) => new Uint8Array(length).fill(11));
const MAC = createPhoneIdentity((length) => new Uint8Array(length).fill(13));
const MAC_KEY = deriveRelayKey(MAC.x25519Private, x25519PublicOf(PHONE));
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
};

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

const { relayCodecForSocketUrl } = await import("./relayCodecResolver");

beforeEach(() => {
  forgetRelayRoute(SLUG);
  state.saved = SESSION;
  state.loaded = false;
  state.accountSlugs = [SLUG];
  state.keyFetches = [];
  state.reported = [];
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
    "reads the saved sign-in itself and seals to the Mac's key, so a paired Mac connects before any screen has loaded the account",
    () =>
      Effect.gen(function* () {
        const codec = yield* relayCodecForSocketUrl(SOCKET_URL);
        if (codec === undefined) throw new Error("Expected a codec for a relay address.");

        expect(state.keyFetches).toEqual([SESSION.session]);
        // The Mac opens what the phone seals, and the phone opens what the Mac seals.
        const fromPhone = openRelayBytes(MAC_KEY, encoder.encode(codec.seal('{"hello":"mac"}')));
        expect(decoder.decode(fromPhone)).toBe('{"hello":"mac"}');
        const fromMac = decoder.decode(
          sealRelayBytes(MAC_KEY, encoder.encode('{"hello":"phone"}'), fixedRandom),
        );
        expect(codec.open(fromMac)).toBe('{"hello":"phone"}');
        // The route is known before the socket opens, so the socket carries this phone's ID.
        expect(verifiedRelayRoute(SLUG)?.phoneId).toBe(phoneIdOf(PHONE));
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
