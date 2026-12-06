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
import {
  createPhoneIdentity,
  phoneIdOf,
  x25519PublicOf,
} from "../../../mobile/src/features/turnless/phoneKeys.ts";
import {
  deriveRelayKey,
  finishRelaySession,
  openRelayBytes,
  sealRelayBytes,
  startRelaySession,
} from "../../../mobile/src/features/turnless/relayCodec.ts";
import { RELAY_SESSION_HEADER, RELAY_SESSION_PATH } from "./relaySession.ts";
import {
  PHONE_ID_HEADER,
  PHONE_PAIRING_PATH,
  phonePath,
  startRelayConnector,
  type ConnectorState,
  type RelayConnectorOptions,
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
const opened = (text: string) => new TextDecoder().decode(openBytes(phoneKey, encodeText(text)));

/** The connector wired to a real BridgeCore through a fake relay socket. */
async function connected(
  localOrigin = "http://127.0.0.1:3773",
  phoneKeys: Record<string, Buffer> = { [PHONE]: phoneKey },
  account: Pick<
    RelayConnectorOptions,
    "refreshPhones" | "pairingPass" | "usesSessions" | "onSessionStarted"
  > = {},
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
    ...account,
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
    const { core, pump, connector } = await connected(`http://127.0.0.1:${port}`, {
      [phoneId]: macSide,
    });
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

describe("a phone on the Mac's account asks for its pairing pass", () => {
  const askForPass = (phoneId: string | null, body: string | null) =>
    new Request(`https://abcdefghjkmn-m.turnless.sh${PHONE_PAIRING_PATH}`, {
      method: "POST",
      headers: phoneId === null ? {} : { [PHONE_ID_HEADER]: phoneId },
      ...(body === null ? {} : { body }),
    });

  /** A local server that must never be called: the connector answers this path itself. */
  const untouchedServer = async () => {
    let calls = 0;
    const server = NodeHttp.createServer((_request, response) => {
      calls++;
      response.end("served");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    return { origin: `http://127.0.0.1:${port}`, calls: () => calls, close: () => server.close() };
  };

  it("gives a linked phone a pass sealed with its key, built with the mobile codec", async () => {
    const local = await untouchedServer();
    const mac = createPhoneIdentity(randomBytes);
    const phone = createPhoneIdentity(randomBytes);
    const phoneSide = deriveRelayKey(phone.x25519Private, x25519PublicOf(mac));
    const macSide = Buffer.from(deriveRelayKey(mac.x25519Private, x25519PublicOf(phone)));
    const phoneId = phoneIdOf(phone);
    const asked: string[] = [];
    const { core, pump, connector } = await connected(
      local.origin,
      { [phoneId]: macSide },
      {
        pairingPass: async (id) => {
          asked.push(id);
          return { credential: "one-time-pass" };
        },
      },
    );
    const pending = core.forwardHttp(
      askForPass(
        phoneId,
        new TextDecoder().decode(
          sealRelayBytes(phoneSide, encodeText('{"ask":"pairing-pass"}'), randomBytes),
        ),
      ),
    );
    for (let round = 0; round < 10; round++) await pump();
    const response = await pending;
    expect(response.status).toBe(200);
    const reply = openRelayBytes(phoneSide, encodeText(await response.text()));
    expect(JSON.parse(new TextDecoder().decode(reply))).toEqual({ credential: "one-time-pass" });
    expect(asked).toEqual([phoneId]);
    expect(local.calls()).toBe(0);
    connector.stop();
    local.close();
  });

  it("re-reads the account for a phone it doesn't know yet, then gives it a pass", async () => {
    const local = await untouchedServer();
    const phoneKeys: Record<string, Buffer> = {};
    let reads = 0;
    const { core, pump, connector } = await connected(local.origin, phoneKeys, {
      refreshPhones: async () => {
        reads++;
        phoneKeys[PHONE] = phoneKey;
      },
      pairingPass: async () => ({ credential: "one-time-pass" }),
    });
    const pending = core.forwardHttp(askForPass(PHONE, sealed('{"ask":"pairing-pass"}')));
    for (let round = 0; round < 10; round++) await pump();
    const response = await pending;
    expect(response.status).toBe(200);
    expect(JSON.parse(opened(await response.text()))).toEqual({ credential: "one-time-pass" });
    expect(reads).toBe(1);
    connector.stop();
    local.close();
  });

  it("refuses a stranger and makes no pass, re-reading the account once, not per ask", async () => {
    const local = await untouchedServer();
    let reads = 0;
    let passes = 0;
    const { core, pump, connector } = await connected(local.origin, undefined, {
      refreshPhones: async () => {
        reads++;
      },
      pairingPass: async () => {
        passes++;
        return { credential: "one-time-pass" };
      },
    });
    for (const phoneId of [null, "stranger", "stranger"]) {
      const pending = core.forwardHttp(askForPass(phoneId, sealed('{"ask":"pairing-pass"}')));
      for (let round = 0; round < 10; round++) await pump();
      const response = await pending;
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "not-linked" });
    }
    expect(passes).toBe(0);
    expect(reads).toBe(1);
    expect(local.calls()).toBe(0);
    connector.stop();
    local.close();
  });

  it("makes no pass for an ask that isn't sealed with the phone's key", async () => {
    const local = await untouchedServer();
    let passes = 0;
    const { core, pump, connector } = await connected(local.origin, undefined, {
      pairingPass: async () => {
        passes++;
        return { credential: "one-time-pass" };
      },
    });
    const wrongKey = new TextDecoder().decode(
      sealBytes(NodeCrypto.randomBytes(32), encodeText("{}")),
    );
    // A body that opens under the key and is not the ask: one of the Mac's own sealed answers
    // sent back, or anything else the phone's key sealed.
    const ownAnswer = sealed(JSON.stringify({ credential: "one-time-pass" }));
    for (const body of [null, "{}", wrongKey, ownAnswer, sealed("{}"), sealed("null")]) {
      const pending = core.forwardHttp(askForPass(PHONE, body));
      for (let round = 0; round < 10; round++) await pump();
      const response = await pending;
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "not-sealed" });
    }
    expect(passes).toBe(0);
    connector.stop();
    local.close();
  });

  it("refuses a seal whose tag was cut short", () => {
    const envelope = JSON.parse(sealed('{"ask":"pairing-pass"}')) as {
      iv: string;
      ciphertext: string;
      tag: string;
    };
    const cut = Buffer.from(envelope.tag, "base64url").subarray(0, 4).toString("base64url");
    expect(() => openBytes(phoneKey, encodeText(JSON.stringify(envelope)))).not.toThrow();
    expect(() =>
      openBytes(phoneKey, encodeText(JSON.stringify({ ...envelope, tag: cut }))),
    ).toThrow();
  });

  it("says so when the phone isn't on the Mac's account, or no pass can be made", async () => {
    const local = await untouchedServer();
    for (const [account, status, error] of [
      [
        { pairingPass: async () => ({ refused: "not-on-account" as const }) },
        403,
        "not-on-account",
      ],
      [{ pairingPass: async () => ({ refused: "unavailable" as const }) }, 503, "unavailable"],
      [{ pairingPass: () => Promise.reject(new Error("broken")) }, 503, "unavailable"],
      [{}, 503, "unavailable"],
    ] as const) {
      const { core, pump, connector } = await connected(local.origin, undefined, account);
      const pending = core.forwardHttp(askForPass(PHONE, sealed('{"ask":"pairing-pass"}')));
      for (let round = 0; round < 10; round++) await pump();
      const response = await pending;
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error });
      connector.stop();
    }
    expect(local.calls()).toBe(0);
    local.close();
  });

  it("never reaches the local server, by GET either", async () => {
    expect(phonePath(PHONE_PAIRING_PATH, "http")).toBeNull();
    const local = await untouchedServer();
    const { core, pump, connector } = await connected(local.origin, undefined, {
      pairingPass: async () => ({ credential: "one-time-pass" }),
    });
    const pending = core.forwardHttp(
      new Request(`https://abcdefghjkmn-m.turnless.sh${PHONE_PAIRING_PATH}`, {
        headers: { [PHONE_ID_HEADER]: PHONE },
      }),
    );
    for (let round = 0; round < 10; round++) await pump();
    expect((await pending).status).toBe(404);
    expect(local.calls()).toBe(0);
    connector.stop();
    local.close();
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

describe("a phone that starts a fresh session (X25519 + ML-KEM-768)", () => {
  const RELAY = "https://abcdefghjkmn-m.turnless.sh";
  const echoServer = async () => {
    const seen: string[] = [];
    const server = NodeHttp.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        seen.push(`${request.url} ${body}`);
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"echo":true}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
      server,
      seen,
      origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    };
  };
  /** The offer as the phone sends it: sealed under its pairing key. */
  const sealedOffer = (pairing: Uint8Array, offer: unknown) =>
    new TextDecoder().decode(
      sealRelayBytes(pairing, encodeText(JSON.stringify(offer)), randomBytes),
    );
  const postOffer = async (
    harness: Awaited<ReturnType<typeof connected>>,
    phoneId: string,
    body: string,
  ) => {
    const pending = harness.core.forwardHttp(
      new Request(`${RELAY}${RELAY_SESSION_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", [PHONE_ID_HEADER]: phoneId },
        body,
      }),
    );
    await harness.pump();
    return pending;
  };
  const startSession = async (
    harness: Awaited<ReturnType<typeof connected>>,
    phoneId: string,
    pairing: Uint8Array,
    purpose: "http" | "ws" = "http",
  ) => {
    const start = startRelaySession(randomBytes, purpose);
    const pending = harness.core.forwardHttp(
      new Request(`${RELAY}${RELAY_SESSION_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", [PHONE_ID_HEADER]: phoneId },
        body: sealedOffer(pairing, start.offer),
      }),
    );
    await harness.pump();
    const response = await pending;
    if (response.status !== 200) return { status: response.status, session: null };
    return {
      status: 200,
      session: finishRelaySession({
        start,
        pairingKey: pairing,
        phoneId,
        answer: await response.json(),
      }),
    };
  };

  it("agrees a session with the Mac, then carries sealed requests under it and not the pairing key", async () => {
    const { server, seen, origin } = await echoServer();
    const harness = await connected(origin);
    const { session } = await startSession(harness, PHONE, phoneKey);
    if (session === null) throw new Error("Expected a session.");
    expect(seen).toEqual([]); // the handshake never reaches this server
    const pending = harness.core.forwardHttp(
      new Request(`${RELAY}/oauth/token`, {
        method: "POST",
        headers: { [PHONE_ID_HEADER]: PHONE, [RELAY_SESSION_HEADER]: session.session },
        body: sealRelayBytes(session.key, encodeText('{"n":1}'), randomBytes),
      }),
    );
    for (let wait = 0; wait < 40 && seen.length === 0; wait++) await harness.pump();
    await harness.pump();
    const response = await pending;
    expect(seen).toEqual(['/oauth/token {"n":1}']);
    const body = encodeText(await response.text());
    expect(new TextDecoder().decode(openRelayBytes(session.key, body))).toBe('{"echo":true}');
    expect(() => openBytes(phoneKey, body)).toThrow();
    harness.connector.stop();
    server.close();
  });

  it("refuses a body sealed with the pairing key under a session, and a session another phone opened", async () => {
    const { server, seen, origin } = await echoServer();
    const other = NodeCrypto.randomBytes(32);
    const harness = await connected(origin, { [PHONE]: phoneKey, "phone-b": other });
    const { session } = await startSession(harness, PHONE, phoneKey);
    if (session === null) throw new Error("Expected a session.");
    const asPairing = harness.core.forwardHttp(
      new Request(`${RELAY}/oauth/token`, {
        method: "POST",
        headers: { [PHONE_ID_HEADER]: PHONE, [RELAY_SESSION_HEADER]: session.session },
        body: sealBytes(phoneKey, encodeText('{"n":2}')),
      }),
    );
    const borrowed = harness.core.forwardHttp(
      new Request(`${RELAY}/oauth/token`, {
        method: "POST",
        headers: { [PHONE_ID_HEADER]: "phone-b", [RELAY_SESSION_HEADER]: session.session },
        body: sealBytes(other, encodeText('{"n":3}')),
      }),
    );
    await harness.pump();
    expect((await asPairing).status).toBe(400);
    expect((await borrowed).status).toBe(401);
    expect(seen).toEqual([]);
    harness.connector.stop();
    server.close();
  });

  it("starts no session for a phone that isn't linked, and refuses a malformed offer", async () => {
    const harness = await connected();
    expect((await startSession(harness, "stranger", phoneKey)).status).toBe(401);
    expect(
      (await postOffer(harness, PHONE, sealedOffer(phoneKey, { x25519: "AAAA" }))).status,
    ).toBe(400);
    expect(phonePath(RELAY_SESSION_PATH, "http")).toBeNull();
    harness.connector.stop();
  });

  it("starts nothing for an offer that is not sealed by the phone itself, or is sent again", async () => {
    const started: string[] = [];
    const harness = await connected(undefined, undefined, {
      onSessionStarted: async (phoneId) => {
        started.push(phoneId);
        return true;
      },
    });
    const offer = startRelaySession(randomBytes, "http").offer;
    // In the clear, as anyone who knows the phone's ID could send it.
    expect((await postOffer(harness, PHONE, JSON.stringify(offer))).status).toBe(400);
    // Sealed under some other key.
    expect(
      (await postOffer(harness, PHONE, sealedOffer(NodeCrypto.randomBytes(32), offer))).status,
    ).toBe(400);
    // Sealed, but not saying it is an offer.
    const { ask: _ask, ...unlabelled } = offer;
    expect((await postOffer(harness, PHONE, sealedOffer(phoneKey, unlabelled))).status).toBe(400);
    expect(started).toEqual([]);
    // The real one, then the same one replayed.
    const sealed = sealedOffer(phoneKey, offer);
    expect((await postOffer(harness, PHONE, sealed)).status).toBe(200);
    expect((await postOffer(harness, PHONE, sealed)).status).toBe(400);
    // Marked once: a later session doesn't ask again.
    expect((await startSession(harness, PHONE, phoneKey)).status).toBe(200);
    expect(started).toEqual([PHONE]);
    harness.connector.stop();
  });

  it("refuses a first session when the Mac couldn't keep the mark that the phone uses sessions", async () => {
    const { server, seen, origin } = await echoServer();
    const harness = await connected(origin, undefined, { onSessionStarted: async () => false });
    expect((await startSession(harness, PHONE, phoneKey)).status).toBe(503);
    // Nothing changed: the phone still reaches the Mac as an older build would.
    const pending = harness.core.forwardHttp(
      new Request(`${RELAY}/api/board/snapshot`, { headers: { [PHONE_ID_HEADER]: PHONE } }),
    );
    for (let wait = 0; wait < 40 && seen.length === 0; wait++) await harness.pump();
    expect((await pending).status).toBe(200);
    harness.connector.stop();
    server.close();
  });

  it("gives nothing under the pairing key alone to a phone that has started a session", async () => {
    const { server, seen, origin } = await echoServer();
    const get = (harness: Awaited<ReturnType<typeof connected>>) => {
      const pending = harness.core.forwardHttp(
        new Request(`${RELAY}/api/board/snapshot`, { headers: { [PHONE_ID_HEADER]: PHONE } }),
      );
      return harness.pump().then(async () => {
        for (let wait = 0; wait < 40 && seen.length === 0; wait++) await harness.pump();
        return pending;
      });
    };
    // An older phone, without sessions, still gets its pairing key.
    const before = await connected(origin);
    expect((await get(before)).status).toBe(200);
    expect(seen).toHaveLength(1);
    // Once it has started a session, a request with the session header dropped gets nothing.
    await startSession(before, PHONE, phoneKey);
    expect((await get(before)).status).toBe(401);
    before.connector.stop();
    // After a restart too, when the Mac remembers the phone uses sessions.
    const after = await connected(origin, undefined, { usesSessions: (id) => id === PHONE });
    expect((await get(after)).status).toBe(401);
    expect(seen).toHaveLength(1);
    after.connector.stop();
    server.close();
  });

  it("carries a WebSocket sealed under its session", async () => {
    const harness = await connected();
    const { session } = await startSession(harness, PHONE, phoneKey, "ws");
    if (session === null) throw new Error("Expected a session.");
    harness.core.openStream(
      "s1",
      new Request(`${RELAY}/ws?wsTicket=t`, {
        headers: { [PHONE_ID_HEADER]: PHONE, [RELAY_SESSION_HEADER]: session.session },
      }),
    );
    harness.core.phoneMessage(
      "s1",
      new TextDecoder().decode(sealRelayBytes(session.key, encodeText("hello"), randomBytes)),
    );
    await harness.pump();
    const localSocket = FakeSocket.created[1]!;
    localSocket.open();
    expect(localSocket.sent).toEqual(["hello"]);
    localSocket.emit("message", { data: "from mac" });
    await harness.pump();
    const frame = harness.toPhone.find((sent) => sent.id === "s1");
    expect(
      new TextDecoder().decode(openRelayBytes(session.key, encodeText(frame?.text ?? ""))),
    ).toBe("from mac");
    harness.connector.stop();
  });

  it("uses a WebSocket's session once: the same session can't open a second socket", async () => {
    const harness = await connected();
    const { session } = await startSession(harness, PHONE, phoneKey, "ws");
    if (session === null) throw new Error("Expected a session.");
    for (const id of ["s1", "s2"])
      harness.core.openStream(
        id,
        new Request(`${RELAY}/ws`, {
          headers: { [PHONE_ID_HEADER]: PHONE, [RELAY_SESSION_HEADER]: session.session },
        }),
      );
    await harness.pump();
    expect(FakeSocket.created).toHaveLength(2);
    expect(harness.phoneClosed).toEqual([{ id: "s2", code: 1008 }]);
    harness.connector.stop();
  });

  it("keeps request sessions and socket sessions apart, so the relay can't swap one for the other", async () => {
    const { server, seen, origin } = await echoServer();
    const harness = await connected(origin);
    const requests = (await startSession(harness, PHONE, phoneKey, "http")).session;
    const socket = (await startSession(harness, PHONE, phoneKey, "ws")).session;
    if (requests === null || socket === null) throw new Error("Expected two sessions.");
    // The requests' session, seen in every request header, opens no socket and stays good.
    harness.core.openStream(
      "s1",
      new Request(`${RELAY}/ws`, {
        headers: { [PHONE_ID_HEADER]: PHONE, [RELAY_SESSION_HEADER]: requests.session },
      }),
    );
    // A socket's session carries no request.
    const asSocket = harness.core.forwardHttp(
      new Request(`${RELAY}/oauth/token`, {
        method: "POST",
        headers: { [PHONE_ID_HEADER]: PHONE, [RELAY_SESSION_HEADER]: socket.session },
        body: sealRelayBytes(socket.key, encodeText('{"n":4}'), randomBytes),
      }),
    );
    await harness.pump();
    expect(harness.phoneClosed).toEqual([{ id: "s1", code: 1008 }]);
    expect((await asSocket).status).toBe(401);
    const asRequests = harness.core.forwardHttp(
      new Request(`${RELAY}/oauth/token`, {
        method: "POST",
        headers: { [PHONE_ID_HEADER]: PHONE, [RELAY_SESSION_HEADER]: requests.session },
        body: sealRelayBytes(requests.key, encodeText('{"n":5}'), randomBytes),
      }),
    );
    for (let wait = 0; wait < 40 && seen.length === 0; wait++) await harness.pump();
    await harness.pump();
    expect((await asRequests).status).toBe(200);
    expect(seen).toEqual(['/oauth/token {"n":5}']);
    harness.connector.stop();
    server.close();
  });

  it("closes a WebSocket that names a session this Mac doesn't hold", async () => {
    const harness = await connected();
    harness.core.openStream(
      "s1",
      new Request(`${RELAY}/ws`, {
        headers: { [PHONE_ID_HEADER]: PHONE, [RELAY_SESSION_HEADER]: "unknown" },
      }),
    );
    await harness.pump();
    expect(FakeSocket.created).toHaveLength(1);
    expect(harness.phoneClosed).toEqual([{ id: "s1", code: 1008 }]);
    harness.connector.stop();
  });
});
