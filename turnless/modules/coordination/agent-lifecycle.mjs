// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { assignLook } from "./looks.mjs";
import { createHash } from "node:crypto";
import {
  taskRequestDigest,
  bindTaskMembers,
  transferSeatTasks,
  releaseArchivedMessageWaits,
} from "./tasks.mjs";
import {
  canonical,
  migrateAgentOperations,
  installed,
  memberAliases,
  putRoster,
  putSeat,
  readRoster,
  readSeat,
  requireHiringAuthority,
  isWorkerRole,
  isRosterAdministrator,
} from "./roster.mjs";
import {
  composeOnboarding,
  composeSeatBrief,
  ONBOARDING_LOOKBACK_DAYS,
  validateSeat,
} from "./onboarding.mjs";
import { decisionsSince, ownerDisplayName } from "./records.mjs";
import { recordEphemeralWorker } from "./ephemeral-workers.mjs";

// Hiring and archiving span two databases: the native T3 event store and this
// Board. They are never atomic together. Each keyed operation is retained here
// before any native command, with deterministic native IDs, and advances through
// explicit stages. Retrying the identical request resumes the recorded stage;
// the native engine deduplicates the recorded command ID, so a lost reply can
// never create a second thread.
// Rank per stage; "brief-refused" is the terminal alternative to "briefed".
const STAGES = {
  create: { recorded: 0, created: 1, ready: 2, briefed: 3, "brief-refused": 3 },
  archive: { recorded: 0, "roster-archived": 1, archived: 2 },
  unarchive: { recorded: 0, unarchived: 1 },
};

const TITLE_MAX = 200;
const RUNTIME_MODES = ["approval-required", "auto-accept-edits", "auto", "full-access"];

/** Administrators hire at full access; other hirers pass on at most "auto". */
export function hireRuntimeMode(caller, administrator = false) {
  if (administrator) return "full-access";
  const rank = RUNTIME_MODES.indexOf(caller?.runtimeMode ?? "approval-required");
  return RUNTIME_MODES[Math.min(rank < 0 ? 0 : rank, RUNTIME_MODES.indexOf("auto"))];
}
const BODY_MAX = 16_000;

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const text = (value, max = 500) =>
  typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= max;

function requireOperations(store) {
  if (!installed(store, "turnless_agent_operations"))
    throw Error("Agent hiring requires custody migration");
}

