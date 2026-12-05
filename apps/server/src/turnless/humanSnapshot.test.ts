// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - real local SQLite fixture.
import * as Effect from "effect/Effect";
import * as Data from "effect/Data";
import { BoardViewService } from "../board/BoardViewService.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ServerRuntimeStartup } from "../serverRuntimeStartup.ts";
import { make as makeHuman } from "./HumanSnapshotService.ts";
import { DeliveryProblemMap } from "../coordination/DeliveryProblems.ts";
import { executeCommand } from "../../../../turnless/modules/coordination/commands.mjs";
import { describe, expect, it } from "@effect/vitest";
import type { OrchestrationThreadShell } from "@t3tools/contracts";
import { BoardStore, openExistingBoardStore } from "@turnless/board-engine";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { installCoordinationSource } from "../../../../turnless/modules/coordination/source-schema.mjs";
import { installIssueSchema } from "../../../../turnless/modules/coordination/issues.mjs";
import { installWorkflowSchema } from "../../../../turnless/modules/coordination/workflow-drafts.mjs";
import {
  installGroupSchema,
  installRosterSchema,
} from "../../../../turnless/modules/coordination/roster.mjs";
import {
  endAgentRun,
  recordAgentRun,
  recordEphemeralWorker,
} from "../../../../turnless/modules/coordination/ephemeral-workers.mjs";
import {
  answerHumanTask,
  assignTask,
  bindTaskMembers,
  disposeTask,
  installTaskSchema,
  setTaskProjectEnabled,
} from "../../../../turnless/modules/coordination/tasks.mjs";
import {
  beginDelivery,
  bindDeliveryTurn,
} from "../../../../turnless/modules/coordination/delivery.mjs";
import {
  BoardFactsUnavailable,
  buildHumanSnapshot,
  inboxHealthOf,
  isStaleFirstRunPrompt,
  readBoardFacts,
  type StoreWideReads,
  UNSUPPORTED_FACTS,
} from "./humanSnapshot.ts";

const T0 = "2026-10-01T01:00:00.000Z";
// Tasks are stamped with the real clock; read well past the delivery stall window.
const LATER = Date.parse("2099-10-01T00:00:00.000Z");

const shell = (
  id: string,
  projectId: string,
  options: { running?: boolean; archived?: boolean } = {},
) =>
  ({
    id,
    projectId,
    title: id,
    archivedAt: options.archived ? T0 : null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    backgroundLiveness: null,
    latestUserMessageAt: null,
    latestTurn: null,
    updatedAt: T0,
    session: options.running
      ? { status: "running", activeTurnId: `${id}-turn`, updatedAt: T0 }
      : { status: "ready", activeTurnId: null, updatedAt: T0 },
  }) as unknown as OrchestrationThreadShell;

/**
 * A real Board with the task schema, built through the engine's own task functions:
 * one working task, two queued in delivery order, one waiting on a human, one done,
 * and queued work for an archived agent (a confirmed route-missing incident).
 */
function board(projectId: string) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "human-snapshot-"));
  const path = NodePath.join(dir, "board.sqlite");
  const store = new BoardStore({ path });
  store.register(
    ["lead", "builder", "retired"].map((id) => ({ id, title: id[0]!.toUpperCase() + id.slice(1) })),
  );
  installCoordinationSource(store);
  installTaskSchema(store);
  installRosterSchema(store);
  setTaskProjectEnabled(store, projectId, true);
  bindTaskMembers(store, projectId, [
    { actor: "lead", nativeThreadId: "t-lead" },
    { actor: "builder", nativeThreadId: "t-builder" },
    { actor: "retired", nativeThreadId: "t-retired" },
  ]);
  for (const [thread, reportsTo] of [
    ["t-lead", null],
    ["t-builder", "t-lead"],
  ])
    store.db
      .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,'Builder',?,'active',1)")
      .run(projectId, thread, reportsTo);
  const threads = [
    shell("t-lead", projectId, { running: true }),
    shell("t-builder", projectId),
    shell("t-retired", projectId, { archived: true }),
    shell("t-plain-chat", projectId),
  ];
  const lead = {
    actor: "lead",
    projectId,
    nativeThreadId: "t-lead",
    memberIds: ["lead", "builder", "retired"],
    rosterAdministrators: ["t-lead"],
    rosterThreads: threads,
  };
  const assign = (id: string, owner: string, title: string) =>
    assignTask(store, lead, {
      id,
      key: `assign-${id}`,
      owner,
      title,
      body: `${title}.`,
      summary: `${title}.`,
    });
  const start = (id: string) => {
    beginDelivery(store, `task:${id}:1`);
    bindDeliveryTurn(store, `task:${id}:1`, `${id}-turn`);
  };
  const builder = { actor: "builder", projectId };
  assign("ship", "builder", "Ship the release");
  start("ship");
  disposeTask(store, builder, {
    id: "ship",
    key: "done-ship",
    expectedVersion: 1,
    disposition: "done",
    result: "Released to the test channel.",
  });
  assign("build", "builder", "Build the Inbox");
  start("build");
  assign("docs", "builder", "Write the docs");
  assign("polish", "builder", "Polish the sidebar");
  assign("ask", "lead", "Choose the name");
  start("ask");
  disposeTask(
    store,
    { actor: "lead", projectId },
    {
      id: "ask",
      key: "wait-ask",
      expectedVersion: 1,
      disposition: "waiting",
      question: "Which product name should we use?",
      answerer: "human",
    },
  );
  assign("orphan", "retired", "Archive the old site");
  store.close();
  return { path, threads };
}

