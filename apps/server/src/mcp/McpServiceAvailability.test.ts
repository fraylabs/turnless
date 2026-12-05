// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - isolated executable and HTTP fixtures.
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, expect } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpProtocol, McpSchema, McpServer, Tool } from "effect/unstable/ai";
import { HttpBody, HttpClient, HttpRouter } from "effect/unstable/http";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { vi } from "vite-plus/test";
import { ServerConfig } from "../config.ts";
import { refreshBoatAvailability } from "../coordination/BoatAvailability.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import { McpSessionRegistry } from "./McpSessionRegistry.ts";
import { AgentBrowserTools } from "./toolkits/board/agentBrowserTool.ts";
import { ComputerUseTools } from "./toolkits/board/computerUseTool.ts";

const invocation = {
  environmentId: EnvironmentId.make("availability-test"),
  threadId: ThreadId.make("availability-test"),
  providerSessionId: "availability-test",
  providerInstanceId: ProviderInstanceId.make("codex"),
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};

const router = McpHttpServer.__testing.refreshLive.pipe(
  Layer.provideMerge(
    McpServer.layerHttp({
      name: "Availability test",
      version: "1",
      path: "/mcp",
      protocols: [McpProtocol.v2025_06_18],
    }).pipe(
      Layer.provide(McpHttpServer.__testing.authLive),
      Layer.provide(
        Layer.succeed(
          McpSessionRegistry,
          McpSessionRegistry.of({
            issue: () => Effect.die("unused"),
            resolve: (token) => Effect.succeed(token === "fixture" ? invocation : undefined),
            resolveDevOpen: () => Effect.succeed(undefined),
            touch: () => Effect.void,
            renewAuthorized: () => Effect.void,
            revokeProviderSession: () => Effect.void,
            revokeThread: () => Effect.void,
            revokeAll: Effect.void,
          }),
        ),
      ),
    ),
  ),
);

