// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";

export const MAX_RETRIES: number;
export const CONTINUE_NOTE: string;
export interface NextDelivery {
  eventId: string;
  taskId: string;
  owner: string;
  threadId: string;
  reason: string;
}
export interface StartedDelivery {
  eventId: string;
  taskId: string;
  owner: string;
  reason: string;
  threadId: string | null;
  turnId: string | null;
  messageId: string | null;
  startedAt: string | null;
}
export type DeliveryOutcome =
  | { state: "queued"; taskId: string; retries?: number }
  | { state: "blocked"; taskId: string; answerer: string; cause: string }
  | { state: "escalated"; taskId: string; cause: string }
  | { state: "done"; taskId: string }
  | null;
export function nextDeliveries(store: BoardStore, projectId: string): NextDelivery[];
export function beginDelivery(
  store: BoardStore,
  eventId: string,
): {
  eventId: string;
  taskId: string;
  version: number;
  reason: string;
  commandId: string;
  messageId: string;
} | null;
export function deliveryPrompt(
  store: BoardStore,
  eventId: string,
  options?: { finishes?: boolean },
): string;
export const FINISHED_RESULT: string;
export function bindDeliveryTurn(store: BoardStore, eventId: string, turnId: string): boolean;
export function bindOwnerTurn(
  store: BoardStore,
  taskId: string,
  owner: string,
  turnId: string,
): boolean;
export function refuseDelivery(
  store: BoardStore,
  eventId: string,
  options: { cause: string; counts?: boolean; revivable?: boolean; completed?: boolean },
): DeliveryOutcome;
export function startedDeliveries(store: BoardStore, projectId: string): StartedDelivery[];
export function endDelivery(
  store: BoardStore,
  eventId: string,
  options: {
    cause: string;
    counts?: boolean;
    revivable?: boolean;
    completed?: boolean;
    finishes?: boolean;
  },
): DeliveryOutcome;
export function recoverDeliveries(
  store: BoardStore,
  projectId: string,
  options?: { preserveEventIds?: ReadonlyArray<string> },
): DeliveryOutcome[];

/** SQL over a message delivery row `d`: true when it wakes its idle recipient. */
export const WAKES_RECIPIENT: string;
export function nextMessageDeliveries(
  store: BoardStore,
  projectId: string,
): { owner: string; threadId: string | null }[];
export function urgentMessageRecipients(
  store: BoardStore,
  projectId: string,
): { owner: string; threadId: string | null }[];
export function demoteUrgentDelivery(store: BoardStore, commandId: string, cause: string): void;
export function beginMessageDelivery(
  store: BoardStore,
  projectId: string,
  recipient: string,
  commandId?: string | null,
  options?: {
    room?: number;
    measure?: (text: string) => number;
    messageOnly?: boolean;
    midTurn?: boolean;
    issuesOnly?: boolean;
  },
): { commandId: string; messageId: string; text: string } | null;
export function pendingMessageDeliveries(
  store: BoardStore,
  projectId: string,
): { commandId: string; owner: string; threadId: string | null; startedAt: string }[];
export function settleMessageDelivery(store: BoardStore, commandId: string): void;
export function failMessageDelivery(
  store: BoardStore,
  commandId: string,
  options: { cause: string; counts?: boolean },
): void;
export function bounceMessage(
  store: BoardStore,
  messageId: string,
  cause: string,
  options?: { recipientGone?: boolean },
): void;
