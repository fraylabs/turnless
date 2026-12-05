// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
export function taskRequestDigest(projectId: string, input: unknown): string;
export function taskSummary(value: unknown): string;
/** True when a stored or wire question is for the user only. */
export function isUserOnly(question: { userOnly?: unknown } | null): boolean;
/** Install task, message delivery and missed-wake receipt tables. */
export function installTaskSchema(store: BoardStore): void;
export function bindTaskMembers(
  store: BoardStore,
  projectId: string,
  members: readonly { actor: string; nativeThreadId: string }[],
): void;
export function setTaskProjectEnabled(store: BoardStore, projectId: string, enabled: boolean): void;
export function readTask(
  store: BoardStore,
  principal: {
    actor: string;
    projectId: string;
    attachedProjectIds?: ReadonlySet<string> | readonly string[];
  },
  id: string,
): {
  id: string;
  projectId: string;
  owner: string;
  state: "queued" | "working" | "waiting" | "done";
  version: number;
  question: {
    id: string;
    text: string;
    answerer?: string;
    userOnly?: boolean;
    [key: string]: unknown;
  } | null;
  lastAnswer: string | null;
  lastAnswerBy: { actor: string; nativeThreadId: string; title: string; for: "human" } | null;
  result: string | null;
  summary: string | null;
  nextAction: string | null;
  waitForJob: string | null;
  waitForMessageFrom: string | null;
  waitForTask: string | null;
  waitForTasks?: readonly string[];
  waitingOn: {
    kind: "human" | "seat" | "task" | "job" | "children" | "event" | "unknown";
    id: string;
    label: string;
    since: string;
    stale: boolean;
    staleReason?: string;
  } | null;
  turnId: string | null;
  updatedAt: string;
  children: readonly { id: string; owner: string; state: string; result: string | null }[];
};
/** Human waits carry the Human label for the authenticated user. */
export function taskWaitingOn(
  store: BoardStore,
  task: { id: string; project_id: string; state: string; version: number; updated_at: string; question: string | null; next_action?: string | null },
): {
  kind: "human" | "seat" | "task" | "job" | "children" | "event" | "unknown";
  id: string;
  label: string;
  since: string;
  stale: boolean;
  staleReason?: string;
} | null;
/** Called inside a disposition transaction to release a verified child wait. */
export function releaseChildWait(store: BoardStore, parentId: string): void;
export function assignTask(
  store: BoardStore,
  principal: { actor: string; projectId: string; memberIds?: readonly string[] },
  input: {
    id: string;
    key: string;
    owner: string;
    title: string;
    body: string;
    summary?: string;
    parentId?: string;
  },
): {
  id: string;
  owner: string;
  state: string;
  version: number;
  summary: string | null;
  turnId: string | null;
};
export function taskEventEligibility(
  db: BoardStore["db"] | import("node:sqlite").DatabaseSync,
  eventId: string,
): { eligible: boolean; reason?: string; taskId?: string; resumeOn?: string };
/** Workflow decisions and their owner wakes are recorded together with the answer receipt. */
export function answerHumanTask(
  store: BoardStore,
  projectId: string,
  input: {
    id: string;
    key: string;
    expectedVersion: number;
    questionId: string;
    answer: string;
  },
  verifiedFallback?: string,
): unknown;

export function closeDeliveredSecretTodo(
  store: BoardStore,
  projectId: string,
  id: string,
  reason: "expired" | "deleted",
): void;

export function disposeTask(
  store: BoardStore,
  principal: { actor: string; projectId: string; memberIds?: readonly string[] },
  input: {
    id: string;
    key?: string;
    expectedVersion?: number;
    disposition?: "done" | "continuing" | "waiting";
    outcome?: "done" | "working" | "waiting";
    waitingOn?: TaskWaitingOnInput;
    then?: string;
    summary?: string;
    result?: string;
    nextAction?: string;
    progressCommits?: readonly string[];
    question?: string;
    answerer?: string;
    waitForChildren?: boolean;
    waitForJob?: string;
    waitForMessageFrom?: string;
    waitForReplyTo?: string;
    waitForTask?: string;
    waitForTasks?: readonly string[];
  },
): {
  id: string;
  version: number;
  state: string;
  summary: string | null;
  waitForJob: string | null;
  waitForMessageFrom: string | null;
  waitForTask: string | null;
  waitingOn: {
    kind: "human" | "seat" | "task" | "job" | "children" | "event" | "unknown";
    id: string;
    label: string;
    since: string;
    stale: boolean;
    staleReason?: string;
  } | null;
  question: { id: string; text: string; answerer: string | null } | null;
};

/** Wakes eligible Board tasks whose persisted remote job is terminal. */
export function releaseReadyJobWaits(
  store: BoardStore,
  projectId: string,
  resolveJob: (jobId: string) => { state: string; exitCode?: number } | null,
): number;
export function releaseReadyTaskWaits(
  store: BoardStore,
  projectId: string,
  waitedTaskId: string,
): number;
/** Wakes child and task waits whose release was missed; returns the count woken. */
export function releaseStaleTaskWaits(store: BoardStore, projectId: string): number;
export function releaseArchivedMessageWaits(
  store: BoardStore,
  projectId: string,
  actors: readonly string[],
): number;
export function releaseReadyMessageWaits(
  store: BoardStore,
  projectId: string,
  sender: string,
  recipient: string,
  messageId: string,
): number;

export function assignHumanTask(
  store: BoardStore,
  projectId: string,
  input: Parameters<typeof assignTask>[2],
  options: { memberIds: readonly string[] },
): ReturnType<typeof assignTask>;

/** The waitingOn input of task.dispose: exactly one kind. */
export type TaskWaitingOnInput =
  | { person: string; question?: string }
  | { job: string }
  | { tasks: "children" | string | readonly string[] }
  | { outside: string };
/** Maps outcome/waitingOn/then onto the older disposition fields; other input is returned as is. */
export function expandTaskDisposition<T extends Record<string, unknown>>(input: T): T;
/** The owner's derived idempotency key when task.dispose gives none. */
export function ownerDisposeKey(
  store: BoardStore,
  principal: { actor: string; projectId: string; nativeTurnId?: string | null },
  input: { id: string; key?: string },
): string;
/** "Waiting on: <who/what>" in plain words, or null when the task is not waiting. */
export function waitingOnText(
  waitingOn: { kind: string; label: string; stale: boolean; staleReason?: string } | null,
): string | null;
