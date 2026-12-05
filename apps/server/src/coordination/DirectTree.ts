import type { BoardStore } from "@turnless/board-engine";
import { historyTreeResume, historyTreeSeats } from "../turnless/historyTree.ts";
import { readTreeShown, treeShownNote, viewDue, type Shown } from "./ViewShown.ts";

/** Prepare a tree for a non-Board provider input without acknowledging it yet. */
export function directTree(
  store: BoardStore,
  root: string,
  threadId: string,
  current: Shown,
  room: number,
) {
  if (!historyTreeSeats(root).has(threadId) || !viewDue(readTreeShown(store, threadId), current).show)
    return undefined;
  const text = historyTreeResume(root, threadId, room);
  // The short "left out to fit" notice is not a delivered tree.
  if (!text.startsWith("Your long memory (covered conversation")) return undefined;
  return { text, note: treeShownNote(threadId, current) };
}

/** Acknowledge only after the provider accepted the input containing the view. */
export function acceptDirectTree(store: BoardStore, note: { key: string; hash: string }) {
  const threadId = note.key.slice("history-tree-shown:".length);
  const previous = readTreeShown(store, threadId);
  const current = JSON.parse(note.hash) as Shown;
  // An older in-flight send must not replace a receipt from a newer compaction.
  if (previous && previous.compacted > current.compacted) return;
  store.db.prepare(
    "INSERT INTO turnless_delivery_meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
  ).run(note.key, note.hash);
}
