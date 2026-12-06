import {
  DEV_OPEN_MCP_INCLUDED,
  INTERNAL_TOOLS_INCLUDED,
  type TurnlessServiceAvailability,
} from "@t3tools/contracts";
import {
  cachedServiceAvailability,
  readServiceAvailability,
} from "../coordination/VaultAvailability.ts";
import { browserDescriptionWithoutVault } from "./toolkits/board/agentBrowserTool.ts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { ServerSettingsService } from "../serverSettings.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { resolveProjectAgentBrowserAccess } from "@t3tools/shared/serverSettings";
import {
  SLIM_TURNLESS_INPUT_SCHEMA,
  turnlessRequestRefusal,
} from "./toolkits/board/turnlessRequest.ts";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import { ServerConfig } from "../config.ts";
import { hashMcpTools, setMcpToolListHashReader } from "./McpToolList.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";
import { McpProtocol, McpSchema, McpServer, Tool } from "effect/unstable/ai";
import {
  HttpEffect,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/unstable/http";

import packageJson from "../../package.json" with { type: "json" };
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { agentRunWorkflow } from "./agentRunSeats.ts";
import * as McpOperationContext from "./McpOperationContext.ts";
import { acknowledgeMcpToolList } from "./McpProviderSession.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { McpRequestAuthorization } from "./McpRequestAuthorization.ts";
import { CHAT_CAN_START_AGENT, isNewChat } from "../board/ConversationKind.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import { ProjectBoardToolkitHandlersLive } from "./toolkits/board/handlers.ts";
import { ProjectBoardToolkit } from "./toolkits/board/tools.ts";
import { ComputerUseToolkitHandlersLive } from "./toolkits/board/computerUseHandlers.ts";
import { ComputerUseTools, ComputerUseToolkit } from "./toolkits/board/computerUseTool.ts";
import { computerUseFailureText } from "./toolkits/board/computerUseTyping.ts";
import {
  computerChromePrivateInputFailure,
  computerUseCauseFailure,
  computerUseSafeGuardDetail,
  computerUseValidationDetail,
} from "./toolkits/board/computerUseErrors.ts";
import {
  PreviewSnapshotToolkitHandlersLive,
  PreviewStandardToolkitHandlersLive,
} from "./toolkits/preview/handlers.ts";
import {
  PreviewSnapshotTool,
  PreviewSnapshotToolkit,
  PreviewStandardToolkit,
} from "./toolkits/preview/tools.ts";
import { ThreadRelayToolkitHandlersLive } from "./toolkits/threads/handlers.ts";
import { ThreadRelayToolkit } from "./toolkits/threads/tools.ts";
import { agentBrowserConfigured } from "../agentBrowser/AgentBrowserManager.ts";
import { AgentBrowserTools, AgentBrowserToolkit } from "./toolkits/board/agentBrowserTool.ts";
import {
  AgentBrowserToolError,
  AgentBrowserToolkitHandlersLive,
} from "./toolkits/board/agentBrowserHandlers.ts";
import { agentDesktopSetup, stopDesktopHosts } from "../agentDesktop/agentDesktop.ts";
import { AgentDesktopTools, AgentDesktopToolkit } from "./toolkits/board/agentDesktopTool.ts";
import {
  AgentDesktopToolError,
  AgentDesktopToolkitHandlersLive,
  turnlessBugRefusal,
} from "./toolkits/board/agentDesktopHandlers.ts";
import { registerStrictToolkit, strictMcpRegistry } from "./StrictMcpInput.ts";

const unauthorized = HttpServerResponse.jsonUnsafe(
  {
    error: "invalid_mcp_credential",
    message: "A valid provider-scoped MCP bearer credential is required.",
  },
  {
    status: 401,
    headers: {
      "cache-control": "no-store",
      "www-authenticate": "Bearer",
    },
  },
);

type AuthenticatedHttpEffect = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  Types.unhandled,
  McpInvocationContext.McpInvocationContext
>;

type McpAuthMiddleware = (
  httpEffect: AuthenticatedHttpEffect,
) => Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  Types.unhandled,
  HttpServerRequest.HttpServerRequest
>;

export const normalizeMcpHttpResponse = (
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse => {
  const bodyIsEmpty =
    response.body._tag === "Empty" ||
    (response.body._tag === "Uint8Array" && response.body.contentLength === 0) ||
    (response.body._tag === "Raw" && response.body.contentLength === 0);
  return response.status === 200 && bodyIsEmpty
    ? HttpServerResponse.setStatus(response, 202)
    : response;
};

export const toolsForMcpScope = <T extends { readonly name: string }>(
  tools: ReadonlyArray<T>,
  scope: McpInvocationContext.McpInvocationScope,
): ReadonlyArray<T> =>
  scope.capabilities.has("preview") && agentRunWorkflow(scope.agentRunThreadId) === undefined
    ? tools
    : tools.filter((tool) => !tool.name.startsWith("preview_"));

const requiresVault = /^(computer_(chrome_|secret_)|browser_(secret_|key_capture|password_save$))/;

/** Keep registered handlers intact so a cached tool call still gets its existing checks. */
export function toolsForServiceAvailability<
  T extends { readonly name: string; readonly description?: string | undefined },
>(tools: ReadonlyArray<T>, availability: TurnlessServiceAvailability): ReadonlyArray<T> {
  const { vaultAvailable, remoteAvailable } = availability;
  if (vaultAvailable && remoteAvailable) return tools;
  return tools
    .filter(({ name }) =>
      (vaultAvailable || !requiresVault.test(name)) &&
      (remoteAvailable || !name.startsWith("computer_") || name.startsWith("computer_chrome_")),
    )
    .map((tool) => {
      if (vaultAvailable || tool.description === undefined) return tool;
      const description = browserDescriptionWithoutVault(tool.name, tool.description);
      return description === tool.description ? tool : { ...tool, description };
    });
}

const isAgentRunRequest = (args: unknown): boolean => {
  if (args === null || typeof args !== "object" || !("request" in args)) return false;
  const request = args.request;
  return (
    request !== null &&
    typeof request === "object" &&
    "command" in request &&
    request.command === "agent.run"
  );
};

/**
 * The tools a chat made after kinds landed is offered: public page reading
 * (preview_*, when browsing is on), and the Board tool only when the switch lets
 * a chat start an agent. No Board, vault, logins or desktop.
 */
export const toolsForNewChat = <T extends { readonly name: string }>(
  tools: ReadonlyArray<T>,
  scope: McpInvocationContext.McpInvocationScope,
): ReadonlyArray<T> =>
  tools.filter(
    (tool) =>
      (scope.capabilities.has("preview") && tool.name.startsWith("preview_")) ||
      (CHAT_CAN_START_AGENT && tool.name === "turnless"),
  );

/** Whether a chat made after kinds landed may make this tool call. */
export const newChatMayCall = (
  name: unknown,
  args: unknown,
  scope: McpInvocationContext.McpInvocationScope,
): boolean =>
  typeof name === "string" &&
  ((scope.capabilities.has("preview") && name.startsWith("preview_")) ||
    (CHAT_CAN_START_AGENT && name === "turnless" && isAgentRunRequest(args)));

const successfulProtocolReply = (response: HttpServerResponse.HttpServerResponse): boolean => {
  if (response.body._tag !== "Uint8Array") return false;
  const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(
    new TextDecoder().decode(response.body.body),
  );
  return (
    Option.isSome(decoded) &&
    decoded.value !== null &&
    typeof decoded.value === "object" &&
    "result" in decoded.value &&
    !("error" in decoded.value)
  );
};

export const makeMcpAuthMiddleware = Effect.gen(function* () {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const crypto = yield* Crypto.Crypto;
  const settings = yield* Effect.serviceOption(ServerSettingsService);
  const query = yield* Effect.serviceOption(ProjectionSnapshotQuery);
  // POST RPC clients live for one request. GET receipts survive reconnects.
  const sessions = new Map<
    string,
    {
      providerSessionId: string;
      servedHash?: string | undefined;
      servedVisibleHash?: string | undefined;
    }
  >();
  const middleware: McpAuthMiddleware = Effect.fn("McpHttpServer.authenticateRequest")(
    function* (httpEffect) {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authorization = request.headers.authorization;
      const token =
        authorization?.startsWith("Bearer ") === true
          ? authorization.slice("Bearer ".length).trim()
          : "";
      let invocation = yield* registry.resolve(token);
      // Dev-only open MCP. Builds without it compile this branch and its header name out.
      if (DEV_OPEN_MCP_INCLUDED && !invocation && token.length === 0 && registry.resolveDevOpen) {
        const devThread = request.headers["x-turnless-thread"];
        if (typeof devThread === "string") invocation = yield* registry.resolveDevOpen(devThread);
      }
      if (!invocation) {
        // Without this the only symptom of a dead credential is the agent
        // quietly losing the whole `t3-code` toolkit for the rest of its
        // session, with nothing on the server to explain why.
        yield* Effect.logWarning("rejected MCP request with an unusable credential", {
          reason: token.length === 0 ? "missing_bearer_token" : "unknown_or_expired_token",
        });
        return unauthorized;
      }
      const renewAuthorized = registry.renewAuthorized(token, invocation.providerSessionId);
      // Settings can change while a provider is running. Restrict preview for
      // every request, while retaining the bearer token and Board access.
      if (Option.isSome(settings)) {
        const previewEnabled = yield* Effect.gen(function* () {
          const value = yield* settings.value.getSettings;
          if (Object.keys(value.projectAgentBrowserAccessOverrides).length === 0)
            return value.enableAgentBrowserAccess;
          if (Option.isNone(query)) return false;
          const thread = yield* query.value.getThreadShellById(invocation!.threadId);
          return (
            Option.isSome(thread) && resolveProjectAgentBrowserAccess(value, thread.value.projectId)
          );
        }).pipe(Effect.orElseSucceed(() => false));
        if (!previewEnabled) invocation = { ...invocation, capabilities: new Set() };
      }
      const sessionId = request.headers["mcp-session-id"];
      const server = activeToolServer;
      const currentHash = () =>
        server ? hashMcpTools(server.tools.map(({ tool }) => tool)) : undefined;
      const scope = invocation;
      const newChat = isNewChat(scope.threadId);
      const visibleTools = (
        tools: ReadonlyArray<McpSchema.Tool>,
        availability: TurnlessServiceAvailability,
      ) =>
        newChat
          ? toolsForNewChat(tools, scope)
          : toolsForServiceAvailability(toolsForMcpScope(tools, scope), availability);
      if (request.method === "GET") {
        if (!sessionId || !server) return HttpServerResponse.empty({ status: 400 });
        if (!request.headers.accept?.includes("text/event-stream"))
          return HttpServerResponse.empty({ status: 406 });
        const existing = sessions.get(sessionId);
        if (existing && existing.providerSessionId !== invocation.providerSessionId)
          return unauthorized;
        if (!existing) return HttpServerResponse.empty({ status: 404 });
        const receipt = existing;
        yield* renewAuthorized;
        let notifiedHash: string | undefined;
        const encoder = new TextEncoder();
        const stream = Stream.fromEffectRepeat(
          Effect.gen(function* () {
            // Revocation closes an already-open stream too.
            if (!sessions.has(sessionId) || (token && !(yield* registry.resolve(token)))) {
              sessions.delete(sessionId);
              return undefined;
            }
            yield* renewAuthorized;
            const hash = currentHash();
            const visibleHash =
              receipt.servedVisibleHash === undefined
                ? undefined
                : hashMcpTools(visibleTools(server.tools.map(({ tool }) => tool), yield* cachedServiceAvailability));
            const differs = hash !== receipt.servedHash || visibleHash !== receipt.servedVisibleHash;
            const signature = `${hash ?? ""}:${visibleHash ?? ""}`;
            const changed = differs && signature !== notifiedHash;
            notifiedHash = differs ? signature : undefined;
            return encoder.encode(
              changed
                ? 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed","params":{}}\n\n'
                : ": keepalive\n\n",
            );
          }),
        ).pipe(
          Stream.takeWhile((chunk) => chunk !== undefined),
          Stream.map((chunk) => chunk!),
          Stream.schedule(Schedule.spaced("1 second")),
        );
        return HttpServerResponse.stream(stream, {
          contentType: "text/event-stream",
          headers: { "cache-control": "no-store", connection: "keep-alive" },
        });
      }
      const body =
        request.method === "POST" ? yield* request.text.pipe(Effect.option) : Option.none();
      let method: string | undefined;
      let rpcId: string | number | undefined;
      let callName: unknown;
      let callArgs: unknown;
      if (Option.isSome(body)) {
        const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(
          body.value,
        );
        if (
          Option.isSome(decoded) &&
          decoded.value !== null &&
          typeof decoded.value === "object" &&
          "method" in decoded.value &&
          typeof decoded.value.method === "string"
        ) {
          method = decoded.value.method;
          if (
            "id" in decoded.value &&
            (typeof decoded.value.id === "string" || typeof decoded.value.id === "number")
          )
            rpcId = decoded.value.id;
          if (
            "params" in decoded.value &&
            decoded.value.params !== null &&
            typeof decoded.value.params === "object"
          ) {
            const params = decoded.value.params as {
              readonly name?: unknown;
              readonly arguments?: unknown;
            };
            callName = params.name;
            callArgs = params.arguments;
          }
        }
      }
      if (sessionId) {
        const existing = sessions.get(sessionId);
        if (existing && existing.providerSessionId !== invocation.providerSessionId)
          return unauthorized;
      }
      // A chat made after kinds landed reaches nothing of the company's.
      if (newChat && method === "tools/call" && !newChatMayCall(callName, callArgs, invocation)) {
        yield* renewAuthorized;
        return HttpServerResponse.jsonUnsafe({
          jsonrpc: "2.0",
          id: rpcId ?? null,
          result: {
            content: [
              {
                type: "text",
                text: "This is a chat. A chat reaches nothing of the company's: no Board, vault, logins or desktop.",
              },
            ],
            isError: true,
          },
        });
      }
      if (method === "tools/list" && rpcId !== undefined && server) {
        const tools = server.tools.map(({ tool }) => tool);
        const visible = newChat
          ? toolsForNewChat(tools, scope)
          : visibleTools(tools, yield* readServiceAvailability());
        // Track what the client was actually offered separately from provider readiness.
        if (sessionId) {
          const receipt = sessions.get(sessionId) ?? {
            providerSessionId: invocation.providerSessionId,
          };
          receipt.servedHash = currentHash();
          receipt.servedVisibleHash = hashMcpTools(visible);
          sessions.set(sessionId, receipt);
        }
        if (visible !== tools) {
          const hash = currentHash();
          if (hash)
            acknowledgeMcpToolList(
              invocation.providerSessionId,
              hash,
              yield* Clock.currentTimeMillis,
            );
          yield* renewAuthorized;
          return HttpServerResponse.jsonUnsafe({
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              tools: visible,
            },
          });
        }
      }
      const requestHash = currentHash();
      let admittedToolResult = false;
      const operation = yield* McpOperationContext.resolveMcpOperationContext(
        request,
        invocation,
      ).pipe(Effect.provideService(Crypto.Crypto, crypto));
      const authenticated = httpEffect.pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(McpRequestAuthorization, {
          admittedToolResult: Effect.sync(() => {
            admittedToolResult = true;
          }),
        }),
      );
      return yield* (
        operation
          ? authenticated.pipe(
              Effect.provideService(McpOperationContext.McpOperationContext, operation),
            )
          : authenticated
      ).pipe(
        Effect.tap((response) =>
          Effect.gen(function* () {
            if (
              response.status >= 200 &&
              response.status < 300 &&
              (admittedToolResult ||
                ((method === "initialize" || method === "ping" || method === "tools/list") &&
                  successfulProtocolReply(response)) ||
                (request.method === "DELETE" && response.status === 204))
            )
              yield* renewAuthorized;
            if (method === "initialize" && response.status === 200) {
              // Effect appends its session header in a pre-response handler. Our
              // handler runs after that and binds the session to its credential.
              yield* HttpEffect.appendPreResponseHandler((_request, response) =>
                Effect.sync(() => {
                  const initializedId = response.headers["mcp-session-id"];
                  if (initializedId)
                    sessions.set(initializedId, {
                      providerSessionId: invocation.providerSessionId,
                    });
                  return response;
                }),
              );
            }
            if (request.method === "DELETE" && sessionId && response.status === 204)
              sessions.delete(sessionId);
            if (sessionId && method === "tools/list" && response.status === 200) {
              const receipt = sessions.get(sessionId) ?? {
                providerSessionId: invocation.providerSessionId,
              };
              receipt.servedHash = requestHash;
              if (requestHash)
                acknowledgeMcpToolList(
                  invocation.providerSessionId,
                  requestHash,
                  yield* Clock.currentTimeMillis,
                );
              sessions.set(sessionId, receipt);
            }
          }),
        ),
        Effect.map(normalizeMcpHttpResponse),
      );
    },
  );
  return middleware;
}).pipe(Effect.withSpan("McpHttpServer.makeAuthMiddleware"));

