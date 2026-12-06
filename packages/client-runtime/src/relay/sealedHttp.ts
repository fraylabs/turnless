import * as Effect from "effect/Effect";
import { HttpBody, HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/unstable/http";

/**
 * Seals phone HTTP bodies end to end for relay connections. Request bodies are sealed before they
 * leave the phone; response bodies are opened when they arrive. The codec is injected, so this
 * module holds no key material. Bodies the relay path cannot carry (form data, streams) fail
 * loudly rather than going out in the clear.
 */
export interface RelayBytesCodec {
  readonly seal: (plaintext: Uint8Array) => Uint8Array;
  readonly open: (sealed: Uint8Array) => Uint8Array;
}

const textEncoder = new TextEncoder();

const refused = (request: HttpClientRequest.HttpClientRequest, reason: string) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({
      request,
      description: reason,
    }),
  });

/** The bytes of a body we can seal, or undefined when the body is empty. */
const bodyBytes = (
  request: HttpClientRequest.HttpClientRequest,
): Effect.Effect<Uint8Array | undefined, HttpClientError.HttpClientError> => {
  const body = request.body;
  if (body._tag === "Empty") return Effect.succeed(undefined);
  if (body._tag === "Uint8Array") return Effect.succeed(body.body);
  if (body._tag === "Raw") {
    if (body.body === undefined || body.body === null) return Effect.succeed(undefined);
    if (typeof body.body === "string") return Effect.succeed(textEncoder.encode(body.body));
    if (body.body instanceof Uint8Array) return Effect.succeed(body.body);
  }
  return Effect.fail(refused(request, "This request body cannot be sealed for the relay."));
};

/** Wraps a client so every request body is sealed and every response body is opened. */
export const sealedHttpClient = (
  client: HttpClient.HttpClient,
  codec: RelayBytesCodec,
): HttpClient.HttpClient => {
  const sealing = HttpClient.mapRequestEffect(client, (request) =>
    Effect.gen(function* () {
      const bytes = yield* bodyBytes(request);
      if (bytes === undefined) return request;
      // The Mac opens the body and hands it to its own server under the type sent here, so the
      // type stays the request's own. A form body relabelled as JSON is refused there (415), and
      // the sign-in exchange (/oauth/token) is a form body.
      const body = request.body;
      const contentType =
        "contentType" in body && typeof body.contentType === "string" && body.contentType.length > 0
          ? body.contentType
          : "application/json";
      return HttpClientRequest.setBody(
        request,
        HttpBody.uint8Array(codec.seal(bytes), contentType),
      );
    }),
  );
  return HttpClient.transform(sealing, (effect, request) =>
    effect.pipe(
      Effect.flatMap((response) => {
        // 204 and 304 carry no body; anything else from the Mac is sealed by its connector.
        if (response.status === 204 || response.status === 304) return Effect.succeed(response);
        return Effect.gen(function* () {
          const sealed = yield* response.arrayBuffer.pipe(
            Effect.mapError((error) => refused(request, String(error))),
          );
          if (sealed.byteLength === 0) return response;
          const opened = yield* Effect.try({
            try: () => codec.open(new Uint8Array(sealed)),
            catch: () =>
              refused(request, `Response ${response.status} did not open under the pairing key.`),
          });
          const headers = Object.fromEntries(Object.entries(response.headers));
          return HttpClientResponse.fromWeb(
            request,
            new Response(opened as BodyInit, { status: response.status, headers }),
          );
        });
      }),
    ),
  );
};
