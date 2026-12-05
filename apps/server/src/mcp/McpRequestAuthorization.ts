import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/** Per-request receipt; never stored in a credential or accepted from tool input. */
export class McpRequestAuthorization extends Context.Service<
  McpRequestAuthorization,
  { readonly admittedToolResult: Effect.Effect<void> }
>()("t3/mcp/McpRequestAuthorization") {}

export const recordAdmittedMcpToolResult = Effect.gen(function* () {
  const receipt = yield* Effect.serviceOption(McpRequestAuthorization);
  if (Option.isSome(receipt)) yield* receipt.value.admittedToolResult;
});
