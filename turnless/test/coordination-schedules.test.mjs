// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { installCoordinationSource } from "../modules/coordination/source-schema.mjs";
import { installTaskSchema, setTaskProjectEnabled } from "../modules/coordination/tasks.mjs";
import {
  installScheduleSchema,
  releaseDueSchedules,
  nextScheduleAt,
} from "../modules/coordination/schedules.mjs";
import { executeCommand } from "../modules/coordination/commands.mjs";
const { test } = NodeTest,
  assert = NodeAssert;

function fixture(t) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-schedules-"));
  const store = new BoardStore({ path: NodePath.join(root, "board.sqlite") });
  store.now = () => "2026-09-18T00:00:00.000Z";
  store.register(["author", "owner"].map((id) => ({ id, title: id })));
  installCoordinationSource(store);
  installTaskSchema(store);
  installScheduleSchema(store);
  setTaskProjectEnabled(store, "p", true);
  const principal = { projectId: "p", actor: "author", memberIds: ["author", "owner"] };
  const call = (input) => executeCommand(store, principal, input);
  const create = (spec) =>
    call({
      command: "schedule.create",
      key: "create",
      id: "schedule",
      owner: "owner",
      title: "Report",
      body: "Explicit authorized report",
      timezone: "Asia/Singapore",
      ...spec,
    });
  t.after(() => {
    store.close();
    NodeFS.rmSync(root, { recursive: true });
  });
  return { store, principal, call, create };
}

test("one-time work becomes eligible once, persists receipt, never creates legacy wakes", (t) => {
  const f = fixture(t);
  const made = f.create({ at: "2026-09-18T09:00:00+08:00" });
  assert.equal(made.nextAt, "2026-09-18T01:00:00.000Z");
  assert.equal(made.timezone, "Asia/Singapore");
  assert.deepEqual(
    releaseDueSchedules(f.store, "p", f.principal.memberIds, "2026-09-18T00:30:00.000Z"),
    [],
  );
  const first = releaseDueSchedules(
    f.store,
    "p",
    f.principal.memberIds,
    "2026-09-18T01:00:00.000Z",
  );
  assert.equal(first.length, 1);
  assert.deepEqual(
    releaseDueSchedules(f.store, "p", f.principal.memberIds, "2026-09-19T00:00:00.000Z"),
    [],
  );
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM turnless_tasks").get().n, 1);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM jobs").get().n, 0);
  assert.equal(nextScheduleAt(f.store, "p"), null);
  assert.equal(f.call({ command: "schedule.get", id: made.id }).state, "finished");
});

test("recurrence coalesces missed dates, skips unfinished overlap, and supports versioned pause/edit/cancel", (t) => {
  const f = fixture(t);
  const made = f.create({ cron: "0 9 * * *" });
  assert.equal(made.nextAt, "2026-09-18T01:00:00.000Z");
  assert.equal(
    releaseDueSchedules(f.store, "p", f.principal.memberIds, "2026-09-24T02:00:00.000Z").length,
    1,
  );
  assert.equal(nextScheduleAt(f.store, "p"), "2026-09-25T01:00:00.000Z");
  assert.deepEqual(
    releaseDueSchedules(f.store, "p", f.principal.memberIds, "2026-09-25T02:00:00.000Z"),
    [],
  );
  assert.match(f.call({ command: "schedule.get", id: made.id }).lastOutcome, /unfinished/);
  const pause = {
    command: "schedule.update",
    key: "pause",
    id: made.id,
    expectedVersion: 3,
    state: "paused",
  };
  assert.equal(f.call(pause).state, "paused");
  assert.deepEqual(f.call(pause), f.call(pause));
  assert.equal(nextScheduleAt(f.store, "p"), null);
  assert.throws(() => f.call({ ...pause, key: "stale", state: "active" }), /version conflict/);
  const edited = f.call({
    command: "schedule.update",
    key: "edit",
    id: made.id,
    expectedVersion: 4,
    cron: "30 10 * * *",
    state: "active",
  });
  assert.equal(edited.nextAt, "2026-09-18T02:30:00.000Z");
  const cancelled = f.call({
    command: "schedule.update",
    key: "cancel",
    id: made.id,
    expectedVersion: 5,
    state: "cancelled",
  });
  assert.equal(cancelled.state, "cancelled");
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM turnless_tasks").get().n, 1);
});

