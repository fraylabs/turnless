/** Synthetic only. Never import this module from a production route or adapter. */
import type { HumanAgent, HumanInboxItem, HumanSnapshot, HumanTarget } from "./ports";
export const target: HumanTarget = {
  environmentId: "test-host",
  projectId: "test-app",
  id: "test-question",
  revision: "1",
  fingerprint: "test-fingerprint",
};
export const agent: HumanAgent = {
  environmentId: "test-host",
  projectId: "test-app",
  id: "builder",
  name: "Builder",
  role: "App builder",
  lifecycle: "active",
  execution: "idle",
  current: null,
  next: null,
  queuedCount: 0,
  lastActiveAt: "2026-10-01T01:00:00Z",
  startedAt: null,
  humanWait: null,
  waitReason: null,
  problem: null,
};
export const question: Extract<HumanInboxItem, { kind: "question" }> = {
  target,
  sourceId: "test-question",
  kind: "question",
  questionId: "test-question",
  title: "Choose the report format",
  context: "The report will use your selected format.",
  askedBy: "Builder",
  projectName: "Test app",
  threadId: "builder",
  createdAt: "2026-10-01T01:00:00Z",
  state: "open",
  blocks: null,
  choices: [{ label: "Short", answer: "Short", recommended: true }],
  allowReply: true,
};
export const snapshot: HumanSnapshot = {
  capturedAt: "2026-10-01T01:00:00Z",
  freshness: "current",
  projects: [
    { environmentId: "test-host", projectId: "test-app", name: "Test app" },
    { environmentId: "test-host", projectId: "test-site", name: "Test site" },
  ],
  agents: [
    {
      ...agent,
      id: "working",
      name: "Working builder",
      execution: "running",
      current: {
        environmentId: "test-host",
        projectId: "test-app",
        id: "work",
        title: "Build the Team screen",
        projectName: "Test app",
        state: "in-progress",
      },
    },
    agent,
    {
      ...agent,
      id: "waiting",
      name: "Operator",
      humanWait: {
        reason: "Choose the report format",
        inboxTarget: {
          environmentId: target.environmentId,
          projectId: target.projectId,
          id: target.id,
        },
      },
    },
    {
      ...agent,
      id: "stuck",
      name: "Stopped builder",
      problem: { reason: "Its session stopped after an error.", fix: null },
    },
    { ...agent, id: "off", name: "Archived builder", lifecycle: "off" },
    {
      ...agent,
      projectId: "test-site",
      id: "site",
      name: "Site builder",
      waitReason: "Waiting for subscription quota until 18:00.",
    },
  ],
  inbox: [question],
  health: { summary: "Delivery running", problem: false, fix: null },
};
