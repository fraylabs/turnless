// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Local transitions for the issue-to-merge workflow. Provider calls run between
// short Board transactions so a lost reply leaves a durable operation to reconcile.
import { digest, requireText } from "./workflow-values.mjs";
import {
  cancelWorkflowQuestion,
  createWorkflowQuestion,
  draftDigest,
  draftFor,
  installWorkflowSchema,
  workflowQuestion,
} from "./workflow-drafts.mjs";
import { wakeWorkflowOwner } from "./issues.mjs";
import { assignTask } from "./tasks.mjs";
import { recordStep, workflowGate, workflowGateIndex, workflowState } from "./workflow-steps.mjs";

export const WORKFLOW_GITHUB_GRACE_MS = 60_000;

// GitHub may date an act up to 60 seconds before this Mac's start time, because their clocks differ.
const WORKFLOW_CLOCK_DIFFERENCE_MS = 60_000;

export const workflowOperationIncludes = (startedAt, at) =>
  Date.parse(at) >= Date.parse(startedAt) - WORKFLOW_CLOCK_DIFFERENCE_MS;

export const isWorkflowRequest = (request, login, startedAt, receipts) =>
  request.actorLogin === login &&
  !receipts.has(request.id) &&
  workflowOperationIncludes(startedAt, request.at);

const transition = (store, issue, actor, kind, message, state, key) =>
  recordStep(store, issue, actor, kind, message, state, key);

function next(state, how, at) {
  const passes = { ...state.passes, [state.index]: { how, at } };
  const complete = state.index === state.workflow.steps.length;
  const index = complete ? state.index : state.index + 1;
  return {
    ...state,
    passes,
    index,
    phase: complete ? "complete" : phaseForStep(state.workflow, index),
    authorization: [],
    restricted: false,
    question: null,
    readFailure: false,
    readinessFailure: null,
    confirmedReadiness: null,
  };
}

function phaseForStep(workflow, index) {
  return workflow.steps[index - 1].kind === "work" || workflowGate({ workflow, index }) === "open"
    ? "working"
    : "waiting";
}

function enterStep(store, principal, issue, state, extra = {}) {
  const step = state.workflow.steps[state.index - 1];
  if (state.phase === "complete" || step.kind !== "ownerYes" || workflowGate(state)) return state;
  return askStep(
    store,
    issueOwnerPrincipal(issue, principal),
    issue,
    state,
    `Approve ${step.name}?`,
    step.movesWhen,
    ["Ok", "Send back"],
    extra,
  );
}

function askStep(store, principal, issue, state, title, ask, choices, extra = {}) {
  const id = `workflow-step:${issue.number}:${state.index}:${digest([state.recordedAt, ask, extra])}`;
  if (state.question && state.question !== id && state.question !== extra.after)
    cancelWorkflowQuestion(store, state.question);
  if (!store.db.prepare("SELECT 1 FROM turnless_workflow_questions WHERE task_id=?").get(id))
    createWorkflowQuestion(store, principal, {
      id,
      title,
      ask,
      kind: "step",
      data: { issue: issue.number, index: state.index, choices, ...extra },
    });
  return { ...state, phase: "waiting", question: id };
}

function trackedIssue(store, ref) {
  const number = String(ref ?? "")
    .trim()
    .replace(/^#/, "");
  const issue = store.db
    .prepare("SELECT * FROM turnless_issues WHERE CAST(number AS TEXT)=? OR id=?")
    .get(number, number);
  if (!issue) throw Error("Issue not found");
  const state = workflowState(store.db, issue.number);
  if (!state) throw Error("This issue has no workflow");
  return { issue, state };
}

function requireOwner(principal, issue) {
  if (principal.actor !== issue.owner) throw Error("Only the item owner can hand in this step");
}

function issueOwnerPrincipal(issue, principal) {
  return {
    ...principal,
    kind: "seat",
    actor: issue.owner,
    projectId: issue.owner_project,
    attachedProjectIds: [issue.owner_project],
  };
}

function assignStepWork(store, principal, issue, state, actor, task) {
  const owner = issueOwnerPrincipal(issue, principal);
  const { id } = assignTask(
    store,
    { ...owner, memberIds: [actor] },
    {
      ...task,
      key: task.id,
      owner: actor,
    },
  );
  store.db
    .prepare("INSERT INTO turnless_issue_work VALUES(?,'task',?,?,'explicit',?)")
    .run(issue.number, id, principal.actor, store.now());
  return { actor, ref: id, step: state.index, phase: state.phase, round: state.round };
}

function requestReviewWork(store, principal, issue, state) {
  const grant = assignStepWork(store, principal, issue, state, state.workflow.github.actor, {
    id: `workflow-review:${issue.number}:${state.eventId}`,
    title: "Request the named reviewer",
    body: `Use pr.requestReviewer on issue #${issue.number} for revision ${state.head}.`,
    summary: "Request the named reviewer.",
  });
  return {
    ...state,
    readiness: { head: state.head, round: state.round },
    readinessFailure: null,
    authorization: [...state.authorization, grant],
  };
}

const safeLink = (value) => {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw Error("Source requires an HTTPS link");
  }
  if (url.protocol !== "https:" || url.username || url.password)
    throw Error("Source requires an HTTPS link");
  return url.href;
};

