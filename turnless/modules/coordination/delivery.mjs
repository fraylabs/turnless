// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Crash-only task delivery over the project Board. The app's delivery loop is
// the only caller. Uncertainty is never a state: anything not proven finished
// goes back to To do with CONTINUE_NOTE, and the agent reconciles from its own
// thread. Nothing here waits for a human except an explicit Blocked question.
import { ISSUE_WAKE_PREFIX } from "./issues.mjs";
import { ANNOUNCEMENT_COPY_PREFIX } from "./announcements.mjs";
import { messageBounceBody, queueMessage } from "./messages.mjs";
import {
  blockTask,
  enqueueTaskEvent,
  releaseChildWait,
  releaseReadyTaskWaits,
  taskEventEligibility,
  taskHistory,
} from "./tasks.mjs";
import { workflowBrief } from "./workflow-steps.mjs";
import { formatTaskWake } from "./task-wake.mjs";
import { meetingDeliveryContext, settleMeetingDelivery } from "./meetings.mjs";
import {
  DELIVERY_INPUT_ROOM,
  MESSAGE_WAKE_HEADING,
  fitWakeText,
  groupMessageWakes,
  messageWakeFooter,
  missedWakeLine,
  renderMessageWake,
} from "./message-wake.mjs";

export const MAX_RETRIES = 3;
export const CONTINUE_NOTE = "You may have already started this; check your thread and continue.";
const RETRY_GAPS_MS = [15_000, 60_000, 300_000];

// Each attempt has its own command and message ID: the engine never re-admits a
// rejected command ID, and the started turn is found again by its message ID.
// Board-local event IDs can repeat in different companies. Engine command IDs
// are global, so every new attempt also carries its native project identity.
// Started attempts keep their stored receipt; this never rewrites an uncertain send.
const attemptId = (eventId, attempt, projectId) =>
  `turnless-delivery:${eventId}:${attempt}:${projectId}`;

const later = (store, ms) => new Date(Date.parse(store.now()) + ms).toISOString();
const taskRow = (store, id) => store.db.prepare("SELECT * FROM turnless_tasks WHERE id=?").get(id);
const eventRow = (store, id) =>
  store.db.prepare("SELECT * FROM turnless_task_events WHERE id=?").get(id);
const receiptOf = (event) => (event.receipt ? JSON.parse(event.receipt) : {});
const setReceipt = (store, id, receipt) =>
  store.db
    .prepare("UPDATE turnless_task_events SET receipt=? WHERE id=?")
    .run(JSON.stringify(receipt), id);
const setStatus = (store, id, status) =>
  store.db.prepare("UPDATE messages SET request_status=? WHERE id=?").run(status, id);
function history(store, task, kind, payload) {
  taskHistory(store, "turnless:delivery", task, kind, payload);
}

/** The oldest deliverable event for each agent that has no delivery in progress. */
export function nextDeliveries(store, projectId) {
  const rows = store.db
    .prepare(`SELECT e.id,e.task_id,e.owner,e.reason,m.native_thread_id AS thread_id
    FROM turnless_task_events e
    JOIN turnless_tasks t ON t.id=e.task_id AND t.version=e.version
    JOIN turnless_task_members m ON m.project_id=CASE WHEN e.reason='question' THEN coalesce(json_extract(t.question,'$.answererProject'),t.project_id) ELSE t.project_id END AND m.actor=e.owner
    WHERE t.project_id=? AND e.state='queued' AND t.state!='done'
      AND (t.retry_at IS NULL OR t.retry_at<=?)
      AND NOT EXISTS (SELECT 1 FROM turnless_task_events s
        JOIN turnless_tasks st ON st.id=s.task_id AND st.version=s.version
        WHERE s.owner=e.owner AND s.state='started' AND st.project_id=t.project_id)
    ORDER BY e.rowid`)
    .all(projectId, store.now());
  const chosen = new Map();
  for (const row of rows) {
    if (chosen.has(row.owner)) continue;
    if (!taskEventEligibility(store.db, row.id).eligible) continue;
    chosen.set(row.owner, {
      eventId: row.id,
      taskId: row.task_id,
      owner: row.owner,
      threadId: row.thread_id,
      reason: row.reason,
    });
  }
  return [...chosen.values()];
}

