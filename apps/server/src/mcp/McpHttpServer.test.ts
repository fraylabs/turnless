import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, PreviewTabId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpProviderSession from "./McpProviderSession.ts";
import { getMcpToolListHash } from "./McpToolList.ts";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpProtocol, McpSchema, McpServer } from "effect/unstable/ai";
import { HttpBody, HttpClient, HttpRouter, HttpServerResponse } from "effect/unstable/http";

import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import { writeOwnerHold } from "../agentBrowser/ownerBrowserHold.ts";
import { layerTest, ServerConfig } from "../config.ts";
import { strictMcpRegistry } from "./StrictMcpInput.ts";
import {
  forgetConversationKinds,
  rememberConversationKind,
} from "../board/ConversationKind.ts";

vi.mock("../coordination/BoatAvailability.ts", async (original) => ({
  ...(await original<typeof import("../coordination/BoatAvailability.ts")>()),
  advertisedBoatAccount: async () => false,
}));

const environmentId = EnvironmentId.make("environment-mcp-test");
const threadId = ThreadId.make("thread-mcp-test");
const tabId = PreviewTabId.make("tab-mcp-test");
const alternateTabId = PreviewTabId.make("tab-mcp-alternate");
const encodeJsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const invocation = {
  environmentId,
  threadId,
  providerSessionId: "provider-session-mcp-test",
  providerInstanceId: ProviderInstanceId.make("codex"),
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});
const TestLayer = McpHttpServer.PreviewToolkitRegistrationLive.pipe(
  Layer.provideMerge(McpServer.McpServer.layer),
  Layer.provideMerge(PreviewAutomationBroker.layer.pipe(Layer.provide(NodeServices.layer))),
  Layer.provideMerge(
    layerTest(import.meta.dirname, { prefix: "mcp-preview-" }).pipe(Layer.provide(NodeServices.layer)),
  ),
);

it("#187 filters service tools independently while keeping the connected catalogue", () => {
  const general = ["turnless", "desktop_apps", "preview_open", "browser_open"];
  const vault = ["computer_chrome_secret_create", "computer_chrome_window_open", "browser_password_save"];
  const remote = ["computer_start", "computer_click"];
  const privateRemote = ["computer_secret_create", "computer_secret_submit"];
  const tools = [...general, ...vault, ...remote, ...privateRemote].map((name) => ({ name }));
  const list = (vaultAvailable: boolean, remoteAvailable: boolean) =>
    McpHttpServer.toolsForServiceAvailability(tools, { vaultAvailable, remoteAvailable });
  expect(list(false, false).map(({ name }) => name)).toEqual(general);
  expect(list(false, true).map(({ name }) => name)).toEqual([...general, ...remote]);
  expect(list(true, false).map(({ name }) => name)).toEqual([...general, ...vault]);
  expect(list(true, true)).toBe(tools);
});

it("normalizes empty successful notification responses to accepted", () => {
  const notificationResponse = McpHttpServer.normalizeMcpHttpResponse(
    HttpServerResponse.text("", { status: 200, contentType: "application/json" }),
  );
  expect(notificationResponse.status).toBe(202);

  const resultResponse = McpHttpServer.normalizeMcpHttpResponse(
    HttpServerResponse.jsonUnsafe({ jsonrpc: "2.0", id: 1, result: {} }),
  );
  expect(resultResponse.status).toBe(200);
});

it.effect.each([{}, { includeImage: false }])(
  "returns bounded structural preview snapshot failures %#",
  (input) =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
        const events = yield* broker.connect({
          clientId: "mcp-failure-client",
          environmentId,
        });
        yield* Stream.runForEach(events, (event) =>
          event.type === "connected"
            ? Effect.void
            : broker.respond({
                clientId: "mcp-failure-client",
                connectionId: event.connectionId,
                requestId: event.request.requestId,
                ok: false,
                error: {
                  _tag: "PreviewAutomationExecutionError",
                  message: "sensitive renderer failure",
                  detail: { consoleOutput: "sensitive browser output" },
                },
              }),
        ).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;

        const snapshot = yield* server
          .callTool({ name: "preview_snapshot", arguments: input })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

        expect(snapshot.isError).toBe(true);
        expect(snapshot.content).toEqual([{ type: "text", text: "Preview snapshot failed." }]);
        expect(snapshot.structuredContent).toEqual({
          error: {
            _tag: "PreviewAutomationExecutionError",
            operation: "snapshot",
            failureCount: 1,
          },
        });
      }),
    ).pipe(Effect.provide(TestLayer)),
);

