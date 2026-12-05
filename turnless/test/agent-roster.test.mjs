// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { installCoordinationSource } from "../modules/coordination/source-schema.mjs";
import { installTaskSchema, bindTaskMembers } from "../modules/coordination/tasks.mjs";
import {
  installRosterSchema,
  readRoster,
  putRoster,
  putSeat,
  readSeat,
  resolveRosterId,
  isRosterAdministrator,
  requireRosterAdministrator,
  setHumanTeamMembership,
} from "../modules/coordination/roster.mjs";
import { executeCommand } from "../modules/coordination/commands.mjs";

// Deployment-configured administrators; nothing in source names real operators.
const ROSTER_OPERATORS = [
  "00000000-0000-4000-8000-00000000000a",
  "00000000-0000-4000-8000-00000000000b",
];
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-roster-")));
  const store = new BoardStore({ path: join(root, "board.sqlite") });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true });
  });
  const threads = [
    {
      id: ROSTER_OPERATORS[0],
      projectId: "p",
      title: "Operator",
      modelSelection: { model: "gpt" },
    },
    {
      id: ROSTER_OPERATORS[1],
      projectId: "p",
      title: "Operator 2",
      modelSelection: { model: "claude" },
    },
    { id: "import:codex:old", projectId: "p", title: "Builder", modelSelection: { model: "gpt" } },
    { id: "archived", projectId: "p", title: "Archive", archivedAt: "2026-09-01" },
    { id: "foreign", projectId: "q", title: "Foreign" },
  ];
  store.register(["old", ...ROSTER_OPERATORS, "archived"].map((id) => ({ id, title: id })));
  installCoordinationSource(store);
  installTaskSchema(store);
  bindTaskMembers(store, "p", [
    { actor: "old", nativeThreadId: "import:codex:old" },
    ...ROSTER_OPERATORS.map((id) => ({ actor: id, nativeThreadId: id })),
  ]);
  installRosterSchema(store);
  const principal = {
    projectId: "p",
    nativeThreadId: ROSTER_OPERATORS[1],
    rosterThreads: threads,
    rosterAdministrators: ROSTER_OPERATORS,
  };
  const input = {
    command: "roster.put",
    id: "import:codex:old",
    expectedVersion: 0,
    key: "first",
    role: "Builder",
    reportsTo: ROSTER_OPERATORS[1],
    lifecycle: "active",
    aliases: ["builder-alias"],
  };
  return { root, store, threads, principal, input };
}
test("an administrator can update a seat's outcome; the name stays the thread title", (t) => {
  const { store, threads, principal, input } = fixture(t);
  putSeat(
    store,
    "p",
    input.id,
    { title: "Shop owner", kind: "owner", outcome: "An online shop" },
    { title: "Welcome", body: "Original brief" },
  );
  putRoster(store, principal, { ...input, seat: { outcome: "Makes and publishes games" } });
  const seat = readSeat(store, "p", input.id);
  // Seats keep no name of their own, even one stored before titles were dropped.
  assert.deepEqual(seat.seat, { kind: "owner", outcome: "Makes and publishes games" });
  assert.equal(seat.brief.body, "Original brief");
  assert.equal(
    readRoster(store, "p", threads).members.find((x) => x.id === input.id).seat.outcome,
    "Makes and publishes games",
  );
  assert.throws(
    () => putRoster(store, principal, { ...input, key: "bad", expectedVersion: 1, seat: {} }),
    /seat update/,
  );
  assert.throws(
    () =>
      putRoster(store, principal, {
        ...input,
        key: "titled",
        expectedVersion: 1,
        seat: { title: "Other name", outcome: "x" },
      }),
    /thread\.rename/,
  );
});

test("roster.put sets, keeps and clears a member's list group", (t) => {
  const { store, threads, principal, input } = fixture(t);
  const groupOf = () =>
    readRoster(store, "p", threads).members.find((member) => member.id === input.id).group;
  // Through the command, so the field is accepted end to end.
  executeCommand(store, principal, { ...input, group: "Products" });
  assert.equal(groupOf(), "Products");
  // Leaving the field out keeps the group.
  putRoster(store, principal, { ...input, key: "keep", expectedVersion: 1 });
  assert.equal(groupOf(), "Products");
  putRoster(store, principal, { ...input, key: "move", expectedVersion: 2, group: "Audience" });
  assert.equal(groupOf(), "Audience");
  assert.throws(
    () => putRoster(store, principal, { ...input, key: "bad", expectedVersion: 3, group: "" }),
    /Roster group/,
  );
  assert.throws(
    () =>
      putRoster(store, principal, {
        ...input,
        key: "long",
        expectedVersion: 3,
        group: "x".repeat(81),
      }),
    /Roster group/,
  );
  putRoster(store, principal, { ...input, key: "clear", expectedVersion: 3, group: null });
  assert.equal(groupOf(), undefined);
});

