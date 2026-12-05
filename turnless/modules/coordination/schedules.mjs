// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as Cron from "effect/Cron";
import * as DateTime from "effect/DateTime";
import { isRosterAdministrator } from "./roster.mjs";
import { assignTask, mutation } from "./tasks.mjs";

export function installScheduleSchema(store) {
  store.tx(() =>
    store.db.exec(`CREATE TABLE IF NOT EXISTS turnless_schedules (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, created_by TEXT NOT NULL,
    owner TEXT NOT NULL, version INTEGER NOT NULL, state TEXT NOT NULL
      CHECK(state IN ('active','paused','cancelled','finished')),
    title TEXT NOT NULL, body TEXT NOT NULL, timezone TEXT NOT NULL,
    cron TEXT, at TEXT, next_at TEXT, last_task TEXT, last_outcome TEXT);
    CREATE INDEX IF NOT EXISTS turnless_schedules_due ON turnless_schedules(project_id,state,next_at);
    CREATE TABLE IF NOT EXISTS turnless_schedule_reflections (
    project_id TEXT NOT NULL, owner TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(project_id,owner));`),
  );
}

export function readSchedule(store, principal, id) {
  const row = store.db
    .prepare("SELECT * FROM turnless_schedules WHERE id=? AND project_id=?")
    .get(id, principal.projectId);
  if (!row) throw Error("Schedule outside current project");
  return {
    id: row.id,
    owner: row.owner,
    createdBy: row.created_by,
    version: row.version,
    state: row.state,
    title: row.title,
    body: row.body,
    timezone: row.timezone,
    cron: row.cron,
    at: row.at,
    nextAt: row.next_at,
    lastTask: row.last_task,
    lastOutcome: row.last_outcome,
    missedRuns: "coalesce-once",
    overlap: "skip-while-unfinished",
  };
}

