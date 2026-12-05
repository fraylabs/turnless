// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/**
 * Relay-carried connections: a phone reaches its Mac through relay.turnless.sh with no
 * per-Mac tunnel or DNS record. The Mac keeps one outbound WebSocket to its Durable
 * Object; the phone talks to https://<slug>-m.turnless.sh, and the Durable Object passes
 * HTTP requests and WebSocket streams over the Mac's socket as JSON frames.
 *
 * TLS from the phone ends at Cloudflare, as with Cloudflare Tunnel. Turnless's own bearer
 * auth still decides access: the relay forwards bytes and never authenticates phones.
 */

/** Relay → Mac. */
export type ToMac =
  | {
      readonly type: "http";
      readonly id: string;
      readonly method: string;
      readonly path: string;
      readonly headers: ReadonlyArray<readonly [string, string]>;
      /** base64; empty for no body */
      readonly body: string;
    }
  | {
      readonly type: "ws-open";
      readonly id: string;
      readonly path: string;
      readonly headers: ReadonlyArray<readonly [string, string]>;
    }
  | {
      readonly type: "ws-data";
      readonly id: string;
      readonly text?: string;
      readonly binary?: string;
    }
  | {
      readonly type: "ws-close";
      readonly id: string;
      readonly code: number;
      readonly reason: string;
    };

/** Mac → relay. */
export type FromMac =
  | {
      readonly type: "http-response";
      readonly id: string;
      readonly status: number;
      readonly headers: ReadonlyArray<readonly [string, string]>;
      readonly body: string;
    }
  | { readonly type: "ws-opened"; readonly id: string }
  | {
      readonly type: "ws-data";
      readonly id: string;
      readonly text?: string;
      readonly binary?: string;
    }
  | {
      readonly type: "ws-close";
      readonly id: string;
      readonly code: number;
      readonly reason: string;
    };

/** A request body or response larger than this is refused rather than buffered. */
export const MAX_BODY_BYTES = 16 * 1024 * 1024;
/** A Mac that doesn't answer an HTTP request within this long gets a 504. */
export const HTTP_TIMEOUT_MS = 60_000;

/** The Mac's keepalive. The Durable Object answers it without waking (no billed request). */
export const PING = '{"type":"ping"}';
export const PONG = '{"type":"pong"}';

/** A close code either side may send; anything reserved (1005, 1006, 1015…) becomes 1000. */
export function safeCloseCode(code: number): number {
  return code === 1000 ||
    (code >= 1001 && code <= 1003) ||
    (code >= 1007 && code <= 1014) ||
    (code >= 3000 && code <= 4999)
    ? code
    : 1000;
}

/** Hop-by-hop and Cloudflare-added headers that must not cross the bridge. */
const DROPPED = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "host",
  "content-length",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-accept",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-real-ip",
]);

/**
 * The phone's headers for the Mac, plus the address the phone used. Turnless checks DPoP
 * proofs against the request's Host and x-forwarded-proto, so they must be the phone's.
 */
export function headersForMac(request: Request, url: URL): Array<[string, string]> {
  return [
    ...forwardableHeaders(request.headers),
    ["host", url.host],
    ["x-forwarded-proto", url.protocol.replace(/:$/, "")],
  ];
}

/**
 * A Mac's response headers as the phone gets them. Set-Cookie loses any Domain attribute,
 * so a cookie stays on that Mac's own <slug>-m host and can't reach the rest of the zone
 * (other Macs, or turnless.sh's own pages). Malformed pairs are dropped.
 */
export function headersFromMac(headers: unknown): Array<[string, string]> {
  if (!Array.isArray(headers)) return [];
  const result: Array<[string, string]> = [];
  for (const pair of headers) {
    if (!Array.isArray(pair) || typeof pair[0] !== "string" || typeof pair[1] !== "string")
      continue;
    const [name, value] = pair as [string, string];
    if (DROPPED.has(name.toLowerCase())) continue;
    result.push([
      name,
      name.toLowerCase() === "set-cookie" ? value.replace(/;\s*domain=[^;]*/gi, "") : value,
    ]);
  }
  return result;
}

export function forwardableHeaders(headers: Headers): Array<[string, string]> {
  const result: Array<[string, string]> = [];
  headers.forEach((value, name) => {
    if (!DROPPED.has(name.toLowerCase())) result.push([name, value]);
  });
  return result;
}

const textDecoder = new TextDecoder();
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}
export function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
export const decodeText = (bytes: Uint8Array) => textDecoder.decode(bytes);

/** The phone-facing side of one Durable Object: what it needs from its runtime. */
export interface BridgeHost {
  /** The Mac's socket, or null when the Mac isn't connected. */
  macSocket(): { send(frame: string): void } | null;
  /** Sends a frame to the phone's WebSocket with this stream ID. */
  sendToPhone(id: string, frame: { text?: string; binary?: Uint8Array }): void;
  closePhone(id: string, code: number, reason: string): void;
  newId(): string;
  setTimer(ms: number, run: () => void): () => void;
}

