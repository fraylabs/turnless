// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { installWorkSchema } from "../modules/coordination/work-schema.mjs";
import { listAssignments } from "../modules/board/task-view.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "work-assignment-"));
  const store = new BoardStore({ path: join(root, "board.sqlite") });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  store.register([{ id: "owner", title: "Owner" }]);
  installWorkSchema(store);
  const add = (id, project = "alpha", state = "queued") => {
    store.post({ id, title: id, body: `Body ${id}`, author: "owner", recipients: ["owner"] });
    store.db
      .prepare(
        "INSERT INTO turnless_tasks(id,project_id,owner,state,version,updated_at) VALUES(?,?,'owner',?,1,'2026-09-28')",
      )
      .run(id, project, state);
  };
  return { store, add };
}

test("assignments use project scope without enrolling messages", (t) => {
  const { store, add } = fixture(t);
  add("standalone");
  add("linked-task");
  add("foreign", "beta");
  store.post({
    id: "announcement",
    title: "Announcement",
    body: "Information",
    author: "owner",
    recipients: ["owner"],
    kind: "broadcast",
  });
  const before = store.db.prepare("SELECT count(*) AS n FROM history").get().n;
  assert.deepEqual(
    listAssignments(store, "alpha")
      .map((x) => x.id)
      .sort(),
    ["linked-task", "standalone"],
  );
  assert.deepEqual(
    listAssignments(store, "beta").map((x) => x.id),
    ["foreign"],
  );
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM history").get().n, before);
});

test("explicit task links preserve hierarchy and discard cross-project relations", (t) => {
  const { store, add } = fixture(t);
  add("parent");
  add("child");
  add("foreign", "beta");
  store.db.prepare("INSERT INTO turnless_task_links VALUES(?,?)").run("child", "parent");
  store.db.prepare("INSERT INTO turnless_task_links VALUES(?,?)").run("foreign", "parent");
  const cards = listAssignments(store, "alpha");
  assert.equal(cards.find((x) => x.id === "child").parentId, "parent");
  assert.deepEqual(cards.find((x) => x.id === "parent").childIds, ["child"]);
  assert.equal(listAssignments(store, "beta")[0].parentId, null);
});

test("native task state, question, result and member binding are projected unchanged", (t) => {
  const { store, add } = fixture(t);
  add("question", "alpha", "waiting");
  add("complete", "alpha", "done");
  const question = { id: "q", text: "Need an answer", answerer: "human" };
  store.db
    .prepare(
      "UPDATE turnless_tasks SET question=?,next_action='Resume on answer' WHERE id='question'",
    )
    .run(JSON.stringify(question));
  store.db.exec("UPDATE turnless_tasks SET result='Delivered' WHERE id='complete'");
  store.db.exec("INSERT INTO turnless_task_members VALUES('alpha','owner','native-alpha')");
  store.db.exec("INSERT INTO turnless_task_members VALUES('beta','owner','native-beta')");
  const cards = listAssignments(store, "alpha");
  assert.deepEqual(cards.find((x) => x.id === "question").task.question, question);
  assert.deepEqual(cards.find((x) => x.id === "question").task.waitingOn, {
    kind: "human",
    id: "human",
    label: "Human",
    since: "2026-09-28",
    stale: false,
  });
  assert.equal(cards.find((x) => x.id === "question").task.nextAction, "Resume on answer");
  assert.equal(cards.find((x) => x.id === "complete").task.state, "done");
  assert.equal(cards.find((x) => x.id === "complete").task.result, "Delivered");
  assert.ok(cards.every((x) => x.ownerNativeThreadId === "native-alpha"));
});
