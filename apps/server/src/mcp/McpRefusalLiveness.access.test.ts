// @effect-diagnostics anyUnknownInErrorContext:off - HTTP middleware exposes an opaque transport error channel.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import { McpSchema, McpServer } from "effect/unstable/ai";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { makeMcpAuthMiddleware } from "./McpHttpServer.ts";
import { McpInvocationContext, requireMcpCapability } from "./McpInvocationContext.ts";
import { strictMcpRegistry } from "./StrictMcpInput.ts";

it.effect("does not slide MCP credential expiry when actual capability admission refuses", () =>
  Effect.gen(function* () {
    let timestamp = 1000;
    let protectedEffects = 0;
    let deniedCapability: string | undefined;
    const http = HttpServer.HttpServer.of({
      address: { _tag: "TcpAddress", hostname: "127.0.0.1", port: 43123 },
      serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
    });
    const environment = ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("mcp-liveness-fixture")),
      getDescriptor: Effect.die("unused"),
    });
    const registry = yield* McpSessionRegistry.__testing
      .make({ now: () => timestamp, livenessWindowMs: 100 })
      .pipe(
        Effect.provideService(HttpServer.HttpServer, http),
        Effect.provideService(ServerEnvironment.ServerEnvironment, environment),
      );
    const issued = yield* registry.issue({
      threadId: ThreadId.make("denied-mcp-fixture"),
      providerInstanceId: ProviderInstanceId.make("fixture"),
      previewEnabled: false,
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    const middleware = yield* makeMcpAuthMiddleware.pipe(
      Effect.provideService(McpSessionRegistry.McpSessionRegistry, registry),
    );
    const operation = requireMcpCapability("preview").pipe(
      Effect.andThen(
        Effect.sync(() => {
          protectedEffects++;
          return HttpServerResponse.empty({ status: 200 });
        }),
      ),
      Effect.catchTag("PreviewAutomationUnavailableError", (error) =>
        Effect.sync(() => {
          deniedCapability = error.capability;
          return HttpServerResponse.empty({ status: 403 });
        }),
      ),
    );
    timestamp = 1090;
    const request = HttpServerRequest.fromWeb(
      new Request("http://mcp-fixture.invalid/mcp", {
        method: "POST",
        headers: {
          authorization: issued.config.authorizationHeader,
          "content-type": "application/json",
        },
        body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"preview_snapshot"}}',
      }),
    );
    const response = yield* middleware(operation).pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    );
    expect(response.status).toBe(403);
    expect(deniedCapability).toBe("preview");
    expect(protectedEffects).toBe(0);
    // The refused request is within the original window; only the later probe crosses it.
    // It must not extend the grant by refreshing lastAliveAt during authentication.
    timestamp = 1101;
    expect(yield* registry.resolve(token)).toBeUndefined();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([false, true])(
  "only a successful protocol reply renews liveness (accepted=%s)",
  (accepted) =>
    Effect.gen(function* () {
      let timestamp = 1000;
      const registry = yield* McpSessionRegistry.__testing
        .make({ now: () => timestamp, livenessWindowMs: 100 })
        .pipe(
          Effect.provideService(
            HttpServer.HttpServer,
            HttpServer.HttpServer.of({
              address: { _tag: "TcpAddress", hostname: "127.0.0.1", port: 43123 },
              serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
            }),
          ),
          Effect.provideService(
            ServerEnvironment.ServerEnvironment,
            ServerEnvironment.ServerEnvironment.of({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("protocol-fixture")),
              getDescriptor: Effect.die("unused"),
            }),
          ),
        );
      const issued = yield* registry.issue({
        threadId: ThreadId.make("protocol"),
        providerInstanceId: ProviderInstanceId.make("fixture"),
      });
      const middleware = yield* makeMcpAuthMiddleware.pipe(
        Effect.provideService(McpSessionRegistry.McpSessionRegistry, registry),
      );
      timestamp = 1090;
      const response = yield* middleware(
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            accepted
              ? { jsonrpc: "2.0", id: 1, result: {} }
              : { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Fixture refusal" } },
          ),
        ),
      ).pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("http://mcp-fixture.invalid/mcp", {
              method: "POST",
              headers: {
                authorization: issued.config.authorizationHeader,
                "content-type": "application/json",
              },
              body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
            }),
          ),
        ),
      );
      expect(response.status).toBe(200);
      timestamp = 1101;
      expect(
        (yield* registry.resolve(issued.config.authorizationHeader.replace(/^Bearer\s+/, ""))) !==
          undefined,
      ).toBe(accepted);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([false, true])(
  "renews only an admitted HTTP-200 MCP tool result (preview=%s)",
  (allowed) =>
    Effect.scoped(
      Effect.gen(function* () {
        let timestamp = 1000;
        let protectedEffects = 0;
        let toolFailed = false;
        const registry = yield* McpSessionRegistry.__testing
          .make({ now: () => timestamp, livenessWindowMs: 100 })
          .pipe(
            Effect.provideService(
              HttpServer.HttpServer,
              HttpServer.HttpServer.of({
                address: { _tag: "TcpAddress", hostname: "127.0.0.1", port: 43123 },
                serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
              }),
            ),
            Effect.provideService(
              ServerEnvironment.ServerEnvironment,
              ServerEnvironment.ServerEnvironment.of({
                getEnvironmentId: Effect.succeed(EnvironmentId.make("mcp-renew-fixture")),
                getDescriptor: Effect.die("unused"),
              }),
            ),
          );
        const issued = yield* registry.issue({
          threadId: ThreadId.make("renew-fixture"),
          providerInstanceId: ProviderInstanceId.make("fixture"),
          previewEnabled: allowed,
        });
        const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
        const server = yield* McpServer.McpServer;
        yield* strictMcpRegistry(server).addTool({
          tool: new McpSchema.Tool({ name: "preview_probe", inputSchema: { type: "object" } }),
          annotations: Context.empty(),
          handle: () =>
            Effect.withFiber((fiber) =>
              requireMcpCapability("preview").pipe(
                Effect.provideService(
                  McpInvocationContext,
                  Context.getUnsafe(fiber.context, McpInvocationContext),
                ),
                Effect.andThen(
                  Effect.sync(() => {
                    protectedEffects++;
                    return new McpSchema.CallToolResult({ content: [] });
                  }),
                ),
                Effect.catchTag("PreviewAutomationUnavailableError", () =>
                  Effect.succeed(new McpSchema.CallToolResult({ isError: true, content: [] })),
                ),
              ),
            ),
        });
        const middleware = yield* makeMcpAuthMiddleware.pipe(
          Effect.provideService(McpSessionRegistry.McpSessionRegistry, registry),
        );
        const client = McpSchema.McpServerClient.of({
          clientId: 1,
          protocolVersion: "2025-06-18",
          initializePayload: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "liveness-fixture", version: "1" },
          },
          getClient: Effect.die("unused"),
        });
        timestamp = 1090;
        const response = yield* middleware(
          server.callTool({ name: "preview_probe", arguments: {} }).pipe(
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.orDie,
            Effect.map((result) => {
              toolFailed = result.isError === true;
              return HttpServerResponse.jsonUnsafe({ jsonrpc: "2.0", id: 1, result });
            }),
          ),
        ).pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("http://mcp-fixture.invalid/mcp", {
                method: "POST",
                headers: {
                  authorization: issued.config.authorizationHeader,
                  "content-type": "application/json",
                },
                body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"preview_probe","arguments":{}}}',
              }),
            ),
          ),
        );
        expect(response.status).toBe(200);
        expect(toolFailed).toBe(!allowed);
        expect(protectedEffects).toBe(allowed ? 1 : 0);
        timestamp = 1101;
        expect((yield* registry.resolve(token)) !== undefined).toBe(allowed);
        timestamp = 1191;
        expect(yield* registry.resolve(token)).toBeUndefined();
      }).pipe(Effect.provide(McpServer.McpServer.layer), Effect.provide(NodeServices.layer)),
    ),
);
