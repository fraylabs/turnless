import { createHash } from "node:crypto";
import { Context } from "effect";
import { Tool } from "effect/unstable/ai";
import { ProjectBoardToolkit } from "./toolkits/board/tools.ts";
import { PreviewSnapshotToolkit, PreviewStandardToolkit } from "./toolkits/preview/tools.ts";
import { ThreadRelayToolkit } from "./toolkits/threads/tools.ts";

/** Registration order is irrelevant; nested schema and description changes matter. */
export const hashMcpTools = <T extends { readonly name: string }>(
  tools: ReadonlyArray<T>,
): string => {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, entry]) => [key, canonical(entry)]),
      );
    }
    return value;
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical([...tools].sort((a, b) => a.name.localeCompare(b.name)))))
    .digest("hex");
};

export const MCP_TOOL_LIST_HASH = hashMcpTools(
  [ProjectBoardToolkit, PreviewStandardToolkit, PreviewSnapshotToolkit, ThreadRelayToolkit]
    .flatMap((toolkit) => Object.values(toolkit.tools))
    .map((tool) => ({
      name: tool.name,
      description: Tool.getDescription(tool),
      inputSchema: Tool.getJsonSchema(tool),
      annotations: {
        readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
        destructiveHint: Context.get(tool.annotations, Tool.Destructive),
        idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
        openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
      },
    })),
);

let readRegisteredHash: (() => string) | undefined;
export const getMcpToolListHash = (): string => readRegisteredHash?.() ?? MCP_TOOL_LIST_HASH;
export const setMcpToolListHashReader = (reader: (() => string) | undefined): void => {
  readRegisteredHash = reader;
};

/**
 * The turnless tool publishes only {request:{command, ...fields}}, so a new or changed
 * command leaves the published list unchanged. Its full per-command schema is hashed
 * here so the delivery note still fires once per new command set.
 */
const TURNLESS_COMMANDS_HASH = hashMcpTools([
  {
    name: "turnless#commands",
    inputSchema: Tool.getJsonSchema(ProjectBoardToolkit.tools.turnless),
  },
]);
/** The published tools plus the turnless commands behind them. */
export const getMcpCommandSetHash = (): string =>
  createHash("sha256").update(`${getMcpToolListHash()}:${TURNLESS_COMMANDS_HASH}`).digest("hex");
