// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics globalTimers:off nodeBuiltinImport:off - plain socket-level test of the connector.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import { describe, expect, it } from "@effect/vitest";

import { BridgeCore, PING } from "../../../../turnless/relay/src/bridge.ts";
import { openBytes, sealBytes } from "../../../../turnless/relay/src/e2e.ts";
import { macIdFromPublicKey } from "../../../../turnless/relay/src/signing.ts";
import { relayIdentity } from "./relayClient.ts";
// The phone's own codec, so this test proves the phone and the Mac agree on the wire format.
import { createPhoneIdentity, phoneIdOf, x25519PublicOf } from "../../../mobile/src/features/turnless/phoneKeys.ts";
import { deriveRelayKey, openRelayBytes, sealRelayBytes } from "../../../mobile/src/features/turnless/relayCodec.ts";
import {
  PHONE_ID_HEADER,
  phonePath,
  startRelayConnector,
  type ConnectorState,
} from "./relayConnector.ts";

type Listener = (event: { data?: unknown; code?: number; reason?: string }) => void;

/** Just enough of WebSocket for the connector; the test plays the far end. */
class FakeSocket {
  static readonly OPEN = 1;
  static created: FakeSocket[] = [];
  readyState = 0;
  binaryType = "blob";
  readonly sent: Array<string | Uint8Array> = [];
  closedWith: { code: number | undefined; reason: string | undefined } | null = null;
  private readonly listeners = new Map<string, Listener[]>();
  readonly url: string;
  readonly init: { headers?: Record<string, string>; protocols?: string[] };
  constructor(url: string, init: { headers?: Record<string, string>; protocols?: string[] }) {
    this.url = url;
    this.init = init;
    FakeSocket.created.push(this);
  }
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, event: { data?: unknown; code?: number; reason?: string } = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  open() {
    this.readyState = 1;
    this.emit("open");
  }
  send(data: string | Uint8Array) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.closedWith = { code, reason };
    this.readyState = 3;
    this.emit("close", { code: code ?? 1000, reason: reason ?? "" });
  }
}

const keys = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
/** One linked phone's shared key; the phone sends its ID in PHONE_ID_HEADER. */
const PHONE = "phone-a";
const phoneKey = NodeCrypto.randomBytes(32);
// The phone hands its codec the device's random source; here Node's stands in for it.
const randomBytes = (length: number) => new Uint8Array(NodeCrypto.randomBytes(length));
const encodeText = (text: string) => new TextEncoder().encode(text);
const sealed = (text: string) => new TextDecoder().decode(sealBytes(phoneKey, encodeText(text)));
const opened = (text: string) =>
  new TextDecoder().decode(openBytes(phoneKey, encodeText(text)));