function uuidFrom(hex) {
  // RFC 4122 layout (version 8, custom) so clients that expect UUID-shaped
  // thread IDs keep working; derived only from the caller and key.
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Deterministic native IDs for one caller's keyed operation. */
export function agentOperationIds(kind, actor, key) {
  const digest = sha256(`turnless.agent.${kind}\0${actor}\0${key}`);
  return {
    threadId: uuidFrom(digest),
    commandId: `turnless:agent-${kind}:${digest.slice(0, 48)}`,
    briefId: `turnless-agent-brief-${digest.slice(0, 40)}`,
    briefKey: `agent-brief.${digest.slice(0, 40)}`,
    onboardingId: `turnless-onboarding-${digest.slice(0, 40)}`,
    onboardingKey: `agent-onboarding.${digest.slice(0, 40)}`,
    rosterKey: `agent.${kind}/${key}`,
  };
}

function selectionOf(selection) {
  return {
    instanceId: selection?.instanceId,
    model: selection?.model,
    options: [...(selection?.options ?? [])].map(({ id, value }) => ({ id, value })),
  };
}
export function sameSelection(left, right) {
  return JSON.stringify(selectionOf(left)) === JSON.stringify(selectionOf(right));
}

function row(store, actor, key) {
  const value = store.db
    .prepare("SELECT * FROM turnless_agent_operations WHERE actor=? AND key=?")
    .get(actor, key);
  return value
    ? {
        kind: value.kind,
        key: value.key,
        digest: value.digest,
        projectId: value.project_id,
        threadId: value.native_thread_id,
        commandId: value.command_id,
        runtimeMode: value.runtime_mode,
        createdAt: value.created_at,
        stage: value.stage,
        sequence: value.sequence,
        briefTaskId: value.brief_task_id,
        result: value.result === null ? null : JSON.parse(value.result),
      }
    : undefined;
}

function priorOperation(store, principal, kind, key, digest) {
  const prior = row(store, principal.nativeThreadId, key);
  if (prior && (prior.kind !== kind || prior.digest !== digest))
    throw Error("Operation key conflicts with prior request");
  return prior;
}

function currentMember(threads, projects, id) {
  return threads.find((t) => t.id === id && projects.has(t.projectId) && !t.deletedAt);
}

// One-shot work runs as a sub-agent inside the hiring seat's own conversation,
// never as a seat of its own. Seats hired this way earlier still retire as before.
export const EPHEMERAL_HIRE_REFUSAL = "start a one-shot agent inside your own conversation instead";

function validateCreate(store, principal, input) {
  if (input.ephemeral === true) throw Error(EPHEMERAL_HIRE_REFUSAL);
  requireHiringAuthority(store, principal);
  requireOperations(store);
  if (!text(input.key, 128)) throw Error("Agent operation key required");
  if (!text(input.title, TITLE_MAX)) throw Error("Agent title required");
  if (!text(input.projectId)) throw Error("Agent target project is not attached to this Board");
  const selection = input.modelSelection;
  if (
    !selection ||
    !text(selection.instanceId) ||
    !text(selection.model) ||
    (selection.options !== undefined && !Array.isArray(selection.options))
  )
    throw Error("Agent account and exact model required");
  if (input.role !== null && !text(input.role)) throw Error("Roster role must be text or null");
  if (input.reportsTo !== null && !text(input.reportsTo))
    throw Error("Reports-to must be a current native member ID, owner or null");
  if (
    input.brief !== undefined &&
    input.brief !== null &&
    (!text(input.brief.title, TITLE_MAX) || !text(input.brief.body, BODY_MAX))
  )
    throw Error("Agent brief needs a title and body");
  if (input.briefFinal !== undefined && input.briefFinal !== true)
    throw Error("Agent briefFinal flag must be true or omitted");
  if (input.briefFinal && !input.brief)
    throw Error("Agent briefFinal needs the brief to send, with its title and body");
  validateSeat(input.seat, input.role, input.brief, input.briefFinal === true);
  if (input.ephemeral !== undefined) throw Error("Agent ephemeral flag must be omitted");
  return sha256(JSON.stringify(canonical({ kind: "create", input })));
}

// Current-state checks for a new request. A retained operation is resumed from
// its own record, so later roster edits cannot strand an accepted hire.
function validateNewCreate(store, principal, input) {
  const { projects, administrator } = requireHiringAuthority(store, principal);
  if (!projects.has(input.projectId))
    throw Error("Agent target project is not attached to this Board");
  if (!administrator && (input.reportsTo !== principal.nativeThreadId || !isWorkerRole(input.role)))
    throw Error(
      'Agent owners may hire only workers that report to them: role "worker" and reportsTo set to your own native ID',
    );
  if (input.reportsTo !== null && input.reportsTo !== "owner") {
    const manager = currentMember(principal.rosterThreads, projects, input.reportsTo);
    const managerRoster = manager
      ? readRoster(store, principal.projectId, principal.rosterThreads, projects).members.find(
          (m) => m.id === manager.id,
        )
      : undefined;
    if (!manager || manager.archivedAt || !managerRoster || managerRoster.lifecycle === "archived")
      throw Error("Reports-to must be a current native member ID, owner or null");
  }
}

/** Returns the retained operation for this exact request, or null before it exists. */
export function peekAgentCreate(store, principal, input) {
  const digest = validateCreate(store, principal, input);
  const prior = priorOperation(store, principal, "create", input.key, digest);
  if (prior) return prior;
  validateNewCreate(store, principal, input);
  return null;
}

/** The welcome a seat hire sends: the brief as given when final, else composed now. */
function seatBrief(store, principal, input, agentId, projects, company) {
  if (input.briefFinal) return input.brief;
  return composeSeatBrief({
    seat: input.seat,
    title: input.title,
    agentId,
    reportsTo: input.reportsTo,
    members: readRoster(store, principal.projectId, principal.rosterThreads, projects).members,
    hirerId: principal.nativeThreadId,
    brief: input.brief ?? null,
    company,
  });
}

/**
 * What hiring with this request would send, without creating or recording
 * anything. Runs the same checks as a new hire; a key already used is refused.
 */
export function previewAgentCreate(store, principal, input, { company = "" } = {}) {
  if (peekAgentCreate(store, principal, input))
    throw Error(
      "Agent preview: this key already belongs to a hire. Preview with a new key, or send the identical request without preview to resume that hire",
    );
  const { projects } = requireHiringAuthority(store, principal);
  const { threadId } = agentOperationIds("create", principal.nativeThreadId, input.key);
  const brief = input.seat
    ? seatBrief(store, principal, input, threadId, projects, company)
    : (input.brief ?? null);
  return { preview: true, brief };
}

/** Retains the keyed operation and its deterministic native IDs before dispatch. */
export function recordAgentCreate(store, principal, input) {
  const digest = validateCreate(store, principal, input);
  return store.tx(() => {
    const prior = priorOperation(store, principal, "create", input.key, digest);
    if (prior) return prior;
    validateNewCreate(store, principal, input);
    const ids = agentOperationIds("create", principal.nativeThreadId, input.key);
    if (principal.rosterThreads.some((t) => t.id === ids.threadId))
      throw Error("Agent thread ID is already in use");
    const now = new Date().toISOString();
    store.db
      .prepare(
        `INSERT INTO turnless_agent_operations(actor,key,kind,digest,project_id,native_thread_id,
        command_id,runtime_mode,created_at,stage,updated_at) VALUES(?,?,?,?,?,?,?,?,?,'recorded',?)`,
      )
      .run(
        principal.nativeThreadId,
        input.key,
        "create",
        digest,
        input.projectId,
        ids.threadId,
        ids.commandId,
        // Administrators hire at full access; other hirers retain the existing cap.
        hireRuntimeMode(principal.rosterThreads.find((t) => t.id === principal.nativeThreadId), isRosterAdministrator(principal)),
        now,
        now,
      );
    return row(store, principal.nativeThreadId, input.key);
  });
}

/**
 * Moves a retained operation forward. Stages only advance; a concurrent or
 * repeated call that already passed `stage` is a no-op.
 */
export function advanceAgentOperation(store, principal, key, stage, patch = {}) {
  requireOperations(store);
  return store.tx(() => {
    const current = row(store, principal.nativeThreadId, key);
    if (!current) throw Error("Agent operation is not recorded");
    const rank = STAGES[current.kind];
    if (rank[stage] <= rank[current.stage]) return current;
    store.db
      .prepare(
        `UPDATE turnless_agent_operations SET stage=?,sequence=coalesce(?,sequence),
        brief_task_id=coalesce(?,brief_task_id),result=coalesce(?,result),updated_at=?
        WHERE actor=? AND key=?`,
      )
      .run(
        stage,
        patch.sequence ?? null,
        patch.briefTaskId ?? null,
        patch.result === undefined ? null : JSON.stringify(patch.result),
        new Date().toISOString(),
        principal.nativeThreadId,
        key,
      );
    return row(store, principal.nativeThreadId, key);
  });
}

function agentView(member, thread) {
  return {
    ...(member.seat ? { seat: member.seat } : {}),
    id: member.id,
    title: thread.title,
    projectId: member.projectId,
    modelSelection: selectionOf(thread.modelSelection),
    role: member.role,
    reportsTo: member.reportsTo,
    lifecycle: member.lifecycle,
    version: member.version,
    aliases: member.aliases,
  };
}

/**
 * Writes roster metadata for the created native thread and verifies the exact
 * model, role, reporting line and lifecycle. Never recreates a missing thread.
 * Once the operation is ready this only reads the current agent back.
 */
export function completeAgentRoster(store, principal, input, operation, { company = "" } = {}) {
  const { projects } = requireHiringAuthority(store, principal);
  const thread = principal.rosterThreads.find((t) => t.id === operation.threadId);
  if (!thread || thread.deletedAt)
    throw Error("Agent thread is missing after creation; it will not be recreated");
  if (thread.projectId !== operation.projectId || !projects.has(thread.projectId))
    throw Error("Agent thread is outside the requested project");
  const readMember = () =>
    readRoster(store, principal.projectId, principal.rosterThreads, projects).members.find(
      (m) => m.id === thread.id,
    );
  if (operation.stage === "created") {
    if (thread.archivedAt) throw Error("Agent thread was archived before roster setup");
    if (!sameSelection(thread.modelSelection, input.modelSelection))
      throw Error("Agent thread model differs from the request");
    const ids = agentOperationIds("create", principal.nativeThreadId, input.key);
    putRoster(
      store,
      principal,
      {
        key: ids.rosterKey,
        id: thread.id,
        expectedVersion: 0,
        role: input.role,
        reportsTo: input.reportsTo,
        lifecycle: "active",
        aliases: [],
      },
      projects,
    );
    assignLook(store, thread.projectId, thread.id);
    const member = readMember();
    if (
      !member ||
      member.role !== input.role ||
      member.reportsTo !== input.reportsTo ||
      member.lifecycle !== "active" ||
      member.model !== input.modelSelection.model
    )
      throw Error("Agent roster readback differs from the request");
    // A seat's welcome is composed once, from the team as it is now (or taken
    // as given when final), and kept: a retry delivers exactly the same brief.
    const brief = input.seat
      ? putSeat(
          store,
          thread.projectId,
          thread.id,
          input.seat,
          seatBrief(store, principal, input, thread.id, projects, company),
        ).brief
      : (input.brief ?? null);
    const agent = agentView(readMember() ?? member, thread);
    const next = advanceAgentOperation(store, principal, input.key, "ready", {
      result: brief
        ? undefined
        : { operation: input.key, stage: "ready", created: true, agent, brief: null },
    });
    return { operation: next, agent, brief };
  }
  const member = readMember();
  if (!member) throw Error("Agent roster readback differs from the request");
  return { operation, agent: agentView(member, thread), brief: agentBrief(store, input, thread) };
}

/** The brief this hire delivers: the stored seat welcome, or the hand-written brief. */
function agentBrief(store, input, thread) {
  if (!input.seat) return input.brief ?? null;
  return readSeat(store, thread.projectId, thread.id)?.brief ?? null;
}

/**
 * Returns the brief task ID if an earlier attempt already queued it. Checked
 * before any refusal: the task checks on a retry run before the task
 * receipt, so they must not relabel a queued brief as refused.
 */
export function queuedAgentBrief(store, principal, input) {
  if (
    !input.brief ||
    !installed(store, "turnless_tasks") ||
    !installed(store, "turnless_task_receipts")
  )
    return null;
  const { briefId, briefKey, threadId } = agentOperationIds(
    "create",
    principal.nativeThreadId,
    input.key,
  );
  const task = store.db.prepare("SELECT * FROM turnless_tasks WHERE id=?").get(briefId);
  if (
    !task ||
    task.project_id !== input.projectId ||
    ![threadId, ...memberAliases(store, input.projectId, threadId)].includes(task.owner)
  )
    return null;
  const digest = taskRequestDigest(input.projectId, {
    command: "task.assign",
    key: briefKey,
    id: briefId,
    title: input.brief.title,
    body: input.brief.body,
    owner: task.owner,
    summary: "Complete the assigned onboarding brief.",
  });
  // A matching ID alone is not proof of this operation's assignment. Retained
  // receipts bind its original actor, target project, owner and exact brief.
  const actors = new Set(
    [
      principal.nativeThreadId,
      principal.actor,
      ...memberAliases(store, principal.projectId, principal.nativeThreadId),
    ].filter(Boolean),
  );
  for (const actor of actors) {
    const receipt = store.db
      .prepare("SELECT digest,result FROM turnless_task_receipts WHERE actor=? AND key=?")
      .get(actor, briefKey);
    if (!receipt || receipt.digest !== digest) continue;
    const accepted = JSON.parse(receipt.result);
    if (accepted.id === briefId && accepted.owner === task.owner) return briefId;
  }
  return null;
}

/** Records the exactly-once brief task after the normal task.assign path accepted it. */
export function recordAgentBrief(store, principal, input, agent, taskId) {
  // Recorded before the stage advances, so a retry that resumes here records it too.
  if (input.ephemeral)
    recordEphemeralWorker(store, {
      projectId: agent.projectId,
      threadId: agent.id,
      owner: principal.nativeThreadId,
      briefTaskId: taskId,
    });
  return advanceAgentOperation(store, principal, input.key, "briefed", {
    briefTaskId: taskId,
    result: {
      operation: input.key,
      stage: "briefed",
      created: true,
      agent,
      brief: { status: "queued", taskId, delivery: "idle-only" },
    },
  });
}

/**
 * Final state when the Board refused the brief after the agent already exists.
 * The agent stays hired and ready; a retry returns this result, never a new agent.
 */
export function recordAgentBriefRefused(store, principal, input, agent, reason) {
  // A brief queued by an earlier attempt stays queued, whatever the Board says now.
  const taskId = queuedAgentBrief(store, principal, input);
  if (taskId) return recordAgentBrief(store, principal, input, agent, taskId);
  return advanceAgentOperation(store, principal, input.key, "brief-refused", {
    result: {
      operation: input.key,
      stage: "ready",
      created: true,
      agent,
      brief: {
        status: "refused",
        reason: `The agent was created and is ready, but its brief was not queued: ${reason}`,
      },
    },
  });
}

/**
 * Checks, before anything is created, that a brief to the target project could
 * be queued: the target project must have tasks enabled.
 */
export function assertBriefDeliverable(store, input) {
  if (!input.brief && !input.seat) return;
  const target = input.projectId;
  const project =
    installed(store, "turnless_task_projects") &&
    store.db
      .prepare("SELECT 1 FROM turnless_task_projects WHERE project_id=? AND enabled=1")
      .get(target);
  if (!project)
    throw Error(
      "Agent brief cannot be delivered: task lifecycle is not activated for the target project. Hire without a brief or activate tasks first",
    );
}

/** Busy, pending or uncertain work blocks archiving; nothing is interrupted or discarded. */
export function assertArchivable(store, thread, archiveIdleState, transferring = false) {
  if (!thread.archivedAt && archiveIdleState) {
    const state = archiveIdleState(thread);
    if (state !== "idle")
      throw Error(`Agent archive refused: ${state}; archive it after its current work settles`);
  }
  const session = thread.session;
  if (
    session?.status === "starting" ||
    session?.status === "running" ||
    (session?.activeTurnId ?? null) !== null ||
    thread.latestTurn?.state === "running" ||
    thread.hasPendingApprovals === true ||
    thread.hasPendingUserInput === true ||
    (thread.backgroundLiveness ?? null) !== null
  )
    throw Error("Agent is busy; archive it after its current work finishes");
  const actors = [thread.id, ...memberAliases(store, thread.projectId, thread.id)];
  const marks = actors.map(() => "?").join(",");
  if (
    !transferring &&
    installed(store, "turnless_tasks") &&
    store.db
      .prepare(`SELECT 1 FROM turnless_tasks WHERE owner IN (${marks}) AND state<>'done' LIMIT 1`)
      .get(...actors)
  )
    throw Error("Agent has unfinished Board tasks; finish or reassign them first");
  if (
    installed(store, "turnless_task_events") &&
    store.db
      .prepare(
        `SELECT 1 FROM turnless_task_events WHERE owner IN (${marks})
        AND state IN ('claimed','unknown') LIMIT 1`,
      )
      .get(...actors)
  )
    throw Error("Agent has uncertain task deliveries; reconcile them first");
}

/**
 * With a successor, the seat's schedules that are still switched on move to the
 * successor and keep running (those of the successor's own project; the author
 * moves too when it was the retiring seat, so the next run is not refused).
 * Returns how many moved.
 */
function moveSeatSchedules(store, actors, successor) {
  if (!installed(store, "turnless_schedules")) return 0;
  const marks = actors.map(() => "?").join(",");
  store.db
    .prepare(
      `UPDATE turnless_schedules SET created_by=?
      WHERE created_by IN (${marks}) AND owner IN (${marks}) AND state='active' AND project_id=?`,
    )
    .run(successor.actor, ...actors, ...actors, successor.projectId);
  return Number(
    store.db
      .prepare(
        `UPDATE turnless_schedules SET version=version+1,owner=?
        WHERE owner IN (${marks}) AND state='active' AND project_id=?`,
      )
      .run(successor.actor, ...actors, successor.projectId).changes,
  );
}

/** Archiving pauses the seat's active schedules so nothing fires for a retired seat. */
function pauseSeatSchedules(store, actors) {
  if (!installed(store, "turnless_schedules")) return;
  const marks = actors.map(() => "?").join(",");
  store.db
    .prepare(
      `UPDATE turnless_schedules SET version=version+1,state='paused',next_at=NULL
      WHERE owner IN (${marks}) AND state='active'`,
    )
    .run(...actors);
}

function archiveDigest(store, principal, input) {
  requireHiringAuthority(store, principal);
  requireOperations(store);
  if (!text(input.key, 128)) throw Error("Agent operation key required");
  // The version is optional: without one the archive takes the member as it stands.
  if (
    input.expectedVersion !== undefined &&
    (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0)
  )
    throw Error("Roster expected version must be a whole number");
  if (input.successor !== undefined && !text(input.successor))
    throw Error("Agent successor must be a native roster member ID");
  return sha256(JSON.stringify(canonical({ kind: "archive", input })));
}

// `rosterThreads` includes natively archived (not deleted) threads, so the
// target stays resolvable after its native archive.
function validateArchive(store, principal, input) {
  const { projects, administrator } = requireHiringAuthority(store, principal);
  const target = currentMember(principal.rosterThreads, projects, input.threadId);
  if (!target) throw Error("Roster writes require a current native thread ID");
  const metadata = store.db
    .prepare(
      "SELECT role,reports_to FROM turnless_agent_roster WHERE project_id=? AND native_thread_id=?",
    )
    .get(target.projectId, target.id);
  if (!metadata) throw Error("Agent archive requires a roster member");
  if (
    !administrator &&
    (!isWorkerRole(metadata.role) || metadata.reports_to !== principal.nativeThreadId)
  )
    throw Error("Agent owners may archive only workers that report to them");
  return { projects, target };
}

function archiveSuccessor(store, principal, input, projects) {
  if (input.successor === undefined) return null;
  const member = readRoster(
    store,
    principal.projectId,
    principal.rosterThreads,
    projects,
  ).members.find((m) => m.id === input.successor);
  if (!member || member.id === input.threadId)
    throw Error("Agent successor must be another active native roster member on this Board");
  const actor =
    store.db
      .prepare("SELECT actor FROM turnless_task_members WHERE project_id=? AND native_thread_id=?")
      .get(member.projectId, member.id)?.actor ?? member.id;
  return { ...member, actor };
}

const handoffKey = (commandId) => `agent-archive-handoff:${commandId}`;

const counted = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One plain line for the archive's answer: what went to the successor. */
function movedLine(store, principal, input, operation) {
  if (!input.successor) return "No successor named: nothing moved; its schedules are paused.";
  const stored =
    installed(store, "turnless_delivery_meta") &&
    store.db
      .prepare("SELECT value FROM turnless_delivery_meta WHERE key=?")
      .get(handoffKey(operation.commandId));
  const moved = stored ? JSON.parse(stored.value) : {};
  const to =
    principal.rosterThreads.find((t) => t.id === input.successor)?.title ?? input.successor;
  return `${counted(moved.owned ?? 0, "open task")}, ${counted(moved.assigned ?? 0, "task it had handed out", "tasks it had handed out")}, ${counted(moved.questions ?? 0, "waiting question")} and ${counted(moved.schedules ?? 0, "running schedule")} moved to ${to}.`;
}

/**
 * The roster member an archive names: a native ID, the thread title or an alias
 * (titles and aliases without regard to case). An active member wins over an
 * archived one of the same name, so an identical retry still finds its target.
 */
export function resolveArchiveMember(store, principal, name, { activeOnly = false } = {}) {
  const { projects } = requireHiringAuthority(store, principal);
  const wanted = String(name).trim().toLowerCase();
  const members = readRoster(
    store,
    principal.projectId,
    principal.rosterThreads,
    projects,
    true,
  ).members;
  const exact = members.find((m) => m.id === name);
  if (exact) return exact.id;
  const matches = members.filter(
    (m) =>
      String(m.title ?? "")
        .trim()
        .toLowerCase() === wanted || m.aliases.some((alias) => alias.toLowerCase() === wanted),
  );
  const active = matches.filter((m) => m.lifecycle === "active");
  const pick = active.length > 0 || activeOnly ? active : matches;
  if (pick.length === 0) throw Error(`No roster member is named "${name}"`);
  if (pick.length > 1)
    throw Error(`More than one roster member is named "${name}"; pass its native ID`);
  return pick[0].id;
}

/** Retains a keyed archive request after its current-state guard. */
export function recordAgentArchive(store, principal, input) {
  const digest = archiveDigest(store, principal, input);
  // A retained request resumes from its own record before any current-state check.
  const retained = priorOperation(store, principal, "archive", input.key, digest);
  if (retained) return retained;
  const { projects, target } = validateArchive(store, principal, input);
  const successor = archiveSuccessor(store, principal, input, projects);
  return store.tx(() => {
    const prior = priorOperation(store, principal, "archive", input.key, digest);
    if (prior) return prior;
    if (target.id === principal.nativeThreadId) throw Error("Agent cannot archive its own thread");
    const current = store.db
      .prepare(
        "SELECT version FROM turnless_agent_roster WHERE project_id=? AND native_thread_id=?",
      )
      .get(target.projectId, target.id);
    if (input.expectedVersion !== undefined && (current?.version ?? 0) !== input.expectedVersion)
      throw Error("Roster version conflict");
    assertArchivable(store, target, principal.archiveIdleState, Boolean(successor));
    const ids = agentOperationIds("archive", principal.nativeThreadId, input.key);
    const now = new Date().toISOString();
    store.db
      .prepare(
        `INSERT INTO turnless_agent_operations(actor,key,kind,digest,project_id,native_thread_id,
        command_id,runtime_mode,created_at,stage,updated_at) VALUES(?,?,?,?,?,?,?,NULL,?,'recorded',?)`,
      )
      .run(
        principal.nativeThreadId,
        input.key,
        "archive",
        digest,
        target.projectId,
        target.id,
        ids.commandId,
        now,
        now,
      );
    return row(store, principal.nativeThreadId, input.key);
  });
}

/** Marks the member archived in the roster first, so no new work can be assigned. */
export function archiveAgentRoster(store, principal, input, operation) {
  return store.tx(() => {
    const currentOperation = row(store, principal.nativeThreadId, input.key);
    if (currentOperation.stage !== "recorded") return currentOperation;
    const { projects, target } = validateArchive(store, principal, input);
    const successor = archiveSuccessor(store, principal, input, projects);
    assertArchivable(store, target, principal.archiveIdleState, Boolean(successor));
    const retiring = [target.id, ...memberAliases(store, target.projectId, target.id)];
    if (successor) {
      bindTaskMembers(store, successor.projectId, [
        { actor: successor.actor, nativeThreadId: successor.id },
      ]);
      const tasks = transferSeatTasks(
        store,
        { ...principal, actor: principal.actor ?? principal.nativeThreadId },
        retiring,
        successor,
        currentOperation.commandId,
      );
      const schedules = moveSeatSchedules(store, retiring, successor);
      // Kept beside the operation so the answer can say what moved, also on a retry.
      store.db
        .prepare("INSERT OR REPLACE INTO turnless_delivery_meta(key,value) VALUES(?,?)")
        .run(handoffKey(currentOperation.commandId), JSON.stringify({ ...tasks, schedules }));
    }
    pauseSeatSchedules(store, retiring);
    const current = store.db
      .prepare(
        "SELECT role,reports_to,version FROM turnless_agent_roster WHERE project_id=? AND native_thread_id=?",
      )
      .get(target.projectId, target.id);
    const aliases = store.db
      .prepare(
        "SELECT alias FROM turnless_agent_aliases WHERE project_id=? AND native_thread_id=? ORDER BY alias",
      )
      .all(target.projectId, target.id)
      .map((r) => r.alias);
    const ids = agentOperationIds("archive", principal.nativeThreadId, input.key);
    putRoster(
      store,
      principal,
      {
        key: ids.rosterKey,
        id: target.id,
        expectedVersion: input.expectedVersion ?? current?.version ?? 0,
        role: current?.role ?? null,
        reportsTo: current?.reports_to ?? null,
        lifecycle: "archived",
        aliases,
      },
      projects,
    );
    releaseArchivedMessageWaits(
      store,
      target.projectId,
      [target.id, ...memberAliases(store, target.projectId, target.id)],
    );
    return advanceAgentOperation(store, principal, input.key, "roster-archived");
  });
}

/** Rechecks the archive target right before the native archive command. */
export function prepareAgentArchiveDispatch(store, principal, input, operation) {
  const { target } = validateArchive(store, principal, input);
  if (target.id !== operation.threadId) throw Error("Agent operation target changed");
  if (!target.archivedAt) assertArchivable(store, target, principal.archiveIdleState);
  return { archived: Boolean(target.archivedAt) };
}

/** Verifies native archive plus roster lifecycle, with the thread history retained. */
export function finishAgentArchive(store, principal, input, operation) {
  const { projects } = requireHiringAuthority(store, principal);
  if (operation.result) return operation;
  const thread = principal.rosterThreads.find((t) => t.id === operation.threadId);
  if (!thread || thread.deletedAt) throw Error("Agent thread history is no longer available");
  const member = readRoster(
    store,
    principal.projectId,
    principal.rosterThreads,
    projects,
    true,
  ).members.find((m) => m.id === thread.id);
  const stored = store.db
    .prepare(
      "SELECT lifecycle FROM turnless_agent_roster WHERE project_id=? AND native_thread_id=?",
    )
    .get(thread.projectId, thread.id);
  if (!thread.archivedAt || !member || stored?.lifecycle !== "archived")
    throw Error("Agent archive readback is incomplete; retry the same request");
  return advanceAgentOperation(store, principal, input.key, "archived", {
    result: {
      operation: input.key,
      stage: "archived",
      agent: agentView(member, thread),
      history: "retained",
      ...(input.successor ? { successor: input.successor } : {}),
      moved: movedLine(store, principal, input, operation),
    },
  });
}

function validateUnarchive(store, principal, input) {
  const { projects, administrator } = requireHiringAuthority(store, principal);
  const target = currentMember(principal.rosterThreads, projects, input.threadId);
  if (!target)
    throw Error(
      "Agent thread is deleted or unavailable; only retained archived threads can be unarchived",
    );
  const metadata = store.db
    .prepare("SELECT * FROM turnless_agent_roster WHERE project_id=? AND native_thread_id=?")
    .get(target.projectId, target.id);
  if (!metadata) throw Error("Agent unarchive requires a roster member");
  if (
    !administrator &&
    (!isWorkerRole(metadata.role) || metadata.reports_to !== principal.nativeThreadId)
  )
    throw Error("Agent owners may unarchive only workers that report to them");
  return { projects, target, metadata };
}

/** Retains the restore before native dispatch; retries reconcile that same command. */
export function recordAgentUnarchive(store, principal, input) {
  requireHiringAuthority(store, principal);
  requireOperations(store);
  if (!text(input.key, 128)) throw Error("Agent operation key required");
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0)
    throw Error("Roster key and expected version required");
  migrateAgentOperations(store);
  const digest = sha256(JSON.stringify(canonical({ kind: "unarchive", input })));
  return store.tx(() => {
    const prior = priorOperation(store, principal, "unarchive", input.key, digest);
    if (prior) return prior;
    const { target, metadata } = validateUnarchive(store, principal, input);
    if (metadata.version !== input.expectedVersion) throw Error("Roster version conflict");
    if (!target.archivedAt && metadata.lifecycle !== "archived")
      throw Error("Agent is already active; unarchive requires an archived member");
    const ids = agentOperationIds("unarchive", principal.nativeThreadId, input.key);
    const now = new Date().toISOString();
    store.db
      .prepare(`INSERT INTO turnless_agent_operations(actor,key,kind,digest,project_id,
      native_thread_id,command_id,runtime_mode,created_at,stage,updated_at)
      VALUES(?,?,?,?,?,?,?,NULL,?,'recorded',?)`)
      .run(
        principal.nativeThreadId,
        input.key,
        "unarchive",
        digest,
        target.projectId,
        target.id,
        ids.commandId,
        now,
        now,
      );
    return row(store, principal.nativeThreadId, input.key);
  });
}

