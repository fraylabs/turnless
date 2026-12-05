// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
import type { RosterPrincipal } from "./roster.mjs";
import type { MessageUrgency } from "./messages.mjs";
export const ANNOUNCEMENT_PREFIX: string;
export const ANNOUNCEMENT_COPY_PREFIX: string;
export function announce(
  store: BoardStore,
  principal: RosterPrincipal & { readonly actor: string },
  input: { key: string; title?: string; body: string; includeWorkers?: boolean; urgent?: boolean },
): { id: string; recipients: number; to: "team" | "everyone"; urgency: MessageUrgency };
export function broadcast(
  store: BoardStore,
  principal: RosterPrincipal & { readonly actor: string },
  input: {
    to: "team" | "everyone";
    key?: string;
    id?: string;
    title?: string;
    body: string;
    urgency?: MessageUrgency;
    notify?: boolean;
  },
): { id: string; recipients: number; to: "team" | "everyone"; urgency: MessageUrgency };
export function recentAnnouncements(
  store: BoardStore,
  limit?: number,
): Array<{ id: string; title: string; body: string; date: string }>;
export function withAnnouncements(
  basics: string,
  announcements: ReadonlyArray<{ body: string; date: string }>,
): string;
