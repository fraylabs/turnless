// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Private issue drafts, workflow versions, and exact-payload approvals.
import { workflowStepDefinition, workflowStepKinds } from "./workflow-steps.mjs";
import { digest, requireText as text } from "./workflow-values.mjs";
import { messageRecipient, queueMessage } from "./messages.mjs";
import { createTodo } from "./tasks.mjs";

export function installWorkflowSchema(store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS turnless_workflow_versions (
      name TEXT NOT NULL, version INTEGER NOT NULL, definition TEXT NOT NULL,
      PRIMARY KEY (name, version));
    CREATE TABLE IF NOT EXISTS turnless_workflow_drafts (
      id TEXT PRIMARY KEY, author TEXT NOT NULL, owner TEXT NOT NULL, payload TEXT NOT NULL,
      version INTEGER NOT NULL, approval TEXT, operation TEXT, receipt TEXT);
    CREATE TABLE IF NOT EXISTS turnless_workflow_operations (
      id TEXT PRIMARY KEY, issue INTEGER NOT NULL REFERENCES turnless_issues(number),
      action TEXT NOT NULL, started_at TEXT NOT NULL, receipt TEXT);
    CREATE TABLE IF NOT EXISTS turnless_workflow_questions (
      task_id TEXT PRIMARY KEY REFERENCES turnless_tasks(id), kind TEXT NOT NULL, data TEXT NOT NULL);
  `);
}

function checkedWorkflow(name, input, principal, store) {
  const login = (value, label) => {
    const name = text(value, label, 39);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(name)) throw Error(`Invalid GitHub ${label}`);
    return name.toLowerCase();
  };
  if (!Array.isArray(input?.steps) || !input.steps.length)
    throw Error("A workflow needs at least one step");
  const steps = input.steps.map((step, index) => {
    if (!workflowStepKinds.includes(step?.kind)) throw Error(`Invalid kind for step ${index + 1}`);
    return {
      name: text(step.name, "Step name", 80),
      kind: step.kind,
      waitsOn: step.kind === "ownerYes" ? "you" : text(step.waitsOn, "Waits on", 100),
      movesWhen: text(step.movesWhen, "Moves when"),
      ...workflowStepDefinition(input.steps, index + 1),
    };
  });
  const github = messageRecipient(store, principal, text(input.github?.seat, "GitHub seat", 200));
  return {
    name,
    steps,
    github: {
      seat: github.id,
      actor: github.actor,
      login: login(input.github.login, "login"),
      vaultPath: text(input.github.vaultPath, "GitHub vault path", 500),
      techLead: login(input.github.techLead, "tech lead"),
      reviewer: login(input.github.reviewer, "reviewer"),
      reviewBot: text(input.github.reviewBot, "Review bot login", 100).toLowerCase(),
    },
  };
}

function latestVersion(store, name, version) {
  const row = store.db
    .prepare(
      "SELECT definition FROM turnless_workflow_versions WHERE name=? AND (? IS NULL OR version=?) ORDER BY version DESC LIMIT 1",
    )
    .get(name, version ?? null, version ?? null);
  if (!row) throw Error("Workflow version not found");
  return JSON.parse(row.definition);
}

export function createWorkflowQuestion(store, principal, { id, title, ask, kind, data }) {
  createTodo(
    store,
    principal,
    {
      id,
      key: id,
      title,
      ask: kind === "draft" ? "Review the private issue draft." : ask,
      kind: "decision",
      userOnly: true,
    },
    {
      step: data.index,
      choices: data.choices,
    },
  );
  store.db
    .prepare("INSERT INTO turnless_workflow_questions VALUES(?,?,?)")
    .run(
      id,
      kind,
      JSON.stringify({ ...data, ...(kind === "draft" ? { privateContext: ask } : {}) }),
    );
  if (data.issue !== undefined)
    store.db
      .prepare("INSERT INTO turnless_issue_work VALUES(?,'todo',?,?,'explicit',?)")
      .run(data.issue, id, principal.actor, store.now());
  return id;
}

export function workflowQuestion(db, taskId) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='turnless_workflow_questions'").get())
    return null;
  const row = db
    .prepare("SELECT kind,data FROM turnless_workflow_questions WHERE task_id=?")
    .get(taskId);
  return row ? { kind: row.kind, ...JSON.parse(row.data) } : null;
}

export function draftFor(store, id) {
  const row = store.db.prepare("SELECT * FROM turnless_workflow_drafts WHERE id=?").get(id);
  if (!row) throw Error("Workflow draft not found");
  return { ...row, payload: JSON.parse(row.payload), receipt: JSON.parse(row.receipt ?? "null") };
}

export function draftDigest(draft) {
  return digest([draft.id, draft.version, draft.payload]);
}

function draftView(draft) {
  const { workflow, ...payload } = draft.payload;
  return {
    id: draft.id,
    version: draft.version,
    digest: draftDigest(draft),
    workflow: { name: workflow.name, version: workflow.version },
    ...payload,
    ...(draft.receipt ? { receipt: draft.receipt } : {}),
  };
}

function assertDraftReader(principal, draft) {
  if (
    principal.kind !== "human" &&
    principal.actor !== draft.owner &&
    principal.actor !== draft.author
  )
    throw Error("Workflow draft not found");
}

function repositoryOf(input) {
  const slug = text(input?.slug, "GitHub destination", 200);
  const id = String(input?.id ?? "");
  if (!/^[a-z\d_.-]+\/[a-z\d_.-]+$/i.test(slug) || !/^[1-9]\d*$/.test(id))
    throw Error("The workflow requires a GitHub repository name and immutable ID");
  return { slug, id };
}

function checkedDraft(input, id, workflow, owner) {
  const title = text(input.title, "Issue title", 200);
  const body = text(input.body, "Issue body", 16000);
  const wanted = input.wanted == null ? null : text(input.wanted, "Wanted", 4000);
  const doneMeans = input.doneMeans == null ? null : text(input.doneMeans, "Done means", 4000);
  const marker = `<!-- turnless-publication:${id} -->`;
  const publicBody = [
    body,
    wanted && `## Wanted\n\n${wanted}`,
    doneMeans && `## Done means\n\n${doneMeans}`,
    marker,
  ]
    .filter(Boolean)
    .join("\n\n");
  return {
    workflow,
    owner,
    title,
    body,
    wanted,
    doneMeans,
    publicBody,
    repository: repositoryOf(input.repository),
    headRepository: repositoryOf(input.headRepository ?? input.repository),
    headRef: text(input.headRef, "Head branch", 250),
  };
}

