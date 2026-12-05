// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type {
  TurnlessHandoff,
  OrchestrationThreadShell,
  TurnlessHumanAgent,
  TurnlessHumanInboxItem,
  TurnlessHumanOutcome,
  TurnlessHumanSnapshot,
  TurnlessHumanTaskRef,
  TurnlessHumanTaskState,
  TurnlessHumanWorkQueue,
  TurnlessHumanWorkTask,
  TurnlessWorkflowApprovalPreview,
} from "@t3tools/contracts";
import type { InboxDeliveryStatus } from "@t3tools/contracts";
import type { TurnlessHumanIntegration } from "@t3tools/contracts";

type Health = Extract<TurnlessHumanSnapshot, { status: "ready" }>["health"];
import type { BoardStore } from "@turnless/board-engine";
import { openAgentRuns, stageLabel } from "../../../../turnless/modules/coordination/ephemeral-workers.mjs";
import { normalizeHandoff } from "../../../../turnless/modules/coordination/handoff.mjs";
import { secretDeliveryId } from "./secretDelivery.ts";
import { readRoster } from "../../../../turnless/modules/coordination/roster.mjs";
import { readLooks } from "../../../../turnless/modules/coordination/looks.mjs";
import {
  isUserOnly,
  taskWaitingOn as readTaskWaitingOn,
} from "../../../../turnless/modules/coordination/tasks.mjs";
import { idleOnlyStartState, isSessionBusy } from "../orchestration/IdleOnlyStart.ts";
import { kindOf } from "../board/ConversationKind.ts";
import { FIRST_NEXT_TASK_ID, FIRST_WELCOME_TASK_ID, firstPickTitle } from "./fixedAnswers.ts";
import { workflowApprovalCard } from "./workflowApprovalCard.ts";

/**
 * Read-only facts for one project's Board, taken from an already-opened read-only
 * store. Only SELECT statements run here: no schema creation, migration, delivery,
 * claim inspection that writes, or provider calls.
 */
export interface BoardFacts {
  readonly members: ReadonlyArray<{
    readonly threadId: string;
    readonly name: string;
    readonly projectId: string;
    readonly role: string | null;
    readonly reportsTo: string | null;
    readonly off: boolean;
    readonly look?: { readonly family: number; readonly shape: number };
    /** Roster list group; absent when ungrouped. */
    readonly group?: string;
    /** Hired as a one-shot ephemeral worker that hasn't retired yet. */
    readonly ephemeral?: true;
    /** agent.run runs this member started that haven't ended, named by skill. */
    readonly agentRuns?: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  }>;
  readonly tasks: ReadonlyArray<BoardTask>;
  readonly meetingOutcomes?: ReadonlyArray<TurnlessHumanOutcome>;
  /** Most recently updated task summary, for the project's What's happening view. */
  readonly latestSummary: {
    readonly taskId: string;
    readonly text: string;
    readonly updatedAt: string;
  } | null;
  /** Queued-task order as the server delivers it: event rowid of the current version. */
  readonly queueOrder: ReadonlyMap<string, number>;
  /** Incidents provable without native delivery evidence. */
  readonly incidents: ReadonlyArray<{
    readonly eventId: string;
    readonly taskId: string;
    readonly owner: string;
    readonly since: string;
  }>;
}
interface BoardTask {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly summary: string | null;
  readonly owner: string;
  readonly ownerTitle: string;
  readonly ownerThreadId: string | null;
  readonly childIds: ReadonlyArray<string>;
  readonly children: ReadonlyArray<{
    readonly projectId: string;
    readonly id: string;
    readonly title: string;
    readonly ownerTitle: string;
    readonly state: "queued" | "working" | "waiting" | "done";
  }>;
  readonly waitingOn: {
    readonly kind: "human" | "seat" | "task" | "job" | "children" | "event" | "unknown";
    readonly id: string;
    readonly label: string;
  } | null;
  readonly state: "queued" | "working" | "waiting" | "done";
  readonly version: number;
  readonly question: {
    readonly id: string;
    readonly text: string;
    readonly approvalPreview?: TurnlessWorkflowApprovalPreview;
    readonly answerer: string;
    readonly todo: TodoFacts;
  } | null;
  readonly answerSummary?: string;
  readonly result: string | null;
  readonly updatedAt: string;
  readonly createdAt?: string;
}

interface TodoFacts {
  readonly handoff?: TurnlessHandoff;
  readonly kind: "decision" | "action";
  readonly recommendation: string | null;
  readonly why: string | null;
  readonly where: string | null;
  readonly userOnly: boolean;
  readonly step?: number;
  readonly choices?: ReadonlyArray<string>;
  readonly blocked: boolean;
}

