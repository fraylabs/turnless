import type { TurnlessHumanSnapshot } from "@t3tools/contracts";
import { describeDeliveryProblem } from "@t3tools/shared/humanProblem";
import type { OutcomeSnapshot } from "./outcome-ports";
import type { HumanAgent, HumanInboxItem, HumanSnapshot, HumanTaskRef } from "./ports";
import type { WorkSnapshot } from "./work-ports";

type Ready = Extract<TurnlessHumanSnapshot, { status: "ready" }>;
type ServerRef = Ready["agents"][number]["next"] & object;

/** The three screen reads, all from one server snapshot, scoped to the environment that served it. */
export interface HumanScreens {
  readonly human: HumanSnapshot;
  readonly work: WorkSnapshot;
  readonly outcomes: OutcomeSnapshot;
}

export class HumanSnapshotUnavailable extends Error {}

type ServerTodo = Extract<Ready["inbox"][number], { kind: "question" }>["todo"];

/**
 * One-tap answers for a To-do item. The answer text says exactly what the person
 * chose, so the agent never has to guess what "Approve" meant. A decision without
 * a recommendation has no one-tap answer: the reply field is the control.
 */
/** The first-run owner's "What should we do first?" To-do (FirstRun.ts). */
export const FIRST_NEXT_TASK_ID = "turnless-first-next";
/** The first-run owner's thread ID (FirstRun.ts). */
export const FIRST_OWNER_ID = "turnless-first-owner";
/** The first-run owner's welcome task (FirstRun.ts). */
export const FIRST_WELCOME_TASK_ID = "turnless-first-welcome";

export function todoChoices(
  todo: ServerTodo,
  taskId?: string,
  revision?: string,
): Array<{ label: string; answer: string; recommended?: boolean; focusReply?: boolean }> {
  // The welcome's question: start the suggestion, or say what you'd rather do.
  // Fixed phrases: the server expands them from the stored, unmasked recommendation.
  // Only the welcome's own first question; a follow-up on the same task gets normal choices.
  if (taskId === FIRST_NEXT_TASK_ID && revision === "1" && todo?.recommendation)
    return [
      { label: "Start this", answer: "Start this.", recommended: true },
      { label: "Something else", answer: "", focusReply: true },
    ];
  if (todo?.choices)
    return todo.choices.map((answer, index) => ({
      label: answer,
      answer,
      recommended: index === 0,
    }));
  if (todo?.handoff) return [{ label: "Done", answer: "Done", recommended: true }];
  if (todo?.kind === "action")
    return [
      { label: "Done", answer: "Done: I did this.", recommended: true },
      { label: "Can’t do this", answer: "I can't do this. Find another way or drop it." },
    ];
  if (!todo?.recommendation) return [];
  return [
    { label: "Approve", answer: "Approved as recommended.", recommended: true },
    { label: "Decline", answer: "Declined." },
  ];
}

/**
 * Map the read-only server snapshot onto the screens' existing types. Partial coverage
 * marks Team/Inbox stale and Work partial, so the screens show it as out of date rather
 * than complete. Fixes are offered only when issued by the server for a current incident.
 */
