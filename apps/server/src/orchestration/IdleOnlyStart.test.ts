import { describe, expect, it } from "vite-plus/test";
import { ThreadId, type OrchestrationThreadShell } from "@t3tools/contracts";
import {
  idleOnlyArchiveState,
  idleOnlyStartState,
  isStaleWaitingSession,
  latestMessageAdopted,
} from "./IdleOnlyStart.ts";
// Snapshot-shaped cases exercise fields omitted by the old Board preflight.
const now = "2026-09-13T19:00:00.000Z";
const thread = {
  archivedAt: null,
  session: {
    threadId: ThreadId.make("recipient"),
    status: "ready",
    activeTurnId: null,
    updatedAt: now,
  },
  latestTurn: { state: "completed", requestedAt: now, completedAt: now },
  latestUserMessageAt: now,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  backgroundLiveness: null,
} as OrchestrationThreadShell;
describe("idle-only state", () => {
  it("counts a latest message as adopted only once the session settled after its intake", () => {
    const later = "2026-09-13T19:05:00.000Z";
    const steered = {
      ...thread,
      latestTurn: { state: "error", requestedAt: now, completedAt: now },
      latestUserMessageAt: "2026-09-13T19:01:00.000Z",
      session: { ...thread.session!, status: "stopped", updatedAt: later },
    } as OrchestrationThreadShell;
    const receipt = {
      messageAt: "2026-09-13T19:01:00.000Z",
      acceptedAt: "2026-09-13T19:01:01.000Z",
    };
    expect(idleOnlyStartState(steered)).toBe("busy");
    expect(latestMessageAdopted(steered, receipt)).toBe(true);
    expect(latestMessageAdopted(steered, null)).toBe(false);
    expect(latestMessageAdopted(steered, { ...receipt, acceptedAt: later })).toBe(false);
    expect(latestMessageAdopted(steered, { ...receipt, messageAt: now })).toBe(false);
    for (const patch of [
      { session: { ...steered.session!, activeTurnId: "active" } },
      { session: { ...steered.session!, status: "running" } },
      { hasPendingUserInput: true },
      { latestUserMessageAt: null },
    ])
      expect(
        latestMessageAdopted({ ...steered, ...patch } as OrchestrationThreadShell, receipt),
      ).toBe(false);
  });
  it("recognizes only a waiting session with no active provider work as stale", () => {
    const waiting = {
      ...thread,
      session: {
        ...thread.session!,
        status: "waiting",
      } as unknown as OrchestrationThreadShell["session"],
      latestTurn: null,
    };
    expect(isStaleWaitingSession(waiting)).toBe(true);
    for (const patch of [
      { session: { ...waiting.session!, activeTurnId: "active" } },
      { latestTurn: { ...thread.latestTurn!, state: "running" as const } },
      { hasPendingApprovals: true },
      { hasPendingUserInput: true },
      { backgroundLiveness: "working" as const },
      { archivedAt: now },
      { session: { ...thread.session!, status: "ready" } },
    ]) {
      expect(isStaleWaitingSession({ ...waiting, ...patch } as OrchestrationThreadShell)).toBe(
        false,
      );
    }
  });
  it("admits only an explicitly empty fresh thread for its first normal message", () => {
    const fresh = { ...thread, session: null, latestTurn: null, latestUserMessageAt: null };
    expect(idleOnlyStartState(fresh)).toBe("idle");
    for (const patch of [
      { session: undefined },
      { latestTurn: undefined },
      { latestUserMessageAt: undefined },
      { hasPendingApprovals: undefined },
      { hasPendingUserInput: undefined },
      { backgroundLiveness: undefined },
      { session: { ...thread.session!, status: "unknown" } },
      { latestTurn: { ...thread.latestTurn!, state: "error" } },
      { latestTurn: thread.latestTurn },
      { latestUserMessageAt: now },
    ]) {
      expect(idleOnlyStartState({ ...fresh, ...patch } as OrchestrationThreadShell)).toBe(
        "unknown",
      );
    }
    for (const patch of [
      { hasPendingApprovals: true },
      { hasPendingUserInput: true },
      { backgroundLiveness: "working" as const },
      { session: { ...thread.session!, status: "starting" as const } },
      { session: { ...thread.session!, status: "running" as const } },
      { session: { ...thread.session!, activeTurnId: "active" } },
      { latestTurn: { ...thread.latestTurn!, state: "running" as const } },
    ]) {
      expect(idleOnlyStartState({ ...fresh, ...patch } as OrchestrationThreadShell)).toBe("busy");
    }
    expect(idleOnlyStartState({ ...fresh, archivedAt: now })).toBe("archived");
  });
  it("allows completed parents with a background server to receive more work", () => {
    expect(idleOnlyStartState({ ...thread, backgroundLiveness: "monitoring" })).toBe("idle");
    expect(idleOnlyArchiveState({ ...thread, backgroundLiveness: "monitoring" })).toBe("idle");
  });
  it("blocks active children, approvals and user input after parent completion", () => {
    for (const patch of [
      { backgroundLiveness: "working" as const },
      { hasPendingApprovals: true },
      { hasPendingUserInput: true },
    ]) {
      expect(idleOnlyStartState({ ...thread, ...patch })).toBe("busy");
    }
  });
  it("requires known, coherent session/turn evidence and never times out an unadopted message", () => {
    expect(idleOnlyStartState(undefined)).toBe("unknown");
    expect(idleOnlyStartState({ ...thread, session: null })).toBe("unknown");
    expect(
      idleOnlyStartState({
        ...thread,
        session: { ...thread.session!, updatedAt: "2026-09-12T00:00:00.000Z" },
      }),
    ).toBe("unknown");
    expect(
      idleOnlyStartState({ ...thread, latestTurn: { ...thread.latestTurn!, completedAt: null } }),
    ).toBe("unknown");
    expect(idleOnlyStartState({ ...thread, latestUserMessageAt: "2026-09-13T19:00:01.000Z" })).toBe(
      "busy",
    );
    expect(idleOnlyStartState({ ...thread, archivedAt: now })).toBe("archived");
    expect(idleOnlyStartState(thread)).toBe("idle");
  });
  it("archives a seat whose message never became a turn, but not one with live work", () => {
    const neverStarted = { ...thread, latestTurn: null, latestUserMessageAt: now };
    expect(idleOnlyArchiveState({ ...neverStarted, session: null })).toBe("idle");
    for (const status of ["error", "stopped", "interrupted"] as const) {
      expect(
        idleOnlyArchiveState({ ...neverStarted, session: { ...thread.session!, status } }),
      ).toBe("idle");
      expect(
        idleOnlyArchiveState({
          ...thread,
          session: { ...thread.session!, status },
          latestUserMessageAt: "2026-09-13T19:00:01.000Z",
        }),
      ).toBe("idle");
    }
    // A ready session may still adopt the message; keep it.
    expect(
      idleOnlyArchiveState({ ...thread, latestUserMessageAt: "2026-09-13T19:00:01.000Z" }),
    ).toBe("busy");
    for (const patch of [
      { session: { ...thread.session!, status: "starting" as const } },
      { session: { ...thread.session!, status: "running" as const } },
      { session: { ...thread.session!, status: "error" as const, activeTurnId: "active" } },
      { latestTurn: { ...thread.latestTurn!, state: "running" as const } },
      { hasPendingApprovals: true },
      { hasPendingUserInput: true },
      { backgroundLiveness: "working" as const },
    ]) {
      expect(idleOnlyArchiveState({ ...thread, ...patch } as OrchestrationThreadShell)).toBe(
        "busy",
      );
    }
    expect(idleOnlyArchiveState({ ...thread, archivedAt: now })).toBe("archived");
    expect(idleOnlyArchiveState(undefined)).toBe("unknown");
  });
});