it.effect.each([
  { mode: "default", input: {}, images: true },
  { mode: "explicit image", input: { includeImage: true }, images: true },
  { mode: "text only", input: { includeImage: false }, images: false },
])("returns fresh $mode snapshots on repeated MCP calls", ({ input, images }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const connected = yield* Deferred.make<void>();
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
      const page = {
        url: "http://example.test/",
        loading: false,
        visibleText: "Save your changes",
        interactiveElements: [
          {
            tag: "button",
            role: "button",
            name: "Save",
            selector: "#save",
            x: 0,
            y: 0,
            width: 20,
            height: 10,
          },
        ],
        accessibilityTree: { role: "document", name: "Example" },
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
      };
      const screenshot = { mimeType: "image/png", width: 1, height: 1 };
      let requests = 0;
      const events = yield* broker.connect({ clientId: "mcp-image-option-client", environmentId });
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Deferred.succeed(connected, undefined);
        requests += 1;
        expect(event.request).toMatchObject({
          operation: "snapshot",
          tabId: alternateTabId,
          threadId,
        });
        expect(event.request.input).toEqual({});
        return broker.respond({
          clientId: "mcp-image-option-client",
          connectionId: event.connectionId,
          requestId: event.request.requestId,
          ok: true,
          result: {
            ...page,
            title: `Snapshot ${requests}`,
            screenshot: { ...screenshot, data: png },
          },
        });
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);

      for (const call of [1, 2, 3, 4, 5, 6]) {
        const snapshot = yield* server
          .callTool({
            name: "preview_snapshot",
            arguments: { ...input, tabId: alternateTabId },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        const metadata = { ...page, title: `Snapshot ${call}`, screenshot };
        expect(snapshot.isError).toBe(false);
        expect(snapshot.structuredContent).toEqual(metadata);
        expect(snapshot.content).toEqual([
          { type: "text", text: encodeJsonText(snapshot.structuredContent) },
          ...(images
            ? [
                {
                  type: "image",
                  mimeType: "image/png",
                  data: new Uint8Array(Buffer.from(png, "base64")),
                },
              ]
            : []),
        ]);
      }

      // Output selection belongs to this call, not the MCP session's history.
      const nextDefault = yield* server
        .callTool({
          name: "preview_snapshot",
          arguments: { tabId: alternateTabId },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(nextDefault.content.map((content) => content.type)).toEqual(["text", "image"]);
      expect(nextDefault.structuredContent).toEqual({ ...page, title: "Snapshot 7", screenshot });
      expect(requests).toBe(7);
    }),
  ).pipe(Effect.provide(TestLayer)),
);

it.effect("rejects non-boolean snapshot image options before selecting a browser host", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    for (const includeImage of ["false", 0, null]) {
      const result = yield* server
        .callTool({
          name: "preview_snapshot",
          arguments: { includeImage },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: "Preview snapshot failed." }]);
      expect(result.structuredContent).toEqual({
        error: { _tag: "AiError", operation: "snapshot", failureCount: 1 },
      });
    }
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("terminates HTTP MCP sessions with DELETE", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const serverLayer = McpServer.layerHttp({
        name: "MCP termination test",
        version: "1.0.0",
        path: "/mcp",
        protocols: [McpProtocol.v2025_06_18],
      });
      yield* HttpRouter.serve(serverLayer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.build);
      const httpClient = yield* HttpClient.HttpClient;

      const initializeResponse = yield* httpClient.post("/mcp", {
        headers: { accept: "application/json, text/event-stream" },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"mcp-test","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      const sessionId = initializeResponse.headers["mcp-session-id"];
      expect(initializeResponse.status).toBe(200);
      expect(sessionId).not.toBeNull();

      const missingSessionResponse = yield* httpClient.del("/mcp");
      expect(missingSessionResponse.status).toBe(400);

      const unknownSessionResponse = yield* httpClient.del("/mcp", {
        headers: { "mcp-session-id": "unknown-session" },
      });
      expect(unknownSessionResponse.status).toBe(404);

      const terminateResponse = yield* httpClient.del("/mcp", {
        headers: { "mcp-session-id": sessionId! },
      });
      expect(terminateResponse.status).toBe(204);

      const reusedSessionResponse = yield* httpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId!,
        },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":2,"method":"ping","params":{}}`,
          "application/json",
        ),
      });
      expect(reusedSessionResponse.status).toBe(404);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("registers annotated tools and preserves authenticated request context", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const routedRequests: Array<{
        readonly operation: string;
        readonly tabId?: string | undefined;
      }> = [];
      const events = yield* broker.connect({
        clientId: "mcp-test-client",
        environmentId,
      });
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Effect.void;
        routedRequests.push(event.request);
        return broker.respond({
          clientId: "mcp-test-client",
          connectionId: event.connectionId,
          requestId: event.request.requestId,
          ok: true,
          result:
            event.request.operation === "snapshot"
              ? {
                  url: "http://example.test/",
                  title: "Example",
                  loading: false,
                  visibleText: "Example",
                  interactiveElements: [],
                  accessibilityTree: {},
                  consoleEntries: [],
                  networkEntries: [],
                  actionTimeline: [],
                  screenshot: {
                    mimeType: "image/png",
                    data: Buffer.from("png").toString("base64"),
                    width: 10,
                    height: 5,
                  },
                }
              : event.request.operation === "press"
                ? undefined
                : {
                    available: true,
                    visible: true,
                    tabId,
                    url: "http://example.test/",
                    title: "Example",
                    loading: false,
                  },
        });
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const statusTool = server.tools.find(({ tool }) => tool.name === "preview_status");
      expect(statusTool?.tool.annotations?.readOnlyHint).toBe(true);
      expect(statusTool?.tool.annotations?.idempotentHint).toBe(true);
      expect(statusTool?.tool.annotations?.destructiveHint).toBe(false);

      const snapshotTool = server.tools.find(({ tool }) => tool.name === "preview_snapshot");
      expect(snapshotTool?.tool.annotations?.readOnlyHint).toBe(true);
      expect(snapshotTool?.tool.annotations?.idempotentHint).toBe(true);
      expect(snapshotTool?.tool.annotations?.openWorldHint).toBe(true);

      const clickTool = server.tools.find(({ tool }) => tool.name === "preview_click");
      expect(clickTool?.tool.annotations?.readOnlyHint).toBe(false);
      expect(clickTool?.tool.annotations?.destructiveHint).toBe(true);
      expect(clickTool?.tool.annotations?.openWorldHint).toBe(true);
      expect(clickTool?.tool.outputSchema).toEqual({
        type: "object",
        additionalProperties: false,
        description: "The preview action completed successfully.",
      });

      const navigateTool = server.tools.find(({ tool }) => tool.name === "preview_navigate");
      expect(navigateTool?.tool.annotations?.destructiveHint).toBe(false);
      expect(navigateTool?.tool.annotations?.openWorldHint).toBe(true);

      const status = yield* server
        .callTool({ name: "preview_status", arguments: {} })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(status.isError).toBe(false);
      expect(status.structuredContent).toMatchObject({
        available: true,
        tabId,
      });

      const excess = yield* server
        .callTool({ name: "preview_status", arguments: { unexpected: true } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.flip,
        );
      expect(excess._tag).toBe("InvalidParams");

      const malformed = yield* server
        .callTool({ name: "preview_click", arguments: { selector: "" } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.flip,
        );
      expect(malformed._tag).toBe("InvalidParams");

      const snapshot = yield* server
        .callTool({ name: "preview_snapshot", arguments: { tabId: alternateTabId } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(snapshot.isError).toBe(false);
      expect(snapshot.content.some((content) => content.type === "image")).toBe(true);
      expect(snapshot.structuredContent).toMatchObject({
        screenshot: { mimeType: "image/png", width: 10, height: 5 },
      });
      expect(routedRequests.find(({ operation }) => operation === "snapshot")?.tabId).toBe(
        alternateTabId,
      );

      const actionRequests = [
        { name: "preview_click", arguments: { x: 10, y: 10 } },
        { name: "preview_type", arguments: { text: "Hello" } },
        { name: "preview_press", arguments: { key: "Enter" } },
        { name: "preview_scroll", arguments: { deltaY: 100 } },
        { name: "preview_wait_for", arguments: { text: "Example" } },
      ];
      for (const request of actionRequests) {
        const result = yield* server
          .callTool(request)
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        expect(result.isError).toBe(false);
        expect(result.structuredContent).toEqual({});
        expect(result.content).toEqual([{ type: "text", text: "{}" }]);
      }
    }),
  ).pipe(Effect.provide(TestLayer)),
);

it.live("notifies changed schemas on HTTP reconnect until tools/list acknowledges them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      McpProviderSession.setMcpProviderSession({
        ...invocation,
        endpoint: "http://example.test/mcp",
        authorizationHeader: "Bearer test",
        toolListHash: "old-schema",
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => McpProviderSession.clearMcpProviderSession(threadId)),
      );
      const registry = McpSessionRegistry.McpSessionRegistry.of({
        issue: () => Effect.die("unused"),
        resolve: () => Effect.succeed(invocation),
        resolveDevOpen: () => Effect.succeed(undefined),
        touch: () => Effect.void,
        renewAuthorized: () => Effect.void,
        revokeProviderSession: () => Effect.void,
        revokeThread: () => Effect.void,
        revokeAll: Effect.void,
      });
      const transport = McpServer.layerHttp({
        name: "Refresh test",
        version: "1",
        path: "/mcp",
        protocols: [McpProtocol.v2025_06_18],
      }).pipe(
        Layer.provide(McpHttpServer.__testing.authLive),
        Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry)),
      );
      const serverLayer = McpHttpServer.__testing.refreshLive.pipe(
        Layer.provideMerge(McpHttpServer.PreviewToolkitRegistrationLive),
        Layer.provideMerge(transport),
        Layer.provide(PreviewAutomationBroker.layer.pipe(Layer.provide(NodeServices.layer))),
      );
      const context = yield* HttpRouter.serve(serverLayer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.build);
      const server = Context.get(context, McpServer.McpServer);
      const http = yield* HttpClient.HttpClient;
      const headers = {
        authorization: "Bearer test",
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
            encodeJsonText({ jsonrpc: "2.0", id: 1, method, params }),
            "application/json",
          ),
        });
      const initialized = yield* post("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      });
      const sessionId = initialized.headers["mcp-session-id"]!;
      expect(sessionId).toBeDefined();
      expect(yield* initialized.text).toContain('"listChanged":true');
      expect(McpProviderSession.readMcpToolListServedAt(invocation.providerSessionId)).toBe(
        undefined,
      );
      const listed = yield* post("tools/list", {}, sessionId);
      const listText = yield* listed.text;
      expect(listText).toContain("preview_status");
      // Readiness reports whether the provider's client ever reached the server.
      expect(McpProviderSession.readMcpToolListServedAt(invocation.providerSessionId)).toBeTypeOf(
        "number",
      );
      const servedHash = McpProviderSession.readMcpProviderSession(threadId)?.toolListHash;
      expect(servedHash).toBe(getMcpToolListHash());
      const getChunk = () =>
        Effect.scoped(
          Effect.gen(function* () {
            const response = yield* http.get("/mcp", {
              headers: { ...headers, "mcp-session-id": sessionId },
            });
            expect(response.status).toBe(200);
            const chunks = yield* response.stream.pipe(Stream.take(1), Stream.runCollect);
            return new TextDecoder().decode(chunks[0]);
          }),
        );
      expect(yield* getChunk()).toContain(": keepalive");
      yield* server.addTool({
        tool: new McpSchema.Tool({ name: "refresh_probe", inputSchema: { type: "object" } }),
        annotations: Context.empty(),
        handle: () =>
          Effect.succeed(new McpSchema.CallToolResult({ content: [{ type: "text", text: "ok" }] })),
      });
      expect(yield* getChunk()).toContain("notifications/tools/list_changed");
      expect(McpProviderSession.readMcpProviderSession(threadId)?.toolListHash).toBe(servedHash);
      expect(yield* getChunk()).toContain("notifications/tools/list_changed");
      yield* (yield* post("tools/list", {}, sessionId)).text;
      expect(McpProviderSession.readMcpProviderSession(threadId)?.toolListHash).toBe(
        getMcpToolListHash(),
      );
      expect(McpProviderSession.readMcpProviderSession(threadId)?.toolListHash).not.toBe(
        servedHash,
      );
      expect(yield* getChunk()).toContain(": keepalive");
      const invalid = yield* http.get("/mcp", {
        headers: { ...headers, "mcp-session-id": "unknown" },
      });
      expect(invalid.status).toBe(404);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);

