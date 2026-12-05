import * as Effect from "effect/Effect";
import * as Tracer from "effect/Tracer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { ServerConfig } from "../config.ts";
import {
  addSecret,
  custodySecretsAddResult,
  secretsAddFailed,
  secretsAddNotLoaded,
  secretsAddRecord,
} from "./secretsAdd.ts";

describe("add secret custody reply", () => {
  it("keeps only the /new/ path when it saved", () => {
    expect(
      custodySecretsAddResult(200, {
        result: { saved: true, path: "/new/20261102-3fa9", value: "synthetic-value" },
      }),
    ).toEqual({ path: "/new/20261102-3fa9", reason: null });
  });

  it("refuses a path outside /new/", () => {
    expect(custodySecretsAddResult(200, { result: { saved: true, path: "/company/x" } })).toEqual({
      path: null,
      reason: secretsAddFailed,
    });
  });

  it("asks to open Turnless on the Mac while custody isn't loaded", () => {
    expect(
      custodySecretsAddResult(200, { result: { saved: false, reason: "not-loaded" } }),
    ).toEqual({
      path: null,
      reason: secretsAddNotLoaded,
    });
  });

  it("passes custody's own ActAs sentence and hides anything else", () => {
    expect(
      custodySecretsAddResult(400, {
        error: "ActAs could not be reached. Check the configured API and try again.",
      }),
    ).toEqual({
      path: null,
      reason: "ActAs could not be reached. Check the configured API and try again.",
    });
    expect(custodySecretsAddResult(400, { error: "synthetic-value leaked" })).toEqual({
      path: null,
      reason: secretsAddFailed,
    });
    expect(custodySecretsAddResult(502, undefined)).toEqual({
      path: null,
      reason: secretsAddFailed,
    });
  });
});

describe("add secret local record", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const value = "synthetic-secret-value";
  const note = "Synthetic Stripe note";
  const token = "synthetic-custody-token-0123456789abcdef0123456789";

  /** Runs one attempt against a stubbed custody reply; returns every span it left. */
  const attempt = async (
    reply: { status: number; body: unknown } | "unreachable",
    connected = true,
  ) => {
    const operations: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, request: RequestInit) => {
        const body = JSON.parse(String(request.body));
        operations.push(body.operation);
        if (body.operation === "vault-availability") {
          expect(Object.keys(body)).toEqual(["operation"]);
          return Response.json({ result: { connected } });
        }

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
      addSecret({ value, note }).pipe(
        Effect.withTracer(tracer),
        Effect.provideService(ServerConfig, {
          actasCustody: { url: "http://127.0.0.1:9/custody", token },
        } as unknown as ServerConfig["Service"]),
      ),
    );
    return { result, spans, operations };
  };

  it("#187 checks the connection before sending a save to custody", async () => {
    const reply = { status: 200, body: { result: { saved: false, reason: "not-loaded" } } };
    const disconnected = await attempt(reply, false);
    expect(disconnected.operations).toEqual(["vault-availability"]);
    expect(disconnected.result.reason).toContain("needs a connected vault account");
    const connected = await attempt(reply);
    expect(connected.operations).toEqual(["vault-availability", "secrets-add"]);
    expect(connected.result.reason).toBe(secretsAddNotLoaded);
  });

  it("records each outcome with its status and ActAs code, and never the value, note or path", async () => {
    const cases = [
      [
        { status: 200, body: { result: { saved: true, path: "/new/20261102-3fa9" } } },
        "saved",
        200,
        "",
      ],
      [
        { status: 403, body: { error: "ActAs refused it (HTTP 403, forbidden)." } },
        "refused",
        403,
        "forbidden",
      ],
      [
        { status: 200, body: { result: { saved: false, reason: "not-loaded" } } },
        "not-loaded",
        200,
        "",
      ],
      ["unreachable", "unreachable", "", ""],
    ] as const;
    for (const [reply, outcome, status, code] of cases) {
      const { spans } = await attempt(reply);
      const records = spans.filter((span) => span.name === "turnless.secrets.add");
      expect(records).toEqual([
        {
          name: "turnless.secrets.add",
          attributes: {
            "secrets.outcome": outcome,
            "secrets.http_status": status,
            "secrets.code": code,
          },
        },
      ]);
      const everything = JSON.stringify(spans);
      for (const secret of [value, note, token, "3fa9", "Bearer"])
        expect(everything).not.toContain(secret);
    }
  });

  it("reads ActAs's status and code only from custody's fixed refusal sentence", () => {
    expect(secretsAddRecord(400, { error: "ActAs refused it (HTTP 403)." })).toEqual({
      outcome: "refused",
      httpStatus: 403,
      code: null,
    });
    expect(secretsAddRecord(400, { error: "synthetic-secret-value leaked" })).toEqual({
      outcome: "refused",
      httpStatus: 400,
      code: null,
    });
  });
});
