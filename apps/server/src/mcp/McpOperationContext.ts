import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HttpServerRequest } from "effect/unstable/http";
import type { McpInvocationScope } from "./McpInvocationContext.ts";

export interface McpOperationScope {
  readonly operationId: string;
  readonly toolName: string;
}
/** Transport identity derived only after bearer authentication. Never a tool argument. */
export class McpOperationContext extends Context.Service<McpOperationContext, McpOperationScope>()(
  "t3/mcp/McpOperationContext",
) {}

const decodeCall = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      jsonrpc: Schema.Literal("2.0"),
      id: Schema.Union([Schema.String, Schema.Number]),
      method: Schema.Literal("tools/call"),
      params: Schema.Struct({ name: Schema.String }),
    }),
  ),
);
const framed = (values: ReadonlyArray<string>) =>
  values.map((value) => `${value.length}:${value}`).join("");

/** Missing metadata is deliberately absent; durable tools must require this context. */
export const resolveMcpOperationContext = Effect.fn("McpOperationContext.resolve")(function* (
  request: HttpServerRequest.HttpServerRequest,
  invocation: McpInvocationScope,
) {
  const sessionId = request.headers["mcp-session-id"];
  if (request.method !== "POST" || !sessionId || sessionId.trim().length === 0) return undefined;
  // Node and Web requests cache text. Transport reads this same cached body later,
  // including the original failure when decoding or reading failed here.
  const call = yield* request.text.pipe(
    Effect.flatMap(decodeCall),
    Effect.map((value) => value as typeof value | undefined),
    Effect.orElseSucceed(() => undefined),
  );
  if (
    !call ||
    (typeof call.id === "number" && (!Number.isFinite(call.id) || !Number.isInteger(call.id)))
  )
    return undefined;
  const crypto = yield* Crypto.Crypto;
  const digest = yield* crypto
    .digest(
      "SHA-256",
      new TextEncoder().encode(
        framed([
          "turnless:mcp-operation:v1",
          invocation.environmentId,
          invocation.threadId,
          invocation.providerSessionId,
          invocation.providerInstanceId,
          sessionId,
          typeof call.id,
          String(call.id),
          call.params.name,
        ]),
      ),
    )
    .pipe(Effect.orDie);
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return {
    operationId: `mcp-operation-v1-${hex}`,
    toolName: call.params.name,
  } satisfies McpOperationScope;
});