it("lists Board tools while hiding preview tools from a browser-disabled scope", () => {
  const tools = [{ name: "turnless" }, { name: "preview_open" }, { name: "preview_snapshot" }];
  expect(McpHttpServer.toolsForMcpScope(tools, { ...invocation, capabilities: new Set() })).toEqual(
    [{ name: "turnless" }],
  );
  expect(McpHttpServer.toolsForMcpScope(tools, invocation)).toEqual(tools);
});

it("offers a new chat only public page tools, never the Board, vault or desktop", () => {
  const tools = [
    { name: "turnless" },
    { name: "thread_list" },
    { name: "browser_open" },
    { name: "computer_click" },
    { name: "preview_open" },
  ];
  expect(McpHttpServer.toolsForNewChat(tools, invocation)).toEqual([{ name: "preview_open" }]);
  expect(
    McpHttpServer.toolsForNewChat(tools, { ...invocation, capabilities: new Set() }),
  ).toEqual([]);
  expect(McpHttpServer.newChatMayCall("preview_open", {}, invocation)).toBe(true);
  expect(McpHttpServer.newChatMayCall("turnless", { request: { command: "task.list" } }, invocation)).toBe(false);
  // The switch: a chat can't start an agent.
  expect(
    McpHttpServer.newChatMayCall("turnless", { request: { command: "agent.run" } }, invocation),
  ).toBe(false);
  expect(McpHttpServer.newChatMayCall("browser_open", {}, invocation)).toBe(false);
});

