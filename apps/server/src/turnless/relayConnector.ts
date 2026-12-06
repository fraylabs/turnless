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
import {
  answerRelaySession,
  makeRelaySessions,
  RELAY_SESSION_HEADER,
  RELAY_SESSION_PATH,
  type RelaySessionPurpose,
} from "./relaySession.ts";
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
const BAD_OFFER = toBase64(
  new TextEncoder().encode(JSON.stringify({ error: "bad-session-offer" })),
);
const NO_PASS = toBase64(new TextEncoder().encode(JSON.stringify({ error: "unavailable" })));
const NOT_ON_ACCOUNT = toBase64(
  new TextEncoder().encode(JSON.stringify({ error: "not-on-account" })),
);
/**
 * Where a phone on this Mac's account asks for its one-time pairing pass, so it never needs the
 * code on the Mac's screen. The connector answers it itself and never forwards it: only a linked
 * phone gets a pass, and the answer is sealed with that phone's key.
 * Must match PHONE_PAIRING_PATH in apps/mobile/src/features/turnless/accountMacs.ts.
 */
export const PHONE_PAIRING_PATH = "/api/turnless/phone-pairing";
/** What the sealed ask says. Must match PAIRING_PASS_ASK in apps/mobile/src/features/turnless/accountMacs.ts. */
export const PAIRING_PASS_ASK = "pairing-pass";
/** An unknown phone ID re-reads the account at most this often. */
const PHONE_REFRESH_GAP_MS = 3_000;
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