const McpAuthMiddlewareLive = HttpRouter.middleware<{
  provides: McpInvocationContext.McpInvocationContext;
}>()(makeMcpAuthMiddleware).layer;

const previewSnapshotFailure = <E>(cause: Cause.Cause<E>) => {
  if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
    return Effect.failCause(cause).pipe(Effect.orDie);
  }
  const failures = cause.reasons.filter(Cause.isFailReason);
  const firstFailure = failures[0]?.error;
  const errorTag =
    typeof firstFailure === "object" &&
    firstFailure !== null &&
    "_tag" in firstFailure &&
    typeof firstFailure._tag === "string"
      ? firstFailure._tag
      : "PreviewSnapshotError";
  const result = new McpSchema.CallToolResult({
    isError: true,
    structuredContent: {
      error: {
        _tag: errorTag,
        operation: "snapshot",
        failureCount: failures.length,
      },
    },
    content: [{ type: "text", text: "Preview snapshot failed." }],
  });
  return Effect.logWarning("preview snapshot failed", {
    operation: "snapshot",
    errorTag,
    failureCount: failures.length,
  }).pipe(Effect.as(result));
};

const registerPreviewSnapshot = Effect.fn("McpHttpServer.registerPreviewSnapshot")(function* () {
  const server = strictMcpRegistry(yield* McpServer.McpServer);
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const built = yield* PreviewSnapshotToolkit;
  const tool = PreviewSnapshotTool;
  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: tool.name,
      description: Tool.getDescription(tool),
      inputSchema: Tool.getJsonSchema(tool),
      annotations: {
        ...Context.getOption(tool.annotations, Tool.Title).pipe(
          Option.map((title) => ({ title })),
          Option.getOrUndefined,
        ),
        readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
        destructiveHint: Context.get(tool.annotations, Tool.Destructive),
        idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
        openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
      },
    }),
    annotations: tool.annotations,
    handle: (payload) =>
      Effect.withFiber((fiber) => {
        const invocation = Context.getUnsafe(
          fiber.context,
          McpInvocationContext.McpInvocationContext,
        );
        return built.handle("preview_snapshot", payload).pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.provideService(PreviewAutomationBroker.PreviewAutomationBroker, broker),
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.matchCauseEffect({
            onFailure: previewSnapshotFailure,
            onSuccess: ({ encodedResult }) => {
              const snapshot = encodedResult as {
                readonly screenshot: {
                  readonly mimeType: "image/png";
                  readonly data: string;
                  readonly width: number;
                  readonly height: number;
                };
                readonly [key: string]: unknown;
              };
              const { screenshot, ...page } = snapshot;
              const metadata = {
                ...page,
                screenshot: {
                  mimeType: screenshot.mimeType,
                  width: screenshot.width,
                  height: screenshot.height,
                },
              };
              return Effect.succeed(
                new McpSchema.CallToolResult({
                  isError: false,
                  structuredContent: metadata,
                  content: [
                    { type: "text", text: JSON.stringify(metadata) },
                    ...(payload?.includeImage === false
                      ? []
                      : [
                          {
                            type: "image" as const,
                            data: new Uint8Array(Buffer.from(screenshot.data, "base64")),
                            mimeType: screenshot.mimeType,
                          },
                        ]),
                  ],
                }),
              );
            },
          }),
        );
      }),
  });
});

