// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { sealedHttpClient } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Socket from "effect/unstable/socket/Socket";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/unstable/http";

import { deviceRandomBytes } from "./deviceRandom";
import { openRelayBytes, sealRelayBytes } from "./relayCodec";
import { relayRouteForSlug, reportRelayFault } from "./relayCodecResolver";
import { forgetRelayRoute, relaySlugOfUrl, verifiedRelayRoute } from "./relayRoutes";

/**
 * The phone's transports for relay hosts. Every request and WebSocket to <slug>-m.<zone> carries the
 * phone ID the Mac checks, and every HTTP body is sealed under the Mac's route. Other hosts pass through unchanged.
 */

/** Must match PHONE_ID_HEADER in apps/server/src/turnless/relayConnector.ts. */
export const PHONE_ID_HEADER = "x-turnless-phone-id";

const transportError = (request: HttpClientRequest.HttpClientRequest, description: string) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({ request, description }),
  });

const failureReason = (error: HttpClientError.HttpClientError): string => {
  const reason = error.reason as {
    readonly _tag: string;
    readonly description?: string | undefined;
  };
  return reason.description ?? reason._tag;
};

export const relayAwareHttpClient = (base: HttpClient.HttpClient): HttpClient.HttpClient =>
  HttpClient.transform(base, (effect, request) => {
    const slug = relaySlugOfUrl(request.url);
    if (slug === undefined) return effect;
    return Effect.gen(function* () {
      const route = yield* Effect.tryPromise({
        try: () => relayRouteForSlug(slug),
        catch: (error) =>
          transportError(request, error instanceof Error ? error.message : "Relay key lookup failed."),
      });
      const sealing = sealedHttpClient(base, {
        seal: (plaintext) => sealRelayBytes(route.key, plaintext, deviceRandomBytes),
        open: (sealed) => openRelayBytes(route.key, sealed),
      });
      return yield* sealing.execute(HttpClientRequest.setHeader(request, PHONE_ID_HEADER, route.phoneId));
    }).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          forgetRelayRoute(slug);
          // The path says which step failed. The error's own text holds the whole address, and a
          // query can carry a ticket, so only the plain reason is sent.
          reportRelayFault(
            new Error(failureReason(error)),
            `relay request ${new URL(request.url).pathname}`,
          );
        }),
      ),
    );
  });

/** The phone ID header for a relay WebSocket, once the Mac's route is verified. */
export const relayWebSocketHeaders = (url: string): Record<string, string> | undefined => {
  const slug = relaySlugOfUrl(url);
  const route = slug === undefined ? undefined : verifiedRelayRoute(slug);
  return route ? { [PHONE_ID_HEADER]: route.phoneId } : undefined;
};

/** A WebSocket constructor that adds the phone ID header to relay sockets. Other sockets are unchanged. */
export const relayWebSocketConstructorLayer = Layer.succeed(Socket.WebSocketConstructor)(
  (url, protocols) => {
    const headers = relayWebSocketHeaders(url);
    if (headers === undefined) return new globalThis.WebSocket(url, protocols);
    // React Native's WebSocket takes a third, headers option that the DOM types leave out.
    const WithHeaders = globalThis.WebSocket as unknown as new (
      url: string,
      protocols: string | Array<string> | undefined,
      options: { readonly headers: Record<string, string> },
    ) => globalThis.WebSocket;
    return new WithHeaders(url, protocols, { headers });
  },
);
