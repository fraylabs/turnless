// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";

type LinkedWork = {
  kind: string;
  ref: string;
  state: string;
  stage?: string;
  list?: { skill: string; version: number };
} & Record<string, unknown>;

export function shortLine(value: unknown): string;
export function itemWork(store: BoardStore, number: number): LinkedWork[];
export function workOpen(work: { state: string }): boolean;
export function itemWorkCounts(
  store: BoardStore,
  numbers: readonly number[],
): Map<number, { openWork: number; waitingTodo: number }>;
export function itemTimeline(
  store: BoardStore,
  issue: {
    opened_at: string;
    opener: string;
    opener_name: string;
    number: number;
    title: string;
    opened_title?: string | null;
  },
  events: ReadonlyArray<Record<string, unknown>>,
  itemEvents: ReadonlyArray<Record<string, unknown>>,
  work: readonly LinkedWork[],
): Array<Record<string, unknown>>;