export function toHumanScreens(
  snapshot: TurnlessHumanSnapshot,
  environmentId: string,
): HumanScreens {
  if (snapshot.status !== "ready") throw new HumanSnapshotUnavailable(snapshot.reason);
  const complete = snapshot.projects.every((project) => project.unavailable === null);
  const names = new Map(snapshot.projects.map((project) => [project.projectId, project.name]));
  const projects = snapshot.projects.map((project) => ({
    environmentId,
    projectId: project.projectId,
    name: project.name,
  }));
  const workProjects = snapshot.projects.map((project) => ({
    environmentId,
    projectId: project.projectId,
    name: project.name,
    ...(project.latestSummary !== undefined ? { latestSummary: project.latestSummary } : {}),
  }));
  const taskRef = (ref: ServerRef): HumanTaskRef => ({
    environmentId,
    projectId: ref.projectId,
    id: ref.taskId,
    title: ref.title,
    projectName: names.get(ref.projectId) ?? "",
    state: ref.state,
    ...(ref.waitingOn ? { waitingOn: ref.waitingOn } : {}),
  });

  const agents: HumanAgent[] = snapshot.agents.map((agent) => ({
    environmentId,
    projectId: agent.projectId,
    id: agent.threadId,
    name: agent.name,
    role: agent.role,
    ...(agent.secretGrants ? { secretGrants: agent.secretGrants } : {}),
    ...(agent.tools ? { tools: agent.tools } : {}),
    ...(agent.reportsTo !== undefined ? { reportsTo: agent.reportsTo } : {}),
    lifecycle: agent.lifecycle,
    execution: agent.execution,
    current: agent.current ? taskRef(agent.current) : null,
    next: agent.next ? taskRef(agent.next) : null,
    queuedCount: agent.queuedCount,
    lastActiveAt: agent.lastActiveAt,
    ...(agent.nextRun ? { nextRun: agent.nextRun } : {}),
    startedAt: null,
    humanWait: agent.humanWait
      ? {
          reason: agent.humanWait.reason,
          inboxTarget: {
            environmentId,
            projectId: agent.humanWait.projectId,
            id: agent.humanWait.inboxItemId,
          },
        }
      : null,
    waitReason: null,
    // The same incident and action target as its Inbox problem.
    problem: agent.problem
      ? (() => {
          const item = snapshot.inbox.find(
            (item) => item.id === agent.problem!.incidentId && item.kind === "problem",
          );
          const fix = item?.kind === "problem" ? item.recovery : null;
          const { sentence, raw } = describeDeliveryProblem(
            {
              cause: agent.problem.reason,
              code: agent.problem.code,
              detail: agent.problem.detail,
              resetAt: agent.problem.resetAt,
            },
            agent.name,
          );
          return {
            reason: sentence,
            ...(raw ? { raw } : {}),
            incidentId: agent.problem.incidentId,
            fix:
              fix?.kind === "action" && item
                ? {
                    actionId: fix.id,
                    label: fix.label,
                    target: {
                      environmentId,
                      projectId: item.projectId,
                      id: item.id,
                      revision: item.revision,
                      fingerprint: item.fingerprint,
                    },
                  }
                : null,
            ...(fix?.kind === "instruction" ? { instruction: fix.text } : {}),
          };
        })()
      : null,
    ...(agent.look ? { look: agent.look } : {}),
    lastResult: agent.lastResult ?? null,
    ...(agent.group ? { group: agent.group } : {}),
    ...(agent.ephemeral ? { ephemeral: true as const } : {}),
    ...(agent.openTasks !== undefined ? { openTasks: agent.openTasks } : {}),
    ...(agent.lastTurnAt !== undefined ? { lastTurnAt: agent.lastTurnAt } : {}),
    ...(agent.runningAgents?.length ? { runningAgents: agent.runningAgents } : {}),
  }));

  const inbox: HumanInboxItem[] = snapshot.inbox.map((item) => {
    const base = {
      target: {
        environmentId,
        projectId: item.projectId,
        id: item.id,
        revision: item.revision,
        fingerprint: item.fingerprint,
      },
      // Canonical server identity, already scoped by kind; deduplication uses it.
      sourceId: item.id,
      title: item.title,
      context: item.context,
      askedBy: item.askedBy,
      ...(item.answerSummary ? { answerSummary: item.answerSummary } : {}),
      projectName: names.get(item.projectId) ?? "",
      ...(item.side ? { side: item.side } : {}),
      threadId: item.threadId,
      createdAt: item.createdAt,
      state: "open" as const,
      blocks: null,
    };
    return item.kind === "question"
      ? {
          ...base,
          kind: "question",
          questionId: item.id,
          ...(item.taskId ? { taskId: item.taskId } : {}),
          choices: todoChoices(item.todo, item.taskId, item.revision),
          allowReply: item.todo?.choices === undefined,
          ...(item.todo ? { todo: item.todo } : {}),
          ...(item.approvalPreview ? { approvalPreview: item.approvalPreview } : {}),
        }
      : (() => {
          const { sentence, raw } = describeDeliveryProblem(
            { cause: item.context, code: item.code, detail: item.detail, resetAt: item.resetAt },
            item.askedBy,
          );
          return {
            ...base,
            context: sentence,
            kind: "problem",
            fix:
              item.recovery?.kind === "action"
                ? { target: base.target, actionId: item.recovery.id, label: item.recovery.label }
                : null,
            ...(item.recovery?.kind === "instruction" ? { instruction: item.recovery.text } : {}),
            ...(raw ? { raw } : {}),
          };
        })();
  });

  const human: HumanSnapshot = {
    capturedAt: snapshot.capturedAt,
    freshness: complete ? "current" : "stale",
    projects,
    agents,
    inbox,
    health: { summary: snapshot.health.summary, problem: snapshot.health.problem, fix: null },
    firstRun: firstRunOf(snapshot.work.tasks, snapshot.outcomes),
  };

  const owner = (threadId: string | null, name: string, projectId: string) => ({
    environmentId,
    projectId,
    id: threadId ?? `unbound:${name}`,
    name,
  });
  const work: WorkSnapshot = {
    capturedAt: snapshot.capturedAt,
    freshness: "current",
    coverage: complete ? "complete" : "partial",
    projects: workProjects,
    tasks: snapshot.work.tasks.map((task) => ({
      target: {
        environmentId,
        projectId: task.ref.projectId,
        id: task.ref.taskId,
        revision: task.ref.revision,
        fingerprint: task.ref.fingerprint,
      },
      title: task.ref.title,
      projectName: names.get(task.ref.projectId) ?? "",
      owner: owner(task.ownerThreadId, task.ownerName, task.ref.projectId),
      ...(task.answerSummary ? { answerSummary: task.answerSummary } : {}),
      state: task.ref.state,
      dependencies: task.waitsFor.map((child) => ({
        kind: "task" as const,
        scope: { environmentId, projectId: child.projectId, id: child.taskId },
        title: child.title,
        ownerName: child.ownerName,
        state: child.state,
      })),
      waitReason: task.waitReason,
      waitingOn: task.ref.waitingOn,
      ...(task.ref.summary !== undefined ? { summary: task.ref.summary } : {}),
      ...(task.ref.updatedAt ? { updatedAt: task.ref.updatedAt } : {}),
      result: task.result,
      threadId: task.ownerThreadId,
    })),
    queues: snapshot.work.queues.map((queue) => {
      const byId = new Map(
        snapshot.work.tasks.map((task) => [`${task.ref.projectId}\u0000${task.ref.taskId}`, task]),
      );
      return {
        target: {
          environmentId,
          projectId: queue.projectId,
          id: `queue:${queue.ownerThreadId}`,
          revision: queue.revision,
          fingerprint: queue.fingerprint,
        },
        owner: owner(queue.ownerThreadId, queue.ownerName, queue.projectId),
        tasks: queue.tasks.flatMap((entry) => {
          const task = byId.get(`${entry.projectId}\u0000${entry.taskId}`);
          return task
            ? [
                {
                  environmentId,
                  projectId: entry.projectId,
                  id: entry.taskId,
                  revision: task.ref.revision,
                  fingerprint: task.ref.fingerprint,
                },
              ]
            : [];
        }),
        canReorder: false,
      };
    }),
  };

  const outcomes: OutcomeSnapshot = {
    capturedAt: snapshot.capturedAt,
    freshness: "current",
    projects,
    // The Board keeps every finished task, so history starts at the beginning; it is
    // incomplete only when a project's Board couldn't be read.
    coverage: {
      from: "1970-01-01T00:00:00.000Z",
      to: snapshot.capturedAt,
      complete,
    },
    outcomes: snapshot.outcomes.map((outcome) => ({
      environmentId,
      projectId: outcome.projectId,
      id: outcome.taskId,
      title: outcome.title,
      result: outcome.result,
      owner: outcome.owner,
      ...(outcome.ownerThreadId ? { ownerThreadId: outcome.ownerThreadId } : {}),
      completedAt: outcome.completedAt,
      ...(outcome.answerSummary ? { answerSummary: outcome.answerSummary } : {}),
      state: "done",
      evidence: [],
      verification: null,
    })),
  };
  return { human, work, outcomes };
}

/** The welcome task and the first pick, read from Work and Outcomes. */
function firstRunOf(
  tasks: ReadonlyArray<{
    readonly ref: {
      readonly taskId: string;
      readonly title: string;
      readonly state: HumanTaskRef["state"];
    };
    readonly result: string | null;
    readonly createdAt?: string;
  }>,
  outcomes: ReadonlyArray<{ readonly taskId: string; readonly completedAt: string }>,
): NonNullable<HumanSnapshot["firstRun"]> {
  const welcome = tasks.find((task) => task.ref.taskId === FIRST_WELCOME_TASK_ID);
  const pick = tasks.find((task) => task.ref.taskId === FIRST_NEXT_TASK_ID);
  return {
    welcome: welcome?.ref.state ?? null,
    createdAt: welcome?.createdAt ?? null,
    pick: pick
      ? {
          state: pick.ref.state,
          title: pick.ref.title,
          result: pick.result,
          completedAt:
            outcomes.find((outcome) => outcome.taskId === FIRST_NEXT_TASK_ID)?.completedAt ?? null,
        }
      : null,
  };
}
