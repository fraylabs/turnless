// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
import type { WorkflowContext, WorkflowRepository } from "./workflow-actions.mjs";

export function installWorkflowSchema(store: BoardStore): void;
export function workflowQuestion(
  db: BoardStore["db"],
  taskId: string,
):
  | { kind: "definition" }
  | { kind: "draft"; id: string; version: number; privateContext: string }
  | {
      kind: "step";
      issue: number;
      index: number;
      source?: string;
      candidate?: NonNullable<WorkflowContext["state"]["candidate"]>;
      pr?: number;
      head?: string;
    }
  | null;
export function draftFor(
  store: BoardStore,
  id: string,
): {
  version: number;
  payload: { title: string; publicBody: string; repository: WorkflowRepository };
};
/** Records the company owner's decision and queues the author or proposer wake in the answer transaction. */
export function answerDraftQuestion(
  store: BoardStore,
  principal: { actor: string; projectId: string },
  questionId: string,
  question: {
    kind: "definition" | "draft";
    id?: string;
    version: number;
    digest?: string;
    change?: object;
  },
  answer: string,
): void;
