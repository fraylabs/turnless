import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { McpServer, McpSchema, Tool } from "effect/unstable/ai";
import type * as Toolkit from "effect/unstable/ai/Toolkit";
import { McpInvocationContext } from "./McpInvocationContext.ts";
import { recordAdmittedMcpToolResult } from "./McpRequestAuthorization.ts";
import {
  admitOwnerHoldTool,
  ownerHoldRefusal,
  ownerHoldTool,
} from "../agentBrowser/ownerBrowserHold.ts";
import { ServerConfig } from "../config.ts";

type JsonSchema = {
  readonly type?: string | ReadonlyArray<string>;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: ReadonlyArray<string>;
  readonly additionalProperties?: boolean | JsonSchema;
  readonly const?: unknown;
  readonly enum?: ReadonlyArray<unknown>;
  readonly items?: JsonSchema;
  readonly anyOf?: ReadonlyArray<JsonSchema>;
  readonly oneOf?: ReadonlyArray<JsonSchema>;
  readonly allOf?: ReadonlyArray<JsonSchema>;
};

/** Return the first unknown property path, if any, in an MCP input. */
export function findUnknownMcpInputProperty(
  schema: JsonSchema,
  input: unknown,
  path = "$",
): string | undefined {
  if (Array.isArray(input)) {
    return schema.items
      ? input
          .map((item, index) =>
            findUnknownMcpInputProperty(schema.items!, item, `${path}[${index}]`),
          )
          .find((result) => result !== undefined)
      : undefined;
  }
  if (input === null || typeof input !== "object") return undefined;

  const value = input as Record<string, unknown>;
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants) {
    // Effect's command unions become JSON Schema anyOf branches. Prefer the
    // branch whose literal discriminator matches the input, so an excess
    // field is reported from that command instead of a later union member.
    const discriminatorKey = Object.keys(variants[0]?.properties ?? {}).find((key) =>
      variants.every((variant) => hasLiteralSchema(variant.properties?.[key])),
    );
    if (discriminatorKey !== undefined) {
      const matching = variants.filter((variant) =>
        schemaMatchesLiteral(variant.properties?.[discriminatorKey], value[discriminatorKey]),
      );
      if (matching.length === 1) return findUnknownMcpInputProperty(matching[0]!, value, path);
    }
    // The MCP decoder will report ordinary schema mismatches. This check only
    // asks whether a field is excess in every possible object variant.
    const results = variants.map((variant) => findUnknownMcpInputProperty(variant, value, path));
    if (results.some((result) => result === undefined)) return undefined;
    return results.find((result) => result !== undefined);
  }
  if (schema.allOf) {
    for (const part of schema.allOf) {
      const result = findUnknownMcpInputProperty(part, value, path);
      if (result !== undefined) return result;
    }
  }

  // A free-form field (Schema.Unknown, JSON Schema {}) accepts any object.
  if (!schema.allOf && schema.properties === undefined && schema.additionalProperties === undefined)
    return undefined;
  const properties = schema.properties ?? {};
  const additional = schema.additionalProperties;
  for (const [key, child] of Object.entries(value)) {
    const childSchema =
      properties[key] ?? (typeof additional === "object" ? additional : undefined);
    if (properties[key] === undefined && additional !== true && childSchema === undefined)
      return `${path}.${key}`;
    if (childSchema) {
      const result = findUnknownMcpInputProperty(childSchema, child, `${path}.${key}`);
      if (result !== undefined) return result;
    }
  }
  return undefined;
}

/**
 * Every required property path an MCP input leaves out, all at once. A command union is read
 * from the branch its literal discriminator names; an input no branch names is left to the
 * decoder.
 */
export function findMissingMcpInputProperties(
  schema: JsonSchema,
  input: unknown,
  path = "$",
): ReadonlyArray<string> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return [];
  const value = input as Record<string, unknown>;
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants) {
    const discriminatorKey = Object.keys(variants[0]?.properties ?? {}).find((key) =>
      variants.every((variant) => hasLiteralSchema(variant.properties?.[key])),
    );
    if (discriminatorKey === undefined) return [];
    const matching = variants.filter((variant) =>
      schemaMatchesLiteral(variant.properties?.[discriminatorKey], value[discriminatorKey]),
    );
    return matching.length === 1 ? findMissingMcpInputProperties(matching[0]!, value, path) : [];
  }
  const missing = (schema.allOf ?? []).flatMap((part) =>
    findMissingMcpInputProperties(part, value, path),
  );
  for (const key of schema.required ?? [])
    if (!Object.hasOwn(value, key)) missing.push(`${path}.${key}`);
  for (const [key, child] of Object.entries(schema.properties ?? {}))
    if (Object.hasOwn(value, key))
      missing.push(...findMissingMcpInputProperties(child, value[key], `${path}.${key}`));
  return [...new Set(missing)];
}

function hasLiteralSchema(schema: JsonSchema | undefined): boolean {
  if (!schema) return false;
  if (Object.hasOwn(schema, "const") || schema.enum !== undefined) return true;
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants) return variants.every(hasLiteralSchema);
  if (schema.allOf) return schema.allOf.some(hasLiteralSchema);
  return false;
}

function schemaMatchesLiteral(schema: JsonSchema | undefined, value: unknown): boolean {
  if (!schema) return false;
  if (Object.hasOwn(schema, "const")) return schema.const === value;
  if (schema.enum) return schema.enum.includes(value);
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants) return variants.some((variant) => schemaMatchesLiteral(variant, value));
  if (schema.allOf) return schema.allOf.some((variant) => schemaMatchesLiteral(variant, value));
  return false;
}

