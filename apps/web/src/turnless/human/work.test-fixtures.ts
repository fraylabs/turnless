/** Synthetic only; no application route/provider imports this module. */
import { snapshot, target } from "./human.test-fixtures";
import type { WorkOwner, WorkSnapshot, WorkTask } from "./work-ports";
export const workOwner: WorkOwner = {
  environmentId: "test-host",
  projectId: "test-app",
  id: "builder",
  name: "Builder",
};
export const workTask: WorkTask = {
  target: { ...target, id: "task-first", fingerprint: "first-1" },
  title: "Build the screens",
  summary: "Build the first release screen.",
  projectName: "Test app",
  owner: workOwner,
  state: "to-do",
  dependencies: [],
  waitReason: null,
  updatedAt: "2026-10-01T01:00:00Z",
  result: null,
  threadId: "builder",
};
export const workSnapshot: WorkSnapshot = {
  capturedAt: snapshot.capturedAt,
  freshness: "current",
  coverage: "complete",
  projects: snapshot.projects.map((project) => ({
    ...project,
    latestSummary: {
      taskId: "task-first",
      text: `${project.name} is ready for review.`,
      updatedAt: "2026-10-01T01:00:00Z",
    },
  })),
  tasks: [
    workTask,
    {
      ...workTask,
      target: { ...target, projectId: "test-site", id: "task-second", fingerprint: "second-1" },
      projectName: "Test site",
      title: "Publish the site after the review",
      dependencies: [
        {
          kind: "task",
          scope: { environmentId: "test-host", projectId: "test-app", id: "review" },
          title: "Review the site",
          ownerName: "Reviewer",
          state: "unfinished",
        },
      ],
    },
    {
      ...workTask,
      target: { ...target, id: "task-third", fingerprint: "third-1" },
      title:
        "Prepare a very long task title explaining the complete next action and keeping the name clear on narrow screens without losing useful context",
      dependencies: [
        {
          kind: "task",
          scope: { environmentId: "test-host", projectId: "test-app", id: "failed-dependency" },
          title: "Build the package",
          ownerName: "Builder",
          state: "failed",
        },
      ],
    },
    {
      ...workTask,
      target: { ...target, id: "running" },
      title: "Check the Inbox",
      state: "in-progress",
    },
    {
      ...workTask,
      target: { ...target, id: "waiting" },
      title: "Wait for the access answer",
      state: "waiting",
      waitReason: "Waiting on the project owner.",
    },
    {
      ...workTask,
      target: { ...target, id: "finished" },
      title: "Create the plan",
      state: "done",
      result: "The implementation plan is ready for review.",
    },
  ],
  queues: [
    {
      target: { ...target, id: "builder-queue", fingerprint: "queue-1" },
      owner: workOwner,
      tasks: [
        workTask.target,
        { ...target, projectId: "test-site", id: "task-second", fingerprint: "second-1" },
        { ...target, id: "task-third", fingerprint: "third-1" },
      ],
      canReorder: true,
    },
  ],
};
