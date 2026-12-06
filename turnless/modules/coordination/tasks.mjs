// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as NodeCrypto from "node:crypto";
const { createHash } = NodeCrypto;
import { answerDraftQuestion, workflowQuestion } from "./workflow-drafts.mjs";
import { answerStepQuestion } from "./workflow-actions.mjs";
import { linkedWorkflowHold } from "./workflow-steps.mjs";
import { postProjectMessage } from "./project-post.mjs";
import { assertTaskProjectsEnabled } from "./task-scope.mjs";
import { TODO_NEXT_ACTION } from "./task-wake.mjs";
import { isRosterAdministrator } from "./roster.mjs";
import { normalizeHandoff } from "./handoff.mjs";
import { decisionFromAnswer } from "./records.mjs";
import { removeLegacyBoardTeams } from "./remove-board-teams.mjs";

// Creates the task tables when missing. Idempotent: an existing Board keeps its
// task data. Obsolete Board-team metadata is migrated away.
export function installTaskSchema(store) {
  store.tx(() => {
    store.db.exec(`
    CREATE TABLE IF NOT EXISTS turnless_tasks (
      id TEXT PRIMARY KEY REFERENCES messages(id), project_id TEXT NOT NULL,
      owner TEXT NOT NULL REFERENCES recipients(id), state TEXT NOT NULL
        CHECK(state IN ('queued','working','waiting','done')),
      version INTEGER NOT NULL, question TEXT, result TEXT, next_action TEXT,
      summary TEXT, turn_id TEXT, updated_at TEXT NOT NULL, disposition_reminders INTEGER NOT NULL DEFAULT 0,
      retry_at TEXT);
    CREATE TABLE IF NOT EXISTS turnless_task_events (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES turnless_tasks(id),
      version INTEGER NOT NULL, owner TEXT NOT NULL, reason TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','claimed','started','unknown','cancelled')),
      receipt TEXT, UNIQUE(task_id,version));
    CREATE TABLE IF NOT EXISTS turnless_task_receipts (
      actor TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL, result TEXT NOT NULL,
      PRIMARY KEY(actor,key));
    CREATE TABLE IF NOT EXISTS turnless_task_projects (
      project_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)));
    CREATE TABLE IF NOT EXISTS turnless_task_members (
      project_id TEXT NOT NULL, actor TEXT NOT NULL REFERENCES recipients(id), native_thread_id TEXT NOT NULL,
      PRIMARY KEY(project_id,actor), UNIQUE(project_id,native_thread_id));
    CREATE TABLE IF NOT EXISTS turnless_task_links (
      child_id TEXT PRIMARY KEY REFERENCES turnless_tasks(id), parent_id TEXT REFERENCES turnless_tasks(id));
    CREATE TABLE IF NOT EXISTS turnless_task_child_waits (
      parent_id TEXT PRIMARY KEY REFERENCES turnless_tasks(id), version INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS turnless_task_child_waits_seen (
      parent_id TEXT NOT NULL REFERENCES turnless_tasks(id),
      child_id TEXT NOT NULL REFERENCES turnless_tasks(id),
      PRIMARY KEY(parent_id,child_id));
    CREATE TABLE IF NOT EXISTS turnless_task_job_waits (
      task_id TEXT PRIMARY KEY REFERENCES turnless_tasks(id), version INTEGER NOT NULL, job_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS turnless_task_message_waits (
      task_id TEXT PRIMARY KEY REFERENCES turnless_tasks(id), version INTEGER NOT NULL, sender TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS turnless_task_task_waits (
      task_id TEXT NOT NULL REFERENCES turnless_tasks(id), version INTEGER NOT NULL, waited_task_id TEXT NOT NULL,
      PRIMARY KEY(task_id,version,waited_task_id));
    CREATE TABLE IF NOT EXISTS turnless_task_scratch_manifests (
      task_id TEXT PRIMARY KEY REFERENCES turnless_tasks(id),
      final_state TEXT NOT NULL CHECK(final_state IN ('done','cancelled')),
      version INTEGER NOT NULL,
      written_at TEXT);
    CREATE TABLE IF NOT EXISTS turnless_message_deliveries (
      message_id TEXT PRIMARY KEY REFERENCES messages(id), recipient TEXT NOT NULL REFERENCES recipients(id),
      project_id TEXT NOT NULL, sender_project_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','delivered','bounced')), cause TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, delivery_attempt INTEGER NOT NULL DEFAULT 0, command_id TEXT, started_at TEXT, settled_at TEXT,
      retry_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS turnless_messages_queued ON turnless_message_deliveries(project_id,state,recipient);
    CREATE TABLE IF NOT EXISTS turnless_missed_wakes (
      message_id TEXT PRIMARY KEY REFERENCES turnless_message_deliveries(message_id) ON DELETE CASCADE,
      command_id TEXT, started_at TEXT);
    CREATE INDEX IF NOT EXISTS turnless_missed_wakes_command ON turnless_missed_wakes(command_id);
    CREATE TABLE IF NOT EXISTS turnless_delivery_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
    // A task may wait on several tasks; before 0.0.326 the table held one per task.
    if (
      store.db
        .prepare("PRAGMA table_info(turnless_task_task_waits)")
        .all()
        .filter(({ pk }) => pk > 0).length === 1
    )
      store.db.exec(`
        ALTER TABLE turnless_task_task_waits RENAME TO turnless_task_task_waits_single;
        CREATE TABLE turnless_task_task_waits (
          task_id TEXT NOT NULL REFERENCES turnless_tasks(id), version INTEGER NOT NULL, waited_task_id TEXT NOT NULL,
          PRIMARY KEY(task_id,version,waited_task_id));
        INSERT INTO turnless_task_task_waits SELECT task_id,version,waited_task_id FROM turnless_task_task_waits_single;
        DROP TABLE turnless_task_task_waits_single;`);
    removeLegacyBoardTeams(store);
    // Tasks reassigned before 0.0.95 kept the old request owner; repair them.
    store.db
      .exec(`UPDATE messages SET request_owner=(SELECT owner FROM turnless_tasks t WHERE t.id=messages.id)
      WHERE id IN (SELECT t.id FROM turnless_tasks t JOIN messages m ON m.id=t.id
        WHERE t.state!='done' AND m.request_owner IS NOT t.owner)`);
    // Delivery retries: disposition_reminders counts automatic retries; retry_at spaces them.
    if (
      !store.db
        .prepare("PRAGMA table_info(turnless_tasks)")
        .all()
        .some(({ name }) => name === "retry_at")
    )
      store.db.exec("ALTER TABLE turnless_tasks ADD COLUMN retry_at TEXT");
    if (
      !store.db
        .prepare("PRAGMA table_info(turnless_tasks)")
        .all()
        .some(({ name }) => name === "summary")
    )
      store.db.exec("ALTER TABLE turnless_tasks ADD COLUMN summary TEXT");
    // Urgent messages (announce urgent:true) reach a busy recipient mid-turn.
    if (
      !store.db
        .prepare("PRAGMA table_info(turnless_message_deliveries)")
        .all()
        .some(({ name }) => name === "urgent")
    )
      store.db.exec(
        "ALTER TABLE turnless_message_deliveries ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0",
      );
    // A person wait may name one message: then only a reply to it wakes the task.
    if (
      !store.db
        .prepare("PRAGMA table_info(turnless_task_message_waits)")
        .all()
        .some(({ name }) => name === "reply_to")
    )
      store.db.exec("ALTER TABLE turnless_task_message_waits ADD COLUMN reply_to TEXT");
  });
}

// Custody-only opt-in after source/consumer compatibility verification. Installing
// the additive schema alone never enables a real project or replays old work.
export function setTaskProjectEnabled(store, projectId, enabled) {
  text(projectId, "Project ID");
  if (typeof enabled !== "boolean") throw Error("Explicit enabled state required");
  store.tx(() =>
    store.db
      .prepare(`INSERT INTO turnless_task_projects(project_id,enabled) VALUES(?,?)
    ON CONFLICT(project_id) DO UPDATE SET enabled=excluded.enabled`)
      .run(projectId, Number(enabled)),
  );
}

export function bindTaskMembers(store, projectId, members) {
  if (!store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='turnless_task_members'").get())
    return;
  store.tx(() => {
    const bind = store.db.prepare(`INSERT INTO turnless_task_members VALUES(?,?,?)
      ON CONFLICT(project_id,actor) DO UPDATE SET native_thread_id=excluded.native_thread_id
      WHERE native_thread_id!=excluded.native_thread_id`);
    for (const member of members) bind.run(projectId, member.actor, member.nativeThreadId);
  });
}

/** A question reserved for the user cannot be answered by an agent. */
export const isUserOnly = (question) => question?.userOnly === true;
const questionView = (json) => {
  if (!json) return null;
  const parsed = JSON.parse(json);
  const question = { ...parsed };
  return isUserOnly(parsed) ? { ...question, userOnly: true } : question;
};

/** One UI-ready description of the active dependency behind a waiting task. */
export function taskWaitingOn(store, row) {
  if (row.state !== "waiting") return null;
  const since = row.updated_at;
  const rosterInstalled = Boolean(store.db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='turnless_agent_roster'")
    .get());
  const jobWait = store.db
    .prepare("SELECT job_id FROM turnless_task_job_waits WHERE task_id=? AND version=?")
    .get(row.id, row.version);
  if (jobWait)
    return { kind: "job", id: jobWait.job_id, label: `Boat job ${jobWait.job_id}`, since, stale: false };
  const messageWait = store.db
    .prepare("SELECT sender FROM turnless_task_message_waits WHERE task_id=? AND version=?")
    .get(row.id, row.version);
  if (messageWait) {
    const member = store.db
      .prepare("SELECT native_thread_id FROM turnless_task_members WHERE project_id=? AND actor=?")
      .get(row.project_id, messageWait.sender);
    const recipient = store.db.prepare("SELECT title,archived FROM recipients WHERE id=?")
      .get(messageWait.sender);
    const roster = member && rosterInstalled && store.db.prepare(`SELECT lifecycle FROM turnless_agent_roster
      WHERE project_id=? AND native_thread_id=?`).get(row.project_id, member.native_thread_id);
    const stale = recipient?.archived === 1 || (roster && roster.lifecycle !== "active");
    return {
      kind: "seat", id: member?.native_thread_id ?? messageWait.sender,
      label: recipient?.title ?? messageWait.sender, since, stale: Boolean(stale),
      ...(stale ? { staleReason: `The seat ${recipient?.title ?? messageWait.sender} you were waiting on was archived.` } : {}),
    };
  }
  const taskWaits = store.db
    .prepare("SELECT waited_task_id FROM turnless_task_task_waits WHERE task_id=? AND version=? ORDER BY rowid")
    .all(row.id, row.version);
  if (taskWaits.length) {
    const targets = taskWaits.map(({ waited_task_id: id }) => ({
      id,
      ...store.db.prepare(`SELECT t.state,t.result,m.title,sm.final_state FROM turnless_tasks t
      JOIN messages m ON m.id=t.id LEFT JOIN turnless_task_scratch_manifests sm ON sm.task_id=t.id
      WHERE t.id=? AND t.project_id=?`).get(id, row.project_id),
    }));
    const cancelled = targets.some((target) => target.final_state === "cancelled" || target.result?.startsWith?.("Cancelled:"));
    const stale = cancelled || targets.every((target) => !target.state || target.state === "done");
    const titles = targets.map((target) => target.title ?? target.id);
    const one = targets.length === 1;
    return {
      // The first unfinished task, so the Work card can follow the chain.
      kind: "task", id: (targets.find((target) => target.state && target.state !== "done") ?? targets[0]).id,
      label: one ? titles[0] : `${titles.length} tasks: ${titles.join(", ")}`,
      since, stale,
      ...(stale ? { staleReason: cancelled
        ? `${one ? "The task" : "A task"} you were waiting on was cancelled.`
        : `The ${one ? "task" : "tasks"} you were waiting on ${one ? "has" : "have"} finished.` } : {}),
    };
  }
  const childWait = store.db
    .prepare("SELECT version FROM turnless_task_child_waits WHERE parent_id=? AND version=?")
    .get(row.id, row.version);
  if (childWait) {
    const children = store.db.prepare(`SELECT t.state FROM turnless_task_links l
      JOIN turnless_tasks t ON t.id=l.child_id WHERE l.parent_id=?`).all(row.id);
    // A cancel that already woke the parent once is not stale again.
    const cancelled = Boolean(unseenCancelledChild(store, row.id));
    const allDone = children.length > 0 && children.every((child) => child.state === "done");
    return {
      kind: "children", id: row.id, label: "its delegated tasks", since,
      stale: cancelled || allDone,
      ...(cancelled ? { staleReason: "A task you were waiting on was cancelled." } :
        allDone ? { staleReason: "The tasks you were waiting on have finished." } : {}),
    };
  }
  const answerer = questionView(row.question)?.answerer;
  if (answerer === "human")
    return { kind: "human", id: "human", label: "Human", since, stale: false };
  if (answerer) {
    const recipient = store.db.prepare("SELECT title,archived FROM recipients WHERE id=?").get(answerer);
    const roster = rosterInstalled && store.db.prepare(`SELECT lifecycle FROM turnless_agent_roster r
      JOIN turnless_task_members m ON m.project_id=r.project_id AND m.native_thread_id=r.native_thread_id
      WHERE m.project_id=? AND m.actor=?`).get(row.project_id, answerer);
    const stale = recipient?.archived === 1 || (roster && roster.lifecycle !== "active");
    return {
      kind: "seat", id: answerer, label: recipient?.title ?? answerer, since, stale: Boolean(stale),
      ...(stale ? { staleReason: `The seat ${recipient?.title ?? answerer} you were waiting on was archived.` } : {}),
    };
  }
  // An intentional outside-event park is recorded by the owner disposition;
  // legacy orphaned waits must still be flagged as stale.
  const park = !row.question && store.db.prepare(`SELECT json_extract(payload,'$.outside') AS outside
    FROM history WHERE id=? AND json_extract(payload,'$.quietPark')=1`)
    .get(`task:${row.id}:${row.version}:disposition`);
  if (park)
    return { kind: "event", id: row.id, label: park.outside ?? row.next_action, since, stale: false };
  return {
    kind: "unknown", id: row.id, label: "No active answerer", since, stale: true,
    staleReason: "This task has no active wait target.",
  };
}

/** "Waiting on: <who/what>" in plain words, or null when the task is not waiting. */
export function waitingOnText(waitingOn) {
  if (!waitingOn) return null;
  const what = waitingOn.kind === "unknown" ? "nothing recorded (no active wait)" : waitingOn.label;
  return `Waiting on: ${what}${waitingOn.stale && waitingOn.staleReason ? ` (${waitingOn.staleReason})` : ""}`;
}

const text = (value, name) => {
  if (typeof value !== "string" || !value.trim()) throw Error(`${name} is required`);
  return value;
};

/** Required at the Board command boundary; internal assignments may derive it from the title. */
export function taskSummary(value) {
  if (typeof value !== "string" || !value.trim()) throw Error("summary is required");
  const summary = value.trim();
  if (
    summary.length > 200 ||
    /[\r\n]/.test(summary) ||
    /\b(?:[a-f0-9]{40}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|rj-[A-Za-z0-9-]+|bx_[A-Za-z0-9]+)\b/i.test(summary) ||
    (typeof Intl.Segmenter === "function" &&
      [...new Intl.Segmenter("en", { granularity: "sentence" }).segment(summary)].length > 1)
  )
    throw Error("summary must be one short plain-language sentence (up to 200 characters, without IDs or jargon)");
  return summary;
}
const derivedTaskSummary = (value, fallback) => {
  try {
    return taskSummary(value);
  } catch {
    return fallback;
  }
};
const canonical = (value) =>
  JSON.stringify(value, (_, entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)))
      : entry,
  );
function normalizeTodoInput(input) {
  if (input.userOnly !== undefined && typeof input.userOnly !== "boolean")
    throw Error("userOnly must be boolean");
  return input;
}
export function taskRequestDigest(projectId, input) {
  input = normalizeTodoInput(input);
  return createHash("sha256")
    .update(canonical({ project: projectId, input }))
    .digest("hex");
}
function principalCheck(store, principal) {
  text(principal?.projectId, "Verified project");
  text(principal?.actor, "Verified actor");
  if (principal.kind === "human" && principal.actor === "human:desktop") return;
  if (store.resolveRecipient(principal.actor) !== principal.actor)
    throw Error("Exact verified actor required");
}
function member(principal, actor) {
  if (!principal.memberIds?.includes(actor)) throw Error("Owner/answerer outside current project");
}
function taskAssignerProject(store, task, actor) {
  const author = store.db.prepare("SELECT author FROM messages WHERE id=?").get(task.id)?.author;
  if (!author || author !== actor) return null;
  if (!store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='turnless_task_members'").get())
    return task.projectId;
  const binding = store.db
    .prepare(`SELECT project_id AS projectId FROM turnless_task_members WHERE actor=?
      ORDER BY CASE WHEN project_id=? THEN 0 ELSE 1 END, project_id LIMIT 1`)
    .get(actor, task.projectId);
  return binding?.projectId ?? task.projectId;
}
export function isInboxDelegate(principal) {
  return (
    Array.isArray(principal.inboxDelegates) &&
    principal.inboxDelegates.includes(principal.nativeThreadId)
  );
}

export function listInbox(store, principal) {
  principalCheck(store, principal);
  const canReviewHumanQuestions = principal.kind === "human" || isRosterAdministrator(principal);
  const projects = [...(principal.attachedProjectIds ?? [principal.projectId])];
  return projects.flatMap((projectId) =>
    store.db
      .prepare(
        "SELECT id FROM turnless_tasks WHERE project_id=? AND state='waiting' ORDER BY updated_at,id",
      )
      .all(projectId)
      .map(({ id }) => ({
        ...readTask(store, { ...principal, projectId }, id),
        projectId,
        title: store.get(id).title,
      }))
      .filter(
        (task) =>
          (canReviewHumanQuestions && task.question?.answerer === "human") ||
          (!canReviewHumanQuestions && task.question?.answerer === principal.actor),
      ),
  );
}

export function readTask(store, principal, id) {
  principalCheck(store, principal);
  const row = store.db.prepare("SELECT * FROM turnless_tasks WHERE id=?").get(text(id, "Task ID"));
  if (!row || !new Set(principal.attachedProjectIds ?? [principal.projectId]).has(row.project_id))
    throw Error("Task outside this Board");
  const answered = store.db
    .prepare(
      "SELECT payload FROM history WHERE message_id=? AND kind='task-answer' ORDER BY rowid DESC LIMIT 1",
    )
    .get(row.id);
  const hasJobWaitTable = store.db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='turnless_task_job_waits'")
    .get();
  const jobWait = hasJobWaitTable
    ? store.db
        .prepare("SELECT job_id FROM turnless_task_job_waits WHERE task_id=? AND version=?")
        .get(row.id, row.version)
    : undefined;
  const messageWait = store.db
    .prepare("SELECT sender FROM turnless_task_message_waits WHERE task_id=? AND version=?")
    .get(row.id, row.version);
  const taskWaits = store.db
    .prepare("SELECT waited_task_id FROM turnless_task_task_waits WHERE task_id=? AND version=? ORDER BY rowid")
    .all(row.id, row.version)
    .map((wait) => wait.waited_task_id);
  return {
    id: row.id,
    projectId: row.project_id,
    owner: row.owner,
    state: row.state,
    version: row.version,
    question: questionView(row.question),
    lastAnswer: answered ? JSON.parse(answered.payload).answer : null,
    lastAnswerBy: answered ? (JSON.parse(answered.payload).answeredBy ?? null) : null,
    result: row.result,
    summary: row.summary ?? null,
    nextAction: row.next_action,
    waitForJob: jobWait?.job_id ?? null,
    waitForMessageFrom: messageWait
      ? (store.db
          .prepare(
            "SELECT native_thread_id FROM turnless_task_members WHERE project_id=? AND actor=?",
          )
          .get(row.project_id, messageWait.sender)?.native_thread_id ?? messageWait.sender)
      : null,
    waitForTask: taskWaits[0] ?? null,
    ...(taskWaits.length > 1 ? { waitForTasks: taskWaits } : {}),
    waitingOn: taskWaitingOn(store, row),
    turnId: row.turn_id,
    updatedAt: row.updated_at,
    children: store.db
      .prepare(`SELECT t.id,t.owner,t.state,t.result FROM turnless_task_links l
      JOIN turnless_tasks t ON t.id=l.child_id WHERE l.parent_id=? ORDER BY t.id`)
      .all(row.id),
  };
}
export function mutation(store, principal, input, run) {
  principalCheck(store, principal);
  const key = text(input.key, "Stable operation key");
  const digest = taskRequestDigest(principal.projectId, input);
  return store.tx(() => {
    const prior = store.db
      .prepare("SELECT * FROM turnless_task_receipts WHERE actor=? AND key=?")
      .get(principal.actor, key);
    if (prior) {
      // Reassignment can move a task between attached Board projects. Keep the
      // original stored digest and require this actor/key's exact input to match
      // in a project that is still attached to the caller's current Board.
      const reassignmentReplay =
        input.command === "task.reassign" &&
        [...(principal.attachedProjectIds ?? [principal.projectId])].some(
          (projectId) => prior.digest === taskRequestDigest(projectId, input),
        );
      if (prior.digest !== digest && !reassignmentReplay)
        throw Error("Operation key conflicts with prior request");
      return JSON.parse(prior.result);
    }
    const result = run();
    store.db
      .prepare("INSERT INTO turnless_task_receipts VALUES(?,?,?,?)")
      .run(principal.actor, key, digest, JSON.stringify(result));
    return result;
  });
}
function expectVersion(task, input) {
  if (task.version !== input.expectedVersion) throw Error("Task version conflict");
}
/** Queues the task's current version for `recipient`; a receipt is stored as JSON. */
export function enqueueTaskEvent(store, task, reason, recipient = task.owner, receipt = null) {
  store.db
    .prepare("INSERT INTO turnless_task_events VALUES(?,?,?,?,?,'queued',?)")
    .run(
      `task:${task.id}:${task.version}`,
      task.id,
      task.version,
      recipient,
      reason,
      receipt ? JSON.stringify(receipt) : null,
    );
}
/** The task-<kind> history row for the task's current version, by `actor`. */
export function taskHistory(store, actor, task, kind, payload) {
  store.db
    .prepare("INSERT INTO history VALUES(?,?,?,?,?)")
    .run(
      `task:${task.id}:${task.version}:${kind}`,
      task.id,
      `task-${kind}`,
      JSON.stringify({ actor, version: task.version, ...payload }),
      store.now(),
    );
}
function enqueue(store, task, reason, recipient = task.owner) {
  enqueueTaskEvent(store, task, reason, recipient);
}
function history(store, principal, task, kind, payload) {
  taskHistory(store, principal.actor, task, kind, payload);
}

/** Block an unfinished task and route the question to its active assigner. */
export function blockTask(
  store,
  task,
  cause,
  {
    actor = "turnless:delivery",
    retryCount = null,
    summary = null,
    questionText = `This task failed automatic retries: ${cause}. Retry it, reassign it or cancel it.`,
    rosterAdministrators = [],
  } = {},
) {
  const author = store.db.prepare("SELECT author FROM messages WHERE id=?").get(task.id)?.author;
  const rosterInstalled = store.db
    .prepare("SELECT 1 FROM sqlite_schema WHERE name='turnless_agent_roster'")
    .get();
  const assigner =
    author && author !== task.owner
      ? store.db
          .prepare(
            rosterInstalled
              ? `SELECT m.actor,m.project_id AS projectId FROM turnless_task_members m
        JOIN turnless_agent_roster r ON r.project_id=m.project_id AND r.native_thread_id=m.native_thread_id AND r.lifecycle='active'
        WHERE m.actor=? ORDER BY m.project_id LIMIT 1`
              : "SELECT actor,project_id AS projectId FROM turnless_task_members WHERE actor=? ORDER BY project_id LIMIT 1",
          )
          .get(author)
      : null;
  const projectId = task.projectId ?? task.project_id;
  const activeActor = (nativeThreadId, project = projectId) => {
    if (!nativeThreadId) return null;
    return store.db
      .prepare(
        rosterInstalled
          ? `SELECT m.actor,m.project_id AS projectId FROM turnless_task_members m
            JOIN turnless_agent_roster r ON r.project_id=m.project_id AND r.native_thread_id=m.native_thread_id
            WHERE m.project_id=? AND m.native_thread_id=? AND r.lifecycle='active'`
          : `SELECT actor,project_id AS projectId FROM turnless_task_members
            WHERE project_id=? AND native_thread_id=?`,
      )
      .get(project, nativeThreadId);
  };
  const ownerNative = store.db
    .prepare("SELECT native_thread_id FROM turnless_task_members WHERE project_id=? AND actor=?")
    .get(projectId, task.owner)?.native_thread_id;
  const managerNative =
    ownerNative && rosterInstalled
      ? store.db
          .prepare(`SELECT reports_to FROM turnless_agent_roster
          WHERE project_id=? AND native_thread_id=? AND lifecycle='active'`)
          .get(projectId, ownerNative)?.reports_to
      : null;
  const manager = managerNative ? activeActor(managerNative) : null;
  let administrator = null;
  for (const nativeId of rosterAdministrators instanceof Set
    ? rosterAdministrators
    : (rosterAdministrators ?? [])) {
    administrator = activeActor(nativeId);
    if (administrator) break;
  }
  const target = assigner ?? (retryCount === null ? null : (manager ?? administrator));
  const answerer = target?.actor ?? (retryCount === null ? "human" : null);
  const answererProject = target?.projectId ?? projectId;
  const question = {
    id: `question:${task.id}:${task.version + 1}`,
    answerer,
    ...(answererProject !== projectId ? { answererProject } : {}),
    text: questionText,
    blocked: { cause, ...(retryCount === null ? {} : { category: "loop", retryCount }) },
  };
  store.db
    .prepare(`UPDATE turnless_tasks SET state='waiting',version=version+1,turn_id=NULL,question=?,
    summary=COALESCE(?,summary),
    next_action=NULL,retry_at=NULL,updated_at=? WHERE id=?`)
    .run(JSON.stringify(question), summary, store.now(), task.id);
  store.db.prepare("UPDATE messages SET request_status='blocked' WHERE id=?").run(task.id);
  const updated = store.db.prepare("SELECT * FROM turnless_tasks WHERE id=?").get(task.id);
  const next = { ...task, version: updated.version };
  taskHistory(store, actor, next, "blocked", { cause, answerer });
  if (answerer) enqueue(store, next, "question", answerer);
  return { state: "blocked", taskId: task.id, answerer, cause };
}

const TASK_LOOP_STALLED_PARKS = 8;
const TASK_QUESTION_STALLED_CYCLES = 3;

function priorContinuingPark(store, task) {
  const row = store.db.prepare(`SELECT payload FROM history
    WHERE message_id=? AND kind='task-disposition'
      AND json_extract(payload,'$.disposition')='continuing'
    ORDER BY rowid DESC LIMIT 1`).get(task.id);
  return row ? JSON.parse(row.payload) : null;
}

function taskProgressSnapshot(store, task) {
  const childCount = store.db.prepare("SELECT count(*) AS n FROM turnless_task_links WHERE parent_id=?")
    .get(task.id).n;
  const childResults = store.db.prepare(`SELECT count(*) AS n FROM turnless_task_links l
    JOIN turnless_tasks c ON c.id=l.child_id WHERE l.parent_id=? AND c.result IS NOT NULL`)
    .get(task.id).n;
  const messages = store.db.prepare(`WITH RECURSIVE task_messages(id) AS (
      SELECT id FROM turnless_tasks WHERE id=? AND project_id=?
      UNION
      SELECT child.id FROM turnless_task_links l
      JOIN turnless_tasks child ON child.id=l.child_id
      JOIN task_messages parent ON parent.id=l.parent_id
      WHERE child.project_id=?
    ), conversation_messages(id) AS (
      SELECT m.id FROM messages m
      JOIN turnless_coordination_messages c ON c.message_id=m.id
      JOIN task_messages t ON t.id=m.id WHERE c.project_id=?
      UNION
      SELECT reply.id FROM messages reply
      JOIN turnless_coordination_messages c ON c.message_id=reply.id
      JOIN conversation_messages parent ON parent.id=reply.parent_id
      WHERE c.project_id=?
    )
    SELECT count(*) AS n FROM conversation_messages`)
    .get(task.id, task.projectId ?? task.project_id,
      task.projectId ?? task.project_id, task.projectId ?? task.project_id,
      task.projectId ?? task.project_id).n;
  return { childCount, childResults, messages, hasResult: task.result !== null };
}

function getQuestionProgressSnapshot(store, task, currentCommits) {
  const rows = store.db.prepare(`SELECT payload FROM history
    WHERE message_id=? AND kind='task-disposition'`).all(task.id);
  const commits = new Set(currentCommits);
  for (const row of rows) {
    const payload = JSON.parse(row.payload);
    for (const sha of payload.knownProgressCommits ?? payload.progressCommits ?? []) commits.add(sha);
  }
  return {
    ...taskProgressSnapshot(store, task),
    progressCommits: [...commits].sort(),
  };
}

function answeredQuestionCyclesWithoutProgress(store, task, progressSnapshot) {
  const rows = store.db.prepare(`SELECT kind,payload FROM history
    WHERE message_id=? AND kind IN ('task-disposition','task-answer','task-blocked') ORDER BY rowid`).all(task.id);
  const answers = new Set();
  const questions = [];
  for (const row of rows) {
    const payload = JSON.parse(row.payload);
    if (row.kind === "task-blocked" && payload.cause?.startsWith("loop:task-question-answer:")) {
      // A deliberate retry starts a fresh allowance; cycles before this block
      // must not immediately block the task again.
      answers.clear();
      questions.length = 0;
    } else if (row.kind === "task-answer") answers.add(payload.questionId);
    else if (
      payload.disposition === "waiting" &&
      payload.question?.id &&
      payload.questionProgressSnapshot
    ) {
      questions.push({
        id: payload.question.id,
        snapshot: payload.questionProgressSnapshot,
      });
    }
  }
  let cycles = 0;
  for (let i = questions.length - 1; i >= 0; i--) {
    const question = questions[i];
    if (!answers.has(question.id)) break;
    if (JSON.stringify(question.snapshot) !== JSON.stringify(progressSnapshot)) break;
    cycles++;
  }
  return cycles;
}

function hasTaskProgressSince(previousPark, progressSnapshot, nextAction, progressCommits) {
  if (!previousPark) return false;
  // A changed action is a changed plan. Messages, child work, and results are
  // durable progress signals even when an owner keeps the same next action.
  if (previousPark.nextAction !== nextAction) return true;
  const knownCommits = new Set(previousPark.knownProgressCommits ?? []);
  if (progressCommits.some((sha) => !knownCommits.has(sha))) return true;
  return Object.keys(progressSnapshot).some((key) => progressSnapshot[key] !== previousPark.progressSnapshot?.[key]);
}

function taskProgressCommits(input) {
  const commits = input.progressCommits ?? [];
  if (
    !Array.isArray(commits) ||
    commits.length > 20 ||
    commits.some((sha) => typeof sha !== "string" || !/^[a-f\d]{40}$/i.test(sha))
  )
    throw Error("progressCommits must contain at most 20 full commit hashes");
  return [...new Set(commits.map((sha) => sha.toLowerCase()))];
}

// Older cancels left only a "Cancelled:" result, without a scratch manifest.
const cancelledTask = (task) => task.final_state === "cancelled" || task.result?.startsWith?.("Cancelled:");

// A cancelled child that has not yet woken this parent.
function unseenCancelledChild(store, parentId) {
  return store.db.prepare(`SELECT t.id,t.result,sm.final_state FROM turnless_task_links l
    JOIN turnless_tasks t ON t.id=l.child_id
    LEFT JOIN turnless_task_scratch_manifests sm ON sm.task_id=t.id
    LEFT JOIN turnless_task_child_waits_seen s ON s.parent_id=l.parent_id AND s.child_id=t.id
    WHERE l.parent_id=? AND t.state='done' AND s.child_id IS NULL ORDER BY l.rowid`).all(parentId)
    .find(cancelledTask);
}

// Called in the disposition transaction: completion and dependency release
// survive restart together. A receipt retry cannot enqueue another continuation.
export function releaseChildWait(store, parentId) {
  const row = store.db
    .prepare(`SELECT t.* FROM turnless_tasks t
    JOIN turnless_task_child_waits w ON w.parent_id=t.id AND w.version=t.version
    WHERE t.id=? AND t.state='waiting'`)
    .get(parentId);
  if (!row) return;
  const cancelled = unseenCancelledChild(store, parentId);
  const children = store.db.prepare(`SELECT t.state FROM turnless_task_links l
    JOIN turnless_tasks t ON t.id=l.child_id WHERE l.parent_id=?`).all(parentId);
  if (!cancelled && children.some((child) => child.state !== "done")) return;
  if (cancelled)
    store.db.prepare("INSERT OR IGNORE INTO turnless_task_child_waits_seen VALUES(?,?)")
      .run(parentId, cancelled.id);
  store.db.prepare("DELETE FROM turnless_task_child_waits WHERE parent_id=?").run(parentId);
  const detail = cancelled
    ? `A task you were waiting on (${cancelled.id}) was cancelled. Review the cancellation, then continue.`
    : "All delegated task results are ready. Continue:";
  store.db
    .prepare("UPDATE turnless_tasks SET state='queued',version=version+1,next_action=?,updated_at=? WHERE id=?")
    .run(`${detail} ${row.next_action ?? "Review the child results."}`, store.now(), parentId);
  store.db.prepare("UPDATE messages SET request_status='open' WHERE id=?").run(parentId);
  const principal = { actor: row.owner, projectId: row.project_id };
  const task = readTask(store, principal, parentId);
  history(store, principal, task, cancelled ? "wait-stale" : "children-ready", {
    children: task.children,
    cause: cancelled ? "child-cancelled" : "child-results",
    ...(cancelled ? { cancelledChildId: cancelled.id } : {}),
  });
  enqueue(store, task, "children-ready");
}

/** Wake an owner only after a waited-on remote job has a persisted final state. */
export function releaseReadyJobWaits(store, projectId, resolveJob) {
  const waits = store.db
    .prepare(`SELECT t.id,t.owner,t.version,t.next_action,w.job_id
    FROM turnless_task_job_waits w JOIN turnless_tasks t ON t.id=w.task_id AND t.version=w.version
    WHERE t.project_id=? AND t.state='waiting' ORDER BY t.updated_at,t.id`)
    .all(projectId);
  let released = 0;
  for (const wait of waits) {
    const result = resolveJob(wait.job_id);
    if (!result || !["done", "failed"].includes(result.state)) continue;
    store.tx(() => {
      const current = store.db
        .prepare(`SELECT t.* FROM turnless_tasks t
        JOIN turnless_task_job_waits w ON w.task_id=t.id AND w.version=t.version
        WHERE t.id=? AND t.project_id=? AND t.state='waiting' AND w.job_id=?`)
        .get(wait.id, projectId, wait.job_id);
      if (!current) return;
      store.db
        .prepare("DELETE FROM turnless_task_job_waits WHERE task_id=? AND version=?")
        .run(wait.id, current.version);
      const exit = Number.isInteger(result.exitCode) ? `, exit ${result.exitCode}` : "";
      const detail = `Remote job ${wait.job_id} finished (${result.state}${exit}). Inspect it with remote.get, then continue: ${current.next_action}`;
      store.db
        .prepare(`UPDATE turnless_tasks SET state='queued',version=version+1,turn_id=NULL,
        next_action=?,updated_at=? WHERE id=?`)
        .run(detail, store.now(), wait.id);
      store.db.prepare("UPDATE messages SET request_status='open' WHERE id=?").run(wait.id);
      const task = readTask(store, { actor: current.owner, projectId }, wait.id);
      history(store, { actor: current.owner, projectId }, task, "job-ready", {
        jobId: wait.job_id,
        state: result.state,
        exitCode: result.exitCode ?? null,
      });
      enqueue(store, task, "job-ready");
      released++;
    });
  }
  return released;
}

function releaseWaitedTask(store, wait, reason, detail) {
  store.db
    .prepare("DELETE FROM turnless_task_task_waits WHERE task_id=? AND version=?")
    .run(wait.id, wait.version);
  store.db
    .prepare("DELETE FROM turnless_task_message_waits WHERE task_id=? AND version=?")
    .run(wait.id, wait.version);
  store.db
    .prepare(`UPDATE turnless_tasks SET state='queued',version=version+1,turn_id=NULL,
    next_action=?,updated_at=? WHERE id=? AND state='waiting' AND version=?`)
    .run(`${detail} Continue: ${wait.next_action}`, store.now(), wait.id, wait.version);
  store.db.prepare("UPDATE messages SET request_status='open' WHERE id=?").run(wait.id);
  const task = readTask(store, { actor: wait.owner, projectId: wait.project_id }, wait.id);
  history(store, { actor: wait.owner, projectId: wait.project_id }, task, reason, { detail });
  enqueue(store, task, reason);
}

/**
 * Wake tasks waiting on a task when it reaches a final state: once every task
 * they wait on is done, or at once (stale) when one of them was cancelled.
 */
export function releaseReadyTaskWaits(store, projectId, waitedTaskId) {
  const final = (id) => store.db
    .prepare(`SELECT t.state,t.result,sm.final_state FROM turnless_tasks t
      LEFT JOIN turnless_task_scratch_manifests sm ON sm.task_id=t.id
      WHERE t.id=? AND t.project_id=?`)
    .get(id, projectId);
  const target = final(waitedTaskId);
  if (!target || target.state !== "done") return 0;
  const waits = store.db
    .prepare(`SELECT t.id,t.project_id,t.owner,t.version,t.next_action,w.waited_task_id
    FROM turnless_task_task_waits w JOIN turnless_tasks t ON t.id=w.task_id AND t.version=w.version
    WHERE t.project_id=? AND t.state='waiting' AND w.waited_task_id=?`)
    .all(projectId, waitedTaskId);
  let released = 0;
  for (const wait of waits) {
    const all = store.db
      .prepare("SELECT waited_task_id FROM turnless_task_task_waits WHERE task_id=? AND version=? ORDER BY rowid")
      .all(wait.id, wait.version)
      .map((row) => row.waited_task_id);
    const cancelled = cancelledTask(target);
    if (!cancelled && all.some((id) => final(id)?.state !== "done")) continue;
    const many = all.length > 1;
    store.tx(() => releaseWaitedTask(
      store,
      wait,
      cancelled ? "wait-stale" : "task-ready",
      cancelled
        ? `The task you were waiting on (${waitedTaskId}) was cancelled.`
        : many ? `Tasks ${all.join(", ")} finished.` : `Task ${waitedTaskId} finished.`,
    ));
    released++;
  }
  return released;
}

/**
 * Wake waits whose release was missed (for example a child cancelled before
 * cancels woke 'children' waits). Each wake is recorded, so this runs once.
 */
export function releaseStaleTaskWaits(store, projectId) {
  let released = 0;
  const parents = store.db.prepare(`SELECT t.id FROM turnless_task_child_waits w
    JOIN turnless_tasks t ON t.id=w.parent_id AND t.version=w.version
    WHERE t.project_id=? AND t.state='waiting'`).all(projectId);
  for (const { id } of parents)
    store.tx(() => {
      const before = store.db.prepare("SELECT version FROM turnless_tasks WHERE id=?").get(id).version;
      releaseChildWait(store, id);
      if (store.db.prepare("SELECT version FROM turnless_tasks WHERE id=?").get(id).version !== before) released++;
    });
  const targets = store.db.prepare(`SELECT DISTINCT w.waited_task_id AS id FROM turnless_task_task_waits w
    JOIN turnless_tasks t ON t.id=w.task_id AND t.version=w.version
    JOIN turnless_tasks d ON d.id=w.waited_task_id
    WHERE t.project_id=? AND t.state='waiting' AND d.state='done'`).all(projectId);
  for (const { id } of targets) released += releaseReadyTaskWaits(store, projectId, id);
  return released;
}

/** Wake tasks whose named message sender was archived during roster retirement. */
export function releaseArchivedMessageWaits(store, projectId, actors) {
  const senders = [...new Set(actors)];
  if (!senders.length) return 0;
  const waits = store.db.prepare(`SELECT t.id,t.project_id,t.owner,t.version,t.next_action,w.sender
    FROM turnless_task_message_waits w JOIN turnless_tasks t ON t.id=w.task_id AND t.version=w.version
    WHERE t.project_id=? AND t.state='waiting' AND w.sender IN (${senders.map(() => "?").join(",")})`)
    .all(projectId, ...senders);
  for (const wait of waits)
    store.tx(() => releaseWaitedTask(
      store,
      wait,
      "wait-stale",
      `The seat you were waiting on (${wait.sender}) was archived. Choose another dependency or continue.`,
    ));
  const questionWaits = store.db
    .prepare("SELECT id,project_id,owner,version,question,next_action FROM turnless_tasks WHERE project_id=? AND state='waiting'")
    .all(projectId)
    .filter((task) => senders.includes(questionView(task.question)?.answerer));
  for (const wait of questionWaits) store.tx(() => {
    const detail = `The seat you were waiting on (${questionView(wait.question).answerer}) was archived. Choose another dependency or continue.`;
    store.db.prepare(`UPDATE turnless_tasks SET state='queued',version=version+1,question=NULL,
      next_action=?,updated_at=? WHERE id=? AND state='waiting' AND version=?`)
      .run(`${detail} Continue: ${wait.next_action ?? "Review the task and choose the next step."}`,
        store.now(), wait.id, wait.version);
    store.db.prepare("UPDATE messages SET request_status='open' WHERE id=?").run(wait.id);
    const task = readTask(store, { actor: wait.owner, projectId }, wait.id);
    history(store, { actor: wait.owner, projectId }, task, "wait-stale", { detail });
    enqueue(store, task, "wait-stale");
  });
  return waits.length + questionWaits.length;
}

/**
 * Wake a task when the named seat queues a message to its owner. Only seat
 * messages call this: team and everyone messages never wake a person wait. A
 * wait that names a message wakes only on a reply to it (parentId).
 */
export function releaseReadyMessageWaits(store, projectId, sender, recipient, messageId, parentId) {
  const waits = store.db
    .prepare(`SELECT t.id,t.project_id,t.owner,t.version,t.next_action,w.sender
    FROM turnless_task_message_waits w JOIN turnless_tasks t ON t.id=w.task_id AND t.version=w.version
    WHERE t.project_id=? AND t.state='waiting' AND t.owner=? AND w.sender=?
    AND (w.reply_to IS NULL OR w.reply_to=?)`)
    .all(projectId, recipient, sender, parentId ?? null);
  const name = store.db.prepare("SELECT title FROM recipients WHERE id=?").get(sender)?.title || sender;
  for (const wait of waits)
    store.tx(() =>
      releaseWaitedTask(
        store,
        wait,
        "message-ready",
        `Received a message from ${name} (${messageId}).`,
      ),
    );
  return waits.length;
}

export function assignTask(store, principal, input) {
  return mutation(store, principal, input, () => {
    const summary = input.summary === undefined
      ? derivedTaskSummary(input.title, "Complete the assigned work.")
      : taskSummary(input.summary);
    if (input.parentId) {
      const parent = readTask(store, principal, input.parentId);
      if (parent.owner !== principal.actor || parent.state === "done")
        throw Error("Only the active parent owner may delegate");
    }
    member(principal, input.owner);
    if (store.resolveRecipient(input.owner) !== input.owner) throw Error("Exact owner required");
    if (store.db.prepare("SELECT 1 FROM messages WHERE id=?").get(text(input.id, "Task ID")))
      throw Error("Assignment needs a new ID; historical messages are not enrolled");
    if (principal.kind === "human" && principal.actor === "human:desktop") {
      // Trusted local intake: retain the real author without enrolling a human
      // as an agent. The fresh post and removal of its never-visible legacy job
      // are in this same transaction; native task events are the only delivery.
      store.post({
        id: input.id,
        title: input.title,
        body: input.body,
        author: principal.actor,
        recipients: [input.owner],
      });
      const jobs = store.db.prepare("SELECT * FROM jobs WHERE message_id=?").all(input.id);
      if (jobs.some((job) => job.state !== "queued" || job.attempts !== 0 || job.batch_id !== null))
        throw Error("Fresh human task unexpectedly has prior delivery");
      store.db.prepare("DELETE FROM jobs WHERE message_id=?").run(input.id);
      store.db
        .prepare("INSERT INTO turnless_coordination_messages VALUES(?,1,?,0)")
        .run(input.id, principal.projectId);
    } else {
      postProjectMessage(
        store,
        principal,
        { id: input.id, title: input.title, body: input.body },
        { notify: false },
      );
    }
    store.db
      .prepare("INSERT OR IGNORE INTO message_recipients VALUES(?,?,0)")
      .run(input.id, input.owner);
    store.db
      .prepare(
        "UPDATE messages SET request_owner=?,request_status='open',kind='assignment' WHERE id=?",
      )
      .run(input.owner, input.id);
    store.db
      .prepare(
        "INSERT INTO turnless_tasks (id,project_id,owner,state,version,summary,updated_at) VALUES(?,?,?,'queued',1,?,?)",
      )
      .run(input.id, principal.projectId, input.owner, summary, store.now());
    const task = readTask(store, principal, input.id);
    if (input.parentId)
      store.db
        .prepare("INSERT INTO turnless_task_links (child_id,parent_id) VALUES(?,?)")
        .run(task.id, input.parentId);
    enqueue(store, task, "assigned");
    history(store, principal, task, "assigned", { owner: input.owner });
    return task;
  });
}

// A person assigning a task directly; never an agent-supplied principal.
export function assignHumanTask(store, projectId, input, { memberIds }) {
  if (
    !store.db
      .prepare("SELECT 1 FROM turnless_task_projects WHERE project_id=? AND enabled=1")
      .get(projectId)
  )
    throw Error("Task lifecycle is not activated for this project");
  return assignTask(store, { actor: "human:desktop", kind: "human", projectId, memberIds }, input);
}

/**
 * A task requeued only because its turn's fate was uncertain (app restart or
 * hung turn) and not yet redelivered: the owner's surviving turn may still
 * record its result, at the version it was given or the requeued one.
 */
function revivedDelivery(store, principal, task, input) {
  if (task.state !== "queued" || task.owner !== principal.actor) return null;
  const event = store.db
    .prepare(
      "SELECT id,receipt FROM turnless_task_events WHERE task_id=? AND version=? AND owner=? AND state='queued' AND reason='continue'",
    )
    .get(task.id, task.version, task.owner);
  const revivable = event?.receipt ? JSON.parse(event.receipt).revivable : null;
  // A revival exception is only safe when we can bind the late callback to
  // the exact native turn that owned the delivery. A null turn id can occur
  // when the host restarted between claiming a task and binding its turn;
  // accepting that record would let an unrelated/stale continuing callback
  // requeue itself immediately and loop deliveries.
  if (
    !revivable ||
    typeof revivable.turnId !== "string" ||
    !revivable.turnId ||
    principal.nativeTurnId !== revivable.turnId
  )
    return null;
  if (input.expectedVersion !== task.version && input.expectedVersion !== revivable.version)
    return null;
  return { eventId: event.id, ...revivable };
}

const LEGACY_DISPOSE_FIELDS = [
  "disposition", "nextAction", "question", "answerer",
  "waitForChildren", "waitForJob", "waitForMessageFrom", "waitForReplyTo", "waitForTask", "waitForTasks",
  "waitOutside",
];
const WAIT_KINDS = { person: ["person", "question", "message"], job: ["job"], tasks: ["tasks"], outside: ["outside"] };

/**
 * The one way to close or park: outcome done/working/waiting, a result,
 * waitingOn (a person, a Boat job, tasks or outside) and a then line. It maps
 * onto the older disposition fields, which keep working for existing callers.
 */
export function expandTaskDisposition(input) {
  if (!input || !["outcome", "waitingOn", "then"].some((key) => input[key] !== undefined)) return input;
  if (LEGACY_DISPOSE_FIELDS.some((key) => input[key] !== undefined))
    throw Error("Use outcome, waitingOn and then, without the older disposition fields");
  const { outcome, waitingOn, then, ...rest } = input;
  const disposition = { done: "done", working: "continuing", waiting: "waiting" }[outcome];
  if (!disposition) throw Error("outcome must be done, working or waiting");
  if (then !== undefined && typeof then !== "string") throw Error("then must be text");
  if (outcome === "done") {
    if (waitingOn !== undefined || then !== undefined)
      throw Error("A done outcome takes a result, not waitingOn or then");
    return { ...rest, disposition };
  }
  if (outcome === "working") {
    if (waitingOn !== undefined) throw Error("waitingOn needs outcome waiting");
    return { ...rest, disposition, nextAction: text(then, "then (what you do next)") };
  }
  if (!waitingOn || typeof waitingOn !== "object" || Array.isArray(waitingOn))
    throw Error("waitingOn is required: one of person, job, tasks or outside");
  const kinds = Object.keys(WAIT_KINDS).filter((kind) => waitingOn[kind] !== undefined);
  if (kinds.length !== 1) throw Error("waitingOn takes exactly one of person, job, tasks or outside");
  const [kind] = kinds;
  if (Object.keys(waitingOn).some((key) => !WAIT_KINDS[kind].includes(key)))
    throw Error(kind === "person" ? "waitingOn.person takes only an optional question or message" : `waitingOn.${kind} takes no other fields`);
  const waiting = { ...rest, disposition };
  if (kind === "outside") {
    const outside = text(waitingOn.outside, "waitingOn.outside (one line on what you wait for)").trim();
    return { ...waiting, waitOutside: outside, nextAction: then?.trim() ? then : outside };
  }
  const next = text(then, "then (what you do when it wakes)");
  if (kind === "person") {
    const person = text(waitingOn.person, "waitingOn.person");
    if (waitingOn.message !== undefined && waitingOn.question !== undefined)
      throw Error("waitingOn.person takes a question or a message, not both");
    if (waitingOn.question !== undefined)
      return { ...waiting, answerer: person, question: waitingOn.question, nextAction: next };
    if (person === "human") throw Error("Waiting on the human needs a question; it becomes their To-do");
    return {
      ...waiting,
      waitForMessageFrom: person,
      ...(waitingOn.message === undefined ? {} : { waitForReplyTo: waitingOn.message }),
      nextAction: next,
    };
  }
  if (kind === "job") return { ...waiting, waitForJob: waitingOn.job, nextAction: next };
  const tasks = waitingOn.tasks;
  if (tasks === "children") return { ...waiting, waitForChildren: true, nextAction: next };
  const ids = [...new Set(typeof tasks === "string" ? [tasks] : Array.isArray(tasks) ? tasks : [])];
  if (!ids.length || ids.some((id) => typeof id !== "string" || !id.trim()))
    throw Error('waitingOn.tasks is "children", a task ID or a list of task IDs');
  return ids.length === 1
    ? { ...waiting, waitForTask: ids[0], nextAction: next }
    : { ...waiting, waitForTasks: ids, nextAction: next };
}

/**
 * The owner may leave out key and expectedVersion. The key is derived from the
 * turn and the request, so a retry in the same turn replays its receipt.
 */
export function ownerDisposeKey(store, principal, input) {
  if (input.key !== undefined) return input.key;
  const task = store.db.prepare("SELECT owner,version FROM turnless_tasks WHERE id=?").get(input.id);
  if (!task || task.owner !== principal.actor)
    throw Error("key and expectedVersion are required unless you own the task");
  const turn = principal.nativeTurnId ? `turn-${principal.nativeTurnId}` : `version-${task.version}`;
  return `auto:${turn}:${taskRequestDigest(principal.projectId, input)}`;
}

/**
 * The version an owner's dispose applies to when it gave none: the current
 * one, unless the task changed after the owner's turn started.
 */
function ownerVersion(principal, task) {
  if (task.owner !== principal.actor)
    throw Error("key and expectedVersion are required unless you own the task");
  const bound = Boolean(task.turnId) && task.turnId === principal.nativeTurnId;
  const startedAt = Date.parse(principal.nativeTurnStartedAt ?? "");
  const unchanged = Number.isFinite(startedAt) && Date.parse(task.updatedAt) <= startedAt;
  if (!bound && !unchanged)
    throw Error("Task changed since your turn started; read it with task.get and pass expectedVersion");
  return task.version;
}

export function disposeTask(store, principal, input) {
  input = normalizeTodoInput(expandTaskDisposition(input));
  if (input.key === undefined) input = { ...input, key: ownerDisposeKey(store, principal, input) };
  return mutation(store, principal, input, () => {
    const task = readTask(store, principal, input.id);
    assertWorkflowQuestionUnchanged(store, task.id);
    // nativeTurnId comes from a projection snapshot, not an authenticated
    // per-call turn ID. The owner's authenticated thread is durable authority
    // when that snapshot is missing or stale. Retain exact version checks.
    const ownerThread = task.owner === principal.actor && typeof principal.nativeThreadId === "string" &&
      store.db.prepare("SELECT native_thread_id FROM turnless_task_members WHERE project_id=? AND actor=?")
        .get(task.projectId, task.owner)?.native_thread_id === principal.nativeThreadId;
    // The owner may park its own queued work from any turn: no turn runs it,
    // so its queued delivery is withdrawn and it wakes on its wait instead.
    const parkingQueued = ownerThread && task.state === "queued" && input.disposition === "waiting";
    if (input.expectedVersion === undefined) {
      const current = { ...input, expectedVersion: task.version };
      input = parkingQueued || revivedDelivery(store, principal, task, current)
        ? current
        : { ...input, expectedVersion: ownerVersion(principal, task) };
    }
    const revived = revivedDelivery(store, principal, task, input);
    if (!revived) expectVersion(task, input);
    // A verified close records who actually closed the work. It never grants
    // these actors the owner's continue/wait authority.
    const verifiedClose = input.disposition === "done" &&
      (principal.kind === "human" || isRosterAdministrator(principal) ||
        store.db.prepare("SELECT author FROM messages WHERE id=?").get(task.id)?.author === principal.actor);
    if (task.owner !== principal.actor && !verifiedClose)
      throw Error("Only the assigned owner may dispose work");
    if (task.state === "done") throw Error("Task is already done");
    const ownerRecovery = ownerThread &&
      (task.state === "working" || input.disposition === "done" || parkingQueued);
    // The owner chose this wait, so it can change it, resume or finish from a
    // later turn (outside events have no automatic wake at all), retaining the
    // version guard. An open question stays with its answerer, and a legacy
    // orphaned wait (none recorded) never acquires this authority.
    const resumingPark = task.state === "waiting" && task.owner === principal.actor && !task.question &&
      Boolean(task.waitingOn) && task.waitingOn.kind !== "unknown";
    // The owner may close queued work that was never delivered but that it
    // already did in another turn (for example a scheduled run handled while
    // the seat was busy elsewhere). Delivered work also needs owner-thread
    // recovery authority, verified-close authority, or its exact turn binding.
    const closingQueued =
      !revived &&
      task.state === "queued" &&
      input.disposition === "done" &&
      !store.db
        .prepare("SELECT 1 FROM turnless_task_events WHERE task_id=? AND state!='queued'")
        .get(task.id);
    if (
      !revived &&
      !closingQueued &&
      !resumingPark &&
      !ownerRecovery &&
      !verifiedClose &&
      Object.hasOwn(principal, "nativeTurnId") &&
      (!principal.nativeTurnId || principal.nativeTurnId !== task.turnId)
    )
      throw Error("Only the exact executing task turn may dispose work");
    if (!revived && !closingQueued && !resumingPark && !ownerRecovery && !verifiedClose && task.state !== "working")
      throw Error("Task is not working");
    const state = { done: "done", continuing: "queued", waiting: "waiting" }[input.disposition];
    if (!state) throw Error("Use done, continuing or waiting");
    const summary = input.summary === undefined
      ? task.summary ?? derivedTaskSummary(store.get(task.id).title, "Update the assigned task.")
      : taskSummary(input.summary);
    let question = null,
      result = null,
      nextAction = null;
    if (state === "done") {
      if (
        store.db
          .prepare(
            "SELECT 1 FROM turnless_task_links l JOIN turnless_tasks t ON t.id=l.child_id WHERE l.parent_id=? AND t.state!='done'",
          )
          .get(task.id)
      )
        throw Error("Delegated work is unfinished; verify its result before closing the parent");
      result = text(input.result, "Completion result");
    }
    if (state === "queued") nextAction = text(input.nextAction, "Next action");
    if (input.waitForChildren !== undefined && typeof input.waitForChildren !== "boolean")
      throw Error("waitForChildren must be boolean");
    const waitForJob = input.waitForJob;
    const waitForMessageFrom = input.waitForMessageFrom;
    if (input.waitForTask !== undefined && input.waitForTasks !== undefined)
      throw Error("Choose only one wait condition");
    if (input.waitForTasks !== undefined && (!Array.isArray(input.waitForTasks) || !input.waitForTasks.length))
      throw Error("waitForTasks must list task IDs");
    const waitedTaskIds = input.waitForTasks ?? (input.waitForTask === undefined ? [] : [input.waitForTask]);
    const waitForTask = waitedTaskIds.length ? waitedTaskIds : undefined;
    if (
      waitForJob !== undefined &&
      (typeof waitForJob !== "string" || !/^rj-[A-Za-z0-9-]{1,61}$/.test(waitForJob))
    )
      throw Error("waitForJob must be a remote job ID returned by remote.run");
    if (waitForMessageFrom !== undefined)
      member(principal, text(waitForMessageFrom, "Message sender"));
    const waitForReplyTo = input.waitForReplyTo;
    if (waitForReplyTo !== undefined) {
      if (waitForMessageFrom === undefined) throw Error("waitForReplyTo needs waitForMessageFrom");
      text(waitForReplyTo, "Message to wait for a reply to");
      if (
        !store.db
          .prepare(`SELECT 1 FROM messages m JOIN turnless_coordination_messages p
          ON p.message_id=m.id AND p.revision=m.revision WHERE m.id=?`)
          .get(waitForReplyTo)
      )
        throw Error("waitingOn.message must be a message on this Board");
    }
    const waitedTasks = waitedTaskIds.map((id) => {
      text(id, "Task to wait for");
      if (id === task.id) throw Error("A task cannot wait for itself");
      const waited = store.db
        .prepare("SELECT id,project_id,state FROM turnless_tasks WHERE id=?")
        .get(id);
      if (!waited || waited.project_id !== task.projectId)
        throw Error("Waited-on task must be on the same Board project");
      return waited;
    });
    if (input.waitOutside !== undefined) text(input.waitOutside, "Outside wait description");
    const waitCount = [input.waitForChildren, waitForJob, waitForMessageFrom, waitForTask, input.waitOutside].filter(
      Boolean,
    ).length;
    if (waitCount > 1) throw Error("Choose only one wait condition");
    if (waitCount > 0 && (state !== "waiting" || input.question || input.answerer))
      throw Error("A wait condition needs waiting without a question or answerer");
    if (task.state === "waiting")
      for (const table of ["turnless_task_job_waits", "turnless_task_message_waits", "turnless_task_task_waits"])
        store.db.prepare(`DELETE FROM ${table} WHERE task_id=?`).run(task.id);
    if (task.state === "waiting")
      store.db.prepare("DELETE FROM turnless_task_child_waits WHERE parent_id=?").run(task.id);
    if (state === "waiting" && input.waitForChildren) {
      if (!task.children.length) throw Error("No delegated children to wait for");
      nextAction = text(input.nextAction, "Child-result verification action");
      store.db
        .prepare("INSERT INTO turnless_task_child_waits VALUES(?,?)")
        .run(task.id, task.version + 1);
    }
    if (state === "waiting" && waitForJob) {
      nextAction = text(input.nextAction, "Remote-job completion action");
      store.db
        .prepare("INSERT INTO turnless_task_job_waits VALUES(?,?,?)")
        .run(task.id, task.version + 1, waitForJob);
    }
    if (state === "waiting" && waitForMessageFrom) {
      nextAction = text(input.nextAction, "Message wait action");
      store.db
        .prepare("INSERT INTO turnless_task_message_waits(task_id,version,sender,reply_to) VALUES(?,?,?,?)")
        .run(task.id, task.version + 1, waitForMessageFrom, waitForReplyTo ?? null);
    }
    if (state === "waiting" && waitForTask) {
      nextAction = text(input.nextAction, "Task completion action");
      store.db.prepare("DELETE FROM turnless_task_task_waits WHERE task_id=?").run(task.id);
      for (const waited of waitedTasks)
        store.db
          .prepare("INSERT INTO turnless_task_task_waits VALUES(?,?,?)")
          .run(task.id, task.version + 1, waited.id);
    }
    const todo = todoFields(input);
    if (Object.keys(todo).length && (state !== "waiting" || input.answerer !== "human"))
      throw Error("kind, recommendation, why, where and userOnly need waiting with answerer human");
    const quietPark = state === "waiting" && (input.waitOutside !== undefined || (waitCount === 0 &&
      input.question === undefined && input.answerer === undefined));
    if (quietPark) nextAction = text(input.nextAction, "Outside-event resume action");
    if (state === "waiting" && waitCount === 0 && !quietPark) {
      // A then line on a question is what the owner does with the answer.
      if (input.nextAction !== undefined) nextAction = text(input.nextAction, "Next action");
      let answererProject = principal.projectId;
      if (input.answerer !== "human") {
        const target = principal.memberProjects?.find((m) => m.actor === input.answerer);
        if (target) answererProject = target.projectId;
        else {
          // A task owner may always return a dependency question to the agent
          // that assigned this task. That author can be absent from the
          // owner's current project membership snapshot (for example, after
          // cross-project delivery), but the task record itself is the
          // authority for this one recipient.
          const assignerProject = taskAssignerProject(store, task, input.answerer);
          if (assignerProject) answererProject = assignerProject;
          else member(principal, input.answerer);
        }
        assertTaskProjectsEnabled(store.db, principal.projectId, answererProject);
      }
      question = {
        id: `question:${task.id}:${task.version + 1}`,
        text: text(input.question, "Answerable question"),
        answerer: input.answerer,
        ...(input.escalation ? { escalation: validateEscalation(input.escalation) } : {}),
        ...(answererProject !== principal.projectId ? { answererProject } : {}),
        ...todo,
      };
    }
    let questionProgressSnapshot = null;
    if (state === "waiting" && question) {
      questionProgressSnapshot = getQuestionProgressSnapshot(store, task, taskProgressCommits(input));
      const stalledQuestionCycles = answeredQuestionCyclesWithoutProgress(
        store,
        task,
        questionProgressSnapshot,
      );
      if (stalledQuestionCycles >= TASK_QUESTION_STALLED_CYCLES) {
        const cause = `loop:task-question-answer:${stalledQuestionCycles + 1} answered question cycles without progress`;
        blockTask(store, task, cause, {
          actor: principal.actor,
          summary,
          retryCount: stalledQuestionCycles + 1,
          rosterAdministrators: principal.rosterAdministrators,
          questionText: `This task was blocked after ${stalledQuestionCycles + 1} answered questions returned without task progress. Retry it, reassign it or cancel it.`,
        });
        return readTask(store, principal, task.id);
      }
    }
    if (state === "done")
      store.db
        .prepare(
          "UPDATE turnless_task_events SET state='cancelled' WHERE task_id=? AND version=? AND state IN ('queued','started','claimed','unknown')",
        )
        .run(task.id, task.version);
    if (parkingQueued)
      store.db
        .prepare("UPDATE turnless_task_events SET state='cancelled' WHERE task_id=? AND version=? AND state='queued'")
        .run(task.id, task.version);
    // The pending redelivery is no longer needed.
    if (revived)
      store.db
        .prepare("UPDATE turnless_task_events SET state='cancelled' WHERE id=? AND state='queued'")
        .run(revived.eventId);
    // A seat that parks the same task as "continuing" again and again (often to
    // idle) would be redelivered at once each time; space repeat parks out.
    let retryAt = null;
    let stalledParks = null;
    let progressSnapshot = null;
    let progressCommits = [];
    let knownProgressCommits = [];
    if (state === "queued") {
      const now = Date.parse(store.now());
      const previousPark = priorContinuingPark(store, task);
      progressSnapshot = taskProgressSnapshot(store, task);
      progressCommits = taskProgressCommits(input);
      const progressed = hasTaskProgressSince(previousPark, progressSnapshot, nextAction, progressCommits);
      knownProgressCommits = [...new Set([...(previousPark?.knownProgressCommits ?? []), ...progressCommits])];
      stalledParks = progressed ? 0 : (previousPark?.stalledParks ?? 0) + (previousPark ? 1 : 0);
      const loop = stalledParks >= TASK_LOOP_STALLED_PARKS
        ? { scope: "task", parks: stalledParks + 1 }
        : null;
      if (loop) {
        history(store, principal, { ...task, version: task.version + 1 }, "disposition", {
          disposition: input.disposition,
          question: null,
          result: null,
          nextAction,
          stalledParks,
          progressSnapshot,
          progressCommits,
          knownProgressCommits,
        });
        const cause = `loop:${loop.scope}:${loop.parks} identical continuing parks without progress`;
        blockTask(store, task, cause, {
          actor: principal.actor,
          summary,
          retryCount: loop.parks,
          rosterAdministrators: principal.rosterAdministrators,
          questionText: `This task was blocked after ${loop.parks} identical continuing parks without progress to stop a loop. Retry it, reassign it or cancel it.`,
        });
        return readTask(store, principal, task.id);
      }
      if (stalledParks >= 3)
        retryAt = new Date(now + Math.min(60_000 * 2 ** (stalledParks - 3), 3_600_000)).toISOString();
    }
    store.db
      .prepare(`UPDATE turnless_tasks SET state=?,version=version+1,question=?,result=?,summary=?,
      next_action=?,turn_id=NULL,disposition_reminders=0,retry_at=?,updated_at=? WHERE id=?`)
      .run(
        state,
        question ? JSON.stringify(question) : null,
        result,
        summary,
        nextAction,
        retryAt,
        store.now(),
        task.id,
      );
    if (state === "done")
      store.db
        .prepare(
          "INSERT INTO turnless_task_scratch_manifests(task_id,final_state,version,written_at) VALUES(?,?,?,NULL)",
        )
        .run(task.id, "done", task.version + 1);
    if (verifiedClose)
      store.db.prepare("UPDATE messages SET request_status='done' WHERE id=?").run(task.id);
    else
      store.status(task.id, {
        actor: principal.actor,
        status: { done: "done", queued: "open", waiting: "blocked" }[state],
      });
    const updated = readTask(store, principal, task.id);
    history(store, principal, updated, "disposition", {
      disposition: input.disposition,
      question,
      result,
      nextAction,
      ...(quietPark ? { quietPark: true } : {}),
      ...(input.waitOutside !== undefined ? { outside: input.waitOutside.trim() } : {}),
      ...(state === "queued" ? { stalledParks, progressSnapshot } : {}),
      ...(state === "queued" ? { progressCommits, knownProgressCommits } : {}),
      ...(questionProgressSnapshot ? { questionProgressSnapshot } : {}),
      ...(revived ? { revived: { fromVersion: revived.version, cause: revived.cause } } : {}),
    });
    if (state === "queued") enqueue(store, updated, "continuing");
    if (
      state === "waiting" &&
      question &&
      question.answerer !== "human" &&
      question.answerer !== principal.actor
    )
      enqueue(store, updated, "question", question.answerer);
    if (input.waitForChildren) releaseChildWait(store, task.id);
    const finishedWaited = waitedTasks.find((waited) => waited.state === "done");
    if (state === "waiting" && finishedWaited)
      releaseReadyTaskWaits(store, task.projectId, finishedWaited.id);
    if (state === "done") {
      const link = store.db
        .prepare("SELECT parent_id FROM turnless_task_links WHERE child_id=?")
        .get(task.id);
      if (link?.parent_id) releaseChildWait(store, link.parent_id);
      releaseReadyTaskWaits(store, task.projectId, task.id);
    }
    return readTask(store, principal, task.id);
  });
}

export function answerTask(store, principal, input, verifiedFallback) {
  const workflow = workflowQuestion(store.db, input.id);
  if (workflow && (principal.kind !== "human" || principal.actor !== "human:desktop"))
    throw Error(
      workflow.index
        ? `Only the company owner passes step ${workflow.index}.`
        : "Only the company owner accepts a workflow.",
    );

  const canAnswerHuman =
    principal.kind === "human" || isInboxDelegate(principal) || isRosterAdministrator(principal);
  // Recheck authority even when replaying an accepted answer receipt.
  if (
    !canAnswerHuman &&
    readTask(store, principal, input.id).question?.answerer === "human"
  )
    throw Error("Not the requested answerer");
  return mutation(store, principal, input, () => {
    const task = readTask(store, principal, input.id);
    expectVersion(task, input);
    if (task.state !== "waiting" || task.question?.id !== input.questionId)
      throw Error("Question is no longer waiting");
    const humanQuestion = task.question.answerer === "human";
    const delegated =
      humanQuestion &&
      principal.kind !== "human" &&
      isInboxDelegate(principal);
    const administratorAnswer =
      humanQuestion && principal.kind !== "human" && isRosterAdministrator(principal);
    if (
      principal.kind !== "human" &&
      !delegated &&
      !administratorAnswer &&
      task.question.answerer !== principal.actor
    )
      throw Error("Not the requested answerer");
    if (delegated && isUserOnly(task.question)) throw Error("Only the user can answer this one");
    // A human question may still carry the project of the agent it escalated from.
    if (task.question.answererProject && task.question.answerer !== "human") {
      if (
        principal.sourceProjectId !== task.question.answererProject ||
        !principal.memberProjects?.some(
          (m) => m.actor === principal.actor && m.projectId === task.question.answererProject,
        )
      )
        throw Error("Answerer project membership changed");
      assertTaskProjectsEnabled(store.db, principal.projectId, task.question.answererProject);
    }
    const answer = text(input.answer, "Answer");
    if (workflow) {
      if (!workflow.choices.includes(answer)) throw Error("Choose one of the displayed answers");
      if (workflow.kind === "step")
        answerStepQuestion(store, principal, task.id, workflow, answer, verifiedFallback);
      else answerDraftQuestion(store, principal, task.id, workflow, answer);
      store.db
        .prepare(
          "UPDATE turnless_tasks SET state='done',version=version+1,result=?,updated_at=? WHERE id=?",
        )
        .run(answer, store.now(), task.id);
      store.db.prepare("UPDATE messages SET request_status='done' WHERE id=?").run(task.id);
      const updated = readTask(store, principal, task.id);
      history(store, principal, updated, "answer", { questionId: input.questionId, answer });
      return updated;
    }
    store.db
      .prepare(
        "UPDATE turnless_task_events SET state='cancelled' WHERE task_id=? AND version=? AND reason='question' AND state='queued'",
      )
      .run(task.id, task.version);
    store.db
      .prepare(
        "UPDATE turnless_tasks SET state='queued',version=version+1,next_action=?,disposition_reminders=0,retry_at=NULL,updated_at=? WHERE id=?",
      )
      .run(
        task.nextAction
          ? `Verify the answer, then: ${task.nextAction}`
          : "Verify the blocking answer, then continue the existing assignment.",
        store.now(),
        task.id,
      );
    // Answering is not completion or a new task, and never wakes legacy delivery.
    store.db.prepare("UPDATE messages SET request_status='open' WHERE id=?").run(task.id);
    const updated = readTask(store, principal, task.id);
    const answeredBy = delegated || administratorAnswer
      ? {
          actor: principal.actor,
          nativeThreadId: principal.nativeThreadId,
          title: administratorAnswer
            ? `Human via ${principal.rosterThreads?.find((thread) => thread.id === principal.nativeThreadId)?.title ??
                store.db.prepare("SELECT title FROM recipients WHERE id=?").get(principal.actor)?.title ??
                principal.actor}`
            : principal.rosterThreads?.find((thread) => thread.id === principal.nativeThreadId)
                ?.title ??
              store.db.prepare("SELECT title FROM recipients WHERE id=?").get(principal.actor)
                ?.title ??
              principal.actor,
          for: "human",
        }
      : null;
    history(store, principal, updated, "answer", {
      questionId: input.questionId,
      answer,
      answeredBy,
    });
    // The user's answers are decisions (action To-dos excepted), searchable by everyone.
    decisionFromAnswer(store, task, answer, delegated ? principal.actor : null);
    enqueue(store, updated, "answered");
    return readTask(store, principal, task.id);
  });
}

/**
 * A to-do for the user from an agent that isn't inside a task: one task the agent
 * owns, already waiting on the human. The answer resumes it as a delivered task.
 */
export function createTodo(store, principal, input, approval = {}) {
  input = normalizeTodoInput(input);
  return mutation(store, principal, input, () => {
    if (store.db.prepare("SELECT 1 FROM messages WHERE id=?").get(text(input.id, "Task ID")))
      throw Error("To-do needs a new ID");
    const ask = text(input.ask, "Ask");
    const todo = todoFields({ ...input, kind: input.kind ?? "decision" });
    if (input.handoff !== undefined) {
      if (todo.kind !== "action") throw Error("handoff is only for kind action");
      todo.handoff = normalizeHandoff(input.handoff);
    }
    const body = [
      ask,
      todo.recommendation && `Recommendation: ${todo.recommendation}`,
      todo.why && `Why it matters: ${todo.why}`,
      todo.where && `Where: ${todo.where}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    postProjectMessage(
      store,
      principal,
      { id: input.id, title: text(input.title, "Title"), body },
      { notify: false },
    );
    store.db
      .prepare(
        "UPDATE messages SET request_owner=?,request_status='open',kind='assignment' WHERE id=?",
      )
      .run(principal.actor, input.id);
    const question = {
      id: `question:${input.id}:1`,
      text: ask,
      answerer: "human",
      ...todo,
      ...approval,
    };
    store.db
      .prepare(
        `INSERT INTO turnless_tasks (id,project_id,owner,state,version,question,next_action,summary,updated_at)
        VALUES(?,?,?,'waiting',1,?,?,?,?)`,
      )
      .run(
        input.id,
        principal.projectId,
        principal.actor,
        JSON.stringify(question),
        TODO_NEXT_ACTION,
        derivedTaskSummary(input.title, "Review the user's request."),
        store.now(),
      );
    store.status(input.id, { actor: principal.actor, status: "blocked" });
    const task = readTask(store, principal, input.id);
    history(store, principal, task, "todo", { question });
    return task;
  });
}

const TODO_KINDS = new Set(["decision", "action"]);
function todoFields(input) {
  const out = {};
  if (input.kind !== undefined) {
    if (!TODO_KINDS.has(input.kind)) throw Error("kind must be decision or action");
    out.kind = input.kind;
  }
  for (const name of ["recommendation", "why", "where"])
    if (input[name] !== undefined) {
      if (typeof input[name] !== "string" || input[name].length > 2000)
        throw Error(`${name} must be text of at most 2000 characters`);
      if (input[name].trim()) out[name] = input[name].trim();
    }
  if (input.userOnly !== undefined) {
    if (typeof input.userOnly !== "boolean") throw Error("userOnly must be boolean");
    if (input.userOnly) out.userOnly = true;
  }
  if (out.where && out.kind !== "action") throw Error("where is for kind action");
  return out;
}

// Only the trusted desktop IPC boundary calls this. Agent tools cannot select
// this principal, and no human is silently enrolled as an agent recipient.
export function answerHumanTask(store, projectId, input, verifiedFallback) {
  if (
    !store.db
      .prepare("SELECT 1 FROM turnless_task_projects WHERE project_id=? AND enabled=1")
      .get(projectId)
  )
    throw Error("Task lifecycle is not activated for this project");
  const allowed = new Set(["id", "key", "expectedVersion", "questionId", "answer"]);
  if (!input || Object.keys(input).some((key) => !allowed.has(key)))
    throw Error("Unsupported answer field");
  if (typeof input.answer !== "string" || input.answer.length > 16_000)
    throw Error("Invalid answer");
  return answerTask(
    store,
    { actor: "human:desktop", projectId, kind: "human" },
    input,
    verifiedFallback,
  );
}

// Shared by delivery, its transactional claim and native admission. A turn
// becoming idle does not release an unfinished assignment's place in the queue.
export function taskEventEligibility(db, eventId) {
  const event = db
    .prepare(`SELECT e.*,t.project_id FROM turnless_task_events e
    JOIN turnless_tasks t ON t.id=e.task_id WHERE e.id=? AND e.version=t.version`)
    .get(eventId);
  if (!event) return { eligible: false, reason: "Task event is stale" };
  // Answering another owner's dependency is bounded service, not taking over
  // that assignment. Idle admission still applies; blocking it can deadlock work.
  if (event.reason === "question") return { eligible: true };
  const hold = linkedWorkflowHold(db, "task", event.task_id, event.owner);
  if (hold) return { eligible: false, reason: hold.status, resumeOn: "workflow-step" };
  const rows = db
    .prepare(`SELECT t.id,t.project_id,t.state,t.question,t.retry_at,
    e.state AS event_state,e.reason AS event_reason,e.rowid AS queued_order,
    (SELECT min(h.rowid) FROM turnless_task_events h WHERE h.task_id=t.id
      AND h.owner=t.owner AND h.reason!='question' AND h.state='started') AS first_start,
    EXISTS (SELECT 1 FROM turnless_task_events q WHERE q.task_id=t.id AND q.version=t.version
      AND q.reason='question' AND q.state IN ('queued','started')) AS question_pending
    FROM turnless_tasks t LEFT JOIN turnless_task_events e ON e.task_id=t.id AND e.version=t.version
    WHERE t.owner=? AND t.state IN ('queued','working','waiting')`)
    .all(event.owner);
  // A question the owner must answer itself keeps its place only while that question
  // is on its way to the owner. Asking oneself queues nothing, so without the event
  // the waiting task would hold every later assignment back for good.
  // Work the owner keeps parking ("continuing") is spaced out (see disposeTask);
  // while it waits it gives up its place, so it cannot starve other assignments.
  const parked = (t) => t.state === "queued" && t.event_reason === "continuing" && t.retry_at;
  const active = rows.filter(
    (t) =>
      !parked(t) &&
      !linkedWorkflowHold(db, "task", t.id, event.owner) &&
      (t.first_start != null ||
        t.state === "working" ||
        ["claimed", "unknown"].includes(t.event_state)) &&
      (t.state === "working" ||
        t.state === "queued" ||
        (t.question && JSON.parse(t.question).answerer === event.owner && t.question_pending)),
  );
  const rank = (t) =>
    t.state === "working" || t.event_state === "claimed" || t.event_state === "unknown"
      ? 0
      : t.first_start != null
        ? 1
        : 2;
  const order = (t) => t.first_start ?? t.queued_order ?? Number.MAX_SAFE_INTEGER;
  active.sort((a, b) => rank(a) - rank(b) || order(a) - order(b) || a.id.localeCompare(b.id));
  const current = active[0];
  if (!current || current.id === event.task_id) return { eligible: true };
  return {
    eligible: false,
    reason: "Owner must finish or record a concrete dependency for the current assignment",
    ...(current.project_id === event.project_id ? { taskId: current.id } : {}),
    resumeOn: "current-assignment-disposition",
  };
}

// Reassign and Cancel resolve a task its assigner (the author of the task
// post), a roster administrator or the human can no longer leave with the
// current owner. Administrators clear work orphaned by retiring seats.
function assignerCheck(store, principal, task) {
  if (principal.kind === "human" || isRosterAdministrator(principal)) return;
  const author = store.db.prepare("SELECT author FROM messages WHERE id=?").get(task.id)?.author;
  if (author !== principal.actor)
    throw Error("Only the assigner or a roster administrator may reassign or cancel this task");
}
function assertWorkflowQuestionUnchanged(store, id) {
  if (workflowQuestion(store.db, id)) throw Error("Answer the workflow question on its card.");
}
function moveTaskOwner(store, principal, task, owner, projectId) {
  // Retiring a seat can move a card, but its decision is still the company owner's.
  const preserveQuestion = task.state === "waiting" && Boolean(workflowQuestion(store.db, task.id));
  store.db
    .prepare(
      "UPDATE turnless_task_events SET state='cancelled' WHERE task_id=? AND state IN ('queued','started')",
    )
    .run(task.id);
  store.db.prepare("DELETE FROM turnless_task_job_waits WHERE task_id=?").run(task.id);
  store.db.prepare("DELETE FROM turnless_task_child_waits WHERE parent_id=?").run(task.id);
  store.db
    .prepare(`UPDATE turnless_tasks SET owner=?,project_id=?,state=?,version=version+1,
    question=CASE WHEN ? THEN question ELSE NULL END,
    turn_id=NULL,next_action=?,disposition_reminders=0,retry_at=NULL,updated_at=? WHERE id=?`)
    .run(
      owner,
      projectId,
      preserveQuestion ? "waiting" : "queued",
      Number(preserveQuestion),
      preserveQuestion
        ? task.nextAction
        : `Reassigned from ${task.owner}. Check the task history before acting.`,
      store.now(),
      task.id,
    );
  // The new owner must also own the post, or its dispose can't change status.
  store.db
    .prepare("UPDATE messages SET request_owner=?,request_status='open' WHERE id=?")
    .run(owner, task.id);
  store.db.prepare("INSERT OR IGNORE INTO message_recipients VALUES(?,?,0)").run(task.id, owner);
  const updated = readTask(store, principal, task.id);
  history(store, principal, updated, "reassigned", { from: task.owner, to: owner });
  if (!preserveQuestion) enqueue(store, updated, "reassigned");
  return readTask(store, principal, task.id);
}

export function reassignTask(store, principal, input) {
  return mutation(store, principal, input, () => {
    const task = readTask(store, principal, input.id);
    assertWorkflowQuestionUnchanged(store, task.id);
    expectVersion(task, input);
    assignerCheck(store, principal, task);
    if (task.state === "done") throw Error("Task is already done");
    const owner = text(input.owner, "New owner");
    if (principal.kind !== "human") member(principal, owner);
    else if (
      !store.db
        .prepare("SELECT 1 FROM turnless_task_members WHERE project_id=? AND actor=?")
        .get(principal.projectId, owner)
    )
      throw Error("Owner outside current project");
    const projectId =
      principal.memberProjects?.find((m) => m.actor === owner)?.projectId ?? task.projectId;
    assertTaskProjectsEnabled(store.db, principal.projectId, projectId);
    return moveTaskOwner(store, principal, task, owner, projectId);
  });
}
export function cancelTask(store, principal, input) {
  return mutation(store, principal, input, () => {
    const task = readTask(store, principal, input.id);
    assertWorkflowQuestionUnchanged(store, task.id);
    expectVersion(task, input);
    assignerCheck(store, principal, task);
    if (task.state === "done") throw Error("Task is already done");
    const reason = text(input.reason, "Cancellation reason");
    store.db
      .prepare(
        "UPDATE turnless_task_events SET state='cancelled' WHERE task_id=? AND state IN ('queued','started')",
      )
      .run(task.id);
    store.db.prepare("DELETE FROM turnless_task_job_waits WHERE task_id=?").run(task.id);
    store.db.prepare("DELETE FROM turnless_task_child_waits WHERE parent_id=?").run(task.id);
    store.db
      .prepare(`UPDATE turnless_tasks SET state='done',version=version+1,question=NULL,result=?,
      turn_id=NULL,next_action=NULL,retry_at=NULL,updated_at=? WHERE id=?`)
      .run(`Cancelled: ${reason}`, store.now(), task.id);
    store.db
      .prepare(
        "INSERT INTO turnless_task_scratch_manifests(task_id,final_state,version,written_at) VALUES(?,?,?,NULL)",
      )
      .run(task.id, "cancelled", task.version + 1);
    store.db.prepare("UPDATE messages SET request_status='done' WHERE id=?").run(task.id);
    const updated = readTask(store, principal, task.id);
    history(store, principal, updated, "cancelled", { reason });
    releaseReadyTaskWaits(store, task.projectId, task.id);
    const link = store.db
      .prepare("SELECT parent_id FROM turnless_task_links WHERE child_id=?")
      .get(task.id);
    if (link?.parent_id) releaseChildWait(store, link.parent_id);
    return readTask(store, principal, task.id);
  });
}

// Called by delivered-secret cleanup after the value is removed. The id is
// from the local delivery store, never from an agent or client request.
export function closeDeliveredSecretTodo(store, projectId, id, reason) {
  if (!/^secret-sec_[a-f0-9]{24}$/.test(id) || !["expired", "deleted"].includes(reason))
    throw Error("Invalid delivered-secret notice");
  if (!store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='turnless_tasks'").get()) return;
  const task = store.db
    .prepare("SELECT state,version FROM turnless_tasks WHERE id=? AND project_id=?")
    .get(id, projectId);
  if (!task || task.state === "done") return;
  cancelTask(
    store,
    { actor: "human:desktop", projectId, kind: "human" },
    {
      command: "task.cancel",
      id,
      key: `close-${id}-${task.version}`,
      expectedVersion: task.version,
      reason: `Secret ${reason}`,
    },
  );
}

function validateEscalation(value) {
  const fields = ["missing", "attempted", "whyHuman"];
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !fields.includes(k))
  )
    throw Error("Invalid escalation evidence");
  if (fields.some((k) => typeof value[k] !== "string" || value[k].length > 1200))
    throw Error("Escalation fields must be at most 1200 characters");
  return Object.fromEntries(fields.map((k) => [k, text(value[k], `Escalation ${k}`)]));
}

