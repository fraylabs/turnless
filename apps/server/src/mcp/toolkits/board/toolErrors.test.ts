import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { TurnlessTool } from "./tools.ts";

const decode = Schema.decodeUnknownExit(TurnlessTool.parametersSchema);
const error = (request: unknown) => {
  const exit = decode({ request });
  return Exit.isFailure(exit) ? String(exit.cause) : "ok";
};

describe("turnless tool validation errors", () => {
  it("name the missing field, not an unrelated command", () => {
    const dispose = error({ command: "task.dispose", outcome: "done", result: "x" });
    expect(dispose).toContain('Missing key\n  at ["request"]["id"]');
    // The owner's plain dispose needs only id, outcome and result.
    expect(error({ command: "task.dispose", id: "t", outcome: "done", result: "x" })).toBe("ok");
    expect(
      error({
        command: "task.dispose",
        id: "t",
        outcome: "waiting",
        waitingOn: { tasks: ["a", "b"] },
        then: "Ship it.",
      }),
    ).toBe("ok");
    expect(dispose).not.toMatch(/Expected "read"/);
    expect(error({ command: "message", to: "a" })).not.toMatch(/Expected "read"/);
    expect(error({ command: "task.get", id: "t" })).toBe("ok");
    expect(error({ command: "read", id: "t" })).toBe("ok");
  });
});