const readOnly = <A>(path: string, use: (store: BoardStore) => A): A => {
  const store = openExistingBoardStore({ path, readOnly: true });
  try {
    return use(store);
  } finally {
    store.close();
  }
};
const digest = (path: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");

describe("readBoardFacts", () => {
  it.each([
    [
      "draft",
      1,
      "Refund button — Ok this issue?",
      "Publish to sample/refunds (repository 1)\n\nRefund button\n\n## Wanted\n\nA refund button",
    ],
    ["send", 2, "Refund button — Send to the tech lead", "Please review."],
    [
      "lead",
      3,
      "Refund button — Tech lead said yes?",
      "https://demo:made-up-pass@example.test/response",
    ],
    [
      "open",
      4,
      "Refund button — Ok this PR?",
      "sample/refunds · refund-feature\nRevision 1234567\n\nAdd refund\n\nA patch.",
    ],
    [
      "merge",
      7,
      "Refund button — Merge?",
      "sample/refunds · refund-feature\nPR #7 · approved revision 1234567",
    ],
  ] as const)(
    "400 %s projects an approval stored in the old format",
    (kind, index, title, text) => {
      const { path, threads } = board("p");
      const store = openExistingBoardStore({ path, readOnly: false });
      const repository = { slug: "sample/refunds", id: "1" };
      const head = "1234567890".repeat(4);
      const body = "## Wanted\n\nA refund button\n\n<!-- turnless-publication:fixture -->";
      const draftContext = `Publish to sample/refunds (repository 1)\n\nRefund button\n\n${body}`;
      const candidate = {
        head,
        title: "Add refund",
        body: "A patch.\n\n<!-- turnless-pr:fixture -->",
        marker: "<!-- turnless-pr:fixture -->",
      };
      const source = "https://demo:made-up-pass@example.test/response";
      const contexts = {
        draft: "Review the private issue draft.",
        send: "Please review.",
        lead: source,
        open: `Open in sample/refunds from sample/refunds:refund-feature at ${head}\n\n${candidate.title}\n\n${candidate.body}`,
        merge: `PR #7 · approved revision ${head}`,
      };
      const preview = {
        draft: {
          markdown: "Publish to sample/refunds (repository 1)\n\n## Wanted\n\nA refund button",
          copyText: draftContext,
        },
        send: undefined,
        lead: {
          copyText: source,
          link: {
            href: "https://demo:••••@example.test/response",
            label: "View the tech lead’s response",
          },
        },
        open: {
          copyText: contexts.open,
          link: {
            href: `https://github.com/sample/refunds/compare/${head}`,
            label: "View changes",
          },
        },
        merge: {
          copyText: contexts.merge,
          link: { href: "https://github.com/sample/refunds/pull/7/files", label: "View changes" },
        },
      };
      try {
        installIssueSchema(store);
        installWorkflowSchema(store);
        store.db
          .prepare(
            `INSERT INTO turnless_issues (number,id,project_id,title,body,opener,opener_name,opener_project,state,opened_at,updated_at)
         VALUES (1,'refund','p','Refund button','A draft','lead','Lead','p','open',?,?)`,
          )
          .run(T0, T0);
        store.db
          .prepare(
            `INSERT INTO turnless_item_events (id,issue,kind,actor,actor_name,body,data,created_at)
         VALUES ('step',1,'step.started','lead','Lead','',?,?)`,
          )
          .run(
            JSON.stringify({
              index,
              workflow: {
                steps: [
                  { kind: "ownerYes" },
                  { kind: "ownerYes" },
                  { kind: "outsideYes" },
                  { kind: "ownerYes" },
                  { kind: "conditions" },
                  { kind: "outsideYes" },
                  { kind: "ownerYes" },
                ],
              },
              repository,
              headRepository: repository,
              headRef: "refund-feature",
            }),
            T0,
          );
        store.db
          .prepare(
            "INSERT INTO turnless_workflow_drafts (id,author,owner,payload,version) VALUES ('draft','lead','lead',?,1)",
          )
          .run(JSON.stringify({ repository, title: "Refund button", publicBody: body }));
        store.db
          .prepare(
            "UPDATE turnless_tasks SET question=json_set(question,'$.text',?) WHERE id='ask'",
          )
          .run(contexts[kind]);
        store.db
          .prepare("INSERT INTO turnless_workflow_questions VALUES ('ask',?,?)")
          .run(
            kind === "draft" ? "draft" : "step",
            JSON.stringify(
              kind === "draft"
                ? { id: "draft", version: 1, privateContext: draftContext }
                : { issue: 1, index, source, candidate, pr: 7, head },
            ),
          );
      } finally {
        store.close();
      }
      const before = digest(path);
      const facts = readOnly(path, (read) => readBoardFacts(read, "p", threads, LATER));
      const task = facts.tasks.find(({ id }) => id === "ask");
      expect(task?.title).toBe(title);
      expect(task?.question?.text).toBe(text);
      expect(task?.question?.approvalPreview).toEqual(preview[kind]);
      expect(digest(path)).toBe(before);
    },
  );

  it("reads a real Board without changing it", () => {
    const { path, threads } = board("p");
    const before = digest(path);
    readOnly(path, (store) => readBoardFacts(store, "p", threads, LATER));
    expect(digest(path)).toBe(before);
    // A WAL reader may create SQLite's own sidecars, but nothing is written to them.
    const wal = `${path}-wal`;
    if (NodeFS.existsSync(wal)) expect(NodeFS.statSync(wal).size).toBe(0);
    expect(
      NodeFS.readdirSync(NodePath.dirname(path)).filter((name) => !/-(wal|shm)$/.test(name)),
    ).toEqual(["board.sqlite"]);
  });

  it("lists active roster agents only, never plain or retired chats", () => {
    const { path, threads } = board("p");
    const facts = readOnly(path, (store) => readBoardFacts(store, "p", threads, LATER));
    expect(facts.tasks.find((task) => task.id === "ask")?.summary).toBe("Choose the name.");
    expect(facts.latestSummary).toMatchObject({
      taskId: expect.any(String),
      text: expect.any(String),
      updatedAt: expect.any(String),
    });
    expect(facts.members.map((member) => member.threadId).toSorted()).toEqual([
      "t-builder",
      "t-lead",
    ]);
    expect(facts.members.find((member) => member.threadId === "t-retired")).toBeUndefined();
    expect(facts.members.find((member) => member.threadId === "t-builder")?.reportsTo).toBe(
      "t-lead",
    );
  });

  it("projects sharing one Board file read its history once per pass, with the same facts", () => {
    const { path, threads } = board("p");
    const write = openExistingBoardStore({ path, readOnly: false });
    const ask = write.db
      .prepare("SELECT version, question FROM turnless_tasks WHERE id='ask'")
      .get() as {
      version: number;
      question: string;
    };
    answerHumanTask(write, "p", {
      id: "ask",
      key: "answer-ask",
      expectedVersion: ask.version,
      questionId: JSON.parse(ask.question).id,
      answer: "Turnless",
    });
    write.db.prepare("INSERT INTO turnless_task_links VALUES('docs','build')").run();
    // A second project on the same file, as the company Board holds many.
    write.db
      .prepare("UPDATE turnless_tasks SET project_id='q' WHERE id IN ('docs','polish')")
      .run();
    write.close();
    readOnly(path, (store) => {
      const projects = ["p", "q"];
      const alone = projects.map((id) => readBoardFacts(store, id, threads, LATER));
      // The link is (child, parent): build in p delegates docs, now in q.
      expect(alone[0]!.tasks.find((task) => task.id === "build")?.childIds).toEqual(["docs"]);
      expect(alone[0]!.tasks.some((task) => task.id === "docs")).toBe(false);
      const prepare = store.db.prepare.bind(store.db);
      let historyScans = 0;
      store.db.prepare = ((sql: string) => {
        if (sql.includes("kind='task-answer'")) historyScans += 1;
        return prepare(sql);
      }) as typeof store.db.prepare;
      const shared: StoreWideReads = new WeakMap();
      const together = projects.map((id) => readBoardFacts(store, id, threads, LATER, shared));
      store.db.prepare = prepare;
      expect(historyScans).toBe(1);
      expect(together).toEqual(alone);
    });
  });

  it("never lists a rosterless Board's chats as team members", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "human-snapshot-rosterless-"));
    const path = NodePath.join(dir, "board.sqlite");
    const store = new BoardStore({ path });
    store.register([{ id: "cos", title: "CoS" }]);
    installCoordinationSource(store);
    installTaskSchema(store);
    store.close();
    const threads = [
      shell("t-cos", "m"),
      shell("t-old", "m", { archived: true }),
      shell("t-other", "p"),
    ];
    const facts = readOnly(path, (read) => readBoardFacts(read, "m", threads, LATER));
    expect(facts.members).toEqual([]);
  });

  it("keeps queued work in delivery order", () => {
    const { path, threads } = board("p");
    const facts = readOnly(path, (store) => readBoardFacts(store, "p", threads, LATER));
    const order = [...facts.queueOrder].toSorted((a, b) => a[1] - b[1]).map(([id]) => id);
    expect(order).toEqual(["docs", "polish", "orphan"]);
    expect(facts.incidents).toEqual([]);
  });

  it("uses the Board's current wait record and includes linked blockers from another project", () => {
    const { path, threads } = board("p");
    const store = openExistingBoardStore({ path, readOnly: false });
    try {
      let version = 2;
      const waiting = (table: string, columns: string, values: unknown[]) => {
        store.db.prepare("DELETE FROM turnless_task_job_waits WHERE task_id='build'").run();
        store.db.prepare("DELETE FROM turnless_task_message_waits WHERE task_id='build'").run();
        store.db.prepare("DELETE FROM turnless_task_task_waits WHERE task_id='build'").run();
        store.db.prepare("DELETE FROM turnless_task_child_waits WHERE parent_id='build'").run();
        store.db
          .prepare("UPDATE turnless_tasks SET state='waiting',version=? WHERE id='build'")
          .run(version);
        store.db
          .prepare(`INSERT INTO ${table} VALUES(${columns})`)
          .run("build", version, ...values);
        const facts = readBoardFacts(store, "p", threads, LATER);
        const task = facts.tasks.find((item) => item.id === "build");
        if (!task) throw new Error("waiting task missing from Board snapshot");
        version++;
        return task;
      };

      expect(waiting("turnless_task_task_waits", "?,?,?", ["ship"]).waitingOn).toMatchObject({
        kind: "task",
        id: "ship",
        label: "Ship the release",
      });
      expect(waiting("turnless_task_message_waits", "?,?,?,?", ["lead", null]).waitingOn).toMatchObject({
        kind: "seat",
        id: "t-lead",
        label: "Lead",
      });
      expect(
        waiting("turnless_task_job_waits", "?,?,?", ["rj-20261023-ab12"]).waitingOn,
      ).toMatchObject({
        kind: "job",
        id: "rj-20261023-ab12",
        label: "Boat job rj-20261023-ab12",
      });

      store.db.prepare("INSERT INTO turnless_task_links VALUES('docs','build')").run();
      store.db.prepare("UPDATE turnless_tasks SET project_id='other' WHERE id='docs'").run();
      const parent = waiting("turnless_task_child_waits", "?,?", []);
      expect(parent.waitingOn).toMatchObject({ kind: "children", label: "its delegated tasks" });
      expect(parent.children).toContainEqual(
        expect.objectContaining({
          projectId: "other",
          id: "docs",
          title: "Write the docs",
          ownerTitle: "Builder",
        }),
      );
      const snapshot = buildHumanSnapshot({
        epoch: "e1",
        capturedAt: T0,
        projects: [
          { projectId: "p", name: "Product", facts: readBoardFacts(store, "p", threads, LATER) },
        ],
        threads,
        deliveryStatus: undefined,
      });
      if (snapshot.status !== "ready") throw new Error("expected a ready snapshot");
      const work = snapshot.work.tasks.find((item) => item.ref.taskId === "build");
      expect(work?.ref.waitingOn).toBe("Builder: Write the docs");
      expect(work?.waitsFor).toContainEqual({
        projectId: "other",
        taskId: "docs",
        title: "Write the docs",
        ownerName: "Builder",
        state: "unfinished",
      });
    } finally {
      store.close();
    }
  });

  it("reads a quiet park's outside event from durable task history", () => {
    const { path, threads } = board("p");
    const store = openExistingBoardStore({ path, readOnly: false });
    try {
      const nextAction = "Inspect after the outside artifact arrives.";
      disposeTask(store, { actor: "builder", projectId: "p" }, {
        id: "build", key: "outside-event", expectedVersion: 1,
        disposition: "waiting", nextAction,
      });
      const facts = readBoardFacts(store, "p", threads, LATER);
      expect(facts.tasks.find(task => task.id === "build")?.waitingOn).toMatchObject({
        kind: "event", label: nextAction,
      });
      const snapshot = buildHumanSnapshot({
        epoch: "e1", capturedAt: new Date(LATER).toISOString(),
        projects: [{ projectId: "p", name: "Product", facts }],
        threads, deliveryStatus: undefined,
      });
      if (snapshot.status !== "ready") throw new Error("expected a ready snapshot");
      const work = snapshot.work.tasks.find(task => task.ref.taskId === "build");
      expect(work?.ref.waitingOn).toBe(nextAction);
      expect(work?.waitReason).toBe(nextAction);
    } finally { store.close(); }
  });

  it("refuses a board whose task records are incomplete instead of guessing", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "human-snapshot-partial-"));
    const path = NodePath.join(dir, "board.sqlite");
    const store = new BoardStore({ path });
    store.register([{ id: "lead", title: "Lead" }]);
    installCoordinationSource(store);
    installTaskSchema(store);
    store.db.exec("DROP TABLE turnless_task_events");
    store.close();
    expect(() => readOnly(path, (read) => readBoardFacts(read, "p", [], LATER))).toThrow(
      BoardFactsUnavailable,
    );
  });
});

