/**
 * One-shot sub-agents work for the character that started them. They never
 * speak for it on the Board: no messages to other seats, no To-dos, and no
 * answering or disposing tasks. The Claude SDK marks a hook call made inside a
 * sub-agent with `agent_id` (absent on the main thread), so the refusal is
 * exact; the parent's own calls are untouched.
 *
 * @module claudeSubagentBoardGuard
 */

/** The Turnless Board tool as Claude sees it (server "t3-code", tool "turnless"). */
export const TURNLESS_TOOL_NAME = "mcp__t3-code__turnless";

/** Board commands only the character itself may send. */
export const SUBAGENT_REFUSED_COMMANDS: ReadonlySet<string> = new Set([
  "message",
  "announce",
  "meeting.start",
  "meeting.say",
  "todo.create",
  "task.answer",
  "task.dispose",
]);

export const SUBAGENT_BOARD_REFUSAL =
  "Sub-agents can't message seats, file To-dos, or answer or dispose tasks; return your result to the character that started you.";

/** The refusal for one PreToolUse call, or null when it may run. */
export function subagentBoardRefusal(hookInput: unknown): string | null {
  if (!hookInput || typeof hookInput !== "object") return null;
  const input = hookInput as {
    readonly agent_id?: unknown;
    readonly tool_name?: unknown;
    readonly tool_input?: unknown;
  };
  if (typeof input.agent_id !== "string" || input.agent_id.length === 0) return null;
  if (input.tool_name !== TURNLESS_TOOL_NAME) return null;
  const request = (input.tool_input as { readonly request?: { readonly command?: unknown } })
    ?.request;
  const command = request?.command;
  return typeof command === "string" && SUBAGENT_REFUSED_COMMANDS.has(command)
    ? SUBAGENT_BOARD_REFUSAL
    : null;
}

/** The PreToolUse hook entry that applies the refusal on every Claude session. */
export const subagentBoardGuardHook = {
  matcher: TURNLESS_TOOL_NAME,
  hooks: [
    async (hookInput: unknown) => {
      const reason = subagentBoardRefusal(hookInput);
      return reason === null
        ? {}
        : {
            hookSpecificOutput: {
              hookEventName: "PreToolUse" as const,
              permissionDecision: "deny" as const,
              permissionDecisionReason: reason,
            },
          };
    },
  ],
};
