// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
import type { RosterPrincipal } from "./roster.mjs";
export interface AgentInterruptOperation {
  actor: string;
  key: string;
  projectId: string;
  threadId: string;
  turnId: string | null;
  commandId: string;
  createdAt: string;
  ready: boolean;
  settled: boolean;
}
export function recordAgentInterrupt(
  store: BoardStore,
  principal: RosterPrincipal,
  input: { key: string; threadId: string; message?: string },
  turnId: string | null,
): AgentInterruptOperation;
export function readyAgentInterrupt(store: BoardStore, operation: AgentInterruptOperation): void;
export const INTERRUPT_STOP_MS: number;
export function settleAgentInterrupts(
  store: BoardStore,
  projectId: string,
  threads: readonly {
    id: string;
    session?: { activeTurnId: string | null } | null;
    latestTurn?: { turnId: string; state: string } | null;
  }[],
  now: number,
  dispatch: (
    type: "thread.turn.interrupt" | "thread.session.stop",
    operation: AgentInterruptOperation,
  ) => Promise<unknown>,
): Promise<void>;