test("roster.list exposes the cached daily turn and token count on each seat", (t) => {
  const { store, threads, principal, input } = fixture(t);
  putSeat(store, "p", input.id, { kind: "worker", outcome: "Builds features" }, null);
  store.db
    .prepare("INSERT INTO turnless_delivery_meta(key,value) VALUES(?,?)")
    .run(
      `daily-seat-usage:${input.id}`,
      JSON.stringify({ day: "2026-10-22", turns: 42, tokens: 123456, alerted: false }),
    );
  assert.deepEqual(
    readRoster(store, "p", threads).members.find((member) => member.id === input.id).seat.dailyUsage,
    { day: "2026-10-22", turns: 42, tokens: 123456, alerted: false },
  );
});

test("full roster joins native title/model, excludes plain and archived chats and preserves actor aliases", (t) => {
  const { store, threads, principal, input } = fixture(t);
  const before = store.db.prepare("SELECT * FROM turnless_task_members ORDER BY actor").all();
  const r = putRoster(store, principal, input);
  assert.equal(r.version, 1);
  let roster = readRoster(store, "p", threads);
  assert.equal(roster.members.length, 3);
  assert.deepEqual(roster.members.find((x) => x.id === input.id).aliases, ["builder-alias", "old"]);
  assert.equal(
    roster.members.find((x) => x.id === "archived"),
    undefined,
  );
  threads[2].title = "Renamed";
  threads[2].modelSelection.model = "next";
  assert.equal(putRoster(store, principal, input).title, "Renamed");
  assert.equal(
    readRoster(store, "p", threads).members.find((x) => x.id === input.id).model,
    "next",
  );
  assert.equal(resolveRosterId(store, "p", "builder-alias", threads), input.id);
  assert.equal(resolveRosterId(store, "p", "old", threads), input.id);
  assert.deepEqual(
    store.db.prepare("SELECT * FROM turnless_task_members ORDER BY actor").all(),
    before,
  );
  const receipt = store.db.prepare("SELECT result FROM turnless_roster_receipts").get().result;
  assert.ok(!receipt.includes("Renamed") && !receipt.includes("model"));
});
test("version/key writes reject stale edits, key changes, unauthorized actors and identity theft", (t) => {
  const { store, threads, principal, input } = fixture(t);
  putRoster(store, principal, input);
  assert.equal(putRoster(store, principal, input).version, 1);
  assert.throws(() => putRoster(store, principal, { ...input, key: "stale" }), /version conflict/);
  assert.throws(() => putRoster(store, principal, { ...input, role: "Other" }), /key conflicts/);
  assert.throws(
    () => putRoster(store, { ...principal, nativeThreadId: "old" }, input),
    /administrators/,
  );
  assert.throws(() => putRoster(store, principal, { ...input, id: "foreign" }), /native thread/);
  assert.throws(() => putRoster(store, principal, { ...input, id: "old" }), /native thread/);
  assert.throws(
    () =>
      putRoster(store, principal, {
        ...input,
        key: "steal",
        expectedVersion: 1,
        aliases: [ROSTER_OPERATORS[0]],
      }),
    /conflicts/,
  );
  assert.throws(
    () =>
      putRoster(store, principal, {
        ...input,
        key: "cycle",
        expectedVersion: 1,
        reportsTo: input.id,
      }),
    /cycle/,
  );
  assert.throws(() => resolveRosterId(store, "q", "old", threads), /outside/);
});
test("archiving is metadata only and migration never backfills tasks or changes history", (t) => {
  const { store, principal, input, threads } = fixture(t);
  const before = store.db.prepare("SELECT * FROM history").all();
  putRoster(store, principal, { ...input, lifecycle: "archived" });
  installRosterSchema(store);
  assert.equal(
    readRoster(store, "p", threads).members.find((x) => x.id === input.id),
    undefined,
  );
  assert.deepEqual(store.db.prepare("SELECT * FROM history").all(), before);
  assert.equal(store.db.prepare("SELECT count(*) n FROM turnless_tasks").get().n, 0);
});

