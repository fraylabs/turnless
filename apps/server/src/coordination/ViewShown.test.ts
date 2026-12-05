// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { describe, expect, it } from "vite-plus/test";

import { installTaskSchema } from "../../../../turnless/modules/coordination/tasks.mjs";
import { finishDeliveryNotes, stageDeliveryNotes } from "./TaskDelivery.ts";
import {
  contextDue,
  conversationOf,
  notesDigest,
  readShown,
  shownNote,
  viewDue,
  whereYouAreEnabled,
} from "./ViewShown.ts";

describe("when the where-you-are view is due", () => {
  it("reads the native conversation from Claude and Codex resume cursors", () => {
    expect(conversationOf('{"threadId":"t3-thread","resume":"claude-session","turnCount":4}')).toBe(
      "claude-session",
    );
    expect(conversationOf('{"threadId":"codex-thread"}')).toBe("codex-thread");
    expect(conversationOf('{"threadId":"t3-thread"}')).toBe("t3-thread");
    expect(conversationOf('{"threadId":"t3-thread","resume":null}')).toBeNull();
    expect(conversationOf(null)).toBeNull();
    expect(conversationOf("not json")).toBeNull();
  });

  it("shows it once per conversation, again after a compaction or a new conversation", () => {
    const first = viewDue(undefined, { conversation: "a", compacted: "" });
    expect(first).toEqual({ show: true, record: { conversation: "a", compacted: "" } });
    // An app restart that resumes conversation "a" still holds the view.
    expect(viewDue(first.record, { conversation: "a", compacted: "" }).show).toBe(false);
    expect(viewDue(first.record, { conversation: "a", compacted: "t1" }).show).toBe(true);
    expect(viewDue(first.record, { conversation: "b", compacted: "" }).show).toBe(true);
  });

  it("lets a brand-new session adopt the conversation ID it gets after the view", () => {
    const fresh = viewDue(undefined, { conversation: null, compacted: "" });
    expect(fresh.show).toBe(true);
    const adopted = viewDue(fresh.record, { conversation: "a", compacted: "" });
    expect(adopted).toEqual({ show: false, record: { conversation: "a", compacted: "" } });
    expect(viewDue(adopted.record, { conversation: "a", compacted: "" }).show).toBe(false);
  });

  it("gives the notes in full only when the conversation hasn't seen them as they are", () => {
    const notes = notesDigest("Ship Fridays.");
    const first = contextDue(undefined, { conversation: "a", compacted: "", notes });
    expect(first).toEqual({ view: true, notes: true, record: first.record });
    const same = { conversation: "a", compacted: "", notes };
    expect(contextDue(first.record, same)).toEqual({
      view: false,
      notes: false,
      record: undefined,
    });
    // Whitespace isn't a change; an edit is, and doesn't bring the view back.
    expect(notesDigest("  Ship Fridays.\n")).toBe(notes);
    const edited = { ...same, notes: notesDigest("Ship Thursdays.") };
    expect(contextDue(first.record, edited)).toEqual({ view: false, notes: true, record: edited });
    // A compaction or a new conversation gives both again.
    expect(contextDue(first.record, { ...same, compacted: "t1" })).toMatchObject({
      view: true,
      notes: true,
    });
    expect(contextDue(first.record, { ...same, conversation: "b" })).toMatchObject({
      view: true,
      notes: true,
    });
    // A record from before notes were tracked gives them once.
    expect(contextDue({ conversation: "a", compacted: "" }, same)).toEqual({
      view: false,
      notes: true,
      record: same,
    });
  });

  it("keeps the record in the Board once the provider takes the delivery in", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "shown-"));
    const store = new BoardStore({ path: NodePath.join(root, "board.sqlite") });
    try {
      installTaskSchema(store);
      expect(readShown(store, "seat")).toBeUndefined();
      // A start that never got in keeps nothing.
      stageDeliveryNotes(store, "failed", [
        shownNote("seat", { conversation: "a", compacted: "" }),
      ]);
      finishDeliveryNotes(store, "failed", false);
      expect(readShown(store, "seat")).toBeUndefined();
      const record = { conversation: "a", compacted: "t1", notes: "0123", treePending: true };
      stageDeliveryNotes(store, "taken", [shownNote("seat", record)]);
      finishDeliveryNotes(store, "taken", true);
      expect(readShown(store, "seat")).toEqual(record);
      store.db
        .prepare("UPDATE turnless_delivery_meta SET value='{' WHERE key='where-you-are:seat'")
        .run();
      expect(readShown(store, "seat")).toBeUndefined();
      expect(whereYouAreEnabled(root)).toBe(true);
      NodeFS.writeFileSync(NodePath.join(root, "where-you-are.json"), '{"enabled": false}');
      expect(whereYouAreEnabled(root)).toBe(false);
    } finally {
      store.close();
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
