// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
import { executeCommand } from "./commands.mjs";
export type MessageUrgency = "now" | "normal" | "fyi";
export type MessageAudience = "seat" | "seats" | "team" | "everyone";
export const AUDIENCES: ReadonlyArray<"team" | "everyone">;
export const URGENCIES: ReadonlyArray<MessageUrgency>;
export function messageUrgency(input: { urgency?: string; notify?: boolean }): MessageUrgency;
export function messageBadges(
  store: BoardStore,
  message: { id: string; kind: string; metadata?: Readonly<Record<string, unknown>> },
): { audience: MessageAudience; urgency: MessageUrgency } | null;
type SendInput = {
  id?: string;
  title?: string;
  body: string;
  parentId?: string;
  urgency?: MessageUrgency;
  notify?: boolean;
};
export function sendMessage(
  store: BoardStore,
  principal: Parameters<typeof executeCommand>[1],
  input: SendInput & { to?: string },
): { id: string; to: string; delivery: "queued" | "digest"; urgency: MessageUrgency };
export function sendMessage(
  store: BoardStore,
  principal: Parameters<typeof executeCommand>[1],
  input: SendInput & { to: ReadonlyArray<string> },
): { ids: string[]; to: string[]; delivery: "queued" | "digest"; urgency: MessageUrgency };
export function replyAsHuman(
  store: BoardStore,
  projectId: string,
  input: { mutationId: string; parentId: string; body: string },
): { id: string; to: string; delivery: "queued" | "digest"; urgency: MessageUrgency };
export function readDigest(
  store: BoardStore,
  principal: Parameters<typeof executeCommand>[1],
  input?: { since?: string; limit?: number },
): {
  groups: Array<{
    from: string;
    name: string;
    updates: Array<{ id: string; date: string; title: string; body: string; parentId?: string }>;
  }>;
  more: boolean;
};
export function queueMessage(
  store: BoardStore,
  message: {
    id: string;
    title: string;
    body: string;
    parentId?: string;
    author: string;
    recipient: string;
    projectId: string;
    senderProjectId: string;
    urgent?: boolean;
    metadata?: Readonly<Record<string, unknown>>;
  },
): void;
export function queueDigest(
  store: BoardStore,
  message: {
    id: string;
    title: string;
    body: string;
    parentId?: string;
    author: string;
    recipient: string;
    projectId: string;
    senderProjectId: string;
    metadata?: Readonly<Record<string, unknown>>;
  },
): void;
export type LinkSeat = { actor: string; standIn: string; projectId: string; title: string };
export function linkedMessageId(
  senderStandIn: string,
  recipientStandIn: string,
  key: string,
  parentId: string | null,
): string;
export function sendLinkedMessage(
  local: BoardStore,
  remote: BoardStore,
  link: { link: string; to: string; sender: LinkSeat; recipient: LinkSeat },
  input: SendInput,
): { id: string; to: string; delivery: "queued"; urgency: MessageUrgency };
export function isLinkedMessage(store: BoardStore, id: string, link: string): boolean;
export function linkBounces(store: BoardStore): string[];
export function messageBounceBody(
  title: string,
  recipient: string,
  cause: string | null | undefined,
): string;
export function linkBounceCause(store: BoardStore, id: string): string;
export function relayLinkBounce(store: BoardStore, id: string, cause?: string | null): boolean;
export function markLinkBounceRelayed(store: BoardStore, id: string): void;