test("a roster-archived administrator cannot edit or reactivate itself before native archive", (t) => {
  const { store, principal, input, threads } = fixture(t);
  const administrator = principal.nativeThreadId;
  const other = { ...principal, nativeThreadId: ROSTER_OPERATORS[0] };
  const archive = {
    ...input,
    id: administrator,
    aliases: [],
    reportsTo: null,
    lifecycle: "archived",
  };
  putRoster(store, other, archive);
  assert.ok(!threads.find((thread) => thread.id === administrator).archivedAt);
  const receipts = store.db.prepare("SELECT * FROM turnless_roster_receipts").all();
  assert.throws(() => requireRosterAdministrator(store, principal), /Archived roster members/);
  assert.throws(() => putRoster(store, principal, input), /Archived roster members/);
  assert.throws(
    () =>
      putRoster(store, principal, {
        ...archive,
        key: "self-restore",
        expectedVersion: 1,
        lifecycle: "active",
      }),
    /Archived roster members/,
  );
  assert.deepEqual(store.db.prepare("SELECT * FROM turnless_roster_receipts").all(), receipts);
  putRoster(store, other, { ...archive, key: "restore", expectedVersion: 1, lifecycle: "active" });
  assert.doesNotThrow(() => requireRosterAdministrator(store, principal));
});

test("aliases cannot shadow foreign native IDs and retained aliases stay stored", (t) => {
  const { store, principal, input } = fixture(t);
  assert.throws(() => putRoster(store, principal, { ...input, aliases: ["foreign"] }), /conflicts/);
  assert.throws(() => putRoster(store, principal, { ...input, id: "archived" }), /archived/);
  putRoster(store, principal, input);
  assert.deepEqual(
    store.db
      .prepare("SELECT alias FROM turnless_agent_aliases WHERE native_thread_id=? ORDER BY alias")
      .all(input.id)
      .map((r) => r.alias),
    ["builder-alias", "old"],
  );
});

test("both Operators manage the shared Board roster with cross-project reports and scoped aliases", (t) => {
  const { store, threads, principal, input } = fixture(t);
  threads.push({ id: "builder-q", projectId: "shared", title: "Builder Q" });
  const scope = { ...principal, attachedProjectIds: new Set(["p", "shared"]) };
  const before = store.db.prepare("SELECT * FROM turnless_task_members ORDER BY actor").all();
  const history = store.db.prepare("SELECT * FROM history").all();
  const foreign = { ...input, id: "builder-q", key: "shared", aliases: ["legacy-q"] };
  assert.equal(putRoster(store, scope, foreign).projectId, "shared");
  assert.equal(
    putRoster(
      store,
      { ...scope, nativeThreadId: ROSTER_OPERATORS[0] },
      { ...foreign, key: "operator-one", expectedVersion: 1, role: "Specialist" },
    ).version,
    2,
  );
  const roster = readRoster(store, "p", threads, scope.attachedProjectIds);
  assert.equal(roster.members.length, 4);
  assert.deepEqual(roster.attachedProjectIds, ["p", "shared"]);
  assert.equal(
    roster.members.find((m) => m.id === "builder-q").reportsTo,
    principal.nativeThreadId,
  );
  assert.equal(
    resolveRosterId(store, "p", "legacy-q", threads, scope.attachedProjectIds),
    "builder-q",
  );
  assert.throws(() => resolveRosterId(store, "p", "legacy-q", threads), /outside/);
  assert.throws(() => putRoster(store, scope, { ...input, id: "foreign" }), /native thread/);
  assert.throws(() => putRoster(store, scope, { ...input, reportsTo: "foreign" }), /Reports-to/);
  assert.throws(() => putRoster(store, scope, { ...input, aliases: ["legacy-q"] }), /conflicts/);
  assert.throws(
    () =>
      putRoster(store, scope, {
        ...input,
        id: principal.nativeThreadId,
        key: "cycle-shared",
        reportsTo: "builder-q",
        aliases: [],
      }),
    /cycle/,
  );
  assert.throws(
    () => putRoster(store, { ...scope, nativeThreadId: "builder-q" }, input),
    /administrators/,
  );
  assert.deepEqual(
    store.db.prepare("SELECT * FROM turnless_task_members ORDER BY actor").all(),
    before,
  );
  assert.deepEqual(store.db.prepare("SELECT * FROM history").all(), history);
  assert.equal(
    store.db
      .prepare("SELECT project_id FROM turnless_agent_roster WHERE native_thread_id='builder-q'")
      .get().project_id,
    "shared",
  );
});

