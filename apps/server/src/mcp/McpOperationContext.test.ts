import { ServerSettingsService } from "../serverSettings.ts";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import { McpProtocol, McpSchema, McpServer } from "effect/unstable/ai";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  HttpBody,
  HttpClient,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/unstable/http";
import { McpInvocationContext, type McpInvocationScope } from "./McpInvocationContext.ts";
import { makeMcpAuthMiddleware } from "./McpHttpServer.ts";
import { McpSessionRegistry } from "./McpSessionRegistry.ts";
import { McpOperationContext, resolveMcpOperationContext } from "./McpOperationContext.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
  providerInstanceId: ProviderInstanceId.make("provider"),
  providerSessionId: "provider-session",
  capabilities: new Set(),
  issuedAt: 1,
};
const body =
  '{"jsonrpc":"2.0","id":"request-1","method":"tools/call","params":{"name":"send","arguments":{"text":"hello"}}}';
const request = (payload = body, session: string | null = "transport-session", method = "POST") =>
  HttpServerRequest.fromWeb(
    new Request("http://localhost/mcp", {
      method,
      headers:
        session === null ? {} : { "mcp-session-id": session, "content-type": "application/json" },
      ...(method === "POST" ? { body: payload } : {}),
    }),
  );
const layer = it.layer(NodeServices.layer);
layer("McpOperationContext", (it) => {
  it.effect("reads the cached installed HTTP body twice and preserves native decoding", () =>
    Effect.gen(function* () {
      const incoming = request();
      const operation = yield* resolveMcpOperationContext(incoming, scope);
      assert.equal(operation?.toolName, "send");
      assert.match(operation?.operationId ?? "", /^mcp-operation-v1-[0-9a-f]{64}$/);
      assert.equal(yield* incoming.text, body);
      const decoded = yield* incoming.json;
      assert.equal(Reflect.get(decoded as object, "method"), "tools/call");
      assert.deepEqual(yield* resolveMcpOperationContext(incoming, scope), operation);
    }),
  );
  it.effect(
    "stable retries ignore argument serialization while typed IDs and tool names separate",
    () =>
      Effect.gen(function* () {
        const baseline = yield* resolveMcpOperationContext(request(), scope);
        const reordered =
          '{"params":{"arguments":{"text":"hello"},"name":"send"},"method":"tools/call","id":"request-1","jsonrpc":"2.0"}';
        assert.deepEqual(yield* resolveMcpOperationContext(request(reordered), scope), baseline);
        const stringId = yield* resolveMcpOperationContext(
          request(body.replace('"request-1"', '"1"')),
          scope,
        );
        const numericId = yield* resolveMcpOperationContext(
          request(body.replace('"request-1"', "1")),
          scope,
        );
        assert.notEqual(stringId?.operationId, numericId?.operationId);
        assert.notEqual(
          (yield* resolveMcpOperationContext(request(body.replace('"send"', '"assign"')), scope))
            ?.operationId,
          baseline?.operationId,
        );
      }),
  );
  it.effect("binds every trusted principal namespace and transport session", () =>
    Effect.gen(function* () {
      const baseline = (yield* resolveMcpOperationContext(request(), scope))?.operationId;
      const namespaces: ReadonlyArray<McpInvocationScope> = [
        { ...scope, environmentId: EnvironmentId.make("other") },
        { ...scope, threadId: ThreadId.make("other") },
        { ...scope, providerSessionId: "other" },
        { ...scope, providerInstanceId: ProviderInstanceId.make("other") },
      ];
      for (const changed of namespaces)
        assert.notEqual(
          (yield* resolveMcpOperationContext(request(), changed))?.operationId,
          baseline,
        );
      assert.notEqual(
        (yield* resolveMcpOperationContext(request(body, "another-session"), scope))?.operationId,
        baseline,
      );
      assert.equal(
        (yield* resolveMcpOperationContext(request(), { ...scope, issuedAt: 99 }))?.operationId,
        baseline,
      );
    }),
  );
  it.effect("denies missing, malformed, batch, notification and invalid ID metadata", () =>
    Effect.gen(function* () {
      const denied = [
        request(body, null),
        request(body, "   "),
        request(body, "transport-session", "GET"),
        request("{"),
        request("null"),
        request(`[${body}]`),
        request(body.replace('"id":"request-1",', "")),
        request(body.replace('"request-1"', "null")),
        request(body.replace('"request-1"', "true")),
        request(body.replace('"request-1"', "1.5")),
        request(body.replace('"request-1"', "1e999")),
        request(body.replace('"2.0"', '"1.0"')),
        request(body.replace('"tools/call"', '"tools/list"')),
        request(body.replace('"send"', "42")),
      ];
      for (const incoming of denied)
        assert.equal(yield* resolveMcpOperationContext(incoming, scope), undefined);
      const malformed = request("{");
      assert.equal(yield* resolveMcpOperationContext(malformed, scope), undefined);
      assert.equal((yield* Effect.result(malformed.json))._tag, "Failure");
      assert.equal(yield* malformed.text, "{");
    }),
  );
  it.effect(
    "middleware retains authenticated principal and provides only valid operation metadata",
    () =>
      Effect.gen(function* () {
        const registry = {
          issue: () => Effect.die("unused"),
          resolve: () => Effect.succeed(scope),
          touch: () => Effect.void,
          renewAuthorized: () => Effect.void,
          revokeProviderSession: () => Effect.void,
          revokeThread: () => Effect.void,
          revokeAll: Effect.void,
          resolveDevOpen: () => Effect.succeed(undefined),
        };
        const middleware = yield* makeMcpAuthMiddleware.pipe(
          Effect.provideService(McpSessionRegistry, registry),
        );
        for (const payload of [body, "{"]) {
          const currentRequest = request(payload);
          const response = yield* middleware(
            Effect.gen(function* () {
              assert.deepEqual(yield* McpInvocationContext, scope);
              const operation = yield* Effect.serviceOption(McpOperationContext);
              assert.equal(Option.isSome(operation), payload === body);
              // The normal transport still receives the body and its parse failure.
              assert.equal(yield* currentRequest.text.pipe(Effect.orDie), payload);
              if (payload === "{")
                assert.equal((yield* Effect.result(currentRequest.json))._tag, "Failure");
              return HttpServerResponse.empty({ status: payload === body ? 200 : 400 });
            }),
          ).pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, currentRequest));
          assert.equal(response.status, payload === body ? 202 : 400);
        }
      }),
  );
});