const PreviewStandardToolkitRegistrationLive = registerStrictToolkit(PreviewStandardToolkit).pipe(
  Layer.provide(PreviewStandardToolkitHandlersLive),
);

const PreviewSnapshotRegistrationLive = Layer.effectDiscard(registerPreviewSnapshot()).pipe(
  Layer.provide(PreviewSnapshotToolkitHandlersLive),
);

const ComputerUseRegistrationLive = Layer.effectDiscard(
  Effect.gen(function* () {
    // The remote desktop and Chrome profile tools are the company's own machinery.
    if (!INTERNAL_TOOLS_INCLUDED) return;
    const server = strictMcpRegistry(yield* McpServer.McpServer);
    const built = yield* ComputerUseToolkit;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    for (const tool of ComputerUseTools) {
      yield* server.addTool({
        tool: new McpSchema.Tool({
          name: tool.name,
          description: Tool.getDescription(tool),
          inputSchema: Tool.getJsonSchema(tool),
          annotations: {
            ...Context.getOption(tool.annotations, Tool.Title).pipe(
              Option.map((title) => ({ title })),
              Option.getOrUndefined,
            ),
            readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
            destructiveHint: Context.get(tool.annotations, Tool.Destructive),
            idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
            openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
          },
        }),
        annotations: tool.annotations,
        handle: (payload) =>
          Effect.withFiber((fiber) => {
            const invocation = Context.getUnsafe(
              fiber.context,
              McpInvocationContext.McpInvocationContext,
            );
            // Validate before dispatch. Never format SchemaError itself: it may
            // include an opaque secret handle or literal input supplied by callers.
            const validation = Schema.decodeUnknownExit(tool.parametersSchema)(payload);
            if (Exit.isFailure(validation)) {
              const detail = computerUseValidationDetail(
                tool.name,
                payload,
                Tool.getJsonSchema(tool),
              );
              return Effect.succeed(
                new McpSchema.CallToolResult({
                  isError: true,
                  structuredContent: { error: "computer_use_failed", detail },
                  content: [{ type: "text", text: detail }],
                }),
              );
            }
            return built.handle(tool.name, payload).pipe(
              Stream.unwrap,
              Stream.run(Sink.last()),
              Effect.flatMap(Effect.fromOption),
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
              Effect.provideService(ProjectionSnapshotQuery, projectionSnapshotQuery),
              Effect.matchCauseEffect({
                onFailure: (cause) => {
                  const failure = computerUseCauseFailure(cause);
                  const guard = Schema.is(ProjectBoardService.ProjectBoardFailure)(failure)
                    ? failure.detail
                    : undefined;
                  const chromePrivateInput =
                    tool.name === "computer_chrome_secret_create" ||
                    tool.name === "computer_chrome_secret_type" ||
                    tool.name === "computer_chrome_window_open" ||
                    tool.name === "computer_chrome_key_capture_arm" ||
                    tool.name === "computer_chrome_key_capture"
                      ? computerChromePrivateInputFailure(failure)
                      : undefined;
                  const detail =
                    computerUseSafeGuardDetail(guard) ??
                    chromePrivateInput?.detail ??
                    (tool.name === "computer_type" ? guard : undefined);
                  // The failure code is a fixed enum, so it is always safe to show.
                  const failureClass = Schema.is(ProjectBoardService.ProjectBoardFailure)(failure)
                    ? failure.code
                    : (chromePrivateInput?.failureClass ?? "internal_error");
                  return Effect.succeed(
                    new McpSchema.CallToolResult({
                      isError: true,
                      structuredContent: {
                        error: "computer_use_failed",
                        failureClass,
                        ...(detail ? { detail } : {}),
                      },
                      content: [
                        {
                          type: "text",
                          text:
                            detail ??
                            `${computerUseFailureText(tool.name)} Failure class: ${failureClass}.`,
                        },
                      ],
                    }),
                  );
                },
                onSuccess: ({ encodedResult }) => {
                  if (tool.name === "computer_screenshot") {
                    const result = encodedResult as {
                      mimeType: "image/png";
                      width: number;
                      height: number;
                      data: string;
                      screenshotCount: number;
                      screenshotBytes: number;
                    };
                    const { data, ...metadata } = result;
                    return Effect.succeed(
                      new McpSchema.CallToolResult({
                        isError: false,
                        structuredContent: metadata,
                        content: [
                          { type: "text", text: JSON.stringify(metadata) },
                          {
                            type: "image",
                            data: new Uint8Array(Buffer.from(data, "base64")),
                            mimeType: "image/png",
                          },
                        ],
                      }),
                    );
                  }
                  return Effect.succeed(
                    new McpSchema.CallToolResult({
                      isError: false,
                      structuredContent: encodedResult,
                      content: [{ type: "text", text: JSON.stringify(encodedResult) }],
                    }),
                  );
                },
              }),
            );
          }),
      });
    }
  }),
).pipe(Layer.provide(ComputerUseToolkitHandlersLive));

const AgentBrowserRegistrationLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* Effect.serviceOption(ServerConfig);
    // Builds without a bundled agent browser advertise none of its tools.
    if (Option.isNone(config) || !agentBrowserConfigured(config.value.agentBrowserDir)) return;
    const server = strictMcpRegistry(yield* McpServer.McpServer);
    const built = yield* AgentBrowserToolkit;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    for (const tool of AgentBrowserTools) {
      yield* server.addTool({
        tool: new McpSchema.Tool({
          name: tool.name,
          description: Tool.getDescription(tool),
          inputSchema: Tool.getJsonSchema(tool),
          annotations: {
            readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
            destructiveHint: Context.get(tool.annotations, Tool.Destructive),
            idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
            openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
          },
        }),
        annotations: tool.annotations,
        handle: (payload) =>
          Effect.withFiber((fiber) => {
            const invocation = Context.getUnsafe(
              fiber.context,
              McpInvocationContext.McpInvocationContext,
            );
            const refusal = (code: string, detail: string, mapping?: AgentBrowserToolError["mapping"]) =>
              Effect.succeed(
                new McpSchema.CallToolResult({
                  isError: true,
                  structuredContent: { error: "agent_browser_failed", code, detail, ...(mapping ? { mapping } : {}) },
                  content: [{ type: "text", text: `${code}: ${detail}${mapping ? `\n${JSON.stringify({mapping})}` : ""}` }],
                }),
              );
            // Never format SchemaError: it may echo a handle or typed text.
            if (Exit.isFailure(Schema.decodeUnknownExit(tool.parametersSchema)(payload)))
              return refusal(
                "invalid_input",
                `The ${tool.name} input doesn't match its schema: ${JSON.stringify(Tool.getJsonSchema(tool))}`,
              );
            return built.handle(tool.name, payload).pipe(
              Stream.unwrap,
              Stream.run(Sink.last()),
              Effect.flatMap(Effect.fromOption),
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
              Effect.provideService(ProjectionSnapshotQuery, projectionSnapshotQuery),
              Effect.provideService(ServerConfig, config.value),
              Effect.matchCauseEffect({
                onFailure: (cause) => {
                  const failure = cause.reasons.filter(Cause.isFailReason)[0]?.error;
                  return failure instanceof AgentBrowserToolError
                    ? refusal(failure.code, failure.message, tool.name === "browser_click" ? failure.mapping : undefined)
                    : refusal("browser_failed", "The agent browser step failed.");
                },
                onSuccess: ({ encodedResult }) => {
                  if (tool.name === "browser_screenshot") {
                    const { data, ...metadata } = encodedResult as { data: string } & Record<
                      string,
                      unknown
                    >;
                    return Effect.succeed(
                      new McpSchema.CallToolResult({
                        isError: false,
                        structuredContent: metadata,
                        content: [
                          { type: "text", text: JSON.stringify(metadata) },
                          {
                            type: "image",
                            data: new Uint8Array(Buffer.from(data, "base64")),
                            mimeType: "image/png",
                          },
                        ],
                      }),
                    );
                  }
                  return Effect.succeed(
                    new McpSchema.CallToolResult({
                      isError: false,
                      structuredContent: encodedResult,
                      content: [{ type: "text", text: JSON.stringify(encodedResult) }],
                    }),
                  );
                },
              }),
            );
          }),
      });
    }
  }),
).pipe(Layer.provide(AgentBrowserToolkitHandlersLive));

