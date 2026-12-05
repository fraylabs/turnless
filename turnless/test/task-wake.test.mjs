// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatTaskWake } from "../modules/coordination/task-wake.mjs";
const base = {
  event: { task_id: "sync", version: 3, reason: "answered" },
  message: {
    title: "Sync history",
    body: "Original brief. Preserve July history. " + "old context ".repeat(200),
  },
  task: { next_action: "Verify the blocking answer, then continue the existing assignment." },
  answer:
    "Installation held: ad-hoc signature. Repack using the installed identity; preserve ASAR cc3ce25b. No import occurred.",
};
test("resume gives the complete new answer without old brief or a fetch prerequisite", () => {
  const text = formatTaskWake(base);
  assert.ok(text.includes(base.answer));
  assert.ok(!text.includes(base.message.body));
  assert.ok(!text.includes("Verify the blocking answer"));
  assert.match(text, /task\.dispose\(id=sync\): outcome done/);
  assert.ok(text.length < 700);
});
test("first pickup carries complete scope, later continuation excludes stale answers", () => {
  const text = formatTaskWake({ ...base, event: { ...base.event, reason: "assigned" } });
  assert.ok(text.includes(base.message.body));
  const next = formatTaskWake({
    ...base,
    event: { ...base.event, reason: "continuing" },
    task: { next_action: "Verify reopened UI" },
  });
  assert.match(next, /Verify reopened UI/);
  assert.ok(!next.includes(base.answer));
});
test("child results arrive inline", () => {
  assert.match(
    formatTaskWake({
      ...base,
      event: { ...base.event, reason: "children-ready" },
      children: [{ id: "qa", result: "Reopen passed; 164 messages, no duplicates." }],
    }),
    /Reopen passed; 164 messages, no duplicates/,
  );
});
test("question preserves exact reply identity", () => {
  assert.match(
    formatTaskWake({
      ...base,
      event: { ...base.event, reason: "question" },
      question: { id: "q3", text: "Which identity?" },
    }),
    /questionId=q3/,
  );
});
