// @effect-diagnostics preferSchemaOverJson:off - snapshots logical Board state for refusal preservation.
// @effect-diagnostics anyUnknownInErrorContext:off - refusal assertions flip an intentionally opaque tool-result channel.
// @effect-diagnostics globalErrorInEffectFailure:off - synthetic failures probe interrupted durable stages.
// @effect-diagnostics nodeBuiltinImport:off - the fixture exercises the real Board SQLite boundary.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  OrchestrationThreadNotIdleError,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type ServerProvider,
} from "@t3tools/contracts";
import { withAiAccountScope, type AiAccountPresets } from "@t3tools/contracts/settings";
import { BoardStore, openExistingBoardStore } from "@turnless/board-engine";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  make,
  ProjectBoardService,
  ROSTER_ADMINISTRATORS_FILE,
} from "../../ProjectBoardService.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { agentLifecycle } from "./agentLifecycle.ts";
import { installWorkSchema } from "../../../../../../turnless/modules/coordination/work-schema.mjs";
import { setTaskProjectEnabled } from "../../../../../../turnless/modules/coordination/tasks.mjs";
import { installDecisionSchema } from "../../../../../../turnless/modules/coordination/records.mjs";

const now = "2026-09-30T00:00:00.000Z";
const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const projectC = ProjectId.make("project-c");
const admin = ThreadId.make("00000000-0000-4000-8000-0000000000ad");
const worker = ThreadId.make("worker-thread");
const outsider = ThreadId.make("other-board-thread");
const personal = ProviderInstanceId.make("personal");
const work = ProviderInstanceId.make("work");
const disabled = ProviderInstanceId.make("disabled");

// Project A uses the personal preset, so the work account is excluded there by
// the same preset scoping the live projection applies.
const presets: AiAccountPresets = {
  defaultPreset: "any",
  personal: [personal, disabled],
  work: [work],
  projects: { [projectA]: "personal" },
};

function thread(
  id: ThreadId,
  projectId: ProjectId,
  title: string,
  modelSelection: OrchestrationThreadShell["modelSelection"] = {
    instanceId: personal,
    model: "gpt",
  },
): OrchestrationThreadShell {
  return {
    id,
    projectId,
    title,
    modelSelection,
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
  };
}

const catalog = (instanceId: ProviderInstanceId, enabled = true) =>
  ({
    instanceId,
    enabled,
    models: [
      {
        slug: "gpt",
        name: "GPT",
        capabilities: {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              type: "select",
              label: "Effort",
              options: [
                { id: "medium", label: "Medium" },
                { id: "high", label: "High" },
              ],
            },
            { id: "fastMode", type: "boolean", label: "Fast" },
          ],
        },
      },
    ],
  }) as unknown as ServerProvider;

interface Faults {
  createBefore: number;
  createAfter: number;
  archiveBefore: number;
  archiveAfter: number;
  unarchiveBefore: number;
  unarchiveAfter: number;
  detail: number;
  outstanding: boolean;
  archiveRefusal: "busy" | "unknown" | "project-changed" | null;
}

function fixture(administrators: ReadonlyArray<string> | null = [admin]) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-lifecycle-")),
  );
  NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "synthetic\n", { mode: 0o600 });
  const database = NodePath.join(root, "shared.sqlite");
  const other = NodePath.join(root, "other.sqlite");
  const store = new BoardStore({ path: database });
  installWorkSchema(store);
  for (const id of [admin, worker])
    store.db
      .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
      .run(projectA, id);
  setTaskProjectEnabled(store, projectA, true);
  store.close();
  new BoardStore({ path: other }).close();
  NodeFS.writeFileSync(
    NodePath.join(root, "board-view.json"),
    JSON.stringify({
      version: "turnless.board-view.v2",
      projects: [
        { projectId: projectA, title: "A", database },
        { projectId: projectB, title: "B", database },
        { projectId: projectC, title: "C", database: other },
      ],
    }),
    { mode: 0o600 },
  );
  if (administrators !== null)
    NodeFS.writeFileSync(
      NodePath.join(root, ROSTER_ADMINISTRATORS_FILE),
      JSON.stringify({ version: 1, administrators }),
      { mode: 0o600 },
    );
  const threads: OrchestrationThreadShell[] = [
    thread(admin, projectA, "Operator"),
    thread(worker, projectA, "Worker"),
    thread(outsider, projectC, "Other Board"),
  ];
  const commands: OrchestrationCommand[] = [];
  const receipts = new Map<string, number>();
  const faults: Faults = {
    createBefore: 0,
    createAfter: 0,
    archiveBefore: 0,
    archiveAfter: 0,
    unarchiveBefore: 0,
    unarchiveAfter: 0,
    detail: 0,
    outstanding: false,
    archiveRefusal: null,
  };
  let sequence = 10;
  const project = (id: ProjectId) =>
    withAiAccountScope(
      { id, allowedProviderInstanceIds: null } as unknown as OrchestrationProjectShell,
      presets,
    );
  // Like production: the shell snapshot and thread lookup exclude archived
  // threads, which only the archived snapshot returns.
  const query = {
    hasOutstandingTurns: () => Effect.sync(() => faults.outstanding),
    getShellSnapshot: () =>
      Effect.sync(() => ({
        snapshotSequence: sequence,
        projects: [],
        threads: threads.filter((entry) => entry.archivedAt === null),
        updatedAt: now,
      })),
    getArchivedShellSnapshot: () =>
      Effect.sync(() => ({
        snapshotSequence: sequence,
        projects: [],
        threads: threads.filter((entry) => entry.archivedAt !== null),
        updatedAt: now,
      })),
    getThreadShellById: (id: ThreadId) =>
      Effect.sync(() =>
        Option.fromNullishOr(threads.find((entry) => entry.id === id && entry.archivedAt === null)),
      ),
    getProjectShellById: (id: ProjectId) => Effect.succeed(Option.some(project(id))),
    getThreadDetailSnapshot: () =>
      Effect.suspend(() => {
        if (faults.detail > 0) {
          faults.detail -= 1;
          return Effect.fail(new Error("projection read failed"));
        }
        return Effect.succeed(Option.none());
      }),
  } as unknown as ProjectionSnapshotQuery["Service"];
  // Mirrors the engine contract used here: an accepted command ID replays its
  // receipt, a thread ID can be created once, and archive keeps the thread.
  const engine = {
    dispatch: (command: OrchestrationCommand) =>
      Effect.suspend(() => {
        commands.push(command);
        const prior = receipts.get(command.commandId);
        if (prior !== undefined) return Effect.succeed({ sequence: prior });
        const kind =
          command.type === "thread.create"
            ? "create"
            : command.type === "thread.unarchive"
              ? "unarchive"
              : "archive";
        if (command.type === "thread.archive" && faults.archiveRefusal)
          return Effect.fail(
            new OrchestrationThreadNotIdleError({
              commandId: command.commandId,
              threadId: command.threadId,
              noWrite: true,
              reason: faults.archiveRefusal,
            }),
          );
        if (faults[`${kind}Before`] > 0) {
          faults[`${kind}Before`] -= 1;
          return Effect.fail(new Error("engine unavailable before receipt"));
        }
        if (command.type === "thread.create") {
          if (threads.some((entry) => entry.id === command.threadId))
            return Effect.fail(new Error("thread already exists"));
          threads.push(
            thread(command.threadId, command.projectId, command.title, command.modelSelection),
          );
        } else if (command.type === "thread.archive") {
          const index = threads.findIndex((entry) => entry.id === command.threadId);
          threads[index] = { ...threads[index]!, archivedAt: now };
        } else if (command.type === "thread.unarchive") {
          const index = threads.findIndex((entry) => entry.id === command.threadId);
          threads[index] = { ...threads[index]!, archivedAt: null };
        } else return Effect.die("unexpected command");
        receipts.set(command.commandId, ++sequence);
        if (faults[`${kind}After`] > 0) {
          faults[`${kind}After`] -= 1;
          return Effect.fail(new Error("reply lost after receipt"));
        }
        return Effect.succeed({ sequence });
      }),
  } as unknown as OrchestrationEngineService["Service"];
  const registry = {
    getProviders: Effect.succeed([catalog(personal), catalog(work), catalog(disabled, false)]),
  } as unknown as ProviderRegistry["Service"];
  const scope = (invokingThreadId: ThreadId = admin, projectId: ProjectId = projectA) => ({
    invokingThreadId,
    projectId,
    threads,
  });
  const open = () => openExistingBoardStore({ path: database, readOnly: true });
  const count = (sql: string, ...params: string[]) => {
    const check = open();
    try {
      return (check.db.prepare<{ n: number }>(sql).get(...params)?.n ?? 0) as number;
    } finally {
      check.close();
    }
  };
  return { root, database, threads, commands, faults, query, engine, registry, scope, open, count };
}