/** Marked before dispatch: a crash after this point is recovered as "may have started". */
export function beginDelivery(store, eventId) {
  return store.tx(() => {
    const event = eventRow(store, eventId);
    if (!event || event.state !== "queued") return null;
    const task = taskRow(store, event.task_id);
    if (!task || task.version !== event.version || task.state === "done") return null;
    if (!taskEventEligibility(store.db, eventId).eligible) return null;
    const attempt = (receiptOf(event).attempt ?? 0) + 1;
    const commandId = attemptId(eventId, attempt, task.project_id);
    setReceipt(store, eventId, {
      ...receiptOf(event),
      attempt,
      commandId,
      startedAt: store.now(),
      turnId: null,
    });
    store.db.prepare("UPDATE turnless_task_events SET state='started' WHERE id=?").run(eventId);
    if (event.reason !== "question") {
      store.db
        .prepare("UPDATE turnless_tasks SET state='working',turn_id=NULL,updated_at=? WHERE id=?")
        .run(store.now(), task.id);
      setStatus(store, task.id, "in_progress");
    }
    return {
      eventId,
      taskId: task.id,
      version: task.version,
      reason: event.reason,
      commandId,
      messageId: commandId,
    };
  });
}

/**
 * The task text for a started delivery, before the app adds messages and memory.
 * `finishes` (an issues-only Board): the turn ending finishes the work, so the
 * text asks for no task.dispose.
 */
export function deliveryPrompt(store, eventId, { finishes = false } = {}) {
  const event = eventRow(store, eventId);
  const message = store.get(event.task_id);
  const task = store.db
    .prepare("SELECT next_action,question FROM turnless_tasks WHERE id=?")
    .get(event.task_id);
  const answer = store.db
    .prepare(
      "SELECT payload FROM history WHERE message_id=? AND kind='task-answer' ORDER BY rowid DESC LIMIT 1",
    )
    .get(event.task_id);
  const children =
    event.reason === "children-ready"
      ? store.db
          .prepare(`SELECT t.id,t.result FROM turnless_task_links l
        JOIN turnless_tasks t ON t.id=l.child_id WHERE l.parent_id=? ORDER BY t.id`)
          .all(event.task_id)
      : [];
  const issueLink = store.db
    .prepare("SELECT 1 FROM sqlite_schema WHERE name='turnless_issue_work'")
    .get()
    ? store.db
        .prepare("SELECT issue FROM turnless_issue_work WHERE kind='task' AND ref=?")
        .get(event.task_id)
    : null;
  const step = issueLink ? workflowBrief(store.db, issueLink.issue) : "";
  return (step ? step + "\n\n" : "") + formatTaskWake({
    event,
    message,
    question: task.question ? JSON.parse(task.question) : null,
    task,
    answer: answer ? JSON.parse(answer.payload).answer : null,
    answerBy: answer ? JSON.parse(answer.payload).answeredBy : null,
    children,
    finishes,
  });
}

/** Binds the native turn that the delivery started, so the owner may dispose it. */
export function bindDeliveryTurn(store, eventId, turnId) {
  return store.tx(() => {
    const event = eventRow(store, eventId);
    if (!event || event.state !== "started") return false;
    const receipt = receiptOf(event);
    if (receipt.turnId === turnId) return false;
    setReceipt(store, eventId, { ...receipt, turnId });
    if (event.reason !== "question")
      store.db
        .prepare(
          "UPDATE turnless_tasks SET turn_id=? WHERE id=? AND version=? AND state='working' AND turn_id IS NULL",
        )
        .run(turnId, event.task_id, event.version);
    return true;
  });
}

/**
 * The app refused the turn before writing anything (agent became busy, tool or
 * provider not ready). The item returns unchanged; real failures use up a retry.
 */
