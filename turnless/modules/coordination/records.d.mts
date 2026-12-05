// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
export function decisionFromMeetingLine(store: BoardStore, input: { meeting: string; line: string; author: string; text: string; projectId: string }): string;
export function installDecisionSchema(store: BoardStore): void;
export function ownerDisplayName(store: BoardStore): string;
export interface Decision {
  id: string;
  text: string;
  decidedBy: string;
  decidedAt: string;
  scope: string;
  source: string | null;
  question?: string;
  rule?: true;
  heading?: string;
  replaces?: string;
  supersededBy?: string;
}
export function recordDecision(store: BoardStore, principal: unknown, input: unknown): Decision;
/** Current plain decisions for the company and this project since `since`, oldest first. */
export function decisionsSince(store: BoardStore, projectId: string, since: string): Decision[];
export function companyRules(
  store: BoardStore,
): Array<{ heading: string; rules: Array<{ id: string; text: string }> }>;
export function companyBasicsText(
  intro: string,
  groups: ReadonlyArray<{ heading: string; rules: ReadonlyArray<{ text: string }> }>,
): string;
export function decisionFromAnswer(
  store: BoardStore,
  task: unknown,
  answer: string,
  delegate: string | null,
): void;
export function listDecisions(store: BoardStore, principal: unknown, input?: unknown): Decision[];
export function searchRecord(
  store: BoardStore,
  principal: unknown,
  input?: unknown,
): {
  results: Array<{ kind: "task" | "message" | "decision"; id: string; date: string; text: string }>;
  omitted?: number;
  hint?: string;
};
export function whereYouAre(
  store: BoardStore,
  who: { actor?: string; nativeThreadId?: string; projectId?: string },
): string;
export function whereYouAreView(
  store: BoardStore,
  who: { actor?: string; nativeThreadId?: string; projectId?: string },
  seen?: ReadonlyArray<string>,
  room?: number,
): { text: string; seen: string[] };
export function boardDecisions(
  store: BoardStore,
  input?: { includeSuperseded?: boolean },
): Array<Decision & { byHuman: boolean; viaName?: string }>;
export function searchBoard(
  store: BoardStore,
  input?: { query?: string; kind?: "task" | "message" | "decision" },
): {
  results: Array<{
    kind: "task" | "message" | "decision";
    id: string;
    date: string;
    text: string;
    threadId: string | null;
    title?: string;
    state?: string;
    byHuman?: boolean;
    from?: MemoryPerson | null;
    to?: MemoryPerson | null;
    snippet?: string;
  }>;
  omitted?: number;
};
export interface MemoryPerson {
  name: string;
  threadId: string | null;
}
export interface MemoryView {
  working: MemoryOpenTask[];
  waiting: MemoryOpenTask[];
  queued: MemoryOpenTask[];
  handed: Array<{ title: string; state: string; at: string; count: number; owner: MemoryPerson }>;
  finished: Array<{ title: string; result: string; at: string }>;
  answers: Array<{ title: string; answer: string; at: string }>;
  decisions: Array<{ id: string; text: string; byHuman: boolean; decidedAt: string }>;
}
export interface MemoryOpenTask {
  title: string;
  state: string;
  at: string;
  waitingOn: { human: true } | { human: false; name: string; threadId: string | null } | null;
}
export function memoryView(
  store: BoardStore,
  who: { actor?: string; nativeThreadId?: string; projectId?: string },
): MemoryView;