export type PairingPass =
  | { readonly credential: string }
  | { readonly refused: "not-on-account" | "unavailable" };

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
  /**
   * Whether a phone has ever started a session with this Mac (kept across restarts). Such a phone
   * gets nothing under its pairing key alone, so a relay that drops the session header from its
   * requests gets nothing a quantum computer could later open.
   */
  readonly usesSessions?: (phoneId: string) => boolean;
  /**
   * Called before a phone that `usesSessions` doesn't know yet gets its first session, so it is
   * remembered across restarts. False means it could not be kept, and the session is refused.
   */
  readonly onSessionStarted?: (phoneId: string) => Promise<boolean>;
  /** Re-reads the phones on this Mac's account, for a phone ID that isn't linked yet. */
  readonly refreshPhones?: () => Promise<void>;
  /**
   * A one-time pairing pass for a linked phone. Refused "not-on-account" when the phone isn't on the
   * account this Mac is signed in to right now, "unavailable" when the Mac couldn't check or make one.
   */
  readonly pairingPass?: (phoneId: string) => Promise<PairingPass>;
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

  const headerOf = (headers: ReadonlyArray<readonly [string, string]>, wanted: string) =>
    headers.find(([name]) => name.toLowerCase() === wanted)?.[1] || undefined;
  const phoneIdOf = (headers: ReadonlyArray<readonly [string, string]>): string | undefined =>
    headerOf(headers, PHONE_ID_HEADER);

  const sessions = makeRelaySessions();
  const sessionPhones = new Set<string>();
  const usesSessions = (phoneId: string) =>
    sessionPhones.has(phoneId) || options.usesSessions?.(phoneId) === true;

  /**
   * The key for the phone that sent these headers, or null when that phone isn't linked. A phone
   * that names a session gets that session's key, and only if it opened the session itself. A phone
   * that names none is an older build and gets its pairing key, unless it has ever started a
   * session: then it is a newer build whose header was dropped on the way, and it gets nothing.
   * A session opened for requests never opens a WebSocket, nor the other way round.
   */
  const linkedKey = (
    headers: ReadonlyArray<readonly [string, string]>,
    purpose: RelaySessionPurpose,
  ): Buffer | null => {
    const phoneId = phoneIdOf(headers);
    const pairing = phoneId ? options.phoneKey(phoneId) : null;
    if (phoneId === undefined || pairing === null) return null;
    const session = headerOf(headers, RELAY_SESSION_HEADER);
    if (session === undefined) return usesSessions(phoneId) ? null : pairing;
    return sessions.key(session, phoneId, pairing, purpose);
  };

  let refreshing: Promise<void> | null = null;
  let refreshedAt = Number.NEGATIVE_INFINITY;
  /** One account read at a time, and not again straight after one. */
  const refreshPhones = (): Promise<void> => {
    if (refreshing) return refreshing;
    if (!options.refreshPhones || performance.now() - refreshedAt < PHONE_REFRESH_GAP_MS)
      return Promise.resolve();
    refreshedAt = performance.now();
    refreshing = options
      .refreshPhones()
      .catch(() => undefined)
      .finally(() => {
        refreshing = null;
      });
    return refreshing;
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

  /**
   * A phone on the account asks for its pairing pass. A phone that signed in a moment ago may not
   * be linked yet, so an unknown one makes this Mac read its account again before it is refused.
   */
  const answerPairingPass = async (frame: Extract<ToMac, { type: "http" }>) => {
    const answer = (status: number, body: string) =>
      send({
        type: "http-response",
        id: frame.id,
        status,
        headers: [["content-type", "application/json"]],
        body,
      });
    let key = linkedKey(frame.headers, "http");
    if (key === null) {
      await refreshPhones();
      key = linkedKey(frame.headers, "http");
    }
    if (key === null) return answer(401, NOT_LINKED);
    // The ask must open under the phone's key and say what it is, before a pass is made. Opening
    // alone is not enough: this Mac seals its own answers with the same key, and one of those sent
    // back here would open too.
    try {
      const ask = JSON.parse(new TextDecoder().decode(openBytes(key, fromBase64(frame.body)))) as {
        readonly ask?: unknown;
      } | null;
      if (ask?.ask !== PAIRING_PASS_ASK) return answer(400, NOT_SEALED);
    } catch {
      return answer(400, NOT_SEALED);
    }
    const unavailable: PairingPass = { refused: "unavailable" };
    const phoneId = phoneIdOf(frame.headers);
    const pass =
      options.pairingPass && phoneId !== undefined
        ? await options.pairingPass(phoneId).catch(() => unavailable)
        : unavailable;
    if ("refused" in pass)
      return pass.refused === "not-on-account" ? answer(403, NOT_ON_ACCOUNT) : answer(503, NO_PASS);
    answer(
      200,
      toBase64(sealBytes(key, encodeText(JSON.stringify({ credential: pass.credential })))),
    );
  };

  /**
   * Starts a session for a linked phone (relaySession.ts). Answered here; the server never sees it.
   * A phone that signed in a moment ago may not be linked yet, so an unknown one makes this Mac read
   * its account again before it is refused.
   */
  const answerSession = async (frame: Extract<ToMac, { type: "http" }>) => {
    const answer = (status: number, body: string) =>
      send({
        type: "http-response",
        id: frame.id,
        status,
        headers: [["content-type", "application/json"]],
        body,
      });
    const phoneId = phoneIdOf(frame.headers);
    if (phoneId === undefined) return answer(401, NOT_LINKED);
    let pairing = options.phoneKey(phoneId);
    if (pairing === null) {
      await refreshPhones();
      pairing = options.phoneKey(phoneId);
    }
    if (pairing === null) return answer(401, NOT_LINKED);
    // The offer must open under the phone's pairing key, and be one this phone hasn't sent lately,
    // before any work is done, so no one else can make this Mac compute or push the phone's
    // sessions out, and a recent replay costs nothing.
    let started: ReturnType<typeof answerRelaySession>;
    let offerKey: string;
    try {
      const offer: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          openBytes(pairing, fromBase64(frame.body)),
        ),
      );
      const x25519 = (offer as { readonly x25519?: unknown } | null)?.x25519;
      if (typeof x25519 !== "string" || sessions.offerSeen(phoneId, x25519))
        return answer(400, BAD_OFFER);
      offerKey = x25519;
      started = answerRelaySession({ phoneId, pairingKey: pairing, offer });
    } catch {
      return answer(400, BAD_OFFER);
    }
    sessions.recordOffer(phoneId, offerKey);
    // Before the first session goes out, the phone is marked as one that uses sessions, so after a
    // restart its pairing key alone still opens nothing. Not kept, no session.
    if (!usesSessions(phoneId)) {
      const kept = options.onSessionStarted
        ? await options.onSessionStarted(phoneId).catch(() => false)
        : true;
      if (!kept) return answer(503, NO_PASS);
      sessionPhones.add(phoneId);
    }
    sessions.add(started.answer.session, phoneId, started.key, pairing, started.purpose);
    answer(200, toBase64(encodeText(JSON.stringify(started.answer))));
  };

  const answerHttp = async (frame: Extract<ToMac, { type: "http" }>) => {
    if (frame.method === "POST" && frame.path === RELAY_SESSION_PATH) {
      await answerSession(frame);
      return;
    }
    if (frame.method === "POST" && frame.path === PHONE_PAIRING_PATH) {
      await answerPairingPass(frame);
      return;
    }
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
    const key = linkedKey(frame.headers, "http");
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
    // A WebSocket's session is used once: the open stream keeps the key.
    const key = linkedKey(frame.headers, "ws");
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