const optionalText = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value : null;
function todoFacts(question: Record<string, unknown>, ownerThreadId: string | null): TodoFacts {
  let handoff: TurnlessHandoff | undefined;
  if (question.kind === "action" && question.handoff !== undefined) {
    try {
      const { passwordDeliveryKey, ...details } = normalizeHandoff(question.handoff);
      handoff = {
        ...details,
        ...(passwordDeliveryKey && ownerThreadId
          ? { passwordDeliveryId: secretDeliveryId(ownerThreadId, passwordDeliveryKey) }
          : {}),
      };
    } catch {
      /* Invalid historical metadata stays a normal To-do. */
    }
  }
  return {
    ...(handoff ? { handoff } : {}),
    kind: question.kind === "action" ? "action" : "decision",
    recommendation: optionalText(question.recommendation),
    why: optionalText(question.why),
    where: optionalText(question.where),
    userOnly: isUserOnly(question),
    ...(typeof question.step === "number" ? { step: question.step } : {}),
    ...(Array.isArray(question.choices) &&
    question.choices.every((choice) => typeof choice === "string")
      ? { choices: question.choices as ReadonlyArray<string> }
      : {}),
    blocked: question.blocked !== undefined && question.blocked !== null,
  };
}

export class BoardFactsUnavailable extends Error {}

const tableExists = (store: BoardStore, name: string): boolean =>
  store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name) !==
  undefined;

const TASK_STATES = new Set(["queued", "working", "waiting", "done"]);

type AssignmentFacts = {
  id: string;
  projectId: string;
  title: string;
  owner: string;
  ownerTitle: string;
  ownerNativeThreadId: string | null;
  authorNativeThreadId: string | null;
  childIds: ReadonlyArray<string>;
  children: BoardTask["children"];
  waitingOn: BoardTask["waitingOn"];
  task: {
    state: string;
    version: number;
    question: { id?: unknown; text?: unknown; answerer?: unknown; [field: string]: unknown } | null;
    approvalPreview?: TurnlessWorkflowApprovalPreview;
    lastAnswer: string | null;
    lastAnswerBy: { title: string; for: "human" } | null;
    result: string | null;
    summary: string | null;
  };
  updatedAt: string;
  createdAt?: string;
};

type StoreWideFacts = {
  answers: Map<string, { answer?: string; answeredBy?: never }>;
  links: ReadonlyArray<{
    parent: string;
    child: string;
    projectId: string;
    title: string;
    owner: string;
    state: string;
  }>;
  titles: Map<string, string>;
};

/**
 * One snapshot pass's store-wide reads, shared by every project on the same Board file.
 * The last answers need a scan of all history, which ran once per project (15 on the
 * company Board, ~0.3 s per snapshot) and kept the idle app busy. Create one per pass:
 * entries are never refreshed.
 */
export type StoreWideReads = WeakMap<BoardStore, StoreWideFacts>;

const readStoreWide = (store: BoardStore, shared: StoreWideReads): StoreWideFacts => {
  const known = shared.get(store);
  if (known) return known;
  const facts: StoreWideFacts = {
    answers: new Map(
      store.db
        .prepare<{ id: string; payload: string }>(
          `SELECT h.message_id AS id, h.payload FROM history h
          JOIN (SELECT message_id, MAX(rowid) AS last FROM history WHERE kind='task-answer'
            AND message_id IN (SELECT id FROM turnless_tasks) GROUP BY message_id) a
            ON h.rowid=a.last`,
        )
        .all()
        .map((row) => [row.id, JSON.parse(row.payload) as { answer?: string; answeredBy?: never }]),
    ),
    links: store.db
      .prepare<StoreWideFacts["links"][number]>(
        `SELECT l.parent_id AS parent, c.id AS child, c.project_id AS projectId,
          r.title, c.owner, c.state FROM turnless_task_links l
        JOIN turnless_tasks c ON c.id=l.child_id JOIN turnless_tasks p ON p.id=l.parent_id
        JOIN messages m ON m.id=c.id JOIN revisions r ON r.message_id=m.id AND r.revision=m.revision
        ORDER BY c.id`,
      )
      .all(),
    titles: new Map(
      store.db
        .prepare<{ id: string; title: string }>("SELECT id, title FROM recipients")
        .all()
        .map((row) => [row.id, row.title]),
    ),
  };
  shared.set(store, facts);
  return facts;
};

/**
 * The task facts the snapshot uses, in a handful of set queries. The general
 * listAssignments decorates one task at a time (body, delivery history, links),
 * which took over a second on the company Board and ran every 4 s per screen.
 */
