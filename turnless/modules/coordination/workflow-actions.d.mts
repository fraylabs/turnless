// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";

export type WorkflowRepository = { slug: string; id: string };
export type GitHubSeat = {
  seat: string;
  actor: string;
  login: string;
  vaultPath: string;
  techLead: string;
  reviewer: string;
  reviewBot: string;
};
export type PublicationReceipt = { repositoryId: string; number: number; url: string };
export type WorkflowPrincipal = { actor: string; projectId: string };
export function beginWorkflowPublication(
  store: BoardStore,
  principal: WorkflowPrincipal,
  id: string,
  reserve?: boolean,
):
  | { receipt: PublicationReceipt & { issue: number } }
  | {
      reconcile: boolean;
      at: string;
      draft: {
        id: string;
        approval: string;
        payload: {
          repository: WorkflowRepository;
          workflow: { github: GitHubSeat };
          title: string;
          publicBody: string;
        };
      };
    };
export function finishWorkflowPublication(
  store: BoardStore,
  principal: WorkflowPrincipal,
  id: string,
  receipt: PublicationReceipt,
  openIssue: typeof import("./issues.mjs").openIssue,
  at: string,
): PublicationReceipt & { issue: number };

export type WorkflowAction = "read" | "open" | "requestReviewer" | "merge";
export const WORKFLOW_GITHUB_GRACE_MS: number;
export function workflowOperationIncludes(startedAt: string, at: string): boolean;
export type WorkflowRequestEvent = { id: string; at: string; actorLogin: string | undefined };
export function isWorkflowRequest(
  request: WorkflowRequestEvent,
  login: string,
  startedAt: string,
  receipts: ReadonlySet<string>,
): boolean;
export type WorkflowPull = {
  number: number;
  repositoryId: string;
  headRepositoryId: string;
  headRef: string;
  head: string;
  url: string;
  createdAt: string;
  mergedAt: string | null;
  requests: ReadonlyArray<WorkflowRequestEvent>;
  matchesWorkflowOpen?: boolean;
};
export type WorkflowReview = {
  id: string;
  at: string;
  head: string;
  state: string;
  brief: string;
  url: string;
};
export type WorkflowContext = {
  issue: number;
  state: {
    workflow: {
      github: GitHubSeat;
      steps?: ReadonlyArray<{
        kind: "work" | "ownerYes" | "outsideYes" | "conditions";
        gate?: import("./workflow-steps.mjs").WorkflowGate;
      }>;
    };
    repository: WorkflowRepository;
    headRepository: WorkflowRepository;
    headRef: string;
    index: number;
    phase: "working" | "waiting" | "complete";
    recordedAt: string;
    eventId: string;
    pull?: WorkflowPull;
    approval?: string | null;
    readiness?: { head: string; round: number } | null;
    externalMerge?: boolean;
    candidate?: { head: string; title: string; body: string; marker: string };
    head?: string;
    headObservedAt?: string;
    rejectedHead?: string;
    round?: number;
    confirmedReadiness?: { head: string; round: number; source: string };
    mergeGrant?: { head: string; at: string; pr: number; round: number };
    mergeResult?: { merged: boolean; reason?: string };
  };
};
export type WorkflowOperation = { id: string; at: string; reconcile: boolean };
export function workflowActionContext(
  store: BoardStore,
  principal: WorkflowPrincipal,
  ref: string | number,
  action: WorkflowAction,
): WorkflowContext;
export function pendingWorkflowMerge(
  store: BoardStore,
  context: WorkflowContext,
): WorkflowOperation | null;
export function pendingWorkflowAction(
  store: BoardStore,
  context: WorkflowContext,
  action: Exclude<WorkflowAction, "read">,
): WorkflowOperation | null;
export function reserveWorkflowAction(
  store: BoardStore,
  principal: WorkflowPrincipal,
  previous: WorkflowContext,
  action: Exclude<WorkflowAction, "read">,
): WorkflowOperation;
export function settleWorkflowAction(
  store: BoardStore,
  principal: WorkflowPrincipal,
  previous: WorkflowContext,
  action: Exclude<WorkflowAction, "read">,
  operation: WorkflowOperation,
  receipt: object,
): unknown;
export type WorkflowReadiness = { kind: "pending" } | { kind: "failed"; reason: string };
/** Includes requests observed while retiring a pending operation on a newer head. */
export function workflowRequestReceipts(
  store: BoardStore,
  issue: number,
  pullNumber: number,
): ReadonlySet<string>;
export function observeWorkflowPulls(
  store: BoardStore,
  principal: WorkflowPrincipal,
  previous: WorkflowContext,
  facts: {
    pulls: ReadonlyArray<WorkflowPull>;
    observedAt?: number;
    review?: WorkflowReview;
    readable?: boolean;
    readiness?: WorkflowReadiness | null;
  },
): { issue: number; step: number };
export function recordWorkflowReadFailure(
  store: BoardStore,
  principal: WorkflowPrincipal,
  previous: WorkflowContext,
): void;
export function workflowFallbackContext(
  store: BoardStore,
  task: string,
  answer: string,
): WorkflowContext | null;
export function rejectWorkflowPublication(
  store: BoardStore,
  principal: WorkflowPrincipal,
  id: string,
  at: string,
): void;
export function rejectWorkflowAction(
  store: BoardStore,
  principal: WorkflowPrincipal,
  previous: WorkflowContext,
  action: Exclude<WorkflowAction, "read">,
  operation: WorkflowOperation,
  reason: string,
): void;
