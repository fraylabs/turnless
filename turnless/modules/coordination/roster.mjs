// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { assignLook } from "./looks.mjs";
import { createHash } from "node:crypto";

// Roster authority is deployment configuration, never a tool argument. The
// authenticated adapter supplies `principal.rosterAdministrators` from the
// installed environment; an unconfigured environment has no administrators.
// This is metadata authority only, never an account/credential grant.
export function isRosterAdministrator(principal) {
  const administrators = principal?.rosterAdministrators;
  if (administrators === undefined || administrators === null) return false;
  const ids = administrators instanceof Set ? [...administrators] : administrators;
  return (
    Array.isArray(ids) &&
    ids.every((id) => typeof id === "string" && id.length > 0) &&
    ids.includes(principal.nativeThreadId)
  );
}

// Verifies current native membership: the caller is an active thread of its own
// project and not archived in the roster. Returns the trusted set of projects
// attached to the caller's Board; command input can never widen it.
function requireCurrentMember(store, principal) {
  if (!installed(store, "turnless_agent_roster"))
    throw Error("Roster schema requires custody migration");
  const threads = principal.rosterThreads;
  const projects = new Set(principal.attachedProjectIds ?? [principal.projectId]);
  if (
    !projects.has(principal.projectId) ||
    !Array.isArray(threads) ||
    !threads.some(
      (t) =>
        t.id === principal.nativeThreadId &&
        t.projectId === principal.projectId &&
        !t.archivedAt &&
        !t.deletedAt,
    )
  )
    throw Error("Verified current roster membership required");
  if (
    store.db
      .prepare(
        "SELECT lifecycle FROM turnless_agent_roster WHERE project_id=? AND native_thread_id=?",
      )
      .get(principal.projectId, principal.nativeThreadId)?.lifecycle === "archived"
  )
    throw Error("Archived roster members cannot administer the roster");
  return projects;
}

// Verifies authority and current native membership. Returns the trusted set of
// projects attached to the caller's Board; command input can never widen it.
export function requireRosterAdministrator(store, principal) {
  if (!isRosterAdministrator(principal))
    throw Error("Only configured roster administrators may change the roster");
  return requireCurrentMember(store, principal);
}

export const OWNER_ROLE = "owner";
export const WORKER_ROLE = "worker";
const roleIs = (role, expected) =>
  typeof role === "string" && role.trim().toLowerCase() === expected;

/** True when the caller's own roster entry has the role "owner" (any letter case). */
export function isRosterOwner(store, principal) {
  if (!installed(store, "turnless_agent_roster")) return false;
  const row = store.db
    .prepare(
      "SELECT role,lifecycle FROM turnless_agent_roster WHERE project_id=? AND native_thread_id=?",
    )
    .get(principal.projectId, principal.nativeThreadId);
  return row?.lifecycle === "active" && roleIs(row.role, OWNER_ROLE);
}
export const isWorkerRole = (role) => roleIs(role, WORKER_ROLE);

/**
 * Who may hire, archive and create projects. Administrators keep full rights
 * over every project attached to their Board. An owner (roster role "owner")
 * hires only workers that report to it across the company Board; the
 * caller's role is read from the Board, never from tool input.
 */
export function requireHiringAuthority(store, principal) {
  if (isRosterAdministrator(principal))
    return { projects: requireRosterAdministrator(store, principal), administrator: true };
  if (!isRosterOwner(store, principal))
    throw Error(
      "Only configured roster administrators and owners may hire, archive or create projects",
    );
  return { projects: requireCurrentMember(store, principal), administrator: false };
}

