// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Socket from "effect/unstable/socket/Socket";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http";
import { describe, expect, it, vi } from "vite-plus/test";

import { openRelayBytes, sealRelayBytes } from "./relayCodec";
import { RELAY_SESSION_HEADER, rememberRelayRoute } from "./relayRoutes";
import {
  PHONE_ID_HEADER,
  relayAwareHttpClient,
  relayWebSocketConstructorLayer,
} from "./relayTransports";

const KEY = new Uint8Array(32).fill(7);
const PHONE_ID = "phone-id-test";
const SESSION = "session-test";
const SLUG = "k7m2q9x4p8rt";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const relayFaults: Array<[string, string]> = [];

const fixedRandom = (length: number) => new Uint8Array(length).fill(3);

vi.mock("./deviceRandom", () => ({
  deviceRandomBytes: (length: number) => new Uint8Array(length).fill(5),
}));

vi.mock("./relayCodecResolver", () => ({
  relayRouteForSlug: async (slug: string, origin: string) => {
    if (slug !== SLUG || origin !== `https://${SLUG}-m.relay.example.test`)
      throw new Error("no route");
    return { key: KEY, session: SESSION, phoneId: PHONE_ID };
  },
  reportRelayFault: (error: unknown, where: string) => {
    relayFaults.push([error instanceof Error ? error.message : String(error), where]);
  },
}));

describe("relayAwareHttpClient", () => {
  it("seals the request to the Mac, sends the phone ID and session, and opens the Mac's reply", async () => {
    const seen: { headers: Record<string, string>; body: string }[] = [];
    const base = HttpClient.make((request) =>
      Effect.promise(async () => {
        const body = request.body._tag === "Uint8Array" ? decoder.decode(request.body.body) : "";
        seen.push({ headers: request.headers, body });
        const reply = sealRelayBytes(KEY, encoder.encode('{"ok":true}'), fixedRandom);
        return HttpClientResponse.fromWeb(
          request,
          new Response(reply as BodyInit, { status: 200 }),
        );
      }),
    );
    const client = relayAwareHttpClient(base);

    const response = await Effect.runPromise(
      client.execute(
        HttpClientRequest.post(`https://${SLUG}-m.relay.example.test/v1/thing`).pipe(
          HttpClientRequest.bodyText('{"hello":"mac"}', "application/json"),
        ),
      ),
    );

    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers[PHONE_ID_HEADER]).toBe(PHONE_ID);
    expect(seen[0]?.headers[RELAY_SESSION_HEADER]).toBe(SESSION);
    expect(seen[0]?.body).not.toContain("hello");
    const opened = openRelayBytes(KEY, encoder.encode(seen[0]?.body ?? ""));
    expect(decoder.decode(opened)).toBe('{"hello":"mac"}');
    expect(await Effect.runPromise(response.text)).toBe('{"ok":true}');
  });

  effectIt.effect(
    "names the status and the step when the relay or the Mac refuses without sealing, and reports it",
    () =>
      Effect.gen(function* () {
        const base = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response('{"error":"not-linked"}', { status: 401 }),
            ),
          ),
        );
        const client = relayAwareHttpClient(base);

        const error = yield* Effect.flip(
          client.execute(
            HttpClientRequest.get(
              `https://${SLUG}-m.relay.example.test/api/auth/session?token=secret`,
            ),
          ),
        );

        expect(error.reason).toMatchObject({
          _tag: "TransportError",
          description: "Response 401 did not open under the pairing key.",
        });
        expect(relayFaults).toEqual([
          ["Response 401 did not open under the pairing key.", "relay request /api/auth/session"],
        ]);
      }),
  );

  it("leaves requests to other hosts unchanged", async () => {
    const seen: Record<string, string>[] = [];
    const base = HttpClient.make((request) =>
      Effect.sync(() => {
        seen.push(request.headers);
        return HttpClientResponse.fromWeb(request, new Response("plain", { status: 200 }));
      }),
    );
    const client = relayAwareHttpClient(base);

    await Effect.runPromise(
      client.execute(HttpClientRequest.get("https://accounts.example.test/v1/me")),
    );

    expect(seen[0]?.[PHONE_ID_HEADER]).toBeUndefined();
  });

  it("never takes a socket's session from the shared route: relay sockets come from their codec", async () => {
    const opened: { url: string; options: unknown }[] = [];
    class FakeSocket {
      constructor(url: string, _protocols?: unknown, options?: unknown) {
        opened.push({ url, options });
      }
    }
    const original = globalThis.WebSocket;
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    try {
      rememberRelayRoute(SLUG, { key: KEY, session: SESSION, phoneId: PHONE_ID });
      const make = await Effect.runPromise(
        Effect.gen(function* () {
          return yield* Socket.WebSocketConstructor;
        }).pipe(Effect.provide(relayWebSocketConstructorLayer)),
      );
      make(`wss://${SLUG}-m.relay.example.test/ws`);
      make("wss://accounts.example.test/ws");

      expect(opened[0]?.options).toBeUndefined();
      expect(opened[1]?.options).toBeUndefined();
    } finally {
      globalThis.WebSocket = original;
    }
  });
});
