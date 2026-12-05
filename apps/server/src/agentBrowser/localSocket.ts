// @effect-diagnostics nodeBuiltinImport:off - a loopback socket for one browser extension.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

/**
 * A minimal WebSocket server on 127.0.0.1 for the agent browser's extension:
 * text messages only. It refuses any upgrade without this launch's token, from
 * another origin, or from a local process `peerAllowed` doesn't vouch for,
 * before the handshake completes.
 */
export interface LocalSocketConnection {
  send(text: string): void;
  close(): void;
}
export interface LocalSocketServer {
  readonly port: number;
  close(): Promise<void>;
}
export interface LocalSocketOptions {
  /** Reconnect to a leftover worker on its original port during startup. */
  readonly port?: number;
  readonly token: string;
  /** The only Origin header accepted, e.g. chrome-extension://<id>. */
  readonly origin: string;
  /**
   * Whether the process on the client end may connect. The token is readable
   * by any local process of this user and Origin is only a header, so this is
   * the check that keeps another process from taking the connection over.
   */
  readonly peerAllowed: (peer: {
    readonly clientPort: number;
    readonly serverPort: number;
  }) => Promise<boolean>;
  readonly onConnection: (
    connection: LocalSocketConnection,
    events: {
      onMessage(handler: (text: string) => void): void;
      onClose(handler: () => void): void;
    },
  ) => void;
}

// A screenshot reply is a base64 PNG; a busy page on a large window runs to megabytes.
const MAX_MESSAGE = 32 * 1024 * 1024;
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const sameToken = (given: string | null, expected: string) => {
  if (given === null) return false;
  const left = Buffer.from(given);
  const right = Buffer.from(expected);
  return left.length === right.length && NodeCrypto.timingSafeEqual(left, right);
};

function frame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  const header =
    length < 126
      ? Buffer.from([0x80 | opcode, length])
      : length < 65_536
        ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
        : Buffer.concat([Buffer.from([0x80 | opcode, 127]), bigLength(length)]);
  return Buffer.concat([header, payload]);
}
const bigLength = (length: number) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(length));
  return bytes;
};

export function refusesUpgrade(
  request: Pick<NodeHttp.IncomingMessage, "url" | "headers">,
  options: Pick<LocalSocketOptions, "token" | "origin">,
): string | undefined {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (!sameToken(url.searchParams.get("token"), options.token)) return "401 Unauthorized";
  if (request.headers.origin !== options.origin) return "403 Forbidden";
  if (String(request.headers.upgrade).toLowerCase() !== "websocket") return "400 Bad Request";
  if (typeof request.headers["sec-websocket-key"] !== "string") return "400 Bad Request";
  return undefined;
}

export function listenLocalSocket(options: LocalSocketOptions): Promise<LocalSocketServer> {
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeHttp.createServer((_request, response) => {
    response.writeHead(404).end();
  });
  const upgrade = (request: NodeHttp.IncomingMessage, socket: NodeNet.Socket) => {
    if (socket.destroyed) return;
    const accept = NodeCrypto.createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}${GUID}`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    accepted(socket, options, () => sockets.delete(socket));
  };
  server.on("upgrade", (request, socket: NodeNet.Socket) => {
    const refuse = (refusal: string) =>
      socket.end(`HTTP/1.1 ${refusal}\r\nConnection: close\r\n\r\n`);
    const refusal = refusesUpgrade(request, options);
    if (refusal !== undefined) return void refuse(refusal);
    // A socket that errors while its client is checked just closes.
    socket.on("error", () => socket.destroy());
    const peer = { clientPort: socket.remotePort ?? 0, serverPort: socket.localPort ?? 0 };
    void options.peerAllowed(peer).then(
      (allowed) => (allowed ? upgrade(request, socket) : refuse("403 Forbidden")),
      () => refuse("403 Forbidden"),
    );
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      const address = server.address() as NodeNet.AddressInfo;
      resolve({
        port: address.port,
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

function accepted(socket: NodeNet.Socket, options: LocalSocketOptions, forget: () => void) {
  const messageHandlers: Array<(text: string) => void> = [];
  const closeHandlers: Array<() => void> = [];
  let buffered: Buffer = Buffer.alloc(0);
  // Chunks of a large frame wait here, so a multi-MB screenshot is copied once
  // when complete, not once per 64 KB chunk (#14: that blocked the server).
  let waiting: Buffer[] = [];
  let waitingBytes = 0;
  let needed = 0;
  let fragments: Buffer[] = [];
  let closed = false;
  const end = () => {
    if (closed) return;
    closed = true;
    forget();
    socket.destroy();
    for (const handler of closeHandlers) handler();
  };
  const connection: LocalSocketConnection = {
    send: (text) => {
      if (!closed) socket.write(frame(0x1, Buffer.from(text)));
    },
    close: () => {
      if (!closed) socket.write(frame(0x8, Buffer.alloc(0)));
      end();
    },
  };
  socket.on("data", (chunk: Buffer) => {
    waiting.push(chunk);
    waitingBytes += chunk.length;
    if (buffered.length + waitingBytes < needed) return;
    buffered =
      waiting.length === 1 && buffered.length === 0 ? chunk : Buffer.concat([buffered, ...waiting]);
    waiting = [];
    waitingBytes = 0;
    needed = 0;
    for (;;) {
      if (buffered.length < 2) return;
      const first = buffered[0]!;
      const second = buffered[1]!;
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      // Clients must mask every frame.
      if ((second & 0x80) === 0) return end();
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffered.length < 4) return;
        length = buffered.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffered.length < 10) return;
        const big = buffered.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) return end();
        length = Number(big);
        offset = 10;
      }
      if (length > MAX_MESSAGE) return end();
      if (buffered.length < offset + 4 + length) {
        needed = offset + 4 + length;
        return;
      }
      const mask = buffered.subarray(offset, offset + 4);
      const payload = Buffer.from(buffered.subarray(offset + 4, offset + 4 + length));
      for (let index = 0; index < payload.length; index++) payload[index]! ^= mask[index % 4]!;
      buffered = buffered.subarray(offset + 4 + length);
      if (opcode === 0x8) return connection.close();
      if (opcode === 0x9) {
        socket.write(frame(0xa, payload));
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode !== 0x0 && opcode !== 0x1) {
        // Binary frames have no meaning here.
        if (fin) fragments = [];
        continue;
      }
      fragments.push(payload);
      if (fragments.reduce((total, part) => total + part.length, 0) > MAX_MESSAGE) return end();
      if (!fin) continue;
      const text = Buffer.concat(fragments).toString("utf8");
      fragments = [];
      for (const handler of messageHandlers) handler(text);
    }
  });
  socket.on("close", end);
  socket.on("error", end);
  options.onConnection(connection, {
    onMessage: (handler) => void messageHandlers.push(handler),
    onClose: (handler) => void closeHandlers.push(handler),
  });
}