test("timezone recurrence follows daylight saving; departed members pause instead of inheriting authority", (t) => {
  const f = fixture(t);
  f.store.now = () => "2026-10-31T00:00:00.000Z";
  const made = f.create({ cron: "0 9 * * *", timezone: "America/New_York" });
  assert.equal(made.nextAt, "2026-10-31T13:00:00.000Z");
  releaseDueSchedules(f.store, "p", f.principal.memberIds, "2026-10-31T14:00:00.000Z");
  assert.equal(nextScheduleAt(f.store, "p"), "2026-11-01T14:00:00.000Z");
  releaseDueSchedules(f.store, "p", ["author"], "2026-11-01T15:00:00.000Z");
  const paused = f.call({ command: "schedule.get", id: made.id });
  assert.equal(paused.state, "paused");
  assert.match(paused.lastOutcome, /left project/);
});

test("invalid time/zone, cross-project owner and changed retries cause no partial schedule", (t) => {
  const f = fixture(t);
  for (const spec of [
    { at: "2026-10-01T25:00:00" },
    { cron: "* * * * * *" },
    { cron: "0 9 * * *", timezone: "not-a-zone" },
    { cron: "0 9 * * *", owner: "stranger" },
  ])
    assert.throws(() => f.create(spec));
  assert.equal(f.call({ command: "schedule.list" }).length, 0);
  f.create({ cron: "0 9 * * *" });
  assert.throws(() => f.create({ cron: "0 10 * * *" }), /conflicts/);
});

for (const at of ["2026-10-18T10:00:00", "2026-10-18T10:00", "2026-10-18T10:00:00.123"]) {
  test(`one-time local date ${at} uses the supplied timezone and survives retries and edits`, (t) => {
    const f = fixture(t);
    const made = f.create({ at });
    assert.equal(
      made.nextAt,
      at.endsWith(".123") ? "2026-10-18T02:00:00.123Z" : "2026-10-18T02:00:00.000Z",
    );
    assert.deepEqual(f.create({ at }), made);
    const changed = f.call({
      command: "schedule.update",
      key: "edit-zone",
      id: made.id,
      expectedVersion: 1,
      timezone: "America/New_York",
    });
    assert.equal(
      changed.nextAt,
      at.endsWith(".123") ? "2026-10-18T14:00:00.123Z" : "2026-10-18T14:00:00.000Z",
    );
  });
}

test("bad calendar dates, DST gaps and repeated local times have specific errors", (t) => {
  const f = fixture(t);
  for (const at of [
    "2026-02-30T10:00",
    "2026-02-30T10:00:00Z",
    "2026-10-18T24:00",
    "2026-10-18T10:60",
  ])
    assert.throws(() => f.create({ at }), /invalid calendar or time/);
  for (const at of ["2027-03-14T02:30", "2026-11-01T01:30"])
    assert.throws(() => f.create({ at, timezone: "America/New_York" }), /ambiguous or nonexistent/);
  assert.throws(() => f.create({ at: "nonsense" }), /ISO date-time/);
  assert.throws(
    () => f.create({ at: "2026-10-18T10:00", timezone: "bad-zone" }),
    /valid IANA timezone/,
  );
  assert.throws(() => f.create({ cron: "bad cron spec goes here" }), /Invalid five-field/);
  assert.equal(f.call({ command: "schedule.list" }).length, 0);
  assert.equal(
    f.create({ at: "2026-11-01T01:30:00-05:00", timezone: "America/New_York" }).nextAt,
    "2026-11-01T06:30:00.000Z",
  );
});

test("a roster administrator can pause or cancel a schedule it neither created nor owns", (t) => {
  const f = fixture(t);
  const made = f.create({ cron: "0 9 * * *" });
  f.store.register([{ id: "admin", title: "admin" }]);
  const as = (principal) => (input) => executeCommand(f.store, principal, input);
  const stranger = as({ projectId: "p", actor: "admin", nativeThreadId: "admin", memberIds: ["author", "owner", "admin"] });
  assert.throws(
    () => stranger({ command: "schedule.update", key: "pause-x", id: made.id, expectedVersion: made.version, state: "paused" }),
    /Only schedule creator or owner may change it/,
  );
  const admin = as({
    projectId: "p",
    actor: "admin",
    nativeThreadId: "admin",
    memberIds: ["author", "owner", "admin"],
    rosterAdministrators: ["admin"],
  });
  const paused = admin({ command: "schedule.update", key: "pause", id: made.id, expectedVersion: made.version, state: "paused" });
  assert.equal(paused.state, "paused");
  const cancelled = admin({ command: "schedule.update", key: "cancel", id: made.id, expectedVersion: paused.version, state: "cancelled" });
  assert.equal(cancelled.state, "cancelled");
});

const bodyOf = (f, id) =>
  f.store.db
    .prepare("SELECT body FROM revisions WHERE message_id=? ORDER BY revision DESC LIMIT 1")
    .get(id).body;
