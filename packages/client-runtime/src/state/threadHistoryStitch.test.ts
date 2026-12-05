import {
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationMessage,
  type OrchestrationThread,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { stitchOlderHistory } from "./threadHistoryStitch.ts";

function message(id: string, turnId: string, createdAt: string): OrchestrationMessage {
  return {
    id: id as OrchestrationMessage["id"],
    role: "assistant",
    text: `text of ${id}`,
    turnId: TurnId.make(turnId),
    streaming: false,
    createdAt,
    updatedAt: createdAt,
  };
}

function activity(id: string, turnId: string, createdAt: string) {
  return {
    id: EventId.make(id),
    tone: "tool",
    kind: "tool.completed",
    summary: id,
    payload: {},
    turnId: TurnId.make(turnId),
    createdAt,
  } as OrchestrationThread["activities"][number];
}

function checkpoint(turnId: string, turnCount: number): OrchestrationThread["checkpoints"][number] {
  return {
    turnId: TurnId.make(turnId),
    checkpointTurnCount: turnCount,
    checkpointRef:
      `checkpoint-${turnCount}` as OrchestrationThread["checkpoints"][number]["checkpointRef"],
    status: "ready",
    files: [],
    assistantMessageId: null,
    completedAt: "2026-04-01T01:00:00.000Z",
  };
}

const thread = (overrides: Partial<OrchestrationThread>): OrchestrationThread => ({
  id: ThreadId.make("thread-1"),
  projectId: ProjectId.make("project-1"),
  title: "Long thread",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: "main",
  worktreePath: null,
  latestTurn: null,
  createdAt: "2026-04-01T00:00:00.000Z",
  updatedAt: "2026-04-01T00:00:00.000Z",
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  deletedAt: null,
  messages: [],
  proposedPlans: [],
  activities: [],
  checkpoints: [],
  session: null,
  ...overrides,
});

const m1 = message("m1", "turn-1", "2026-04-01T00:00:00.000Z");
const m2 = message("m2", "turn-2", "2026-04-01T01:00:00.000Z");
const m3 = message("m3", "turn-3", "2026-04-01T02:00:00.000Z");
const m4 = message("m4", "turn-4", "2026-04-01T03:00:00.000Z");

// The reader loaded turns 1-3 (an older page plus the window); while away, turn 4 arrived
// and the resume fell back to a snapshot windowed on turns 2-4.
const loaded = thread({
  messages: [m1, m2, m3],
  activities: [
    activity("a1", "turn-1", "2026-04-01T00:00:01.000Z"),
    activity("a2", "turn-2", "2026-04-01T01:00:01.000Z"),
  ],
  checkpoints: [checkpoint("turn-1", 1), checkpoint("turn-2", 2), checkpoint("turn-3", 3)],
});
const snapshot = thread({
  title: "Renamed while away",
  messages: [m2, m3, m4],
  activities: [
    activity("a2", "turn-2", "2026-04-01T01:00:01.000Z"),
    activity("a4", "turn-4", "2026-04-01T03:00:01.000Z"),
  ],
  checkpoints: [checkpoint("turn-2", 2), checkpoint("turn-3", 3), checkpoint("turn-4", 4)],
});

describe("stitchOlderHistory", () => {
  it("keeps loaded history older than the snapshot's window", () => {
    const stitched = stitchOlderHistory(loaded, snapshot);
    expect(stitched?.messages.map((row) => row.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(stitched?.activities.map((row) => row.id)).toEqual(["a1", "a2", "a4"]);
    expect(stitched?.checkpoints.map((row) => row.turnId)).toEqual([
      "turn-1",
      "turn-2",
      "turn-3",
      "turn-4",
    ]);
  });

  it("takes everything from the boundary on, and the thread fields, from the snapshot", () => {
    const edited = { ...m3, text: "edited while away" };
    const stitched = stitchOlderHistory(loaded, { ...snapshot, messages: [m2, edited, m4] });
    expect(stitched?.title).toBe("Renamed while away");
    expect(stitched?.messages[2]).toBe(edited);
  });

  it("replaces the history when the snapshot's oldest message isn't loaded", () => {
    // A revert past m2 while disconnected: the snapshot no longer starts with a known row.
    const reverted = thread({ messages: [message("m9", "turn-9", "2026-04-01T04:00:00.000Z")] });
    expect(stitchOlderHistory(loaded, reverted)).toBeNull();
  });

  it("does nothing when no older history was loaded", () => {
    expect(stitchOlderHistory(thread({ messages: [m2, m3] }), snapshot)).toBeNull();
    expect(stitchOlderHistory(loaded, thread({ messages: [] }))).toBeNull();
  });
});
