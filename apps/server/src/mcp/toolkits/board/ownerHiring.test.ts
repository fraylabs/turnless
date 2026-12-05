// @effect-diagnostics anyUnknownInErrorContext:off - refusal assertions flip an intentionally opaque tool-result channel.
// @effect-diagnostics nodeBuiltinImport:off - the fixture exercises the real Board SQLite boundary.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type ProviderSession as ProviderRuntimeSession,
  type ServerProvider,
} from "@t3tools/contracts";
import { BoardStore, openExistingBoardStore } from "@turnless/board-engine";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  make,
  ProjectBoardService,
  ROSTER_ADMINISTRATORS_FILE,
} from "../../ProjectBoardService.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { ProviderService } from "../../../provider/Services/ProviderService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { retireEphemeralWorkers } from "../../../coordination/EphemeralWorkers.ts";
import {
  finishDeliveryInput,
  prepareDeliveryInput,
  TaskDelivery,
} from "../../../coordination/TaskDelivery.ts";
import { agentInterrupt } from "./agentInterrupt.ts";
import { agentRestart } from "./agentRestart.ts";
import {
  beginDelivery,
  bindDeliveryTurn,
  nextDeliveries,
  CONTINUE_NOTE,
} from "../../../../../../turnless/modules/coordination/delivery.mjs";
import {
  settleAgentInterrupts,
  INTERRUPT_STOP_MS,
} from "../../../../../../turnless/modules/coordination/agent-interrupt.mjs";
import { agentLifecycle } from "./agentLifecycle.ts";
import { installWorkSchema } from "../../../../../../turnless/modules/coordination/work-schema.mjs";
import { setTaskProjectEnabled } from "../../../../../../turnless/modules/coordination/tasks.mjs";
import { recordEphemeralWorker } from "../../../../../../turnless/modules/coordination/ephemeral-workers.mjs";

const now = "2026-10-04T00:00:00.000Z";
const projectA = ProjectId.make("project-a");
const admin = ThreadId.make("00000000-0000-4000-8000-0000000000ad");
const owner = ThreadId.make("owner-thread");
const otherOwner = ThreadId.make("other-owner-thread");
const plain = ThreadId.make("plain-thread");
const personal = ProviderInstanceId.make("personal");