export function cancelWorkflowQuestion(store, id, result = "Replaced by the new draft") {
  store.db
    .prepare(
      "UPDATE turnless_tasks SET state='done',version=version+1,result=?,updated_at=? WHERE id=? AND state='waiting'",
    )
    .run(result, store.now(), id);
  store.db.prepare("UPDATE messages SET request_status='done' WHERE id=?").run(id);
}

function askDraft(store, principal, draft) {
  const { title, repository, publicBody } = draft.payload;
  createWorkflowQuestion(store, principal, {
    id: `${draft.id}:approval:${draft.version}`,
    title: "Ok this issue?",
    ask: `Publish to ${repository.slug} (repository ${repository.id})\n\n${title}\n\n${publicBody}`,
    kind: "draft",
    data: {
      id: draft.id,
      version: draft.version,
      digest: draftDigest(draft),
      index: 1,
      choices: ["Ok", "Send back"],
    },
  });
}

export function executeWorkflowDraftCommand(store, principal, input) {
  installWorkflowSchema(store);
  return store.tx(() => {
    if (input.command === "workflow.list")
      return {
        workflows: store.db
          .prepare(
            "SELECT name, max(version) AS version FROM turnless_workflow_versions GROUP BY name ORDER BY name",
          )
          .all(),
      };
    if (input.command === "workflow.read") {
      const { github, ...definition } = latestVersion(store, input.name, input.version);
      const { vaultPath: _, actor: _actor, ...identity } = github;
      return { ...definition, github: identity };
    }
    if (input.command === "workflow.propose") {
      const name = text(input.name, "Workflow name", 100);
      const change = checkedWorkflow(name, input.change, principal, store);
      const { version } = store.db
        .prepare(
          "SELECT coalesce(max(version),0) AS version FROM turnless_workflow_versions WHERE name=?",
        )
        .get(name);
      const id = `workflow-proposal:${digest([principal.actor, text(input.key, "Key", 200)])}`;
      const reason = text(input.reason, "Reason");
      const existing = workflowQuestion(store.db, id);
      if (existing) {
        if (digest(existing.change) !== digest(change) || existing.reason !== reason)
          throw Error("Workflow proposal key conflicts with an earlier proposal");
        return { id };
      }
      createWorkflowQuestion(store, principal, {
        id,
        title: `Accept workflow ${name}?`,
        ask: `${reason}\n\nGitHub seat: ${change.github.seat} (${change.github.login}); reviewer: ${change.github.reviewer}\n\n${change.steps
          .map((step, index) => `${index + 1}. ${step.name}: ${step.movesWhen}`)
          .join("\n")}`,
        kind: "definition",
        data: { change, reason, version, choices: ["Accept", "Decline"] },
      });
      return { id };
    }
    if (input.command === "issue.draft") {
      const id = `workflow-draft:${digest([principal.actor, text(input.key, "Key", 200)])}`;
      const owner = messageRecipient(store, principal, text(input.owner, "Draft owner", 200));
      const workflow = latestVersion(store, input.workflow?.name, input.workflow?.version);
      const payload = checkedDraft(input, id, workflow, owner.id);
      if (store.db.prepare("SELECT 1 FROM turnless_workflow_drafts WHERE id=?").get(id)) {
        const prior = draftFor(store, id);
        if (digest(prior.payload) !== digest(payload))
          throw Error("Draft key conflicts with an earlier draft");
        return draftView(prior);
      }
      if (store.db.prepare("SELECT 1 FROM turnless_tasks WHERE id=?").get(`${id}:approval:1`))
        throw Error("Use a new key for a new draft");
      store.db
        .prepare(
          "INSERT INTO turnless_workflow_drafts(id,author,owner,payload,version) VALUES(?,?,?,?,1)",
        )
        .run(id, principal.actor, owner.actor, JSON.stringify(payload));
      const draft = draftFor(store, id);
      askDraft(store, principal, draft);
      return draftView(draft);
    }
    const draft = draftFor(store, input.draft);
    assertDraftReader(principal, draft);
    if (input.command === "issue.readDraft") return draftView(draft);
    if (draft.operation || draft.receipt) throw Error("The draft is sealed for publication");
    if (input.version !== draft.version)
      throw Error("The draft changed; read it again before changing it");
    if (input.command === "issue.dropDraft") {
      cancelWorkflowQuestion(store, `${draft.id}:approval:${draft.version}`, "Draft dropped");
      store.db
        .prepare(
          "DELETE FROM turnless_workflow_questions WHERE kind='draft' AND json_extract(data,'$.id')=?",
        )
        .run(draft.id);
      store.db.prepare("DELETE FROM turnless_workflow_drafts WHERE id=?").run(draft.id);
      return { id: draft.id, dropped: true };
    }
    const payload = checkedDraft(
      { ...draft.payload, ...input },
      draft.id,
      draft.payload.workflow,
      draft.payload.owner,
    );
    if (digest(payload) === digest(draft.payload)) return draftView(draft);
    cancelWorkflowQuestion(store, `${draft.id}:approval:${draft.version}`);
    store.db
      .prepare(
        "UPDATE turnless_workflow_drafts SET payload=?,version=version+1,approval=NULL WHERE id=?",
      )
      .run(JSON.stringify(payload), draft.id);
    const edited = draftFor(store, draft.id);
    askDraft(store, principal, edited);
    return draftView(edited);
  });
}