export function executeWorkflowStepCommand(store, principal, input) {
  installWorkflowSchema(store);
  return store.tx(() => {
    const { issue, state } = trackedIssue(store, input.issue);
    const id = digest([issue.number, principal.actor, input.key]);
    if (input.command === "step.handIn" && principal.actor === issue.owner) {
      const prior = store.db
        .prepare(
          "SELECT 1 FROM turnless_item_events WHERE issue=? AND kind='step.handedIn' AND json_extract(data,'$.handInKey')=?",
        )
        .get(issue.number, id);
      if (prior) return { issue: issue.number, step: state.index };
    }
    if (state.phase === "complete") throw Error("The workflow is complete");
    const gate = workflowGate(state);
    const step = state.workflow.steps[state.index - 1];
    if (input.command === "step.source") {
      const source = safeLink(input.url);
      if ((gate === "requestReviewer" || gate === "review") && state.readFailure) {
        requireOwner(principal, issue);
        if (!state.pull || !state.head || (gate === "review" && !state.request))
          throw Error("Link evidence for the current pull request and review round");
        const fact =
          gate === "requestReviewer"
            ? "The checks passed and there are no open review-bot comments on this revision."
            : `${state.workflow.github.reviewer} approved this revision in this review round.`;
        const updated = askStep(
          store,
          principal,
          issue,
          state,
          fact,
          `PR #${state.pull.number} · revision ${state.head}\n\n${source}`,
          ["Confirm", "Not yet"],
          {
            fallback: true,
            source,
            pr: state.pull.number,
            head: state.head,
            round: state.round,
          },
        );
        transition(
          store,
          issue.number,
          principal.actor,
          "step.asked",
          "Linked evidence for the company owner",
          updated,
          updated.question,
        );
        return { issue: issue.number, step: state.index };
      }
      if (gate !== "lead" && (gate || !["outsideYes", "conditions"].includes(step.kind)))
        throw Error("This step does not accept external evidence");
      const title = gate === "lead" ? "Did the tech lead say yes?" : `Confirm ${step.name}?`;
      const updated = askStep(
        store,
        issueOwnerPrincipal(issue, principal),
        issue,
        state,
        title,
        source,
        ["Confirm", "Send back"],
        { source },
      );
      transition(
        store,
        issue.number,
        principal.actor,
        "step.asked",
        gate === "lead" ? "Attached the tech lead’s response" : "Attached evidence for this step",
        updated,
        updated.question,
      );
      return { issue: issue.number, step: state.index };
    }

    requireOwner(principal, issue);
    if (state.phase !== "working" && gate !== "open" && gate !== "send")
      throw Error(`This item waits at step ${state.index}`);
    if (step.kind === "work") {
      const proof = requireText(input.proof, "Step hand-in", 4000);
      const updated = enterStep(store, principal, issue, next(state, "work", store.now()));
      transition(
        store,
        issue.number,
        principal.actor,
        "step.handedIn",
        proof,
        { ...updated, handInKey: id },
        id,
      );
    } else if (!gate && step.kind === "ownerYes" && !state.question) {
      const proof = requireText(input.proof, "Step hand-in", 4000);
      const updated = askStep(
        store,
        principal,
        issue,
        state,
        `Approve ${step.name}?`,
        `${step.movesWhen}\n\n${proof}`,
        ["Ok", "Send back"],
        { handInKey: id },
      );
      transition(
        store,
        issue.number,
        principal.actor,
        "step.handedIn",
        proof,
        { ...updated, handInKey: id },
        id,
      );
    } else if (gate === "send" && !state.question) {
      const ask = requireText(input.proof, "Message for the tech lead", 4000);
      const updated = askStep(
        store,
        principal,
        issue,
        state,
        "Send this to the tech lead",
        `${ask}\n\n${state.publication.url}`,
        ["Sent", "Send back"],
      );
      transition(
        store,
        issue.number,
        principal.actor,
        "step.asked",
        "Prepared the message for the tech lead",
        updated,
        updated.question,
      );
    } else if (gate === "open") {
      const unfinished = store.db
        .prepare(
          "SELECT 1 FROM turnless_workflow_operations WHERE issue=? AND action='open' AND receipt IS NULL",
        )
        .get(issue.number);
      if (unfinished)
        throw Error(
          "The approved pull request is still awaiting its GitHub receipt. The named GitHub seat runs pr.open again to finish it.",
        );

      const marker = `<!-- turnless-pr:${digest([issue.number, input.key])} -->`;
      const candidate = {
        marker,
        title: requireText(input.proof?.title, "Pull request title", 200),
        body: `${requireText(input.proof?.body, "Pull request description", 16000)}\n\n${marker}`,
        head: requireText(input.proof?.head, "Pull request revision", 40).toLowerCase(),
      };
      if (!/^[a-f0-9]{40}$/.test(candidate.head)) throw Error("Use the full GitHub revision");
      const updated = askStep(
        store,
        principal,
        issue,
        state,
        "Ok this PR?",
        `Open in ${state.repository.slug} from ${state.headRepository.slug}:${state.headRef} at ${candidate.head}\n\n${candidate.title}\n\n${candidate.body}`,
        ["Ok", "Send back"],
        { candidate },
      );
      transition(
        store,
        issue.number,
        principal.actor,
        "step.handedIn",
        "Handed in the checked pull request draft",
        { ...updated, candidate, approval: null, authorization: [] },
        updated.question,
      );
    } else if (gate === "merge" && state.mergeResult) {
      const proof = requireText(input.proof, "Merge result hand-in", 4000);
      const updated = state.mergeResult.merged
        ? next(state, "read", store.now())
        : state.externalMerge || state.mergeResult.unverified
          ? { ...state, phase: "waiting", authorization: [], restricted: false }
          : { ...restartReview(state), mergeResult: null };
      transition(store, issue.number, principal.actor, "step.handedIn", proof, updated, input.key);
    } else throw Error("This step has no open hand-in");
    return { issue: issue.number, step: state.index };
  });
}

