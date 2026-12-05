import type { TurnlessHumanEvent, TurnlessHumanSnapshot } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { serverSnapshot } from "./snapshot.test-fixtures";
import { HumanContextReset, createHumanScreenPorts, questionTaskId } from "./snapshotPorts";
import { todoChoices } from "./snapshotAdapter";

const withEpoch = (epoch: string): TurnlessHumanSnapshot =>
  ({ ...serverSnapshot, context: { epoch } }) as TurnlessHumanSnapshot;

function source(snapshots: TurnlessHumanSnapshot[]) {
  let emit: (event: TurnlessHumanEvent) => void = () => {};
  const read = vi.fn(async () => snapshots.shift() ?? snapshots.at(-1)!);
  return {
    read,
    subscribe: vi.fn((onEvent: (event: TurnlessHumanEvent) => void) => {
      emit = onEvent;
      return () => {
        emit = () => {};
      };
    }),
    emit: (event: TurnlessHumanEvent) => emit(event),
  };
}
const signal = new AbortController().signal;

describe("createHumanScreenPorts", () => {
  it("serves Team, Work and Outcomes from one server read", async () => {
    const snapshots = source([withEpoch("e1")]);
    const ports = createHumanScreenPorts({
      environmentId: "env-1",
      source: snapshots,
      onContextReset: () => {},
    });
    const [human, work, outcomes] = await Promise.all([
      ports.human.read(signal),
      ports.work.read(signal),
      ports.outcomes.read(signal),
    ]);
    expect(snapshots.read).toHaveBeenCalledTimes(1);
    expect(human.agents).toHaveLength(3);
    expect(work.tasks).toHaveLength(3);
    expect(outcomes.outcomes).toHaveLength(1);
  });

  it("drops the old viewer's data when the authorization epoch changes", async () => {
    let now = 0;
    const onContextReset = vi.fn();
    const snapshots = source([withEpoch("e1"), withEpoch("e2")]);
    const ports = createHumanScreenPorts({
      environmentId: "env-1",
      source: snapshots,
      onContextReset,
      now: () => now,
    });
    await ports.human.read(signal);
    now += 5_000;
    await expect(ports.human.read(signal)).rejects.toBeInstanceOf(HumanContextReset);
    expect(onContextReset).toHaveBeenCalledTimes(1);
    // These ports stay dead; the caller replaces them.
    await expect(ports.work.read(signal)).rejects.toBeInstanceOf(HumanContextReset);
  });

  it("resets on a context-reset event and refreshes on an ordinary change", async () => {
    const onContextReset = vi.fn();
    const onChanged = vi.fn();
    const snapshots = source([withEpoch("e1")]);
    const ports = createHumanScreenPorts({
      environmentId: "env-1",
      source: snapshots,
      onContextReset,
    });
    await ports.human.read(signal);
    const unsubscribe = ports.human.subscribe(onChanged);
    snapshots.emit({ kind: "changed", epoch: "e1", revision: "r2" });
    expect(onChanged).toHaveBeenCalledTimes(1);
    snapshots.emit({ kind: "context-reset", epoch: "e1" });
    expect(onContextReset).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("is read-only: answering, fixing and reordering are refused without a request", async () => {
    const snapshots = source([withEpoch("e1")]);
    const ports = createHumanScreenPorts({
      environmentId: "env-1",
      source: snapshots,
      onContextReset: () => {},
    });
    await expect(ports.human.mutate("m1", {} as never)).rejects.toThrow("isn't connected");
    await expect(ports.work.reorder("m1", {} as never, [])).rejects.toThrow("isn't connected");
    expect(snapshots.read).not.toHaveBeenCalled();
  });
});

describe("answering from the Inbox", () => {
  it("sends the user's answer for the question's task at the offered version", async () => {
    const answer = vi.fn(async (input: { mutationId: string }) => ({
      mutationId: input.mutationId,
      status: "resolved" as const,
      explanation: "Answered.",
    }));
    const ports = createHumanScreenPorts({
      environmentId: "env-1",
      source: { ...source([withEpoch("e1")]), answer },
      onContextReset: () => {},
    });
    const target = {
      environmentId: "env-1",
      projectId: "p",
      id: "question:todo:a:1",
      revision: "1",
      fingerprint: "f",
    };
    const receipt = await ports.human.mutate("m-1", {
      kind: "answer-question",
      target,
      questionId: "question:todo:a:1",
      answer: "Done: I did this.",
    });
    expect(receipt.status).toBe("resolved");
    expect(answer).toHaveBeenCalledWith({
      mutationId: "m-1",
      projectId: "p",
      taskId: "todo:a",
      questionId: "question:todo:a:1",
      expectedVersion: 1,
      answer: "Done: I did this.",
    });
    expect(questionTaskId("delivery:x")).toBeNull();
  });

  it("offers one-tap answers that say exactly what the user chose", () => {
    const base = {
      why: null,
      where: null,
      userOnly: false,
      blocked: false,
      unblocks: 0,
      fromDelegates: false,
    };
    expect(
      todoChoices({ ...base, kind: "decision", recommendation: "Ship Friday" }).map((choice) => [
        choice.label,
        choice.answer,
      ]),
    ).toEqual([
      ["Approve", "Approved as recommended."],
      ["Decline", "Declined."],
    ]);
    expect(
      todoChoices({ ...base, kind: "action", recommendation: null }).map((c) => c.label),
    ).toEqual(["Done", "Can’t do this"]);
    expect(todoChoices(undefined)).toEqual([]);
  });
  it("offers Start this / Something else on the welcome's first question", () => {
    const todo = {
      kind: "decision" as const,
      recommendation: "Draft the landing page",
      why: null,
      where: null,
      userOnly: false,
      blocked: false,
      unblocks: 0,
      fromDelegates: false,
    };
    expect(todoChoices(todo, "turnless-first-next", "3").map((c) => c.label)).toEqual([
      "Approve",
      "Decline",
    ]);
    expect(todoChoices(todo, "turnless-first-next", "1")).toEqual([
      { label: "Start this", answer: "Start this.", recommended: true },
      { label: "Something else", answer: "", focusReply: true },
    ]);
  });
});

it("sends only the server-issued incident fix with its fingerprint", async () => {
  const fix = vi.fn(async (input: { mutationId: string }) => ({
    mutationId: input.mutationId,
    status: "resolved" as const,
    explanation: "Restarted.",
  }));
  const ports = createHumanScreenPorts({
    environmentId: "env",
    source: { ...source([withEpoch("e1")]), fix },
    onContextReset: () => {},
  });
  const result = await ports.human.mutate("m-fix", {
    kind: "fix",
    target: {
      environmentId: "env",
      projectId: "p",
      id: "delivery:session:agent:session",
      revision: "f",
      fingerprint: "f",
    },
    actionId: "session:agent",
  });
  expect(fix).toHaveBeenCalledWith({
    mutationId: "m-fix",
    projectId: "p",
    incidentId: "delivery:session:agent:session",
    fingerprint: "f",
    actionId: "session:agent",
  });
  expect(result.status).toBe("resolved");
});