export function answerDraftQuestion(store, principal, questionId, question, answer) {
  let recipientQuestion = questionId;
  if (question.kind === "definition" && answer === "Accept") {
    const { change, version } = question;
    const { current } = store.db
      .prepare(
        "SELECT coalesce(max(version),0) AS current FROM turnless_workflow_versions WHERE name=?",
      )
      .get(change.name);
    if (version !== current) throw Error("The workflow changed; request a fresh proposal");
    store.db
      .prepare("INSERT INTO turnless_workflow_versions VALUES(?,?,?)")
      .run(change.name, version + 1, JSON.stringify({ ...change, version: version + 1 }));
  }
  if (question.kind === "draft") {
    const draft = draftFor(store, question.id);
    recipientQuestion = `${draft.id}:approval:1`;
    if (
      draft.operation ||
      draft.version !== question.version ||
      draftDigest(draft) !== question.digest
    )
      throw Error("The draft changed; use its current approval card");
    store.db
      .prepare("UPDATE turnless_workflow_drafts SET approval=? WHERE id=?")
      .run(answer === "Ok" ? question.digest : null, draft.id);
  }
  const recipient = store.db
    .prepare("SELECT owner,project_id FROM turnless_tasks WHERE id=?")
    .get(recipientQuestion);
  queueMessage(store, {
    id: `workflow-answer:${questionId}`,
    title: question.kind === "draft" ? "Issue draft decision" : "Workflow proposal decision",
    body:
      question.kind === "draft"
        ? `${answer}. Read the draft with issue.readDraft using ${question.id}.`
        : `${answer}. Check the workflow version with workflow.read.`,
    author: principal.actor,
    recipient: recipient.owner,
    projectId: recipient.project_id,
    senderProjectId: principal.projectId,
  });
}