export function refuseDelivery(store, eventId, { cause, counts = true }) {
  return store.tx(() => {
    const event = eventRow(store, eventId);
    if (!event || event.state !== "started") return null;
    const task = taskRow(store, event.task_id);
    if (!task || task.version !== event.version || task.state === "done") return null;
    const prior = receiptOf(event);
    failMessageDelivery(store, prior.commandId, { cause, counts: false });
    setReceipt(store, eventId, {
      attempt: prior.attempt,
      attempts: prior.attempts,
      refused: cause,
      ...(prior.revivable ? { revivable: prior.revivable } : {}),
    });
    store.db.prepare("UPDATE turnless_task_events SET state='queued' WHERE id=?").run(eventId);
    if (event.reason === "question")
      return counts
        ? endQuestion(store, event, task, cause, true)
        : { state: "queued", taskId: task.id };
    const retries = task.disposition_reminders + (counts ? 1 : 0);
    if (retries > MAX_RETRIES) {
      store.db.prepare("UPDATE turnless_task_events SET state='cancelled' WHERE id=?").run(eventId);
      return block(store, task, cause);
    }
    store.db
      .prepare(
        "UPDATE turnless_tasks SET state='queued',turn_id=NULL,disposition_reminders=?,retry_at=?,updated_at=? WHERE id=?",
      )
      .run(
        retries,
        counts ? later(store, RETRY_GAPS_MS[retries - 1] ?? RETRY_GAPS_MS.at(-1)) : null,
        store.now(),
        task.id,
      );
    setStatus(store, task.id, "open");
    return { state: "queued", taskId: task.id, retries };
  });
}

/**
 * The owner's own active turn is its delivery turn when the task is working and
 * no turn is bound yet: delivery starts only on an idle thread.
 */
export function bindOwnerTurn(store, taskId, owner, turnId) {
  const event = store.db
    .prepare(`SELECT e.id FROM turnless_task_events e JOIN turnless_tasks t ON t.id=e.task_id
    AND t.version=e.version WHERE t.id=? AND t.owner=? AND t.state='working' AND t.turn_id IS NULL
    AND e.state='started' AND e.reason!='question'`)
    .get(taskId, owner);
  return event ? bindDeliveryTurn(store, event.id, turnId) : false;
}

/** Started deliveries the loop must watch until their turn ends. */
export function startedDeliveries(store, projectId) {
  return store.db
    .prepare(`SELECT e.id,e.task_id,e.owner,e.reason,e.receipt,m.native_thread_id AS thread_id
    FROM turnless_task_events e
    JOIN turnless_tasks t ON t.id=e.task_id AND t.version=e.version
    LEFT JOIN turnless_task_members m ON m.project_id=CASE WHEN e.reason='question' THEN coalesce(json_extract(t.question,'$.answererProject'),t.project_id) ELSE t.project_id END AND m.actor=e.owner
    WHERE t.project_id=? AND e.state='started' AND t.state!='done'`)
    .all(projectId)
    .map((row) => {
      const receipt = row.receipt ? JSON.parse(row.receipt) : {};
      return {
        eventId: row.id,
        taskId: row.task_id,
        owner: row.owner,
        reason: row.reason,
        threadId: row.thread_id ?? null,
        turnId: receipt.turnId ?? null,
        messageId: receipt.commandId ?? null,
        startedAt: receipt.startedAt ?? null,
      };
    });
}

/**
 * The delivery ended without the owner recording done/blocked: its turn ended,
 * died, was refused or vanished. `counts` is false for an app restart or a
 * busy agent, which are not failures of the task. `revivable` marks a requeue
 * whose turn may still be running (app restart, hung turn): until the task is
 * redelivered, that turn's owner may still record its result (see disposeTask).
 * `finishes` (an issues-only Board): a turn that `completed` finishes the work.
 */
export function endDelivery(
  store,
  eventId,
  { cause, counts = true, revivable = false, completed = false, finishes = false },
) {
  return store.tx(() => {
    const event = eventRow(store, eventId);
    if (!event || !["started", "claimed", "unknown"].includes(event.state)) return null;
    const task = taskRow(store, event.task_id);
    if (!task || task.version !== event.version || task.state === "done") {
      store.db.prepare("UPDATE turnless_task_events SET state='cancelled' WHERE id=?").run(eventId);
      return null;
    }
    if (event.reason === "question")
      return endQuestion(store, event, task, cause, counts, completed);
    store.db.prepare("UPDATE turnless_task_events SET state='cancelled' WHERE id=?").run(eventId);
    if (completed && finishes) return finish(store, task, cause);
    const revived = revivable
      ? { version: task.version, turnId: receiptOf(event).turnId ?? null, cause }
      : null;
    return requeue(store, task, cause, counts, revived);
  });
}

