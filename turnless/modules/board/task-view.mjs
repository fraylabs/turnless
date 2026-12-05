// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Shared by native HTTP and the isolated desktop viewer. No mutation/read receipt.
import { taskWaitingOn } from "../coordination/tasks.mjs";

export function taskView(store, id) {
  if (
    !store.db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='turnless_tasks'")
      .get()
  )
    return undefined;
  const row = store.db.prepare("SELECT * FROM turnless_tasks WHERE id=?").get(id);
  if (!row) return undefined;
  const answered = store.db
    .prepare(
      "SELECT payload FROM history WHERE message_id=? AND kind='task-answer' ORDER BY rowid DESC LIMIT 1",
    )
    .get(id);
  const hasJobWaitTable = store.db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='turnless_task_job_waits'")
    .get();
  const jobWait = hasJobWaitTable
    ? store.db
        .prepare("SELECT job_id FROM turnless_task_job_waits WHERE task_id=? AND version=?")
        .get(id, row.version)
    : undefined;
  const messageWait = store.db
    .prepare("SELECT sender FROM turnless_task_message_waits WHERE task_id=? AND version=?")
    .get(id, row.version);
  const taskWait = store.db
    .prepare("SELECT waited_task_id FROM turnless_task_task_waits WHERE task_id=? AND version=?")
    .get(id, row.version);
  return {
    task: {
      state: row.state,
      version: row.version,
      summary: row.summary ?? null,
      question: row.question ? JSON.parse(row.question) : null,
      result: row.result,
      nextAction: row.next_action,
      waitForJob: jobWait?.job_id ?? null,
      waitForMessageFrom: messageWait
        ? (store.db
            .prepare(
              "SELECT native_thread_id FROM turnless_task_members WHERE project_id=? AND actor=?",
            )
            .get(row.project_id, messageWait.sender)?.native_thread_id ?? messageWait.sender)
        : null,
      waitForTask: taskWait?.waited_task_id ?? null,
      waitingOn: taskWaitingOn(store, row),
      turnId: row.turn_id,
      lastAnswer: answered ? JSON.parse(answered.payload).answer : null,
      lastAnswerBy: answered ? (JSON.parse(answered.payload).answeredBy ?? null) : null,
    },
    delivery: store.db
      .prepare(`SELECT owner AS recipientId,state,version AS revision,receipt
      FROM turnless_task_events WHERE task_id=? ORDER BY rowid`)
      .all(id)
      .map(({ receipt, ...event }) => {
        const detail = receipt ? JSON.parse(receipt) : null;
        return {
          ...event,
          state: detail?.observedState ?? event.state,
          ...(detail?.reason ? { error: detail.reason } : {}),
        };
      }),
  };
}

export function scheduleView(store, projectId) {
  if (
    !projectId ||
    !store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='turnless_schedules'").get()
  )
    return [];
  return store.db
    .prepare(`SELECT id,title,owner,state,timezone,cron,at,next_at AS nextAt,last_outcome AS lastOutcome
    FROM turnless_schedules WHERE project_id=? ORDER BY next_at,id`)
    .all(projectId);
}

// A database may serve several projects. Filter the task and every relation by
// project before decorating it; Board's message pagination is not a task index.
export function listAssignments(store, projectId) {
  const rows = store.db
    .prepare(`
    SELECT t.id,t.owner,t.updated_at AS updatedAt FROM turnless_tasks t
    WHERE t.project_id=? ORDER BY t.updated_at DESC,t.id
  `)
    .all(projectId);
  return rows.map((row) => {
    const message = store.get(row.id);
    const view = taskView(store, row.id);
    const parent = store.db
      .prepare(`
      SELECT p.id FROM turnless_task_links l JOIN turnless_tasks p ON p.id=l.parent_id
      WHERE l.child_id=? AND p.project_id=?
    `)
      .get(row.id, projectId);
    const children = store.db
      .prepare(`
      SELECT c.id FROM turnless_task_links l JOIN turnless_tasks c ON c.id=l.child_id
      WHERE l.parent_id=? AND c.project_id=? ORDER BY c.id
    `)
      .all(row.id, projectId);
    const owner = store.db.prepare("SELECT title FROM recipients WHERE id=?").get(row.owner);
    const member = store.db
      .prepare(
        "SELECT native_thread_id AS nativeThreadId FROM turnless_task_members WHERE project_id=? AND actor=?",
      )
      .get(projectId, row.owner);
    return {
      id: row.id,
      projectId,
      title: message.title,
      body: message.body,
      owner: row.owner,
      ownerTitle: owner?.title ?? row.owner,
      ownerNativeThreadId: member?.nativeThreadId ?? null,
      parentId: parent?.id ?? null,
      childIds: children.map((child) => child.id),
      ...view,
      updatedAt: row.updatedAt,
    };
  });
}