const AgentDesktopRegistration = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* Effect.serviceOption(ServerConfig);
    // Only a Mac build that bundles agent-desktop and knows its own app advertises the desktop_* tools.
    const platform = yield* HostProcessPlatform;
    if (!INTERNAL_TOOLS_INCLUDED || Option.isNone(config) || !agentDesktopSetup(config.value, platform))
      return;
    // No command host outlives the server: one this install left under its private
    // TMPDIRs (after a crash) stops at start, and ours stop when the server does.
    // stopDesktopHosts never rejects.
    const stopHosts = Effect.promise(() => stopDesktopHosts(config.value.stateDir));
    yield* Effect.acquireRelease(stopHosts, () => stopHosts);
    const server = strictMcpRegistry(yield* McpServer.McpServer);
    const built = yield* AgentDesktopToolkit;
    for (const tool of AgentDesktopTools) {
      // Effect emits an object/array union for an empty Struct; MCP requires an object root.
      // Match that exact generated shape so future parameters remain advertised.
      const generatedSchema = Tool.getJsonSchema(tool);
      const variants = generatedSchema.anyOf;
      const emptyStruct =
        Object.keys(generatedSchema).length === 1 &&
        Array.isArray(variants) &&
        variants.length === 2 &&
        variants.every(
          (variant) =>
            typeof variant === "object" &&
            variant !== null &&
            Object.keys(variant).length === 1 &&
            (variant.type === "object" || variant.type === "array"),
        ) &&
        variants.some((variant) => variant.type === "object") &&
        variants.some((variant) => variant.type === "array");
      const inputSchema = emptyStruct
        ? { type: "object", properties: {}, additionalProperties: false }
        : generatedSchema;
      yield* server.addTool({
        tool: new McpSchema.Tool({
          name: tool.name,
          description: Tool.getDescription(tool),
          inputSchema,
          annotations: {
            readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
            destructiveHint: Context.get(tool.annotations, Tool.Destructive),
            idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
            openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
          },
        }),
        annotations: tool.annotations,
        handle: (payload) =>
          Effect.withFiber((fiber) => {
            const invocation = Context.getUnsafe(
              fiber.context,
              McpInvocationContext.McpInvocationContext,
            );
            const refusal = (code: string, detail: string) =>
              Effect.succeed(
                new McpSchema.CallToolResult({
                  isError: true,
                  structuredContent: { error: "agent_desktop_failed", code, detail },
                  content: [{ type: "text", text: `${code}: ${detail}` }],
                }),
              );
            // Never format SchemaError: it may echo a typed value.
            if (Exit.isFailure(Schema.decodeUnknownExit(tool.parametersSchema)(payload)))
              return refusal(
                "invalid_input",
                `The ${tool.name} input doesn't match its schema: ${JSON.stringify(inputSchema)}`,
              );
            return built.handle(tool.name, payload).pipe(
              Stream.unwrap,
              Stream.run(Sink.last()),
              Effect.flatMap(Effect.fromOption),
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
              Effect.provideService(ServerConfig, config.value),
              Effect.matchCauseEffect({
                onFailure: (cause) => {
                  const failure = cause.reasons.filter(Cause.isFailReason)[0]?.error;
                  if (failure instanceof AgentDesktopToolError)
                    return refusal(failure.code, failure.message);
                  // A cancelled call is no bug: say so instead of naming one.
                  if (Cause.hasInterruptsOnly(cause))
                    return refusal(
                      "desktop_interrupted",
                      "The desktop call was interrupted before it finished.",
                    );
                  // Anything else (a defect, an untyped failure) is a Turnless bug: name it.
                  const reason = cause.reasons.find(
                    (r) => Cause.isDieReason(r) || Cause.isFailReason(r),
                  );
                  const unexpected =
                    reason === undefined
                      ? undefined
                      : Cause.isDieReason(reason)
                        ? reason.defect
                        : Cause.isFailReason(reason)
                          ? reason.error
                          : undefined;
                  return turnlessBugRefusal(unexpected).pipe(
                    Effect.flatMap((bug) => refusal(bug.code, bug.message)),
                  );
                },
                onSuccess: ({ encodedResult }) =>
                  Effect.succeed(
                    new McpSchema.CallToolResult({
                      isError: false,
                      structuredContent: encodedResult,
                      content: [{ type: "text", text: JSON.stringify(encodedResult) }],
                    }),
                  ),
              }),
            );
          }),
      });
    }
  }),
);