function requeue(store, task, cause, counts, revivable = null) {
  const retries = task.disposition_reminders + (counts ? 1 : 0);
  if (retries > MAX_RETRIES) return block(store, task, cause);
  store.db
    .prepare(`UPDATE turnless_tasks SET state='queued',version=version+1,turn_id=NULL,next_action=?,
    disposition_reminders=?,retry_at=?,updated_at=? WHERE id=?`)
    .run(
      // Say why a failed attempt is back, so the agent need not guess.
      counts && cause
        ? `${CONTINUE_NOTE} Your last attempt ended: ${String(cause).replace(/[.\s]+$/, "")}.`
        : CONTINUE_NOTE,
      retries,
      counts ? later(store, RETRY_GAPS_MS[retries - 1] ?? RETRY_GAPS_MS.at(-1)) : null,
      store.now(),
      task.id,
    );
  setStatus(store, task.id, "open");
  const updated = taskRow(store, task.id);
  history(store, updated, "requeued", { cause, retries });
  enqueueTaskEvent(store, updated, "continue", updated.owner, revivable ? { revivable } : null);
  return { state: "queued", taskId: task.id, retries };
}

export const FINISHED_RESULT = "Finished when its turn ended.";

function finish(store, task, cause) {
  store.db
    .prepare(
      "UPDATE turnless_task_events SET state='cancelled' WHERE task_id=? AND state IN ('queued','started','claimed','unknown')",
    )
    .run(task.id);
  store.db
    .prepare(`UPDATE turnless_tasks SET state='done',version=version+1,question=NULL,result=?,
    next_action=NULL,turn_id=NULL,disposition_reminders=0,retry_at=NULL,updated_at=? WHERE id=?`)
    .run(FINISHED_RESULT, store.now(), task.id);
  store.db
    .prepare(
      "INSERT INTO turnless_task_scratch_manifests(task_id,final_state,version,written_at) VALUES(?,?,?,NULL)",
    )
    .run(task.id, "done", task.version + 1);
  setStatus(store, task.id, "done");
  history(store, taskRow(store, task.id), "finished", { cause });
  const link = store.db
    .prepare("SELECT parent_id FROM turnless_task_links WHERE child_id=?")
    .get(task.id);
  if (link?.parent_id) releaseChildWait(store, link.parent_id);
  releaseReadyTaskWaits(store, task.project_id, task.id);
  return { state: "done", taskId: task.id };
}

function block(store, task, cause) {
  return blockTask(store, task, cause, {
    questionText: `This task failed ${MAX_RETRIES} automatic retries: ${cause}. Retry it, reassign it or cancel it.`,
  });
}

// A question is delivered once. If the answerer's turn ended normally without
// answering (it may be relaying to a person), it is reminded after QUESTION_REMIND_MS,
// and after QUESTION_REMINDERS reminders it goes to the user. Failed deliveries retry
// with the usual gaps. A blocked question it couldn't resolve also goes to the user.
export const QUESTION_REMIND_MS = 4 * 60 * 60_000;
export const QUESTION_REMINDERS = 2;
function endQuestion(store, event, task, cause, counts, completed = false) {
  const question = task.question ? JSON.parse(task.question) : null;
  if (task.state !== "waiting" || !question || question.answerer !== event.owner) {
    store.db.prepare("UPDATE turnless_task_events SET state='cancelled' WHERE id=?").run(event.id);
    return null;
  }
  const receipt = receiptOf(event);
  const attempts = (receipt.attempts ?? 0) + (counts && !completed ? 1 : 0);
  const reminders = (receipt.reminders ?? 0) + (completed ? 1 : 0);
  if (
    !counts ||
    (!question.blocked && attempts <= MAX_RETRIES && reminders <= QUESTION_REMINDERS)
  ) {
    setReceipt(store, event.id, { attempt: receipt.attempt, attempts, reminders });
    store.db.prepare("UPDATE turnless_task_events SET state='queued' WHERE id=?").run(event.id);
    const wait = !counts
      ? null
      : completed
        ? QUESTION_REMIND_MS
        : (RETRY_GAPS_MS[attempts - 1] ?? RETRY_GAPS_MS.at(-1));
    store.db
      .prepare("UPDATE turnless_tasks SET retry_at=? WHERE id=?")
      .run(wait === null ? null : later(store, wait), task.id);
    return { state: "queued", taskId: task.id, retries: attempts };
  }
  store.db.prepare("UPDATE turnless_task_events SET state='cancelled' WHERE id=?").run(event.id);
  // The user answers on the company Board, not in the agent's project.
  const { answererProject: _agentProject, ...rest } = question;
  const escalated = { ...rest, answerer: "human", escalatedFrom: event.owner };
  store.db
    .prepare("UPDATE turnless_tasks SET question=?,retry_at=NULL,updated_at=? WHERE id=?")
    .run(JSON.stringify(escalated), store.now(), task.id);
  history(store, task, "escalated", { cause, from: event.owner });
  return { state: "escalated", taskId: task.id, cause };
}

