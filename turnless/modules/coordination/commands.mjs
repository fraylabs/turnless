// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { executeWorkflowDraftCommand } from "./workflow-drafts.mjs";
import { executeWorkflowStepCommand } from "./workflow-actions.mjs";
import { createHash } from "node:crypto";
import { readCompanyMeetingProfile } from "../company-seat-settings.mjs";
import { actorTitle } from "./actor-title.mjs";
import { AUDIENCES, messageBadges, messageRecipient, readDigest, sendMessage } from "./messages.mjs";
import { appendMeetingLine, closeMeeting, createMeeting, readMeeting } from "./meetings.mjs";
import {
  ISSUE_WAKE_PREFIX,
  executeIssueCommand,
  linkWork,
  resolveWorkItem,
} from "./issues.mjs";
import { ANNOUNCEMENT_COPY_PREFIX, announce, broadcast } from "./announcements.mjs";
import {
  listInbox,
  assignTask,
  readTask,
  disposeTask,
  answerTask,
  reassignTask,
  cancelTask,
  createTodo,
  taskSummary,
  expandTaskDisposition,
} from "./tasks.mjs";
import { createSchedule, updateSchedule, readSchedule, listSchedules } from "./schedules.mjs";
import { readRoster, putRoster } from "./roster.mjs";
import { listDecisions, recordDecision, searchRecord } from "./records.mjs";
import { listIntegrations, putIntegration } from "./integrations.mjs";

const fields = {
  "roster.list": ["includeArchived"],
  "roster.put": [
    "key",
    "id",
    "expectedVersion",
    "role",
    "reportsTo",
    "lifecycle",
    "aliases",
    "seat",
    "group",
  ],
  "schedule.create": ["key", "id", "owner", "title", "body", "timezone", "cron", "at"],
  "schedule.update": [
    "key",
    "id",
    "expectedVersion",
    "owner",
    "title",
    "body",
    "timezone",
    "cron",
    "at",
    "state",
  ],
  "schedule.get": ["id"],
  "schedule.list": ["includeFinished"],
  message: ["id", "key", "to", "title", "body", "parentId", "urgency", "notify"],
  "meeting.start": ["key", "title", "members", "body"],
  "meeting.say": ["key", "meeting", "body", "replyTo"],
  "meeting.read": ["meeting"],
  "meeting.close": ["meeting"],
  // issue.open takes an optional owner: the named character owns it at once.
  "issue.open": [
    "key",
    "title",
    "body",
    "owner",
    "wanted",
    "doneMeans",
    "outcome",
    "method",
    "workflow",
  ],
  "workflow.list": [],
  "workflow.read": ["name", "version"],
  "workflow.propose": ["key", "name", "change", "reason"],
  "issue.draft": [
    "key",
    "workflow",
    "owner",
    "title",
    "body",
    "wanted",
    "doneMeans",
    "repository",
    "headRepository",
    "headRef",
  ],
  "issue.readDraft": ["draft"],
  "issue.dropDraft": ["draft", "version"],
  "issue.editDraft": [
    "key",
    "draft",
    "version",
    "title",
    "body",
    "wanted",
    "doneMeans",
    "repository",
    "headRepository",
    "headRef",
  ],
  "step.source": ["key", "issue", "url"],
  "step.handIn": ["key", "issue", "proof"],
  "issue.comment": ["key", "issue", "body", "askOpener", "needsAnswerNow"],
  "issue.assign": ["key", "issue", "owner", "rank"],
  "issue.close": ["key", "issue", "body", "duplicateOf"],
  "issue.reopen": ["key", "issue", "body"],
  "issue.list": ["state", "search", "owner", "limit", "outcome"],
  "issue.read": ["issue"],
  "issue.update": ["key", "issue", "title", "wanted", "doneMeans", "outcome", "method", "workflow"],
  "outcome.create": ["key", "title", "measure", "owner"],
  "outcome.update": ["key", "outcome", "title", "measure", "owner", "state"],
  "outcome.list": ["state"],
  "outcome.get": ["outcome"],
  digest: ["since", "limit"],
  announce: ["key", "title", "body", "includeWorkers", "urgent"],
  read: ["id"],
  inbox: [],
  list: ["before", "limit", "search"],
  "task.assign": ["key", "id", "title", "body", "owner", "parentId", "summary", "issue"],
  "task.reassign": ["key", "id", "expectedVersion", "owner"],
  "task.cancel": ["key", "id", "expectedVersion", "reason"],
  "task.get": ["id"],
  "task.dispose": [
    "key",
    "id",
    "summary",
    "expectedVersion",
    "disposition",
    "result",
    "nextAction",
    "progressCommits",
    "question",
    "answerer",
    "waitForChildren",
    "waitForJob",
    "waitForMessageFrom",
    "waitForReplyTo",
    "waitForTask",
    "waitForTasks",
    "waitOutside",
    "outcome",
    "waitingOn",
    "then",
    "escalation",
    "kind",
    "recommendation",
    "why",
    "where",
    "userOnly",
  ],
  "todo.create": [
    "handoff",
    "key",
    "id",
    "title",
    "kind",
    "ask",
    "recommendation",
    "why",
    "where",
    "userOnly",
    "issue",
  ],
  "integration.put": [
    "id",
    "service",
    "name",
    "identity",
    "account",
    "purpose",
    "health",
    "expiresAt",
    "lastUsedAt",
    "cost",
  ],
  "integration.list": [],
  "task.answer": ["key", "id", "expectedVersion", "questionId", "answer"],
  "decision.record": [
    "key",
    "text",
    "decidedBy",
    "scope",
    "source",
    "replaces",
    "decidedAt",
    "rule",
    "heading",
  ],
  "decision.list": ["query", "scope", "since", "includeSuperseded", "limit"],
  "history.search": ["query", "since", "until", "limit"],
};

