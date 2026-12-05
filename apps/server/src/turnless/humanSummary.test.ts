// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { describe, expect, it } from "vite-plus/test";
import type { TurnlessHumanSnapshot } from "@t3tools/contracts";

import { summaryOf } from "./HumanSnapshotService.ts";

const ready = (taskTitle: string, lastActiveAt: string | null = null) =>
  ({
    status: "ready",
    context: { epoch: "e" },
    revision: `full-${taskTitle}`,
    capturedAt: "2026-10-06T00:00:00.000Z",
    projects: [{ projectId: "p", name: "P", unavailable: null }],
    agents: [{ threadId: "a", name: "Agent", lastActiveAt }],
    inbox: [],
    health: { summary: "Delivering", problem: false, known: true, fix: null },
    work: { tasks: [{ title: taskTitle }], queues: [] },
    outcomes: [{ title: taskTitle }],
    unsupported: [],
  }) as unknown as TurnlessHumanSnapshot;

describe("phone summary of the human snapshot", () => {
  it("drops work and outcomes, and its revision ignores them", () => {
    const a = summaryOf(ready("one"));
    const b = summaryOf(ready("two"));
    if (a.status !== "ready" || b.status !== "ready") throw Error("expected ready");
    expect(a.work).toEqual({ tasks: [], queues: [] });
    expect(a.outcomes).toEqual([]);
    expect(a.projects).toHaveLength(1);
    // A task change elsewhere doesn't change what the phone shows, so no refetch.
    expect(a.revision).toBe(b.revision);
    expect(a.revision).not.toBe("full-one");
  });

  it("ignores agents' last-active time, which moves on every turn", () => {
    const a = summaryOf(ready("one", "2026-10-06T00:00:00.000Z"));
    const b = summaryOf(ready("one", "2026-10-06T00:05:00.000Z"));
    if (a.status !== "ready" || b.status !== "ready") throw Error("expected ready");
    expect(a.revision).toBe(b.revision);
  });

  it("passes unavailable snapshots through", () => {
    const unavailable = { status: "unavailable", context: { epoch: "e" }, reason: "x" } as never;
    expect(summaryOf(unavailable)).toBe(unavailable);
  });
});
