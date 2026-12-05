// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { closeMcpConnections } from "./httpMcpConnections.ts";

const servers: NodeHttp.Server[] = [];
const agents: NodeHttp.Agent[] = [];

async function serve(): Promise<{ port: number; sockets: Set<NodeNet.Socket> }> {
  const sockets = new Set<NodeNet.Socket>();
  const server = closeMcpConnections(
    NodeHttp.createServer((_request, response) => response.end("ok")),
  );
  server.keepAliveTimeout = 65_000;
  server.on("connection", (socket) => sockets.add(socket));
  servers.push(server);
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as NodeNet.AddressInfo).port));
  });
  return { port, sockets };
}

function get(port: number, path: string, agent: NodeHttp.Agent): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const request = NodeHttp.request(
      { host: "127.0.0.1", port, path, method: "POST", agent },
      (response) => {
        response.resume();
        response.on("end", () => resolve(response.headers.connection));
      },
    );
    request.on("error", reject);
    request.end();
  });
}

afterEach(() => {
  for (const agent of agents.splice(0)) agent.destroy();
  for (const server of servers.splice(0)) server.close();
});

describe("closeMcpConnections", () => {
  it("answers every MCP call on a fresh connection", async () => {
    const { port, sockets } = await serve();
    const agent = new NodeHttp.Agent({ keepAlive: true });
    agents.push(agent);
    expect(await get(port, "/mcp", agent)).toBe("close");
    expect(await get(port, "/mcp?session=1", agent)).toBe("close");
    expect(sockets.size).toBe(2);
  });

  it("keeps other routes on a reused connection", async () => {
    const { port, sockets } = await serve();
    const agent = new NodeHttp.Agent({ keepAlive: true });
    agents.push(agent);
    expect(await get(port, "/api/health", agent)).toBe("keep-alive");
    expect(await get(port, "/api/health", agent)).toBe("keep-alive");
    expect(sockets.size).toBe(1);
  });
});
