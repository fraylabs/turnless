// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
import type { BoardMessage, BoardSchedule, WorkAssignment } from "@t3tools/contracts";
export function scheduleView(store: BoardStore, projectId?: string): BoardSchedule[];
export function taskView(
  store: BoardStore,
  id: string,
): Pick<BoardMessage, "task" | "delivery"> | undefined;

export function listAssignments(store: BoardStore, projectId: string): WorkAssignment[];
