// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { test } from "node:test";
import assert from "node:assert/strict";
import { BoardStore } from "@turnless/board-engine";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installCoordinationSource } from "../modules/coordination/source-schema.mjs";
import { postProjectMessage } from "../modules/coordination/project-post.mjs";

test("recipient-free intake atomically binds native project, does not wake legacy consumers, and deduplicates", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "project-intake-"));
  const store = new BoardStore({ path: join(dir, "board.sqlite") });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true });
  });
  store.register([{ id: "a", title: "Agent" }]);
  store.post({ id: "old", title: "Old", body: "", author: "a", recipients: ["a"] });
  installCoordinationSource(store);
  const principal = { actor: "a", projectId: "project-a" };
  const input = { id: "new", title: "Inspect build", body: "Please review" };
  postProjectMessage(store, principal, input);
  postProjectMessage(store, principal, input);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM jobs").get().n, 0);
  assert.equal(
    store.db
      .prepare("SELECT project_id FROM turnless_coordination_messages WHERE message_id='new'")
      .get().project_id,
    "project-a",
  );
  assert.equal(
    store.db.prepare("SELECT * FROM turnless_coordination_messages WHERE message_id='old'").get(),
    undefined,
  );
  assert.throws(
    () => postProjectMessage(store, principal, { id: "old", title: "Old", body: "" }),
    /Historical/,
  );
  assert.throws(
    () => postProjectMessage(store, principal, { ...input, projectId: "other" }),
    /Unsupported/,
  );
  assert.throws(
    () => postProjectMessage(store, { ...principal, projectId: "other" }, input),
    /conflict/,
  );
  assert.throws(
    () => postProjectMessage(store, principal, { ...input, id: "reply", parentId: "old" }),
    /outside/,
  );
  store.edit("new", { editor: "a", expectedRevision: 1, body: "Changed direction" });
  assert.throws(
    () => postProjectMessage(store, principal, { ...input, id: "reply", parentId: "new" }),
    /outside/,
  );
});
