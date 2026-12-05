// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Disk guard notices: system messages to a seat or a roster administrator, delivered like
// any other message (queued with the recipient's next task or message; never a wake).
import { queueMessage } from "./messages.mjs";

export const DISK_NOTICE_AUTHOR = "turnless";

// The Board actor bound to a native thread ID, or the ID itself when none is bound.
export function diskNoticeRecipient(store, projectId, nativeThreadId) {
  const row = store.db
    .prepare("SELECT actor FROM turnless_task_members WHERE project_id=? AND native_thread_id=?")
    .get(projectId, nativeThreadId);
  return row?.actor ?? nativeThreadId;
}

export function queueDiskNotice(store, { id, title, body, projectId, nativeThreadId }) {
  if (store.db.prepare("SELECT 1 FROM messages WHERE id=?").get(id)) return false;
  queueMessage(store, {
    id,
    title,
    body,
    author: DISK_NOTICE_AUTHOR,
    recipient: diskNoticeRecipient(store, projectId, nativeThreadId),
    projectId,
    senderProjectId: projectId,
  });
  return true;
}

// Active roster seats on this Board, with the project each belongs to and its manager's
// native ID (or "owner" / null). A Board without a roster has none.
export function activeRosterSeats(store) {
  const installed = store.db
    .prepare("SELECT 1 FROM sqlite_schema WHERE name='turnless_agent_roster'")
    .get();
  if (!installed) return [];
  return store.db
    .prepare(
      `SELECT project_id AS projectId, native_thread_id AS threadId, reports_to AS reportsTo
       FROM turnless_agent_roster WHERE lifecycle='active'`,
    )
    .all();
}