test("roster command uses trusted Board scope while tasks still require enabled projects", (t) => {
  const { store, threads, principal, input } = fixture(t);
  threads.push({ id: "shared-member", projectId: "shared", title: "Shared" });
  const scope = {
    ...principal,
    actor: principal.nativeThreadId,
    memberIds: [],
    attachedProjectIds: new Set(["p", "shared"]),
  };
  executeCommand(store, scope, { ...input, id: "shared-member", aliases: ["shared-alias"] });
  assert.ok(
    executeCommand(store, scope, { command: "roster.list" }).members.some(
      (m) => m.id === "shared-member",
    ),
  );
  assert.throws(
    () => executeCommand(store, scope, { command: "roster.list", attachedProjectIds: ["q"] }),
    /Unsupported/,
  );
  assert.throws(
    () =>
      executeCommand(store, scope, {
        command: "task.assign",
        id: "task",
        key: "task",
        title: "Task",
        body: "Task",
        owner: "shared-alias",
        summary: "Complete the task.",
      }),
    /not activated/,
  );
});

test("roster authority comes only from deployment configuration", (t) => {
  const { store, principal, input } = fixture(t);
  const unconfigured = { ...principal, rosterAdministrators: undefined };
  assert.equal(isRosterAdministrator(unconfigured), false);
  assert.throws(() => putRoster(store, unconfigured, input), /configured roster administrators/);
  assert.throws(
    () => putRoster(store, { ...principal, rosterAdministrators: [] }, input),
    /configured roster administrators/,
  );
  assert.throws(
    () => putRoster(store, { ...principal, rosterAdministrators: [ROSTER_OPERATORS[0]] }, input),
    /configured roster administrators/,
  );
  // A local deployment may name any native thread, e.g. a single self-hosted admin.
  const local = { ...principal, rosterAdministrators: new Set([ROSTER_OPERATORS[1]]) };
  assert.equal(putRoster(store, local, input).version, 1);
  assert.throws(
    () =>
      executeCommand(
        store,
        { ...unconfigured, actor: principal.nativeThreadId, memberIds: [] },
        { command: "roster.put", ...input, key: "via-command" },
      ),
    /configured roster administrators/,
  );
});

test("owner is the neutral reporting root and cannot be claimed", (t) => {
  const { store, principal, input, threads } = fixture(t);
  const request = { ...input, reportsTo: "owner" };
  assert.equal(putRoster(store, principal, request).reportsTo, "owner");
  assert.equal(
    store.db
      .prepare("SELECT reports_to FROM turnless_agent_roster WHERE native_thread_id=?")
      .get(input.id).reports_to,
    "owner",
  );
  assert.equal(
    readRoster(store, "p", threads).members.find((m) => m.id === input.id).reportsTo,
    "owner",
  );
  for (const alias of ["owner"])
    assert.throws(
      () =>
        putRoster(store, principal, {
          ...request,
          key: alias,
          expectedVersion: 1,
          aliases: [alias],
        }),
      /conflicts/,
    );
});

test("Alex puts a chat on the team and takes it off, keeping its role and aliases", (t) => {
  const { store, threads, principal, input } = fixture(t);
  executeCommand(store, principal, input);
  const member = () =>
    readRoster(store, "p", threads).members.find((m) => m.id === "import:codex:old");
  assert.deepEqual(
    setHumanTeamMembership(store, threads, {
      mutationId: "m1",
      threadId: "import:codex:old",
      onTeam: false,
    }),
    { changed: true },
  );
  assert.equal(member(), undefined);
  // A retry of the same tap changes nothing.
  assert.deepEqual(
    setHumanTeamMembership(store, threads, {
      mutationId: "m1",
      threadId: "import:codex:old",
      onTeam: false,
    }),
    { changed: false },
  );
  setHumanTeamMembership(store, threads, {
    mutationId: "m2",
    threadId: "import:codex:old",
    onTeam: true,
  });
  assert.equal(member().role, "Builder");
  assert.equal(member().reportsTo, ROSTER_OPERATORS[1]);
  assert.ok(member().aliases.includes("builder-alias"));
  // A plain chat joins with no role; roster.put keeps working on it afterwards.
  setHumanTeamMembership(store, threads, {
    mutationId: "m3",
    threadId: "foreign",
    onTeam: true,
  });
  assert.equal(
    readRoster(store, "q", threads).members.find((m) => m.id === "foreign").lifecycle,
    "active",
  );
  assert.throws(
    () =>
      setHumanTeamMembership(store, threads, { mutationId: "m4", threadId: "gone", onTeam: true }),
    /no longer exists/,
  );
});
