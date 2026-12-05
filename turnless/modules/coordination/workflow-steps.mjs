// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Recorded workflow steps and the admission rule shared by work entry and delivery.
import { digest } from "./workflow-values.mjs";
import { actorTitle } from "./actor-title.mjs";

const configured = (db) =>
  db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='turnless_item_events'")
    .get();

// Preserve the published issue-to-merge workflow's provider-specific steps.
const issueToMerge = [
  ["ownerYes", "publish", 1],
  ["ownerYes", "send", 2],
  ["outsideYes", "lead", 2],
  ["ownerYes", "open", 4],
  ["conditions", "requestReviewer", null],
  ["outsideYes", "review", 5],
  ["ownerYes", "merge", null],
];

export const workflowStepKinds = ["work", "ownerYes", "outsideYes", "conditions"];

export function workflowStepDefinition(steps, index) {
  return steps.length === issueToMerge.length &&
    issueToMerge.every(([kind], offset) => steps[offset]?.kind === kind)
    ? { gate: issueToMerge[index - 1][1], noGoesTo: issueToMerge[index - 1][2] }
    : { noGoesTo: null };
}

export function workflowGate({ workflow, index }) {
  const steps = workflow.steps;
  return (
    steps?.[index - 1]?.gate ?? (steps ? workflowStepDefinition(steps, index).gate : undefined)
  );
}

export function workflowGateIndex(workflow, gate) {
  return (
    workflow.steps.findIndex(
      (_, offset) => workflowGate({ workflow, index: offset + 1 }) === gate,
    ) + 1
  );
}

const stateKinds =
  "'step.started','step.handedIn','step.asked','step.yes','step.no','step.mergeResult'";
const stateFromEvent = (event) =>
  event ? { ...JSON.parse(event.data), recordedAt: event.created_at, eventId: event.id } : null;

export function workflowState(db, issue) {
  if (!configured(db)) return null;
  return stateFromEvent(
    db
      .prepare(
        `SELECT id, data, created_at FROM turnless_item_events
    WHERE issue=? AND kind IN (${stateKinds})
    ORDER BY sequence DESC LIMIT 1`,
      )
      .get(issue),
  );
}

const stepEventId = (issue, kind, operation) =>
  `turnless-workflow:${digest([issue, kind, operation])}`;

