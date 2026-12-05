// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";

export type StepReceipt = {
  readonly key: string;
  readonly done: string;
  readonly recordedAt: string;
  readonly run?: string;
  readonly issue?: number;
};
export function installStepReceiptSchema(store: BoardStore): void;
export function reconcileStepReceipt(
  store: BoardStore,
  principal: { actor: string; projectId: string; nativeTurnId?: string | null; agentRunId?: string },
  input: { key: string; done?: string; issue?: number | string },
): { key: string; found: boolean; recorded?: boolean; receipt?: StepReceipt };
export function runReceipts(store: BoardStore, runId: string): StepReceipt[];
export function itemReceipts(store: BoardStore, issue: number): StepReceipt[];
