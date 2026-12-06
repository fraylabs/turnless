// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { test } from "node:test";
import assert from "node:assert/strict";
import { messageWakeFooter } from "../modules/coordination/message-wake.mjs";

test("an issues-only wake points to issues, not messages, task.dispose or meetings", () => {
  const footer = messageWakeFooter({
    onlyMeetings: false,
    hasIssue: true,
    messageOnly: true,
    midTurn: false,
    issuesOnly: true,
  });
  assert.match(footer, /This turn's work finishes when it ends\./);
  assert.match(footer, /Answer issues with issue\.comment\./);
  assert.match(footer, /goes on an issue \(issue\.open or issue\.comment\)/);
  assert.doesNotMatch(footer, /task\.dispose|parentId|meeting\.say|message-only/);
});

test("other Boards keep the message wake footer", () => {
  const footer = messageWakeFooter({ onlyMeetings: false, hasIssue: true, messageOnly: true });
  assert.match(footer, /No task\.dispose is needed\./);
  assert.match(footer, /Reply with message and parentId/);
  assert.match(footer, /Answer issues with issue\.comment, not message\./);
});
