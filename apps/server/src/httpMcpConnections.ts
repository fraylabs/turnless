// @effect-diagnostics nodeBuiltinImport:off
import type * as NodeHttp from "node:http";

/**
 * Agents' MCP clients (Claude Code runs on Bun fetch) keep idle sockets
 * pooled for longer than any server idle timeout. A call that reuses a socket
 * the server is just closing fails with ECONNRESET before it is read; the
 * resets track the timeout exactly (2–8 s apart at 5 s, 63–70 s at 65 s).
 * Each MCP response therefore closes its connection: the client opens a fresh
 * loopback socket per call and never reuses one the server already dropped.
 */
export function closeMcpConnections<T extends NodeHttp.Server>(server: T): T {
  server.prependListener("request", (request, response) => {
    const path = request.url?.split("?", 1)[0];
    if (path === "/mcp" || path?.startsWith("/mcp/")) response.setHeader("Connection", "close");
  });
  return server;
}