export function installRosterSchema(store) {
  store.tx(() => {
    store.db.exec(`
    CREATE TABLE IF NOT EXISTS turnless_agent_roster (
      project_id TEXT NOT NULL, native_thread_id TEXT NOT NULL, role TEXT,
      reports_to TEXT, lifecycle TEXT NOT NULL CHECK(lifecycle IN ('active','archived')),
      version INTEGER NOT NULL, PRIMARY KEY(project_id,native_thread_id));
    CREATE TABLE IF NOT EXISTS turnless_agent_aliases (
      project_id TEXT NOT NULL, alias TEXT NOT NULL, native_thread_id TEXT NOT NULL,
      PRIMARY KEY(project_id,alias),
      FOREIGN KEY(project_id,native_thread_id) REFERENCES turnless_agent_roster(project_id,native_thread_id));
    CREATE TABLE IF NOT EXISTS turnless_roster_receipts (
      actor TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL, result TEXT NOT NULL,
      PRIMARY KEY(actor,key));
    CREATE TABLE IF NOT EXISTS turnless_agent_operations (
      actor TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('create','archive','unarchive')),
      digest TEXT NOT NULL, project_id TEXT NOT NULL, native_thread_id TEXT NOT NULL,
      command_id TEXT NOT NULL, runtime_mode TEXT, created_at TEXT NOT NULL, stage TEXT NOT NULL,
      sequence INTEGER, brief_task_id TEXT, result TEXT, updated_at TEXT NOT NULL,
      PRIMARY KEY(actor,key));
  `);
    migrateAgentOperations(store);
    installSeatSchema(store);
    if (installed(store, "turnless_task_members"))
      for (const row of store.db.prepare("SELECT * FROM turnless_task_members").all()) {
        store.db
          .prepare("INSERT OR IGNORE INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
          .run(row.project_id, row.native_thread_id);
        const aliases = unique([
          row.actor,
          ...(row.native_thread_id.startsWith("import:codex:")
            ? [row.native_thread_id.slice(13)]
            : []),
        ]).filter((a) => a && a !== row.native_thread_id);
        for (const alias of aliases) {
          const prior = store.db
            .prepare(
              "SELECT native_thread_id FROM turnless_agent_aliases WHERE project_id=? AND alias=?",
            )
            .get(row.project_id, alias);
          if (
            (prior && prior.native_thread_id !== row.native_thread_id) ||
            store.db
              .prepare(
                "SELECT 1 FROM turnless_task_members WHERE native_thread_id=? AND native_thread_id<>?",
              )
              .get(alias, row.native_thread_id)
          )
            throw Error("Retained roster aliases conflict");
          store.db
            .prepare("INSERT OR IGNORE INTO turnless_agent_aliases VALUES(?,?,?)")
            .run(row.project_id, alias, row.native_thread_id);
        }
      }
  });
}
// A member's seat (title, kind, outcome, optional reporting text and context)
// and the welcome brief composed from it when the agent was hired. roster.put
// may later change a seat's title and outcome; the stored brief stays as history.
export function installSeatSchema(store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS turnless_agent_seats (
      project_id TEXT NOT NULL, native_thread_id TEXT NOT NULL, seat TEXT NOT NULL,
      brief TEXT, created_at TEXT NOT NULL, PRIMARY KEY(project_id,native_thread_id));
  `);
}

/** Records a seat and its brief once; a retry keeps the first record. */
export function putSeat(store, projectId, nativeId, seat, brief) {
  installSeatSchema(store);
  // The thread title is the only name; a seat holds what the seat is for.
  const { title: _title, ...stored } = seat;
  seat = stored;
  store.db
    .prepare("INSERT OR IGNORE INTO turnless_agent_seats VALUES(?,?,?,?,?)")
    .run(
      projectId,
      nativeId,
      JSON.stringify(seat),
      brief ? JSON.stringify(brief) : null,
      new Date().toISOString(),
    );
  return readSeat(store, projectId, nativeId);
}

/** The stored seat and composed brief, or null. */
export function readSeat(store, projectId, nativeId) {
  if (!installed(store, "turnless_agent_seats")) return null;
  const row = store.db
    .prepare(
      "SELECT seat,brief FROM turnless_agent_seats WHERE project_id=? AND native_thread_id=?",
    )
    .get(projectId, nativeId);
  return row
    ? { seat: JSON.parse(row.seat), brief: row.brief === null ? null : JSON.parse(row.brief) }
    : null;
}

// A member's list group (any short text, e.g. a team's area of work), set with
// roster.put. Kept apart from the roster row so older Boards need no migration.
export function installGroupSchema(store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS turnless_agent_groups (
      project_id TEXT NOT NULL, native_thread_id TEXT NOT NULL, grp TEXT NOT NULL,
      PRIMARY KEY(project_id,native_thread_id));
  `);
}
const GROUP_MAX = 80;
const validGroup = (value) =>
  value === undefined || value === null || (text(value) && value.length <= GROUP_MAX);