const thread = (id: ThreadId, title: string): OrchestrationThreadShell => ({
  id,
  projectId: projectA,
  title,
  modelSelection: { instanceId: personal, model: "gpt" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  latestTurn: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  session: null,
  latestUserMessageAt: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
});

function fixture() {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "owner-")));
  NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "synthetic\n", { mode: 0o600 });
  const database = NodePath.join(root, "board.sqlite");
  const store = new BoardStore({ path: database });
  installWorkSchema(store);
  setTaskProjectEnabled(store, projectA, true);
  // Owners are ordinary roster members whose role is "owner".
  for (const id of [owner, otherOwner])
    store.db
      .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,'owner',NULL,'active',1)")
      .run(projectA, id);
  store.close();
  NodeFS.writeFileSync(
    NodePath.join(root, "board-view.json"),
    JSON.stringify({
      version: "turnless.board-view.v2",
      projects: [{ projectId: projectA, title: "A", database }],
    }),
    { mode: 0o600 },
  );
  NodeFS.writeFileSync(
    NodePath.join(root, ROSTER_ADMINISTRATORS_FILE),
    JSON.stringify({ version: 1, administrators: [admin] }),
    { mode: 0o600 },
  );
  const threads: OrchestrationThreadShell[] = [
    thread(admin, "Operator"),
    thread(owner, "Owner"),
    thread(otherOwner, "Other owner"),
    thread(plain, "Plain"),
  ];
  const commands: OrchestrationCommand[] = [];
  let capacityWaits: Array<{ commandId: string; messageId: string; eventId: string }> = [];
  let activities: Array<{ kind: string; payload: unknown }> = [];
  const query = {
    getShellSnapshot: () =>
      Effect.sync(() => ({
        snapshotSequence: 1,
        projects: [],
        threads: threads.filter((entry) => entry.archivedAt === null),
        updatedAt: now,
      })),
    getArchivedShellSnapshot: () =>
      Effect.sync(() => ({
        snapshotSequence: 1,
        projects: [],
        threads: threads.filter((entry) => entry.archivedAt !== null),
        updatedAt: now,
      })),
    getThreadShellById: (id: ThreadId) =>
      Effect.sync(() =>
        Option.fromNullishOr(threads.find((entry) => entry.id === id && entry.archivedAt === null)),
      ),
    getThreadDetailSnapshot: (_threadId: ThreadId) =>
      Effect.succeed(
        Option.some({
          capacityWaits,
          thread: { activities },
        }),
      ),
    getProjectShellById: (id: ProjectId) =>
      Effect.succeed(
        Option.some({
          id,
          allowedProviderInstanceIds: null,
        } as unknown as OrchestrationProjectShell),
      ),
  } as unknown as ProjectionSnapshotQuery["Service"];
  let sequence = 1;
  let providerSessions: ReadonlyArray<ProviderRuntimeSession> = [];
  const engine = {
    dispatch: (command: OrchestrationCommand) =>
      Effect.suspend(() => {
        commands.push(command);
        if (command.type === "thread.create") {
          if (!threads.some((entry) => entry.id === command.threadId))
            threads.push({
              ...thread(command.threadId, command.title),
              modelSelection: command.modelSelection,
            });
        } else if (command.type === "thread.archive") {
          const index = threads.findIndex((entry) => entry.id === command.threadId);
          threads[index] = { ...threads[index]!, archivedAt: now };
        } else if (command.type === "thread.activity.append") {
          capacityWaits = capacityWaits.filter(
            (wait) =>
              wait.messageId !== (command.activity.payload as { requestId?: string }).requestId,
          );
        } else if (
          command.type === "thread.user-input.dismiss" ||
          (command.type === "thread.approval.respond" && command.decision === "cancel")
        ) {
          const index = threads.findIndex((entry) => entry.id === command.threadId);
          threads[index] = {
            ...threads[index]!,
            hasPendingUserInput: false,
            hasPendingApprovals: false,
          };
        } else if (
          command.type === "thread.turn.interrupt" ||
          command.type === "thread.session.stop"
        ) {
          const index = threads.findIndex((entry) => entry.id === command.threadId);
          threads[index] = { ...threads[index]!, latestTurn: null, session: null };
        } else return Effect.die("unexpected command");
        return Effect.succeed({ sequence: ++sequence });
      }),
  } as unknown as OrchestrationEngineService["Service"];
  const registry = {
    getProviders: Effect.succeed([
      {
        instanceId: personal,
        enabled: true,
        models: [{ slug: "gpt", name: "GPT", capabilities: { optionDescriptors: [] } }],
      } as unknown as ServerProvider,
    ]),
  } as unknown as ProviderRegistry["Service"];
  const scope = (invokingThreadId: ThreadId) => ({
    invokingThreadId,
    projectId: projectA,
    threads,
  });
  const sql = (statement: string, ...params: string[]) => {
    const db = openExistingBoardStore({ path: database, readOnly: false });
    try {
      return db.db.prepare(statement).all(...params) as Array<Record<string, unknown>>;
    } finally {
      db.close();
    }
  };
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const board = yield* make(root, query);
      return yield* effect.pipe(
        Effect.provideService(ProjectBoardService, board),
        Effect.provideService(ProjectionSnapshotQuery, query),
        Effect.provideService(OrchestrationEngineService, engine),
        Effect.provideService(ProviderRegistry, registry),
        Effect.provideService(ProviderService, {
          listSessions: () => Effect.succeed(providerSessions),
        } as unknown as ProviderService["Service"]),
        Effect.provideService(TaskDelivery, {
          wakeThread: () => Effect.succeed({ started: false }),
        } as unknown as TaskDelivery["Service"]),
      );
    });
  const cleanup = () => NodeFS.rmSync(root, { recursive: true, force: true });
  return {
    database,
    threads,
    commands,
    setProviderSessions: (sessions: ReadonlyArray<ProviderRuntimeSession>) => {
      providerSessions = sessions;
    },
    scope,
    sql,
    provide,
    cleanup,
    setCapacityWait: (threadId: ThreadId, messageId = "pending-message") => {
      capacityWaits = [{ commandId: "capacity-command", messageId, eventId: "capacity-event" }];
      const index = threads.findIndex((entry) => entry.id === threadId);
      threads[index] = {
        ...threads[index]!,
        session: {
          sessionId: "session",
          status: "starting",
          activeTurnId: null,
          updatedAt: now,
        } as unknown as OrchestrationThreadShell["session"],
        latestUserMessageAt: now,
      };
    },
    setOrphanedUserInput: (threadId: ThreadId) => {
      const requestId = "codex-async:test:orphaned";
      activities = [
        {
          kind: "user-input.requested",
          payload: { requestId, responseMode: "message" },
        },
      ];
      const index = threads.findIndex((entry) => entry.id === threadId);
      threads[index] = {
        ...threads[index]!,
        session: {
          sessionId: "ready-session",
          status: "ready",
          activeTurnId: null,
          updatedAt: now,
        } as unknown as OrchestrationThreadShell["session"],
        latestTurn: {
          turnId: TurnId.make("completed-turn"),
          state: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        } as OrchestrationThreadShell["latestTurn"],
        hasPendingUserInput: true,
      };
    },
  };
}