const finish = (f, id) =>
  f.store.db.prepare("UPDATE turnless_tasks SET state='done' WHERE id=?").run(id);
const REFLECTION = "\n\n## Reflection (once a day)\n";
const reflects = (f, id) => bodyOf(f, id).includes(REFLECTION);

test("a heartbeat reflects once a day: twice within 24 h gets the section once, and it returns after 24 h", (t) => {
  const f = fixture(t);
  f.create({ cron: "0 * * * *" });
  const release = (at) => releaseDueSchedules(f.store, "p", f.principal.memberIds, at);
  const [first] = release("2026-09-18T01:00:00.000Z");
  assert.ok(bodyOf(f, first).startsWith(`Explicit authorized report${REFLECTION}`));
  finish(f, first);
  const [second] = release("2026-09-18T02:00:00.000Z");
  assert.equal(bodyOf(f, second), "Explicit authorized report");
  finish(f, second);
  const [third] = release("2026-09-19T00:59:00.000Z");
  assert.ok(third, "hourly heartbeat queued");
  assert.ok(!reflects(f, third), "23 h 59 m is still the same day");
  finish(f, third);
  const [fourth] = release("2026-09-19T01:00:00.000Z");
  assert.ok(reflects(f, fourth), "24 h later it reflects again");
});

test("one seat with two heartbeats reflects once; the section names the lead and keeps lessons out of the user's Inbox", (t) => {
  const f = fixture(t);
  f.create({ cron: "0 9 * * *" });
  f.create({
    key: "create-2",
    id: "schedule-2",
    title: "Second",
    body: "Second heartbeat",
    cron: "0 9 * * *",
  });
  const released = releaseDueSchedules(
    f.store,
    "p",
    f.principal.memberIds,
    "2026-09-18T01:00:00.000Z",
  );
  assert.equal(released.length, 2);
  const reflecting = released.filter((id) => reflects(f, id));
  assert.equal(reflecting.length, 1);
  const section = bodyOf(f, reflecting[0]);
  assert.match(section, /history\.search/);
  assert.match(section, /notes\.add/);
  assert.match(section, /a line in the relevant skill/);
  assert.match(section, /lead/);
  assert.match(section, /Never put lessons in the user's Inbox or To-dos/);
});

test("a one-off schedule never carries the reflection, and does not use up the day's reflection", (t) => {
  const f = fixture(t);
  f.create({ at: "2026-09-18T09:00:00+08:00" });
  f.create({
    key: "create-2",
    id: "schedule-2",
    title: "Heartbeat",
    body: "Heartbeat",
    cron: "0 10 * * *",
  });
  const [once] = releaseDueSchedules(
    f.store,
    "p",
    f.principal.memberIds,
    "2026-09-18T01:00:00.000Z",
  );
  assert.equal(bodyOf(f, once), "Explicit authorized report");
  const [beat] = releaseDueSchedules(
    f.store,
    "p",
    f.principal.memberIds,
    "2026-09-18T02:00:00.000Z",
  );
  assert.ok(reflects(f, beat));
});

test("schedule.list leaves out finished one-time and cancelled schedules; schedule.get still reads them", (t) => {
  const f = fixture(t);
  const make = (id, spec) => f.create({ key: `create-${id}`, id, ...spec });
  make("fired", { at: "2026-09-18T09:00:00+08:00" });
  make("pending", { at: "2026-09-30T09:00:00+08:00" });
  make("daily", { cron: "0 9 * * *" });
  make("paused", { cron: "0 10 * * *" });
  make("cancelled", { cron: "0 11 * * *" });
  f.call({ command: "schedule.update", key: "p", id: "paused", expectedVersion: 1, state: "paused" });
  f.call({
    command: "schedule.update",
    key: "c",
    id: "cancelled",
    expectedVersion: 1,
    state: "cancelled",
  });
  releaseDueSchedules(f.store, "p", f.principal.memberIds, "2026-09-18T01:30:00.000Z");
  assert.equal(f.call({ command: "schedule.get", id: "fired" }).state, "finished");
  assert.deepEqual(
    f.call({ command: "schedule.list" }).map((s) => s.id).sort(),
    ["daily", "paused", "pending"],
  );
  assert.equal(f.call({ command: "schedule.get", id: "cancelled" }).state, "cancelled");
  assert.deepEqual(
    f.call({ command: "schedule.list", includeFinished: true }).map((s) => s.id).sort(),
    ["cancelled", "daily", "fired", "paused", "pending"],
  );
  assert.equal(
    f.store.db.prepare("SELECT count(*) n FROM turnless_schedules").get().n,
    5,
    "finished schedules stay stored",
  );
});
