import { describe, expect, it } from "vite-plus/test";
import {
  SUBAGENT_BOARD_REFUSAL,
  subagentBoardRefusal,
  TURNLESS_TOOL_NAME,
} from "./claudeSubagentBoardGuard.ts";

const call = (command: unknown, agentId?: string, toolName = TURNLESS_TOOL_NAME) => ({
  hook_event_name: "PreToolUse",
  tool_name: toolName,
  tool_input: { request: { command } },
  ...(agentId === undefined ? {} : { agent_id: agentId }),
});

describe("subagentBoardRefusal", () => {
  it("refuses a sub-agent's messages, To-dos, answers and disposals with one line", () => {
    for (const command of [
      "message",
      "announce",
      "meeting.start",
      "meeting.say",
      "todo.create",
      "task.answer",
      "task.dispose",
    ])
      expect(subagentBoardRefusal(call(command, "agent-7"))).toBe(SUBAGENT_BOARD_REFUSAL);
    expect(SUBAGENT_BOARD_REFUSAL).not.toContain("\n");
  });

  it("lets the character itself, reads, and other tools through", () => {
    expect(subagentBoardRefusal(call("message"))).toBeNull();
    expect(subagentBoardRefusal(call("message", ""))).toBeNull();
    expect(subagentBoardRefusal(call("task.get", "agent-7"))).toBeNull();
    expect(subagentBoardRefusal(call("history.search", "agent-7"))).toBeNull();
    expect(subagentBoardRefusal(call("message", "agent-7", "mcp__other__turnless"))).toBeNull();
    expect(subagentBoardRefusal({ agent_id: "agent-7", tool_name: TURNLESS_TOOL_NAME })).toBeNull();
    expect(subagentBoardRefusal(null)).toBeNull();
  });
});