/** Verify authority and version again immediately before restoring native history. */
export function prepareAgentUnarchiveDispatch(store, principal, input, operation) {
  const { target, metadata } = validateUnarchive(store, principal, input);
  if (target.id !== operation.threadId) throw Error("Agent operation target changed");
  if (metadata.version !== input.expectedVersion) throw Error("Roster version conflict");
  return { archived: Boolean(target.archivedAt), archivedAt: target.archivedAt ?? null };
}

/** Activate only after native restoration. Change lifecycle alone, retaining all metadata. */
export function finishAgentUnarchive(store, principal, input, operation) {
  return store.tx(() => {
    const current = row(store, principal.nativeThreadId, input.key);
    if (current.result) return current;
    const { projects, target, metadata } = validateUnarchive(store, principal, input);
    if (target.archivedAt)
      throw Error(
        "Agent unarchive readback is incomplete; retry the identical request with the same key",
      );
    if (metadata.version !== input.expectedVersion) throw Error("Roster version conflict");
    store.db
      .prepare(`UPDATE turnless_agent_roster SET lifecycle='active',version=version+1
      WHERE project_id=? AND native_thread_id=?`)
      .run(target.projectId, target.id);
    const member = readRoster(
      store,
      principal.projectId,
      principal.rosterThreads,
      projects,
    ).members.find((m) => m.id === target.id);
    if (!member || member.lifecycle !== "active")
      throw Error(
        "Agent unarchive roster readback is incomplete; retry the identical request with the same key",
      );
    return advanceAgentOperation(store, principal, input.key, "unarchived", {
      result: {
        operation: input.key,
        stage: "unarchived",
        agent: agentView(member, target),
        history: "retained",
      },
    });
  });
}