export function listAssignmentFacts(
  store: BoardStore,
  projectId: string,
  shared: StoreWideReads = new WeakMap(),
): AssignmentFacts[] {
  const hasSummary = store.db
    .prepare<{ name: string }>("PRAGMA table_info(turnless_tasks)")
    .all()
    .some(({ name }) => name === "summary");
  const tasks = store.db
    .prepare<{
      id: string;
      owner: string;
      author: string;
      state: string;
      version: number;
      question: string | null;
      result: string | null;
      nextAction: string | null;
      summary: string | null;
      updatedAt: string;
      createdAt: string;
      title: string;
    }>(
      `SELECT t.id, t.owner, t.state, t.version, t.question, t.result, t.next_action AS nextAction, ${hasSummary ? "t.summary" : "NULL AS summary"}, t.updated_at AS updatedAt,
        m.created_at AS createdAt, m.author,
        r.title FROM turnless_tasks t
      JOIN messages m ON m.id=t.id JOIN revisions r ON r.message_id=m.id AND r.revision=m.revision
      WHERE t.project_id=? ORDER BY t.updated_at DESC, t.id`,
    )
    .all(projectId);
  // Keyed by task or parent id, so this project's tasks only ever look up their own.
  const { answers, links, titles } = readStoreWide(store, shared);
  const own = new Set(tasks.map((row) => row.id));
  const children = new Map<string, Array<BoardTask["children"][number] & { owner: string }>>();
  for (const link of links) {
    if (!own.has(link.parent)) continue;
    const entry = {
      projectId: link.projectId,
      id: link.child,
      title: link.title,
      ownerTitle: "",
      owner: link.owner,
      state: (TASK_STATES.has(link.state) ? link.state : "waiting") as BoardTask["state"],
    };
    children.set(link.parent, [...(children.get(link.parent) ?? []), entry]);
  }
  for (const [parent, linked] of children)
    children.set(
      parent,
      linked.map((child) => ({
        ...child,
        ownerTitle:
          titles.get(child.owner) ??
          titles.get(
            store.db
              .prepare<{ nativeThreadId: string }>(
                "SELECT native_thread_id AS nativeThreadId FROM turnless_task_members WHERE project_id=? AND actor=?",
              )
              .get(child.projectId, child.owner)?.nativeThreadId ?? "",
          ) ??
          child.owner,
      })),
    );
  const natives = new Map(
    store.db
      .prepare<{ actor: string; nativeThreadId: string }>(
        `SELECT actor, native_thread_id AS nativeThreadId FROM turnless_task_members
        WHERE project_id=?`,
      )
      .all(projectId)
      .map((row) => [row.actor, row.nativeThreadId]),
  );
  const pick = firstPickTitle(store);
  return tasks.map((row) => {
    const answered = answers.get(row.id);
    const question = row.question ? JSON.parse(row.question) : null;
    const approval =
      row.state === "waiting" && typeof question?.text === "string"
        ? workflowApprovalCard(store, row.id, question.text)
        : undefined;
    return {
      id: row.id,
      projectId,
      title: approval?.title ?? (row.id === FIRST_NEXT_TASK_ID ? pick : null) ?? row.title,
      owner: row.owner,
      ownerTitle: titles.get(row.owner) ?? row.owner,
      ownerNativeThreadId: natives.get(row.owner) ?? null,
      authorNativeThreadId: natives.get(row.author) ?? null,
      childIds: (children.get(row.id) ?? []).map((child) => child.id),
      children: children.get(row.id) ?? [],
      waitingOn:
        row.state === "waiting" && tableExists(store, "turnless_task_job_waits")
          ? (readTaskWaitingOn(store, {
              id: row.id,
              project_id: projectId,
              state: row.state,
              version: row.version,
              updated_at: row.updatedAt,
              question: row.question,
              next_action: row.nextAction,
            }) ?? null)
          : null,
      task: {
        state: row.state,
        version: row.version,
        question: approval ? { ...question, text: approval.text } : question,
        ...(approval?.preview ? { approvalPreview: approval.preview } : {}),
        lastAnswer: answered ? (answered.answer ?? null) : null,
        lastAnswerBy: answered ? (answered.answeredBy ?? null) : null,
        result: row.result,
        summary: row.summary,
      },
      updatedAt: row.updatedAt,
      createdAt: row.createdAt,
    };
  });
}