function askMerge(store, principal, issue, state, how) {
  const pull = state.pull;
  const approval = how === "read" ? "Read from GitHub" : "Confirmed by you";
  const ask = `PR #${pull.number} · approved revision ${state.head}\n\n${approval} · ${state.workflow.github.reviewer} approved.\n${state.workflow.github.login} merges this revision.`;
  return askStep(
    store,
    issueOwnerPrincipal(issue, principal),
    issue,
    next({ ...state, question: null }, how, store.now()),
    `Merge ${issue.title}?`,
    ask,
    ["Merge", "Not yet"],
    { pr: pull.number, head: state.head, round: state.round, ask },
  );
}

export function workflowFallbackContext(store, task, answer) {
  if (answer !== "Confirm") return null;
  const question = workflowQuestion(store.db, task);
  if (!question?.fallback) return null;
  const { issue, state } = trackedIssue(store, question.issue);
  if (state.question !== task) throw Error("The workflow changed; use the current approval card");
  return { issue: issue.number, state };
}

export function answerStepQuestion(
  store,
  principal,
  questionId,
  question,
  answer,
  verifiedFallback,
) {
  const { issue, state } = trackedIssue(store, question.issue);
  if (state.index !== question.index || state.question !== questionId || state.phase !== "waiting")
    throw Error("The workflow changed; use the current approval card");
  const at = store.now();
  let updated;
  const gate = workflowGate(state);
  const step = state.workflow.steps[state.index - 1];
  if (
    (gate === "send" && answer === "Sent") ||
    (!gate && step.kind === "ownerYes" && answer === "Ok")
  )
    updated = next(state, "owner", at);
  else if ((gate === "lead" || !gate) && answer === "Confirm")
    updated = next(state, "confirmed", at);
  else if (question.fallback) {
    if (answer === "Not yet") updated = { ...state, question: null };
    else {
      if (
        verifiedFallback !== state.eventId ||
        !state.readFailure ||
        state.pull?.number !== question.pr ||
        state.head !== question.head ||
        state.round !== question.round
      )
        throw Error("The verification changed. Refresh the workflow before confirming.");
      if (gate === "requestReviewer")
        updated = requestReviewWork(store, principal, issue, {
          ...state,
          question: null,
          confirmedReadiness: { head: state.head, round: state.round, source: question.source },
        });
      else updated = askMerge(store, principal, issue, state, "confirmed");
    }
  } else if (gate === "open" && answer === "Ok") {
    const grant = assignStepWork(store, principal, issue, state, state.workflow.github.actor, {
      id: `workflow-open:${questionId}`,
      title: "Open the approved pull request",
      body: `Use pr.open on issue #${issue.number} for revision ${state.candidate.head}.`,
      summary: "Open the approved pull request.",
    });
    updated = {
      ...state,
      approval: digest(state.candidate),
      question: null,
      authorization: [grant],
    };
  } else if (gate === "merge" && answer === "Merge") {
    if (
      state.externalMerge ||
      state.head !== question.head ||
      state.round !== question.round ||
      state.pull?.number !== question.pr
    )
      throw Error("The approved pull request changed");
    const github = state.workflow.github;
    const working = { ...state, phase: "working", restricted: true, question: null };
    const grant = assignStepWork(store, principal, issue, working, github.actor, {
      id: `workflow-merge:${questionId}`,
      title: "Merge the approved revision",
      body: `Merge PR #${question.pr} at ${question.head} with pr.merge on issue #${issue.number}.`,
      summary: "Merge the approved revision.",
    });
    updated = {
      ...working,
      authorization: [grant],
      mergeGrant: {
        head: question.head,
        pr: question.pr,
        round: question.round,
        at,
        id: questionId,
      },
    };
  } else if (gate === "merge" && answer === "Not yet") {
    updated = askStep(
      store,
      issueOwnerPrincipal(issue, principal),
      issue,
      state,
      `Merge ${issue.title}?`,
      question.ask,
      question.choices,
      {
        pr: question.pr,
        head: question.head,
        round: question.round,
        ask: question.ask,
        after: questionId,
      },
    );
  } else if (answer === "Send back") {
    // Returning between arbitrary steps and carrying return words are later pieces.
    updated = {
      ...state,
      question: null,
      phase:
        !gate && step.kind === "ownerYes" ? "working" : phaseForStep(state.workflow, state.index),
    };
  } else throw Error("This answer is unavailable for the current workflow step");
  transition(
    store,
    issue.number,
    principal.actor,
    answer === "Send back" ? "step.no" : "step.yes",
    `Step ${state.index}: ${answer}`,
    answer === "Send back"
      ? updated
      : enterStep(store, principal, issue, updated, { after: questionId }),
    questionId,
  );
  wakeWorkflowOwner(store, principal, issue, questionId, `Step ${state.index}: ${answer}.`);
}