const AgentDesktopRegistrationLive = AgentDesktopRegistration.pipe(
  Layer.provide(AgentDesktopToolkitHandlersLive),
);

export const PreviewToolkitRegistrationLive = Layer.mergeAll(
  PreviewStandardToolkitRegistrationLive,
  PreviewSnapshotRegistrationLive,
);

export const ThreadRelayToolkitRegistrationLive = registerStrictToolkit(ThreadRelayToolkit).pipe(
  Layer.provide(ThreadRelayToolkitHandlersLive),
);

export const ProjectBoardToolkitRegistrationLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    // Publish only {request:{command, ...fields}}; the full per-command schema lives in
    // the help and in turnlessRequestRefusal, which accepts exactly what the strict
    // field checks and decoder always did and refuses in one line naming the field.
    const registration = strictMcpRegistry(
      server,
      (tool) => new McpSchema.Tool({ ...tool, inputSchema: SLIM_TURNLESS_INPUT_SCHEMA }),
      turnlessRequestRefusal,
    );
    yield* McpServer.registerToolkit(ProjectBoardToolkit).pipe(
      Effect.provideService(McpServer.McpServer, registration),
    );
  }),
).pipe(Layer.provide(ProjectBoardToolkitHandlersLive));

const ToolkitRegistrationLive = Layer.mergeAll(
  PreviewToolkitRegistrationLive,
  ComputerUseRegistrationLive,
  AgentBrowserRegistrationLive,
  AgentDesktopRegistrationLive,
  ThreadRelayToolkitRegistrationLive,
  ProjectBoardToolkitRegistrationLive,
);

