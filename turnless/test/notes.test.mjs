// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  addNote,
  listNotesVersions,
  removeNote,
  NOTES_MAX_BYTES,
  NOTES_TRUNCATED,
  NOTES_UNCHANGED,
  notesPath,
  readNotes,
  withNotes,
  writeNotes,
} from "../modules/coordination/notes.mjs";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "turnless-notes-")));
  t.after(() => rmSync(root, { recursive: true }));
  return root;
}

test("each agent has its own private notes file that writes replace", (t) => {
  const root = fixture(t);
  assert.equal(readNotes(root, "agent-a"), "");
  writeNotes(root, "agent-a", "first");
  writeNotes(root, "agent-a", "second");
  writeNotes(root, "agent-b", "other");
  assert.equal(readNotes(root, "agent-a"), "second");
  assert.equal(readNotes(root, "agent-b"), "other");
  assert.equal(statSync(notesPath(root, "agent-a")).mode & 0o777, 0o600);
  assert.equal(statSync(join(root, "notes")).mode & 0o777, 0o700);
  // Replaced versions are kept in a private history folder next to the notes.
  assert.deepEqual(readdirSync(join(root, "notes")).sort(), [
    "agent-a.md",
    "agent-b.md",
    "history",
  ]);
  assert.equal(statSync(join(root, "notes", "history")).mode & 0o777, 0o700);
  writeNotes(root, "agent-a", "");
  assert.equal(readNotes(root, "agent-a"), "");
});

test("agent IDs can never point outside the notes folder", (t) => {
  const root = fixture(t);
  for (const id of ["../escape", "a/b", "..", "import:codex:x"])
    assert.equal(dirname(notesPath(root, id)), join(root, "notes"));
  assert.throws(() => readNotes("relative", "a"), /data root/);
  assert.throws(() => readNotes(root, ""), /agent ID/);
});

test("notes over 16 KB are refused with a clear error and nothing is saved", (t) => {
  const root = fixture(t);
  writeNotes(root, "a", "kept");
  assert.equal(writeNotes(root, "a", "x".repeat(NOTES_MAX_BYTES)).bytes, NOTES_MAX_BYTES);
  assert.throws(
    () => writeNotes(root, "a", "é".repeat(NOTES_MAX_BYTES / 2 + 1)),
    /16386 bytes; the limit is 16384 bytes \(16 KB\)/,
  );
  assert.equal(readNotes(root, "a"), "x".repeat(NOTES_MAX_BYTES));
});

test("delivered notes are cut with a marker only when the file is huge", (t) => {
  const root = fixture(t);
  assert.equal(withNotes("Task", ""), "Task");
  assert.equal(withNotes("Task", "  \n"), "Task");
  // Edited outside Turnless past the limit.
  writeFileSync(notesPath((writeNotes(root, "a", ""), root), "a"), "y".repeat(40_000));
  const shown = withNotes("Task", readNotes(root, "a"));
  assert.ok(shown.includes(NOTES_TRUNCATED));
  assert.ok(shown.endsWith("\n\n---\n\nTask"));
  assert.ok(shown.length < NOTES_MAX_BYTES + 500);
});

test("a conversation that already holds the notes gets one line instead", () => {
  assert.equal(
    withNotes("Task", "Ship Fridays.", { unchanged: true }),
    `${NOTES_UNCHANGED}\n\n---\n\nTask`,
  );
  assert.match(NOTES_UNCHANGED, /notes\.read/);
  // No notes, no line.
  assert.equal(withNotes("Task", "", { unchanged: true }), "Task");
});

test("notes.add appends a dated line and notes.remove drops exactly one", (t) => {
  const root = fixture(t);
  writeNotes(root, "agent-a", "# Scratch\nKeep this.");
  const at = new Date("2026-10-28T03:00:00Z");
  assert.equal(
    addNote(root, "agent-a", "  Boat run\n rj-1 green ", at).added,
    "- 2026-10-28 Boat run rj-1 green",
  );
  addNote(root, "agent-a", "Waiting on the Owner", at);
  assert.equal(
    readNotes(root, "agent-a"),
    "# Scratch\nKeep this.\n- 2026-10-28 Boat run rj-1 green\n- 2026-10-28 Waiting on the Owner\n",
  );
  assert.throws(() => removeNote(root, "agent-a", "2026-10-28"), /2 lines contain that text/);
  assert.throws(() => removeNote(root, "agent-a", "absent"), /No line in your notes/);
  assert.equal(removeNote(root, "agent-a", "rj-1").removed, "- 2026-10-28 Boat run rj-1 green");
  assert.equal(
    readNotes(root, "agent-a"),
    "# Scratch\nKeep this.\n- 2026-10-28 Waiting on the Owner\n",
  );
  // Each change keeps the text it replaced.
  assert.equal(listNotesVersions(root, "agent-a").length, 3);
  assert.equal(addNote(root, "agent-b", "first", at).added, "- 2026-10-28 first");
  assert.equal(readNotes(root, "agent-b"), "- 2026-10-28 first\n");
});
