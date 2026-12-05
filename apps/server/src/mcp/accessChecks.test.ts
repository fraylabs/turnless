// @effect-diagnostics nodeBuiltinImport:off -- Authorization regressions use only private fixture databases on Boat.
// @effect-diagnostics preferSchemaOverJson:off -- Exact fixture-state snapshots verify refusal atomicity.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { vi } from "vite-plus/test";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  OrchestrationThreadNotIdleError,
  type OrchestrationThreadShell,
  type OrchestrationCommand,
  type ServerProvider,
} from "@t3tools/contracts";
import { BoardStore, openExistingBoardStore } from "@turnless/board-engine";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  ProjectBoardService,
  make,
  ROSTER_ADMINISTRATORS_FILE,
  type ProjectBoardScope,
} from "./ProjectBoardService.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ServerSettings from "../serverSettings.ts";
import { installWorkSchema } from "../../../../turnless/modules/coordination/work-schema.mjs";
import { setTaskProjectEnabled } from "../../../../turnless/modules/coordination/tasks.mjs";

import { actasConnect } from "./toolkits/board/actasConnect.ts";
import { McpInvocationContext } from "./McpInvocationContext.ts";

import { threadModel } from "./toolkits/board/threadModel.ts";
import { threadRename } from "./toolkits/board/threadRename.ts";
import { threadArchive } from "./toolkits/board/threadArchive.ts";
import { remoteRun } from "./toolkits/board/remoteRun.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import type { RemoteJob } from "../coordination/RemoteRun.ts";

const remoteFixture = vi.hoisted(() => ({
  job: undefined as RemoteJob | undefined,
  saved: undefined as RemoteJob | undefined,
  cancelled: 0,
  reconciled: 0,
  stopped: 0,
  reattached: 0,
}));
vi.mock("../coordination/BoatAvailability.ts", () => ({
  boatAvailability: async () => ({ available: true }),
}));
vi.mock("../coordination/RemoteRun.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../coordination/RemoteRun.ts")>()),
  processRemoteRunner: () => ({
    get: () => remoteFixture.job,
    cancel: () => {
      remoteFixture.cancelled++;
      return remoteFixture.job;
    },
    reconcileResume: async () => {
      remoteFixture.reconciled++;
      return { retired: true };
    },
    stopLost: async (job: RemoteJob) => {
      remoteFixture.stopped++;
      return job;
    },
    reattach: () => {
      remoteFixture.reattached++;
    },
  }),
  readSavedJob: () => remoteFixture.saved,
  logTail: () => "Synthetic job log.",
}));
vi.mock("../coordination/WriteBoundaries.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../coordination/WriteBoundaries.ts")>()),
  boardWorkspaces: () => [],
}));

const project = ProjectId.make("access-project");
const admin = ThreadId.make("access-admin");
const owner = ThreadId.make("access-owner");
const worker = ThreadId.make("access-worker");
const lead = ThreadId.make("access-lead");
const now = "2099-01-01T00:00:00.000Z";

function thread(id: ThreadId): OrchestrationThreadShell {
  return {
    id,
    projectId: project,
    title: id,
    modelSelection: { instanceId: ProviderInstanceId.make("fixture"), model: "fixture-model" },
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

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "access-laws-")));
  fs.writeFileSync(path.join(root, ".turnless-experiment"), "synthetic\n", { mode: 0o600 });
  const database = path.join(root, "board.sqlite");
  const store = new BoardStore({ path: database });
  installWorkSchema(store);
  setTaskProjectEnabled(store, project, true);
  for (const [id, role] of [
    [admin, "owner"],
    [owner, "owner"],
    [worker, "worker"],
    [lead, "owner"],
  ]) {
    store.db
      .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,?,?,'active',1)")
      .run(project, id, role, id === worker ? owner : id === owner ? lead : null);
  }
  store.close();
  fs.writeFileSync(
    path.join(root, "board-view.json"),
    JSON.stringify({
      version: "turnless.board-view.v2",
      projects: [{ projectId: project, title: "Access", database }],
    }),
    { mode: 0o600 },
  );
  fs.writeFileSync(
    path.join(root, ROSTER_ADMINISTRATORS_FILE),
    JSON.stringify({ version: 1, administrators: [admin] }),
    { mode: 0o600 },
  );
  const threads = [admin, owner, worker, lead].map(thread);
  const query = {
    getShellSnapshot: () =>
      Effect.succeed({
        snapshotSequence: 1,
        projects: [{ id: project, title: "Access", workspaceRoot: root }],
        threads,
        updatedAt: now,
      }),
    getArchivedShellSnapshot: () =>
      Effect.succeed({ snapshotSequence: 1, projects: [], threads: [], updatedAt: now }),
    getThreadDetailSnapshot: () => Effect.succeed(Option.none()),
    getThreadShellById: (id: ThreadId) =>
      Effect.succeed(Option.fromUndefinedOr(threads.find((t) => t.id === id))),
    getProjectShellById: () =>
      Effect.succeed(Option.some({ allowedProviderInstanceIds: ["fixture"] })),
  } as unknown as ProjectionSnapshotQuery["Service"];
  const scope = (id: ThreadId): ProjectBoardScope => ({
    invokingThreadId: id,
    projectId: project,
    threads,
  });
  return { root, database, query, scope };
}

