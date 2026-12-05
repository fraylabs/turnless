// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
import type { RosterThread } from "./roster.mjs";
type Context = {
  rosterThreads: readonly RosterThread[];
  attachedProjectIds: ReadonlySet<string>;
  companyRoot?: string;
  meetingLink?: { alias: string; actor: string; title: string };
};
export function humanMeetingStart(
  store: BoardStore,
  projectId: string,
  input: { mutationId: string; title: string; members: readonly string[] },
  context: Context,
): unknown;
export function humanMeetingSay(
  store: BoardStore,
  projectId: string,
  input: { mutationId: string; meeting: string; body: string; replyTo?: string },
): unknown;
export function humanMeetingClose(store: BoardStore, projectId: string, meeting: string): unknown;
export function humanMeetingDecision(
  store: BoardStore,
  projectId: string,
  meeting: string,
  line: string,
): string;
export function humanMeetingRooms(store: BoardStore): readonly unknown[];
export function humanMeetingTranscript(
  store: BoardStore,
  projectId: string,
  meeting: string,
): unknown;
/** Find mentions of the human alias stored with the meeting, including older aliases. */
export function humanMeetingMentions(
  store: BoardStore,
  projectId: string,
): readonly { id: string; meetingId: string; projectId: string; title: string; author: string }[];