// Finished one-off and cancelled schedules stay stored and readable through
// schedule.get, but are left out of the list unless asked for: they never run
// again and would otherwise grow every list answer forever.
export function listSchedules(store, projectId, { includeFinished = false } = {}) {
  if (!store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='turnless_schedules'").get())
    return [];
  return store.db
    .prepare(
      `SELECT id FROM turnless_schedules WHERE project_id=?${
        includeFinished ? "" : " AND state NOT IN ('finished','cancelled')"
      } ORDER BY next_at,id`,
    )
    .all(projectId)
    .map(({ id }) => readSchedule(store, { projectId }, id));
}

/** Each active schedule's owner, title and next run, soonest first; the human view's "Next run". */
export function activeScheduleRuns(store, projectId) {
  if (!store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='turnless_schedules'").get())
    return [];
  return store.db
    .prepare(
      "SELECT owner,title,next_at AS nextAt FROM turnless_schedules WHERE project_id=? AND state='active' AND next_at IS NOT NULL ORDER BY next_at,id",
    )
    .all(projectId);
}

function specification(input) {
  for (const field of ["title", "body", "timezone", "owner"])
    if (typeof input[field] !== "string" || !input[field].trim())
      throw Error(`${field} is required`);
  try {
    new Intl.DateTimeFormat("en", { timeZone: input.timezone }).format(0);
  } catch {
    throw Error("Schedule timezone must be a valid IANA timezone");
  }
  if (Boolean(input.cron) === Boolean(input.at))
    throw Error("Choose one time or one recurring cron expression");
  if (input.cron) {
    if (typeof input.cron !== "string" || input.cron.trim().split(/\s+/).length !== 5)
      throw Error("Use a five-field cron expression (minimum one minute)");
    try {
      Cron.parseUnsafe(input.cron, input.timezone);
    } catch {
      throw Error("Invalid five-field cron expression");
    }
  } else {
    oneTime(input);
  }
}

function oneTime(input) {
  const match =
    typeof input.at === "string" &&
    /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2})(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/.exec(
      input.at,
    );
  if (!match) throw Error("One-time date must be an ISO date-time, with an optional UTC offset");
  // Parse the wall clock in UTC solely to validate its calendar components.
  // Never let Date.parse use the server's local timezone or normalize bad dates.
  const wall = `${match[1]}T${match[2]}:${match[3] ?? "00"}${match[4] ?? ""}`;
  const calendar = new Date(`${wall}Z`);
  if (
    !Number.isFinite(calendar.getTime()) ||
    calendar.toISOString().slice(0, 19) !== wall.slice(0, 19)
  )
    throw Error("One-time date contains invalid calendar or time components");
  if (match[5]) {
    const instant = new Date(input.at);
    if (!Number.isFinite(instant.getTime()))
      throw Error("One-time date contains an invalid UTC offset");
    return instant.toISOString();
  }
  try {
    return DateTime.formatIso(
      DateTime.makeZonedUnsafe(calendar, {
        timeZone: input.timezone,
        adjustForTimeZone: true,
        disambiguation: "reject",
      }),
    );
  } catch {
    throw Error(
      "One-time local date is ambiguous or nonexistent in the timezone; supply an explicit UTC offset",
    );
  }
}
const next = (input, now) =>
  input.cron
    ? Cron.next(Cron.parseUnsafe(input.cron, input.timezone), new Date(now)).toISOString()
    : oneTime(input);

export function createSchedule(store, principal, input) {
  return mutation(store, principal, input, () => {
    specification(input);
    if (!principal.memberIds.includes(input.owner))
      throw Error("Schedule owner outside current project");
    if (typeof input.id !== "string" || !input.id.trim()) throw Error("Schedule ID required");
    const due = next(input, store.now());
    if (due <= store.now()) throw Error("A new schedule must start in the future");
    store.db
      .prepare(`INSERT INTO turnless_schedules VALUES(?,?,?,?,1,'active',?,?,?,?,?,?,NULL,NULL)`)
      .run(
        input.id,
        principal.projectId,
        principal.actor,
        input.owner,
        input.title,
        input.body,
        input.timezone,
        input.cron ?? null,
        input.at ?? null,
        due,
      );
    return readSchedule(store, principal, input.id);
  });
}

export function updateSchedule(store, principal, input) {
  return mutation(store, principal, input, () => {
    const prior = readSchedule(store, principal, input.id);
    if (prior.version !== input.expectedVersion) throw Error("Schedule version conflict");
    if (
      ![prior.createdBy, prior.owner].includes(principal.actor) &&
      principal.kind !== "human" &&
      !isRosterAdministrator(principal)
    )
      throw Error("Only schedule creator or owner may change it");
    if (["cancelled", "finished"].includes(prior.state))
      throw Error("Terminal schedule cannot be replayed; create new authorized work");
    const spec = { ...prior, ...input };
    if (!["active", "paused", "cancelled"].includes(spec.state))
      throw Error("Use active, paused or cancelled");
    specification(spec);
    if (!principal.memberIds.includes(spec.owner))
      throw Error("Schedule owner outside current project");
    const timingChanged = ["at", "cron", "timezone"].some((field) => Object.hasOwn(input, field));
    const due =
      spec.state === "active"
        ? timingChanged
          ? next(spec, store.now())
          : (prior.nextAt ?? next(spec, store.now()))
        : null;
    store.db
      .prepare(
        `UPDATE turnless_schedules SET version=version+1,state=?,owner=?,title=?,body=?,timezone=?,cron=?,at=?,next_at=?,last_outcome=? WHERE id=?`,
      )
      .run(
        spec.state,
        spec.owner,
        spec.title,
        spec.body,
        spec.timezone,
        spec.cron,
        spec.at,
        due,
        spec.state === "active"
          ? "Schedule updated; already-created work is unchanged"
          : `${spec.state}; already-created work is unchanged`,
        input.id,
      );
    return readSchedule(store, principal, input.id);
  });
}

// Once a day a seat's recurring heartbeat also carries this section, so the
// seat reflects inside the turn it already gets.
export const REFLECTION_SECTION = `## Reflection (once a day)
Before you finish this turn, look back over the last day of your own work:
1. Read your own history (history.search), the tasks you finished or cancelled, and any review.run repeatedMistakes.
2. Write each new lesson where your next turns see it: notes.add, or, for a product rule, a line in the relevant skill. If nothing went wrong, write nothing.
3. If a lesson is already in your notes or the relevant skill, you repeated it: don't add it again. Message your lead (your roster reportsTo) with the lesson and where it repeated.
4. Never put lessons in the user's Inbox or To-dos.`;
const REFLECTION_INTERVAL_MS = 24 * 60 * 60 * 1000;

function reflectionDue(store, projectId, owner, now) {
  const last = store.db
    .prepare("SELECT at FROM turnless_schedule_reflections WHERE project_id=? AND owner=?")
    .get(projectId, owner);
  return !last || Date.parse(now) - Date.parse(last.at) >= REFLECTION_INTERVAL_MS;
}

// Called only by the existing consumer on a due-time event or restart. One
// transaction records eligibility and its deterministic task: no catch-up loop.
export function releaseDueSchedules(store, projectId, memberIds, now = store.now()) {
  return store.tx(() => {
    const rows = store.db
      .prepare(
        "SELECT * FROM turnless_schedules WHERE project_id=? AND state='active' AND next_at<=? ORDER BY next_at,id",
      )
      .all(projectId, now);
    const released = [];
    for (const row of rows) {
      if (!memberIds.includes(row.owner) || !memberIds.includes(row.created_by)) {
        store.db
          .prepare(
            "UPDATE turnless_schedules SET state='paused',version=version+1,next_at=NULL,last_outcome=? WHERE id=?",
          )
          .run("Owner or author left project; explicit reassignment required", row.id);
        continue;
      }
      const previous = row.last_task
        ? store.db.prepare("SELECT state FROM turnless_tasks WHERE id=?").get(row.last_task)
        : null;
      let taskId = row.last_task,
        outcome = "Skipped: previous occurrence is unfinished";
      if (!previous || previous.state === "done") {
        taskId = `schedule:${row.id}:${row.version}:${row.next_at}`;
        const reflect = Boolean(row.cron) && reflectionDue(store, projectId, row.owner, now);
        if (reflect)
          store.db
            .prepare("INSERT OR REPLACE INTO turnless_schedule_reflections VALUES(?,?,?)")
            .run(projectId, row.owner, now);
        assignTask(
          store,
          { actor: row.created_by, projectId, memberIds },
          {
            command: "task.assign",
            key: taskId,
            id: taskId,
            owner: row.owner,
            title: row.title,
            body: reflect ? `${row.body}\n\n${REFLECTION_SECTION}` : row.body,
            summary: row.title,
          },
        );
        outcome = "Queued one occurrence; missed occurrences are coalesced";
        released.push(taskId);
      }
      store.db
        .prepare(
          "UPDATE turnless_schedules SET version=version+1,state=?,next_at=?,last_task=?,last_outcome=? WHERE id=?",
        )
        .run(
          row.cron ? "active" : "finished",
          row.cron ? next(row, now) : null,
          taskId,
          outcome,
          row.id,
        );
    }
    return released;
  });
}

export function nextScheduleAt(store, projectId) {
  return store.db
    .prepare(
      "SELECT min(next_at) AS next FROM turnless_schedules WHERE project_id=? AND state='active'",
    )
    .get(projectId).next;
}