/** The connector wired to a real BridgeCore through a fake relay socket. */
async function connected(
  localOrigin = "http://127.0.0.1:3773",
  phoneKeys: Record<string, Buffer> = { [PHONE]: phoneKey },
) {
  FakeSocket.created = [];
  const states: ConnectorState[] = [];
  const toPhone: Array<{ id: string; text?: string }> = [];
  const phoneClosed: Array<{ id: string; code: number }> = [];
  let next = 0;
  const connector = startRelayConnector({
    identity: await relayIdentity({
      origin: "https://relay.turnless.sh",
      privateKeyPem: keys.privateKey,
      publicKeyPem: keys.publicKey,
    }),
    connectUrl: "wss://relay.turnless.sh/v1/connect",
    localOrigin,
    phoneKey: (phoneId) => phoneKeys[phoneId] ?? null,
    onState: (state) => states.push(state),
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
  });
  for (let wait = 0; wait < 50 && FakeSocket.created.length === 0; wait++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  const relay = FakeSocket.created[0]!;
  const core = new BridgeCore({
    macSocket: () => ({ send: (frame) => relay.emit("message", { data: frame }) }),
    sendToPhone: (id, frame) => toPhone.push({ id, ...(frame.text ? { text: frame.text } : {}) }),
    closePhone: (id, code) => phoneClosed.push({ id, code }),
    newId: () => `r${++next}`,
    setTimer: () => () => {},
  });
  const pump = async () => {
    for (let round = 0; round < 5; round++) {
      await tick();
      for (const frame of relay.sent.splice(0)) core.macMessage(String(frame));
    }
  };
  relay.open();
  return { connector, relay, core, states, toPhone, phoneClosed, pump };
}

describe("relay connector", () => {
  it("connects with a signed request and keeps the socket alive", async () => {
    const { relay, states, connector } = await connected();
    expect(relay.url).toBe("wss://relay.turnless.sh/v1/connect");
    // Signed as the Mac ID (the key's hash), never the environment ID.
    expect(relay.init.headers?.["x-turnless-mac"]).toBe(await macIdFromPublicKey(keys.publicKey));
    expect(relay.init.headers?.["x-turnless-nonce"]).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    expect(relay.init.headers?.["x-turnless-signature"]).toBeTruthy();
    expect(states.map((state) => state.state)).toEqual(["connecting", "connected"]);
    expect(PING).toBe('{"type":"ping"}');
    connector.stop();
    expect(relay.closedWith?.code).toBe(1000);
  });

  it("answers a phone's HTTP request from this server, as the phone's host", async () => {
    const seen: Array<Record<string, string | undefined>> = [];
    const server = NodeHttp.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        seen.push({
          url: request.url,
          method: request.method,
          host: request.headers.host,
          proto: request.headers["x-forwarded-proto"] as string | undefined,
          auth: request.headers.authorization,
          encoding: request.headers["accept-encoding"],
          body,
        });
        response.writeHead(201, { "content-type": "application/json" });
        response.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const { core, pump, connector } = await connected(`http://127.0.0.1:${port}`);
    const pending = core.forwardHttp(
      new Request("https://abcdefghjkmn-m.turnless.sh/oauth/token?x=1", {
        method: "POST",
        headers: {
          authorization: "Bearer phone",
          "accept-encoding": "gzip, br",
          [PHONE_ID_HEADER]: PHONE,
        },
        body: sealBytes(phoneKey, encodeText("hello")),
      }),
    );
    for (let wait = 0; wait < 40 && seen.length === 0; wait++) await pump();
    await pump();
    const response = await pending;
    expect(seen).toEqual([
      {
        url: "/oauth/token?x=1",
        method: "POST",
        host: "abcdefghjkmn-m.turnless.sh",
        proto: "https",
        auth: "Bearer phone",
        encoding: "identity",
        body: "hello",
      },
    ]);
    expect(response.status).toBe(201);
    expect(JSON.parse(opened(await response.text()))).toEqual({ ok: true });
    connector.stop();
    server.close();
  });

  it("carries a phone built with the mobile codec: sealed request in, sealed reply back", async () => {
    const seen: string[] = [];
    const server = NodeHttp.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        seen.push(body);
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"echo":"15"}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    // The phone and the Mac each derive the same key from their own X25519 key and the other's public key.
    const mac = createPhoneIdentity(randomBytes);
    const phone = createPhoneIdentity(randomBytes);
    const phoneSide = deriveRelayKey(phone.x25519Private, x25519PublicOf(mac));
    const macSide = Buffer.from(deriveRelayKey(mac.x25519Private, x25519PublicOf(phone)));
    const phoneId = phoneIdOf(phone);
    const { core, pump, connector } = await connected(`http://127.0.0.1:${port}`, { [phoneId]: macSide });
    const pending = core.forwardHttp(
      new Request("https://abcdefghjkmn-m.turnless.sh/oauth/token", {
        method: "POST",
        headers: { [PHONE_ID_HEADER]: phoneId },
        body: sealRelayBytes(phoneSide, encodeText('{"n":15}'), randomBytes),
      }),
    );
    for (let wait = 0; wait < 40 && seen.length === 0; wait++) await pump();
    await pump();
    const response = await pending;
    expect(seen).toEqual(['{"n":15}']);
    const reply = openRelayBytes(phoneSide, encodeText(await response.text()));
    expect(new TextDecoder().decode(reply)).toBe('{"echo":"15"}');
    connector.stop();
    server.close();
  });

  it("refuses a phone that isn't linked, before this server is called", async () => {
    let calls = 0;
    const server = NodeHttp.createServer((_request, response) => {
      calls++;
      response.end("served");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const { core, pump, connector } = await connected(`http://127.0.0.1:${port}`);
    for (const headers of [{}, { [PHONE_ID_HEADER]: "stranger" }]) {
      const pending = core.forwardHttp(
        new Request("https://abcdefghjkmn-m.turnless.sh/api/auth/session", { headers }),
      );
      for (let round = 0; round < 10; round++) await pump();
      const response = await pending;
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "not-linked" });
    }
    expect(calls).toBe(0);
    connector.stop();
    server.close();
  });

  it("seals each linked phone's response with that phone's key only", async () => {
    const server = NodeHttp.createServer((_request, response) => response.end('{"ok":true}'));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const other = NodeCrypto.randomBytes(32);
    const { core, pump, connector } = await connected(`http://127.0.0.1:${port}`, {
      [PHONE]: phoneKey,
      "phone-b": other,
    });
    const pending = core.forwardHttp(
      new Request("https://abcdefghjkmn-m.turnless.sh/api/auth/session", {
        headers: { [PHONE_ID_HEADER]: "phone-b" },
      }),
    );
    for (let wait = 0; wait < 40; wait++) await pump();
    const body = await (await pending).text();
    expect(new TextDecoder().decode(openBytes(other, encodeText(body)))).toBe('{"ok":true}');
    expect(() => openBytes(phoneKey, encodeText(body))).toThrow();
    connector.stop();
    server.close();
  });

  it("answers 502 when this server can't be reached", async () => {
    const { core, pump, connector } = await connected("http://127.0.0.1:1");
    const pending = core.forwardHttp(
      new Request("https://abcdefghjkmn-m.turnless.sh/api/auth/session", {
        headers: { [PHONE_ID_HEADER]: PHONE },
      }),
    );
    for (let round = 0; round < 10; round++) await pump();
    expect((await pending).status).toBe(502);
    connector.stop();
  });

  it("carries a phone WebSocket to a local one, queueing until it opens", async () => {
    const { core, pump, toPhone, phoneClosed, connector } = await connected();
    core.openStream(
      "s1",
      new Request("https://abcdefghjkmn-m.turnless.sh/ws?wsTicket=t", {
        headers: {
          "sec-websocket-protocol": "t3, rpc",
          origin: "https://x",
          [PHONE_ID_HEADER]: PHONE,
        },
      }),
    );
    core.phoneMessage("s1", sealed("early"));
    await pump();
    const localSocket = FakeSocket.created[1]!;
    expect(localSocket.url).toBe("ws://127.0.0.1:3773/ws?wsTicket=t");
    expect(localSocket.init.protocols).toEqual(["t3", "rpc"]);
    expect(localSocket.init.headers?.origin).toBeUndefined();
    expect(localSocket.sent).toEqual([]);
    localSocket.open();
    expect(localSocket.sent).toEqual(["early"]);
    localSocket.emit("message", { data: "from mac" });
    await pump();
    expect(toPhone.map((frame) => ({ id: frame.id, text: opened(frame.text ?? "") }))).toEqual([
      { id: "s1", text: "from mac" },
    ]);
    localSocket.close(1006, "gone");
    await pump();
    expect(phoneClosed).toEqual([{ id: "s1", code: 1000 }]);
    connector.stop();
  });

  it("refuses a phone WebSocket from a phone that isn't linked", async () => {
    const { core, pump, phoneClosed, connector } = await connected();
    core.openStream(
      "s1",
      new Request("https://abcdefghjkmn-m.turnless.sh/ws", {
        headers: { [PHONE_ID_HEADER]: "stranger" },
      }),
    );
    await pump();
    expect(FakeSocket.created).toHaveLength(1); // only the relay socket; no local one opened
    expect(phoneClosed).toEqual([{ id: "s1", code: 1008 }]);
    connector.stop();
  });

  it("reconnects with backoff after the relay drops", async () => {
    const { relay, states, connector } = await connected();
    relay.close(1012, "Replaced");
    expect(states.at(-1)).toEqual({ state: "retrying", inMs: 1_000 });
    connector.stop();
  });
});

