// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
type Principal = { actor: string; projectId: string };
type Member = {
  actor: string;
  kind: "human" | "seat" | "link";
  projectId: string;
  name: string;
  aliases: readonly string[];
};
export function installMeetingSchema(store: BoardStore): void;
/** Creates one meeting with the resolved human display name and aliases saved at creation. */
export function createMeeting(
  store: BoardStore,
  principal: Principal,
  input: { id: string; title: string; members: readonly Member[] },
): unknown;
export function appendMeetingLine(
  store: BoardStore,
  principal: Principal,
  input: { meeting: string; messageId: string; body: string; replyTo?: string | null },
): unknown;
export function readMeeting(store: BoardStore, principal: Principal, meeting: string): unknown;
export function closeMeeting(store: BoardStore, principal: Principal, meeting: string): unknown;
export function recordMeetingDecision(
  store: BoardStore,
  principal: Principal,
  meeting: string,
  lineId: string,
): string;
export function listMeetings(store: BoardStore, principal: Principal): readonly unknown[];
export function meetingTranscript(
  store: BoardStore,
  principal: Principal,
  meeting: string,
): unknown;
export function meetingDeliveryContext(
  store: BoardStore,
  commandId: string | null,
  actor: string,
  meeting: string,
): string;
