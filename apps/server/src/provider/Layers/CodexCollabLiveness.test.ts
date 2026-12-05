import { describe, expect, it } from "vite-plus/test";
import { EventId, ProviderDriverKind, ThreadId } from "@t3tools/contracts";
import { mapCollabAgentEvent } from "./CodexAdapter.ts";
import * as ThreadBackgroundLiveness from "../../orchestration/ThreadBackgroundLiveness.ts";

const threadId = ThreadId.make("parent");
function harness() {
  const liveness = ThreadBackgroundLiveness.make();
  const feed = (method: string, payload: Record<string, unknown>, child = "child") => {
    const events = mapCollabAgentEvent(
      {
        id: EventId.make("event"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId,
        createdAt: "2026-09-14T07:07:59.190Z",
        method,
        payload: { agentThreadId: child, ...payload },
      },
      threadId,
    );
    for (const event of events) {
      if (
        event.type !== "task.started" &&
        event.type !== "task.updated" &&
        event.type !== "task.progress"
      )
        continue;
      liveness.recordTaskLiveness({
        threadId,
        taskId: event.payload.taskId,
        taskType: undefined,
        status: "status" in event.payload ? event.payload.status : undefined,
        kind:
          event.type === "task.started"
            ? "started"
            : event.type === "task.updated"
              ? "updated"
              : "progress",
      });
    }
    return events;
  };
  return { feed, state: () => liveness.getThreadBackgroundLiveness(threadId) };
}

describe("Codex child liveness", () => {
  it("keeps duplicate completed activity idle after the captured completion ordering", () => {
    const { feed, state } = harness();
    feed("collabAgent/started", {});
    expect(state()).toBe("working");
    // Actual incident: completed activity, idle status, turn completion,
    // duplicate completed activity. Previously the final row became running.
    for (const activityKind of ["completed", "completed"]) {
      const events = feed("collabAgent/activity", { activityKind });
      expect(events[0]?.payload).toMatchObject({ status: "idle" });
      expect(state()).toBeNull();
      feed("collabAgent/statusChanged", { status: { type: "idle" } });
      feed("collabAgent/turnCompleted", { turn: { status: "completed" } });
    }
    feed("collabAgent/tokenUsage", { tokenUsage: { total: { totalTokens: 123 } } });
    feed("collabAgent/item", { item: { type: "agentMessage" } });
    feed("collabAgent/activity", { activityKind: "future-metadata" });
    expect(state()).toBeNull();
  });

  it("resumes on a genuine child start and retains independent nested work", () => {
    const { feed, state } = harness();
    feed("collabAgent/started", {});
    feed("collabAgent/started", { parentThreadId: "child" }, "nested");
    feed("collabAgent/activity", { activityKind: "completed" });
    expect(state()).toBe("working");
    feed("collabAgent/turnCompleted", { turn: { status: "completed" } }, "nested");
    expect(state()).toBeNull();
    // Parent reads emit interacted too, so only a child lifecycle start proves work.
    feed("collabAgent/activity", { activityKind: "interacted" });
    expect(state()).toBeNull();
    feed("collabAgent/turnStarted", {});
    expect(state()).toBe("working");
    feed("collabAgent/turnCompleted", { turn: { status: "completed" } });
    expect(state()).toBeNull();
    feed("collabAgent/turnStarted", {});
    expect(state()).toBe("working");
  });
});