export function recordStep(store, issue, actor, kind, text, state, operation) {
  const id = stepEventId(issue, kind, operation);
  const at = store.now();
  const { changes } = store.db
    .prepare(
      `INSERT INTO turnless_item_events(id,issue,kind,actor,actor_name,body,data,created_at)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
    )
    .run(id, issue, kind, actor, actorTitle(store, actor), text, JSON.stringify(state), at);
  if (changes)
    store.db.prepare("UPDATE turnless_issues SET updated_at=? WHERE number=?").run(at, issue);
  return changes > 0;
}

export function workflowViews(db, issues) {
  const views = new Map();
  if (!issues.length || !configured(db)) return views;
  const events = db
    .prepare(
      `WITH listed AS (SELECT value AS issue FROM json_each(?))
    SELECT event.* FROM listed
    JOIN turnless_item_events event ON event.sequence=(
      SELECT sequence FROM turnless_item_events
      WHERE issue=listed.issue AND kind IN (${stateKinds})
      ORDER BY sequence DESC LIMIT 1
    )
    UNION ALL
    SELECT event.* FROM listed
    JOIN turnless_item_events event ON event.issue=listed.issue AND event.kind='step.outOfTurn'
    ORDER BY sequence`,
    )
    .all(JSON.stringify(issues));
  for (const event of events) {
    const record = views.get(event.issue) ?? { state: null, warnings: [] };
    if (event.kind === "step.outOfTurn") record.warnings.push(event.body);
    else record.state = stateFromEvent(event);
    views.set(event.issue, record);
  }
  for (const [issue, { state, warnings }] of views) {
    if (state) views.set(issue, workflowView(state, warnings));
    else views.delete(issue);
  }
  return views;
}

function workflowView(state, warnings) {
  const { name, version, steps } = state.workflow;
  const current = steps[state.index - 1];
  const gate = workflowGate(state);
  return {
    workflow: { name, version: String(version) },
    ...(state.publication
      ? { publication: { number: state.publication.number, url: state.publication.url } }
      : {}),
    step: {
      ...current,
      waitsOn: workflowWaitsOn(state),
      ...(state.readinessFailure ? { reason: state.readinessFailure } : {}),
      index: state.index,
      total: steps.length,
      phase: state.phase,
      backCount: state.backCount ?? 0,
      ...(gate === "merge" && state.pull && state.head
        ? {
            merge: {
              revision: state.mergeGrant?.head ?? state.head,
              number: state.pull.number,
              status: state.externalMerge
                ? "unavailable"
                : state.mergeResult?.merged
                  ? "merged"
                  : state.mergeResult
                    ? "refused"
                    : state.mergeGrant
                      ? "working"
                      : "waiting",
              ...(state.mergeResult?.reason ? { reason: state.mergeResult.reason } : {}),
            },
          }
        : {}),
    },
    steps: steps.map((step, offset) => ({
      ...step,
      ...(offset + 1 === state.index ? { waitsOn: workflowWaitsOn(state) } : {}),
      index: offset + 1,
      passed: state.passes?.[offset + 1]?.how ?? null,
    })),
    workflowWarnings: warnings,
  };
}

export function workflowBrief(db, issue) {
  const state = workflowState(db, issue);
  const step = state?.workflow.steps[state.index - 1];
  if (!step) return "";
  return `Step ${state.index} of ${state.workflow.steps.length}: ${step.name}. Moves when: ${step.movesWhen}.${
    step.noGoesTo ? ` A no goes to step ${step.noGoesTo}.` : ""
  }`;
}

function workflowWaitsOn(state) {
  const gate = workflowGate(state);
  if (gate === "requestReviewer" && state.readinessFailure) return "the item owner";
  if ((gate === "open" && state.approval) || (gate === "requestReviewer" && state.readiness))
    return state.workflow.github.login;
  return state.workflow.steps[state.index - 1].waitsOn;
}

export function workflowHold(db, issue, actor, ref) {
  const state = workflowState(db, issue);
  if (!state || state.phase === "complete") return null;
  if (
    state.authorization?.some(
      (grant) =>
        grant.actor === actor &&
        grant.ref === ref &&
        grant.step === state.index &&
        grant.phase === state.phase &&
        grant.round === state.round,
    )
  )
    return null;
  if (state.phase === "working" && !state.restricted) return null;
  const wait = workflowWaitsOn(state);
  const waitsOn = wait === "you" ? "the company owner" : wait;
  const { title } = db.prepare("SELECT title FROM turnless_issues WHERE number=?").get(issue);
  return {
    issue,
    step: state.index,
    recordedAt: state.recordedAt,
    eventId: state.eventId,
    message: `${title} waits at step ${state.index} on ${waitsOn}.`,
    status: `held at step ${state.index}: waits on ${waitsOn}`,
  };
}

export function workflowRepairTask(db, issue, actor, turnId) {
  if (!turnId) return null;
  const state = workflowState(db, issue);
  const grant = state?.authorization?.find(
    (entry) =>
      entry.actor === actor &&
      entry.purpose === "repair" &&
      entry.step === state.index &&
      entry.phase === state.phase &&
      entry.round === state.round &&
      db
        .prepare(
          "SELECT 1 FROM turnless_tasks WHERE id=? AND owner=? AND turn_id=? AND state='working'",
        )
        .get(entry.ref, actor, turnId),
  );
  return grant?.ref ?? null;
}

export function linkedWorkflowHold(db, kind, ref, actor) {
  if (!configured(db)) return null;
  const link = db
    .prepare("SELECT issue FROM turnless_issue_work WHERE kind=? AND ref=?")
    .get(kind, ref);
  if (!link) return null;
  const hold = workflowHold(db, link.issue, actor, ref);
  if (!hold || kind !== "run") return hold;
  const repairFrom = workflowRunRepairFrom(db, link.issue, actor, ref);
  return repairFrom ? workflowHold(db, link.issue, actor, repairFrom) : hold;
}

export function workflowRunRepairFrom(db, issue, actor, ref) {
  if (!configured(db)) return null;
  const event = db
    .prepare("SELECT actor, data FROM turnless_item_events WHERE id=?")
    .get(stepEventId(issue, "step.workAuthorized", ref));
  return event?.actor === actor ? JSON.parse(event.data).repairFrom : null;
}

export function reportWorkflowHold(store, hold, actor, ref) {
  recordStep(store, hold.issue, actor, "step.refused", hold.status, {}, `${ref}:${hold.eventId}`);
}

export function heldWorkflowTasks(store, projectId) {
  const db = store.db;
  if (!configured(db)) return [];
  const tasks = db
    .prepare(
      `SELECT task.id, task.owner, member.native_thread_id AS threadId
      FROM turnless_issue_work work
      JOIN turnless_tasks task ON task.id=work.ref AND work.kind='task'
      JOIN turnless_task_members member ON member.actor=task.owner AND member.project_id=task.project_id
      JOIN turnless_task_events event ON event.task_id=task.id AND event.version=task.version
      WHERE task.project_id=? AND event.state='queued' AND event.reason!='question'`,
    )
    .all(projectId);
  return tasks.flatMap(({ id, owner, threadId }) => {
    const hold = linkedWorkflowHold(db, "task", id, owner);
    if (!hold) return [];
    reportWorkflowHold(store, hold, owner, id);
    return [{ threadId, status: hold.status }];
  });
}

export function activeWorkflowIssues(db) {
  if (!configured(db)) return [];
  const issues = db
    .prepare(
      `SELECT DISTINCT event.issue, issue.project_id FROM turnless_item_events event
      JOIN turnless_issues issue ON issue.number=event.issue
      WHERE event.kind='step.started'`,
    )
    .all();
  return issues.flatMap(({ issue, project_id }) => {
    const state = workflowState(db, issue);
    return state && state.phase !== "complete" ? [{ issue, projectId: project_id, state }] : [];
  });
}
