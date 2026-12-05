/** Shared runtime context; omit model and effort when the harness manages them dynamically. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly model?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly boardToolsAvailable?: boolean | undefined;
  /** Rules for a seat whose conversation is kept as a history tree. */
  readonly memoryRules?: string | undefined;
}): string {
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelInfo = model && model !== "auto" && model !== "default" ? `, as ${model}` : "";
  const effortInfo = effort ? ` with ${effort} reasoning effort` : "";
  const board = runtime.boardToolsAvailable
    ? '\n\n## Turnless Board\n\nThe `t3-code` MCP server exposes the native `turnless` tool for shared Board coordination. Call it with {"request":{"command":"help"}} to learn the workflow, then {"request":{"command":"list","limit":10}} to discover current members and work. `turnless` is an MCP tool, not a shell command; no CLI installation is needed. Use this native tool for Board assignments and replies. If it is unavailable, report that boundary instead of attempting a shell command or another sender.'
    : "";
  return `<runtime_info>In case you're asked: you are running in T3 Code through the ${harness} harness${modelInfo}${effortInfo}. No need to mention this otherwise. You can embed images and videos in your response using Markdown with absolute file paths.</runtime_info>${board}${runtime.memoryRules ? `\n\n${runtime.memoryRules}` : ""}`;
}

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}