/** On app start every unfinished delivery is requeued: no turn survives a restart. */
export function recoverDeliveries(store, projectId, { preserveEventIds = [] } = {}) {
  const rows = store.db
    .prepare(`SELECT e.id FROM turnless_task_events e
    JOIN turnless_tasks t ON t.id=e.task_id AND t.version=e.version
    WHERE t.project_id=? AND t.state!='done' AND e.state IN ('started','claimed','unknown')
    ORDER BY e.rowid`)
    .all(projectId);
  return rows
    .filter((row) => !preserveEventIds.includes(row.id))
    .map((row) =>
      endDelivery(store, row.id, {
        cause: "The app restarted during the turn",
        counts: false,
        revivable: true,
      }),
    )
    .filter(Boolean);
}

// A message delivery's `urgent`: 0 waits for an idle turn, 1 may also go into a
// running turn, and 2 is urgent but was refused mid-turn, so it waits for the next
// idle turn.
const URGENT = 1;
const URGENT_REFUSED_MID_TURN = 2;
const dueMessage = "d.state='queued' AND (d.retry_at IS NULL OR d.retry_at<=?)";

/**
 * Whether queued message delivery `d` wakes its idle recipient. Every queued
 * message does, team ones included: fyi messages wait in the digest and never
 * queue a delivery.
 */
export const WAKES_RECIPIENT = "(1)";

/**
 * A queued message may wake an idle owner even when a task event is temporarily
 * ineligible (for example, while that task is in retry backoff). `deliverNext`
 * gets first chance in each loop; once it starts a task, its unsettled message
 * delivery below prevents a second start. Keep message wakeups independent of
 * task-event eligibility so a blocked task cannot starve messages indefinitely.
 */
export function nextMessageDeliveries(store, projectId) {
  return store.db
    .prepare(`SELECT d.recipient AS owner,m.native_thread_id AS threadId
    FROM turnless_message_deliveries d
    LEFT JOIN turnless_task_members m ON m.project_id=d.project_id AND m.actor=d.recipient
    WHERE d.project_id=? AND ${dueMessage}
      AND NOT EXISTS (SELECT 1 FROM turnless_message_deliveries pending
        WHERE pending.project_id=d.project_id AND pending.recipient=d.recipient
        AND pending.state='delivered' AND pending.settled_at IS NULL)
    GROUP BY d.recipient HAVING max(${WAKES_RECIPIENT}) ORDER BY min(d.rowid)`)
    .all(projectId, store.now());
}

/**
 * Recipients with an urgent message waiting, whatever their tasks. The delivery loop
 * sends these into a running turn; idle recipients get them the usual way.
 */
export function urgentMessageRecipients(store, projectId) {
  return store.db
    .prepare(`SELECT d.recipient AS owner,m.native_thread_id AS threadId
    FROM turnless_message_deliveries d
    LEFT JOIN turnless_task_members m ON m.project_id=d.project_id AND m.actor=d.recipient
    WHERE d.project_id=? AND d.urgent=${URGENT} AND ${dueMessage}
      AND NOT EXISTS (SELECT 1 FROM turnless_message_deliveries pending
        WHERE pending.project_id=d.project_id AND pending.recipient=d.recipient
        AND pending.state='delivered' AND pending.settled_at IS NULL)
    GROUP BY d.recipient ORDER BY min(d.rowid)`)
    .all(projectId, store.now());
}

