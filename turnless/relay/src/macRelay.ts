// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics cryptoRandomUUID:off globalTimers:off globalDate:off - a Durable Object, not Effect code.
import { BridgeCore, PING, PONG } from "./bridge.ts";

/** Set by the Worker on the Mac's own socket after its signature checks out. */
export const MAC_ROLE_HEADER = "x-turnless-relay-role";
const MAC_TAG = "mac";
const PHONE_TAG = "phone";
const phoneTag = (id: string) => `phone:${id}`;
/** Each Mac socket's generation; the newest one is the Mac. Sortable as text. */
const GEN_PREFIX = "macgen:";
const genTag = () => `${GEN_PREFIX}${String(Date.now()).padStart(15, "0")}-${crypto.randomUUID()}`;

interface WebSocketLike {
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
}
interface DurableObjectStateLike {
  acceptWebSocket(ws: WebSocketLike, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocketLike[];
  getTags(ws: WebSocketLike): string[];
  setWebSocketAutoResponse(pair: unknown): void;
}
declare const WebSocketPair: { new (): { 0: WebSocketLike; 1: WebSocketLike } };
declare const WebSocketRequestResponsePair: { new (request: string, response: string): unknown };

/**
 * One Durable Object per Mac (named by its relay slug). Uses the hibernation API so an
 * idle Mac costs nothing while its socket stays open; phone sockets carry their stream ID
 * as a tag so the routing state survives hibernation.
 */
export class MacRelay {
  private readonly core: BridgeCore;
  private readonly state: DurableObjectStateLike;

  constructor(state: DurableObjectStateLike) {
    this.state = state;
    // Keepalives are answered by the runtime, so an idle Mac never wakes this object.
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    this.core = new BridgeCore({
      macSocket: () => this.currentMac(),
      sendToPhone: (id, frame) => {
        for (const ws of this.state.getWebSockets(phoneTag(id)))
          ws.send(frame.binary ?? frame.text ?? "");
      },
      closePhone: (id, code, reason) => {
        for (const ws of this.state.getWebSockets(phoneTag(id))) ws.close(code, reason);
      },
      newId: () => crypto.randomUUID(),
      setTimer: (ms, run) => {
        const timer = setTimeout(run, ms);
        return () => clearTimeout(timer);
      },
    });
    for (const ws of this.state.getWebSockets(PHONE_TAG)) {
      const tag = this.state.getTags(ws).find((value) => value.startsWith("phone:"));
      if (tag) this.core.restoreStream(tag.slice("phone:".length));
    }
  }

  /** The newest Mac socket; frames from sockets it replaced are ignored. */
  private currentMac(): WebSocketLike | null {
    let current: WebSocketLike | null = null;
    let newest = "";
    for (const ws of this.state.getWebSockets(MAC_TAG)) {
      const gen = this.state.getTags(ws).find((tag) => tag.startsWith(GEN_PREFIX)) ?? "";
      if (current === null || gen > newest) {
        current = ws;
        newest = gen;
      }
    }
    return current;
  }

  /** True unless a newer Mac socket exists (the socket itself may already be unlisted). */
  private isCurrentMac(ws: WebSocketLike): boolean {
    const gen = (socket: WebSocketLike) =>
      this.state.getTags(socket).find((tag) => tag.startsWith(GEN_PREFIX)) ?? "";
    const mine = gen(ws);
    return this.state.getWebSockets(MAC_TAG).every((other) => other === ws || gen(other) <= mine);
  }

  async fetch(request: Request): Promise<Response> {
    const upgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket";
    if (request.headers.get(MAC_ROLE_HEADER) === "mac") {
      if (!upgrade) return new Response("Expected a WebSocket.", { status: 426 });
      // One connector per Mac: a new one replaces any stale socket.
      for (const old of this.state.getWebSockets(MAC_TAG)) old.close(1012, "Replaced");
      this.core.macGone();
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1], [MAC_TAG, genTag()]);
      return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
    }
    if (!upgrade) return this.core.forwardHttp(request);
    const id = crypto.randomUUID();
    const pair = new WebSocketPair();
    this.state.acceptWebSocket(pair[1], [PHONE_TAG, phoneTag(id)]);
    if (!this.core.openStream(id, request)) pair[1].close(1013, "Mac offline");
    return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
  }

  webSocketMessage(ws: WebSocketLike, message: string | ArrayBuffer) {
    const tags = this.state.getTags(ws);
    if (tags.includes(MAC_TAG)) {
      if (typeof message === "string" && this.isCurrentMac(ws)) this.core.macMessage(message);
      return;
    }
    const tag = tags.find((value) => value.startsWith("phone:"));
    if (tag) this.core.phoneMessage(tag.slice("phone:".length), message);
  }

  webSocketClose(ws: WebSocketLike, code: number, reason: string) {
    const tags = this.state.getTags(ws);
    if (tags.includes(MAC_TAG)) {
      // Only the current connector going away takes the phones down with it.
      if (this.isCurrentMac(ws)) this.core.macGone();
      return;
    }
    const tag = tags.find((value) => value.startsWith("phone:"));
    if (tag) this.core.phoneClosed(tag.slice("phone:".length), code, reason);
  }

  webSocketError(ws: WebSocketLike) {
    this.webSocketClose(ws, 1011, "error");
  }
}
