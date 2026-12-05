// @effect-diagnostics nodeBuiltinImport:off - a raw TCP relay on loopback
/**
 * Outbound network for agents inside a write boundary. Claude's Bash sandbox
 * sends all network traffic through a SOCKS proxy; its own proxy refuses SSH,
 * which breaks git pushes. Turnless boundaries contain writes, not network, so
 * the sandbox is pointed at this relay instead: a loopback-only SOCKS5 server
 * (no auth, CONNECT only) that dials whatever the agent asks for, as the agent
 * could before the boundary existed.
 */
import * as NodeNet from "node:net";

const reply = (code: number) => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);

/** Parses one SOCKS5 greeting + CONNECT request; null until enough bytes arrived. */
export const parseSocksRequest = (
  data: Buffer,
):
  | { readonly kind: "incomplete" }
  | { readonly kind: "invalid" }
  | {
      readonly kind: "connect";
      readonly host: string;
      readonly port: number;
      readonly rest: Buffer;
    }
  | { readonly kind: "unsupported"; readonly greetingLength: number } => {
  if (data.length < 2) return { kind: "incomplete" };
  if (data[0] !== 5) return { kind: "invalid" };
  const greetingLength = 2 + data[1]!;
  if (data.length < greetingLength + 4) return { kind: "incomplete" };
  const request = data.subarray(greetingLength);
  if (request[0] !== 5) return { kind: "invalid" };
  if (request[1] !== 1) return { kind: "unsupported", greetingLength };
  let host: string;
  let at: number;
  if (request[3] === 1) {
    if (request.length < 10) return { kind: "incomplete" };
    host = [...request.subarray(4, 8)].join(".");
    at = 8;
  } else if (request[3] === 3) {
    const length = request[4]!;
    if (request.length < 5 + length + 2) return { kind: "incomplete" };
    host = request.subarray(5, 5 + length).toString("utf8");
    at = 5 + length;
  } else if (request[3] === 4) {
    if (request.length < 22) return { kind: "incomplete" };
    host = request.subarray(4, 20).toString("hex").match(/.{4}/g)!.join(":");
    at = 20;
  } else return { kind: "invalid" };
  return { kind: "connect", host, port: request.readUInt16BE(at), rest: request.subarray(at + 2) };
};

const handle = (client: NodeNet.Socket) => {
  let buffered = Buffer.alloc(0);
  let answeredGreeting = false;
  client.setTimeout(30_000, () => client.destroy());
  client.on("error", () => client.destroy());
  const onData = (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    if (!answeredGreeting && buffered.length >= 2 && buffered[0] === 5) {
      answeredGreeting = true;
      client.write(Buffer.from([5, 0]));
    }
    const parsed = parseSocksRequest(buffered);
    if (parsed.kind === "incomplete") return;
    client.off("data", onData);
    if (parsed.kind === "invalid") return void client.destroy();
    if (parsed.kind === "unsupported") return void client.end(reply(7));
    const upstream = NodeNet.connect({ host: parsed.host, port: parsed.port });
    upstream.setTimeout(30_000, () => upstream.destroy());
    upstream.once("connect", () => {
      upstream.setTimeout(0);
      client.setTimeout(0);
      client.write(reply(0));
      if (parsed.rest.length > 0) upstream.write(parsed.rest);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => (client.writable ? client.end(reply(5)) : client.destroy()));
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  };
  client.on("data", onData);
};

let started: Promise<number> | undefined;

/** The relay's loopback port, starting it once per server process. */
export const egressRelayPort = (): Promise<number> => {
  started ??= new Promise<number>((resolve, reject) => {
    const server = NodeNet.createServer(handle);
    server.on("error", (error) => {
      started = undefined;
      reject(error);
    });
    server.listen(0, "127.0.0.1", () => {
      server.unref();
      resolve((server.address() as NodeNet.AddressInfo).port);
    });
  });
  return started;
};
