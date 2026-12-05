// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
export interface AgentLook {
  family: number;
  shape: number;
}
export const LOOK_FAMILIES: number;
export const LOOK_SHAPES: number;
export function installLookSchema(store: BoardStore): void;
export function readLooks(
  store: BoardStore,
  options?: { includeOff?: boolean },
): Map<string, AgentLook>;
export function chooseLook(used: ReadonlyArray<AgentLook>, seed: string): AgentLook;
export function assignLook(
  store: BoardStore,
  projectId: string,
  threadId: string,
  used?: ReadonlyArray<AgentLook> | null,
): AgentLook;
export function backfillLooks(store: BoardStore): number;
