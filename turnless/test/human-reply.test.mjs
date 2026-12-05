// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { BoardStore } from "@turnless/board-engine";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { installWorkSchema } from "../modules/coordination/work-schema.mjs";
import { bindTaskMembers } from "../modules/coordination/tasks.mjs";
import { executeCommand } from "../modules/coordination/commands.mjs";
import { replyAsHuman } from "../modules/coordination/messages.mjs";

const { test } = NodeTest;
const assert = NodeAssert;

function fixture(t) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-human-reply-"));
  const store = new BoardStore({ path: NodePath.join(dir, "board.sqlite") });
  t.after(() => {
    store.close();
    NodeFS.rmSync(dir, { recursive: true });
  });
  store.register(["agent", "owner", "human:desktop"].map((id) => ({ id, title: id })));
  installWorkSchema(store);
  const threads = [
    { id: "native-agent", projectId: "p", title: "agent" },
    { id: "native-owner", projectId: "p", title: "owner" },
  ];
  for (const thread of threads)
    bindTaskMembers(store, "p", [{ actor: thread.title, nativeThreadId: thread.id }]);
  for (const thread of threads)
    store.db
      .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
      .run("p", thread.id);
  // The agent's question to the owner, sent as the agent sends it.
  const question = executeCommand(
    store,
    { actor: "agent", projectId: "p", memberIds: ["agent", "owner"], rosterThreads: threads },
    { command: "message", to: "owner", body: "Which account should I use?" },
  );
  return { store, question };
}

test("a reply posts as the human to the message's author, once per mutation ID", (t) => {
  const { store, question } = fixture(t);
  const input = { mutationId: "m-1", parentId: question.id, body: "Use the work account." };
  const first = replyAsHuman(store, "p", input);
  assert.equal(first.delivery, "queued");
  assert.equal(first.id, "turnless-message:human-reply:m-1");
  const message = store.get(first.id);
  assert.equal(message.author, "human:desktop");
  assert.deepEqual(
    message.recipients.map((r) => r.id),
    ["agent"],
  );
  assert.equal(message.parentId, question.id);
  assert.equal(message.body, "Use the work account.");
  // A retry with the same mutation ID lands on the same message, not a second one.
  assert.deepEqual(replyAsHuman(store, "p", input), first);
  const count = store.db
    .prepare("SELECT COUNT(*) AS n FROM messages WHERE id LIKE 'turnless-message:human-reply:%'")
    .get().n;
  assert.equal(count, 1);
});

test("a reused mutation ID with different content is refused", (t) => {
  const { store, question } = fixture(t);
  replyAsHuman(store, "p", { mutationId: "m-2", parentId: question.id, body: "First" });
  assert.throws(
    () => replyAsHuman(store, "p", { mutationId: "m-2", parentId: question.id, body: "Second" }),
    /Stable ID conflicts/,
  );
});

test("a reply needs a message on this Board and only the reply fields", (t) => {
  const { store, question } = fixture(t);
  assert.throws(
    () => replyAsHuman(store, "p", { mutationId: "m-3", parentId: "missing", body: "Hi" }),
    /reply target is not on this Board/,
  );
  assert.throws(
    () => replyAsHuman(store, "p", { mutationId: "m-3", body: "Hi" }),
    /Reply needs a message/,
  );
  assert.throws(
    () =>
      replyAsHuman(store, "p", {
        mutationId: "m-3",
        parentId: question.id,
        body: "Hi",
        to: "agent",
      }),
    /Unsupported reply field/,
  );
  assert.throws(
    () => replyAsHuman(store, "p", { mutationId: "", parentId: question.id, body: "Hi" }),
    /Invalid reply mutation ID/,
  );
  assert.throws(
    () =>
      replyAsHuman(store, "p", {
        mutationId: "m-3",
        parentId: question.id,
        body: "x".repeat(16_001),
      }),
    /Invalid reply/,
  );
});