function snapshot(database: string) {
  const store = openExistingBoardStore({ path: database, readOnly: true });
  try {
    const tables = store.db
      .prepare<{ name: string }>("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
      .all();
    return tables.map(({ name }) => [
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

it.layer(Layer.mergeAll(NodeServices.layer, ServerSettings.layerTest()))(
  "access admission regressions",
  (it) => {
    for (const targetScope of ["same-project", "attached-project", "non-admin"] as const) {
      it.effect(`thread rename enforces its grant for ${targetScope}`, () =>
        Effect.gen(function* () {
          const f = fixture();
          const commands: OrchestrationCommand[] = [];
          try {
            const actor = targetScope === "non-admin" ? worker : admin;
            const scope = f.scope(actor);
            const target =
              targetScope === "attached-project"
                ? {
                    ...thread(ThreadId.make("attached-rename")),
                    projectId: ProjectId.make("attached-project"),
                  }
                : thread(owner);
            if (targetScope === "attached-project") {
              (scope.threads as OrchestrationThreadShell[]).push(target);
              fs.writeFileSync(
                path.join(f.root, "board-view.json"),
                JSON.stringify({
                  version: "turnless.board-view.v2",
                  projects: [project, target.projectId].map((projectId) => ({
                    projectId,
                    title: projectId,
                    database: f.database,
                  })),
                }),
              );
            }
            const service = yield* make(f.root, f.query);
            const before = snapshot(f.database);
            const outcome = yield* threadRename(scope, {
              command: "thread.rename",
              threadId: target.id,
              key: "rename-grant",
              title: "Renamed",
            }).pipe(
              Effect.provideService(ProjectBoardService, service),
              Effect.provideService(ProjectionSnapshotQuery, f.query),
              Effect.provideService(OrchestrationEngineService, {
                dispatch: (command: OrchestrationCommand) => {
                  commands.push(command);
                  return Effect.succeed({ sequence: 1 });
                },
              } as unknown as OrchestrationEngineService["Service"]),
              Effect.result,
            );
            if (targetScope === "non-admin") {
              expect(outcome._tag).toBe("Failure");
              if (outcome._tag === "Failure")
                expect(outcome.failure).toMatchObject({
                  code: "permission_denied",
                  detail: "Only roster administrators can rename threads.",
                });
              expect(commands).toHaveLength(0);
            } else {
              expect(outcome).toMatchObject({
                _tag: "Success",
                success: { threadId: target.id, title: "Renamed", changed: true },
              });
              expect(commands).toEqual([
                expect.objectContaining({
                  type: "thread.meta.update",
                  threadId: target.id,
                  title: "Renamed",
                }),
              ]);
            }
            expect(snapshot(f.database)).toEqual(before);
          } finally {
            fs.rmSync(f.root, { recursive: true, force: true });
          }
        }),
      );
    }
    it.effect("preserves Board state when thread rename refuses a different company", () =>
      Effect.gen(function* () {
        const f = fixture();
        let dispatched = 0;
        try {
          const foreign = {
            ...thread(ThreadId.make("foreign-rename")),
            projectId: ProjectId.make("foreign-project"),
          };
          const scope = f.scope(admin);
          (scope.threads as OrchestrationThreadShell[]).push(foreign);
          const service = yield* make(f.root, f.query);
          const before = snapshot(f.database);
          const refusal = yield* threadRename(scope, {
            command: "thread.rename",
            threadId: foreign.id,
            key: "denied-rename",
            title: "Changed",
          }).pipe(
            Effect.provideService(ProjectBoardService, service),
            Effect.provideService(ProjectionSnapshotQuery, f.query),
            Effect.provideService(OrchestrationEngineService, {
              dispatch: () => {
                dispatched++;
                return Effect.succeed({ sequence: 1 });
              },
            } as unknown as OrchestrationEngineService["Service"]),
            Effect.flip,
          );
          expect(refusal.code).toBe("cross_project");
          expect(dispatched).toBe(0);
          expect(snapshot(f.database)).toEqual(before);
        } finally {
          fs.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );
    it.effect("archives an idle plain thread in any project, and refuses non-admins, members and busy threads", () =>
      Effect.gen(function* () {
        const f = fixture();
        const commands: OrchestrationCommand[] = [];
        let busy = false;
        try {
          const plain = {
            ...thread(ThreadId.make("plain-archive")),
            projectId: ProjectId.make("off-board-project"),
          };
          (f.scope(admin).threads as OrchestrationThreadShell[]).push(plain);
          const service = yield* make(f.root, f.query);
          const before = snapshot(f.database);
          const run = (actor: ThreadId, threadId: ThreadId) =>
            threadArchive(f.scope(actor), {
              command: "thread.archive",
              threadId,
              key: "archive-plain",
            }).pipe(
              Effect.provideService(ProjectBoardService, service),
              Effect.provideService(ProjectionSnapshotQuery, f.query),
              Effect.provideService(OrchestrationEngineService, {
                dispatch: (command: OrchestrationCommand) => {
                  commands.push(command);
                  return busy
                    ? Effect.fail(
                        new OrchestrationThreadNotIdleError({
                          commandId: command.commandId,
                          threadId: plain.id,
                          noWrite: true,
                          reason: "busy",
                        }),
                      )
                    : Effect.succeed({ sequence: 1 });
                },
              } as unknown as OrchestrationEngineService["Service"]),
              Effect.result,
            );
          const denied = yield* run(worker, plain.id);
          expect(denied).toMatchObject({
            _tag: "Failure",
            failure: { code: "permission_denied" },
          });
          const seat = yield* run(admin, owner);
          expect(seat).toMatchObject({ _tag: "Failure", failure: { code: "work_conflict" } });
          expect(commands).toHaveLength(0);
          busy = true;
          const refused = yield* run(admin, plain.id);
          expect(refused).toMatchObject({ _tag: "Failure", failure: { code: "work_conflict" } });
          busy = false;
          const archived = yield* run(admin, plain.id);
          expect(archived).toMatchObject({
            _tag: "Success",
            success: { threadId: plain.id, archived: true, changed: true },
          });
          expect(commands).toHaveLength(2);
          expect(commands[1]).toMatchObject({
            type: "thread.archive",
            threadId: plain.id,
            requireIdle: true,
            expectedProjectId: plain.projectId,
          });
          expect(snapshot(f.database)).toEqual(before);
        } finally {
          fs.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );
    it.effect("reports the actual administrator check when an announcement is refused", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const service = yield* make(f.root, f.query);
          const denial = yield* service
            .execute(f.scope(worker), {
              command: "announce",
              key: "refused-announce",
              body: "Fixture announcement.",
            })
            .pipe(Effect.flip);
          expect(denial.code).toBe("permission_denied");
          expect(denial.detail).toBe(
            "Only company administrators can message the team or everyone",
          );
        } finally {
          fs.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect("reports the actual owner-or-administrator check for a decision", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const service = yield* make(f.root, f.query);
          const denial = yield* service
            .execute(f.scope(worker), {
              command: "decision.record",
              key: "refused-decision",
              text: "Fixture decision.",
              decidedBy: "self",
            })
            .pipe(Effect.flip);
          expect(denial.code).toBe("permission_denied");
          expect(denial.detail).toBe("Only administrators and owners can record decisions");
        } finally {
          fs.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect("does not mutate even registration metadata when the first command is refused", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const service = yield* make(f.root, f.query);
          const before = snapshot(f.database);
          yield* service
            .execute(f.scope(worker), {
              command: "decision.record",
              key: "unchanged-denial",
              text: "Fixture decision.",
              decidedBy: "self",
            })
            .pipe(Effect.flip);
          expect(snapshot(f.database)).toEqual(before);
          // A rollback must not mark initialization as committed in process caches.
          yield* service
            .execute(f.scope(worker), {
              command: "decision.record",
              key: "unchanged-denial-again",
              text: "Fixture decision.",
              decidedBy: "self",
            })
            .pipe(Effect.flip);
          expect(snapshot(f.database)).toEqual(before);
          yield* service.execute(f.scope(owner), {
            command: "decision.record",
            key: "granted-after-rollback",
            text: "Fixture decision.",
            decidedBy: "self",
          });
          expect(snapshot(f.database)).not.toEqual(before);
        } finally {
          fs.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect("ActAs administrator refusal leaves Board preflight metadata unchanged", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const service = yield* make(f.root, f.query);
          const before = snapshot(f.database);
          const denial = yield* actasConnect(f.scope(worker), {
            command: "actas.management.status",
          }).pipe(
            Effect.provideService(ProjectBoardService, service),
            Effect.provideService(ProjectionSnapshotQuery, f.query),
            Effect.provideService(McpInvocationContext, {
              environmentId: EnvironmentId.make("synthetic-access"),
              threadId: worker,
              providerInstanceId: ProviderInstanceId.make("fixture"),
              providerSessionId: "synthetic-session",
              capabilities: new Set<"preview">(),
              issuedAt: 0,
            }),
            Effect.flip,
          );
          expect(denial.code).toBe("permission_denied");
          expect(denial.detail).toBe("Only company administrators can manage ActAs custody.");
          expect(snapshot(f.database)).toEqual(before);
        } finally {
          fs.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect("admits an active owner for its granted decision operation", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const service = yield* make(f.root, f.query);
          const result = yield* service.execute(f.scope(owner), {
            command: "decision.record",
            key: "granted-decision",
            text: "Fixture decision.",
            decidedBy: "self",
          });
          expect(result).toHaveProperty("result");
        } finally {
          fs.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect(
      "names the assigner-or-administrator check when an assigned owner cannot cancel",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            const service = yield* make(f.root, f.query);
            yield* service.execute(f.scope(admin), {
              command: "task.assign",
              key: "assign-access-task",
              id: "access-task",
              owner: worker,
              summary: "Check the assigned fixture.",
              title: "Access fixture",
              body: "Private test fixture.",
            });
            const before = snapshot(f.database);
            const denial = yield* service
              .execute(f.scope(worker), {
                command: "task.cancel",
                id: "access-task",
                key: "refused-cancel",
                expectedVersion: 1,
                reason: "Fixture cancellation.",
              })
              .pipe(Effect.flip);
            expect(denial.code).toBe("permission_denied");
            expect(denial.detail).toBe(
              "Only the assigner or a roster administrator may reassign or cancel this task",
            );
            expect(snapshot(f.database)).toEqual(before);
          } finally {
            fs.rmSync(f.root, { recursive: true, force: true });
          }
        }),
    );
    for (const command of ["thread.model.get", "thread.model.set"] as const) {
      it.effect(`refuses a coworker without a model grant for ${command}`, () =>
        Effect.gen(function* () {
          const f = fixture();
          const dispatched: OrchestrationCommand[] = [];
          try {
            const service = yield* make(f.root, f.query);
            const before = snapshot(f.database);
            const result = yield* threadModel(
              f.scope(worker),
              command === "thread.model.get"
                ? { command, threadId: owner }
                : {
                    command,
                    threadId: owner,
                    key: "refused-model",
                    expectedModelSelection: thread(owner).modelSelection,
                    model: "fixture-model",
                  },
            ).pipe(
              Effect.provideService(ProjectBoardService, service),
              Effect.provideService(ProjectionSnapshotQuery, f.query),
              Effect.provideService(ProviderRegistry, {
                getProviders: Effect.succeed([
                  {
                    instanceId: "fixture",
                    enabled: true,
                    models: [{ slug: "fixture-model", name: "Fixture", capabilities: null }],
                  } as unknown as ServerProvider,
                ]),
              } as unknown as ProviderRegistry["Service"]),
              Effect.provideService(OrchestrationEngineService, {
                dispatch: (c: OrchestrationCommand) => {
                  dispatched.push(c);
                  return Effect.succeed({ sequence: 1 });
                },
              } as unknown as OrchestrationEngineService["Service"]),
              Effect.result,
            );
            expect(result._tag).toBe("Failure");
            if (result._tag === "Failure")
              expect(result.failure).toMatchObject({ code: "permission_denied" });
            expect(dispatched).toEqual([]);
            expect(snapshot(f.database)).toEqual(before);
          } finally {
            fs.rmSync(f.root, { recursive: true, force: true });
          }
        }),
      );
    }

    for (const disk of [false, true])
      for (const command of ["remote.get", "remote.cancel", "remote.reconcile"] as const) {
        it.effect(
          `refuses a coworker without a job grant for ${command} (${disk ? "disk" : "memory"})`,
          () =>
            Effect.gen(function* () {
              const f = fixture();
              try {
                vi.stubEnv("TURNLESS_EXPERIMENT_ROOT", f.root);
                const job = {
                  id: "access-job",
                  requestedBy: owner,
                  product: "acme",
                  state: "running",
                  outputDir: f.root,
                  dir: f.root,
                  command: "true",
                  size: "default",
                  createdAt: now,
                } satisfies RemoteJob;
                remoteFixture.job = disk ? undefined : job;
                remoteFixture.saved = disk ? job : undefined;
                remoteFixture.cancelled = remoteFixture.stopped = remoteFixture.reattached = 0;
                const service = yield* make(f.root, f.query);
                const before = snapshot(f.database);
                const result = yield* remoteRun(f.scope(worker), { command, jobId: job.id }).pipe(
                  Effect.provideService(ProjectBoardService, service),
                  Effect.provideService(ProjectionSnapshotQuery, f.query),
                  Effect.result,
                );
                expect(result._tag).toBe("Failure");
                if (result._tag === "Failure")
                  expect(result.failure).toMatchObject({ code: "permission_denied" });
                expect([
                  remoteFixture.cancelled,
                  remoteFixture.stopped,
                  remoteFixture.reattached,
                ]).toEqual([0, 0, 0]);
                expect(snapshot(f.database)).toEqual(before);
              } finally {
                vi.unstubAllEnvs();
                remoteFixture.job = remoteFixture.saved = undefined;
                fs.rmSync(f.root, { recursive: true, force: true });
              }
            }),
        );
      }
    for (const [command, storage, counter] of [
      ["remote.cancel", "memory", "cancelled"],
      ["remote.cancel", "disk", "stopped"],
      ["remote.reconcile", "memory", "reconciled"],
      ["remote.reconcile", "disk", "reconciled"],
    ] as const) {
      it.effect(`S5: ${command} is limited to the run character's own jobs (${storage})`, () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            vi.stubEnv("TURNLESS_EXPERIMENT_ROOT", f.root);
            const job = {
              id: "access-job",
              requestedBy: worker,
              product: "fixture",
              state: "running",
              outputDir: f.root,
              dir: f.root,
              command: "true",
              size: "default",
              createdAt: now,
            } satisfies RemoteJob;
            remoteFixture.job = storage === "memory" ? job : undefined;
            remoteFixture.saved = storage === "disk" ? job : undefined;
            remoteFixture[counter] = 0;
            const service = yield* make(f.root, f.query);
            const request = { command, jobId: job.id };
            const run = (invokingThreadId: ThreadId) =>
              remoteRun(
                {
                  ...f.scope(invokingThreadId),
                  agentRunThreadId: ThreadId.make("synthetic-agent-run"),
                },
                request,
              ).pipe(
                Effect.provideService(ProjectBoardService, service),
                Effect.provideService(ProjectionSnapshotQuery, f.query),
              );

            // The administrator's ordinary grant must not carry into its agent run.
            expect(yield* run(admin).pipe(Effect.flip)).toMatchObject({
              code: "permission_denied",
              detail: expect.stringContaining("own character's Boat jobs"),
            });
            expect(remoteFixture[counter]).toBe(0);

            yield* run(worker);
            expect(remoteFixture[counter]).toBe(1);
          } finally {
            vi.unstubAllEnvs();
            remoteFixture.job = remoteFixture.saved = undefined;
            remoteFixture[counter] = 0;
            fs.rmSync(f.root, { recursive: true });
          }
        }),
      );
    }

    for (const actor of [worker, owner, lead, admin]) {
      for (const command of ["thread.model.get", "thread.model.set"] as const) {
        it.effect(`admits ${actor} with its model grant for ${command}`, () =>
          Effect.gen(function* () {
            const f = fixture();
            const dispatched: OrchestrationCommand[] = [];
            try {
              const service = yield* make(f.root, f.query);
              const before = snapshot(f.database);
              const result = yield* threadModel(
                f.scope(actor),
                command === "thread.model.get"
                  ? { command, threadId: worker }
                  : {
                      command,
                      threadId: worker,
                      key: "granted-model",
                      expectedModelSelection: thread(worker).modelSelection,
                      model: "fixture-model",
                    },
              ).pipe(
                Effect.provideService(ProjectBoardService, service),
                Effect.provideService(ProjectionSnapshotQuery, f.query),
                Effect.provideService(ProviderRegistry, {
                  getProviders: Effect.succeed([
                    {
                      instanceId: "fixture",
                      enabled: true,
                      models: [{ slug: "fixture-model", name: "Fixture", capabilities: null }],
                    } as unknown as ServerProvider,
                  ]),
                } as unknown as ProviderRegistry["Service"]),
                Effect.provideService(OrchestrationEngineService, {
                  dispatch: (c: OrchestrationCommand) => {
                    dispatched.push(c);
                    return Effect.succeed({ sequence: 1 });
                  },
                } as unknown as OrchestrationEngineService["Service"]),
              );
              expect(result).toHaveProperty("modelSelection");
              expect(dispatched).toHaveLength(command === "thread.model.set" ? 1 : 0);
              expect(snapshot(f.database)).toEqual(before);
            } finally {
              fs.rmSync(f.root, { recursive: true, force: true });
            }
          }),
        );
      }
      for (const disk of [false, true])
        for (const command of ["remote.get", "remote.cancel"] as const) {
          it.effect(
            `admits ${actor} with its job grant for ${command} (${disk ? "disk" : "memory"})`,
            () =>
              Effect.gen(function* () {
                const f = fixture();
                try {
                  vi.stubEnv("TURNLESS_EXPERIMENT_ROOT", f.root);
                  const job = {
                    id: "access-job",
                    requestedBy: worker,
                    product: "acme",
                    state: "running",
                    outputDir: f.root,
                    dir: f.root,
                    command: "true",
                    size: "default",
                    createdAt: now,
                  } satisfies RemoteJob;
                  remoteFixture.job = disk ? undefined : job;
                  remoteFixture.saved = disk ? job : undefined;
                  remoteFixture.cancelled = remoteFixture.stopped = remoteFixture.reattached = 0;
                  const service = yield* make(f.root, f.query);
                  const before = snapshot(f.database);
                  const result = yield* remoteRun(f.scope(actor), { command, jobId: job.id }).pipe(
                    Effect.provideService(ProjectBoardService, service),
                    Effect.provideService(ProjectionSnapshotQuery, f.query),
                  );
                  expect(result).toHaveProperty("jobId", job.id);
                  expect(remoteFixture.cancelled).toBe(
                    command === "remote.cancel" && !disk ? 1 : 0,
                  );
                  expect(remoteFixture.stopped).toBe(command === "remote.cancel" && disk ? 1 : 0);
                  expect(remoteFixture.reattached).toBe(command === "remote.get" && disk ? 1 : 0);
                  expect(snapshot(f.database)).toEqual(before);
                } finally {
                  vi.unstubAllEnvs();
                  remoteFixture.job = remoteFixture.saved = undefined;
                  fs.rmSync(f.root, { recursive: true, force: true });
                }
              }),
          );
        }
    }
  },
);