export function beginWorkflowPublication(store, principal, id, reserve = true) {
  installWorkflowSchema(store);
  return store.tx(() => {
    const draft = draftFor(store, id);
    if (draft.payload.workflow.github.actor !== principal.actor)
      throw Error("Only the workflow’s named GitHub seat can post the issue");
    if (draft.receipt) return { receipt: draft.receipt };
    if (draft.approval !== draftDigest(draft))
      throw Error("Step 1: approve this version before posting.");
    const reconcile = Boolean(draft.operation);
    const at = draft.operation ?? store.now();
    if (reserve && !reconcile)
      store.db
        .prepare("UPDATE turnless_workflow_drafts SET operation=? WHERE id=?")
        .run(at, draft.id);
    return { draft, reconcile, at };
  });
}

export function rejectWorkflowPublication(store, principal, id, at) {
  const draft = draftFor(store, id);
  if (
    draft.payload.workflow.github.actor !== principal.actor ||
    draft.operation !== at ||
    draft.receipt
  )
    return;
  store.db.prepare("UPDATE turnless_workflow_drafts SET operation=NULL WHERE id=?").run(draft.id);
}

export function finishWorkflowPublication(store, principal, id, receipt, openIssue, at) {
  return store.tx(() => {
    const draft = draftFor(store, id);
    if (draft.receipt) return draft.receipt;
    const { workflow, owner, title, body, wanted, doneMeans, repository, headRepository, headRef } =
      draft.payload;
    if (
      principal.actor !== workflow.github.actor ||
      draft.operation !== at ||
      draft.approval !== draftDigest(draft) ||
      receipt.repositoryId !== repository.id
    )
      throw Error("The publication receipt does not match the approved draft");
    const opened = openIssue(
      store,
      principal,
      {
        key: draft.id,
        owner,
        title,
        body,
        wanted,
        doneMeans,
      },
      (issue) => {
        const opensWithPublication = workflowGate({ workflow, index: 1 }) === "publish";
        const index = opensWithPublication ? 2 : 1;
        const state = {
          workflow,
          repository,
          headRepository,
          headRef,
          publication: receipt,
          index,
          phase: phaseForStep(workflow, index),
          round: 0,
          passes: opensWithPublication ? { 1: { how: "read", at: store.now() } } : {},
        };
        const updated = opensWithPublication
          ? askStep(
              store,
              issueOwnerPrincipal(issue, principal),
              issue,
              state,
              "Send this to the tech lead",
              `GitHub issue #${receipt.number} is ready: ${receipt.url}\n\nCould you say yes or no before we build it?`,
              ["Sent", "Send back"],
            )
          : enterStep(store, principal, issue, state);
        transition(
          store,
          issue.number,
          principal.actor,
          "step.started",
          `GitHub issue #${receipt.number} linked`,
          updated,
          draft.id,
        );
      },
    );
    const result = { ...receipt, issue: opened.number };
    store.db
      .prepare("UPDATE turnless_workflow_drafts SET receipt=? WHERE id=?")
      .run(JSON.stringify(result), draft.id);
    return result;
  });
}