/** A refused mid-turn send waits for the recipient's next idle turn instead of retrying. */
export function demoteUrgentDelivery(store, commandId, cause) {
  store.tx(() => {
    store.db
      .prepare(
        `UPDATE turnless_message_deliveries SET urgent=${URGENT_REFUSED_MID_TURN}
        WHERE command_id=? AND urgent=${URGENT}`,
      )
      .run(commandId);
    failMessageDelivery(store, commandId, { cause, counts: false });
  });
}

const messageRows = `SELECT d.message_id,d.recipient,d.urgent,d.delivery_attempt,
  m.author,m.title,m.metadata,r.body,a.title AS sender_title,
  coalesce(b.native_thread_id,m.author) AS sender_id
  FROM turnless_message_deliveries d JOIN messages m ON m.id=d.message_id
  JOIN revisions r ON r.message_id=m.id AND r.revision=m.revision
  LEFT JOIN recipients a ON a.id=m.author
  LEFT JOIN turnless_task_members b ON b.project_id=d.sender_project_id AND b.actor=m.author`;

function renderBatch(groups, texts, options) {
  if (!groups.length) return "";
  return MESSAGE_WAKE_HEADING + texts.join("\n\n") + messageWakeFooter({
    ...options,
    onlyMeetings: groups.every((group) => group.meeting),
    hasIssue: groups.some((group) => group.rows.some((row) => row.metadata.issue !== undefined)),
  });
}

function packMessages(store, groups, room, options) {
  const included = [];
  const texts = [];
  const completeMeetings = [];
  let firstSize = 0;
  const { measure, shortenFirst } = options;
  for (const group of groups) {
    const wake = renderMessageWake(store, group);
    const size = measure(renderBatch([...included, group], [...texts, wake.text], options));
    if (!included.length) firstSize = size;
    let claimed = group;
    let shown = wake.text;
    if (size > room) {
      if (included.length || !shortenFirst) break;
      let { text, suffix } = wake;
      if (wake.urgentComments?.length) {
        // A cut through the joined wake could omit an urgent comment. Send one
        // on its own and leave the other rows queued for the next delivery.
        const row =
          options.midTurn && group.urgent
            ? group.rows.find((row) => row.urgent === URGENT)
            : wake.urgentComments[0];
        claimed = { ...group, rows: [row], urgent: row.urgent === URGENT };
        ({ text, suffix } = renderMessageWake(store, claimed));
      }
      shown = fitWakeText(text, room, suffix, (value) =>
        measure(renderBatch([claimed], [value], options)),
      );
      if (!shown) break;
    }
    included.push(claimed);
    texts.push(shown);
    if (group.meeting && shown === wake.text) completeMeetings.push(group.meeting);
  }
  return { included, text: renderBatch(included, texts, options), completeMeetings, firstSize };
}

const MISSED_HEADING = "Turnless couldn't deliver these earlier messages after trying again:\n";

function missedNotices(store, projectId, recipient, room, measure) {
  const rows = store.db.prepare(`SELECT n.message_id,m.title,CASE WHEN instr(n.message_id,?)=1
    THEN json_extract(m.metadata,'$.issue') END AS issue
    FROM turnless_missed_wakes n JOIN turnless_message_deliveries d ON d.message_id=n.message_id
    JOIN messages m ON m.id=n.message_id
    WHERE d.project_id=? AND d.recipient=? AND n.command_id IS NULL ORDER BY d.rowid`)
    .all(ISSUE_WAKE_PREFIX, projectId, recipient);
  const ids = [];
  const issues = new Set();
  let text = "";
  for (const row of rows) {
    if (row.issue !== null && issues.has(row.issue)) {
      ids.push(row.message_id);
      continue;
    }
    const next = (text || MISSED_HEADING) + missedWakeLine(row) + "\n";
    if (measure(next) + 1 > room) break;
    text = next;
    ids.push(row.message_id);
    issues.add(row.issue);
  }
  return { ids, text: text && text + "\n" };
}

