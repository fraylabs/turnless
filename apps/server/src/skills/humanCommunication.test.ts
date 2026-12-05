import { describe, expect, it } from "vite-plus/test";
import { PERSON_RESULT_GUIDANCE } from "./humanCommunication.ts";

describe("result guidance", () => {
  it("keeps the short, ID-free rule for what a person reads, not for agent-to-agent results", () => {
    expect(PERSON_RESULT_GUIDANCE).toContain("under 140 characters, no IDs");
    expect(PERSON_RESULT_GUIDANCE).toContain("every to-do");
    expect(PERSON_RESULT_GUIDANCE).toMatch(/another agent assigned you[^.]*include the IDs/);
  });
});