// Called only by the guarded archive transaction. No tool can call this directly.
export function transferSeatTasks(store, principal, actors, successor, operationId) {
  const retiring = new Set(actors);
  const counts = { owned: 0, assigned: 0, questions: 0 };
  const tasks = store.db
    .prepare(
      "SELECT t.*,m.author FROM turnless_tasks t JOIN messages m ON m.id=t.id WHERE t.state<>'done'",
    )
    .all();
  for (const row of tasks) {
    const taskPrincipal = { ...principal, projectId: row.project_id };
    const task = readTask(store, taskPrincipal, row.id);
    const owned = retiring.has(row.owner);
    const assigned = retiring.has(row.author);
    const answering = retiring.has(task.question?.answerer);
    if (!owned && !assigned && !answering) continue;
    if (assigned) {
      store.db.prepare("UPDATE messages SET author=? WHERE id=?").run(successor.actor, row.id);
      counts.assigned++;
    }
    if (owned) {
      assertTaskProjectsEnabled(store.db, row.project_id, successor.projectId);
      moveTaskOwner(store, taskPrincipal, task, successor.actor, successor.projectId);
      counts.owned++;
    } else if (answering) {
      assertTaskProjectsEnabled(store.db, row.project_id, successor.projectId);
      const question = {
        ...task.question,
        id: `question:${task.id}:${task.version + 1}`,
        answerer: successor.actor,
      };
      delete question.answererProject;
      if (row.project_id !== successor.projectId) question.answererProject = successor.projectId;
      store.db
        .prepare(
          "UPDATE turnless_task_events SET state='cancelled' WHERE task_id=? AND reason='question' AND state IN ('queued','started')",
        )
        .run(row.id);
      store.db
        .prepare("UPDATE turnless_tasks SET question=?,version=version+1,updated_at=? WHERE id=?")
        .run(JSON.stringify(question), store.now(), row.id);
      const updated = readTask(store, taskPrincipal, row.id);
      enqueue(store, updated, "question", successor.actor);
      counts.questions++;
    }
    store.db.prepare("INSERT INTO history VALUES(?,?,?,?,?)").run(
      `${operationId}:${row.id}`,
      row.id,
      "task-seat-handoff",
      JSON.stringify({
        actor: principal.actor,
        from: actors,
        to: successor.actor,
        owned,
        assigned,
        answering,
      }),
      store.now(),
    );
  }
  return counts;
}
