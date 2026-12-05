// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics globalTimers:off nodeBuiltinImport:off - a plain socket loop, driven by TurnlessMobileService.
import * as NodeHttp from "node:http";

import { RELAY_LOCAL_TIMEOUT_MS } from "@t3tools/contracts";
import {
  fromBase64,
  MAX_BODY_BYTES,
  PING,
  PONG,
  toBase64,
  type FromMac,
  type ToMac,
} from "../../../../turnless/relay/src/bridge.ts";
import { openBytes, sealBytes } from "../../../../turnless/relay/src/e2e.ts";
import { signRequest } from "../../../../turnless/relay/src/signing.ts";
import type { RelayIdentity } from "./relayClient.ts";

/**
 * The Mac side of a relay-carried connection: one outbound WebSocket to this Mac's
 * Durable Object on relay.turnless.sh. Phone HTTP requests arrive as frames and are
 * answered by this server on 127.0.0.1; phone WebSockets become local WebSockets.
 * Nothing is trusted because it came through here: the server's own auth still applies.
 */

/** Cloudflare drops a WebSocket after ~100 s without traffic. */
const KEEPALIVE_MS = 30_000;
const MAX_BACKOFF_MS = 60_000;
/** Hop-by-hop response headers; the relay re-frames the body. */
const DROPPED_RESPONSE = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
]);
/** Request headers the local WebSocket sets itself. */
const DROPPED_WS_REQUEST = new Set([
  "sec-websocket-protocol",
  "origin",
  "host",
  "x-forwarded-proto",
]);

/**
 * What a phone may reach on this Mac through the relay: the app's own API and nothing
 * else. Never /mcp (agent tools), the web UI, settings, admin or cloud-link routes.
 * Keep in step with the phone's calls (packages/client-runtime, apps/mobile).
 */
const PHONE_HTTP_PATHS: ReadonlySet<string> = new Set([
  "/.well-known/t3/environment",
  "/oauth/token",
  "/api/auth/session",
  "/api/auth/websocket-ticket",
  "/api/board/catalog",
  "/api/board/snapshot",
  "/api/orchestration/shell",
]);
/** Routes with an ID after the prefix: board messages, threads, images, uploads. */
const PHONE_HTTP_PREFIXES: ReadonlyArray<string> = [
  "/api/board/messages/",
  "/api/orchestration/threads/",
  "/api/assets/",
  "/api/attachments/upload/",
];
/** The phone's one WebSocket: the app's RPC socket. */
const PHONE_WS_PATH = "/ws";
const PATH_BASE = "http://phone.invalid";
const PHONE_METHODS: ReadonlySet<unknown> = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

/**
 * The phone-reachable form of a relayed path, or null to refuse it. The path is untrusted:
 * it must be a plain origin-relative path, is normalised (dot segments resolved) before the
 * allowlist check, and the normalised form is what gets requested.
 */
export function phonePath(raw: unknown, kind: "http" | "ws"): string | null {
  if (typeof raw !== "string" || raw.length > 4096) return null;
  if (!raw.startsWith("/") || raw.startsWith("//")) return null;
  // Control characters, spaces and backslashes; encoded slash, backslash and NUL.
  for (const char of raw) {
    const code = char.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f || char === "\\") return null;
  }
  if (/%(2f|5c|00)/i.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw, PATH_BASE);
  } catch {
    return null;
  }
  if (url.origin !== PATH_BASE) return null;
  const path = url.pathname;
  const allowed =
    kind === "ws"
      ? path === PHONE_WS_PATH
      : PHONE_HTTP_PATHS.has(path) ||
        PHONE_HTTP_PREFIXES.some(
          (prefix) => path.startsWith(prefix) && path.length > prefix.length,
        );
  return allowed ? `${path}${url.search}` : null;
}

const NOT_REMOTE = toBase64(
  new TextEncoder().encode(JSON.stringify({ error: "not-available-remotely" })),
);
const NOT_SEALED = toBase64(new TextEncoder().encode(JSON.stringify({ error: "not-sealed" })));
const NOT_LINKED = toBase64(new TextEncoder().encode(JSON.stringify({ error: "not-linked" })));
/**
 * The phone's ID, sent on every request and WebSocket it opens. The relay forwards headers as
 * they are, and the connector looks up that phone's key; the key, not the header, is the check.
 */
export const PHONE_ID_HEADER = "x-turnless-phone-id";
const encodeText = (text: string): Uint8Array => new TextEncoder().encode(text);

export interface LocalResponse {
  readonly status: number;
  readonly headers: Array<[string, string]>;
  readonly body: Uint8Array;
}

/**
 * One HTTP request to this server. Uses node:http rather than fetch because fetch drops
 * the Host header, and Turnless checks DPoP proofs against the phone's Host and scheme.
 * Asks for an uncompressed body; Cloudflare compresses for the phone.
 */