it.live("serves a new chat only its tools, and refuses its company tool calls", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const chatThreadId = ThreadId.make("thread-new-chat");
      const chatInvocation = {
        ...invocation,
        threadId: chatThreadId,
        providerSessionId: "provider-session-new-chat",
      };
      forgetConversationKinds();
      rememberConversationKind(chatThreadId, { kind: "chat", legacy: false });
      yield* Effect.addFinalizer(() => Effect.sync(forgetConversationKinds));
      const registry = McpSessionRegistry.McpSessionRegistry.of({
        issue: () => Effect.die("unused"),
        resolve: () => Effect.succeed(chatInvocation),
        resolveDevOpen: () => Effect.succeed(undefined),
        touch: () => Effect.void,
        renewAuthorized: () => Effect.void,
        revokeProviderSession: () => Effect.void,
        revokeThread: () => Effect.void,
        revokeAll: Effect.void,
      });
      const transport = McpServer.layerHttp({
        name: "Chat test",
        version: "1",
        path: "/mcp",
        protocols: [McpProtocol.v2025_06_18],
      }).pipe(
        Layer.provide(McpHttpServer.__testing.authLive),
        Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry)),
      );
      const serverLayer = McpHttpServer.__testing.refreshLive.pipe(
        Layer.provideMerge(McpHttpServer.PreviewToolkitRegistrationLive),
        Layer.provideMerge(transport),
        Layer.provide(PreviewAutomationBroker.layer.pipe(Layer.provide(NodeServices.layer))),
      );
      const context = yield* HttpRouter.serve(serverLayer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.build);
      const server = Context.get(context, McpServer.McpServer);
      let boardCalls = 0;
      yield* server.addTool({
        tool: new McpSchema.Tool({ name: "turnless", inputSchema: { type: "object" } }),
        annotations: Context.empty(),
        handle: () =>
          Effect.sync(() => {
            boardCalls += 1;
            return new McpSchema.CallToolResult({ content: [{ type: "text", text: "board" }] });
          }),
      });
      const http = yield* HttpClient.HttpClient;
      const headers = {
        authorization: "Bearer test",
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
            encodeJsonText({ jsonrpc: "2.0", id: 1, method, params }),
            "application/json",
          ),
        });
      const initialized = yield* post("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      });
      const sessionId = initialized.headers["mcp-session-id"]!;
      yield* initialized.text;
      const listText = yield* (yield* post("tools/list", {}, sessionId)).text;
      expect(listText).toContain("preview_status");
      expect(listText).not.toContain('"turnless"');
      const called = yield* (yield* post(
        "tools/call",
        { name: "turnless", arguments: { request: { command: "task.list" } } },
        sessionId,
      )).text;
      expect(called).toContain("This is a chat");
      expect(called).toContain('"isError":true');
      expect(boardCalls).toBe(0);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);