function mapCommandMembers(store, principal, input) {
  if (!principal.rosterThreads) return input;
  const roster = readRoster(
    store,
    principal.projectId,
    principal.rosterThreads,
    principal.attachedProjectIds,
  ).members;
  const candidates = (id) => {
    const registered = principal.memberBindings?.find((binding) => binding.actor === id);
    return roster.filter(
      (m) => m.id === id || m.aliases.includes(id) || m.id === registered?.nativeThreadId,
    );
  };
  const member = (id) => {
    const matches = candidates(id);
    if (matches.length !== 1)
      throw Error(
        matches.length ? "Roster identity is ambiguous" : "Roster member is outside this Board",
      );
    const metadata = matches[0];
    const native = metadata.id;
    if (metadata.lifecycle === "archived")
      throw Error("Roster member is archived; choose an active agent for new work");
    return (
      store.db
        .prepare(
          "SELECT actor FROM turnless_task_members WHERE project_id=? AND native_thread_id=?",
        )
        .get(metadata.projectId, native)?.actor ??
      principal.memberBindings?.find((binding) => binding.nativeThreadId === native)?.actor ??
      native
    );
  };
  if (
    input.command === "task.assign" ||
    input.command === "schedule.create" ||
    (input.command === "schedule.update" && input.owner !== undefined)
  )
    return { ...input, owner: member(input.owner) };
  if (input.command === "task.dispose" && input.answerer && input.answerer !== "human") {
    const local = candidates(input.answerer).length > 0;
    if (local) return { ...input, answerer: member(input.answerer) };
    // Cross-project answerer membership is validated by disposeTask.
  }
  if (input.command === "task.dispose" && input.waitForMessageFrom) {
    const local = candidates(input.waitForMessageFrom).length > 0;
    if (local) return { ...input, waitForMessageFrom: member(input.waitForMessageFrom) };
  }
  return input;
}

export function validateCommand(input) {
  if (
    !input ||
    !Object.hasOwn(fields, input.command) ||
    Object.keys(input).some((key) => key !== "command" && !fields[input.command].includes(key))
  )
    throw Error("Unsupported Board command or field");
  // This is a read with no retry side effect, so it has no stable mutation ID.
  if (input.command === "integration.list") return;
  if (input.command === "task.assign") taskSummary(input.summary);
  // A dispose without a summary keeps the task's latest one.
  if (input.command === "task.dispose" && input.summary !== undefined) taskSummary(input.summary);
  if (
    ![
      "message",
      "meeting.start",
      "meeting.say",
      "meeting.read",
      "meeting.close",
      "workflow.list",
      "workflow.read",
      "workflow.propose",
      "issue.draft",
      "issue.readDraft",
      "issue.editDraft",
      "issue.dropDraft",
      "step.source",
      "step.handIn",
      "issue.open",
      "issue.comment",
      "issue.assign",
      "issue.close",
      "issue.reopen",
      "issue.list",
      "issue.read",
      "issue.update",
      "outcome.create",
      "outcome.update",
      "outcome.list",
      "outcome.get",
      "list",
      "inbox",
      "digest",
      "announce",
      "schedule.list",
      "roster.list",
      "decision.record",
      "decision.list",
      "history.search",
    ].includes(input.command) &&
    (typeof input.id !== "string" || !input.id.trim())
  )
    throw Error("Stable ID required for retries");
}