describe("what a phone can reach through the relay", () => {
  it("allows only the app's own API, normalised", () => {
    for (const path of [
      "/.well-known/t3/environment",
      "/oauth/token",
      "/api/auth/session",
      "/api/auth/websocket-ticket",
      "/api/board/catalog",
      "/api/board/snapshot",
      "/api/board/messages/m%3A1",
      "/api/orchestration/shell",
      "/api/orchestration/threads/thread-1?since=4",
      "/api/assets/token/icon.svg",
      "/api/attachments/upload/signed",
    ])
      expect([path, phonePath(path, "http")]).toEqual([path, path]);
    expect(phonePath("/ws?wsTicket=t", "ws")).toBe("/ws?wsTicket=t");
  });

  it("refuses agent tools, the web UI, admin routes and path tricks", () => {
    for (const path of [
      "/mcp",
      "/mcp/",
      "/",
      "/index.html",
      "/pair",
      "/api/connect/link-proof",
      "/api/turnless/inbox/fix",
      "/api/assets/",
      "/api/assets/../../mcp",
      "/api/assets/%2e%2e/%2e%2e/mcp",
      "/api/assets/x%2f..%2f..%2fmcp",
      "/api/assets/x%5c..",
      "//evil.example/api/auth/session",
      "http://evil.example/api/auth/session",
      "api/auth/session",
      "/api/auth/session\r\nX-Injected: 1",
      "/api/auth/ session",
      "/api/auth\\session",
      "",
      7,
      null,
    ])
      expect([path, phonePath(path, "http")]).toEqual([path, null]);
    expect(phonePath("/mcp", "ws")).toBeNull();
    expect(phonePath("/ws/../mcp", "ws")).toBeNull();
    expect(phonePath("/api/auth/session", "ws")).toBeNull();
  });

  it("answers refused HTTP with 404 and never calls this server", async () => {
    let calls = 0;
    const server = NodeHttp.createServer((_request, response) => {
      calls++;
      response.end("served");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const { core, pump, connector } = await connected(`http://127.0.0.1:${port}`);
    for (const path of ["/mcp", "/api/assets/..%2f..%2fmcp"]) {
      const pending = core.forwardHttp(new Request(`https://abcdefghjkmn-m.turnless.sh${path}`));
      for (let round = 0; round < 10; round++) await pump();
      const response = await pending;
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not-available-remotely" });
    }
    const odd = core.forwardHttp(
      new Request("https://abcdefghjkmn-m.turnless.sh/api/auth/session", { method: "PROPFIND" }),
    );
    for (let round = 0; round < 10; round++) await pump();
    expect((await odd).status).toBe(404);
    expect(calls).toBe(0);
    connector.stop();
    server.close();
  });

  it("closes a phone WebSocket to anything but the app's RPC socket", async () => {
    const { core, pump, phoneClosed, connector } = await connected();
    core.openStream("s1", new Request("https://abcdefghjkmn-m.turnless.sh/mcp"));
    await pump();
    expect(FakeSocket.created).toHaveLength(1); // only the relay socket; no local one opened
    expect(phoneClosed).toEqual([{ id: "s1", code: 1008 }]);
    connector.stop();
  });
});