function restartReview(state, phase = "waiting") {
  const index = workflowGateIndex(state.workflow, "requestReviewer");
  const passes = Object.fromEntries(
    Object.entries(state.passes).filter(([step]) => Number(step) < index),
  );
  return {
    ...state,
    index,
    phase,
    passes,
    readFailure: false,
    confirmedReadiness: null,
    readiness: null,
    readinessFailure: null,
    request: null,
    mergeGrant: null,
    restricted: false,
    question: null,
    authorization: [],
    round: state.round + 1,
  };
}

export function workflowActionContext(store, principal, ref, action) {
  const { issue, state } = trackedIssue(store, ref);
  const gate = workflowGate(state);
  if (state.phase === "complete" && action !== "read" && !(action === "merge" && state.mergeResult))
    throw Error("The workflow is complete");
  if (action !== "read" && principal.actor !== state.workflow.github.actor)
    throw Error("Only the workflow’s named GitHub seat can perform this action");
  if (
    action === "open" &&
    (gate !== "open" || !state.candidate || state.approval !== digest(state.candidate))
  )
    throw Error("Step 4: the PR opens after the company owner oks it.");
  if (action === "requestReviewer" && (gate !== "requestReviewer" || !state.pull))
    throw Error(
      "Step 5: request review after the checks pass and review-bot comments are resolved.",
    );
  if (
    action === "merge" &&
    !state.mergeResult &&
    (gate !== "merge" || state.phase !== "working" || !state.mergeGrant || state.externalMerge)
  )
    throw Error("Step 7: merge after the company owner approves this revision.");
  return { issue: issue.number, state };
}

function contextMatches(store, previous) {
  const current = workflowState(store.db, previous.issue);
  if (!current || current.eventId !== previous.state.eventId)
    throw Error("The workflow changed; take the action again from its current step");
  return current;
}

function pendingOperation(store, issue) {
  return store.db
    .prepare(
      "SELECT action,started_at FROM turnless_workflow_operations WHERE issue=? AND receipt IS NULL",
    )
    .get(issue);
}

export function pendingWorkflowMerge(store, context) {
  if (
    workflowGate(context.state) !== "merge" ||
    !context.state.mergeGrant ||
    context.state.mergeResult
  )
    return null;
  return pendingWorkflowAction(store, context, "merge");
}

export function pendingWorkflowAction(store, context, action) {
  const id = operationId(context, action);
  const pending = store.db
    .prepare("SELECT started_at FROM turnless_workflow_operations WHERE id=? AND receipt IS NULL")
    .get(id);
  return pending ? { id, at: pending.started_at, reconcile: true } : null;
}

function operationId(context, action) {
  const { issue, state } = context;
  return digest([
    issue,
    action,
    state.round,
    state.candidate?.head,
    state.approval,
    state.mergeGrant?.id,
  ]);
}

export function reserveWorkflowAction(store, principal, previous, action) {
  return store.tx(() => {
    const state = contextMatches(store, previous);
    workflowActionContext(store, principal, previous.issue, action);
    const id = operationId({ ...previous, state }, action);
    const prior = store.db.prepare("SELECT * FROM turnless_workflow_operations WHERE id=?").get(id);
    if (prior) return { id, at: prior.started_at, reconcile: true };
    const at = store.now();
    store.db
      .prepare("INSERT INTO turnless_workflow_operations VALUES(?,?,?,?,?)")
      .run(id, previous.issue, action, at, null);
    return { id, at, reconcile: false };
  });
}

