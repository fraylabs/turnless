// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { installRosterSchema } from "../modules/coordination/roster.mjs";
import {
  LOOK_FAMILIES,
  assignLook,
  backfillLooks,
  chooseLook,
  readLooks,
} from "../modules/coordination/looks.mjs";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-looks-")));
  const store = new BoardStore({ path: join(root, "board.sqlite") });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true });
  });
  installRosterSchema(store);
  const hire = (id) => {
    store.db
      .prepare(
        "INSERT INTO turnless_agent_roster(project_id,native_thread_id,role,reports_to,lifecycle,version) VALUES('p',?,null,null,'active',1)",
      )
      .run(id);
    return assignLook(store, "p", id);
  };
  return { store, hire };
}

test("a team of up to six never shares a colour family", (t) => {
  const { hire } = fixture(t);
  const looks = Array.from({ length: LOOK_FAMILIES }, (_, i) => hire(`agent-${i}`));
  assert.equal(new Set(looks.map((look) => look.family)).size, LOOK_FAMILIES);
});

test("a seventh hire shares a family but not a family and shape", (t) => {
  const { hire } = fixture(t);
  const looks = Array.from({ length: LOOK_FAMILIES + 1 }, (_, i) => hire(`agent-${i}`));
  const keys = looks.map((look) => `${look.family}/${look.shape}`);
  assert.equal(new Set(keys).size, keys.length);
});

test("a retry keeps the first look, and archived members free their family", (t) => {
  const { store, hire } = fixture(t);
  const first = hire("a");
  assert.deepEqual(assignLook(store, "p", "a"), first);
  store.db
    .prepare("UPDATE turnless_agent_roster SET lifecycle='archived' WHERE native_thread_id='a'")
    .run();
  assert.equal(readLooks(store).size, 0);
});

test("choosing is deterministic for the same team and seed", () => {
  const used = [
    { family: 0, shape: 0 },
    { family: 1, shape: 2 },
  ];
  assert.deepEqual(chooseLook(used, "x"), chooseLook(used, "x"));
  assert.ok(![0, 1].includes(chooseLook(used, "x").family));
});

test("a member enrolled without a look gets one stored once, and keeps it after hires", (t) => {
  const { store, hire } = fixture(t);
  store.db
    .prepare(
      "INSERT INTO turnless_agent_roster(project_id,native_thread_id,role,reports_to,lifecycle,version) VALUES('p','owner','owner','owner','active',1)",
    )
    .run();
  assert.equal(backfillLooks(store), 1);
  const owner = readLooks(store).get("owner");
  hire("first-hire");
  hire("second-hire");
  assert.deepEqual(readLooks(store).get("owner"), owner);
  assert.equal(backfillLooks(store), 0);
});

test("the backfill makes the app's own choice, off members counted", (t) => {
  const { store } = fixture(t);
  const ids = ["d", "b", "a", "c", "e", "g", "f"];
  for (const id of ids)
    store.db
      .prepare(
        "INSERT INTO turnless_agent_roster(project_id,native_thread_id,role,reports_to,lifecycle,version) VALUES('p',?,null,null,?,1)",
      )
      .run(id, id === "b" ? "archived" : "active");
  backfillLooks(store);
  // The app (teamLooks) chooses in thread-ID order, counting every member's look.
  const expected = new Map();
  for (const id of ids.toSorted()) expected.set(id, chooseLook([...expected.values()], id));
  assert.deepEqual(readLooks(store, { includeOff: true }), expected);
});