// Both the native authenticated agent tool and retained local adapter use this
// command surface. Neither can supply its own actor, project or membership.
function boardMessage(store, id) {
  const task = store.db.prepare("SELECT project_id FROM turnless_tasks WHERE id=?").get(id);
  const source =
    task ??
    store.db
      .prepare("SELECT project_id FROM turnless_coordination_messages WHERE message_id=?")
      .get(id);
  const message = store.get(id);
  return { ...message, ...messageBadges(store, message), projectId: source?.project_id ?? null };
}

// New work joins an item: the `issue` named, else the parent task's item, else
// the item of the task the caller is working this turn. A replayed key links
// nothing new.
function withWorkItem(store, principal, input, kind, run) {
  return store.tx(() => {
    const replay =
      typeof input.key === "string" &&
      store.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='turnless_task_receipts'")
        .get() &&
      store.db
        .prepare("SELECT 1 FROM turnless_task_receipts WHERE actor=? AND key=?")
        .get(principal.actor, input.key);
    const item = replay
      ? null
      : resolveWorkItem(store, principal, { issue: input.issue, parentId: input.parentId });
    const result = run(store, principal, input);
    if (item) linkWork(store, principal, item, kind, result.id);
    return result;
  });
}

export function executeCommand(store, principal, input) {
  if (input?.command === "task.dispose") input = expandTaskDisposition(input);
  validateCommand(input);
  if (input.command === "roster.list")
    return readRoster(
      store,
      principal.projectId,
      principal.rosterThreads ?? [],
      principal.attachedProjectIds,
      input.includeArchived === true,
    );
  if (input.command === "roster.put") return putRoster(store, principal, input);
  if (input.command === "meeting.start") {
    if (!Array.isArray(input.members) || input.members.some(m => typeof m !== "string")) throw Error("Meeting members must be a list of seats");
    const requested = [...new Set([...input.members, ...(principal.nativeThreadId ? [principal.nativeThreadId] : [])])];
    const link = principal.meetingLink;
    const seats = requested.filter(id => id !== link?.alias).map(id => messageRecipient(store,principal,id));
    const profile = principal.companyRoot
      ? readCompanyMeetingProfile(principal.companyRoot)
      : undefined;
    const members = [
      {
        actor: "human:desktop",
        kind: "human",
        projectId: principal.projectId,
        name: actorTitle(store, "human:desktop", {
          profileName: principal.companyRoot ? (profile?.displayName ?? "Human") : undefined,
        }),
        aliases: [...new Set(["Human", ...(profile?.aliases ?? [])])],
      },
      ...seats.map((m) => ({
        actor: m.actor,
        kind: "seat",
        projectId: m.projectId,
        name: m.title,
        aliases: [m.id, ...m.aliases],
      })),
      ...(link && requested.includes(link.alias)
        ? [{ actor: link.actor, kind: "link", projectId: principal.projectId, name: link.title, aliases: [link.alias] }]
        : []),
    ];
    const id = `turnless-meeting:${createHash("sha256").update(JSON.stringify([principal.actor,input.key ?? [input.title,input.members,input.body]])).digest("hex")}`;
    return store.tx(() => {
      const meeting = createMeeting(store,principal,{id,title:input.title,members});
      if (input.body?.trim()) appendMeetingLine(store,principal,{meeting:id,messageId:`${id}:opening`,body:input.body});
      return meeting;
    });
  }
  if (input.command === "meeting.say") {
    const id = `turnless-meeting-line:${createHash("sha256").update(JSON.stringify([principal.actor,input.meeting,input.key ?? [input.body,input.replyTo ?? null]])).digest("hex")}`;
    return appendMeetingLine(store,principal,{meeting:input.meeting,messageId:id,body:input.body,replyTo:input.replyTo});
  }
  if (input.command === "meeting.read") return readMeeting(store,principal,input.meeting);
  if (input.command === "meeting.close") return closeMeeting(store,principal,input.meeting);
  if (
    input.command.startsWith("workflow.") ||
    ["issue.draft", "issue.readDraft", "issue.editDraft", "issue.dropDraft"].includes(input.command)
  )
    return executeWorkflowDraftCommand(store, principal, input);
  if (input.command.startsWith("step.")) return executeWorkflowStepCommand(store, principal, input);
  if (input.command.startsWith("issue.") || input.command.startsWith("outcome."))
    return executeIssueCommand(store, principal, input);
  if (input.command === "message")
    return AUDIENCES.includes(input.to)
      ? broadcast(store, principal, input)
      : sendMessage(store, principal, input);
  if (input.command === "digest") return readDigest(store, principal, input);
  if (input.command === "announce") return announce(store, principal, input);
  if (input.command === "decision.record") return recordDecision(store, principal, input);
  if (input.command === "decision.list")
    return { decisions: listDecisions(store, principal, input) };
  if (input.command === "history.search") return searchRecord(store, principal, input);
  input = mapCommandMembers(store, principal, input);
  if (
    (input.command === "inbox" ||
      input.command.startsWith("task.") ||
      input.command === "todo.create" ||
      input.command.startsWith("schedule.")) &&
    !store.db
      .prepare("SELECT 1 FROM turnless_task_projects WHERE project_id=? AND enabled=1")
      .get(principal.projectId)
  )
    throw Error("Task lifecycle is not activated for this project");
  if (input.command === "schedule.create") return createSchedule(store, principal, input);
  if (input.command === "schedule.update") return updateSchedule(store, principal, input);
  if (input.command === "schedule.get") return readSchedule(store, principal, input.id);
  if (input.command === "schedule.list")
    return listSchedules(store, principal.projectId, {
      includeFinished: input.includeFinished === true,
    });
  if (input.command === "task.assign")
    return withWorkItem(store, principal, input, "task", assignTask);
  if (input.command === "task.reassign") return reassignTask(store, principal, input);
  if (input.command === "task.cancel") return cancelTask(store, principal, input);
  if (input.command === "inbox") return listInbox(store, principal);
  if (input.command === "task.get") return readTask(store, principal, input.id);
  if (input.command === "task.dispose") return disposeTask(store, principal, input);
  if (input.command === "task.answer") return answerTask(store, principal, input);
  if (input.command === "todo.create")
    return withWorkItem(store, principal, input, "todo", createTodo);
  if (input.command === "integration.put") return putIntegration(store, principal, input);
  if (input.command === "integration.list")
    return { integrations: listIntegrations(store, principal) };
  if (input.command === "read") {
    return boardMessage(store, input.id);
  }
  if (input.command === "list") {
    const limit = input.limit ?? 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error("Limit must be 1–100");
    if (input.before !== undefined && (!Number.isSafeInteger(input.before) || input.before < 1))
      throw Error("Invalid page cursor");
    if (input.search !== undefined && typeof input.search !== "string")
      throw Error("Search must be text");
    const rows = store.db
      .prepare(`SELECT m.id,m.rowid AS cursor FROM messages m
      JOIN revisions r ON r.message_id=m.id AND r.revision=m.revision
      WHERE m.rowid<? AND m.id NOT LIKE '${ANNOUNCEMENT_COPY_PREFIX}%'
        AND m.id NOT LIKE 'turnless-meeting-copy:%'
        AND m.id NOT LIKE '${ISSUE_WAKE_PREFIX}%'
        AND (?='' OR instr(lower(m.title || char(10) || r.body),lower(?))>0)
      ORDER BY m.rowid DESC LIMIT ?`)
      .all(
        input.before ?? Number.MAX_SAFE_INTEGER,
        input.search ?? "",
        input.search ?? "",
        limit + 1,
      );
    return {
      messages: rows.slice(0, limit).map((row) => boardMessage(store, row.id)),
      next: rows.length > limit ? rows[limit - 1].cursor : null,
    };
  }
  throw Error("Unsupported Board command or field");
}