describe("buildHumanSnapshot", () => {
  const chainTask = (input: {
    id: string;
    projectId?: string;
    title: string;
    owner: string;
    ownerTitle: string;
    ownerThreadId?: string;
    state?: "queued" | "working" | "waiting" | "done";
    waitingOn?: {
      kind: "human" | "seat" | "task" | "job" | "children" | "event" | "unknown";
      id: string;
      label: string;
    } | null;
    children?: Array<{
      projectId: string;
      id: string;
      title: string;
      ownerTitle: string;
      state: "queued" | "working" | "waiting" | "done";
    }>;
    question?: { answerer: string; text: string };
  }) => ({
    id: input.id,
    projectId: input.projectId ?? "p",
    title: input.title,
    summary: null,
    owner: input.owner,
    ownerTitle: input.ownerTitle,
    ownerThreadId: input.ownerThreadId ?? input.owner,
    childIds: (input.children ?? []).map((child) => child.id),
    children: input.children ?? [],
    waitingOn: input.waitingOn ?? null,
    state: input.state ?? "waiting",
    version: 1,
    question: input.question
      ? {
          id: `question:${input.id}:1`,
          text: input.question.text,
          answerer: input.question.answerer,
          todo: {
            kind: "action" as const,
            recommendation: null,
            why: null,
            where: null,
            userOnly: true,
            blocked: false,
          },
        }
      : null,
    result: null,
    updatedAt: T0,
  });

  const resolveWaitingChain = (chain: ReturnType<typeof chainTask>[]) => {
    const facts = {
      members: [],
      tasks: chain,
      queueOrder: new Map(),
      incidents: [],
    } as unknown as NonNullable<
      Parameters<typeof buildHumanSnapshot>[0]["projects"][number]["facts"]
    >;
    const snapshot = buildHumanSnapshot({
      epoch: "e1",
      capturedAt: T0,
      projects: [{ projectId: "p", name: "Product", facts }],
      threads: [],
      deliveryStatus: undefined,
    });
    if (snapshot.status !== "ready") throw new Error("expected a ready snapshot");
    return snapshot.work.tasks.find((entry) => entry.ref.taskId === chain[0]!.id)!.ref.waitingOn;
  };

  it("labels each Inbox item with its side only while there is more than one Board", () => {
    const factsOf = (task: ReturnType<typeof chainTask>) =>
      ({ members: [], tasks: [task], queueOrder: new Map(), incidents: [] }) as unknown as NonNullable<
        Parameters<typeof buildHumanSnapshot>[0]["projects"][number]["facts"]
      >;
    const ask = (id: string, projectId: string) =>
      chainTask({
        id,
        projectId,
        title: `Question ${id}`,
        owner: `owner-${id}`,
        ownerTitle: `Owner ${id}`,
        question: { answerer: "human", text: `Answer ${id}` },
      });
    const snapshot = buildHumanSnapshot({
      epoch: "e1",
      capturedAt: T0,
      projects: [
        { projectId: "f", name: "Acme project", side: "Acme", facts: factsOf(ask("fq", "f")) },
        { projectId: "m", name: "Northwind project", side: "Northwind", facts: factsOf(ask("mq", "m")) },
      ],
      threads: [],
      deliveryStatus: undefined,
    });
    if (snapshot.status !== "ready") throw new Error("expected a ready snapshot");
    expect(
      Object.fromEntries(snapshot.inbox.map((item) => [item.taskId, item.side])),
    ).toEqual({ fq: "Acme", mq: "Northwind" });
    const single = buildHumanSnapshot({
      epoch: "e1",
      capturedAt: T0,
      projects: [{ projectId: "f", name: "Acme project", facts: factsOf(ask("fq", "f")) }],
      threads: [],
      deliveryStatus: undefined,
    });
    if (single.status !== "ready") throw new Error("expected a ready snapshot");
    expect(single.inbox[0]).not.toHaveProperty("side");
  });

  it("shows an outside-event park on the Work card even when it has child tasks", () => {
    expect(resolveWaitingChain([chainTask({
      id: "outside-event", title: "Inspect artifact", owner: "builder", ownerTitle: "Builder",
      waitingOn: { kind: "event", id: "outside-event", label: "Inspect after the public artifact arrives." },
      children: [{ projectId: "p", id: "child", title: "Earlier work", ownerTitle: "Worker", state: "done" }],
    })])).toBe("Inspect after the public artifact arrives.");
  });

  it.each([
    [
      "the Expo approval",
      [
        chainTask({
          id: "expo-root",
          title: "Still waiting on Alex's Expo approval",
          owner: "lead",
          ownerTitle: "Team lead",
          waitingOn: { kind: "task", id: "expo-infra", label: "Expo setup" },
        }),
        chainTask({
          id: "expo-infra",
          title: "Prepare Expo setup",
          owner: "infra",
          ownerTitle: "Infrastructure",
          ownerThreadId: "infra-thread",
          waitingOn: { kind: "human", id: "human", label: "Human" },
          question: { answerer: "human", text: "Approve Expo free-plan terms" },
        }),
      ],
      "Human: Approve Expo free-plan terms",
    ],
    [
      "the analytics approval",
      [
        chainTask({
          id: "analytics-root",
          title: "Analytics setup is waiting for Alex",
          owner: "lead",
          ownerTitle: "Team lead",
          waitingOn: { kind: "seat", id: "infra-thread", label: "Infrastructure" },
        }),
        chainTask({
          id: "analytics-infra",
          title: "Configure analytics",
          owner: "infra",
          ownerTitle: "Infrastructure",
          ownerThreadId: "infra-thread",
          waitingOn: { kind: "human", id: "human", label: "Human" },
          question: { answerer: "human", text: "Approve the analytics data plan" },
        }),
      ],
      "Human: Approve the analytics data plan",
    ],
    [
      "the Chrome Web Store passkeys chain",
      [
        chainTask({
          id: "chrome-root",
          title: "Publish Chrome Web Store listing",
          owner: "lead",
          ownerTitle: "Team lead",
          waitingOn: { kind: "task", id: "passkeys", label: "Submit ActAs Passkeys" },
        }),
        chainTask({
          id: "passkeys",
          title: "Submit ActAs Passkeys",
          owner: "actas",
          ownerTitle: "ActAs Owner",
          waitingOn: { kind: "task", id: "passkeys-human", label: "Apple account setup" },
        }),
        chainTask({
          id: "passkeys-human",
          title: "Create Apple account",
          owner: "infra",
          ownerTitle: "Infrastructure",
          waitingOn: { kind: "human", id: "human", label: "Human" },
          question: { answerer: "human", text: "Create the Apple account" },
        }),
      ],
      "Human: Create the Apple account",
    ],
  ])("follows task and seat waits to %s", (_label, chain, expected) => {
    expect(resolveWaitingChain(chain)).toBe(expected);
  });

  it("breaks a cyclic waitForTask chain and names a task in the cycle", () => {
    expect(
      resolveWaitingChain([
        chainTask({
          id: "cycle-root",
          title: "Review release",
          owner: "lead",
          ownerTitle: "Team lead",
          waitingOn: { kind: "task", id: "cycle-child", label: "Build release" },
        }),
        chainTask({
          id: "cycle-child",
          title: "Build release",
          owner: "infra",
          ownerTitle: "Infrastructure",
          waitingOn: { kind: "task", id: "cycle-root", label: "Review release" },
        }),
      ]),
    ).toBe("Team lead: Review release");
  });

  it("removes a stale First Run prompt from the Inbox and Team attention", () => {
    const { path, threads } = board("p");
    const facts = readOnly(path, (store) => readBoardFacts(store, "p", threads, LATER));
    const prompt = facts.tasks.find((task) => task.id === "ask");
    if (!prompt) throw new Error("expected the human question fixture");
    const projectFacts = {
      ...facts,
      tasks: [
        ...facts.tasks.filter((task) => task.id !== prompt.id),
        {
          ...prompt,
          id: "turnless-first-next",
          title: "What should we do first?",
          createdAt: "2026-10-01T00:00:00.000Z",
        },
      ],
    };
    const snapshot = buildHumanSnapshot({
      epoch: "e1",
      capturedAt: T0,
      projects: [{ projectId: "p", name: "Product", facts: projectFacts }],
      threads,
      deliveryStatus: undefined,
    });
    if (snapshot.status !== "ready") throw new Error("expected a ready snapshot");
    expect(snapshot.inbox).not.toContainEqual(
      expect.objectContaining({ title: "What should we do first?" }),
    );
    expect(snapshot.agents.find((agent) => agent.threadId === "t-lead")?.humanWait).toBeNull();
  });

  it("retires the unanswered First Run prompt after newer project work arrives", () => {
    const prompt = { id: "turnless-first-next", createdAt: "2026-10-01T00:00:00Z" };
    expect(isStaleFirstRunPrompt(prompt, [prompt])).toBe(false);
    expect(
      isStaleFirstRunPrompt(prompt, [
        prompt,
        { id: "turnless-first-welcome", createdAt: "2026-10-02T00:00:00Z" },
      ]),
    ).toBe(false);
    expect(
      isStaleFirstRunPrompt(prompt, [
        prompt,
        { id: "real-work", createdAt: "2026-10-02T00:00:00Z" },
      ]),
    ).toBe(true);
    expect(
      isStaleFirstRunPrompt({ id: "turnless-first-next", createdAt: "not a date" }, [
        { id: "real-work", createdAt: "2026-10-02T00:00:00Z" },
      ]),
    ).toBe(false);
  });

  const snapshotOf = (
    projects: Parameters<typeof buildHumanSnapshot>[0]["projects"],
    threads: OrchestrationThreadShell[],
  ) =>
    buildHumanSnapshot({
      epoch: "e1",
      capturedAt: T0,
      projects,
      threads,
      deliveryStatus: undefined,
    });
  const ready = () => {
    const { path, threads } = board("p");
    const facts = readOnly(path, (store) => readBoardFacts(store, "p", threads, LATER));
    const snapshot = snapshotOf([{ projectId: "p", name: "Product", facts }], threads);
    if (snapshot.status !== "ready") throw new Error("expected a ready snapshot");
    return snapshot;
  };

  it.each(["held", "hung", "stuck", "session", "refused", "readiness", "loop"])(
    "projects exactly one %s incident from the detector, preserves identity, and clears on recovery",
    (cause) => {
      const { path, threads } = board("p");
      const facts = readOnly(path, (store) => readBoardFacts(store, "p", threads, LATER));
      const problems = new DeliveryProblemMap(() => T0);
      const key = `${cause}:t-builder`;
      problems.set(key, {
        cause: "Builder cannot continue",
        fix: { id: "session:t-builder", label: "Restart session" },
      });
      const build = () => {
        const problem = problems.get(key);
        const result = buildHumanSnapshot({
          epoch: "e",
          capturedAt: T0,
          threads,
          projects: [{ projectId: "p", name: "Project", facts }],
          deliveryStatus: {
            state: "problem",
            heartbeat: 1,
            problems: problem ? [problem, problem] : [],
          },
        });
        if (result.status !== "ready") throw new Error("not ready");
        return result;
      };
      const first = build();
      expect(first.inbox.filter((i) => i.kind === "problem")).toHaveLength(1);
      expect(first.inbox.find((i) => i.kind === "problem")).toMatchObject({
        context: "Builder cannot continue",
        fix: null,
        recovery: { kind: "action", id: "session:t-builder", label: "Restart session" },
      });
      expect(first.agents.find((a) => a.threadId === "t-builder")?.problem?.fix).toEqual({
        kind: "action",
        id: "session:t-builder",
        label: "Restart session",
      });
      problems.set(key, {
        cause: "Builder cannot continue",
        fix: { id: "session:t-builder", label: "Restart session" },
      });
      expect(build().inbox).toEqual(first.inbox);
      problems.set(key, {
        cause: "Builder has made no progress for 11 minutes",
        fix: { id: "session:t-builder", label: "Restart session" },
      });
      expect(build().inbox[0]?.fingerprint).toBe(first.inbox[0]?.fingerprint);
      problems.delete(key);
      expect(build().inbox.filter((i) => i.kind === "problem")).toEqual([]);
      expect(build().agents.find((a) => a.threadId === "t-builder")?.problem).toBeNull();
    },
  );
  it("shows an agent whose work isn't arriving, as idle, even with a To-do waiting on the user", () => {
    const { path, threads } = board("p");
    const facts = readOnly(path, (store) => readBoardFacts(store, "p", threads, LATER));
    // Lead owns a To-do waiting on the user, and its latest message never started.
    Object.assign(
      threads.find((t) => t.id === "t-lead")!,
      {
        latestUserMessageAt: "2026-10-01T02:00:00.000Z",
        latestTurn: {
          turnId: "old",
          state: "completed",
          requestedAt: T0,
          startedAt: T0,
          completedAt: T0,
        },
        session: { status: "ready", activeTurnId: null, updatedAt: T0 },
      },
    );
    const problems = new DeliveryProblemMap(() => T0);
    // Code, detail and a quota reset ride along for the client to say.
    const raw = {
      code: "turnless-server-connecting",
      detail: "turnless-server-connecting",
      resetAt: "2026-10-01T05:00:00.000Z",
    };
    const restart = { id: "session:t-lead", label: "Restart agent" };
    problems.set("undelivered:t-lead", {
      causeKey: "undelivered",
      cause: "t-lead hasn't received a message since 02:00 (2 attempts).",
      ...raw,
      fix: restart,
    });
    // Its session problem stays behind the unread message and the To-do, as before.
    problems.set("session:t-lead", { cause: "t-lead's turn couldn't start.", fix: restart });
    const snapshot = buildHumanSnapshot({
      epoch: "e",
      capturedAt: T0,
      threads,
      projects: [{ projectId: "p", name: "Project", facts }],
      deliveryStatus: { state: "problem", heartbeat: 1, problems: [...problems.values()] },
    });
    if (snapshot.status !== "ready") throw new Error("not ready");
    expect(snapshot.inbox.filter((item) => item.kind === "problem")).toEqual([
      expect.objectContaining({
        id: "delivery:undelivered:t-lead:undelivered",
        title: "t-lead is stuck",
        context: "t-lead hasn't received a message since 02:00 (2 attempts).",
        ...raw,
        recovery: { kind: "action", ...restart },
      }),
    ]);
    expect(snapshot.agents.find((agent) => agent.threadId === "t-lead")).toMatchObject({
      execution: "idle",
      humanWait: expect.objectContaining({ reason: "Choose the name" }),
      problem: {
        reason: "t-lead hasn't received a message since 02:00 (2 attempts).",
        ...raw,
        incidentId: "delivery:undelivered:t-lead:undelivered",
        projectId: "p",
        fix: { kind: "action", ...restart },
      },
    });
  });
  it("has no incident for a healthy long turn, idle agent, human task wait or pending approval", () => {
    const { path, threads } = board("p");
    const facts = readOnly(path, (store) => readBoardFacts(store, "p", threads, LATER));
    const problems = new DeliveryProblemMap(() => T0);
    const build = () => {
      const result = buildHumanSnapshot({
        epoch: "e",
        capturedAt: T0,
        threads,
        projects: [{ projectId: "p", name: "Project", facts }],
        deliveryStatus: { state: "delivering", heartbeat: 1, problems: [...problems.values()] },
      });
      if (result.status !== "ready") throw new Error("not ready");
      return result;
    };
    const healthy = build();
    expect(healthy.status === "ready" && healthy.agents.every((a) => a.problem === null)).toBe(
      true,
    );
    problems.set("hung:t-lead", {
      cause: "Waiting",
      fix: null,
      instruction: "Answer its question.",
    });
    problems.set("stuck:t-builder", { cause: "Approval", fix: null });
    Object.assign(
      threads.find((t) => t.id === "t-builder")!,
      { hasPendingApprovals: true },
    );
    problems.clear();
    problems.set("held:t-builder", {
      causeKey: "quota",
      cause: "Waiting for quota",
      fix: null,
      informational: true,
    });
    expect(build().inbox.filter((item) => item.kind === "problem")).toEqual([]);
    problems.clear();
    problems.set("held:t-builder", {
      causeKey: "start-uncertain",
      cause: "Old claim",
      fix: { id: "session:t-builder", label: "Restart session" },
    });
    Object.assign(
      threads.find((t) => t.id === "t-builder")!,
      {
        hasPendingApprovals: false,
        session: { status: "running", activeTurnId: "live" },
      },
    );
    expect(build().inbox.filter((item) => item.kind === "problem")).toEqual([]);
    problems.clear();
    problems.set("hung:t-builder", {
      cause: "Old hang",
      targetTurnId: "old",
      fix: { id: "session:t-builder", label: "Restart session" },
    });
    expect(build().inbox.filter((item) => item.kind === "problem")).toEqual([]);
    Object.assign(
      threads.find((t) => t.id === "t-builder")!,
      {
        latestTurn: {
          turnId: "old",
          state: "interrupted",
          requestedAt: T0,
          startedAt: T0,
          completedAt: T0,
        },
        latestUserMessageAt: LATER,
        session: { status: "starting", activeTurnId: null },
      },
    );
    expect(build().inbox.filter((item) => item.kind === "problem")).toEqual([]);
    problems.clear();
    const waiting = build();
    expect(waiting.status === "ready" && waiting.inbox.every((i) => i.kind !== "problem")).toBe(
      true,
    );
  });
  it("projects saved delegate attribution into Inbox, Work and Outcomes", () => {
    const { path, threads } = board("p");
    const store = openExistingBoardStore({ path, readOnly: false });
    const principal = {
      actor: "lead",
      projectId: "p",
      nativeThreadId: "t-lead",
      memberIds: ["lead"],
      inboxDelegates: ["t-lead"],
      rosterThreads: threads,
    };
    const answer = (version: number) =>
      executeCommand(store, principal, {
        command: "task.answer",
        id: "ask",
        key: `answer-${version}`,
        expectedVersion: version,
        questionId: `question:ask:${version}`,
        answer: "Use the existing adapter",
      });
    const snapshot = () => {
      const result = snapshotOf(
        [{ projectId: "p", name: "Product", facts: readBoardFacts(store, "p", threads, LATER) }],
        threads,
      );
      if (result.status !== "ready") throw new Error("expected a ready snapshot");
      return result;
    };
    const resume = (version: number) => {
      beginDelivery(store, `task:ask:${version}`);
      bindDeliveryTurn(store, `task:ask:${version}`, `ask-${version}`);
    };
    const summary = "t-lead answered for you: Use the existing adapter";
    try {
      expect(snapshot().work.tasks.find((task) => task.ref.taskId === "ask")?.ref).toMatchObject({
        summary: "Choose the name.",
        updatedAt: expect.any(String),
      });
      answer(2);
      expect(snapshot().work.tasks.find((task) => task.ref.taskId === "ask")?.answerSummary).toBe(
        summary,
      );
      resume(3);
      disposeTask(store, principal, {
        id: "ask",
        key: "wait-again",
        expectedVersion: 3,
        disposition: "waiting",
        question: "Next question",
        answerer: "human",
      });
      expect(snapshot().inbox.find((item) => item.taskId === "ask")?.answerSummary).toBe(summary);
      answer(4);
      resume(5);
      disposeTask(store, principal, {
        id: "ask",
        key: "finish",
        expectedVersion: 5,
        disposition: "done",
        result: "Adapter verified",
      });
      expect(snapshot().outcomes.find((task) => task.taskId === "ask")?.answerSummary).toBe(
        summary,
      );
    } finally {
      store.close();
    }
  });

  it("gives each agent its current task, next task in server order and queue size", () => {
    const builder = ready().agents.find((agent) => agent.threadId === "t-builder")!;
    expect(builder.current?.title).toBe("Build the Inbox");
    expect(builder.current?.state).toBe("in-progress");
    expect(builder.next?.title).toBe("Write the docs");
    expect(builder.queuedCount).toBe(2);
    expect(builder.execution).toBe("idle");
    expect(ready().agents.find((agent) => agent.threadId === "t-lead")?.execution).toBe("running");
  });

  it("links a waiting agent to its question by a stable, scoped Inbox ID", () => {
    const snapshot = ready();
    const question = snapshot.inbox.find((item) => item.kind === "question")!;
    expect(question.id).toBe(`question:ask:${question.revision}`);
    expect(question.context).toBe("Which product name should we use?");
    const lead = snapshot.agents.find((agent) => agent.threadId === "t-lead")!;
    expect(lead.humanWait).toEqual({
      reason: "Choose the name",
      inboxItemId: question.id,
      projectId: "p",
    });
  });

  it("excludes a retired chat from the team and preserves the human question", () => {
    const snapshot = ready();
    const retired = snapshot.agents.find((agent) => agent.threadId === "t-retired")!;
    expect(retired).toBeUndefined();
    expect(snapshot.inbox.map((item) => item.kind)).toEqual(["question"]);
  });

  it("reports done work as outcomes without claiming verification", () => {
    expect(ready().outcomes).toEqual([
      expect.objectContaining({
        taskId: "ship",
        result: "Released to the test channel.",
        state: "done",
      }),
    ]);
    expect(ready().unsupported).toEqual([...UNSUPPORTED_FACTS]);
  });

  it("orders each owner's queue as the server does and never offers reordering", () => {
    const queue = ready().work.queues.find((entry) => entry.ownerThreadId === "t-builder")!;
    expect(queue.tasks.map((task) => task.taskId)).toEqual(["docs", "polish"]);
    expect(queue.canReorder).toBe(false);
  });

  it("is stable for the same facts and changes revision when they change", () => {
    const { path, threads } = board("p");
    const read = () =>
      snapshotOf(
        [
          {
            projectId: "p",
            name: "Product",
            facts: readOnly(path, (store) => readBoardFacts(store, "p", threads, LATER)),
          },
        ],
        threads,
      );
    const [first, second] = [read(), read()];
    if (first.status !== "ready" || second.status !== "ready") throw new Error("expected ready");
    expect(second.revision).toBe(first.revision);
    expect(second.inbox.map((item) => item.id)).toEqual(first.inbox.map((item) => item.id));
    const busier = snapshotOf(
      [
        {
          projectId: "p",
          name: "Product",
          facts: readOnly(path, (store) => readBoardFacts(store, "p", threads, LATER)),
        },
      ],
      threads.map((thread) =>
        thread.id === "t-builder"
          ? ({
              ...thread,
              session: { status: "running", activeTurnId: "x", updatedAt: T0 },
            } as unknown as OrchestrationThreadShell)
          : thread,
      ),
    );
    if (busier.status !== "ready") throw new Error("expected ready");
    expect(busier.revision).not.toBe(first.revision);
  });

  it("marks an unreadable project instead of reporting it empty", () => {
    const { path, threads } = board("p");
    const facts = readOnly(path, (store) => readBoardFacts(store, "p", threads, LATER));
    const snapshot = snapshotOf(
      [
        { projectId: "p", name: "Product", facts },
        {
          projectId: "q",
          name: "Site",
          unavailable: "This project's task records are incomplete.",
        },
      ],
      threads,
    );
    expect(snapshot.status).toBe("ready");
    if (snapshot.status !== "ready") return;
    expect(snapshot.projects[0]).toMatchObject({
      projectId: "p",
      name: "Product",
      unavailable: null,
      latestSummary: expect.objectContaining({
        taskId: expect.any(String),
        text: expect.any(String),
        updatedAt: expect.any(String),
      }),
    });
    expect(snapshot.projects[1]).toEqual({
      projectId: "q",
      name: "Site",
      unavailable: "This project's task records are incomplete.",
      latestSummary: null,
    });
  });

  it("is unavailable, not empty, when no project is set up", () => {
    expect(snapshotOf([], [])).toMatchObject({ status: "unavailable", context: { epoch: "e1" } });
  });

  it("never reports unknown delivery health as healthy", () => {
    expect(ready().health).toEqual({
      summary: "Delivery status is unknown.",
      problem: false,
      known: false,
      fix: null,
    });
  });
  it("carries only the server-projected grant labels and enabled tool groups into each agent row", () => {
    const { path, threads } = board("p");
    const facts = readOnly(path, (store) => readBoardFacts(store, "p", threads, LATER));
    const snapshot = buildHumanSnapshot({
      epoch: "e",
      capturedAt: T0,
      threads,
      projects: [{ projectId: "p", name: "Project", facts }],
      deliveryStatus: undefined,
      permissions: {
        "t-builder": {
          secretGrants: ["ActAs: Resend", "Vault read: /acme/github/"],
          tools: ["Board", "computer use", "preview"],
        },
      },
    });
    if (snapshot.status !== "ready") throw new Error("not ready");
    expect(snapshot.agents.find((agent) => agent.threadId === "t-builder")).toMatchObject({
      secretGrants: ["ActAs: Resend", "Vault read: /acme/github/"],
      tools: ["Board", "computer use", "preview"],
    });
    expect(snapshot.agents.find((agent) => agent.threadId === "t-lead")).not.toHaveProperty(
      "secretGrants",
    );
  });

  it("gives each character its list group, open work, last turn and running sub-agents", () => {
    const { path, threads } = board("p");
    const store = new BoardStore({ path });
    installGroupSchema(store);
    store.db
      .prepare("INSERT INTO turnless_agent_groups VALUES('p','t-lead','Direction')")
      .run();
    recordEphemeralWorker(store, {
      projectId: "p",
      threadId: "t-builder",
      owner: "t-lead",
      briefTaskId: "build",
    });
    store.close();
    const withTurn = threads.map((thread) =>
      thread.id === "t-lead"
        ? ({
            ...thread,
            latestTurn: {
              turnId: "t-lead-turn",
              state: "completed",
              requestedAt: T0,
              startedAt: T0,
              completedAt: "2026-10-01T02:00:00.000Z",
              assistantMessageId: null,
            },
          } as unknown as OrchestrationThreadShell)
        : thread,
    );
    const facts = readOnly(path, (read) => readBoardFacts(read, "p", withTurn, LATER));
    const snapshot = buildHumanSnapshot({
      epoch: "e",
      capturedAt: T0,
      threads: withTurn,
      projects: [{ projectId: "p", name: "Project", facts }],
      deliveryStatus: undefined,
      runningAgents: (threadId) =>
        threadId === "t-lead" ? [{ id: "task-1", name: "Film cutter" }] : [],
    });
    if (snapshot.status !== "ready") throw new Error("not ready");
    const lead = snapshot.agents.find((agent) => agent.threadId === "t-lead");
    const builder = snapshot.agents.find((agent) => agent.threadId === "t-builder");
    expect(lead).toMatchObject({
      group: "Direction",
      openTasks: 1,
      lastTurnAt: "2026-10-01T02:00:00.000Z",
      runningAgents: [{ id: "task-1", name: "Film cutter" }],
    });
    expect(lead).not.toHaveProperty("ephemeral");
    // The ephemeral seat stays in the snapshot, flagged, so the Inbox is unchanged.
    expect(builder).toMatchObject({ ephemeral: true, openTasks: 3, lastTurnAt: null });
    expect(builder).not.toHaveProperty("group");
    expect(builder).not.toHaveProperty("runningAgents");
  });

  it("shows an agent.run run as one line under its character until it ends, never as an agent", () => {
    const { path, threads } = board("p");
    const store = new BoardStore({ path });
    for (const [runId, skillName] of [
      ["agent-run-1", "Cutter"],
      ["agent-run-2", "Captioner"],
    ] as const)
      recordAgentRun(store, {
        runId,
        projectId: "p",
        owner: "t-lead",
        skillId: skillName.toLowerCase(),
        skillName,
        deadlineAt: "2099-01-01T00:00:00.000Z",
      });
    endAgentRun(store, { runId: "agent-run-2", finished: true, text: "Done." });
    store.close();
    const withRun = [...threads, shell("agent-run-1", "p", { running: true })];
    const facts = readOnly(path, (read) => readBoardFacts(read, "p", withRun, LATER));
    const snapshot = buildHumanSnapshot({
      epoch: "e",
      capturedAt: T0,
      threads: withRun,
      projects: [{ projectId: "p", name: "Project", facts }],
      deliveryStatus: undefined,
      runningAgents: (threadId) =>
        threadId === "t-lead" ? [{ id: "task-1", name: "Film cutter" }] : [],
    });
    if (snapshot.status !== "ready") throw new Error("not ready");
    expect(snapshot.agents.find((agent) => agent.threadId === "t-lead")).toMatchObject({
      runningAgents: [
        { id: "task-1", name: "Film cutter" },
        { id: "agent-run-1", name: "Cutter" },
      ],
    });
    expect(snapshot.agents.some((agent) => agent.threadId.startsWith("agent-run-"))).toBe(false);
    expect(JSON.stringify(snapshot.inbox ?? [])).not.toContain("agent-run-");
  });
});

