// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
export function humanIssueList(
  store: BoardStore,
  input?: { state?: "open" | "closed" | "all"; search?: string },
): unknown;
export function humanIssueRead(store: BoardStore, issue: number | string): unknown;
