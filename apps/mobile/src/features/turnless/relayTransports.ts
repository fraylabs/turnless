// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { sealedHttpClient } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Socket from "effect/unstable/socket/Socket";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/unstable/http";

import { deviceRandomBytes } from "./deviceRandom";
import { openRelayBytes, sealRelayBytes } from "./relayCodec";
import { relayRouteForSlug, reportRelayFault } from "./relayCodecResolver";
import {
  forgetRelayRoute,
  PHONE_ID_HEADER,
  relayOriginOfUrl,
  relayRouteHeaders,
  relaySlugOfUrl,
} from "./relayRoutes";

export { PHONE_ID_HEADER };

/**
 * The phone's transports for relay hosts. Every request and WebSocket to <slug>-m.<zone> carries the
 * phone ID the Mac checks and the session it is sealed under, and every HTTP body is sealed with that
 * session's key. Other hosts pass through unchanged.
 */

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
        try: () => relayRouteForSlug(slug, relayOriginOfUrl(request.url)),
        catch: (error) =>
          transportError(
            request,
            error instanceof Error ? error.message : "Relay key lookup failed.",
          ),
      });
      const sealing = sealedHttpClient(base, {
        seal: (plaintext) => sealRelayBytes(route.key, plaintext, deviceRandomBytes),
        open: (sealed) => openRelayBytes(route.key, sealed),
      });
      return yield* sealing.execute(
        HttpClientRequest.setHeaders(request, relayRouteHeaders(route)),
      );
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

/**
 * The phone's WebSocket constructor. A relay socket is opened by its own frame codec
 * (relayCodecForSocketUrl), which carries that socket's own session; this one opens every other
 * socket, so it never reads a session another socket or request set up.
 */
export const relayWebSocketConstructorLayer = Layer.succeed(Socket.WebSocketConstructor)(
  (url, protocols) => new globalThis.WebSocket(url, protocols),
);