export function readBoardFacts(
  store: BoardStore,
  projectId: string,
  threads: ReadonlyArray<OrchestrationThreadShell>,
  _nowMs: number,
  shared?: StoreWideReads,
): BoardFacts {
  const projectThreads = threads.filter((thread) => thread.projectId === projectId);
  const roster = readRoster(store, projectId, projectThreads as never) as {
    members: ReadonlyArray<{
      id: string;
      title: string;
      projectId: string;
      role: string | null;
      reportsTo: string | null;
      lifecycle: string;
      version: number;
      group?: string;
    }>;
  };
  const ephemeral = new Set(
    tableExists(store, "turnless_ephemeral_workers")
      ? (
          store.db
            .prepare(
              "SELECT native_thread_id FROM turnless_ephemeral_workers WHERE project_id=? AND archived_at IS NULL",
            )
            .all(projectId) as Array<{ native_thread_id: string }>
        ).map((row) => row.native_thread_id)
      : [],
  );
  const agentRuns = new Map<string, Array<{ id: string; name: string }>>();
  for (const run of openAgentRuns(store)) {
    if (run.projectId !== projectId) continue;
    agentRuns.set(run.owner, [
      ...(agentRuns.get(run.owner) ?? []),
      { id: run.runId, name: stageLabel(run.chain) ?? run.skillName },
    ]);
  }
  const titles = new Map(threads.map((thread) => [thread.id as string, thread.title]));
  const hasTasks = tableExists(store, "turnless_tasks");
  const meetingOutcomes: TurnlessHumanOutcome[] = tableExists(store,"turnless_meetings") && tableExists(store,"turnless_meeting_decisions")
    ? (store.db.prepare(`SELECT room.id,room.title,room.closed_at,member.display_name,
        (SELECT count(*) FROM turnless_meeting_decisions d WHERE d.meeting_id=room.id) AS decision_count
        FROM turnless_meetings room JOIN turnless_meeting_members member
          ON member.meeting_id=room.id AND member.actor=room.closed_by
        WHERE room.project_id=? AND room.state='closed'`).all(projectId) as Array<{id:string;title:string;closed_at:string;display_name:string;decision_count:number}>)
        .map(room=>({projectId,taskId:room.id,title:`Meeting closed: ${room.title}`,result:room.decision_count ? `${room.decision_count} decision${room.decision_count === 1 ? "" : "s"}` : "No decisions",owner:room.display_name,completedAt:room.closed_at,state:"done" as const}))
    : [];
  const looks = readLooks(store, { includeOff: true });
  // Team members are the Board's characters (and the agents it hired); a chat is
  // never one. A Board that never got an agent roster has no team members.
  const listed = tableExists(store, "turnless_agent_roster")
    ? roster.members.filter(
        (member) =>
          kindOf(member.id, {
            rostered: true,
            active: member.lifecycle === "active",
            ephemeral: ephemeral.has(member.id),
          }) !== "chat",
      )
    : [];
  const members = listed.map((member) => {
    const look = looks.get(member.id);
    return {
      threadId: member.id,
      name: member.title,
      projectId: member.projectId,
      role: member.role,
      reportsTo: member.reportsTo ?? null,
      off: member.lifecycle !== "active",
      ...(look ? { look } : {}),
      ...("group" in member && member.group ? { group: member.group } : {}),
      ...(ephemeral.has(member.id) ? { ephemeral: true as const } : {}),
      ...(agentRuns.has(member.id) ? { agentRuns: agentRuns.get(member.id)! } : {}),
    };
  });
  if (!hasTasks)
    return { members, tasks: [], meetingOutcomes, latestSummary: null, queueOrder: new Map(), incidents: [] };
  if (!tableExists(store, "turnless_task_events"))
    throw new BoardFactsUnavailable("This project's task records are incomplete.");

  const assignmentFacts = listAssignmentFacts(store, projectId, shared);
  const latest = assignmentFacts.find((row) => row.task.summary);
  const tasks: BoardTask[] = assignmentFacts.map((row) => {
    if (!row.task || !TASK_STATES.has(row.task.state))
      throw new BoardFactsUnavailable("A task has a state this read doesn't recognise.");
    const question = row.task.question;
    return {
      id: row.id,
      projectId: row.projectId,
      title: row.title,
      summary: row.task.summary,
      owner: row.owner,
      // The chat's current title, as the sidebar shows it; the Board's copy can be stale.
      ownerTitle:
        (row.ownerNativeThreadId ? titles.get(row.ownerNativeThreadId) : undefined) ??
        row.ownerTitle,
      ownerThreadId: row.ownerNativeThreadId,
      childIds: row.childIds,
      children: row.children,
      waitingOn: row.waitingOn,
      state: row.task.state as BoardTask["state"],
      version: row.task.version,
      question:
        question &&
        typeof question.id === "string" &&
        typeof question.text === "string" &&
        typeof question.answerer === "string"
          ? {
              id: question.id,
              text: question.text,
              ...(row.task.approvalPreview ? { approvalPreview: row.task.approvalPreview } : {}),
              answerer: question.answerer,
              todo: todoFacts(question, row.authorNativeThreadId),
            }
          : null,
      ...(row.task.lastAnswerBy
        ? {
            answerSummary: `${row.task.lastAnswerBy.title} answered for you: ${row.task.lastAnswer ?? ""}`,
          }
        : {}),
      result: row.task.result,
      updatedAt: row.updatedAt,
      ...(row.createdAt ? { createdAt: row.createdAt } : {}),
    };
  });
  const queueOrder = new Map(
    (
      store.db
        .prepare(
          `SELECT t.id AS id, e.rowid AS position FROM turnless_tasks t
           JOIN turnless_task_events e ON e.task_id=t.id AND e.version=t.version
           WHERE t.project_id=? AND t.state='queued'`,
        )
        .all(projectId) as Array<{ id: string; position: number }>
    ).map((row) => [row.id, Number(row.position)] as const),
  );
  // Missing routes now become Blocked tasks with their cause; nothing else to report.
  return {
    members,
    tasks,
    meetingOutcomes,
    latestSummary: latest?.task.summary
      ? { taskId: latest.id, text: latest.task.summary, updatedAt: latest.updatedAt }
      : null,
    queueOrder,
    incidents: [],
  };
}