/** Bind only what this turn will receive. A refusal releases exactly those rows. */
export function beginMessageDelivery(
  store,
  projectId,
  recipient,
  commandId = null,
  {
    room = DELIVERY_INPUT_ROOM,
    measure = (text) => text.length,
    messageOnly = false,
    midTurn = false,
    issuesOnly = false,
  } = {},
) {
  const shortenFirst = commandId === null;
  return store.tx(() => {
    if (room <= 0 || store.db.prepare(`SELECT 1 FROM turnless_message_deliveries
      WHERE project_id=? AND recipient=? AND state='delivered' AND settled_at IS NULL`)
      .get(projectId, recipient)) return null;
    const rows = store.db.prepare(`${messageRows}
      WHERE d.project_id=? AND d.recipient=? AND ${dueMessage}
      ORDER BY d.rowid`).all(projectId, recipient, store.now());
    if (!rows.length && commandId === null) return null;
    const groups = groupMessageWakes(rows);
    const pack = (budget, canShorten = shortenFirst) => {
      const options = { measure, shortenFirst: canShorten, messageOnly, midTurn, issuesOnly };
      const result = packMessages(store, groups, budget, options);
      if (!midTurn || result.included.some((group) => group.urgent)) return result;
      // An urgent message can be behind an idle backlog. Send urgent groups now.
      return packMessages(store, groups.filter((group) => group.urgent), budget, options);
    };
    let batch = pack(room);
    // Leave room for the first wake in full, or a useful prefix when it is
    // already too large to send on its own.
    const noticeRoom = batch.firstSize <= room ? room - batch.firstSize : Math.floor(room / 2);
    let notices = missedNotices(store, projectId, recipient, noticeRoom, measure);
    if (notices.text) {
      const withNotices = pack(
        room - measure(notices.text), shortenFirst && batch.firstSize > room,
      );
      if ((withNotices.included.length || !batch.included.length) &&
          measure(notices.text + withNotices.text) <= room) {
        batch = withNotices;
      } else {
        notices = { ids: [], text: "" };
      }
    }
    const first = batch.included[0]?.rows[0];
    if (!first && (!notices.ids.length || commandId === null)) return null;
    const id = commandId ??
      `turnless-delivery:messages:${first.message_id}:${first.delivery_attempt + 1}:${projectId}`;
    const bind = store.db.prepare(`UPDATE turnless_message_deliveries SET
      state='delivered',delivery_attempt=delivery_attempt+1,command_id=?,started_at=?,
      settled_at=NULL,updated_at=?,retry_at=NULL WHERE message_id=?`);
    const now = store.now();
    for (const group of batch.included)
      for (const row of group.rows) bind.run(id, now, now, row.message_id);
    for (const meeting of batch.completeMeetings) meetingDeliveryContext(store, id, recipient, meeting);
    const bindNotice = store.db.prepare(`UPDATE turnless_missed_wakes
      SET command_id=?,started_at=? WHERE message_id=?`);
    for (const messageId of notices.ids) bindNotice.run(id, now, messageId);
    return { commandId: id, messageId: id, text: notices.text + batch.text };
  });
}

/** Accepted starts stay delivered; keep watching until provider adoption or refusal. */
export function pendingMessageDeliveries(store, projectId) {
  return store.db
    .prepare(`WITH pending AS (
      SELECT project_id,recipient,command_id,started_at FROM turnless_message_deliveries
      WHERE project_id=? AND state='delivered' AND settled_at IS NULL
      UNION ALL
      SELECT d.project_id,d.recipient,n.command_id,n.started_at FROM turnless_missed_wakes n
      JOIN turnless_message_deliveries d ON d.message_id=n.message_id
      WHERE d.project_id=? AND n.command_id IS NOT NULL
    )
    SELECT d.command_id AS commandId,d.recipient AS owner,
      m.native_thread_id AS threadId,min(d.started_at) AS startedAt
    FROM pending d LEFT JOIN turnless_task_members m
      ON m.project_id=d.project_id AND m.actor=d.recipient
    GROUP BY d.command_id,d.recipient`)
    .all(projectId, projectId);
}