export function requestLocal(
  origin: URL,
  request: {
    method: string;
    path: string;
    headers: ReadonlyArray<readonly [string, string]>;
    body: Uint8Array | null;
  },
): Promise<LocalResponse> {
  return new Promise((resolve, reject) => {
    const headers = request.headers
      .filter(([name]) => name.toLowerCase() !== "accept-encoding")
      .flatMap(([name, value]) => [name, value]);
    headers.push("accept-encoding", "identity");
    if (request.body) headers.push("content-length", String(request.body.byteLength));
    const outgoing = NodeHttp.request(
      {
        host: origin.hostname,
        port: origin.port,
        method: request.method,
        path: request.path,
        headers,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.byteLength;
          if (size > MAX_BODY_BYTES) response.destroy(new Error("too large"));
          else chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => {
          const pairs: Array<[string, string]> = [];
          for (let index = 0; index + 1 < response.rawHeaders.length; index += 2)
            pairs.push([response.rawHeaders[index]!, response.rawHeaders[index + 1]!]);
          resolve({
            status: response.statusCode ?? 502,
            headers: pairs,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    outgoing.setTimeout(RELAY_LOCAL_TIMEOUT_MS, () => outgoing.destroy(new Error("timeout")));
    outgoing.on("error", reject);
    outgoing.end(request.body ?? undefined);
  });
}

export type ConnectorState =
  | { readonly state: "connecting" }
  | { readonly state: "connected" }
  | { readonly state: "retrying"; readonly inMs: number };

export interface RelayConnectorOptions {
  readonly identity: RelayIdentity;
  /** wss://relay.turnless.sh/v1/connect, from POST /v1/endpoint. */
  readonly connectUrl: string;
  /** This server, e.g. http://127.0.0.1:3773. */
  readonly localOrigin: string;
  /**
   * The shared key with one linked phone, looked up by the phone ID it sends, or null for a phone
   * that isn't linked. Each phone's HTTP bodies and WebSocket text are sealed with its own key and
   * answered only to that phone; a request from an unlinked phone is refused.
   */
  readonly phoneKey: (phoneId: string) => Buffer | null;
  readonly onState?: (state: ConnectorState) => void;
  readonly WebSocketImpl?: typeof WebSocket;
}

export interface RelayConnector {
  readonly stop: () => void;
}

export function startRelayConnector(options: RelayConnectorOptions): RelayConnector {
  const Socket = options.WebSocketImpl ?? WebSocket;
  const local = new URL(options.localOrigin);
  const localWsOrigin = `${local.protocol === "https:" ? "wss:" : "ws:"}//${local.host}`;

  let stopped = false;
  let relay: WebSocket | null = null;
  let backoff = 1_000;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let keepalive: ReturnType<typeof setInterval> | null = null;
  const streams = new Map<
    string,
    { socket: WebSocket; queue: Array<string | Uint8Array>; key: Buffer }
  >();

  /** The key of the phone that sent these headers, or null when that phone isn't linked. */
  const linkedKey = (headers: ReadonlyArray<readonly [string, string]>): Buffer | null => {
    const phoneId = headers.find(([name]) => name.toLowerCase() === PHONE_ID_HEADER)?.[1];
    return phoneId ? options.phoneKey(phoneId) : null;
  };

  const send = (frame: FromMac) => {
    if (relay?.readyState === Socket.OPEN) relay.send(JSON.stringify(frame));
  };

  const closeStreams = () => {
    for (const { socket } of streams.values()) socket.close(1000, "relay gone");
    streams.clear();
  };

  /** Ends one phone WebSocket from our side, reporting the code to the phone. */
  const rejectStream = (id: string, reason: string) => {
    const stream = streams.get(id);
    if (!stream) return;
    streams.delete(id);
    stream.socket.close(1000, reason);
    send({ type: "ws-close", id, code: 1008, reason });
  };

  const answerHttp = async (frame: Extract<ToMac, { type: "http" }>) => {
    const path = PHONE_METHODS.has(frame.method) ? phonePath(frame.path, "http") : null;
    if (path === null) {
      send({
        type: "http-response",
        id: frame.id,
        status: 404,
        headers: [["content-type", "application/json"]],
        body: NOT_REMOTE,
      });
      return;
    }
    const key = linkedKey(frame.headers);
    if (key === null) {
      send({
        type: "http-response",
        id: frame.id,
        status: 401,
        headers: [["content-type", "application/json"]],
        body: NOT_LINKED,
      });
      return;
    }
    try {
      const hasBody = frame.body.length > 0 && frame.method !== "GET" && frame.method !== "HEAD";
      let requestBody: Uint8Array | null = hasBody ? fromBase64(frame.body) : null;
      if (requestBody) {
        try {
          requestBody = openBytes(key, requestBody);
        } catch {
          send({
            type: "http-response",
            id: frame.id,
            status: 400,
            headers: [["content-type", "application/json"]],
            body: NOT_SEALED,
          });
          return;
        }
      }
      const response = await requestLocal(local, {
        method: frame.method,
        path,
        headers: frame.headers,
        body: requestBody,
      });
      const headers = response.headers.filter(
        ([name]) => !DROPPED_RESPONSE.has(name.toLowerCase()),
      );
      const body = response.body.byteLength ? sealBytes(key, response.body) : response.body;
      send({
        type: "http-response",
        id: frame.id,
        status: response.status,
        headers,
        body: body.byteLength ? toBase64(body) : "",
      });
    } catch {
      send({ type: "http-response", id: frame.id, status: 502, headers: [], body: "" });
    }
  };

  const openStream = (frame: Extract<ToMac, { type: "ws-open" }>) => {
    const path = phonePath(frame.path, "ws");
    if (path === null) {
      send({ type: "ws-close", id: frame.id, code: 1008, reason: "not available remotely" });
      return;
    }
    const key = linkedKey(frame.headers);
    if (key === null) {
      send({ type: "ws-close", id: frame.id, code: 1008, reason: "not linked" });
      return;
    }
    const protocols = frame.headers
      .filter(([name]) => name.toLowerCase() === "sec-websocket-protocol")
      .flatMap(([, value]) => value.split(",").map((part) => part.trim()))
      .filter(Boolean);
    const headers = Object.fromEntries(
      frame.headers.filter(([name]) => !DROPPED_WS_REQUEST.has(name.toLowerCase())),
    );
    let socket: WebSocket;
    try {
      socket = new Socket(`${localWsOrigin}${path}`, {
        protocols,
        headers,
      } as unknown as string[]);
    } catch {
      send({ type: "ws-close", id: frame.id, code: 1011, reason: "local open failed" });
      return;
    }
    socket.binaryType = "arraybuffer";
    const stream = { socket, queue: [] as Array<string | Uint8Array>, key };
    streams.set(frame.id, stream);
    socket.addEventListener("open", () => {
      send({ type: "ws-opened", id: frame.id });
      for (const data of stream.queue) socket.send(data);
      stream.queue.length = 0;
    });
    socket.addEventListener("message", (event) => {
      // A phone's stream carries text only; binary frames have no sealed form here.
      if (typeof event.data !== "string") {
        socket.close(1000, "binary not sealed");
        return;
      }
      const text = new TextDecoder().decode(sealBytes(key, encodeText(event.data)));
      send({ type: "ws-data", id: frame.id, text });
    });
    socket.addEventListener("close", (event) => {
      if (streams.get(frame.id)?.socket !== socket) return;
      streams.delete(frame.id);
      send({ type: "ws-close", id: frame.id, code: event.code, reason: event.reason });
    });
  };

  const onFrame = (raw: string) => {
    if (raw === PONG) return;
    let frame: ToMac;
    try {
      frame = JSON.parse(raw) as ToMac;
    } catch {
      return;
    }
    switch (frame.type) {
      case "http":
        void answerHttp(frame);
        return;
      case "ws-open":
        openStream(frame);
        return;
      case "ws-data": {
        const stream = streams.get(frame.id);
        if (!stream) return;
        if (frame.text === undefined) {
          rejectStream(frame.id, "not sealed");
          return;
        }
        let data: string;
        try {
          data = new TextDecoder("utf-8", { fatal: true }).decode(
            openBytes(stream.key, encodeText(frame.text)),
          );
        } catch {
          rejectStream(frame.id, "not sealed");
          return;
        }
        if (stream.socket.readyState === Socket.OPEN) stream.socket.send(data);
        else stream.queue.push(data);
        return;
      }
      case "ws-close": {
        const stream = streams.get(frame.id);
        if (!stream) return;
        streams.delete(frame.id);
        // Local sockets accept only 1000 or 3000–4999 from a client; the reason carries the rest.
        stream.socket.close(1000, frame.reason.slice(0, 120));
        return;
      }
    }
  };

  const scheduleRetry = () => {
    if (stopped || retryTimer) return;
    const inMs = backoff;
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    options.onState?.({ state: "retrying", inMs });
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect();
    }, inMs);
  };

  const connect = async () => {
    if (stopped) return;
    options.onState?.({ state: "connecting" });
    const path = new URL(options.connectUrl).pathname;
    let headers: Record<string, string>;
    try {
      headers = await signRequest({
        privateKeyPem: options.identity.privateKeyPem,
        method: "GET",
        path,
        macId: options.identity.macId,
        body: "",
      });
    } catch {
      scheduleRetry();
      return;
    }
    if (stopped) return;
    const socket = new Socket(options.connectUrl, { headers } as unknown as string[]);
    relay = socket;
    socket.addEventListener("open", () => {
      backoff = 1_000;
      options.onState?.({ state: "connected" });
      keepalive = setInterval(() => {
        if (socket.readyState === Socket.OPEN) socket.send(PING);
      }, KEEPALIVE_MS);
    });
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") onFrame(event.data);
    });
    socket.addEventListener("close", () => {
      if (relay !== socket) return;
      relay = null;
      if (keepalive) clearInterval(keepalive);
      keepalive = null;
      closeStreams();
      scheduleRetry();
    });
    socket.addEventListener("error", () => {
      // A close event follows; reconnecting happens there.
    });
  };

  void connect();

  return {
    stop: () => {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (keepalive) clearInterval(keepalive);
      const socket = relay;
      relay = null;
      closeStreams();
      socket?.close(1000, "stopped");
    },
  };
}
