// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";

type MessageRow = {
  message_id: string;
  recipient: string;
  metadata: string | null;
  urgent: number;
  author: string;
  sender_title: string | null;
  sender_id: string;
  title: string;
  body: string;
};
type Group = {
  rows: Array<Omit<MessageRow, "metadata"> & { metadata: Record<string, unknown> }>;
  issue: number | null;
  meeting: string | null;
  urgent: boolean;
};
export const DELIVERY_INPUT_ROOM: number;
export const MESSAGE_WAKE_HEADING: string;
export function fitWakeText(
  text: string,
  room: number,
  suffix: string,
  measure?: (text: string) => number,
): string;
export function groupMessageWakes(rows: MessageRow[]): Group[];
export function renderMessageWake(
  store: BoardStore,
  group: Group,
): { text: string; suffix: string; urgentComments?: Group["rows"] };
export function messageWakeFooter(options: {
  onlyMeetings: boolean;
  hasIssue: boolean;
  messageOnly?: boolean;
  midTurn?: boolean;
  /** The Board runs work as issues alone: no message, task.dispose or meeting hints. */
  issuesOnly?: boolean;
}): string;
export function missedWakeLine(row: {
  issue: number | null;
  title: string;
  message_id: string;
}): string;
