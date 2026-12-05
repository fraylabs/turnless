// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
/** Upcoming schedule information for the Board, including recurring heartbeats. */
export interface ActiveScheduleRun {
  owner: string;
  title: string;
  nextAt: string;
}
/** Returns active runs scoped to the given Board project. */
export function activeScheduleRuns(store: BoardStore, projectId: string): ActiveScheduleRun[];