it.live(
  "#187 authenticated tools/list follows both accounts, preserves outages and bounds cold discovery",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "availability-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            vi.unstubAllEnvs();
            NodeFS.rmSync(directory, { recursive: true });
          }),
        );
        const executable = NodePath.join(directory, "status");
        const stateFile = NodePath.join(directory, "state");
        const logFile = NodePath.join(directory, "calls");
        const cliCalls = () => NodeFS.readFileSync(logFile, "utf8").trim().split("\n");
        const setRemote = (state: string) => NodeFS.writeFileSync(stateFile, state + "\n");
        NodeFS.writeFileSync(
          executable,
          `#!/bin/sh
printf '%s\\n' "$*" >> "${logFile}"
read state < "${stateFile}"
case "$state" in
  slow-absent) sleep 2; state=absent ;;
esac
case "$state" in
  absent) printf '%s\\n' '{"account":{"loginState":"inactive"}}' ;;
  outage) printf '%s\\n' '{"account":{"loginState":"active","status":"active"},"api":{"healthy":false}}' ;;
  *) printf '%s\\n' '{"account":{"loginState":"active","status":"active"},"api":{"healthy":true}}' ;;
esac
`,
          { mode: 0o700 },
        );
        vi.stubEnv("TURNLESS_BOAT_HOME", directory);
        vi.stubEnv("TURNLESS_BOAT_BINARY", executable);
        setRemote("slow-absent");

        let vault = false;
        let brokerTimesOut = false;
        let brokerCalls = 0;
        const broker = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<ReturnType<typeof NodeHttp.createServer>>((resolve) => {
                const server = NodeHttp.createServer((request, response) => {
                  brokerCalls++;
                  request.resume();
                  if (!brokerTimesOut) {
                    response.writeHead(200, { "content-type": "application/json" });
                    response.end(JSON.stringify({ result: { connected: vault } }));
                  }
                });
                server.listen(0, "127.0.0.1", () => resolve(server));
              }),
          ),
          (server) =>
            Effect.sync(() => {
              server.close();
              server.closeAllConnections();
            }),
        );
        const address = broker.address();
        if (!address || typeof address === "string") throw new Error("Missing fake broker address");

        const context = yield* HttpRouter.serve(router, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(
          Layer.provide(
            Layer.succeed(ServerConfig, {
              actasCustody: { url: `http://127.0.0.1:${address.port}`, token: "fixture" },
            } as ServerConfig["Service"]),
          ),
          Layer.build,
        );
        const server = Context.get(context, McpServer.McpServer);
        const definitions = [...AgentBrowserTools, ...ComputerUseTools];
        const registered = definitions.map((tool) => ({
          name: tool.name,
          description: Tool.getDescription(tool),
          inputSchema: Tool.getJsonSchema(tool),
        }));
        for (const tool of registered) {
          yield* server.addTool({
            tool: new McpSchema.Tool(tool),
            annotations: Context.empty(),
            handle: () => Effect.die("tool calls are outside discovery"),
          });
        }
        const http = yield* HttpClient.HttpClient;
        const headers = {
          authorization: "Bearer fixture",
          accept: "application/json, text/event-stream",
        };
        const post = (method: string, params: unknown, sessionId?: string) =>
          http.post("/mcp", {
            headers: {
              ...headers,
              ...(sessionId
                ? { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-06-18" }
                : {}),
            },
            body: HttpBody.text(
              JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
              "application/json",
            ),
          });
        const init = yield* post("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "fixture", version: "1" },
        });
        const sessionId = init.headers["mcp-session-id"];
        expect(sessionId).toBeDefined();
        yield* init.text;
        const catalogue = (tools: typeof registered) =>
          [...tools].sort((a, b) => a.name.localeCompare(b.name));
        const list = () =>
          post("tools/list", {}, sessionId).pipe(
            Effect.flatMap((response) => response.text),
            Effect.map((text) => {
              const payload = /^data: (.+)$/m.exec(text)?.[1] ?? text;
              return catalogue(JSON.parse(payload).result.tools);
            }),
          );

        const eventStream = http.get("/mcp", {
          headers: { ...headers, "mcp-session-id": sessionId! },
        });
        const assertPassiveStream = (account: string) =>
          Effect.gen(function* () {
            const before = { cli: cliCalls().length, broker: brokerCalls };
            // Eight frames span seven heartbeat intervals, past the five-second cache.
            yield* eventStream.pipe(
              Effect.flatMap((response) =>
                response.stream.pipe(
                  Stream.decodeText(),
                  Stream.splitLines,
                  Stream.filter((line) => line === ""),
                  Stream.take(8),
                  Stream.runDrain,
                ),
              ),
              Effect.timeout("15 seconds"),
            );
            expect(
              { cli: cliCalls().length - before.cli, broker: brokerCalls - before.broker },
              `idle event stream starts no discovery probes while ${account}`,
            ).toEqual({ cli: 0, broker: 0 });
          });

        const cold = yield* list();
        expect(
          cold.some(({ name }) => name === "computer_start"),
          "cold discovery returns before a slow signed-out probe finishes",
        ).toBe(true);
        expect(
          cold.some(({ name }) => name === "browser_secret_create"),
          "a company without a vault account must not be offered private browser tools",
        ).toBe(false);
        const changed = yield* eventStream.pipe(
          Effect.flatMap((response) =>
            response.stream.pipe(
              Stream.map((chunk) => new TextDecoder().decode(chunk)),
              Stream.filter((chunk) => chunk.includes("notifications/tools/list_changed")),
              Stream.take(1),
              Stream.runCollect,
            ),
          ),
          Effect.timeout("6 seconds"),
        );
        expect(changed).toHaveLength(1);
        const expire = Effect.sleep("5200 millis");
        vault = true;
        yield* expire;
        const vaultOnly = yield* list();
        expect(vaultOnly.some(({ name }) => name === "computer_start")).toBe(false);
        expect(
          vaultOnly.some(({ name }) => name === "browser_secret_create"),
          "a connected vault retains private browser tools",
        ).toBe(true);

        yield* Effect.promise(refreshBoatAvailability);
        vault = false;
        yield* expire;
        const noAccounts = yield* list();
        expect(
          noAccounts.some(({ name }) => /^(computer_|browser_secret_)/.test(name)),
          "a company without accounts must not be offered remote or private tools",
        ).toBe(false);
        expect(
          noAccounts
            .find(({ name }) => name === "browser_type")
            ?.description?.includes("browser_secret_fill"),
        ).toBe(false);

        yield* Effect.promise(refreshBoatAvailability);
        expect(cliCalls(), "background discovery uses only --no-update").not.toHaveLength(0);
        expect(
          cliCalls().every((args) => args === "status --json --no-update"),
          "background discovery never asks the CLI to update",
        ).toBe(true);
        yield* assertPassiveStream("signed out");
        setRemote("outage");
        // The first list may use cached account state until the nonblocking probe finishes.
        yield* list();
        yield* Effect.promise(refreshBoatAvailability);
        const remoteOnly = yield* list();
        expect(remoteOnly.some(({ name }) => name === "computer_start")).toBe(true);
        expect(remoteOnly.some(({ name }) => name === "computer_chrome_window_open")).toBe(false);
        expect(remoteOnly.some(({ name }) => name === "computer_secret_create")).toBe(false);

        vault = true;
        yield* expire;
        expect(yield* list()).toEqual(catalogue(registered));
        yield* Effect.promise(refreshBoatAvailability);
        yield* assertPassiveStream("signed in");
        brokerTimesOut = true;
        expect(yield* list(), "a broker timeout preserves the connected catalogue").toEqual(
          catalogue(registered),
        );
      }),
    ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);
