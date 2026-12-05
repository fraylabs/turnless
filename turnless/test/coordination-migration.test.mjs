// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
const { test } = NodeTest;
const assert = NodeAssert;
const { mkdtempSync, rmSync } = NodeFS;
const { tmpdir } = NodeOS;
const { join } = NodePath;
import { BoardStore } from "@turnless/board-engine";
import { installCoordinationSource } from "../modules/coordination/source-schema.mjs";
import { installTaskSchema, setTaskProjectEnabled } from "../modules/coordination/tasks.mjs";
import { resolveTaskProject } from "../modules/coordination/task-scope.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "turnless-migration-"));
  const store = new BoardStore({ path: join(dir, "board.sqlite") });
  store.register(["sender", "owner", "stranger"].map((id) => ({ id, title: id })));
  installCoordinationSource(store);
  installTaskSchema(store);
  for (const id of ["a", "b"]) setTaskProjectEnabled(store, id, true);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true });
  });
  return { store };
}

test("company tasks use active Board membership and task-enabled projects without routes", (t) => {
  const { store } = fixture(t);
  const scope = {
    projectId: "a",
    actor: "sender",
    members: [
      { actor: "sender", projectId: "a" },
      { actor: "owner", projectId: "b" },
    ],
  };
  const input = { command: "task.assign", owner: "owner" };
  assert.equal(resolveTaskProject(store, scope, input), "b");
  assert.equal(
    resolveTaskProject(
      store,
      { ...scope, projectId: "b", actor: "owner" },
      { ...input, owner: "sender" },
    ),
    "a",
  );
  setTaskProjectEnabled(store, "b", false);
  assert.throws(() => resolveTaskProject(store, scope, input), /not enabled/);
  setTaskProjectEnabled(store, "b", true);
  assert.throws(
    () => resolveTaskProject(store, { ...scope, members: scope.members.slice(0, 1) }, input),
    /not an active/,
  );
  assert.equal(resolveTaskProject(store, scope, { ...input, parentId: "parent" }), "b");
});

test("company task history remains readable when its project has no active workers", (t) => {
  const { store } = fixture(t);
  store.post({ id: "finished", title: "Finished", body: "Result", author: "sender", recipients: ["owner"] });
  store.db.prepare("INSERT INTO turnless_tasks(id,project_id,owner,state,version,updated_at) VALUES('finished','b','owner','done',1,?)").run(store.now());
  const scope = { projectId: "a", members: [{ actor: "sender", projectId: "a" }], attachedProjectIds: new Set(["a", "b"]) };
  assert.equal(resolveTaskProject(store, scope, { command: "task.get", id: "finished" }), "b");
  assert.equal(resolveTaskProject(store, scope, { command: "read", id: "finished" }), "b");
});
