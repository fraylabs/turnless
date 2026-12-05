// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
type Principal = {
  actor: string;
  projectId: string;
  nativeThreadId?: string;
  issueLead?: string;
  /** The `boards` key of company/issues.json that gave issueLead; absent when it is the default lead. */
  issueLeadEntry?: string;
  sourceProjectId?: string;
  rosterAdministrators?: readonly string[] | ReadonlySet<string>;
  /** The caller's running native turn, for work inherited from the task it is working. */
  nativeTurnId?: string | null;
};
export type WorkItem = { issue: number; via: "explicit" | "inherited"; repairFrom?: string };
/** Whether the caller is the configured lead seat (the default lead when `lead` is undefined). Never throws. */
export function isConfiguredLead(
  principal: { readonly actor?: string; readonly nativeThreadId?: string },
  lead: string | undefined,
): boolean;
/** Message ID prefix for issue and outcome wakes. */
export const ISSUE_WAKE_PREFIX: string;
export function issueWakeSnapshot(
  store: BoardStore,
  issue: number,
  recipient: string,
  legacy: boolean,
): {
  item?: { title: string; state: string };
  comment?: { actor_name: string; body: string };
  legacyComments: Set<string>;
};
export function installIssueSchema(store: BoardStore): void;
export function listIssues(store: BoardStore, principal: Principal, input?: object): unknown;
export function readIssue(store: BoardStore, principal: Principal, issue: number | string): unknown;
export function listOutcomes(store: BoardStore, principal: Principal, input?: object): unknown;
export function resolveWorkItem(
  store: BoardStore,
  principal: Principal,
  input?: { issue?: number | string | null | undefined; parentId?: string | undefined },
  repairRun?: boolean,
  followUpFrom?: string,
): WorkItem | null;
export function linkWork(
  store: BoardStore,
  principal: Principal,
  item: WorkItem | null,
  kind: "task" | "todo" | "run" | "job",
  ref: string,
): boolean;
/** An assignment wakes the new owner only when ownership changes. */
export function executeIssueCommand(
  store: BoardStore,
  principal: Principal,
  input: { command: string; askOpener?: boolean; needsAnswerNow?: boolean; [key: string]: unknown },
): unknown;

/** Opens a normal issue or activates a published draft inside its receipt transaction. */
export function openIssue(
  store: BoardStore,
  principal: Principal,
  input: { key: string; owner?: string; title: string; body: string; [key: string]: unknown },
  onOpened?: (issue: object) => void,
): { number: number };
export function wakeWorkflowOwner(
  store: BoardStore,
  principal: Principal,
  issue: { number: number; title: string; owner: string; owner_project: string },
  eventId: string,
  body: string,
): void;