export function settleMessageDelivery(store, commandId) {
  return store.tx(() => {
  if (store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='turnless_meeting_delivery_reads'").get()) settleMeetingDelivery(store,commandId);
  store.db.prepare("DELETE FROM turnless_missed_wakes WHERE command_id=?").run(commandId);
  // The recipient's turn now holds these messages, so they are read.
  store.db
    .prepare(`UPDATE message_recipients SET read_revision=max(read_revision,
      (SELECT revision FROM messages WHERE id=message_recipients.message_id))
    WHERE (message_id,recipient_id) IN (SELECT message_id,recipient FROM turnless_message_deliveries
      WHERE command_id=? AND state='delivered' AND settled_at IS NULL)`)
    .run(commandId);
  store.db
    .prepare(`UPDATE turnless_message_deliveries SET settled_at=?,updated_at=?
    WHERE command_id=? AND state='delivered' AND settled_at IS NULL`)
    .run(store.now(), store.now(), commandId);
  });
}

export function failMessageDelivery(store, commandId, { cause, counts = true }) {
  return store.tx(() => {
    if (store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='turnless_meeting_delivery_reads'").get()) store.db.prepare("DELETE FROM turnless_meeting_delivery_reads WHERE command_id=?").run(commandId);
    store.db.prepare(`UPDATE turnless_missed_wakes SET command_id=NULL,started_at=NULL
      WHERE command_id=?`).run(commandId);
    const rows = store.db
      .prepare(`SELECT * FROM turnless_message_deliveries
      WHERE command_id=? AND state='delivered' AND settled_at IS NULL`)
      .all(commandId);
    for (const row of rows) {
      const attempts = row.attempts + Number(counts);
      store.db
        .prepare(`UPDATE turnless_message_deliveries SET state='queued',cause=?,attempts=?,
        command_id=NULL,started_at=NULL,retry_at=?,updated_at=? WHERE message_id=?`)
        .run(
          cause,
          attempts,
          counts ? later(store, RETRY_GAPS_MS[attempts - 1] ?? RETRY_GAPS_MS.at(-1)) : null,
          store.now(),
          row.message_id,
        );
      if (attempts >= MAX_RETRIES) bounceMessage(store, row.message_id, cause);
    }
  });
}

/** `recipientGone`: the recipient's thread is gone or archived, not failing to take it in. */
export function bounceMessage(store, messageId, cause, { recipientGone = false } = {}) {
  return store.tx(() => {
    const row = store.db
      .prepare("SELECT * FROM turnless_message_deliveries WHERE message_id=?")
      .get(messageId);
    if (!row || row.state === "bounced") return;
    store.db
      .prepare(`UPDATE turnless_message_deliveries SET state='bounced',cause=?,settled_at=?,updated_at=?
      WHERE message_id=?`)
      .run(cause, store.now(), store.now(), messageId);
    const m = store.get(messageId);
    const archivedAnnouncement = recipientGone && messageId.startsWith(ANNOUNCEMENT_COPY_PREFIX);
    if (m.author !== "turnless:messages" && !archivedAnnouncement)
      store.db.prepare("INSERT INTO turnless_missed_wakes(message_id) VALUES(?)").run(messageId);
    if (m.author === "turnless:messages" || m.metadata?.meetingLine) return; // Meeting copies never wake their authors on failure.
    // A linked message's sender is on another Board; Turnless relays it there (linkBounces).
    if (m.metadata?.link !== undefined) return;
    // A copy waits for its recipient's next work, so one for a seat archived first
    // is normal; the announcer wrote to everyone and the Board keeps the announcement.
    // A copy that used up its delivery attempts on a live seat is news to them.
    if (archivedAnnouncement) return;
    const recipient = store.db
      .prepare("SELECT title FROM recipients WHERE id=?")
      .get(row.recipient);
    const sender = store.db.prepare("SELECT archived FROM recipients WHERE id=?").get(m.author);
    if (!sender || sender.archived) return;
    store.register([{ id: "turnless:messages", title: "Turnless" }]);
    queueMessage(store, {
      id: `turnless-message-bounce:${messageId}`,
      title: `Message couldn't be delivered: ${m.title}`,
      body: messageBounceBody(m.title, recipient?.title ?? row.recipient, cause),
      author: "turnless:messages",
      recipient: m.author,
      projectId: row.sender_project_id,
      senderProjectId: row.sender_project_id,
    });
  });
}
