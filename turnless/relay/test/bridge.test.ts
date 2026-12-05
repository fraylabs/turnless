// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics globalTimers:off - plain Worker-side test, not Effect code.
import { describe, expect, it } from "vite-plus/test";

import {
  BridgeCore,
  fromBase64,
  headersForMac,
  HTTP_TIMEOUT_MS,
  toBase64,
  type FromMac,
  type ToMac,
} from "../src/bridge.ts";

/** A BridgeCore wired to an in-memory "Mac" that answers like the connector does. */
function harness(options: { macOnline?: boolean } = {}) {
  const toMac: ToMac[] = [];
  const toPhone: Array<{ id: string; text?: string; binary?: Uint8Array }> = [];
  const closed: Array<{ id: string; code: number }> = [];
  const timers: Array<() => void> = [];
  let next = 0;
  let online = options.macOnline ?? true;
  const core = new BridgeCore({
    macSocket: () => (online ? { send: (frame) => toMac.push(JSON.parse(frame) as ToMac) } : null),
    sendToPhone: (id, frame) => toPhone.push({ id, ...frame }),
    closePhone: (id, code) => closed.push({ id, code }),
    newId: () => `r${++next}`,
    setTimer: (_ms, run) => {
      timers.push(run);
      return () => timers.splice(timers.indexOf(run), 1);
    },
  });
  const fromMac = (frame: FromMac) => core.macMessage(JSON.stringify(frame));
  return { core, toMac, toPhone, closed, timers, fromMac, goOffline: () => (online = false) };
}