it.effect("280 refuses a gated tool when ServerConfig is missing", () =>
  Effect.gen(function* () {
    const server = strictMcpRegistry(yield* McpServer.McpServer);
    const handle = vi.fn(() => Effect.succeed(new McpSchema.CallToolResult({ content: [] })));
    yield* server.addTool({
      tool: new McpSchema.Tool({ name: "desktop_read", inputSchema: { type: "object" } }),
      annotations: Context.empty(),
      handle,
    });

    const result = yield* server.callTool({ name: "desktop_read", arguments: {} }).pipe(
      Effect.provideService(McpSchema.McpServerClient, client),
    );

    expect(result).toMatchObject({
      isError: true,
      structuredContent: { code: "owner_browser_held" },
      content: [{ type: "text", text: expect.stringContaining("paused") }],
    });
    expect(handle).not.toHaveBeenCalled();
  }).pipe(Effect.provide(McpServer.McpServer.layer)),
);

it.live("280 refuses browser, computer, desktop and preview capture at the live MCP dispatch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const registry = McpSessionRegistry.McpSessionRegistry.of({
        issue: () => Effect.die("unused"),
        resolve: () => Effect.succeed(invocation),
        resolveDevOpen: () => Effect.succeed(undefined),
        touch: () => Effect.void,
        renewAuthorized: () => Effect.void,
        revokeProviderSession: () => Effect.void,
        revokeThread: () => Effect.void,
        revokeAll: Effect.void,
      });
      const transport = McpServer.layerHttp({
        name: "Owner hold test",
        version: "1",
        path: "/mcp",
        protocols: [McpProtocol.v2025_06_18],
      }).pipe(
        Layer.provide(McpHttpServer.__testing.authLive),
        Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry)),
      );
      const context = yield* HttpRouter.serve(transport, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.build,
        Effect.provideService(ServerConfig, { stateDir } as ServerConfig["Service"]),
      );
      const server = strictMcpRegistry(Context.get(context, McpServer.McpServer));
      const names = [
        "browser_screenshot",
        "computer_screenshot",
        "desktop_read",
        "desktop_act",
        "preview_snapshot",
        "preview_recording_start",
        "preview_recording_stop",
        "turnless",
      ];
      let toolCalls = 0;
      for (const name of names) {
        yield* server.addTool({
          tool: new McpSchema.Tool({ name, inputSchema: { type: "object" } }),
          annotations: Context.empty(),
          handle: () =>
            Effect.sync(() => {
              toolCalls++;
              return new McpSchema.CallToolResult({
                content: [{ type: "text", text: "fixture handled" }],
              });
            }),
        });
      }
      const http = yield* HttpClient.HttpClient;
      const post = (method: string, params: unknown, sessionId?: string) =>
        http.post("/mcp", {
          headers: {
            authorization: "Bearer fixture",
            accept: "application/json, text/event-stream",
            ...(sessionId
              ? { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-06-18" }
              : {}),
          },
          body: HttpBody.text(
            encodeJsonText({ jsonrpc: "2.0", id: 1, method, params }),
            "application/json",
          ),
        });
      const initialized = yield* post("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "fixture", version: "1" },
      });
      const session = initialized.headers["mcp-session-id"];
      expect(session).toBeDefined();
      yield* initialized.text;
      yield* Effect.sync(() =>
        writeOwnerHold(stateDir, {
          browserId: "fixture-company",
          executable: "/fixture/chrome",
          phase: "active",
          sites: [{ seat: threadId, site: "fixture-site", title: "Fixture", allow: [], urls: [] }],
        }),
      );
      for (const name of names) {
        const arguments_ = name === "turnless" ? { request: { command: "browser.list" } } : {};
        const response = yield* post("tools/call", { name, arguments: arguments_ }, session);
        const body = yield* response.text;
        expect(body).toContain("owner_browser_held");
        expect(body).toContain("Your page was reloaded");
      }
      expect(toolCalls).toBe(0);
      yield* Effect.sync(() => writeOwnerHold(stateDir));
      const resumed = yield* post(
        "tools/call",
        { name: "browser_screenshot", arguments: {} },
        session,
      );
      expect(yield* resumed.text).toContain("fixture handled");
      expect(toolCalls).toBe(1);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);