describe("delivery health line", () => {
  it("is Delivering, off, or the first problem with its Fix", () => {
    expect(inboxHealthOf({ state: "delivering", problems: [], heartbeat: 3 })).toEqual({
      summary: "Delivering",
      problem: false,
      known: true,
      fix: null,
    });
    expect(inboxHealthOf({ state: "off", problems: [], heartbeat: 0 })).toMatchObject({
      summary: "Delivery is off.",
      problem: false,
    });
    expect(inboxHealthOf(undefined)).toMatchObject({ known: false, problem: false });
    const fix = { id: "retry:p:t", label: "Retry" };
    expect(
      inboxHealthOf({
        state: "problem",
        problems: [{ cause: '"Docs" is blocked: tool unavailable', fix }],
        heartbeat: 3,
      }),
    ).toEqual({
      summary: 'Problem: "Docs" is blocked: tool unavailable',
      problem: true,
      known: true,
      fix,
    });
  });
});

it.each([false, true])(
  "validates fixes and records durable receipts (uncertain interruption: %s)",
  async (interrupted) => {
    const { path, threads } = board("p");
    const store = openExistingBoardStore({ path, readOnly: false });
    const problems = new DeliveryProblemMap(() => T0);
    problems.set("session:t-builder", {
      cause: "Its session cannot start",
      fix: { id: "session:t-builder", label: "Restart session" },
    });
    let runs = 0;
    const make = makeHuman.pipe(
      Effect.provideService(BoardViewService, {
        humanRead: (use: (id: string, store: BoardStore) => unknown) =>
          Effect.sync(() => ({
            projects: [{ projectId: "p", title: "Project", value: use("p", store) }],
          })),
        humanWrite: (_id: string, use: (store: BoardStore) => unknown) =>
          Effect.sync(() => use(store)),
      } as unknown as BoardViewService["Service"]),
      Effect.provideService(ProjectionSnapshotQuery, {
        getShellSnapshot: () => Effect.succeed({ threads, projects: [], snapshotSequence: 1 }),
        getArchivedShellSnapshot: () => Effect.succeed({ threads: [] }),
      } as unknown as ProjectionSnapshotQuery["Service"]),
      Effect.provideService(ServerRuntimeStartup, {
        getDeliveryStatus: Effect.sync(() => ({
          state: "problem",
          heartbeat: 1,
          problems: [...problems.values()],
        })),
        fixDelivery: (id: string) =>
          Effect.sync(() => {
            expect(id).toBe("session:t-builder");
            runs++;
            if (interrupted) throw new Error("connection stopped");
            problems.delete("session:t-builder");
            return { fixed: true, message: "Session restarted" };
          }),
      } as unknown as ServerRuntimeStartup["Service"]),
    );
    try {
      const service = await Effect.runPromise(make);
      const snap = await Effect.runPromise(service.snapshot("e"));
      if (snap.status !== "ready") throw new Error("not ready");
      const item = snap.inbox.find((i) => i.kind === "problem")!;
      const input = {
        mutationId: "fix-1",
        projectId: "p",
        incidentId: item.id,
        fingerprint: item.fingerprint,
        actionId: "session:t-builder",
      };
      expect(await Effect.runPromise(service.fix({ ...input, fingerprint: "old" }))).toMatchObject({
        status: "rejected",
      });
      expect(runs).toBe(0);
      expect(await Effect.runPromise(service.fix(input))).toMatchObject({
        status: interrupted ? "unknown" : "resolved",
      });
      const restarted = await Effect.runPromise(make);
      expect(await Effect.runPromise(restarted.fix(input))).toMatchObject({
        status: interrupted ? "unknown" : "resolved",
      });
      expect(await Effect.runPromise(restarted.receipt("fix-1"))).toMatchObject({
        status: interrupted ? "unknown" : "resolved",
      });
      expect(
        await Effect.runPromise(restarted.fix({ ...input, actionId: "stop:t-builder" })),
      ).toMatchObject({ status: "rejected" });
      expect(runs).toBe(1);
      if (!interrupted) {
        const recovered = await Effect.runPromise(restarted.snapshot("e"));
        expect(
          recovered.status === "ready" && recovered.inbox.every((i) => i.kind !== "problem"),
        ).toBe(true);
      }
    } finally {
      store.close();
    }
  },
);

