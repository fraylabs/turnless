import { expect, it } from "@effect/vitest";
import { hashMcpTools, MCP_TOOL_LIST_HASH } from "./McpToolList.ts";

it("hashes the complete schema independent of object keys and tool registration order", () => {
  const first = {
    name: "turnless",
    inputSchema: { request: { command: ["help"] } },
    description: "Board",
  };
  const second = { name: "preview_status", inputSchema: {} };
  expect(hashMcpTools([first, second])).toBe(
    hashMcpTools([
      second,
      { description: "Board", inputSchema: first.inputSchema, name: "turnless" },
    ]),
  );
  expect(hashMcpTools([first, second])).not.toBe(
    hashMcpTools([
      { ...first, inputSchema: { request: { command: ["help", "agent.interrupt"] } } },
      second,
    ]),
  );
  expect(hashMcpTools([first])).not.toBe(
    hashMcpTools([{ ...first, description: "Updated board" }]),
  );
  expect(MCP_TOOL_LIST_HASH).toMatch(/^[a-f0-9]{64}$/);
});