/**
 * Routing state for one Mac: pending HTTP requests by ID and open phone WebSockets.
 * Pure of any Workers API, so it runs in tests unchanged.
 */
export class BridgeCore {
  private readonly pending = new Map<string, (response: Response) => void>();
  private readonly streams = new Set<string>();
  private readonly host: BridgeHost;
  constructor(host: BridgeHost) {
    this.host = host;
  }

  /** One HTTP request from a phone, answered by the Mac (or 502/504 without it). */
  async forwardHttp(request: Request): Promise<Response> {
    const mac = this.host.macSocket();
    if (!mac) return new Response("This Mac is offline.", { status: 502 });
    const body = new Uint8Array(await request.arrayBuffer());
    if (body.byteLength > MAX_BODY_BYTES) return new Response("Too large.", { status: 413 });
    const url = new URL(request.url);
    const id = this.host.newId();
    return new Promise<Response>((resolve) => {
      const cancel = this.host.setTimer(HTTP_TIMEOUT_MS, () => {
        this.pending.delete(id);
        resolve(new Response("This Mac didn't answer in time.", { status: 504 }));
      });
      this.pending.set(id, (response) => {
        cancel();
        resolve(response);
      });
      mac.send(
        JSON.stringify({
          type: "http",
          id,
          method: request.method,
          path: url.pathname + url.search,
          headers: headersForMac(request, url),
          body: body.byteLength ? toBase64(body) : "",
        } satisfies ToMac),
      );
    });
  }

  /** After hibernation, re-learn a phone stream from its socket tag. */
  restoreStream(id: string) {
    this.streams.add(id);
  }

  /** A phone WebSocket was accepted; ask the Mac to open the matching local one. */
  openStream(id: string, request: Request): boolean {
    const mac = this.host.macSocket();
    if (!mac) return false;
    const url = new URL(request.url);
    this.streams.add(id);
    mac.send(
      JSON.stringify({
        type: "ws-open",
        id,
        path: url.pathname + url.search,
        headers: headersForMac(request, url),
      } satisfies ToMac),
    );
    return true;
  }

  phoneMessage(id: string, data: string | ArrayBuffer) {
    const mac = this.host.macSocket();
    if (!mac || !this.streams.has(id)) return;
    mac.send(
      JSON.stringify(
        (typeof data === "string"
          ? { type: "ws-data", id, text: data }
          : { type: "ws-data", id, binary: toBase64(new Uint8Array(data)) }) satisfies ToMac,
      ),
    );
  }

  phoneClosed(id: string, code: number, reason: string) {
    if (!this.streams.delete(id)) return;
    this.host
      .macSocket()
      ?.send(JSON.stringify({ type: "ws-close", id, code, reason } satisfies ToMac));
  }

  /** A frame from the Mac. */
  macMessage(raw: string) {
    let frame: FromMac;
    try {
      frame = JSON.parse(raw) as FromMac;
    } catch {
      return;
    }
    if (typeof frame !== "object" || frame === null || typeof frame.id !== "string") return;
    switch (frame.type) {
      case "http-response": {
        const resolve = this.pending.get(frame.id);
        if (!resolve) return;
        this.pending.delete(frame.id);
        // The Mac's answer is untrusted input: a bad status, body or header can't throw here.
        const status = frame.status;
        if (!Number.isInteger(status) || status < 200 || status > 599) {
          resolve(new Response("This Mac sent an invalid answer.", { status: 502 }));
          return;
        }
        const nullBody = status === 204 || status === 205 || status === 304;
        let body: Uint8Array<ArrayBuffer> | null = null;
        try {
          if (!nullBody && typeof frame.body === "string" && frame.body)
            body = fromBase64(frame.body);
        } catch {
          resolve(new Response("This Mac sent an invalid answer.", { status: 502 }));
          return;
        }
        resolve(new Response(body, { status, headers: headersFromMac(frame.headers) }));
        return;
      }
      case "ws-opened":
        return;
      case "ws-data": {
        if (!this.streams.has(frame.id)) return;
        let data: { binary: Uint8Array } | { text: string };
        try {
          data =
            typeof frame.binary === "string"
              ? { binary: fromBase64(frame.binary) }
              : { text: typeof frame.text === "string" ? frame.text : "" };
        } catch {
          return;
        }
        this.host.sendToPhone(frame.id, data);
        return;
      }
      case "ws-close":
        if (!this.streams.delete(frame.id)) return;
        this.host.closePhone(
          frame.id,
          safeCloseCode(typeof frame.code === "number" ? frame.code : 1000),
          typeof frame.reason === "string" ? frame.reason.slice(0, 120) : "",
        );
        return;
    }
  }

  /** The Mac went away: fail what's in flight and close every phone stream. */
  macGone() {
    for (const [id, resolve] of this.pending) {
      this.pending.delete(id);
      resolve(new Response("This Mac went offline.", { status: 502 }));
    }
    for (const id of this.streams) this.host.closePhone(id, 1012, "Mac offline");
    this.streams.clear();
  }
}