it("routes human meeting actions through the Board and returns the declared views", async () => {
  class FixtureFailure extends Data.TaggedError("FixtureFailure")<{cause: unknown}> {}
  const { path, threads } = board("p");
  const store = openExistingBoardStore({ path, readOnly: false });
  let boardReads = 0;
  const make = makeHuman.pipe(
    Effect.provideService(BoardViewService, {
      humanRead: (use: (id: string, store: BoardStore) => unknown) => Effect.sync(() => { boardReads++; return { projects: [{ projectId: "p", title: "Project", value: use("p", store) }, { projectId: "unavailable", title: "Unavailable", cause: "unreadable" }] }; }),
      humanReadProject: (id: string, use: (store: BoardStore) => unknown) => Effect.try({ try: () => { if (id !== "p") throw new Error("unknown project"); return use(store); }, catch: cause => new FixtureFailure({cause}) }),
      humanWrite: (id: string, use: (store: BoardStore) => unknown) => Effect.try({ try: () => { if (id !== "p") throw new Error("unknown project"); return use(store); }, catch: cause => new FixtureFailure({cause}) }),
      listProjects: () => Effect.succeed([{projectId:"p",title:"Project",database:path}]),
    } as unknown as BoardViewService["Service"]),
    Effect.provideService(ProjectionSnapshotQuery, {
      getShellSnapshot: () => Effect.succeed({threads, projects: [], snapshotSequence: 1}),
      getArchivedShellSnapshot: () => Effect.succeed({threads: []}),
    } as unknown as ProjectionSnapshotQuery["Service"]),
  );
  try {
    const service = await Effect.runPromise(make);
    const start = {action:"start" as const, projectId:"p", mutationId:"start-meeting", title:"Planning", members:["t-builder"]};
    const started = await Effect.runPromise(service.meetingMutate(start));
    expect(started).toMatchObject({status:"accepted",meetingId:expect.any(String)});
    expect(await Effect.runPromise(service.meetingMutate(start))).toEqual(started);
    const meeting = started.meetingId!;
    expect(await Effect.runPromise(service.meetingMutate({action:"say", projectId:"p", mutationId:"say-1", meeting, body:"Hello team"}))).toMatchObject({status:"accepted"});
    expect(await Effect.runPromise(service.meetingList({projectId:"p"}))).toMatchObject({status:"ready",meetings:[{id:meeting,title:"Planning"}],options:expect.arrayContaining([{id:"t-builder",title:"t-builder",role:"Builder"}])});
    const transcript = await Effect.runPromise(service.meetingTranscript({projectId:"p",meeting}));
    expect(transcript).toMatchObject({status:"ready",meeting:{id:meeting},lines:[{body:"Human started the meeting"},{body:"Hello team"}]});
    executeCommand(store, {actor:"builder",projectId:"p",memberIds:["builder"]}, {command:"meeting.say",meeting,body:"@Human please check"});
    const notifierSnapshot = await Effect.runPromise(service.snapshot("turnless-push"));
    expect(notifierSnapshot.status).toBe("ready");
    const readsAfterSnapshot = boardReads;
    expect(await Effect.runPromise(service.meetingMentions)).toEqual([expect.objectContaining({meetingId:meeting,projectId:"p",author:"t-builder"})]);
    expect(boardReads).toBe(readsAfterSnapshot);
    expect(await Effect.runPromise(service.meetingTranscript({projectId:"other",meeting}))).toMatchObject({status:"unavailable"});
    expect(await Effect.runPromise(service.meetingMutate({action:"close",projectId:"other",mutationId:"foreign",meeting}))).toMatchObject({status:"rejected"});
    expect(await Effect.runPromise(service.meetingMutate({action:"close",projectId:"p",mutationId:"close",meeting}))).toMatchObject({status:"accepted"});
    expect(readBoardFacts(store,"p",threads,LATER).meetingOutcomes).toEqual([expect.objectContaining({taskId:meeting,title:"Meeting closed: Planning",result:"No decisions",owner:"Human",state:"done"})]);
    const finalSnapshot = await Effect.runPromise(service.snapshot("meeting-test"));
    expect(finalSnapshot).toMatchObject({status:"ready",outcomes:expect.arrayContaining([expect.objectContaining({taskId:meeting,title:"Meeting closed: Planning"})])});
  } finally { store.close(); NodeFS.rmSync(NodePath.dirname(path),{recursive:true,force:true}); }
});