// What team views show of a seat; the founder's context stays in the brief.
// The name is the thread title, read live; seats stored before that may still hold one.
const seatSummary = (seat) => ({ kind: seat.kind, outcome: seat.outcome });

export const installed = (store, table) =>
  Boolean(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(table));
const text = (value) =>
  typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 500;
const unique = (values) => [...new Set(values)].sort();
const reportingRoot = (value) => value;
export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k])]),
    );
  return value;
}
export function memberAliases(store, projectId, nativeId) {
  const aliases = installed(store, "turnless_agent_aliases")
    ? store.db
        .prepare(
          "SELECT alias FROM turnless_agent_aliases WHERE project_id=? AND native_thread_id=?",
        )
        .all(projectId, nativeId)
        .map((r) => r.alias)
    : [];
  if (installed(store, "turnless_task_members")) {
    const binding = store.db
      .prepare("SELECT actor FROM turnless_task_members WHERE project_id=? AND native_thread_id=?")
      .get(projectId, nativeId);
    if (binding) aliases.push(binding.actor);
  }
  if (nativeId.startsWith("import:codex:")) aliases.push(nativeId.slice("import:codex:".length));
  return unique(aliases.filter((id) => id && id !== nativeId));
}
export function readRoster(
  store,
  projectId,
  threads,
  attachedProjectIds = [projectId],
  includeArchived = false,
) {
  const projects = new Set(attachedProjectIds);
  const rows = installed(store, "turnless_agent_roster")
    ? new Map(
        store.db
          .prepare("SELECT * FROM turnless_agent_roster")
          .all()
          .filter((r) => projects.has(r.project_id))
          .map((r) => [JSON.stringify([r.project_id, r.native_thread_id]), r]),
      )
    : new Map();
  const seats = installed(store, "turnless_agent_seats")
    ? new Map(
        store.db
          .prepare("SELECT project_id,native_thread_id,seat FROM turnless_agent_seats")
          .all()
          .filter((r) => projects.has(r.project_id))
          .map((r) => [JSON.stringify([r.project_id, r.native_thread_id]), JSON.parse(r.seat)]),
      )
    : new Map();
  const groups = installed(store, "turnless_agent_groups")
    ? new Map(
        store.db
          .prepare("SELECT project_id,native_thread_id,grp FROM turnless_agent_groups")
          .all()
          .filter((r) => projects.has(r.project_id))
          .map((r) => [JSON.stringify([r.project_id, r.native_thread_id]), r.grp]),
      )
    : new Map();
  const dailyUsage = installed(store, "turnless_delivery_meta")
    ? new Map(
        store.db
          .prepare(
            "SELECT key,value FROM turnless_delivery_meta WHERE key LIKE 'daily-seat-usage:%'",
          )
          .all()
          .map((row) => {
            try {
              return [row.key.slice("daily-seat-usage:".length), JSON.parse(row.value)];
            } catch {
              return [row.key.slice("daily-seat-usage:".length), null];
            }
          }),
      )
    : new Map();
  const members = threads
    .filter((t) => {
      const row = rows.get(JSON.stringify([t.projectId, t.id]));
      return (
        projects.has(t.projectId) &&
        !t.deletedAt &&
        row &&
        (includeArchived || (!t.archivedAt && row.lifecycle === "active"))
      );
    })
    .map((thread) => {
      const row = rows.get(JSON.stringify([thread.projectId, thread.id]));
      const seat = seats.get(JSON.stringify([thread.projectId, thread.id]));
      const group = groups.get(JSON.stringify([thread.projectId, thread.id]));
      return {
        id: thread.id,
        title: thread.title,
        projectId: thread.projectId,
        model: thread.modelSelection?.model ?? null,
        role: row?.role ?? null,
        reportsTo: reportingRoot(row?.reports_to ?? null),
        lifecycle: thread.archivedAt ? "archived" : (row?.lifecycle ?? "active"),
        aliases: memberAliases(store, thread.projectId, thread.id),
        version: row?.version ?? 0,
        ...(group ? { group } : {}),
        ...(seat || dailyUsage.get(thread.id)
          ? {
              seat: {
                ...(seat ? seatSummary(seat) : {}),
                ...(dailyUsage.get(thread.id) ? { dailyUsage: dailyUsage.get(thread.id) } : {}),
              },
            }
          : {}),
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  return { schemaVersion: 1, projectId, attachedProjectIds: unique([...projects]), members };
}
export function resolveRosterId(store, projectId, id, threads, attachedProjectIds = [projectId]) {
  const matches = readRoster(store, projectId, threads, attachedProjectIds).members.filter(
    (m) => m.id === id || m.aliases.includes(id),
  );
  if (matches.length !== 1)
    throw Error(
      matches.length
        ? "Roster identity is ambiguous"
        : "Roster member is outside current project scope",
    );
  return matches[0].id;
}
// `projects` is supplied only by trusted hiring steps that already checked their
// own authority; the `roster.put` command always requires an administrator.
export function putRoster(
  store,
  principal,
  input,
  projects = requireRosterAdministrator(store, principal),
) {
  const threads = principal.rosterThreads;
  if (!text(input.key) || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0)
    throw Error("Roster key and expected version required");
  const target = threads.find(
    (t) => t.id === input.id && projects.has(t.projectId) && !t.deletedAt,
  );
  if (!target) throw Error("Roster writes require a current native thread ID");
  const targetProjectId = target.projectId;
  if (input.role !== null && !text(input.role)) throw Error("Roster role must be text or null");
  if (!["active", "archived"].includes(input.lifecycle)) throw Error("Invalid roster lifecycle");
  if (input.lifecycle === "active" && threads.find((t) => t.id === input.id)?.archivedAt)
    throw Error("Native archived member cannot be activated by roster metadata");
  if (
    !Array.isArray(input.aliases) ||
    input.aliases.length > 64 ||
    input.aliases.some((a) => !text(a)) ||
    unique(input.aliases).length !== input.aliases.length
  )
    throw Error("Distinct roster aliases required (maximum 64)");
  if (
    input.seat !== undefined &&
    (!input.seat ||
      typeof input.seat !== "object" ||
      Object.keys(input.seat).some((k) => !["title", "outcome"].includes(k)) ||
      !text(input.seat.outcome))
  )
    throw Error("Roster seat update needs an outcome");
  if (!validGroup(input.group))
    throw Error(`Roster group must be text of at most ${GROUP_MAX} characters, or null to clear it`);
  if (input.seat?.title !== undefined)
    throw Error(
      "Seats have no title: the thread title is the name. Rename the thread with thread.rename",
    );
  input = { ...input, reportsTo: reportingRoot(input.reportsTo) };
  if (
    input.reportsTo !== null &&
    input.reportsTo !== "owner" &&
    !readRoster(store, principal.projectId, threads, projects).members.some(
      (m) => m.id === input.reportsTo,
    )
  )
    throw Error("Reports-to must be a current native member ID, owner or null");
  const digest = createHash("sha256")
    .update(JSON.stringify(canonical({ projectId: targetProjectId, input })))
    .digest("hex");
  const result = store.tx(() => {
    const prior = store.db
      .prepare("SELECT digest,result FROM turnless_roster_receipts WHERE actor=? AND key=?")
      .get(principal.nativeThreadId, input.key);
    if (prior) {
      if (prior.digest !== digest) throw Error("Operation key conflicts with prior request");
      const metadata = JSON.parse(prior.result);
      return { ...metadata, reportsTo: reportingRoot(metadata.reportsTo) };
    }
    const current = store.db
      .prepare(
        "SELECT version FROM turnless_agent_roster WHERE project_id=? AND native_thread_id=?",
      )
      .get(targetProjectId, input.id);
    if ((current?.version ?? 0) !== input.expectedVersion) throw Error("Roster version conflict");
    const roster = readRoster(store, principal.projectId, threads, projects).members;
    const aliases = unique([
      ...input.aliases,
      ...memberAliases(store, targetProjectId, input.id).filter(
        (alias) =>
          store.db
            .prepare(
              "SELECT 1 FROM turnless_task_members WHERE project_id=? AND native_thread_id=? AND actor=?",
            )
            .get(targetProjectId, input.id, alias) ||
          (input.id.startsWith("import:codex:") && alias === input.id.slice(13)),
      ),
    ]);
    for (const alias of aliases) {
      if (
        threads.some((t) => t.id === alias && t.id !== input.id) ||
        store.db
          .prepare("SELECT 1 FROM turnless_agent_aliases WHERE alias=? AND native_thread_id<>?")
          .get(alias, input.id) ||
        alias === input.id ||
        reportingRoot(alias) === "owner" ||
        roster.some((m) => m.id !== input.id && (m.id === alias || m.aliases.includes(alias)))
      )
        throw Error("Roster alias conflicts with another identity");
      const actor = store.db.prepare("SELECT id,route_id FROM recipients WHERE id=?").get(alias);
      if (actor && !memberAliases(store, targetProjectId, input.id).includes(alias))
        throw Error("Roster alias conflicts with retained Board actor");
      if (actor && actor.id !== actor.route_id)
        throw Error("Roster alias cannot claim a routed child");
    }
    const parents = new Map(roster.map((m) => [m.id, m.reportsTo]));
    parents.set(input.id, input.reportsTo);
    const seen = new Set([input.id]);
    let parent = input.reportsTo;
    while (parent && parent !== "owner") {
      if (seen.has(parent)) throw Error("Roster reporting cycle");
      seen.add(parent);
      parent = parents.get(parent);
    }
    store.db
      .prepare(`INSERT INTO turnless_agent_roster VALUES(?,?,?,?,?,1)
      ON CONFLICT(project_id,native_thread_id) DO UPDATE SET role=excluded.role,reports_to=excluded.reports_to,lifecycle=excluded.lifecycle,version=version+1`)
      .run(targetProjectId, input.id, input.role, input.reportsTo, input.lifecycle);
    store.db
      .prepare("DELETE FROM turnless_agent_aliases WHERE project_id=? AND native_thread_id=?")
      .run(targetProjectId, input.id);
    for (const alias of aliases)
      store.db
        .prepare("INSERT INTO turnless_agent_aliases VALUES(?,?,?)")
        .run(targetProjectId, alias, input.id);
    if (input.group !== undefined) {
      installGroupSchema(store);
      if (input.group === null)
        store.db
          .prepare("DELETE FROM turnless_agent_groups WHERE project_id=? AND native_thread_id=?")
          .run(targetProjectId, input.id);
      else
        store.db
          .prepare(`INSERT INTO turnless_agent_groups VALUES(?,?,?)
          ON CONFLICT(project_id,native_thread_id) DO UPDATE SET grp=excluded.grp`)
          .run(targetProjectId, input.id, input.group);
    }
    if (input.seat) {
      installSeatSchema(store);
      const prior = readSeat(store, targetProjectId, input.id)?.seat;
      const { title: _stale, ...kept } = prior ?? {};
      const seat = {
        ...(prior
          ? kept
          : {
              kind: ["owner", "service", "worker"].includes(input.role) ? input.role : "service",
            }),
        outcome: input.seat.outcome,
      };
      store.db
        .prepare(`INSERT INTO turnless_agent_seats VALUES(?,?,?,NULL,?)
        ON CONFLICT(project_id,native_thread_id) DO UPDATE SET seat=excluded.seat`)
        .run(targetProjectId, input.id, JSON.stringify(seat), new Date().toISOString());
    }
    const metadata = {
      id: input.id,
      version: input.expectedVersion + 1,
      role: input.role,
      reportsTo: input.reportsTo,
      lifecycle: input.lifecycle,
      aliases,
      ...(input.group !== undefined ? { group: input.group } : {}),
    };
    // Whoever enrols an active member (hiring, first run, roster.put) fixes its look now.
    if (input.lifecycle === "active") assignLook(store, targetProjectId, input.id);
    store.db
      .prepare("INSERT INTO turnless_roster_receipts VALUES(?,?,?,?)")
      .run(principal.nativeThreadId, input.key, digest, JSON.stringify(metadata));
    return metadata;
  });
  // Retry receipts contain metadata only. Titles/models always come from T3 now.
  const native = threads.find((t) => t.id === result.id);
  return {
    ...result,
    title: native.title,
    projectId: native.projectId,
    model: native.modelSelection?.model ?? null,
  };
}

/** Upgrade retained lifecycle receipts on existing Boards as well as fresh installs. */
export function migrateAgentOperations(store) {
  store.tx(() => {
    // Older Boards retain create/archive receipts. Widen the CHECK constraint
    // transactionally without changing any operation or its receipt.
    const operationsSql = store.db
      .prepare("SELECT sql FROM sqlite_schema WHERE name='turnless_agent_operations'")
      .get()?.sql;
    if (operationsSql && !operationsSql.includes("'unarchive'")) {
      store.db.exec(`
        ALTER TABLE turnless_agent_operations RENAME TO turnless_agent_operations_previous;
        ${operationsSql.replace("'create','archive'", "'create','archive','unarchive'")};
        INSERT INTO turnless_agent_operations SELECT * FROM turnless_agent_operations_previous;
        DROP TABLE turnless_agent_operations_previous;
      `);
    }
  });
}

/**
 * The user adds or removes a chat from the team on the Mac or phone. It is a
 * roster.put on the chat's own project that keeps the role, reporting line and
 * aliases; taking a chat off archives its roster row, so its history stays.
 * A retry with the same mutation ID changes nothing.
 */
export function setHumanTeamMembership(store, threads, input) {
  installRosterSchema(store);
  const target = threads.find((t) => t.id === input.threadId && !t.deletedAt);
  if (!target) throw Error("That chat no longer exists");
  const projectId = target.projectId;
  const row = store.db
    .prepare(
      "SELECT role,reports_to,lifecycle,version FROM turnless_agent_roster WHERE project_id=? AND native_thread_id=?",
    )
    .get(projectId, target.id);
  const key = `human-team:${input.mutationId}`;
  const receipt = store.db
    .prepare("SELECT 1 FROM turnless_roster_receipts WHERE actor='human' AND key=?")
    .get(key);
  const lifecycle = input.onTeam ? "active" : "archived";
  if (receipt || (row?.lifecycle ?? "archived") === lifecycle) return { changed: false };
  const projects = new Set([projectId]);
  const members = readRoster(store, projectId, threads, [projectId]).members;
  const reportsTo =
    row?.reports_to && (row.reports_to === "owner" || members.some((m) => m.id === row.reports_to))
      ? row.reports_to
      : null;
  const aliases = store.db
    .prepare("SELECT alias FROM turnless_agent_aliases WHERE project_id=? AND native_thread_id=?")
    .all(projectId, target.id)
    .map((r) => r.alias)
    .sort();
  putRoster(
    store,
    { nativeThreadId: "human", projectId, rosterThreads: threads },
    {
      key,
      id: target.id,
      expectedVersion: row?.version ?? 0,
      role: row?.role ?? input.role ?? null,
      reportsTo,
      lifecycle,
      aliases,
    },
    projects,
  );
  return { changed: true };
}
