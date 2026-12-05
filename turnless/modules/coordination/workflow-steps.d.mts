// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";

export type WorkflowHold = {
  issue: number;
  step: number;
  recordedAt: string;
  eventId: string;
  message: string;
  status: string;
};
export function workflowHold(
  db: BoardStore["db"],
  issue: number,
  actor: string,
  ref?: string,
): WorkflowHold | null;
export function workflowRepairTask(
  db: BoardStore["db"],
  issue: number,
  actor: string,
  turnId?: string | null,
): string | null;
export function workflowRunRepairFrom(
  db: BoardStore["db"],
  issue: number,
  actor: string,
  ref: string,
): string | null;
export function linkedWorkflowHold(
  db: BoardStore["db"],
  kind: "task" | "todo" | "run",
  ref: string,
  actor: string,
): WorkflowHold | null;
export function workflowBrief(db: BoardStore["db"], issue: number): string;
export function workflowState(db: BoardStore["db"], issue: number): WorkflowContext["state"] | null;
export function workflowViews(db: BoardStore["db"], issues: number[]): Map<number, object>;
export function recordStep(
  store: BoardStore,
  issue: number,
  actor: string,
  kind: string,
  text: string,
  state: object,
  operation: string,
): boolean;
type WorkflowContext = import("./workflow-actions.mjs").WorkflowContext;
export function activeWorkflowIssues(
  db: BoardStore["db"],
): Array<WorkflowContext & { projectId: string }>;
export function reportWorkflowHold(
  store: BoardStore,
  hold: WorkflowHold,
  actor: string,
  ref: string,
): void;
export function heldWorkflowTasks(
  store: BoardStore,
  projectId: string,
): Array<{ threadId: string; status: string }>;
export type WorkflowGate =
  | "publish"
  | "send"
  | "lead"
  | "open"
  | "requestReviewer"
  | "review"
  | "merge";
export function workflowStepDefinition(
  steps: ReadonlyArray<{ kind: string }>,
  index: number,
): { gate?: WorkflowGate; noGoesTo: number | null };
export function workflowGate(
  state: Pick<WorkflowContext["state"], "workflow" | "index">,
): WorkflowGate | undefined;
export const workflowStepKinds: readonly ["work", "ownerYes", "outsideYes", "conditions"];
export function workflowGateIndex(
  workflow: WorkflowContext["state"]["workflow"],
  gate: WorkflowGate,
): number;
