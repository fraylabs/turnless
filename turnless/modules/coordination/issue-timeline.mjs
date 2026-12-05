// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// An item's linked work and its self-writing timeline, composed at read time
// from what the Board already records: the issue and its events, item updates,
// and the tasks, To-dos and agent runs linked to it. Nothing here writes, so the
// read-only human views can use it on any Board, old or new.
import { linkedWorkflowHold } from "./workflow-steps.mjs";
import { actorTitle } from "./actor-title.mjs";
import {
  agentRunHold,
  doneText,
  recordedRunResult,
  stageLabel,
  verdictEventText,
} from "./ephemeral-workers.mjs";
import { runReceipts } from "./step-receipts.mjs";
import { tokenPartsView } from "./run-tokens.mjs";

const exists = (store, table) =>
  Boolean(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table));

const jsonList = (json) => {
  try {
    const value = JSON.parse(json);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
};

const LINE = 240;
/** The first line of a text, shortened for a timeline. */
export function shortLine(value) {
  if (typeof value !== "string") return "";
  const first = value.trim().split("\n")[0].trim();
  return first.length > LINE ? `${first.slice(0, LINE - 1)}…` : first;
}

const messageBody = (store, id) =>
  store.db
    .prepare(
      "SELECT r.body FROM messages m JOIN revisions r ON r.message_id=m.id AND r.revision=m.revision WHERE m.id=?",
    )
    .get(id)?.body;

const parse = (json) => {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
};

// Answers are usually text; anything else is shown as JSON so reads never fail.
const answerText = (answer) =>
  answer === undefined || answer === null
    ? null
    : typeof answer === "string"
      ? answer
      : JSON.stringify(answer);

// The run's result message without its "Agent run <skill> finished: " lead.
const runText = (body, skill) => {
  if (typeof body !== "string") return undefined;
  for (const end of ["finished", "stopped"]) {
    const lead = `Agent run ${skill} ${end}: `;
    if (body.startsWith(lead)) return body.slice(lead.length);
  }
  return body;
};

const parsedJson = (text) => {
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

// A run that stays with its work: its budget and turns, what it waits on, its own
// hand-back (output and evidence), and its lines along the way.
const stayingRunRecord = (store, run, done) => {
  const waiting = run.ended_at === null ? parsedJson(run.waiting) : null;
  // Its place in a making skill's chain, a review's verdict, and the step started after it.
  const chain = parsedJson(run.chain);
  const verdict = parsedJson(run.verdict);
  const next = parsedJson(run.next);
  const stage = stageLabel(chain);
  return {
    ...(stage ? { stage, list: { skill: chain.staged.skill, version: chain.staged.version } } : {}),
    ...(chain
      ? {
          role: chain.role,
          ...(chain.role === "make" ? { round: chain.round ?? 0, reviewSkill: chain.review } : {}),
          ...(chain.role === "review" ? { reviews: chain.maker } : {}),
        }
      : {}),
    ...(verdict
      ? {
          verdict: verdict.verdict,
          reasons: verdict.reasons ?? [],
          review: verdict.review,
        }
      : {}),
    ...(next ? { next } : {}),
    stays: true,
    turns: run.turns ?? 0,
    ...(run.budget ? { budget: parsedJson(run.budget) } : {}),
    ...(waiting
      ? { waitingOn: waiting.kind === "job" ? { job: waiting.job } : { question: waiting.question } }
      : {}),
    ...(typeof done?.output === "string"
      ? { output: done.output, evidence: done.evidence ?? [] }
      : {}),
    events: exists(store, "turnless_agent_run_events")
      ? store.db
          .prepare("SELECT kind, text, at FROM turnless_agent_run_events WHERE run_id=? ORDER BY sequence")
          .all(run.run_id)
          .map((event) => {
            if (event.kind !== "verdict" || !verdict || !Array.isArray(done?.evidence))
              return event;
            const summary = verdictEventText(verdict);
            // Old events were capped at storage time. Match the stored prefix
            // of the legacy text so a delimiter inside a reason stays intact.
            return event.text.length > summary.length &&
              `${summary}; evidence: ${done.evidence.join("; ")}`.startsWith(event.text)
              ? { ...event, text: summary }
              : event;
          })
      : [],
  };
};

// The result message may also carry a follow-up or a stop reason. Strip only
// the copy of the recorded hand-back, keeping its other details.
function resultWithoutHandBack(result, done) {
  if (!result || !done || typeof done.output !== "string") return result;
  const full = doneText(done);
  if (!result.startsWith(full)) return result;
  const details = doneText(
    { ...done, output: "", evidence: [], verdict: undefined },
    { showEmptyGuesses: false },
  ).trim();
  return `${details}${result.slice(full.length)}`.trim() || null;
}

/** Work linked to the item, oldest first. Empty on a Board without links. */
export function itemWork(store, number) {
  if (!exists(store, "turnless_issue_work")) return [];
  const tasks = exists(store, "turnless_tasks");
  const runs = exists(store, "turnless_agent_runs");
  const receipts = exists(store, "turnless_step_receipts");
  return store.db
    .prepare("SELECT * FROM turnless_issue_work WHERE issue=? ORDER BY linked_at,rowid")
    .all(number)
    .map((link) => {
      const base = {
        kind: link.kind,
        ref: link.ref,
        via: link.via,
        linkedBy: link.actor,
        linkedByName: actorTitle(store, link.actor),
        linkedAt: link.linked_at,
      };
      if ((link.kind === "task" || link.kind === "todo") && tasks) {
        const task = store.db
          .prepare(
            `SELECT t.*,m.title,m.created_at FROM turnless_tasks t
            LEFT JOIN messages m ON m.id=t.id WHERE t.id=?`,
          )
          .get(link.ref);
        if (!task) return { ...base, title: link.ref, state: "unknown" };
        const cancelled = task.state === "done" && /^Cancelled:/.test(task.result ?? "");
        const answer =
          link.kind === "todo"
            ? store.db
                .prepare(
                  "SELECT payload,created_at FROM history WHERE message_id=? AND kind='task-answer' ORDER BY created_at LIMIT 1",
                )
                .get(task.id)
            : undefined;
        const hold =
          task.state === "queued" && link.kind === "task"
            ? linkedWorkflowHold(store.db, "task", task.id, task.owner)
            : null;
        return {
          ...base,
          title: task.title ?? task.id,
          owner: task.owner,
          ownerName: actorTitle(store, task.owner),
          state: cancelled ? "cancelled" : task.state,
          ...(hold ? { hold: hold.status } : {}),
          result: task.state === "done" ? (task.result ?? null) : null,
          createdAt: task.created_at ?? link.linked_at,
          updatedAt: task.updated_at,
          ...(answer
            ? { answer: answerText(parse(answer.payload)?.answer), answeredAt: answer.created_at }
            : {}),
        };
      }
      if (link.kind === "run" && runs) {
        const run = store.db.prepare("SELECT * FROM turnless_agent_runs WHERE run_id=?").get(link.ref);
        if (!run) return { ...base, title: link.ref, state: "unknown" };
        const ended = run.ended_at !== null;
        const done = run.stays === 1 ? parsedJson(run.done) : null;
        const result = ended
          ? (recordedRunResult(run.done) ??
            runText(messageBody(store, `agent-run-result:${run.run_id}`), run.skill_name) ??
            (run.end_reason === "finished" ? null : (run.end_reason ?? null)))
          : null;
        const hold = ended ? null : linkedWorkflowHold(store.db, "run", run.run_id, run.owner);
        const held = agentRunHold(store, run);
        return {
          ...base,
          title: `Agent run ${run.skill_name}`,
          owner: run.owner,
          ownerName: actorTitle(store, run.owner),
          state: !ended ? "running" : run.end_reason === "finished" ? "finished" : "stopped",
          ...(hold ? { hold: hold.status } : {}),
          // Its turn held on provider capacity: which account, and when it comes back.
          ...(held === null ? {} : { held }),
          result: resultWithoutHandBack(result, done),
          createdAt: run.started_at,
          updatedAt: run.ended_at ?? run.started_at,
          // What the run was handed and did, when the Board kept it.
          ...(run.skill_version != null ? { skillVersion: run.skill_version } : {}),
          ...(run.model ? { model: run.model } : {}),
          ...(run.tokens != null ? { tokens: run.tokens } : {}),
          ...(run.tokens_note ? { tokensNote: run.tokens_note } : {}),
          ...(run.tokens != null || run.token_parts ? tokenPartsView(run) : {}),
          ...(run.guesses ? { guesses: jsonList(run.guesses) } : {}),
          ...(run.made ? { made: jsonList(run.made) } : {}),
          ...(receipts ? { receipts: runReceipts(store, run.run_id) } : {}),
          ...(run.stays === 1 ? stayingRunRecord(store, run, done) : {}),
        };
      }
      return { ...base, title: link.ref, state: "unknown" };
    });
}

const OPEN_STATES = ["queued", "working", "waiting", "running"];

/** True while a piece of linked work is still open. */
export const workOpen = (work) => OPEN_STATES.includes(work.state);

/** Count open links for a list without reading task or run records. */
export function itemWorkCounts(store, numbers) {
  if (!numbers.length || !exists(store, "turnless_issue_work")) return new Map();
  const tasks = exists(store, "turnless_tasks");
  const runs = exists(store, "turnless_agent_runs");
  const openTask = tasks ? `t.state IN (${OPEN_STATES.map(() => "?").join(",")})` : "0";
  const openRun = runs ? "r.run_id IS NOT NULL AND r.ended_at IS NULL" : "0";
  const rows = store.db.prepare(`
    SELECT w.issue,
      SUM(CASE WHEN ${openTask} OR ${openRun} THEN 1 ELSE 0 END) AS openWork,
      MAX(CASE WHEN ${tasks ? "w.kind='todo' AND t.state='waiting'" : "0"} THEN 1 ELSE 0 END) AS waitingTodo
    FROM json_each(?) selected
    JOIN turnless_issue_work w ON w.issue=selected.value
    ${tasks ? "LEFT JOIN turnless_tasks t ON w.kind IN ('task','todo') AND t.id=w.ref" : ""}
    ${runs ? "LEFT JOIN turnless_agent_runs r ON w.kind='run' AND r.run_id=w.ref" : ""}
    GROUP BY w.issue
  `).all(...(tasks ? OPEN_STATES : []), JSON.stringify(numbers));
  return new Map(rows.map(({ issue, openWork, waitingTodo }) => [issue, { openWork, waitingTodo }]));
}

/**
 * The item's story, oldest first: opened, assigned/ranked, updates, each
 * linked task/To-do/run started and ended with its result line, comments,
 * closed with its proof. Comment and close lines are shortened; the full
 * text stays in `events`.
 */
export function itemTimeline(store, issue, events, itemEvents, work) {
  const out = [];
  const add = (entry) => out.push({ ...entry, order: out.length });
  add({
    at: issue.opened_at,
    kind: "opened",
    actor: issue.opener,
    actorName: actorTitle(store, issue.opener, { storedName: issue.opener_name }),
    text: `opened #${issue.number}: ${shortLine(issue.opened_title ?? issue.title)}`,
  });
  for (const e of events) {
    const base = { at: e.created_at, actor: e.actor, actorName: e.actor_name, ref: e.id };
    if (e.kind === "comment") add({ ...base, kind: "comment", text: `commented: ${shortLine(e.body)}` });
    else if (e.kind === "assign") add({ ...base, kind: "assigned", text: shortLine(e.body) });
    else if (e.kind === "close")
      add({
        ...base,
        kind: "closed",
        text: e.data?.duplicateOf
          ? `closed as a duplicate of #${e.data.duplicateOf}: ${shortLine(e.body)}`
          : `closed with proof: ${shortLine(e.body)}`,
      });
    else if (e.kind === "reopen")
      add({ ...base, kind: "reopened", text: e.body ? `reopened: ${shortLine(e.body)}` : "reopened" });
    else if (e.kind === "duplicate") add({ ...base, kind: "duplicate", text: shortLine(e.body) });
  }
  for (const e of itemEvents)
    add({
      at: e.created_at,
      kind: e.kind === "update" ? "updated" : e.kind,
      actor: e.actor,
      actorName: actorTitle(store, e.actor, { storedName: e.actor_name }),
      ref: e.id,
      text: shortLine(e.body),
    });
  for (const w of work) {
    const who = w.ownerName ? ` for ${w.ownerName}` : "";
    const ref = w.ref;
    const at = w.createdAt ?? w.linkedAt;
    if (w.kind === "task") {
      add({ at, kind: "task", actor: w.linkedBy, actorName: w.linkedByName, ref, text: `created a task${who}: ${shortLine(w.title)}` });
      if (w.state === "done" || w.state === "cancelled") {
        const cancelled = w.state === "cancelled";
        const result = shortLine(cancelled ? (w.result ?? "").replace(/^Cancelled:\s*/, "") : w.result);
        // A cancel may come from anyone, so it names no actor.
        add({
          at: w.updatedAt,
          kind: cancelled ? "task-cancelled" : "task-done",
          actor: cancelled ? null : (w.owner ?? null),
          actorName: cancelled ? null : (w.ownerName ?? null),
          ref,
          text: `${cancelled ? "Task cancelled" : "finished the task"}: ${shortLine(w.title)}${result ? ` — ${result}` : ""}`,
        });
      }
    } else if (w.kind === "todo") {
      add({ at, kind: "todo", actor: w.linkedBy, actorName: w.linkedByName, ref, text: `asked ${actorTitle(store, "human:desktop")}: ${shortLine(w.title)}` });
      if (w.answeredAt)
        add({
          at: w.answeredAt,
          kind: "todo-answered",
          actor: "human:desktop",
          actorName: actorTitle(store, "human:desktop"),
          ref,
          text: `answered: ${shortLine(w.answer ?? "")}`,
        });
      else if (w.state === "done" || w.state === "cancelled")
        add({ at: w.updatedAt, kind: "todo-closed", actor: null, actorName: null, ref, text: `To-do closed: ${shortLine(w.title)}` });
    } else if (w.kind === "run") {
      const version = w.skillVersion != null ? `@${w.skillVersion}` : "";
      add({ at, kind: "run", actor: w.linkedBy, actorName: w.linkedByName, ref, text: `started ${shortLine(w.title)}${version}${w.role === "review" || w.role === "release" ? ` (${w.role})` : ""}` });
      // A staying run's waits, questions, answers and restarts along the way.
      for (const e of w.events ?? [])
        if (e.kind !== "started")
          add({
            at: e.at,
            kind: `run-${e.kind}`,
            actor: null,
            actorName: null,
            ref,
            text: `${shortLine(w.title)} ${shortLine(e.text)}`,
            // The verdict's evidence is in the linked run.
            ...(e.kind === "verdict" && w.verdict
              ? { verdict: w.verdict, reasons: w.reasons ?? [], review: w.review }
              : {}),
          });
      if (w.state === "finished" || w.state === "stopped")
        add({
          at: w.updatedAt,
          kind: w.state === "finished" ? "run-finished" : "run-stopped",
          actor: null,
          actorName: null,
          ref,
          text: `${shortLine(w.title)} ${w.state}${w.result && (w.state === "stopped" || w.output === undefined) ? `: ${shortLine(w.result)}` : ""}`,
        });
    }
  }
  return [...out]
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.order - b.order))
    .map(({ order: _order, ...entry }) => entry);
}