export interface ProjectRead {
  readonly projectId: string;
  readonly name: string;
  /** Company label for a linked Board. */
  readonly side?: string;
  readonly facts?: BoardFacts;
  /** Plain reason this project's Board couldn't be read. */
  readonly unavailable?: string;
}

/** Plain-language list of what this read can't report yet. */
export const UNSUPPORTED_FACTS = [
  "Changing priority",
  "Failed and cancelled task states",
  "Outcome verification and evidence",
] as const;

/** Stable content hash for change detection (not a security boundary). */
export function contentHash(value: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x5bd1e995);
  }
  return `${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}`;
}

const STATE: Record<BoardTask["state"], TurnlessHumanTaskState> = {
  queued: "to-do",
  working: "in-progress",
  waiting: "waiting",
  done: "done",
};

/** The optional First Run prompt expires after the project receives later work. */
export function isStaleFirstRunPrompt(
  task: Pick<BoardTask, "id" | "createdAt">,
  projectTasks: ReadonlyArray<Pick<BoardTask, "id" | "createdAt">>,
): boolean {
  if (task.id !== FIRST_NEXT_TASK_ID || !task.createdAt) return false;
  const promptCreatedAt = Date.parse(task.createdAt);
  if (!Number.isFinite(promptCreatedAt)) return false;
  return projectTasks.some((candidate) => {
    if (candidate.id === FIRST_NEXT_TASK_ID || candidate.id === FIRST_WELCOME_TASK_ID)
      return false;
    const createdAt = Date.parse(candidate.createdAt ?? "");
    return Number.isFinite(createdAt) && createdAt > promptCreatedAt;
  });
}

export function inboxHealthOf(status: InboxDeliveryStatus | undefined): Health {
  if (!status)
    return { summary: "Delivery status is unknown.", problem: false, known: false, fix: null };
  if (status.state === "off")
    return { summary: "Delivery is off.", problem: false, known: true, fix: null };
  const [first, ...rest] = status.problems;
  if (status.state === "delivering" || !first)
    return {
      summary: first?.informational ? first.cause : "Delivering",
      problem: false,
      known: true,
      fix: null,
    };
  return {
    summary: `Problem: ${first.cause}${rest.length ? ` (and ${rest.length} more)` : ""}`,
    problem: true,
    known: true,
    fix: first.fix,
  };
}