export function rejectWorkflowAction(store, principal, previous, action, operation, reason) {
  return store.tx(() => {
    const current = workflowState(store.db, previous.issue);
    const failed = store.db
      .prepare(
        "DELETE FROM turnless_workflow_operations WHERE id=? AND started_at=? AND receipt IS NULL",
      )
      .run(operation.id, operation.at);
    if (failed.changes && current)
      recordStep(
        store,
        previous.issue,
        principal.actor,
        "step.refused",
        reason,
        {},
        `${action}:${operation.id}:${operation.at}`,
      );
  });
}

export function settleWorkflowAction(store, principal, previous, action, operation, receipt) {
  return store.tx(() => {
    const prior = store.db
      .prepare("SELECT * FROM turnless_workflow_operations WHERE id=?")
      .get(operation.id);
    if (
      !prior ||
      prior.issue !== previous.issue ||
      prior.action !== action ||
      prior.started_at !== operation.at
    )
      throw Error("Workflow operation changed");
    if (prior.receipt) return JSON.parse(prior.receipt);
    const state = contextMatches(store, previous);
    const { issue } = trackedIssue(store, previous.issue);
    workflowActionContext(store, principal, previous.issue, action);
    let updated;
    let label;
    let kind = "step.yes";
    if (action === "open") {
      if (
        receipt.repositoryId !== state.repository.id ||
        receipt.headRepositoryId !== state.headRepository.id ||
        receipt.headRef !== state.headRef
      ) {
        label = `Pull request #${receipt.number} opened outside the approved binding. Close it on GitHub, then hand in the draft for a fresh Ok.`;
        updated = { ...state, approval: null, phase: "working", authorization: [] };
        kind = "step.no";
        receipt = { refused: true, reason: label };
      } else {
        updated = { ...next(state, "owner", store.now()), pull: receipt, head: receipt.head };
        if (receipt.head === state.candidate.head) {
          label = `Pull request #${receipt.number} opened from the approved revision`;
        } else {
          updated.headObservedAt = store.now();
          label = `Pull request #${receipt.number} opened with a newer revision. Step 5 checks that revision.`;
        }
      }
    } else if (action === "requestReviewer") {
      if (receipt.head !== state.head || receipt.number !== state.pull.number)
        throw Error("The pull request revision changed during the reviewer request");
      if (state.question) cancelWorkflowQuestion(store, state.question, "Reviewer requested");
      updated = {
        ...next(state, receipt.confirmed ? "confirmed" : "read", receipt.at),
        request: receipt,
      };
      label = receipt.carried
        ? "Kept the named reviewer's pending request after reading the checks and review threads"
        : "Requested the named reviewer after reading the checks and review threads";
    } else {
      updated = {
        ...state,
        mergeResult: receipt,
        externalMerge: state.externalMerge || receipt.outside === true,
      };
      if (receipt.outside)
        recordStep(
          store,
          issue.number,
          principal.actor,
          "step.outOfTurn",
          "Merged outside the approved step",
          {},
          `${state.pull.number}:merge:${receipt.mergedAt}`,
        );
      label = receipt.merged
        ? `Merged revision ${state.mergeGrant.head.slice(0, 7)}`
        : `Merge refused: ${receipt.reason}`;
      updated.authorization = [
        assignStepWork(store, principal, issue, state, issue.owner, {
          id: `workflow-merge-result:${operation.id}`,
          title: "Report the merge result",
          body: `${label}. Report the recorded result with step.handIn on issue #${issue.number}.`,
          summary: "Report the recorded merge result.",
        }),
      ];
      wakeWorkflowOwner(store, principal, issue, operation.id, label);
    }
    transition(
      store,
      previous.issue,
      principal.actor,
      action === "merge" ? "step.mergeResult" : kind,
      label,
      updated,
      operation.id,
    );
    store.db
      .prepare("UPDATE turnless_workflow_operations SET receipt=? WHERE id=?")
      .run(JSON.stringify(receipt), operation.id);
    return receipt;
  });
}

export function workflowRequestReceipts(store, issue, pullNumber) {
  return new Set(
    store.db
      .prepare(
        `SELECT json_extract(receipt, '$.id') AS id FROM turnless_workflow_operations
        WHERE issue=? AND action='requestReviewer' AND json_extract(receipt, '$.number')=?`,
      )
      .all(issue, pullNumber)
      .map(({ id }) => id),
  );
}