let activeToolServer: McpServer.McpServer["Service"] | undefined;

const ToolListRefreshLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        activeToolServer = server;
        setMcpToolListHashReader(() => hashMcpTools(server.tools.map(({ tool }) => tool)));
      }),
      () =>
        Effect.sync(() => {
          if (activeToolServer === server) {
            activeToolServer = undefined;
            setMcpToolListHashReader(undefined);
          }
        }),
    );
    const config = yield* Effect.serviceOption(ServerConfig);
    const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
    if (Option.isSome(config) && Option.isSome(fs)) {
      const marker = `${config.value.stateDir}/mcp-tool-list.sha256`;
      const hash = hashMcpTools(server.tools.map(({ tool }) => tool));
      const previous = yield* fs.value.readFileString(marker).pipe(Effect.orElseSucceed(() => ""));
      if (previous !== hash) yield* server.notifications["notifications/tools/list_changed"]({});
      yield* fs.value
        .writeFileString(marker, hash)
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not persist MCP tool-list hash", { cause }),
          ),
        );
    }
  }),
);

const McpTransportLive = McpServer.layerHttp({
  name: "T3 Code",
  version: packageJson.version,
  path: "/mcp",
  protocols: [McpProtocol.v2025_06_18],
}).pipe(Layer.provide(McpAuthMiddlewareLive));

export const layer = ToolListRefreshLive.pipe(
  Layer.provideMerge(ToolkitRegistrationLive),
  Layer.provide(ProjectBoardService.layer),
  Layer.provideMerge(McpTransportLive),
);

/** Transport seams for integration tests with a small toolkit. */
export const __testing = {
  authLive: McpAuthMiddlewareLive,
  refreshLive: ToolListRefreshLive,
  agentDesktopLive: AgentDesktopRegistrationLive,
  computerUseLive: ComputerUseRegistrationLive,
  agentBrowserLive: AgentBrowserRegistrationLive,
  toolkitLive: ToolkitRegistrationLive,
  /** The desktop registration before its handlers, so a test can give it failing ones. */
  agentDesktopRegistration: AgentDesktopRegistration,
};