export function buildHumanSnapshot(input: {
  readonly epoch: string;
  readonly capturedAt: string;
  readonly projects: ReadonlyArray<ProjectRead>;
  readonly threads: ReadonlyArray<OrchestrationThreadShell>;
  readonly deliveryStatus: InboxDeliveryStatus | undefined;
  /** The company's integrations record, every readable project's entries together. */
  readonly integrations?: ReadonlyArray<TurnlessHumanIntegration>;
  /** Active schedules, soonest first; each agent shows its owner's first run. */
  readonly schedules?: ReadonlyArray<{
    readonly owner: string;
    readonly title: string;
    readonly nextAt: string;
  }>;
  readonly permissions?: Readonly<
    Record<
      string,
      { readonly secretGrants?: ReadonlyArray<string>; readonly tools: ReadonlyArray<string> }
    >
  >;
  /** One-shot sub-agents a seat's conversation is running right now. */
  readonly runningAgents?: (
    threadId: string,
  ) => ReadonlyArray<{ readonly id: string; readonly name: string }>;
}): TurnlessHumanSnapshot {
  const context = { epoch: input.epoch };
  if (input.projects.length === 0)
    return {
      status: "unavailable",
      context,
      reason: "Turnless isn't set up for any project in this environment.",
    };
  const threadById = new Map<string, OrchestrationThreadShell>(
    input.threads.map((thread) => [thread.id, thread]),
  );
  const read = input.projects.filter((project) => project.facts !== undefined);
  const tasks = read.flatMap((project) => project.facts!.tasks);
  const ownerTitle = new Map(tasks.map((task) => [task.owner, task.ownerTitle]));
  const order = new Map(
    read.flatMap((project) =>
      [...project.facts!.queueOrder].map(
        ([taskId, position]) => [`${project.projectId}\u0000${taskId}`, position] as const,
      ),
    ),
  );

  const waitingOn = (task: BoardTask): string | null => {
    if (task.state !== "waiting") return null;
    const maxDepth = 8;
    const fallback = (candidate: BoardTask) => `${candidate.ownerTitle}: ${candidate.title}`;
    const resolve = (candidate: BoardTask, seen: Set<string>, depth: number): string => {
      const key = `${candidate.projectId}\u0000${candidate.id}`;
      if (seen.has(key) || depth >= maxDepth) return fallback(candidate);
      const nextSeen = new Set(seen).add(key);
      const wait = candidate.waitingOn;
      if (wait?.kind === "event") return wait.label;
      if (wait?.kind === "human" || candidate.question?.answerer === "human")
        return candidate.question?.text
          ? `Human: ${candidate.question.text}`
          : (wait?.label ?? "Human");
      if (wait?.kind === "task") {
        const blocker = tasks.find((entry) => entry.id === wait.id);
        return blocker
          ? resolve(blocker, nextSeen, depth + 1)
          : `${fallback(candidate)} (${wait.label})`;
      }
      if (wait?.kind === "seat") {
        const seatWait = tasks.find(
          (entry) =>
            entry.ownerThreadId === wait.id &&
            entry.state === "waiting" &&
            entry.id !== candidate.id,
        );
        return seatWait ? resolve(seatWait, nextSeen, depth + 1) : wait.label;
      }
      if (wait?.kind === "children" || candidate.children.length > 0) {
        const child = candidate.children.find((entry) => entry.state !== "done");
        if (child) {
          const childTask = tasks.find(
            (entry) => entry.id === child.id && entry.projectId === child.projectId,
          );
          return childTask
            ? resolve(childTask, nextSeen, depth + 1)
            : `${child.ownerTitle}: ${child.title}`;
        }
        return wait?.label ?? "no open child task recorded";
      }
      if (wait?.kind === "job") return wait.label;
      if (candidate.question) return ownerTitle.get(candidate.question.answerer) ?? "another agent";
      return wait?.label ?? fallback(candidate);
    };
    return task.waitingOn || task.question || task.children.length > 0
      ? resolve(task, new Set(), 0)
      : null;
  };
  const ref = (task: BoardTask): TurnlessHumanTaskRef => ({
    projectId: task.projectId,
    taskId: task.id,
    revision: String(task.version),
    fingerprint: contentHash(
      `${task.projectId}\u0000${task.id}\u0000${task.version}\u0000${task.state}`,
    ),
    title: task.title,
    state: STATE[task.state],
    waitingOn: waitingOn(task),
    summary: task.summary,
    updatedAt: task.updatedAt,
  });
  const byServerOrder = (a: BoardTask, b: BoardTask) =>
    (order.get(`${a.projectId}\u0000${a.id}`) ?? Number.MAX_SAFE_INTEGER) -
      (order.get(`${b.projectId}\u0000${b.id}`) ?? Number.MAX_SAFE_INTEGER) ||
    a.id.localeCompare(b.id);

  // Unfinished tasks waiting on each task through parent chains (waitForChildren).
  const parentOf = new Map<string, BoardTask>();
  for (const task of tasks)
    for (const child of task.children) parentOf.set(`${child.projectId}\u0000${child.id}`, task);
  const unblocks = (task: BoardTask): number => {
    let count = 0;
    const seen = new Set<string>();
    for (
      let parent = parentOf.get(`${task.projectId}\u0000${task.id}`);
      parent && !seen.has(parent.id);
      parent = parentOf.get(`${parent.projectId}\u0000${parent.id}`)
    ) {
      seen.add(parent.id);
      if (parent.state !== "done") count++;
    }
    return count;
  };

  const sideOf = (projectId: string) => {
    const side = input.projects.find((project) => project.projectId === projectId)?.side;
    return side ? { side } : {};
  };
  // Inbox: human questions and confirmed incidents, with stable scoped IDs.
  const questions: Array<TurnlessHumanInboxItem & { kind: "question" }> = tasks
    .filter((task) => {
      if (task.state !== "waiting" || task.question?.answerer !== "human") return false;
      const project = read.find((candidate) => candidate.projectId === task.projectId);
      // It is an optional starter prompt, not ongoing work: once the project has
      // received later work, leaving it unanswered must not keep the team lead
      // in Team attention indefinitely.
      return !isStaleFirstRunPrompt(task, project?.facts?.tasks ?? []);
    })
    .map((task) => ({ task, todo: task.question!.todo }))
    .toSorted(
      (a, b) =>
        Number(b.todo.userOnly || b.todo.blocked) - Number(a.todo.userOnly || a.todo.blocked) ||
        unblocks(b.task) - unblocks(a.task) ||
        a.task.updatedAt.localeCompare(b.task.updatedAt) ||
        a.task.id.localeCompare(b.task.id),
    )
    .map(({ task, todo }) => ({
      kind: "question",
      id: task.question!.id,
      projectId: task.projectId,
      ...sideOf(task.projectId),
      taskId: task.id,
      revision: String(task.version),
      fingerprint: ref(task).fingerprint,
      title: task.title,
      context: task.question!.text,
      ...(task.question!.approvalPreview
        ? { approvalPreview: task.question!.approvalPreview }
        : {}),
      ...(task.answerSummary ? { answerSummary: task.answerSummary } : {}),
      askedBy: task.ownerTitle,
      threadId: task.ownerThreadId,
      createdAt: task.updatedAt,
      todo: { ...todo, unblocks: unblocks(task), fromDelegates: false },
    }));
  const seenIncidents = new Set<string>();
  const problems: Array<TurnlessHumanInboxItem & { kind: "problem" }> = (
    input.deliveryStatus?.problems ?? []
  ).flatMap((problem) => {
    const incident = problem.incident;
    if (!incident || problem.informational || seenIncidents.has(incident.id)) return [];
    // An agent whose latest message never started looks busy, and may well have a To-do
    // waiting on the user: neither hides that its work isn't arriving.
    const undelivered = incident.id.startsWith("delivery:undelivered:");
    const shell = threadById.get(incident.threadId);
    const project = read.find((p) =>
      p.facts!.members.some((m) => m.threadId === incident.threadId && !m.off),
    );
    if (
      !shell ||
      !project ||
      shell.archivedAt !== null ||
      shell.hasPendingApprovals ||
      shell.hasPendingUserInput ||
      (problem.targetTurnId &&
        (shell.session?.activeTurnId ?? shell.latestTurn?.turnId) &&
        problem.targetTurnId !== (shell.session?.activeTurnId ?? shell.latestTurn?.turnId)) ||
      (!undelivered &&
        problem.fix !== null &&
        !(
          incident.id.startsWith("delivery:hung:") &&
          problem.targetTurnId &&
          (shell.session?.activeTurnId === problem.targetTurnId ||
            (shell.latestTurn?.turnId === problem.targetTurnId &&
              shell.latestTurn.state === "running" &&
              !(
                shell.latestUserMessageAt &&
                shell.latestUserMessageAt > shell.latestTurn.requestedAt
              )))
        ) &&
        (isSessionBusy(shell.session) ||
          shell.backgroundLiveness != null ||
          (!incident.id.startsWith("delivery:held:") &&
            shell.latestUserMessageAt &&
            shell.latestUserMessageAt > (shell.latestTurn?.requestedAt ?? ""))))
    )
      return [];
    const owned = tasks.filter((t) => t.ownerThreadId === incident.threadId);
    if (
      !undelivered &&
      !incident.id.startsWith("delivery:loop:") &&
      owned.some((t) => t.state === "waiting" && t.question?.answerer === "human")
    )
      return [];
    seenIncidents.add(incident.id);
    const fix = problem.fix
      ? { kind: "action" as const, ...problem.fix }
      : {
          kind: "instruction" as const,
          text: problem.instruction ?? "Open this agent’s chat to resolve the reported problem.",
        };
    const fingerprint = contentHash(
      JSON.stringify([incident.id, incident.since, fix, problem.targetTurnId ?? null]),
    );
    return [
      {
        kind: "problem" as const,
        id: incident.id,
        projectId: project.projectId,
        ...sideOf(project.projectId),
        taskId: owned.find((t) => t.state !== "done")?.id ?? "",
        revision: fingerprint,
        fingerprint,
        title: `${shell.title} is stuck`,
        context: problem.cause,
        ...(problem.code ? { code: problem.code } : {}),
        ...(problem.detail ? { detail: problem.detail } : {}),
        ...(problem.resetAt ? { resetAt: problem.resetAt } : {}),
        askedBy: shell.title,
        threadId: incident.threadId,
        createdAt: incident.since,
        fix: null,
        recovery: fix,
      },
    ];
  });

  const agents: TurnlessHumanAgent[] = read.flatMap((project) =>
    project.facts!.members.map((member) => {
      const owned = tasks.filter((task) => task.ownerThreadId === member.threadId);
      const working = owned
        .filter((task) => task.state === "working")
        .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      const queued = owned.filter((task) => task.state === "queued").toSorted(byServerOrder);
      const lastDone = owned
        .filter((task) => task.state === "done")
        .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      const shell = threadById.get(member.threadId);
      const start = idleOnlyStartState(shell);
      const question = questions.find((item) =>
        owned.some((task) => task.id === item.taskId && task.projectId === item.projectId),
      );
      const incident = problems.find((item) => item.threadId === member.threadId);
      const nextRun = (input.schedules ?? []).find((item) => item.owner === member.threadId);
      // Busy only because its latest message never started: idle, with the problem.
      const undelivered =
        start === "busy" &&
        incident?.id.startsWith("delivery:undelivered:") === true &&
        idleOnlyStartState(shell && { ...shell, latestUserMessageAt: null }) === "idle";
      const turn = shell?.latestTurn;
      // Sub-agents inside its conversation, then its agent.run runs: one line each.
      const runningAgents = [
        ...(input.runningAgents?.(member.threadId) ?? []),
        ...(member.agentRuns ?? []),
      ];
      return {
        projectId: member.projectId,
        threadId: member.threadId,
        name: member.name,
        role: member.role ?? "",
        ...(input.permissions?.[member.threadId]?.secretGrants
          ? { secretGrants: [...input.permissions[member.threadId]!.secretGrants!] }
          : {}),
        ...(input.permissions?.[member.threadId]
          ? { tools: [...input.permissions[member.threadId]!.tools] }
          : {}),
        reportsTo: member.reportsTo,
        lifecycle: member.off || start === "archived" ? "off" : "active",
        execution:
          start === "idle" || undelivered ? "idle" : start === "busy" ? "running" : "unknown",
        current: working ? ref(working) : null,
        next: queued[0] ? ref(queued[0]) : null,
        queuedCount: queued.length,
        lastActiveAt: shell?.updatedAt ?? null,
        humanWait: question
          ? {
              // The To-do's title: what it asks, not the start of its explanation.
              reason: question.title.slice(0, 200),
              inboxItemId: question.id,
              projectId: question.projectId,
            }
          : null,
        problem: incident
          ? {
              reason: incident.context,
              ...(incident.code ? { code: incident.code } : {}),
              ...(incident.detail ? { detail: incident.detail } : {}),
              ...(incident.resetAt ? { resetAt: incident.resetAt } : {}),
              incidentId: incident.id,
              projectId: incident.projectId,
              fix: incident.recovery ?? null,
            }
          : null,
        ...(member.look ? { look: member.look } : {}),
        lastResult: lastDone
          ? { title: lastDone.title, result: lastDone.result, at: lastDone.updatedAt }
          : null,
        ...(nextRun ? { nextRun: { title: nextRun.title, at: nextRun.nextAt } } : {}),
        ...(member.group ? { group: member.group } : {}),
        ...(member.ephemeral ? { ephemeral: true as const } : {}),
        openTasks: owned.filter((task) => task.state !== "done").length,
        lastTurnAt: turn ? (turn.completedAt ?? turn.startedAt ?? turn.requestedAt) : null,
        ...(runningAgents.length > 0
          ? { runningAgents: runningAgents.map(({ id, name }) => ({ id, name })) }
          : {}),
      } satisfies TurnlessHumanAgent;
    }),
  );

  const workTasks: TurnlessHumanWorkTask[] = tasks.map((task) => ({
    ref: ref(task),
    ownerThreadId: task.ownerThreadId,
    ownerName: task.ownerTitle,
    waitsFor:
      task.state === "waiting" && task.waitingOn?.kind === "children"
        ? task.children.map((child) => ({
            projectId: child.projectId,
            taskId: child.id,
            title: child.title,
            ownerName: child.ownerTitle,
            state: child.state === "done" ? ("done" as const) : ("unfinished" as const),
          }))
        : [],
    waitReason: task.state === "waiting"
      ? task.question?.text ?? (task.waitingOn?.kind === "event" ? task.waitingOn.label : null)
      : null,
    result: task.result,
    ...(task.answerSummary ? { answerSummary: task.answerSummary } : {}),
    ...(task.createdAt ? { createdAt: task.createdAt } : {}),
  }));
  const owners = new Map<string, BoardTask[]>();
  for (const task of tasks.filter((entry) => entry.state === "queued" && entry.ownerThreadId)) {
    const key = `${task.projectId}\u0000${task.ownerThreadId}`;
    owners.set(key, [...(owners.get(key) ?? []), task]);
  }
  const queues: TurnlessHumanWorkQueue[] = [...owners.values()].map((owned) => {
    const ordered = owned.toSorted(byServerOrder);
    const first = ordered[0]!;
    const membership = ordered.map((task) => `${task.id}@${task.version}`).join(",");
    return {
      projectId: first.projectId,
      ownerThreadId: first.ownerThreadId!,
      ownerName: first.ownerTitle,
      revision: contentHash(membership),
      fingerprint: contentHash(`${first.projectId}\u0000${first.ownerThreadId}\u0000${membership}`),
      tasks: ordered.map((task) => ({ projectId: task.projectId, taskId: task.id })),
      canReorder: false,
    };
  });
  const outcomes: TurnlessHumanOutcome[] = tasks
    .filter((task) => task.state === "done")
    .map((task) => ({
      projectId: task.projectId,
      taskId: task.id,
      title: task.title,
      result: task.result,
      ...(task.answerSummary ? { answerSummary: task.answerSummary } : {}),
      owner: task.ownerTitle,
      ...(task.ownerThreadId ? { ownerThreadId: task.ownerThreadId } : {}),
      // A done task's last update is when it was finished; nothing later rewrites it.
      completedAt: task.updatedAt,
      state: "done",
    }));
  outcomes.push(...read.flatMap(project=>project.facts?.meetingOutcomes ?? []));

  const body = {
    projects: input.projects.map((project) => ({
      projectId: project.projectId,
      name: project.name,
      unavailable: project.facts ? null : (project.unavailable ?? "This project couldn't be read."),
      latestSummary: project.facts?.latestSummary ?? null,
    })),
    agents: agents.toSorted(
      (a, b) => a.projectId.localeCompare(b.projectId) || a.threadId.localeCompare(b.threadId),
    ),
    // The user's To-do order: user-only and Blocked first, then what unblocks most, then oldest.
    inbox: [...problems, ...questions],
    health: inboxHealthOf(input.deliveryStatus),
    work: { tasks: workTasks, queues },
    outcomes,
    integrations: [...(input.integrations ?? [])].sort(
      (a, b) => a.service.localeCompare(b.service) || a.name.localeCompare(b.name),
    ),
    unsupported: [...UNSUPPORTED_FACTS],
  };
  return {
    status: "ready",
    context,
    revision: contentHash(JSON.stringify(body)),
    capturedAt: input.capturedAt,
    ...body,
  };
}