export function observeWorkflowPulls(store, principal, previous, facts) {
  return store.tx(() => {
    const state = contextMatches(store, previous);
    const { issue } = trackedIssue(store, previous.issue);
    const gate = workflowGate(state);
    if (!gate || state.phase === "complete") return { issue: previous.issue, step: state.index };
    const pending = pendingOperation(store, previous.issue);
    const repair = state.readFailure && facts.readable !== false && !pending;
    if (repair && state.question) cancelWorkflowQuestion(store, state.question);
    let updated = repair
      ? {
          ...state,
          readFailure: false,
          confirmedReadiness: null,
          authorization: (state.authorization ?? []).filter((grant) => !isReadRepair(grant)),
          question: null,
        }
      : state;
    const warn = (pull, act, time, message) => {
      transition(
        store,
        previous.issue,
        state.workflow.github.actor,
        "step.outOfTurn",
        message,
        {},
        `${pull.number}:${act}:${time}`,
      );
    };
    const before = (time, pass) => !pass || Date.parse(time) < Date.parse(pass);
    const during = (action, time) =>
      pending?.action === action && workflowOperationIncludes(pending.started_at, time);
    const appRequests = state.pull
      ? workflowRequestReceipts(store, issue.number, state.pull.number)
      : new Set();
    const pull = facts.pulls.find((pull) => pull.number === state.pull?.number);
    const pendingRequest = pending?.action === "requestReviewer" ? pending : null;
    const requestReceipt = pendingRequest
      ? pull?.requests.findLast((request) =>
          isWorkflowRequest(
            request,
            state.workflow.github.login,
            pendingRequest.started_at,
            appRequests,
          ),
        )
      : undefined;
    let outsideMerge = false;
    const leadPass = state.passes?.[workflowGateIndex(state.workflow, "lead")];
    const requestPass = state.passes?.[workflowGateIndex(state.workflow, "requestReviewer")];
    for (const pull of facts.pulls) {
      if (
        pull.number !== state.pull?.number &&
        !(pull.matchesWorkflowOpen && during("open", pull.createdAt))
      ) {
        const reason = before(pull.createdAt, leadPass?.at)
          ? "opened before step 3 passed"
          : "opened outside the approved step";
        warn(pull, "create", pull.createdAt, `PR #${pull.number} ${reason}`);
      }
      for (const request of pull.requests) {
        if (
          !(
            pull.number === state.pull?.number &&
            (appRequests.has(request.id) || request.id === requestReceipt?.id)
          ) &&
          (before(request.at, requestPass?.at) || pull.number !== state.pull?.number)
        )
          warn(
            pull,
            "request",
            request.at,
            `Reviewer requested on PR #${pull.number} before step 5 passed`,
          );
      }
      if (
        pull.mergedAt &&
        pull.number === state.pull?.number &&
        !state.mergeResult?.merged &&
        !during("merge", pull.mergedAt)
      ) {
        warn(pull, "merge", pull.mergedAt, "Merged outside the approved step");
        outsideMerge = true;
      } else if (pull.mergedAt && pull.number !== state.pull?.number) {
        warn(pull, "merge", pull.mergedAt, `PR #${pull.number} merged outside the approved step`);
      }
    }
    if (outsideMerge && !state.externalMerge) {
      if (state.question) cancelWorkflowQuestion(store, state.question);
      updated = { ...updated, externalMerge: true, question: null };
    }
    if (
      pull &&
      (!pending ||
        (pendingRequest &&
          (facts.observedAt ?? Date.parse(store.now())) - Date.parse(pendingRequest.started_at) >=
            WORKFLOW_GITHUB_GRACE_MS)) &&
      !updated.externalMerge &&
      !pull.mergedAt &&
      pull.head !== state.head &&
      ["requestReviewer", "review", "merge"].includes(gate) &&
      !state.mergeGrant &&
      state.phase !== "complete"
    ) {
      if (state.question) cancelWorkflowQuestion(store, state.question);
      if (pendingRequest) {
        const receipt = requestReceipt
          ? { stale: true, id: requestReceipt.id, number: pull.number }
          : { stale: true };
        store.db
          .prepare(
            "UPDATE turnless_workflow_operations SET receipt=? WHERE issue=? AND action='requestReviewer' AND receipt IS NULL",
          )
          .run(JSON.stringify(receipt), issue.number);
      }
      updated = { ...restartReview(updated), head: pull.head, headObservedAt: store.now() };
    } else if (
      pull &&
      pull.head === state.head &&
      gate === "review" &&
      state.request &&
      !pull.mergedAt
    ) {
      const review = facts.review;
      if (
        review &&
        review.head === state.head &&
        Date.parse(review.at) > Date.parse(state.request.at)
      ) {
        if (review.state === "APPROVED") {
          updated = askMerge(store, principal, issue, updated, "read");
        } else if (review.state === "CHANGES_REQUESTED") {
          updated = {
            ...restartReview(updated, "working"),
            restricted: true,
            rejectedHead: state.head,
            backCount: (state.backCount ?? 0) + 1,
          };
          updated.authorization = [
            {
              ...assignStepWork(store, principal, issue, updated, issue.owner, {
                id: `workflow-rework:${previous.issue}:${review.id}`,
                title: "Address the requested changes",
                body: `Update PR #${pull.number} in one revision.\n\n${review.brief || review.url}`,
                summary: "Address the requested changes in one revision.",
              }),
              purpose: "repair",
            },
          ];
        }
      }
    }
    let readinessLabel;
    if (
      !pending &&
      !updated.externalMerge &&
      workflowGate(updated) === "requestReviewer" &&
      state.head === pull?.head &&
      updated.head !== updated.rejectedHead &&
      facts.readiness !== undefined
    ) {
      if (facts.readiness?.kind === "failed") {
        const existing = updated.authorization?.find(
          (grant) =>
            grant.purpose === "repair" &&
            !isReadRepair(grant) &&
            store.db
              .prepare("SELECT 1 FROM turnless_tasks WHERE id=? AND state!='done'")
              .get(grant.ref),
        );
        if (facts.readiness.reason !== state.readinessFailure || !existing) {
          readinessLabel = facts.readiness.reason;
          if (updated.question) cancelWorkflowQuestion(store, updated.question);
          const grant = existing ?? {
            ...assignStepWork(store, principal, issue, updated, issue.owner, {
              id: `workflow-check-repair:${issue.number}:${state.eventId}`,
              title: "Repair pull request checks",
              body: `${readinessLabel} Repair PR #${pull.number} at the current step.`,
              summary: "Repair pull request checks.",
            }),
            purpose: "repair",
          };
          updated = {
            ...updated,
            question: null,
            readiness: null,
            readinessFailure: readinessLabel,
            authorization: [grant],
          };
        }
      } else if (facts.readiness === null && !updated.readiness) {
        readinessLabel = "Checks are clear and review-bot comments are resolved";
        updated = requestReviewWork(store, principal, issue, { ...updated, authorization: [] });
      } else if (
        facts.readiness?.kind === "pending" &&
        (updated.readiness || updated.readinessFailure)
      ) {
        readinessLabel = "Waiting for checks on this revision";
        updated = {
          ...updated,
          readiness: null,
          readinessFailure: null,
          authorization:
            updated.authorization?.filter(
              (grant) =>
                grant.purpose === "repair" && !grant.ref.startsWith("workflow-check-repair:"),
            ) ?? [],
        };
      }
    }
    if (updated !== state)
      transition(
        store,
        previous.issue,
        state.workflow.github.actor,
        facts.review?.state === "CHANGES_REQUESTED" ? "step.no" : "step.yes",
        updated.externalMerge
          ? "Observed a merge outside the approved step"
          : workflowGate(updated) === "merge"
            ? "Read the named reviewer’s approval for this revision"
            : (readinessLabel ?? "The pull request needs a fresh review"),
        updated,
        digest([
          state.eventId,
          updated.index,
          updated.head,
          updated.externalMerge,
          facts.review?.id,
          readinessLabel,
        ]),
      );
    return { issue: previous.issue, step: updated.index };
  });
}

const isReadRepair = (grant) => grant.ref.startsWith("workflow-read-repair:");

export function recordWorkflowReadFailure(store, principal, previous) {
  return store.tx(() => {
    const state = contextMatches(store, previous);
    if (pendingOperation(store, previous.issue)) return;
    if (
      !["requestReviewer", "review"].includes(workflowGate(state)) ||
      state.readFailure ||
      !state.pull ||
      !state.head
    )
      return;
    const { issue } = trackedIssue(store, previous.issue);
    const id = `workflow-read-repair:${issue.number}:${state.index}:${digest(state.eventId)}`;
    const grant = {
      ...assignStepWork(store, principal, issue, state, issue.owner, {
        id,
        title: "Restore pull request reading",
        body: `Restore access to read PR #${state.pull.number} and verify revision ${state.head}.\n\nUse step.source to link the evidence on this item when it is ready.`,
        summary: "Restore pull request reading.",
      }),
      purpose: "repair",
    };
    const authorization = [...(state.authorization ?? []), grant];
    transition(
      store,
      issue.number,
      principal.actor,
      "step.asked",
      "Pull request reading needs repair",
      { ...state, readFailure: true, authorization },
      id,
    );
  });
}
