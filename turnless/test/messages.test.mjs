// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { test } from "node:test";
import assert from "node:assert/strict";
import { BoardStore } from "@turnless/board-engine";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installWorkSchema } from "../modules/coordination/work-schema.mjs";
import { bindTaskMembers } from "../modules/coordination/tasks.mjs";
import { executeCommand } from "../modules/coordination/commands.mjs";

test("messages resolve aliases, default replies, deduplicate and explain recipient refusals", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "turnless-messages-"));
  const store = new BoardStore({ path: join(dir, "board.sqlite") });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true });
  });
  store.register(["a", "b", "c", "d", "old"].map((id) => ({ id, title: id })));
  installWorkSchema(store);
  const threads = [
    { id: "native-a", projectId: "p", title: "a" },
    { id: "native-b", projectId: "p", title: "b" },
    { id: "native-c", projectId: "q", title: "c" },
    { id: "native-d", projectId: "other", title: "d" },
    { id: "native-old", projectId: "p", title: "old", archivedAt: "2026-10-03" },
  ];
  for (const thread of threads)
    bindTaskMembers(store, thread.projectId, [{ actor: thread.title, nativeThreadId: thread.id }]);
  for (const thread of threads)
    store.db
      .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
      .run(thread.projectId, thread.id);
  const principal = {
    actor: "a",
    projectId: "p",
    memberIds: ["a", "b"],
    rosterThreads: threads,
    attachedProjectIds: new Set(["p", "q"]),
  };
  const send = (input, who = principal) =>
    executeCommand(store, who, { command: "message", ...input });
  const sent = send({ to: "b", body: "Hello\nDetails" });
  assert.deepEqual(send({ to: "native-b", body: "Hello\nDetails" }), sent);
  assert.equal(sent.to, "native-b");
  assert.equal(store.get(sent.id).title, "Hello");
  assert.deepEqual(
    store.get(sent.id).recipients.map((r) => r.id),
    ["b"],
  );
  assert.equal(
    send({ parentId: sent.id, body: "Thanks" }, { ...principal, actor: "b" }).to,
    "native-a",
  );
  assert.throws(() => send({ parentId: sent.id, body: "My own reply" }), /that message is yours/);
  assert.throws(() => send({ to: "unknown", body: "Hi" }), /unknown member/);
  assert.throws(() => send({ to: "old", body: "Hi" }), /archived/);
  assert.throws(() => send({ to: "d", body: "Hi" }), /another Board/);
  const cross = send({ to: "c", body: "Cross project" }, principal);
  assert.equal(
    store.db
      .prepare("SELECT project_id FROM turnless_message_deliveries WHERE message_id=?")
      .get(cross.id).project_id,
    "q",
  );
  const c = { ...principal, actor: "c", projectId: "q" };
  assert.equal(executeCommand(store, c, { command: "read", id: cross.id }).body, "Cross project");
  assert.equal(send({ parentId: cross.id, body: "Cross reply" }, c).to, "native-a");
  assert.throws(() => send({ id: sent.id, to: "b", body: "Different" }), /conflicts/);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM jobs").get().n, 0);
});