function logicalBoardState(database: string) {
  const store = openExistingBoardStore({ path: database, readOnly: true });
  try {
    return store.db
      .prepare<{ name: string }>("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
      .all()
      .map(({ name }) => [
        name,
        store.db
          .prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`)
          .all()
          .map((row) => JSON.stringify(row))
          .sort(),
      ]);
  } finally {
    store.close();
  }
}

type Fixture = ReturnType<typeof fixture>;

const provide =
  (f: Fixture) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const board = yield* make(f.root, f.query);
      return yield* effect.pipe(
        Effect.provideService(ProjectBoardService, board),
        Effect.provideService(ProjectionSnapshotQuery, f.query),
        Effect.provideService(OrchestrationEngineService, f.engine),
        Effect.provideService(ProviderRegistry, f.registry),
      );
    });

const hire = {
  command: "agent.create" as const,
  key: "hire-reviewer",
  title: "Reviewer",
  projectId: projectA,
  modelSelection: {
    instanceId: personal,
    model: "gpt",
    options: [
      { id: "reasoningEffort", value: "high" },
      { id: "fastMode", value: false },
    ],
  },
  role: "Reviewer",
  reportsTo: admin,
  brief: { title: "Review the release", body: "Check the release notes." },
};

const { brief: _brief, ...unbriefed } = hire;
const creates = (f: Fixture) => f.threads.filter((entry) => entry.title === hire.title).length;

it.layer(Layer.mergeAll(NodeServices.layer, ServerSettings.layerTest()))(
  "agent lifecycle",
  (it) => {
    it.effect(
      "restores archived agents through native dispatch, preserving metadata and replaying lost replies",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            const board = yield* make(f.root, f.query);
            yield* board.execute(f.scope(), {
              command: "roster.put",
              key: "setup-seat",
              id: worker,
              expectedVersion: 0,
              role: "worker",
              reportsTo: admin,
              lifecycle: "active",
              aliases: ["reviewer"],
              seat: { outcome: "Review releases" },
            });
            const archived = yield* provide(f)(
              agentLifecycle(f.scope(), {
                command: "agent.archive",
                key: "archive-test",
                threadId: worker,
                expectedVersion: 1,
              }),
            );
            expect(archived).toMatchObject({ agent: { lifecycle: "archived", version: 2 } });
            const listed = yield* board.execute(f.scope(), {
              command: "roster.list",
              includeArchived: true,
            });
            expect(listed).toMatchObject({
              result: {
                members: expect.arrayContaining([
                  expect.objectContaining({ id: worker, version: 2, lifecycle: "archived" }),
                ]),
              },
            });
            const request = {
              command: "agent.unarchive" as const,
              key: "restore-test",
              threadId: worker,
              expectedVersion: 2,
            };
            f.faults.unarchiveBefore = 1;
            const failed = yield* provide(f)(agentLifecycle(f.scope(), request)).pipe(Effect.flip);
            expect(failed.detail).toContain("same key");
            expect(f.threads.find((thread) => thread.id === worker)?.archivedAt).toBe(now);
            f.faults.unarchiveAfter = 1;
            const restored = yield* provide(f)(agentLifecycle(f.scope(), request));
            expect(restored).toMatchObject({
              stage: "unarchived",
              agent: {
                id: worker,
                lifecycle: "active",
                version: 3,
                role: "worker",
                reportsTo: admin,
                aliases: ["reviewer"],
                seat: { outcome: "Review releases" },
              },
            });
            const replay = yield* provide(f)(agentLifecycle(f.scope(), request));
            expect(replay).toMatchObject({ replayed: true, agent: { version: 3 } });
            expect(
              f.commands.filter((command) => command.type === "thread.unarchive"),
            ).toHaveLength(2);
            const changed = yield* provide(f)(
              agentLifecycle(f.scope(), { ...request, expectedVersion: 3 }),
            ).pipe(Effect.flip);
            expect(changed.code).toBe("idempotency_conflict");
          } finally {
            NodeFS.rmSync(f.root, { recursive: true, force: true });
          }
        }),
    );

    it.effect(
      "a restored seat gets Onboarding from its manager: basics, seat and decisions since archive",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            const board = yield* make(f.root, f.query);
            yield* board.execute(f.scope(), {
              command: "roster.put",
              key: "setup-seat",
              id: worker,
              expectedVersion: 0,
              role: "worker",
              reportsTo: admin,
              lifecycle: "active",
              aliases: [],
              seat: { outcome: "Review releases" },
            });
            yield* provide(f)(
              agentLifecycle(f.scope(), {
                command: "agent.archive",
                key: "archive-onboarding",
                // By name, whatever its case, and with no roster version.
                name: "worker",
              }),
            );
            const store = new BoardStore({ path: NodePath.join(f.root, "shared.sqlite") });
            try {
              installDecisionSchema(store);
              const decide = store.db.prepare(
                `INSERT INTO turnless_decisions(id,text,decided_by,decided_at,scope,replaces,
                recorded_by,key,created_at,heading) VALUES(?,?,'user',?,?,?,?,?,?,?)`,
              );
              const decisions = [
                ["d-1", "Before the archive.", "2000-01-01T00:00:00.000Z", "company", null, null],
                ["d-2", "Ship plain tools.", "2999-01-01T00:00:00.000Z", "company", null, null],
                ["d-3", "Superseded call.", "2999-01-02T00:00:00.000Z", "company", null, null],
                ["d-4", "Replacement call.", "2999-01-03T00:00:00.000Z", projectA, "d-3", null],
                ["d-5", "- Rule one.", "2999-01-04T00:00:00.000Z", "company", null, "How we ship"],
                ["d-6", "Another Board's call.", "2999-01-05T00:00:00.000Z", projectC, null, null],
              ] as const;
              for (const [id, text, at, scope, replaces, heading] of decisions)
                decide.run(id, text, at, scope, replaces, admin, id, at, heading);
            } finally {
              store.close();
            }
            const request = {
              command: "agent.unarchive" as const,
              key: "restore-onboarding",
              threadId: worker,
              expectedVersion: 2,
            };
            const restored = (yield* provide(f)(agentLifecycle(f.scope(), request))) as {
              onboarding: { taskId: string };
            };
            const check = f.open();
            try {
              const task = check.get(restored.onboarding.taskId);
              expect(task).toMatchObject({ title: "Onboarding", author: admin });
              expect(
                check.db
                  .prepare<{ owner: string }>("SELECT owner FROM turnless_tasks WHERE id=?")
                  .get(restored.onboarding.taskId)?.owner,
              ).toBe(worker);
              expect(task.body).toContain("## How we ship\n\n- Rule one.");
              expect(task.body).toContain("Kind: worker.\nOutcome: Review releases");
              expect(task.body).toContain(`You report to Operator (ID ${admin}).`);
              expect(task.body).toContain("(since you were archived)");
              expect(task.body).toContain("- d-2 2999-01-01 the user: Ship plain tools.");
              expect(task.body).toContain("- d-4 2999-01-03 the user: Replacement call.");
              for (const left of ["d-1 ", "d-3 ", "d-5 ", "d-6 "])
                expect(task.body).not.toContain(`- ${left}`);
              expect(
                task.body.endsWith("Dispose this with one line: your next move under these rules."),
              ).toBe(true);
            } finally {
              check.close();
            }
            const replay = yield* provide(f)(agentLifecycle(f.scope(), request));
            expect(replay).toMatchObject({ replayed: true, onboarding: restored.onboarding });
            expect(f.count("SELECT count(*) n FROM messages WHERE title='Onboarding'")).toBe(1);
          } finally {
            NodeFS.rmSync(f.root, { recursive: true, force: true });
          }
        }),
    );
    it.effect(
      "engine idle archive preflight keeps the roster active for incomplete, unadopted and outstanding turns",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            const index = f.threads.findIndex((thread) => thread.id === worker);
            const clean = f.threads[index]!;
            const session = {
              threadId: worker,
              status: "ready" as const,
              providerName: "codex",
              runtimeMode: "approval-required" as const,
              activeTurnId: null,
              lastError: null,
              updatedAt: now,
            };
            const completed = {
              state: "completed",
              requestedAt: now,
              completedAt: now,
            } as OrchestrationThreadShell["latestTurn"];
            const cases = [
              {
                patch: {
                  session,
                  latestTurn: completed,
                  latestUserMessageAt: "2026-09-30T00:00:01.000Z",
                },
                reason: "busy",
              },
              {
                patch: { session, latestTurn: { ...completed!, completedAt: null } },
                reason: "unknown",
              },
              { patch: { session: null, latestTurn: completed }, reason: "unknown" },
              {
                patch: {
                  session: { ...session, status: "error" as const },
                  latestTurn: { ...completed!, requestedAt: "2026-09-30T00:00:01.000Z" },
                },
                reason: "unknown",
              },
              { patch: { session, latestTurn: completed }, reason: "busy", outstanding: true },
            ];
            for (const [caseIndex, testCase] of cases.entries()) {
              f.threads[index] = { ...clean, ...testCase.patch };
              f.faults.outstanding = testCase.outstanding ?? false;
              const denied = yield* provide(f)(
                agentLifecycle(f.scope(), {
                  command: "agent.archive",
                  key: `idle-case-${caseIndex}`,
                  threadId: worker,
                  expectedVersion: 0,
                }),
              ).pipe(Effect.flip);
              expect(denied.message).toContain(`archive refused: ${testCase.reason}`);
              expect(
                f.count(
                  "SELECT count(*) n FROM turnless_agent_roster WHERE native_thread_id=? AND lifecycle='archived'",
                  worker,
                ),
              ).toBe(0);
              expect(f.count("SELECT count(*) n FROM turnless_agent_operations")).toBe(0);
            }
            expect(f.commands).toHaveLength(0);
          } finally {
            NodeFS.rmSync(f.root, { recursive: true, force: true });
          }
        }),
    );

    it.effect(
      "a final engine no-write refusal exposes its exact reason and retains the keyed archive",
      () =>
        Effect.gen(function* () {
          for (const reason of ["busy", "unknown", "project-changed"] as const) {
            const f = fixture();
            try {
              f.faults.archiveRefusal = reason;
              const input = {
                command: "agent.archive" as const,
                key: "race-archive",
                threadId: worker,
                expectedVersion: 0,
              };
              const denied = yield* provide(f)(agentLifecycle(f.scope(), input)).pipe(Effect.flip);
              expect(denied.message).toContain(`${reason} (no write)`);
              expect(f.threads.find((thread) => thread.id === worker)?.archivedAt).toBeNull();
              expect(
                f.count(
                  "SELECT count(*) n FROM turnless_agent_operations WHERE stage='roster-archived'",
                ),
              ).toBe(1);
              expect(
                f.count(
                  "SELECT count(*) n FROM turnless_agent_roster WHERE native_thread_id=? AND lifecycle='archived'",
                  worker,
                ),
              ).toBe(1);
              f.faults.archiveRefusal = null;
              expect(yield* provide(f)(agentLifecycle(f.scope(), input))).toMatchObject({
                stage: "archived",
                history: "retained",
              });
              expect(new Set(f.commands.map((command) => command.commandId)).size).toBe(1);
            } finally {
              NodeFS.rmSync(f.root, { recursive: true, force: true });
            }
          }
        }),
    );

    it.effect("a native-active but roster-archived administrator cannot hire or archive", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const store = openExistingBoardStore({ path: f.database, readOnly: false });
          store.db
            .prepare(
              "INSERT OR REPLACE INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'archived',1)",
            )
            .run(projectA, admin);
          store.close();
          for (const input of [
            unbriefed,
            {
              command: "agent.archive" as const,
              key: "denied-archive",
              threadId: worker,
              expectedVersion: 0,
            },
          ]) {
            const denied = yield* provide(f)(agentLifecycle(f.scope(), input)).pipe(Effect.flip);
            expect(denied.message).toContain("Archived roster members");
          }
          expect(f.commands).toHaveLength(0);
          expect(f.count("SELECT count(*) n FROM turnless_agent_operations")).toBe(0);
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );
    it.effect("refuses unauthorized callers and targets outside the caller's Board", () =>
      Effect.gen(function* () {
        for (const administrators of [null, [], [worker]]) {
          const f = fixture(administrators);
          try {
            const denied = yield* provide(f)(agentLifecycle(f.scope(), hire)).pipe(Effect.flip);
            expect(denied.code).toBe("permission_denied");
            expect(f.commands).toHaveLength(0);
          } finally {
            NodeFS.rmSync(f.root, { recursive: true, force: true });
          }
        }
        const f = fixture();
        try {
          const foreign = yield* provide(f)(
            agentLifecycle(f.scope(), { ...hire, projectId: projectC }),
          ).pipe(Effect.flip);
          expect(foreign.code).toBe("cross_project");
          const catalogDenied = yield* provide(f)(
            agentLifecycle(f.scope(), { command: "agent.catalog", projectId: projectC }),
          ).pipe(Effect.flip);
          expect(catalogDenied.code).toBe("cross_project");
          NodeFS.chmodSync(NodePath.join(f.root, ROSTER_ADMINISTRATORS_FILE), 0o644);
          const loose = yield* provide(f)(agentLifecycle(f.scope(), hire)).pipe(Effect.flip);
          expect(loose.code).toBe("permission_denied");
          expect(f.commands).toHaveLength(0);
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect("does not write Board registration metadata before rejected account policy", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const before = logicalBoardState(f.database);
          const refused = yield* provide(f)(
            agentLifecycle(f.scope(), {
              ...unbriefed,
              modelSelection: { ...unbriefed.modelSelection, instanceId: work },
            }),
          ).pipe(Effect.flip);
          expect(refused.code).toBe("work_conflict");
          expect(refused.message).toContain("account is not enabled and available");
          expect(f.commands).toHaveLength(0);
          expect(logicalBoardState(f.database)).toEqual(before);
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );
    it.effect(
      "does not write Board registration metadata before rejected missing catalog project",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            const missing = {
              ...f,
              query: { ...f.query, getProjectShellById: () => Effect.succeed(Option.none()) },
            };
            const before = logicalBoardState(f.database);
            const refused = yield* provide(missing)(
              agentLifecycle(f.scope(), {
                command: "agent.catalog",
                projectId: projectA,
              }),
            ).pipe(Effect.flip);
            expect(refused.code).toBe("work_conflict");
            expect(refused.message).toContain("target project is unavailable");
            expect(f.commands).toHaveLength(0);
            expect(logicalBoardState(f.database)).toEqual(before);
          } finally {
            NodeFS.rmSync(f.root, { recursive: true, force: true });
          }
        }),
    );

    it.effect("uses project account policy and the live catalog without an override", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const listed = (yield* provide(f)(
            agentLifecycle(f.scope(), { command: "agent.catalog", projectId: projectA }),
          )) as { accounts: Array<{ instanceId: string }> };
          expect(listed.accounts.map((entry) => entry.instanceId)).toEqual([personal]);
          const sharedCatalog = (yield* provide(f)(
            agentLifecycle(f.scope(), { command: "agent.catalog", projectId: projectB }),
          )) as { accounts: Array<{ instanceId: string }> };
          expect(sharedCatalog.accounts.map((entry) => entry.instanceId)).toEqual([personal, work]);
          for (const request of [
            { ...hire, modelSelection: { ...hire.modelSelection, instanceId: work } },
            { ...hire, modelSelection: { ...hire.modelSelection, instanceId: disabled } },
            { ...hire, modelSelection: { ...hire.modelSelection, model: "invented" } },
            {
              ...hire,
              modelSelection: {
                ...hire.modelSelection,
                options: [{ id: "reasoningEffort", value: "ultra" }],
              },
            },
            {
              ...hire,
              modelSelection: {
                ...hire.modelSelection,
                options: [{ id: "fastMode", value: "yes" }],
              },
            },
          ]) {
            const refused = yield* provide(f)(agentLifecycle(f.scope(), request)).pipe(Effect.flip);
            expect(refused.code).toBe("work_conflict");
          }
          expect(f.commands).toHaveLength(0);
          expect(f.count("SELECT count(*) n FROM turnless_agent_operations")).toBe(0);
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect("hires once with exact readback, replays by key and refuses a conflicting key", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const result = (yield* provide(f)(agentLifecycle(f.scope(), hire))) as {
            stage: string;
            agent: { id: string };
            brief: { taskId: string };
          };
          expect(result).toMatchObject({
            stage: "briefed",
            created: true,
            agent: {
              title: "Reviewer",
              projectId: projectA,
              modelSelection: hire.modelSelection,
              role: "Reviewer",
              reportsTo: admin,
              lifecycle: "active",
              version: 1,
            },
            brief: { delivery: "idle-only" },
          });
          const created = f.threads.find((entry) => entry.id === result.agent.id)!;
          expect(created.modelSelection).toEqual(hire.modelSelection);
          expect(created.runtimeMode).toBe("approval-required");
          const listed = (yield* provide(f)(
            Effect.gen(function* () {
              return yield* (yield* ProjectBoardService).execute(f.scope(), {
                command: "roster.list",
              });
            }),
          )) as { result: { members: Array<Record<string, unknown>> } };
          expect(listed.result.members).toContainEqual(
            expect.objectContaining({
              id: result.agent.id,
              model: "gpt",
              role: "Reviewer",
              reportsTo: admin,
              lifecycle: "active",
            }),
          );
          const brief = f.open();
          try {
            const task = brief.db
              .prepare<{ owner: string; state: string }>(
                "SELECT owner,state FROM turnless_tasks WHERE id=?",
              )
              .get(result.brief.taskId);
            expect(task).toMatchObject({ state: "queued" });
            expect(brief.get(result.brief.taskId).body).toBe(hire.brief.body);
            // Onboarding comes first, from the manager, for the last 14 days.
            const onboarding = brief.get(
              (result as unknown as { onboarding: { taskId: string } }).onboarding.taskId,
            );
            expect(onboarding).toMatchObject({ title: "Onboarding", author: admin });
            expect(onboarding.body).toContain("You're Reviewer.\nKind: Reviewer.");
            expect(onboarding.body).toContain("(new to the team, so the last 14 days)");
            expect(
              brief.db
                .prepare<{ title: string }>("SELECT title FROM messages ORDER BY rowid")
                .all()
                .map((row) => row.title),
            ).toEqual(["Onboarding", hire.brief.title]);
          } finally {
            brief.close();
          }

          const dispatched = f.commands.length;
          expect(yield* provide(f)(agentLifecycle(f.scope(), hire))).toEqual({
            ...result,
            replayed: true,
          });
          expect(f.commands).toHaveLength(dispatched);
          const conflict = yield* provide(f)(
            agentLifecycle(f.scope(), { ...hire, role: "Builder" }),
          ).pipe(Effect.flip);
          expect(conflict.code).toBe("idempotency_conflict");
          expect(creates(f)).toBe(1);
          expect(f.count("SELECT count(*) n FROM turnless_tasks")).toBe(2);

          // A second, cross-project hire on the same Board without a brief.
          const shared = (yield* provide(f)(
            agentLifecycle(f.scope(), {
              ...unbriefed,
              key: "hire-shared",
              title: "Shared builder",
              projectId: projectB,
              modelSelection: { instanceId: work, model: "gpt" },
              role: null,
              reportsTo: "owner",
            }),
          )) as { stage: string; agent: { projectId: string; reportsTo: string } };
          expect(shared).toMatchObject({
            stage: "ready",
            brief: null,
            agent: { projectId: projectB, reportsTo: "owner", role: null },
          });
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect("a seat hire composes and queues the welcome brief and shows the seat", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const seat = {
            title: "Release owner",
            kind: "owner" as const,
            outcome: "Turnless ships signed and notarized.",
            context: "A broken install costs every mobile sale.",
          };
          const result = (yield* provide(f)(
            agentLifecycle(f.scope(), { ...unbriefed, key: "hire-seat", role: null, seat }),
          )) as { stage: string; agent: { id: string }; brief: { taskId: string } };
          expect(result).toMatchObject({
            stage: "briefed",
            agent: {
              role: "owner",
              seat: { kind: "owner", outcome: seat.outcome },
            },
            brief: { status: "queued", delivery: "idle-only" },
          });
          const store = f.open();
          try {
            const brief = store.get(result.brief.taskId);
            expect(brief.title).toBe("Welcome, Reviewer");
            expect(brief.body).toContain("You're Reviewer. You're an owner");
            expect(brief.body).toContain("Your outcome: Turnless ships signed and notarized.");
            expect(brief.body).toContain("A broken install costs every mobile sale.");
            expect(brief.body).toContain("Who's on the team right now:");
            expect(brief.body).toContain("notes.write");
          } finally {
            store.close();
          }
          const listed = (yield* provide(f)(
            Effect.gen(function* () {
              return yield* (yield* ProjectBoardService).execute(f.scope(), {
                command: "roster.list",
              });
            }),
          )) as { result: { members: Array<Record<string, unknown>> } };
          expect(listed.result.members).toContainEqual(
            expect.objectContaining({
              id: result.agent.id,
              role: "owner",
              seat: { kind: "owner", outcome: seat.outcome },
            }),
          );
          // A role that isn't the seat kind is refused before anything is created.
          const refused = yield* provide(f)(
            agentLifecycle(f.scope(), { ...unbriefed, key: "hire-seat-2", seat }),
          ).pipe(Effect.flip);
          expect(refused.message).toContain("seat kind");
          expect(creates(f)).toBe(1);
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect("a preview shows the exact brief, creates nothing, and the hire then sends it", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const seat = {
            title: "Release owner",
            kind: "owner" as const,
            outcome: "Turnless ships signed and notarized.",
          };
          const request = { ...unbriefed, key: "hire-seat", role: null, seat };
          const tables = () =>
            [
              "turnless_agent_operations",
              "turnless_agent_roster",
              "turnless_agent_seats",
              "turnless_tasks",
            ].map((table) => f.count(`SELECT count(*) n FROM ${table}`));
          const before = tables();
          // Without company basics there is no "How we work here".
          const plain = (yield* provide(f)(
            agentLifecycle(f.scope(), { ...request, preview: true }),
          )) as { brief: { body: string } };
          expect(plain.brief.body).not.toContain("How we work here");
          yield* provide(f)(
            Effect.gen(function* () {
              return yield* (yield* ProjectBoardService).company(f.scope(), {
                command: "company.write",
                text: "We write plainly and ship small.",
              });
            }),
          );
          const preview = (yield* provide(f)(
            agentLifecycle(f.scope(), { ...request, preview: true }),
          )) as { preview: true; brief: { title: string; body: string } };
          expect(preview).toMatchObject({ preview: true, brief: { title: "Welcome, Reviewer" } });
          expect(preview.brief.body).toContain(
            "How we work here:\nWe write plainly and ship small.",
          );
          expect(preview.brief.body.indexOf("How we work here")).toBeLessThan(
            preview.brief.body.indexOf("Who's on the team right now"),
          );
          expect(f.commands).toHaveLength(0);
          expect(creates(f)).toBe(0);
          expect(tables()).toEqual(before);

          // The hire with the same key sends exactly what was previewed.
          const result = (yield* provide(f)(agentLifecycle(f.scope(), request))) as {
            brief: { taskId: string };
          };
          const store = f.open();
          try {
            expect(store.get(result.brief.taskId).body).toBe(preview.brief.body);
          } finally {
            store.close();
          }
          // A preview of a used key is refused, not replayed.
          const reused = yield* provide(f)(
            agentLifecycle(f.scope(), { ...request, preview: true }),
          ).pipe(Effect.flip);
          expect(reused.detail).toContain("already belongs to a hire");
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect("a preview is refused wherever the hire is, and both leave nothing behind", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const seat = { title: "Builder", kind: "worker" as const, outcome: "Build it." };
          const base = { ...unbriefed, key: "hire-refused", role: null, seat };
          const cases = [
            { ...base, role: "Reviewer" },
            { ...base, modelSelection: { instanceId: work, model: "gpt" } },
            { ...base, modelSelection: { instanceId: personal, model: "missing" } },
            { ...base, projectId: projectC },
            { ...base, reportsTo: outsider },
          ];
          for (const request of cases) {
            const hire = yield* provide(f)(agentLifecycle(f.scope(), request)).pipe(Effect.flip);
            const preview = yield* provide(f)(
              agentLifecycle(f.scope(), { ...request, preview: true }),
            ).pipe(Effect.flip);
            expect(preview.code).toBe(hire.code);
            expect(preview.detail).toBe(hire.detail);
          }
          // A non-administrator, non-owner may not preview either.
          const outsiderPreview = yield* provide(f)(
            agentLifecycle(f.scope(worker), { ...base, preview: true }),
          ).pipe(Effect.flip);
          expect(outsiderPreview.code).toBe("permission_denied");
          // An undeliverable brief is refused in both.
          const store = openExistingBoardStore({ path: f.database, readOnly: false });
          try {
            setTaskProjectEnabled(store, projectA, false);
          } finally {
            store.close();
          }
          const undeliverable = yield* provide(f)(
            agentLifecycle(f.scope(), { ...base, preview: true }),
          ).pipe(Effect.flip);
          expect(undeliverable.message).toContain("brief cannot be delivered");
          expect(f.commands).toHaveLength(0);
          expect(f.count("SELECT count(*) n FROM turnless_agent_operations")).toBe(0);
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect("an edited final brief is sent exactly as given and a retry sends it again", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          yield* provide(f)(
            Effect.gen(function* () {
              return yield* (yield* ProjectBoardService).company(f.scope(), {
                command: "company.write",
                text: "Not added to a final brief.",
              });
            }),
          );
          const brief = {
            title: "Welcome, release owner",
            body: "Edited by the founder.\n\nYou own the release. Ask me before anything public.",
          };
          const request = {
            ...unbriefed,
            key: "hire-final",
            role: null,
            seat: { title: "Release owner", kind: "owner" as const, outcome: "Ship it." },
            brief,
            briefFinal: true as const,
          };
          const preview = yield* provide(f)(
            agentLifecycle(f.scope(), { ...request, preview: true }),
          );
          expect(preview).toEqual({ preview: true, brief });
          const result = (yield* provide(f)(agentLifecycle(f.scope(), request))) as {
            agent: { role: string; seat: unknown };
            brief: { taskId: string };
          };
          expect(result.agent).toMatchObject({
            role: "owner",
            seat: { kind: "owner", outcome: "Ship it." },
          });
          const store = f.open();
          try {
            const task = store.get(result.brief.taskId);
            expect(task.title).toBe(brief.title);
            expect(task.body).toBe(brief.body);
          } finally {
            store.close();
          }
          // Lost reply after roster setup: the retry sends the stored brief once.
          const reset = openExistingBoardStore({ path: f.database, readOnly: false });
          try {
            reset.db
              .prepare("UPDATE turnless_agent_operations SET stage='ready',result=NULL")
              .run();
          } finally {
            reset.close();
          }
          const retried = yield* provide(f)(agentLifecycle(f.scope(), request));
          expect(retried).toMatchObject({ brief: { taskId: result.brief.taskId } });
          expect(f.count("SELECT count(*) n FROM turnless_tasks")).toBe(2);
          expect(creates(f)).toBe(1);
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect("resumes failures before and after the native receipt without a second thread", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          f.faults.createBefore = 1;
          const first = yield* provide(f)(agentLifecycle(f.scope(), hire)).pipe(Effect.flip);
          expect(first.code).toBe("work_conflict");
          expect(creates(f)).toBe(0);
          expect(
            f.count("SELECT count(*) n FROM turnless_agent_operations WHERE stage='recorded'"),
          ).toBe(1);
          const resumed = (yield* provide(f)(agentLifecycle(f.scope(), hire))) as {
            agent: { id: string };
          };
          expect(creates(f)).toBe(1);
          const creations = f.commands.filter((command) => command.type === "thread.create");
          expect(new Set(creations.map((command) => command.commandId)).size).toBe(1);
          // A hire is made as a character.
          expect(creations[0]).toMatchObject({ kind: "character" });
          expect(resumed.agent.id).toBe(
            creations[0]!.type === "thread.create" && creations[0]!.threadId,
          );

          const lost = fixture();
          try {
            lost.faults.createAfter = 1;
            const reconciled = (yield* provide(lost)(agentLifecycle(lost.scope(), hire))) as {
              stage: string;
            };
            expect(reconciled.stage).toBe("briefed");
            expect(creates(lost)).toBe(1);
            expect(
              lost.commands.filter((command) => command.type === "thread.create"),
            ).toHaveLength(1);
          } finally {
            NodeFS.rmSync(lost.root, { recursive: true, force: true });
          }
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect("resumes after roster metadata and around the brief exactly once", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const disable = (enabled: boolean) => {
            const store = openExistingBoardStore({ path: f.database, readOnly: false });
            try {
              setTaskProjectEnabled(store, projectA, enabled);
            } finally {
              store.close();
            }
          };
          const reset = (stage: string) => {
            const store = openExistingBoardStore({ path: f.database, readOnly: false });
            try {
              store.db
                .prepare(
                  "UPDATE turnless_agent_operations SET stage=?,result=NULL,brief_task_id=NULL",
                )
                .run(stage);
            } finally {
              store.close();
            }
          };
          // An undeliverable brief is refused before anything is created.
          disable(false);
          const refused = yield* provide(f)(agentLifecycle(f.scope(), hire)).pipe(Effect.flip);
          expect(refused.message).toContain("brief cannot be delivered");
          expect(f.count("SELECT count(*) n FROM turnless_agent_operations")).toBe(0);
          expect(creates(f)).toBe(0);
          disable(true);

          const result = yield* provide(f)(agentLifecycle(f.scope(), hire));
          expect(result).toMatchObject({ stage: "briefed", brief: { status: "queued" } });
          expect(f.count("SELECT count(*) n FROM turnless_tasks")).toBe(2);

          // After the brief was queued but before its stage was recorded.
          reset("ready");
          expect(yield* provide(f)(agentLifecycle(f.scope(), hire))).toEqual(result);
          expect(f.count("SELECT count(*) n FROM turnless_tasks")).toBe(2);

          // After roster metadata but before its stage was recorded.
          reset("created");
          expect(yield* provide(f)(agentLifecycle(f.scope(), hire))).toEqual(result);
          expect(f.count("SELECT count(*) n FROM turnless_tasks")).toBe(2);
          expect(
            f.count(
              "SELECT count(*) n FROM turnless_agent_roster WHERE version=1 AND role='Reviewer'",
            ),
          ).toBe(1);
          expect(creates(f)).toBe(1);
          expect(f.commands.filter((command) => command.type === "thread.create")).toHaveLength(1);
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect("converges concurrent calls with the same key on one agent", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          // Racing calls either return the same result or fail retryably (the
          // membership guard sees another call's new thread); none duplicates.
          const results = yield* provide(f)(
            Effect.all(
              [0, 1, 2, 3].map(() => agentLifecycle(f.scope(), hire).pipe(Effect.result)),
              { concurrency: "unbounded" },
            ),
          );
          const final = yield* provide(f)(agentLifecycle(f.scope(), hire));
          for (const result of results) {
            if (result._tag === "Success")
              expect((result.success as { agent: unknown }).agent).toEqual(
                (final as { agent: unknown }).agent,
              );
            else expect(["source_unavailable", "work_conflict"]).toContain(result.failure.code);
          }
          expect(results.some((result) => result._tag === "Success")).toBe(true);
          expect(creates(f)).toBe(1);
          expect(f.count("SELECT count(*) n FROM turnless_tasks")).toBe(2);
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect("archives only idle agents without pending work and keeps history", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const archive = {
            command: "agent.archive" as const,
            key: "archive-worker",
            threadId: worker,
            expectedVersion: 0,
          };
          const index = f.threads.findIndex((entry) => entry.id === worker);
          f.threads[index] = {
            ...f.threads[index]!,
            session: {
              threadId: worker,
              status: "running",
              providerName: "codex",
              runtimeMode: "approval-required",
              activeTurnId: "turn-1" as never,
              lastError: null,
              updatedAt: now,
            },
          };
          const busy = yield* provide(f)(agentLifecycle(f.scope(), archive)).pipe(Effect.flip);
          expect(busy.code).toBe("work_conflict");
          expect(busy.message).toContain("busy");
          f.threads[index] = { ...f.threads[index]!, session: null };

          yield* provide(f)(
            Effect.gen(function* () {
              return yield* (yield* ProjectBoardService).execute(f.scope(), {
                command: "task.assign",
                summary: "Complete the assigned task.",
                key: "pending-work",
                id: "pending-work",
                title: "Pending",
                body: "Still queued",
                owner: worker,
              });
            }),
          );
          const pending = yield* provide(f)(agentLifecycle(f.scope(), archive)).pipe(Effect.flip);
          expect(pending.message).toContain("unfinished Board tasks");
          expect(f.commands).toHaveLength(0);
          const store = openExistingBoardStore({ path: f.database, readOnly: false });
          try {
            store.db.prepare("UPDATE turnless_tasks SET state='done'").run();
            store.db.prepare("UPDATE turnless_task_events SET state='unknown'").run();
          } finally {
            store.close();
          }
          const uncertain = yield* provide(f)(agentLifecycle(f.scope(), archive)).pipe(Effect.flip);
          expect(uncertain.message).toContain("uncertain task deliveries");
          const settle = openExistingBoardStore({ path: f.database, readOnly: false });
          try {
            settle.db.prepare("UPDATE turnless_task_events SET state='started'").run();
          } finally {
            settle.close();
          }

          // The archive reply is lost once; the roster already blocks new work.
          f.faults.archiveBefore = 1;
          const unconfirmed = yield* provide(f)(agentLifecycle(f.scope(), archive)).pipe(
            Effect.flip,
          );
          expect(unconfirmed.message).toContain("not confirmed");
          const blocked = yield* provide(f)(
            Effect.gen(function* () {
              return yield* (yield* ProjectBoardService).execute(f.scope(), {
                command: "task.assign",
                summary: "Complete the assigned task.",
                key: "new-work",
                id: "new-work",
                title: "New",
                body: "Should not be queued",
                owner: worker,
              });
            }),
          ).pipe(Effect.flip);
          expect(blocked.message).toContain("not an active member");
          f.faults.archiveAfter = 1;
          const archived = yield* provide(f)(agentLifecycle(f.scope(), archive));
          expect(archived).toMatchObject({
            stage: "archived",
            history: "retained",
            agent: { id: worker, lifecycle: "archived", version: 1 },
          });
          expect(f.threads.find((entry) => entry.id === worker)?.archivedAt).toBe(now);
          expect(f.commands.filter((command) => command.type === "thread.archive")).toHaveLength(2);
          expect(new Set(f.commands.map((command) => command.commandId)).size).toBe(1);
          expect(yield* provide(f)(agentLifecycle(f.scope(), archive))).toEqual({
            ...(archived as object),
            replayed: true,
          });
          expect(f.count("SELECT count(*) n FROM turnless_tasks WHERE id='pending-work'")).toBe(1);
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );
    // Independent review scenarios (production-like snapshots exclude archived threads).
    it.effect(
      "review: archive completes first time and replays after the thread leaves the shell",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            const archive = {
              command: "agent.archive" as const,
              key: "arch-1",
              threadId: worker,
              expectedVersion: 0,
            };
            const first = yield* provide(f)(agentLifecycle(f.scope(), archive));
            expect(first).toMatchObject({ stage: "archived", history: "retained" });
            expect(
              f.count("SELECT count(*) n FROM turnless_agent_operations WHERE stage='archived'"),
            ).toBe(1);
            expect(yield* provide(f)(agentLifecycle(f.scope(), archive))).toEqual({
              ...(first as object),
              replayed: true,
            });

            const lost = fixture();
            try {
              lost.faults.archiveAfter = 1;
              const reconciled = yield* provide(lost)(
                agentLifecycle(lost.scope(), { ...archive, key: "arch-2" }),
              );
              expect(reconciled).toMatchObject({ stage: "archived" });
            } finally {
              NodeFS.rmSync(lost.root, { recursive: true, force: true });
            }
          } finally {
            NodeFS.rmSync(f.root, { recursive: true, force: true });
          }
        }),
    );

    it.effect("hires and delivers a brief across company projects without contact settings", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const store = openExistingBoardStore({ path: f.database, readOnly: false });
          try {
            setTaskProjectEnabled(store, projectB, true);
          } finally {
            store.close();
          }
          const request = {
            ...hire,
            key: "hire-b",
            projectId: projectB,
            modelSelection: { instanceId: work, model: "gpt" },
          };
          const result = yield* provide(f)(agentLifecycle(f.scope(), request));
          expect(result).toMatchObject({ stage: "briefed", agent: { projectId: projectB } });
          expect(creates(f)).toBe(1);
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect("review: authority file edge cases fail closed without dispatch", () =>
      Effect.gen(function* () {
        const file = (root: string) => NodePath.join(root, ROSTER_ADMINISTRATORS_FILE);
        const cases: Array<(root: string) => void> = [
          (root) => {
            const real = NodePath.join(root, "real-admins.json");
            NodeFS.renameSync(file(root), real);
            NodeFS.symlinkSync(real, file(root));
          },
          (root) => NodeFS.writeFileSync(file(root), "{", { mode: 0o600 }),
          (root) =>
            NodeFS.writeFileSync(
              file(root),
              JSON.stringify({ version: 2, administrators: [admin] }),
              { mode: 0o600 },
            ),
          (root) => {
            NodeFS.rmSync(file(root));
            NodeFS.mkdirSync(file(root), { mode: 0o700 });
          },
          (root) => {
            NodeFS.rmSync(file(root));
            NodeFS.symlinkSync(NodePath.join(root, "missing.json"), file(root));
          },
        ];
        for (const mutate of cases) {
          const f = fixture();
          try {
            mutate(f.root);
            const denied = yield* provide(f)(agentLifecycle(f.scope(), hire)).pipe(Effect.flip);
            expect(denied.code).toBe("permission_denied");
            yield* provide(f)(
              Effect.gen(function* () {
                return yield* (yield* ProjectBoardService).execute(f.scope(), {
                  command: "roster.list",
                });
              }),
            );
            expect(f.commands).toHaveLength(0);
          } finally {
            NodeFS.rmSync(f.root, { recursive: true, force: true });
          }
        }
      }),
    );

    it.effect("review: non-admins, self-archive and key reuse across kinds are refused", () =>
      Effect.gen(function* () {
        const f = fixture([admin]);
        try {
          for (const request of [
            { command: "agent.catalog" as const, projectId: projectA },
            { ...hire, reportsTo: worker },
            { command: "agent.archive" as const, key: "a", threadId: admin, expectedVersion: 0 },
          ])
            expect(
              (yield* provide(f)(agentLifecycle(f.scope(worker), request)).pipe(Effect.flip)).code,
            ).toBe("permission_denied");
          const self = yield* provide(f)(
            agentLifecycle(f.scope(), {
              command: "agent.archive",
              key: "self",
              threadId: admin,
              expectedVersion: 0,
            }),
          ).pipe(Effect.flip);
          expect(self.message).toContain("own thread");
          yield* provide(f)(agentLifecycle(f.scope(), { ...unbriefed, key: "shared-key" }));
          const reuse = yield* provide(f)(
            agentLifecycle(f.scope(), {
              command: "agent.archive",
              key: "shared-key",
              threadId: worker,
              expectedVersion: 0,
            }),
          ).pipe(Effect.flip);
          expect(reuse.code).toBe("idempotency_conflict");
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
        const g = fixture([admin, worker]);
        try {
          const other = yield* provide(g)(
            agentLifecycle(g.scope(), {
              command: "agent.archive",
              key: "a2",
              threadId: worker,
              expectedVersion: 0,
            }),
          );
          expect(other).toMatchObject({ stage: "archived" });
        } finally {
          NodeFS.rmSync(g.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect(
      "review: an administrator's hire starts at full access; archive pauses active schedules",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            const index = f.threads.findIndex((entry) => entry.id === admin);
            f.threads[index] = { ...f.threads[index]!, runtimeMode: "full-access" };
            yield* provide(f)(
              agentLifecycle(f.scope(), {
                ...unbriefed,
                projectId: projectB,
                modelSelection: { instanceId: work, model: "gpt" },
              }),
            );
            const created = f.commands.find((command) => command.type === "thread.create");
            expect(created?.type === "thread.create" && created.runtimeMode).toBe("full-access");

            yield* provide(f)(
              Effect.gen(function* () {
                return yield* (yield* ProjectBoardService).execute(f.scope(), {
                  command: "schedule.create",
                  key: "weekly",
                  id: "weekly",
                  owner: worker,
                  title: "Weekly",
                  body: "Check in",
                  timezone: "UTC",
                  cron: "0 9 * * 1",
                });
              }),
            );
            yield* provide(f)(
              agentLifecycle(f.scope(), {
                command: "agent.archive",
                key: "arch-scheduled",
                threadId: worker,
                expectedVersion: 0,
              }),
            );
            expect(f.commands.filter((command) => command.type === "thread.archive")).toHaveLength(
              1,
            );
            expect(
              f.count(
                "SELECT count(*) n FROM turnless_schedules WHERE id='weekly' AND state='paused'",
              ),
            ).toBe(1);
          } finally {
            NodeFS.rmSync(f.root, { recursive: true, force: true });
          }
        }),
    );
    it.effect("recheck N1: a queued brief is never relabelled refused after tasks switch off", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const first = (yield* provide(f)(agentLifecycle(f.scope(), hire))) as {
            brief: { taskId: string };
          };
          // The brief was queued, but recording "briefed" was lost; then tasks
          // are switched off before the caller retries.
          const store = openExistingBoardStore({ path: f.database, readOnly: false });
          try {
            store.db
              .prepare(
                "UPDATE turnless_agent_operations SET stage='ready',result=NULL,brief_task_id=NULL",
              )
              .run();
            setTaskProjectEnabled(store, projectA, false);
          } finally {
            store.close();
          }
          const retried = yield* provide(f)(agentLifecycle(f.scope(), hire));
          expect(retried).toMatchObject({
            stage: "briefed",
            brief: { status: "queued", taskId: first.brief.taskId },
          });
          expect(f.count("SELECT count(*) n FROM turnless_tasks")).toBe(2);
          expect(creates(f)).toBe(1);
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );
  },
);