export function strictMcpInputHandler<A, E, R>(
  schema: JsonSchema,
  handle: (payload: unknown) => Effect.Effect<A, E, R>,
) {
  return (payload: unknown): Effect.Effect<A, E | McpSchema.InvalidParams, R> => {
    const unknown = findUnknownMcpInputProperty(schema, payload);
    if (unknown !== undefined)
      return Effect.fail(
        new McpSchema.InvalidParams({ message: `Unknown input field: ${unknown}` }),
      );
    const missing = findMissingMcpInputProperties(schema, payload);
    if (missing.length > 0)
      return Effect.fail(
        new McpSchema.InvalidParams({
          message: `Missing input field${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`,
        }),
      );
    return handle(payload);
  };
}

function refusingMcpInputHandler<A, E, R>(
  refuse: (payload: unknown) => string | undefined,
  handle: (payload: unknown) => Effect.Effect<A, E, R>,
) {
  return (payload: unknown): Effect.Effect<A, E | McpSchema.InvalidParams, R> => {
    const refusal = refuse(payload);
    return refusal === undefined
      ? handle(payload)
      : Effect.fail(new McpSchema.InvalidParams({ message: refusal }));
  };
}

/** The span every MCP tool call records; kept in the local trace (issue #14). */
export const MCP_TOOL_CALL_SPAN = "mcp.tool.call";

/** A Board command name from the payload, never its arguments. */
export function mcpToolCommand(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== "object") return undefined;
  const record = payload as Record<string, unknown>;
  const request = record.request;
  const command =
    request !== null && typeof request === "object"
      ? (request as Record<string, unknown>).command
      : record.command;
  return typeof command === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(command)
    ? command
    : undefined;
}

/** Characters of text the tool returns: the size of what the server built and sends. */
export function mcpToolResultChars(result: McpSchema.CallToolResult): number {
  let total = 0;
  for (const part of result.content ?? []) {
    if (part.type === "text") total += part.text.length;
  }
  return total;
}

/**
 * Names the tool, Board command, calling thread, result size and outcome of each
 * call, so a slow or event-loop-blocking tool is visible in the local trace.
 * No arguments or result text are recorded.
 */
export function traceMcpToolCall<E, R>(
  tool: string,
  payload: unknown,
  handle: Effect.Effect<McpSchema.CallToolResult, E, R>,
) {
  return Effect.gen(function* () {
    const invocation = yield* Effect.serviceOption(McpInvocationContext);
    const command = mcpToolCommand(payload);
    yield* Effect.annotateCurrentSpan({
      "mcp.tool": tool,
      ...(command ? { "mcp.command": command } : {}),
      ...(Option.isSome(invocation) ? { "mcp.thread": invocation.value.threadId } : {}),
    });
    const result = yield* handle;
    yield* Effect.annotateCurrentSpan({
      "mcp.result.chars": mcpToolResultChars(result),
      "mcp.result.error": result.isError === true,
      "mcp.result.structured": result.structuredContent !== undefined,
    });
    return result;
  }).pipe(Effect.withSpan(MCP_TOOL_CALL_SPAN));
}

/** Check at tool execution, including tools served over a streaming transport. */
function guardOwnerBrowser<E, R>(
  name: string,
  input: unknown,
  run: () => Effect.Effect<McpSchema.CallToolResult, E, R>,
) {
  if (!ownerHoldTool(name, input)) return run();
  return Effect.gen(function* () {
    const config = yield* Effect.serviceOption(ServerConfig);
    const invocation = yield* Effect.serviceOption(McpInvocationContext);
    const seat = Option.getOrUndefined(invocation)?.threadId ?? "";
    return yield* Effect.acquireUseRelease(
      Effect.sync(() =>
        Option.isSome(config)
          ? admitOwnerHoldTool(config.value.stateDir, seat)
          : { refusal: ownerHoldRefusal() },
      ),
      (admission) =>
        "refusal" in admission
          ? Effect.logInfo("Agent tool refused during owner browser hold").pipe(
              Effect.as(
                new McpSchema.CallToolResult({
                  isError: true,
                  structuredContent: { code: "owner_browser_held" },
                  content: [{ type: "text", text: admission.refusal }],
                }),
              ),
            )
          : Effect.suspend(run),
      (admission) =>
        Effect.sync(() => {
          if ("release" in admission) admission.release();
        }),
    );
  });
}

/**
 * Wraps the one shared MCP registry so every registered tool rejects excess
 * fields before its handler runs. Toolkits added later pass through this seam.
 * `refuse`, when given, replaces the generic field checks: it returns a one-line
 * refusal, or undefined to let the call through.
 */
export function strictMcpRegistry(
  server: McpServer.McpServer["Service"],
  decorate?: (tool: McpSchema.Tool) => McpSchema.Tool,
  refuse?: (payload: unknown) => string | undefined,
) {
  return McpServer.McpServer.of({
    ...server,
    addTool: (options) =>
      server.addTool({
        ...options,
        ...(decorate ? { tool: decorate(options.tool) } : {}),
        handle: (payload) =>
          traceMcpToolCall(
            options.tool.name,
            payload,
            guardOwnerBrowser(options.tool.name, payload, () =>
              (refuse
                ? refusingMcpInputHandler(refuse, options.handle)
                : strictMcpInputHandler(options.tool.inputSchema as JsonSchema, options.handle))(
                payload,
              ),
            ).pipe(
              Effect.tap((result) =>
                result.isError === true ? Effect.void : recordAdmittedMcpToolResult,
              ),
            ),
          ),
      }),
  });
}

export function registerStrictToolkit<Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
) {
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      yield* McpServer.registerToolkit(toolkit).pipe(
        Effect.provideService(McpServer.McpServer, strictMcpRegistry(server)),
      );
    }),
  ).pipe(Layer.provide(McpServer.McpServer.layer));
}
