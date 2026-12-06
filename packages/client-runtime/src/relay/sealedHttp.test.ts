import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpBody, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http";

import { sealedHttpClient, type RelayBytesCodec } from "./sealedHttp.ts";

// A stand-in codec (reversible XOR with a prefix). The real envelope is covered in the app's crypto
// tests; this checks that bodies are sealed on the way out and opened on the way back.
const XOR = 0x5a;
const codec: RelayBytesCodec = {
  seal: (plain) => Uint8Array.from(plain, (b) => b ^ XOR),
  open: (sealed) => {
    return Uint8Array.from(sealed, (b) => b ^ XOR);
  },
};

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe("sealedHttpClient", () => {
  it("seals the request body in transit and opens the Mac's sealed response", async () => {
    const onWire: Array<Uint8Array> = [];
    // The fake relay carries the phone's sealed request to a fake Mac, which opens it and answers sealed.
    const relay = HttpClient.make((request) =>
      Effect.gen(function* () {
        const body = request.body;
        if (body._tag !== "Uint8Array") throw new Error("expected sealed bytes on the wire");
        onWire.push(body.body);
        const macSaw = codec.open(body.body);
        const reply = codec.seal(new TextEncoder().encode(`mac got ${text(macSaw)}`));
        return HttpClientResponse.fromWeb(
          request,
          new Response(reply as BodyInit, { status: 200, headers: { "content-type": "text/plain" } }),
        );
      }),
    );
    const phone = sealedHttpClient(relay, codec);
    const response = await Effect.runPromise(
      phone.execute(
        HttpClientRequest.post("https://relay.example.invalid/rpc").pipe(
          HttpClientRequest.bodyText('{"method":"ping"}'),
        ),
      ).pipe(Effect.flatMap((response) => response.text)),
    );
    expect(response).toBe('mac got {"method":"ping"}');
    expect(text(onWire[0]!)).not.toContain("ping");
  });

  it("keeps the body's own type, so the Mac's server reads a form as a form", async () => {
    const types: Array<string> = [];
    const relay = HttpClient.make((request) =>
      Effect.sync(() => {
        const body = request.body;
        if (body._tag !== "Uint8Array") throw new Error("expected sealed bytes on the wire");
        types.push(body.contentType);
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
      }),
    );
    const phone = sealedHttpClient(relay, codec);
    const form = new TextEncoder().encode("grant_type=exchange&subject_token=made-up");
    await Effect.runPromise(
      phone.execute(
        HttpClientRequest.post("https://relay.example.invalid/oauth/token").pipe(
          HttpClientRequest.setBody(HttpBody.uint8Array(form, "application/x-www-form-urlencoded")),
        ),
      ),
    );
    await Effect.runPromise(
      phone.execute(
        HttpClientRequest.post("https://relay.example.invalid/rpc").pipe(
          HttpClientRequest.setBody(HttpBody.uint8Array(form, "application/json")),
        ),
      ),
    );
    expect(types).toEqual(["application/x-www-form-urlencoded", "application/json"]);
  });

  it("leaves an empty body and a 204 response untouched", async () => {
    const relay = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }))),
    );
    const phone = sealedHttpClient(relay, codec);
    const exit = await Effect.runPromiseExit(
      phone.execute(HttpClientRequest.get("https://relay.example.invalid/x")),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it("refuses a body it cannot seal instead of sending it in the clear", async () => {
    const sent: Array<unknown> = [];
    const relay = HttpClient.make((request) =>
      Effect.sync(() => {
        sent.push(request.body._tag);
        return HttpClientResponse.fromWeb(request, new Response("ok", { status: 200 }));
      }),
    );
    const phone = sealedHttpClient(relay, codec);
    const form = HttpClientRequest.post("https://relay.example.invalid/up").pipe(
      HttpClientRequest.setBody(HttpBody.formData(new FormData())),
    );
    expect(Exit.isFailure(await Effect.runPromiseExit(phone.execute(form)))).toBe(true);
    expect(sent).toEqual([]);
  });
});