it.effect("actual HTTP MCP tool execution receives authenticated per-call operation context", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen: Array<{ operationId: string; threadId: string }> = [];
      const registry = {
        issue: () => Effect.die("unused"),
        resolve: (token: string) => Effect.succeed(token === "test-bearer" ? scope : undefined),
        touch: () => Effect.void,
        renewAuthorized: () => Effect.void,
        revokeProviderSession: () => Effect.void,
        revokeThread: () => Effect.void,
        revokeAll: Effect.void,
        resolveDevOpen: () => Effect.succeed(undefined),
      };
      const auth = HttpRouter.middleware<{ provides: McpInvocationContext }>()(
        makeMcpAuthMiddleware,
      ).layer.pipe(Layer.provide(Layer.succeed(McpSessionRegistry, registry)));
      const transport = McpServer.layerHttp({
        name: "Operation-context transport test",
        version: "1.0.0",
        path: "/mcp",
        protocols: [McpProtocol.v2025_06_18],
      }).pipe(Layer.provide(auth));
      const registration = Layer.effectDiscard(
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          yield* server.addTool({
            tool: new McpSchema.Tool({
              name: "send",
              description: "Test operation context propagation only.",
              inputSchema: { type: "object" },
            }),
            annotations: Context.empty(),
            handle: () =>
              Effect.withFiber((fiber) =>
                Effect.sync(() => {
                  const invocation = Context.getUnsafe(fiber.context, McpInvocationContext);
                  const operation = Context.getOption(fiber.context, McpOperationContext);
                  assert.isTrue(Option.isSome(operation));
                  if (Option.isNone(operation))
                    return new McpSchema.CallToolResult({ content: [] });
                  assert.equal(operation.value.toolName, "send");
                  const value = {
                    operationId: operation.value.operationId,
                    threadId: invocation.threadId,
                  };
                  seen.push(value);
                  return new McpSchema.CallToolResult({
                    content: [{ type: "text", text: encodeJson(value) }],
                  });
                }),
              ),
          });
        }),
      ).pipe(Layer.provideMerge(transport));
      yield* HttpRouter.serve(registration, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const client = yield* HttpClient.HttpClient;
      const post = (payload: unknown, sessionId?: string, bearer = "test-bearer") =>
        client.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${bearer}`,
            ...(sessionId
              ? { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-06-18" }
              : {}),
          },
          body: HttpBody.text(encodeJson(payload), "application/json"),
        });
      const initialized = yield* post({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      });
      assert.equal(initialized.status, 200);
      const sessionId = initialized.headers["mcp-session-id"];
      assert.isTrue(typeof sessionId === "string" && sessionId.length > 0);
      yield* initialized.text;
      yield* post({ jsonrpc: "2.0", method: "notifications/initialized" }, sessionId!);
      const call = (id: string | number, args: object) => ({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name: "send",
          arguments: args,
        },
      });
      for (const args of [
        { text: "first" },
        { actor: "forged", operationId: "forged", text: "changed" },
      ]) {
        const response = yield* post(call("one", args), sessionId!);
        const responseText = yield* response.text;
        assert.equal(response.status, 200, responseText);
        assert.include(responseText, "mcp-operation-v1-");
      }
      const different = yield* post(call(1, {}), sessionId!);
      assert.equal(different.status, 200);
      yield* different.text;
      assert.equal(seen.length, 3);
      assert.equal(seen[0]!.threadId, scope.threadId);
      assert.deepEqual(seen[0], seen[1]);
      assert.notEqual(seen[0]!.operationId, seen[2]!.operationId);
      const denied = yield* post(call("four", {}), sessionId!, "foreign-bearer");
      assert.equal(denied.status, 401);
      yield* denied.text;
      assert.equal(seen.length, 3);
      const terminated = yield* client.del("/mcp", {
        headers: {
          authorization: "Bearer test-bearer",
          "mcp-session-id": sessionId!,
          "mcp-protocol-version": "2025-06-18",
        },
      });
      assert.equal(terminated.status, 204);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect(
  "browser off removes preview capability on a live credential without losing Board identity",
  () =>
    Effect.gen(function* () {
      const registry = {
        issue: () => Effect.die("unused"),
        resolve: () => Effect.succeed({ ...scope, capabilities: new Set(["preview"] as const) }),
        resolveDevOpen: () => Effect.succeed(undefined),
        touch: () => Effect.void,
        renewAuthorized: () => Effect.void,
        revokeProviderSession: () => Effect.void,
        revokeThread: () => Effect.void,
        revokeAll: Effect.void,
      };
      const middleware = yield* makeMcpAuthMiddleware.pipe(
        Effect.provideService(McpSessionRegistry, registry),
        Effect.provideService(ServerSettingsService, {
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            enableAgentBrowserAccess: false,
          }),
        } as unknown as ServerSettingsService["Service"]),
      );
      yield* middleware(
        Effect.gen(function* () {
          const principal = yield* McpInvocationContext;
          assert.strictEqual(principal.threadId, scope.threadId);
          assert.strictEqual(principal.capabilities.has("preview"), false);
          return HttpServerResponse.empty({ status: 200 });
        }),
      ).pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request(body)));
    }).pipe(Effect.provide(NodeServices.layer)),
);
