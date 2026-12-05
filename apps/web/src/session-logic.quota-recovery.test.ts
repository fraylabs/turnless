import { EventId, type OrchestrationThreadActivity } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { deriveWorkLogEntries } from "./session-logic";
import { workEntryDisplayLabel } from "./components/chat/MessagesTimeline.logic";

describe("quota recovery status in the shared desktop and web work log", () => {
  it.each([
    [
      "no-capacity",
      "No compatible OpenAI account has capacity. Limits reset by 2026-09-16T00:00:00Z.",
    ],
    ["unavailable", "Automatic quota recovery is waiting for fresh account capacity evidence."],
    [
      "selected",
      "OpenAI account switched for the next turn. Model, reasoning and history are preserved.",
    ],
  ])("keeps %s visible without an associated model turn", (status, summary) => {
    const activity: OrchestrationThreadActivity = {
      id: EventId.make(`quota-status:${status}`),
      createdAt: "2026-09-15T00:00:00.000Z",
      kind: "quota.recovery",
      tone: status === "selected" ? "info" : "error",
      summary,
      payload: { status },
      turnId: null,
    };
    const entries = deriveWorkLogEntries([activity]);
    expect(entries).toHaveLength(1);
    expect(workEntryDisplayLabel(entries[0]!, undefined)).toBe(summary);
    expect(entries[0]?.turnId).toBeNull();
  });
});