describe("BridgeCore HTTP", () => {
  it("carries a request to the Mac and its answer back", async () => {
    const h = harness();
    const pending = h.core.forwardHttp(
      new Request("https://x-m.turnless.sh/oauth/token?a=1", {
        method: "POST",
        headers: { authorization: "Bearer t", "cf-connecting-ip": "1.2.3.4", host: "x" },
        body: "grant=1",
      }),
    );
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const sent = h.toMac[0] as Extract<ToMac, { type: "http" }>;
    expect(sent).toMatchObject({ type: "http", method: "POST", path: "/oauth/token?a=1" });
    expect(sent.headers).toContainEqual(["authorization", "Bearer t"]);
    expect(sent.headers.map(([name]) => name)).not.toContain("cf-connecting-ip");
    expect(new TextDecoder().decode(fromBase64(sent.body))).toBe("grant=1");
    h.fromMac({
      type: "http-response",
      id: sent.id,
      status: 200,
      headers: [["content-type", "application/json"]],
      body: toBase64(new TextEncoder().encode('{"ok":true}')),
    });
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("answers 502 when the Mac is offline and 504 when it doesn't answer", async () => {
    expect(
      (await harness({ macOnline: false }).core.forwardHttp(new Request("https://x/a"))).status,
    ).toBe(502);
    const h = harness();
    const pending = h.core.forwardHttp(new Request("https://x/a"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(HTTP_TIMEOUT_MS).toBeGreaterThan(0);
    h.timers[0]!();
    expect((await pending).status).toBe(504);
  });

  it("fails requests in flight when the Mac goes away", async () => {
    const h = harness();
    const pending = h.core.forwardHttp(new Request("https://x/a"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.core.macGone();
    expect((await pending).status).toBe(502);
  });
});

describe("BridgeCore WebSockets", () => {
  it("opens the Mac side and passes frames both ways", () => {
    const h = harness();
    expect(h.core.openStream("s1", new Request("https://x/ws?wsTicket=abc"))).toBe(true);
    expect(h.toMac[0]).toMatchObject({ type: "ws-open", id: "s1", path: "/ws?wsTicket=abc" });
    h.core.phoneMessage("s1", '{"rpc":1}');
    h.core.phoneMessage("s1", new Uint8Array([1, 2, 3]).buffer);
    expect(h.toMac[1]).toEqual({ type: "ws-data", id: "s1", text: '{"rpc":1}' });
    expect(h.toMac[2]).toEqual({
      type: "ws-data",
      id: "s1",
      binary: toBase64(new Uint8Array([1, 2, 3])),
    });
    h.fromMac({ type: "ws-data", id: "s1", text: "hello" });
    expect(h.toPhone).toEqual([{ id: "s1", text: "hello" }]);
    h.fromMac({ type: "ws-close", id: "s1", code: 1000, reason: "bye" });
    expect(h.closed).toEqual([{ id: "s1", code: 1000 }]);
    h.fromMac({ type: "ws-data", id: "s1", text: "late" });
    expect(h.toPhone).toHaveLength(1);
  });

  it("tells the Mac when the phone hangs up, and closes phones when the Mac goes", () => {
    const h = harness();
    h.core.openStream("s1", new Request("https://x/ws"));
    h.core.openStream("s2", new Request("https://x/ws"));
    h.core.phoneClosed("s1", 1001, "away");
    expect(h.toMac.at(-1)).toEqual({ type: "ws-close", id: "s1", code: 1001, reason: "away" });
    h.core.macGone();
    expect(h.closed).toEqual([{ id: "s2", code: 1012 }]);
  });

  it("keeps routing streams restored after hibernation", () => {
    const h = harness();
    h.core.restoreStream("s9");
    h.fromMac({ type: "ws-data", id: "s9", text: "still here" });
    expect(h.toPhone).toEqual([{ id: "s9", text: "still here" }]);
  });
});

describe("BridgeCore treats the Mac's answers as untrusted", () => {
  const ask = async (frame: Record<string, unknown>) => {
    const h = harness();
    const pending = h.core.forwardHttp(new Request("https://x-m.turnless.sh/a"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const sent = h.toMac[0] as Extract<ToMac, { type: "http" }>;
    h.core.macMessage(JSON.stringify({ type: "http-response", id: sent.id, ...frame }));
    return pending;
  };

  it("keeps a Mac's cookies on its own host", async () => {
    const response = await ask({
      status: 200,
      headers: [
        ["set-cookie", "t3_session=abc; Path=/; Domain=.turnless.sh; HttpOnly"],
        ["Set-Cookie", "other=1; domain=turnless.sh"],
      ],
      body: "",
    });
    expect(response.headers.getSetCookie()).toEqual([
      "t3_session=abc; Path=/; HttpOnly",
      "other=1",
    ]);
  });

  it("answers 502 for an invalid status or body instead of throwing", async () => {
    for (const status of [101, 199, 600, 200.5, "200", null]) {
      expect((await ask({ status, headers: [], body: "" })).status).toBe(502);
    }
    expect((await ask({ status: 200, headers: [], body: "%%%not-base64" })).status).toBe(502);
    const odd = await ask({ status: 200, headers: [["ok", "1"], ["bad"], [1, 2], "x"], body: "" });
    expect([...odd.headers.entries()]).toEqual([["ok", "1"]]);
  });

  it("ignores frames that aren't objects with an id", () => {
    const h = harness();
    for (const raw of ["null", "7", '"x"', "[]", '{"type":"ws-data"}'])
      expect(() => h.core.macMessage(raw)).not.toThrow();
    h.core.openStream("s1", new Request("https://x/ws"));
    h.core.macMessage(JSON.stringify({ type: "ws-close", id: "s1", code: "x", reason: 5 }));
    expect(h.closed).toEqual([{ id: "s1", code: 1000 }]);
  });
});

describe("BridgeCore forwards the phone ID", () => {
  it("passes x-turnless-phone-id to the Mac on HTTP and WebSocket requests", () => {
    const request = new Request("https://slug-m.relay.example/v1/x", {
      headers: { "x-turnless-phone-id": "phone-abc" },
    });
    const headers = headersForMac(request, new URL(request.url));
    expect(headers).toContainEqual(["x-turnless-phone-id", "phone-abc"]);
  });
});
