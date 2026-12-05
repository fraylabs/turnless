// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { BoardStore } from "@turnless/board-engine";
import { providerConversation } from "../provider/providerConversation.ts";

/**
 * What a seat's task deliveries last gave its conversation: the agent's native CLI
 * conversation (Claude's session ID, Codex's thread ID, from the provider resume
 * cursor), the latest CLI compaction at the time, the digest of the notes it saw
 * in full, and the hashes of the "where you are" lines it has seen. Kept in the
 * Board, so a resumed conversation (an app restart included) gets only what changed.
 */
export interface Shown {
  conversation: string | null;
  compacted: string;
  notes?: string;
  view?: ReadonlyArray<string>;
  treePending?: boolean;
}

export function conversationOf(resumeCursor: string | null | undefined): string | null {
  if (!resumeCursor) return null;
  try {
    return providerConversation(JSON.parse(resumeCursor));
  } catch {
    return null;
  }
}

/** 64 bits of the notes' SHA-256: enough to notice any edit. */
const NOTES_DIGEST_HEX_CHARS = 16;
export const notesDigest = (notes: string | null): string =>
  NodeCrypto.createHash("sha256")
    .update(notes?.trim() ?? "")
    .digest("hex")
    .slice(0, NOTES_DIGEST_HEX_CHARS);

/**
 * Whether this delivery needs the full view, and what to record. A conversation
 * that already started with the view, and hasn't been compacted since, still
 * holds it. A session that had no conversation ID yet when the view went in
 * adopts the first ID it gets.
 */
export function viewDue(
  previous: Shown | undefined,
  current: Shown,
): { show: boolean; record: Shown | undefined } {
  if (previous && previous.compacted === current.compacted) {
    if (previous.conversation === current.conversation) return { show: false, record: undefined };
    if (previous.conversation === null && current.conversation !== null)
      return { show: false, record: current };
  }
  return { show: true, record: current };
}

/**
 * What this task delivery gives the conversation: the view when it is due, and the
 * notes in full when the view is due or they changed since the conversation saw them
 * (otherwise a line pointing to notes.read). `record` is kept once the provider
 * takes the delivery in (see shownNote).
 */
export function contextDue(
  previous: Shown | undefined,
  current: Shown & { notes: string },
): { view: boolean; notes: boolean; record: Shown | undefined } {
  const view = viewDue(previous, current);
  const notes = view.show || previous?.notes !== current.notes;
  return { view: view.show, notes, record: view.record || notes ? current : undefined };
}

const shownKey = (threadId: string) => `where-you-are:${threadId}`;
const treeShownKey = (threadId: string) => `history-tree-shown:${threadId}`;

/** Tree receipt is separate: message-only turns do not consume the task view. */
export const treeShownNote = (threadId: string, record: Shown) => ({
  text: "", key: treeShownKey(threadId), hash: JSON.stringify({ conversation: record.conversation, compacted: record.compacted }),
});
export function readTreeShown(store: BoardStore, threadId: string): Shown | undefined {
  const row = store.db.prepare("SELECT value FROM turnless_delivery_meta WHERE key=?").get(treeShownKey(threadId)) as { value: string } | undefined;
  if (!row) return undefined;
  try {
    const record: unknown = JSON.parse(row.value);
    if (!record || typeof record !== "object") return undefined;
    const { conversation, compacted } = record as Record<string, unknown>;
    if ((conversation !== null && typeof conversation !== "string") || typeof compacted !== "string") return undefined;
    return { conversation, compacted };
  } catch { return undefined; }
}

/**
 * The record as one of the delivery's notes (see stageDeliveryNotes): kept only once
 * the provider takes the delivery in, so a start that never got in leaves the
 * conversation's record as it was and the retry gives it all again.
 */
export const shownNote = (threadId: string, record: Shown) => ({
  text: "",
  key: shownKey(threadId),
  hash: JSON.stringify(record),
});

/** On unless `where-you-are.json` in the data root says `{"enabled": false}`. */
export function whereYouAreEnabled(root: string): boolean {
  try {
    const value: unknown = JSON.parse(
      NodeFS.readFileSync(NodePath.join(root, "where-you-are.json"), "utf8"),
    );
    return !(
      value &&
      typeof value === "object" &&
      (value as { enabled?: unknown }).enabled === false
    );
  } catch {
    return true;
  }
}

export function readShown(store: BoardStore, threadId: string): Shown | undefined {
  const row = store.db
    .prepare("SELECT value FROM turnless_delivery_meta WHERE key=?")
    .get(shownKey(threadId)) as { value: string } | undefined;
  if (!row) return undefined;
  try {
    const value: unknown = JSON.parse(row.value);
    if (!value || typeof value !== "object") return undefined;
    const { conversation, compacted, notes, view, treePending } = value as Record<string, unknown>;
    if (
      (conversation !== null && typeof conversation !== "string") ||
      typeof compacted !== "string"
    )
      return undefined;
    return {
      conversation,
      compacted,
      ...(typeof notes === "string" ? { notes } : {}),
      ...(Array.isArray(view) && view.every((line) => typeof line === "string") ? { view } : {}),
      ...(treePending === true ? { treePending: true } : {}),
    };
  } catch {
    return undefined;
  }
}
