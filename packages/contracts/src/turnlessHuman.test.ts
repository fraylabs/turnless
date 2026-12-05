// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { TurnlessHumanAgent, TurnlessHumanInboxItem } from "./turnlessHuman.ts";

const problem = {
  kind: "problem",
  id: "delivery:undelivered:thread-1:undelivered",
  projectId: "project-1",
  taskId: "",
  revision: "r1",
  fingerprint: "r1",
  title: "Example Owner is stuck",
  context: "Example Owner hasn't received a message since 09:00 (2 attempts).",
  askedBy: "Example Owner",
  threadId: "thread-1",
  createdAt: "2026-10-09T09:00:00.000Z",
  fix: null,
  recovery: { kind: "action", id: "session:thread-1", label: "Restart agent" },
};
const agent = {
  projectId: "project-1",
  threadId: "thread-1",
  name: "Example Owner",
  role: "Owner",
  lifecycle: "active",
  execution: "idle",
  current: null,
  next: null,
  queuedCount: 0,
  lastActiveAt: null,
  humanWait: null,
  problem: {
    reason: problem.context,
    incidentId: problem.id,
    projectId: "project-1",
    fix: problem.recovery,
  },
};
const raw = { code: "turnless-server-connecting", detail: "turnless-server-connecting" };

describe("human snapshot problems", () => {
  it("keeps an Inbox problem's code and raw detail, and decodes items without them", () => {
    const decode = Schema.decodeUnknownSync(TurnlessHumanInboxItem);
    expect(decode(problem)).toEqual(problem);
    expect(decode({ ...problem, ...raw })).toEqual({ ...problem, ...raw });
  });

  it("keeps an agent problem's code and raw detail, and decodes problems without them", () => {
    const decode = Schema.decodeUnknownSync(TurnlessHumanAgent);
    expect(decode(agent)).toEqual(agent);
    const coded = { ...agent, problem: { ...agent.problem, ...raw } };
    expect(decode(coded)).toEqual(coded);
  });
});
