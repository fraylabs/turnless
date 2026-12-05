import * as Effect from "effect/Effect";
import * as Tracer from "effect/Tracer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { ServerConfig } from "../config.ts";
import {
  extensionAction,
  extensionInvalid,
  extensionMacUnreachable,
  extensionManifest,
  extensionNotHere,
  extensionNotLoaded,
  extensionScreen,
  extensionTooLarge,
  extensionUnreachable,
} from "./extension.ts";

const token = "synthetic-custody-token-0123456789abcdef0123456789";
const search = "synthetic-search-text";
const secret = "synthetic-secret-value";

afterEach(() => {
  vi.unstubAllGlobals();
});

type Reply = { status: number; body: unknown } | "unreachable";

/** Runs one call against a stubbed custody reply; returns the result, every span and what custody got. */
const run = async <A>(effect: Effect.Effect<A, never, never>, reply: Reply, broker = true) => {
  const sent: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      if (reply === "unreachable") throw new TypeError("fetch failed");
      return new Response(JSON.stringify(reply.body), { status: reply.status });
    }),
  );
  const spans: Array<{ name: string; attributes: Record<string, unknown> }> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        spans.push({ name: span.name, attributes: Object.fromEntries(span.attributes) });
      };
      return span;
    },
  });
  const result = await Effect.runPromise(
    effect.pipe(
      Effect.withTracer(tracer),
      Effect.provideService(ServerConfig, {
        actasCustody: broker ? { url: "http://127.0.0.1:9/custody", token } : undefined,
      } as unknown as ServerConfig["Service"]),
    ),
  );
  return { result, spans, sent };
};

const records = (spans: Array<{ name: string; attributes: Record<string, unknown> }>) =>
  spans.filter((span) => span.name === "turnless.extension").map((span) => span.attributes);

const expectClean = (spans: unknown) => {
  const everything = JSON.stringify(spans);
  for (const value of [search, secret, token, "Bearer"]) expect(everything).not.toContain(value);
};

describe("extension relay", () => {
  const manifest = { id: "actas", name: "ActAs", home: "home", screens: [] };

  it("asks custody for the manifest and passes it through", async () => {
    const { result, spans, sent } = await run(extensionManifest(), {
      status: 200,
      body: { result: { ok: true, status: 200, data: manifest } },
    });
    expect(result).toEqual({ manifest, reason: null });
    expect(sent).toEqual([{ operation: "extension", extension: "actas", call: "manifest" }]);
    expect(records(spans)).toEqual([
      {
        "extension.id": "actas",
        "extension.screen": "",
        "extension.action": "",
        "extension.outcome": "ok",
        "extension.http_status": 200,
        "extension.code": "",
      },
    ]);
    expectClean(spans);
  });

  it("forwards screen params and records only the screen id", async () => {
    const screen = { title: "Find", blocks: [] };
    const { result, spans, sent } = await run(
      extensionScreen({ extension: "actas", screen: "find", params: { q: search } }),
      { status: 200, body: { result: { ok: true, status: 200, data: screen } } },
    );
    expect(result).toEqual({ screen, reason: null });
    expect(sent).toEqual([
      { operation: "extension", extension: "actas", call: "screen", screen: "find", params: { q: search } },
    ]);
    expect(records(spans)).toEqual([
      {
        "extension.id": "actas",
        "extension.screen": "find",
        "extension.action": "",
        "extension.outcome": "ok",
        "extension.http_status": 200,
        "extension.code": "",
      },
    ]);
    expectClean(spans);
  });

  it("maps each action outcome and never traces the input", async () => {
    const action = extensionAction({ extension: "actas", action: "add-secret", input: { value: secret } });
    const cases: Array<[Reply, unknown, string, number | "", string]> = [
      [
        { status: 200, body: { result: { ok: true, status: 201, data: { outcome: "done" } } } },
        { reply: { outcome: "done" }, reason: null },
        "ok",
        201,
        "",
      ],
      [
        { status: 200, body: { result: { ok: false, status: 400, code: "invalid_request" } } },
        { reply: null, reason: "ActAs refused it (HTTP 400, invalid_request)." },
        "refused",
        400,
        "invalid_request",
      ],
      [
        {
          status: 200,
          body: { result: { ok: false, status: 404, code: "unknown_screen", message: "No such screen." } },
        },
        { reply: null, reason: "No such screen. (unknown_screen)" },
        "refused",
        404,
        "unknown_screen",
      ],
      [
        { status: 200, body: { result: { ok: false, status: 400, code: null, message: "Bad input." } } },
        { reply: null, reason: "Bad input. (HTTP 400)" },
        "refused",
        400,
        "",
      ],
      [
        { status: 200, body: { result: { ok: false, status: 403, code: null } } },
        { reply: null, reason: "ActAs refused it (HTTP 403)." },
        "refused",
        403,
        "",
      ],
      [
        { status: 200, body: { result: { ok: false, reason: "not-loaded" } } },
        { reply: null, reason: extensionNotLoaded },
        "not-loaded",
        "",
        "",
      ],
      [
        { status: 200, body: { result: { ok: false, reason: "unreachable" } } },
        { reply: null, reason: extensionUnreachable },
        "unreachable",
        "",
        "",
      ],
      ["unreachable", { reply: null, reason: extensionMacUnreachable }, "unreachable", "", ""],
      [
        { status: 400, body: { error: "Use the host ActAs extension request." } },
        { reply: null, reason: extensionInvalid },
        "refused",
        "",
        "",
      ],
    ];
    for (const [reply, expected, outcome, status, code] of cases) {
      const { result, spans, sent } = await run(action, reply);
      expect(result).toEqual(expected);
      expect(sent).toEqual([
        { operation: "extension", extension: "actas", call: "action", action: "add-secret", input: { value: secret } },
      ]);
      expect(records(spans)).toEqual([
        {
          "extension.id": "actas",
          "extension.screen": "",
          "extension.action": "add-secret",
          "extension.outcome": outcome,
          "extension.http_status": status,
          "extension.code": code,
        },
      ]);
      expectClean(spans);
    }
  });

  it("drops a code that isn't code-shaped", async () => {
    const { result } = await run(extensionManifest(), {
      status: 200,
      body: { result: { ok: false, status: 400, code: "Leaked " + secret } },
    });
    expect(result).toEqual({ manifest: null, reason: "ActAs refused it (HTTP 400)." });
  });

  it("refuses a screen over 64 KB", async () => {
    const { result, spans } = await run(extensionScreen({ extension: "actas", screen: "home" }), {
      status: 200,
      body: { result: { ok: true, status: 200, data: { title: "x".repeat(70_000), blocks: [] } } },
    });
    expect(result).toEqual({ screen: null, reason: extensionTooLarge });
    expect(records(spans)[0]?.["extension.outcome"]).toBe("refused");
  });

  it("says the Mac is needed when there is no custody broker", async () => {
    const { result, spans, sent } = await run(
      extensionAction({ extension: "actas", action: "add-secret", input: { value: secret } }),
      "unreachable",
      false,
    );
    expect(result).toEqual({ reply: null, reason: extensionNotHere });
    expect(sent).toEqual([]);
    expect(records(spans)[0]?.["extension.outcome"]).toBe("unreachable");
    expectClean(spans);
  });
});