const hireWorker = (by: ThreadId, key = "hire-helper") => ({
  command: "agent.create" as const,
  key,
  title: "Helper",
  projectId: projectA,
  modelSelection: { instanceId: personal, model: "gpt" },
  role: "worker",
  reportsTo: by,
  brief: { title: "Check the docs", body: "Read the README and report broken links." },
});

it.layer(Layer.mergeAll(NodeServices.layer, ServerSettings.layerTest()))("owner hiring", (it) => {
  it.effect("an owner hires its own worker and archives it", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const { brief: _brief, ...unbriefed } = hireWorker(owner);
        const hired = (yield* f.provide(agentLifecycle(f.scope(owner), unbriefed))) as {
          agent: { id: ThreadId; role: string; reportsTo: string; version: number };
        };
        expect(hired.agent).toMatchObject({ role: "worker", reportsTo: owner });
        // Onboarding is the hire's first task; the manager who sent it may cancel it.
        const onboarding = (hired as unknown as { onboarding: { taskId: string } }).onboarding;
        yield* f.provide(
          Effect.gen(function* () {
            return yield* (yield* ProjectBoardService).execute(f.scope(owner), {
              command: "task.cancel",
              id: onboarding.taskId,
              key: "cancel-onboarding",
              expectedVersion: 1,
              reason: "Retired before starting.",
            });
          }),
        );
        const archived = yield* f.provide(
          agentLifecycle(f.scope(owner), {
            command: "agent.archive",
            key: "retire-helper",
            threadId: hired.agent.id,
            expectedVersion: hired.agent.version,
          }),
        );
        expect(archived).toMatchObject({ stage: "archived", agent: { lifecycle: "archived" } });
        expect(f.threads.find((entry) => entry.id === hired.agent.id)?.archivedAt).toBe(now);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("an owner cannot archive someone else's agent or hire outside its own line", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const { brief: _brief, ...unbriefed } = hireWorker(otherOwner);
        const theirs = (yield* f.provide(agentLifecycle(f.scope(otherOwner), unbriefed))) as {
          agent: { id: ThreadId; version: number };
        };
        for (const target of [theirs.agent.id, plain]) {
          const denied = yield* f
            .provide(
              agentLifecycle(f.scope(owner), {
                command: "agent.archive",
                key: `not-mine-${target}`,
                threadId: target,
                expectedVersion: target === plain ? 0 : theirs.agent.version,
              }),
            )
            .pipe(Effect.flip);
          // A plain chat isn't on the team at all, so there is nothing to archive.
          if (target === plain) expect(denied.message).toContain("requires a roster member");
          else {
            expect(denied.code).toBe("permission_denied");
            expect(denied.message).toContain("report to them");
          }
        }
        // Owners hire only role "worker" reporting to themselves.
        for (const request of [
          { ...unbriefed, key: "as-owner", role: "owner" },
          { ...unbriefed, key: "for-other", reportsTo: otherOwner },
          { ...unbriefed, key: "unmanaged", reportsTo: null },
        ]) {
          const denied = yield* f
            .provide(agentLifecycle(f.scope(owner), request))
            .pipe(Effect.flip);
          expect(denied.code).toBe("permission_denied");
        }
        expect(f.threads.filter((entry) => entry.archivedAt !== null)).toHaveLength(0);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("agents that are neither administrators nor owners cannot hire", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const denied = yield* f
          .provide(agentLifecycle(f.scope(plain), hireWorker(plain)))
          .pipe(Effect.flip);
        expect(denied.code).toBe("permission_denied");
        // A worker hired by an owner cannot hire either.
        const { brief: _brief, ...unbriefed } = hireWorker(owner);
        const hired = (yield* f.provide(agentLifecycle(f.scope(owner), unbriefed))) as {
          agent: { id: ThreadId };
        };
        const byWorker = yield* f
          .provide(agentLifecycle(f.scope(hired.agent.id), hireWorker(hired.agent.id, "nested")))
          .pipe(Effect.flip);
        expect(byWorker.code).toBe("permission_denied");
        expect(f.commands.filter((command) => command.type === "thread.create")).toHaveLength(1);
      } finally {
        f.cleanup();
      }
    }),
  );

  // One-shot work runs as a sub-agent inside the hiring seat's conversation.
  // Seats hired with ephemeral:true before the refusal still retire as before.
  const markEphemeral = (
    f: ReturnType<typeof fixture>,
    hired: { agent: { id: ThreadId }; brief: { taskId: string } },
  ) => {
    const db = openExistingBoardStore({ path: f.database, readOnly: false });
    try {
      recordEphemeralWorker(db, {
        projectId: projectA,
        threadId: hired.agent.id,
        owner,
        briefTaskId: hired.brief.taskId,
      });
    } finally {
      db.close();
    }
    // Ephemeral hires never got onboarding; a plain hire does, so finish it.
    const onboarding = (hired as { onboarding?: { taskId: string } }).onboarding;
    if (onboarding) f.sql("UPDATE turnless_tasks SET state='done' WHERE id=?", onboarding.taskId);
  };

  it.effect("agent.create refuses ephemeral hires with one line", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const { brief: _brief, ...unbriefed } = hireWorker(owner, "seat-helper");
        const seat = { title: "Link checker", kind: "worker" as const, outcome: "Broken links" };
        for (const request of [
          { ...hireWorker(owner), ephemeral: true as const },
          { ...hireWorker(owner, "no-brief"), brief: undefined as never, ephemeral: true as const },
          { ...unbriefed, role: null, seat, ephemeral: true as const },
          { ...hireWorker(owner, "preview"), ephemeral: true as const, preview: true as const },
        ]) {
          const refused = yield* f
            .provide(agentLifecycle(f.scope(owner), request))
            .pipe(Effect.flip);
          expect(refused.message).toBe(
            "start a one-shot agent inside your own conversation instead",
          );
        }
        const byAdmin = yield* f
          .provide(agentLifecycle(f.scope(admin), { ...hireWorker(admin), ephemeral: true }))
          .pipe(Effect.flip);
        expect(byAdmin.message).toBe("start a one-shot agent inside your own conversation instead");
        expect(f.commands.filter((command) => command.type === "thread.create")).toHaveLength(0);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("an earlier ephemeral worker is archived once its brief task is done", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const hired = (yield* f.provide(agentLifecycle(f.scope(owner), hireWorker(owner)))) as {
          agent: { id: ThreadId };
          brief: { taskId: string };
        };
        markEphemeral(f, hired);
        const retire = () => f.provide(retireEphemeralWorkers(f.database, f.threads));

        // Still working on its brief: nothing happens.
        expect(yield* retire()).toEqual([]);

        // Done but its turn hasn't settled: archive refuses, the next tick retries.
        f.sql("UPDATE turnless_tasks SET state='done' WHERE id=?", hired.brief.taskId);
        const index = f.threads.findIndex((entry) => entry.id === hired.agent.id);
        f.threads[index] = {
          ...f.threads[index]!,
          session: {
            threadId: hired.agent.id,
            status: "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: "turn-1" as never,
            lastError: null,
            updatedAt: now,
          },
        };
        expect(yield* retire()).toEqual([]);
        expect(f.threads[index]!.archivedAt).toBeNull();

        f.threads[index] = { ...f.threads[index]!, session: null };
        expect(yield* retire()).toEqual([hired.agent.id]);
        expect(f.threads[index]!.archivedAt).toBe(now);
        expect(
          f.sql(
            "SELECT lifecycle FROM turnless_agent_roster WHERE native_thread_id=?",
            hired.agent.id,
          ),
        ).toEqual([{ lifecycle: "archived" }]);
        // The owner still has the worker's result on the brief task.
        expect(f.sql("SELECT state FROM turnless_tasks WHERE id=?", hired.brief.taskId)).toEqual([
          { state: "done" },
        ]);
        // Retired once; later ticks do nothing.
        expect(yield* retire()).toEqual([]);
        expect(f.commands.filter((command) => command.type === "thread.archive")).toHaveLength(1);
      } finally {
        f.cleanup();
      }
    }),
  );
  it.effect("an earlier ephemeral worker hired from a worker seat still retires", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const { brief: _brief, ...unbriefed } = hireWorker(owner, "seat-helper");
        const seat = {
          title: "Link checker",
          kind: "worker" as const,
          outcome: "Broken links listed",
        };
        const hired = (yield* f.provide(
          agentLifecycle(f.scope(owner), { ...unbriefed, role: null, seat }),
        )) as {
          agent: { id: ThreadId; role: string; seat: { kind: string } };
          brief: { taskId: string };
        };
        markEphemeral(f, hired);
        expect(hired.agent).toMatchObject({ role: "worker", seat: { kind: "worker" } });
        // An owner seat would be a promotion, which owners cannot grant.
        const promoted = yield* f
          .provide(
            agentLifecycle(f.scope(owner), {
              ...unbriefed,
              key: "seat-owner",
              role: null,
              seat: { ...seat, kind: "owner" as const },
            }),
          )
          .pipe(Effect.flip);
        expect(promoted.code).toBe("permission_denied");
        f.sql("UPDATE turnless_tasks SET state='done' WHERE id=?", hired.brief.taskId);
        expect(yield* f.provide(retireEphemeralWorkers(f.database, f.threads))).toEqual([
          hired.agent.id,
        ]);
      } finally {
        f.cleanup();
      }
    }),
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, ServerSettings.layerTest()))(
  "owner interrupt",
  (it) => {
    const start = (f: ReturnType<typeof fixture>, worker: ThreadId) => {
      const db = openExistingBoardStore({ path: f.database, readOnly: false });
      try {
        const next = nextDeliveries(db, projectA).find((d) => d.threadId === worker)!;
        beginDelivery(db, next.eventId);
        bindDeliveryTurn(db, next.eventId, "test-turn");
        // A previous automatic retry must stay charged exactly once.
        db.db
          .prepare("UPDATE turnless_tasks SET disposition_reminders=1 WHERE id=?")
          .run(next.taskId);
        const index = f.threads.findIndex((t) => t.id === worker);
        f.threads[index] = {
          ...f.threads[index]!,
          latestTurn: {
            turnId: TurnId.make("test-turn"),
            state: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
          } as OrchestrationThreadShell["latestTurn"],
        };
        return next.taskId;
      } finally {
        db.close();
      }
    };
    it.effect("only the worker's owner or an administrator can interrupt", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const hire = yield* f.provide(agentLifecycle(f.scope(owner), hireWorker(owner)));
          const worker = (hire as { agent: { id: ThreadId } }).agent.id;
          start(f, worker);
          for (const by of [otherOwner, plain, worker]) {
            const result = yield* f
              .provide(
                agentInterrupt(f.scope(by), {
                  command: "agent.interrupt",
                  threadId: worker,
                  key: `denied-${by}`,
                }),
              )
              .pipe(Effect.result);
            expect(result._tag).toBe("Failure");
          }
          expect(f.commands.filter((c) => c.type === "thread.turn.interrupt")).toHaveLength(0);
          yield* f.provide(
            agentInterrupt(f.scope(admin), {
              command: "agent.interrupt",
              threadId: worker,
              key: "admin-stop",
            }),
          );
          expect(f.commands.filter((c) => c.type === "thread.turn.interrupt")).toHaveLength(1);
        } finally {
          f.cleanup();
        }
      }),
    );
    it.effect(
      "requeues without charging a retry and delivers the caller's message with the continuation",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            // Unbriefed, so the interrupted Onboarding is the worker's only task.
            const { brief: _brief, ...unbriefed } = hireWorker(owner);
            const hire = yield* f.provide(agentLifecycle(f.scope(owner), unbriefed));
            const worker = (hire as { agent: { id: ThreadId } }).agent.id;
            const taskId = start(f, worker);
            const request = {
              command: "agent.interrupt" as const,
              threadId: worker,
              key: "stop",
              message: "Stop building. Read this note next.",
            };
            yield* f.provide(agentInterrupt(f.scope(owner), request));
            yield* f.provide(agentInterrupt(f.scope(owner), request));
            expect(
              f.sql(
                "SELECT state,disposition_reminders,next_action,retry_at FROM turnless_tasks WHERE id=?",
                taskId,
              )[0],
            ).toMatchObject({
              state: "queued",
              disposition_reminders: 1,
              next_action: CONTINUE_NOTE,
              retry_at: null,
            });
            const db = openExistingBoardStore({ path: f.database, readOnly: false });
            try {
              const next = nextDeliveries(db, projectA).find((d) => d.threadId === worker)!;
              const task = beginDelivery(db, next.eventId)!;
              const input = prepareDeliveryInput(db, {
                mode: "task",
                projectId: projectA,
                owner: next.owner,
                task: { ...task, notes: null },
              })!;
              const prompt = finishDeliveryInput(db, input);
              expect(prompt).toContain(request.message);
              expect(prompt).toContain(CONTINUE_NOTE);
              expect(prompt.indexOf(request.message)).toBeLessThan(
                prompt.indexOf("Turnless resume"),
              );
              const messages = db.db
                .prepare(
                  "SELECT author FROM messages WHERE id LIKE 'turnless:agent-interrupt:%:message'",
                )
                .all();
              expect(messages).toHaveLength(1);
              expect(messages[0]).toMatchObject({ author: owner });
              const pending = db.db.prepare("SELECT * FROM turnless_agent_interrupts").all();
              const dispatched: string[] = [];
              const running = [
                { id: worker, latestTurn: { turnId: "test-turn", state: "running" } },
              ];
              yield* Effect.promise(() =>
                settleAgentInterrupts(
                  db,
                  projectA,
                  running,
                  Date.parse((pending[0] as { created_at: string }).created_at) + INTERRUPT_STOP_MS,
                  async (type) => {
                    dispatched.push(type);
                  },
                ),
              );
              expect(dispatched).toEqual(["thread.session.stop"]);
              yield* Effect.promise(() =>
                settleAgentInterrupts(
                  db,
                  projectA,
                  [{ id: worker, latestTurn: { turnId: "new-turn", state: "running" } }],
                  Date.parse(now),
                  async (type) => {
                    dispatched.push(type);
                  },
                ),
              );
              expect(dispatched).toHaveLength(1);
            } finally {
              db.close();
            }
            const conflict = yield* f
              .provide(agentInterrupt(f.scope(owner), { ...request, message: "changed" }))
              .pipe(Effect.result);
            expect(conflict._tag).toBe("Failure");
          } finally {
            f.cleanup();
          }
        }),
    );
    it.effect(
      "an idle worker returns nothing to interrupt, and the key never targets a later turn",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            const hire = yield* f.provide(agentLifecycle(f.scope(owner), hireWorker(owner)));
            const worker = (hire as { agent: { id: ThreadId } }).agent.id;
            const request = { command: "agent.interrupt" as const, threadId: worker, key: "idle" };
            expect(yield* f.provide(agentInterrupt(f.scope(owner), request))).toEqual({
              content: "nothing to interrupt",
            });
            start(f, worker);
            expect(yield* f.provide(agentInterrupt(f.scope(owner), request))).toEqual({
              content: "nothing to interrupt",
            });
            expect(f.commands.filter((c) => c.type === "thread.turn.interrupt")).toHaveLength(0);
          } finally {
            f.cleanup();
          }
        }),
    );
    it.effect("interrupt stops a starting session that has no active turn", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const hire = yield* f.provide(agentLifecycle(f.scope(owner), hireWorker(owner)));
          const worker = (hire as { agent: { id: ThreadId } }).agent.id;
          const index = f.threads.findIndex((entry) => entry.id === worker);
          f.threads[index] = {
            ...f.threads[index]!,
            session: {
              sessionId: "starting-session",
              status: "starting",
              activeTurnId: null,
              updatedAt: now,
            } as unknown as OrchestrationThreadShell["session"],
          };

          const result = yield* f.provide(
            agentInterrupt(f.scope(owner), {
              command: "agent.interrupt",
              threadId: worker,
              key: "interrupt-starting-session",
            }),
          );
          expect(result).toMatchObject({
            content: "Starting session stopped so queued work can retry.",
            threadId: worker,
          });
          expect(
            f.commands.filter((command) => command.type === "thread.session.stop"),
          ).toMatchObject([{ onlyIfStartingWithoutTurn: true }]);
          expect(f.commands.some((command) => command.type === "thread.turn.interrupt")).toBe(
            false,
          );
        } finally {
          f.cleanup();
        }
      }),
    );
    it.effect("an administrator can clear a proven capacity wait with interrupt", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const hire = yield* f.provide(agentLifecycle(f.scope(owner), hireWorker(owner)));
          const worker = (hire as { agent: { id: ThreadId } }).agent.id;
          f.setCapacityWait(worker);
          const result = yield* f.provide(
            agentInterrupt(f.scope(admin), {
              command: "agent.interrupt",
              threadId: worker,
              key: "clear-capacity-wait",
            }),
          );
          expect(result).toMatchObject({
            content: "Capacity wait cleared; the session stopped so queued work can retry.",
            threadId: worker,
          });
          expect(
            f.commands.filter((command) => command.type === "thread.activity.append"),
          ).toHaveLength(1);
          expect(f.commands.some((command) => command.type === "thread.turn.interrupt")).toBe(
            false,
          );
        } finally {
          f.cleanup();
        }
      }),
    );
    it.effect(
      "restart marks an over-age projected turn interrupted when the provider no longer has it",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            yield* TestClock.setTime(Date.parse(now));
            const hire = yield* f.provide(agentLifecycle(f.scope(owner), hireWorker(owner)));
            const worker = (hire as { agent: { id: ThreadId } }).agent.id;
            const staleAt = "2026-10-03T23:49:00.000Z";
            const index = f.threads.findIndex((entry) => entry.id === worker);
            f.threads[index] = {
              ...f.threads[index]!,
              updatedAt: staleAt,
              session: {
                sessionId: "orphaned-session",
                status: "running",
                activeTurnId: TurnId.make("stale-turn"),
                updatedAt: staleAt,
              } as unknown as OrchestrationThreadShell["session"],
              latestTurn: {
                turnId: TurnId.make("stale-turn"),
                state: "running",
                requestedAt: staleAt,
                startedAt: staleAt,
                completedAt: null,
              } as OrchestrationThreadShell["latestTurn"],
            };
            f.setProviderSessions([]);

            const restarted = yield* f.provide(
              agentRestart(f.scope(admin), {
                command: "agent.restart",
                threadId: worker,
                key: "restart-orphaned-provider-turn",
              }),
            );

            expect(restarted).toMatchObject({ threadId: worker, restarted: true });
            expect(
              f.commands.filter((command) => command.type === "thread.turn.interrupt"),
            ).toEqual([expect.objectContaining({ turnId: "stale-turn" })]);
            expect(f.commands.some((command) => command.type === "thread.session.stop")).toBe(true);
          } finally {
            f.cleanup();
          }
        }),
    );
    it.effect("restart does not interrupt an over-age turn still running at the provider", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          yield* TestClock.setTime(Date.parse(now));
          const hire = yield* f.provide(agentLifecycle(f.scope(owner), hireWorker(owner)));
          const worker = (hire as { agent: { id: ThreadId } }).agent.id;
          const staleAt = "2026-10-03T23:49:00.000Z";
          const index = f.threads.findIndex((entry) => entry.id === worker);
          f.threads[index] = {
            ...f.threads[index]!,
            updatedAt: staleAt,
            session: {
              sessionId: "live-session",
              status: "running",
              activeTurnId: TurnId.make("live-turn"),
              updatedAt: staleAt,
            } as unknown as OrchestrationThreadShell["session"],
            latestTurn: {
              turnId: TurnId.make("live-turn"),
              state: "running",
              requestedAt: staleAt,
              startedAt: staleAt,
              completedAt: null,
            } as OrchestrationThreadShell["latestTurn"],
          };
          f.setProviderSessions([
            {
              provider: ProviderDriverKind.make("codex"),
              threadId: worker,
              status: "running",
              runtimeMode: "approval-required",
              activeTurnId: TurnId.make("live-turn"),
              createdAt: staleAt,
              updatedAt: staleAt,
            },
          ]);

          const result = yield* f
            .provide(
              agentRestart(f.scope(admin), {
                command: "agent.restart",
                threadId: worker,
                key: "preserve-live-provider-turn",
              }),
            )
            .pipe(Effect.result);

          expect(result._tag).toBe("Failure");
          expect(f.commands.some((command) => command.type === "thread.turn.interrupt")).toBe(
            false,
          );
          expect(f.commands.some((command) => command.type === "thread.session.stop")).toBe(false);
        } finally {
          f.cleanup();
        }
      }),
    );
    it.effect(
      "interrupt and restart both clear a stale waiting session without a provider turn",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            const firstHire = yield* f.provide(agentLifecycle(f.scope(owner), hireWorker(owner)));
            const interruptTarget = (firstHire as { agent: { id: ThreadId } }).agent.id;
            const secondHire = yield* f.provide(
              agentLifecycle(f.scope(owner), hireWorker(owner, "hire-restart-helper")),
            );
            const restartTarget = (secondHire as { agent: { id: ThreadId } }).agent.id;
            for (const id of [interruptTarget, restartTarget]) {
              const index = f.threads.findIndex((entry) => entry.id === id);
              f.threads[index] = {
                ...f.threads[index]!,
                session: {
                  sessionId: "waiting-session",
                  status: "waiting",
                  activeTurnId: null,
                  updatedAt: now,
                } as unknown as OrchestrationThreadShell["session"],
                latestTurn: null,
                latestUserMessageAt: now,
              };
            }

            const interrupted = yield* f.provide(
              agentInterrupt(f.scope(admin), {
                command: "agent.interrupt",
                threadId: interruptTarget,
                key: "interrupt-stale-waiting-session",
              }),
            );
            expect(interrupted).toMatchObject({
              content: "Stale waiting session stopped so queued work can retry.",
              threadId: interruptTarget,
            });

            const restarted = yield* f.provide(
              agentRestart(f.scope(admin), {
                command: "agent.restart",
                threadId: restartTarget,
                key: "restart-stale-waiting-session",
              }),
            );
            expect(restarted).toMatchObject({ threadId: restartTarget, restarted: true });
            expect(
              f.commands.filter((command) => command.type === "thread.session.stop"),
            ).toHaveLength(2);
            expect(f.commands.some((command) => command.type === "thread.turn.interrupt")).toBe(
              false,
            );
          } finally {
            f.cleanup();
          }
        }),
    );
    it.effect("interrupt dismisses a completed-turn async input so restart can proceed", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const hire = yield* f.provide(agentLifecycle(f.scope(owner), hireWorker(owner)));
          const worker = (hire as { agent: { id: ThreadId } }).agent.id;
          f.setOrphanedUserInput(worker);
          const interrupted = yield* f.provide(
            agentInterrupt(f.scope(admin), {
              command: "agent.interrupt",
              threadId: worker,
              key: "dismiss-orphaned-codex-question",
            }),
          );
          expect(interrupted).toMatchObject({
            content: "Orphaned requests dismissed; queued work can now start.",
            threadId: worker,
          });
          expect(
            f.commands.filter((command) => command.type === "thread.user-input.dismiss"),
          ).toHaveLength(1);
          const restarted = yield* f.provide(
            agentRestart(f.scope(admin), {
              command: "agent.restart",
              threadId: worker,
              key: "restart-after-orphan-dismissal",
            }),
          );
          expect(restarted).toMatchObject({ threadId: worker, restarted: true });
          expect(
            f.commands.filter((command) => command.type === "thread.session.stop"),
          ).toHaveLength(1);
        } finally {
          f.cleanup();
        }
      }),
    );
    it.effect("restart clears a proven capacity wait", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const hire = yield* f.provide(agentLifecycle(f.scope(owner), hireWorker(owner)));
          const worker = (hire as { agent: { id: ThreadId } }).agent.id;
          f.setCapacityWait(worker);
          const restarted = yield* f.provide(
            agentRestart(f.scope(admin), {
              command: "agent.restart",
              threadId: worker,
              key: "restart-capacity-wait",
            }),
          );
          expect(restarted).toMatchObject({ threadId: worker, restarted: true });
          expect(
            f.commands.filter((command) => command.type === "thread.activity.append"),
          ).toHaveLength(1);
          expect(f.commands.some((command) => command.type === "thread.session.stop")).toBe(true);
        } finally {
          f.cleanup();
        }
      }),
    );
    it.effect("restart stops a starting session that has no active turn", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const hire = yield* f.provide(agentLifecycle(f.scope(owner), hireWorker(owner)));
          const worker = (hire as { agent: { id: ThreadId } }).agent.id;
          const index = f.threads.findIndex((entry) => entry.id === worker);
          f.threads[index] = {
            ...f.threads[index]!,
            session: {
              sessionId: "starting-session",
              status: "starting",
              activeTurnId: null,
              updatedAt: now,
            } as unknown as OrchestrationThreadShell["session"],
          };

          const restarted = yield* f.provide(
            agentRestart(f.scope(admin), {
              command: "agent.restart",
              threadId: worker,
              key: "restart-starting-session",
            }),
          );
          expect(restarted).toMatchObject({ threadId: worker, restarted: true });
          expect(
            f.commands.filter((command) => command.type === "thread.session.stop"),
          ).toMatchObject([{ onlyIfStartingWithoutTurn: true }]);
        } finally {
          f.cleanup();
        }
      }),
    );
    it.effect(
      "restart does not report success when an already-stopped seat starts no queued work",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            const hire = yield* f.provide(agentLifecycle(f.scope(owner), hireWorker(owner)));
            const worker = (hire as { agent: { id: ThreadId } }).agent.id;
            const index = f.threads.findIndex((entry) => entry.id === worker);
            f.threads[index] = {
              ...f.threads[index]!,
              session: {
                sessionId: "old",
                status: "stopped",
                activeTurnId: null,
                updatedAt: now,
              } as unknown as OrchestrationThreadShell["session"],
            };
            const restarted = yield* f.provide(
              agentRestart(f.scope(admin), {
                command: "agent.restart",
                threadId: worker,
                key: "restart-already-stopped",
              }),
            );
            expect(restarted).toMatchObject({
              threadId: worker,
              restarted: false,
              reason: "already stopped; no queued work was started",
            });
            expect(f.commands.some((command) => command.type === "thread.session.stop")).toBe(
              false,
            );
          } finally {
            f.cleanup();
          }
        }),
    );
  },
);