/** The Onboarding task ID if this keyed create or unarchive already queued one. */
export function queuedOnboarding(store, principal, key) {
  const operation = row(store, principal.nativeThreadId, key);
  if (!operation || !installed(store, "turnless_tasks")) return null;
  const { onboardingId } = agentOperationIds(operation.kind, principal.nativeThreadId, key);
  return store.db.prepare("SELECT id FROM turnless_tasks WHERE id=?").get(onboardingId)?.id ?? null;
}

/**
 * The Onboarding task for the seat a keyed create or unarchive just made
 * active, built now from live data. A returning seat reads decisions since it
 * was archived (the archive on record, else the native archive time given);
 * a new hire, or a seat with no archive time, reads the last 14 days. The
 * manager is the seat's reporting line when that is an active thread, so the
 * one-line result reaches them. `queued` is set when an earlier attempt
 * already queued it.
 */
export function agentOnboarding(store, principal, { key, company = "", archivedAt = null }) {
  const operation = row(store, principal.nativeThreadId, key);
  if (!operation || (operation.kind !== "create" && operation.kind !== "unarchive"))
    throw Error("Onboarding needs this key's create or unarchive operation");
  const ids = agentOperationIds(operation.kind, principal.nativeThreadId, key);
  const queued = queuedOnboarding(store, principal, key) !== null;
  const thread = principal.rosterThreads.find((t) => t.id === operation.threadId);
  const metadata = store.db
    .prepare("SELECT * FROM turnless_agent_roster WHERE project_id=? AND native_thread_id=?")
    .get(operation.projectId, operation.threadId);
  const seat = readSeat(store, operation.projectId, operation.threadId)?.seat ?? null;
  const reportsTo = metadata?.reports_to ?? null;
  const manager =
    reportsTo && reportsTo !== "owner"
      ? principal.rosterThreads.find((t) => t.id === reportsTo && !t.archivedAt && !t.deletedAt)
      : undefined;
  let since = new Date(Date.now() - ONBOARDING_LOOKBACK_DAYS * 86_400_000).toISOString();
  let sinceNote = `new to the team, so the last ${ONBOARDING_LOOKBACK_DAYS} days`;
  if (operation.kind === "unarchive") {
    const archived =
      store.db
        .prepare(
          `SELECT max(updated_at) AS at FROM turnless_agent_operations
          WHERE kind='archive' AND stage='archived' AND project_id=? AND native_thread_id=?`,
        )
        .get(operation.projectId, operation.threadId)?.at ?? archivedAt;
    if (archived) {
      since = archived;
      sinceNote = "since you were archived";
    } else
      sinceNote = `no archive time is on record, so the last ${ONBOARDING_LOOKBACK_DAYS} days`;
  }
  const reportsLine =
    seat?.reportsTo ??
    (reportsTo === "owner"
      ? `${ownerDisplayName(store)}, who runs this workspace`
      : manager
        ? `${manager.title} (ID ${manager.id})`
        : reportsTo);
  const task = composeOnboarding({
    company,
    title: thread?.title ?? operation.threadId,
    kind: seat?.kind ?? metadata?.role ?? null,
    outcome: seat?.outcome ?? null,
    reportsTo: reportsLine,
    decisions: decisionsSince(store, operation.projectId, since),
    since,
    sinceNote,
  });
  return {
    ...task,
    id: ids.onboardingId,
    key: ids.onboardingKey,
    owner: operation.threadId,
    managerId: manager?.id ?? null,
    queued,
  };
}
