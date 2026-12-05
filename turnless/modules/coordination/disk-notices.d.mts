// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
export const DISK_NOTICE_AUTHOR: string;
export function diskNoticeRecipient(store: BoardStore, projectId: string, nativeThreadId: string): string;
/** Queues one system message to the seat; false when a message with this ID already exists. */
export function queueDiskNotice(
  store: BoardStore,
  message: { id: string; title: string; body: string; projectId: string; nativeThreadId: string },
): boolean;
/** Active roster seats on this Board; a Board without a roster has none. */
export function activeRosterSeats(
  store: BoardStore,
): Array<{ projectId: string; threadId: string; reportsTo: string | null }>;
