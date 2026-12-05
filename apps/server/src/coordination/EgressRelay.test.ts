// @effect-diagnostics nodeBuiltinImport:off - raw TCP fixtures
import * as NodeNet from "node:net";
import { describe, expect, it } from "vite-plus/test";

import { egressRelayPort, parseSocksRequest } from "./EgressRelay.ts";

describe("egress relay", () => {
  it("parses SOCKS5 CONNECT requests for names, IPv4 and IPv6", () => {
    const greeting = [5, 1, 0];
    const name = Buffer.from([...greeting, 5, 1, 0, 3, 10, ...Buffer.from("github.com"), 0, 22]);
    expect(parseSocksRequest(name)).toMatchObject({
      kind: "connect",
      host: "github.com",
      port: 22,
    });
    const ipv4 = Buffer.from([...greeting, 5, 1, 0, 1, 127, 0, 0, 1, 1, 187]);
    expect(parseSocksRequest(ipv4)).toMatchObject({
      kind: "connect",
      host: "127.0.0.1",
      port: 443,
    });
    const ipv6 = Buffer.from([...greeting, 5, 1, 0, 4, ...new Array(15).fill(0), 1, 0, 80]);
    expect(parseSocksRequest(ipv6)).toMatchObject({
      kind: "connect",
      host: "0000:0000:0000:0000:0000:0000:0000:0001",
      port: 80,
    });
    expect(parseSocksRequest(name.subarray(0, 8))).toEqual({ kind: "incomplete" });
    expect(parseSocksRequest(Buffer.from([4, 1]))).toEqual({ kind: "invalid" });
    expect(parseSocksRequest(Buffer.from([...greeting, 5, 2, 0, 1, 0, 0, 0, 0, 0, 0]))).toEqual({
      kind: "unsupported",
      greetingLength: 3,
    });
  });

  it("relays a connection through a SOCKS5 handshake", async () => {
    const echo = NodeNet.createServer((socket) => socket.pipe(socket));
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const target = (echo.address() as NodeNet.AddressInfo).port;
    const port = await egressRelayPort();
    expect(await egressRelayPort()).toBe(port);
    const received = await new Promise<string>((resolve, reject) => {
      const socket = NodeNet.connect(port, "127.0.0.1");
      let data = Buffer.alloc(0);
      socket.on("error", reject);
      socket.on("connect", () => {
        // Greeting and request pipelined in one write, as nc does.
        socket.write(Buffer.from([5, 1, 0, 5, 1, 0, 1, 127, 0, 0, 1, target >> 8, target & 255]));
      });
      socket.on("data", (chunk) => {
        data = Buffer.concat([data, chunk]);
        // [5,0] greeting reply + 10-byte connect reply, then the echoed payload.
        if (data.length === 12) socket.write("ping");
        if (data.length >= 16) {
          resolve(data.subarray(12).toString());
          socket.destroy();
        }
      });
    });
    expect(received).toBe("ping");
    echo.close();
  });
});
