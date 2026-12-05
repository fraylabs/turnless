// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalFetchInEffect:off - the fixture verifies the authenticated MCP-to-SQLite path.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

vi.mock("../../../agentBrowser/service.ts", () => ({
  agentBrowserFor: (config: { agentBrowserDir?: string }) =>
    config.agentBrowserDir ? {} : undefined,
}));
const { boatStatus } = vi.hoisted(() => ({ boatStatus: vi.fn() }));
vi.mock("../../../coordination/BoatAvailability.ts", async (original) => ({
  ...(await original<typeof import("../../../coordination/BoatAvailability.ts")>()),
  boatAvailability: async () => boatStatus() ?? ({
    available: false,
    reason: "Remote computing is off in this fixture.",
  }),
}));
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationShellSnapshot,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { BoardStore, openExistingBoardStore } from "@turnless/board-engine";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/unstable/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ServerConfig } from "../../../config.ts";
import { make, ProjectBoardService } from "../../ProjectBoardService.ts";
import * as ProjectBoardServiceModule from "../../ProjectBoardService.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { TaskDelivery } from "../../../coordination/TaskDelivery.ts";
import { ProjectBoardToolkitHandlersLive } from "./handlers.ts";
import { ProjectBoardToolkit } from "./tools.ts";
import { ProjectBoardToolkitRegistrationLive } from "../../McpHttpServer.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { installCoordinationSource } from "../../../../../../turnless/modules/coordination/source-schema.mjs";
import {
  installTaskSchema,
  setTaskProjectEnabled,
} from "../../../../../../turnless/modules/coordination/tasks.mjs";
import {
  beginDelivery,
  bindDeliveryTurn,
} from "../../../../../../turnless/modules/coordination/delivery.mjs";
import {
  installRosterSchema,
  putSeat,
} from "../../../../../../turnless/modules/coordination/roster.mjs";
const claimTaskEvent = (store: Parameters<typeof beginDelivery>[0], eventId: string) =>
  beginDelivery(store, eventId) !== null;
const recordTaskStarted = (
  store: Parameters<typeof beginDelivery>[0],
  input: { eventId: string; nativeTurnId: string; receipt?: unknown },
) => bindDeliveryTurn(store, input.eventId, input.nativeTurnId);

import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { OrchestrationCommandReceiptRepository } from "../../../persistence/Services/OrchestrationCommandReceipts.ts";
const modelDependencies = Layer.mergeAll(
  Layer.succeed(OrchestrationCommandReceiptRepository, {
    getByCommandId: () => Effect.die("unused"),
    upsert: () => Effect.die("unused"),
  }),
  Layer.succeed(ProviderRegistry, {
    getProviders: Effect.succeed([]),
  } as unknown as ProviderRegistry["Service"]),
  Layer.succeed(OrchestrationEngineService, {
    dispatch: () => Effect.die("unused"),
  } as unknown as OrchestrationEngineService["Service"]),
);

const now = "2026-09-16T00:00:00.000Z";
const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const sourceThreadId = ThreadId.make("thread-source");
const targetThreadId = ThreadId.make("thread-target");

function thread(id: ThreadId, projectId: ProjectId, title: string): OrchestrationThreadShell {
  return {
    id,
    projectId,
    title,
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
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

const source = thread(sourceThreadId, projectA, "Source");
const target = thread(targetThreadId, projectB, "Target");
const snapshot = {
  snapshotSequence: 1,
  projects: [],
  threads: [source, target],
  updatedAt: now,
} satisfies OrchestrationShellSnapshot;

const invocation = (threadId: ThreadId) => ({
  environmentId: EnvironmentId.make("environment-board-test"),
  threadId,
  providerSessionId: `provider-session-${threadId}`,
  providerInstanceId: ProviderInstanceId.make("codex"),
  capabilities: new Set<never>(),
  issuedAt: 1,
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "project-board-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

function fixture() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "project-board-handler-")),
  );
  NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "synthetic\n", {
    mode: 0o600,
  });
  const database = NodePath.join(root, "board.sqlite");
  const db = new BoardStore({ path: database });
  installRosterSchema(db);
  for (const t of [source, target])
    db.db
      .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
      .run(t.projectId, t.id);
  db.close();
  NodeFS.writeFileSync(
    NodePath.join(root, "board-view.json"),
    JSON.stringify({
      version: "turnless.board-view.v2",
      projects: [
        { projectId: projectA, title: "A", database },
        { projectId: projectB, title: "B", database },
      ],
    }),
    { mode: 0o600 },
  );
  return { root, database };
}

it.layer(NodeServices.layer)("project Board MCP handlers", (it) => {
  it.effect("refuses history view and zoom through registration when the seat is not enabled", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const enabledSeat = ThreadId.make("f0000007-0000-8000-b000-000000000007");
        const query = {
          getArchivedShellSnapshot: () => Effect.succeed({ ...snapshot, threads: [] }),
          getShellSnapshot: () => Effect.succeed({ ...snapshot, threads: [...snapshot.threads, { ...source, id: enabledSeat }] }),
          getThreadDetailSnapshot: () => Effect.succeed(Option.none()),
        } as unknown as ProjectionSnapshotQuery["Service"];
        const settings = { getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS) } as unknown as ServerSettings.ServerSettingsService["Service"];
        const board = yield* ProjectBoardService.pipe(Effect.provide(
          ProjectBoardServiceModule.layer.pipe(Layer.provideMerge(Layer.mergeAll(
            NodeSqliteClient.layerMemory(),
            Layer.succeed(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: f.root }),
            Layer.succeed(ProjectionSnapshotQuery, query),
            Layer.succeed(ServerSettings.ServerSettingsService, settings),
          ))),
        ));
        const layer = ProjectBoardToolkitRegistrationLive.pipe(
          Layer.provideMerge(modelDependencies),
          Layer.provideMerge(McpServer.McpServer.layer),
          Layer.provideMerge(Layer.succeed(ProjectionSnapshotQuery, query)),
          Layer.provideMerge(Layer.succeed(ProjectBoardService, board)),
          Layer.provideMerge(Layer.succeed(ServerSettings.ServerSettingsService, settings)),
          Layer.provideMerge(NodeServices.layer),
        );
        yield* Effect.scoped(Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          for (const configured of [false, true]) {
            if (configured) NodeFS.writeFileSync(NodePath.join(f.root, "history-tree-seats.json"), '["f0000007-0000-8000-b000-000000000007"]');
            for (const request of [{ command: "history.view" }, { command: "history.zoom", id: 0, n: 1 }]) {
              const result = yield* server.callTool({ name: "turnless", arguments: { request } }).pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(sourceThreadId)),
                Effect.provideService(McpSchema.McpServerClient, client),
              );
              expect(result.isError).toBe(true);
              expect(result.content).toMatchObject([{ type: "text", text: expect.stringContaining("not enabled for this seat") }]);
            }
          }
          const enabled = yield* server.callTool({ name: "turnless", arguments: { request: { command: "history.view" } } }).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(enabledSeat)),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
          expect(enabled.isError).toBe(true);
          expect(enabled.content).toMatchObject([{ type: "text", text: expect.stringContaining("still being summarized") }]);
          const treeDir = NodePath.join(f.root, "history-tree");
          NodeFS.mkdirSync(treeDir, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(treeDir, `${enabledSeat}.v2.json`), '{"version":2,"leaves":[{"src":"m:fixture","at":"2026-11-01T00:00:00Z","kind":"agent"}],"view":{"parts":[[0,0]],"batch":false},"seen":{"parts":[[0,0]],"batch":false}}');
          NodeFS.writeFileSync(NodePath.join(treeDir, `${enabledSeat}.v3.lines.jsonl`), '{"l":0,"i":0,"text":"agent: ready"}\n');
          const ready = yield* server.callTool({ name: "turnless", arguments: { request: { command: "history.view" } } }).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(enabledSeat)),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
          expect(ready.isError).toBe(false);
          NodeFS.writeFileSync(NodePath.join(treeDir, `${enabledSeat}.v2.json`), '{"version":2,"leaves":[{"src":"m:old","at":"2026-11-01T00:00:00Z","kind":"agent"},{"src":"m:two","at":"2026-11-03T00:00:00Z","kind":"agent"},{"src":"m:one","at":"2026-11-04T00:00:00Z","kind":"agent"}],"view":{"parts":[[0,0],[0,1],[0,2]],"batch":false},"seen":{"parts":[],"batch":false}}');
          NodeFS.writeFileSync(NodePath.join(treeDir, `${enabledSeat}.v3.lines.jsonl`), '{"l":0,"i":1,"text":"agent: yesterday"}\n{"l":0,"i":2,"text":"agent: today"}\n');
          const partial = yield* server.callTool({ name: "turnless", arguments: { request: { command: "history.view" } } }).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(enabledSeat)),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
          expect(partial.isError).toBe(false);
          expect(partial.content).toMatchObject([{ type: "text", text: expect.stringContaining("Older history before message 1") }]);
          const oldZoom = yield* server.callTool({ name: "turnless", arguments: { request: { command: "history.zoom", id: 0, n: 1 } } }).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(enabledSeat)),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
          expect(oldZoom.isError).toBe(true);
        }).pipe(Effect.provide(layer)));
      } finally { NodeFS.rmSync(f.root, { recursive: true, force: true }); }
    }),
  );
  it.effect("refuses an agent.run thread's people, work and agent commands on Codex and Claude", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const query = {
          getArchivedShellSnapshot: () => Effect.succeed({ ...snapshot, threads: [] }),
          getShellSnapshot: () => Effect.succeed(snapshot),
          getThreadDetailSnapshot: () => Effect.succeed(Option.none()),
        } as unknown as ProjectionSnapshotQuery["Service"];
        const settings = { getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS) } as unknown as ServerSettings.ServerSettingsService["Service"];
        const board = yield* make(f.root, query).pipe(
          Effect.provideService(ServerSettings.ServerSettingsService, settings),
        );
        const layer = ProjectBoardToolkitRegistrationLive.pipe(
          Layer.provideMerge(modelDependencies),
          Layer.provideMerge(McpServer.McpServer.layer),
          Layer.provideMerge(Layer.succeed(ProjectionSnapshotQuery, query)),
          Layer.provideMerge(Layer.succeed(ProjectBoardService, board)),
          Layer.provideMerge(Layer.succeed(ServerSettings.ServerSettingsService, settings)),
          Layer.provideMerge(NodeServices.layer),
        );
        const requests = [
          { command: "message", to: targetThreadId, body: "Hello." },
          { command: "announce", key: "run-announce", body: "Hello." },
          { command: "meeting.start", title: "Sync", members: [targetThreadId] },
          { command: "meeting.say", meeting: "meeting-1", body: "Hello." },
          { command: "todo.create", key: "run-todo", id: "todo-1", title: "Pick", ask: "Pick one." },
          { command: "task.answer", key: "run-answer", id: "task-1", expectedVersion: 1, questionId: "q-1", answer: "Yes." },
          { command: "task.dispose", id: "task-1" },
          { command: "task.assign", key: "run-assign", id: "task-2", title: "Do", body: "Do it.", owner: targetThreadId, summary: "Do it." },
          {
            command: "agent.create",
            key: "run-hire",
            title: "Helper",
            projectId: projectA,
            modelSelection: { instanceId: "codex", model: "gpt-5-codex" },
            role: null,
            reportsTo: null,
          },
          { command: "agent.run", skill: "cutter", brief: "Cut it." },
        ];
        yield* Effect.scoped(Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          for (const provider of ["codex", "claudeAgent"])
            for (const request of requests) {
              const result = yield* server.callTool({ name: "turnless", arguments: { request } }).pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, {
                  ...invocation(sourceThreadId),
                  providerInstanceId: ProviderInstanceId.make(provider),
                  agentRunThreadId: ThreadId.make("agent-run-1"),
                }),
                Effect.provideService(McpSchema.McpServerClient, client),
              );
              expect(result.isError).toBe(true);
              expect(result.content).toMatchObject([
                {
                  type: "text",
                  text: expect.stringContaining(`An agent run can't use ${request.command}; end your turn with your result as your final message.`),
                },
              ]);
            }
          // The character itself is not refused by that line.
          const own = yield* server
            .callTool({ name: "turnless", arguments: { request: requests[0]! } })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(sourceThreadId)),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
          expect(own.content.map((part) => ("text" in part ? part.text : "")).join("\n")).not.toContain(
            "An agent run can't use",
          );
        }).pipe(Effect.provide(layer)));
      } finally { NodeFS.rmSync(f.root, { recursive: true, force: true }); }
    }),
  );
  it.effect("stays-not-a-seat: a staying run can't answer runs, change the roster, file To-dos, hire or start agents; a seat can't use agent.wait or agent.done", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const query = {
          getArchivedShellSnapshot: () => Effect.succeed({ ...snapshot, threads: [] }),
          getShellSnapshot: () => Effect.succeed(snapshot),
          getThreadDetailSnapshot: () => Effect.succeed(Option.none()),
        } as unknown as ProjectionSnapshotQuery["Service"];
        const settings = { getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS) } as unknown as ServerSettings.ServerSettingsService["Service"];
        const board = yield* make(f.root, query).pipe(
          Effect.provideService(ServerSettings.ServerSettingsService, settings),
        );
        const layer = ProjectBoardToolkitRegistrationLive.pipe(
          Layer.provideMerge(modelDependencies),
          Layer.provideMerge(McpServer.McpServer.layer),
          Layer.provideMerge(Layer.succeed(ProjectionSnapshotQuery, query)),
          Layer.provideMerge(Layer.succeed(ProjectBoardService, board)),
          Layer.provideMerge(Layer.succeed(ServerSettings.ServerSettingsService, settings)),
          Layer.provideMerge(NodeServices.layer),
        );
        const text = (result: { readonly content: ReadonlyArray<unknown> }) =>
          result.content.map((part) => (part as { readonly text?: string }).text ?? "").join("\n");
        const refused = [
          { command: "agent.answer", run: "agent-run-2", answer: "Yes." },
          { command: "agent.budget", run: "agent-run-2", tokens: 20_000_000 },
          { command: "roster.put", key: "run-roster", id: targetThreadId, expectedVersion: 1, role: null, reportsTo: null, lifecycle: "active", aliases: [] },
          { command: "agent.unarchive", key: "run-unarchive", threadId: targetThreadId, expectedVersion: 1 },
          { command: "agent.restart", key: "run-restart", threadId: targetThreadId },
          { command: "todo.create", key: "run-todo", id: "todo-1", title: "Pick", ask: "Pick one." },
          {
            command: "agent.create",
            key: "run-hire",
            title: "Helper",
            projectId: projectA,
            modelSelection: { instanceId: "codex", model: "gpt-5-codex" },
            role: null,
            reportsTo: null,
          },
          { command: "agent.run", skill: "cutter", brief: "Cut it.", issue: 1, stay: true },
        ];
        yield* Effect.scoped(Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          for (const request of refused) {
            const result = yield* server.callTool({ name: "turnless", arguments: { request } }).pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, {
                ...invocation(sourceThreadId),
                agentRunThreadId: ThreadId.make("agent-run-1"),
              }),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
            expect(result.isError, request.command).toBe(true);
            expect(text(result), request.command).toContain(`An agent run can't use ${request.command};`);
            expect(text(result), request.command).toContain("asks its character with agent.wait and ends with agent.done");
          }
          // agent.wait and agent.done belong to a staying run; a seat calling them is refused.
          for (const request of [
            { command: "agent.wait", question: "Which font?" },
            { command: "agent.wait", job: "render-1" },
            { command: "agent.done", output: "Done.", guessed: [] },
          ]) {
            const result = yield* server.callTool({ name: "turnless", arguments: { request } }).pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(sourceThreadId)),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
            expect(result.isError, request.command).toBe(true);
            expect(text(result), request.command).toContain(`${request.command} is for an agent run that stays with its work.`);
          }
        }).pipe(Effect.provide(layer)));
      } finally { NodeFS.rmSync(f.root, { recursive: true, force: true }); }
    }),
  );
  it.effect("agent.restart wakes stopped-session work through the registered Board layer", () =>
    Effect.gen(function* () {
      const f = fixture();
      const store = openExistingBoardStore({ path: f.database, readOnly: false });
      const woken: ThreadId[] = [];
      try {
        installCoordinationSource(store);
        installTaskSchema(store);
        setTaskProjectEnabled(store, projectA, true);
        setTaskProjectEnabled(store, projectB, true);
        store.db
          .prepare("UPDATE turnless_agent_roster SET project_id=? WHERE native_thread_id=?")
          .run(projectA, targetThreadId);
        const current = { ...snapshot, threads: [source, target] };
        current.threads[1] = {
          ...target,
          session: {
            threadId: targetThreadId,
            status: "stopped",
            providerName: null,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        };
        const query = {
          getArchivedShellSnapshot: () => Effect.succeed({ ...snapshot, threads: [] }),
          getShellSnapshot: () => Effect.succeed(current),
          getThreadDetailSnapshot: () => Effect.succeed(Option.none()),
          getThreadShellById: (id: ThreadId) =>
            Effect.sync(() => {
              const found = Option.fromNullishOr(current.threads.find((entry) => entry.id === id));
              return found;
            }),
        } as unknown as ProjectionSnapshotQuery["Service"];
        const settings = {
          ...DEFAULT_SERVER_SETTINGS,
          rosterAdministrators: [sourceThreadId],
        };
        const settingsService = {
          getSettings: Effect.sync(() => settings),
        } as unknown as ServerSettings.ServerSettingsService["Service"];
        const board = yield* make(f.root, query).pipe(
          Effect.provideService(ServerSettings.ServerSettingsService, settingsService),
        );
        const taskDelivery = {
          prepare: Effect.void,
          start: Effect.void,
          getStatus: Effect.succeed({ state: "off" as const, problems: [], heartbeat: 0 }),
          fix: (id: string) => Effect.succeed({ fixed: true, message: id }),
          wakeThread: (threadId: ThreadId) =>
            Effect.sync(() => {
              woken.push(threadId);
              return { started: true };
            }),
        } satisfies TaskDelivery["Service"];
        const testLayer = ProjectBoardToolkitRegistrationLive.pipe(
          Layer.provideMerge(Layer.succeed(TaskDelivery, taskDelivery)),
          Layer.provideMerge(modelDependencies),
          Layer.provideMerge(McpServer.McpServer.layer),
          Layer.provideMerge(Layer.succeed(ProjectionSnapshotQuery, query)),
          Layer.provideMerge(Layer.succeed(ProjectBoardService, board)),
          Layer.provideMerge(Layer.succeed(ServerSettings.ServerSettingsService, settingsService)),
          Layer.provideMerge(NodeServices.layer),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const result = yield* server
              .callTool({
                name: "turnless",
                arguments: {
                  request: {
                    command: "agent.restart",
                    threadId: targetThreadId,
                    key: "restart-stopped-session",
                  },
                },
              })
              .pipe(
                Effect.provideService(
                  McpInvocationContext.McpInvocationContext,
                  invocation(sourceThreadId),
                ),
                Effect.provideService(McpSchema.McpServerClient, client),
              );
            expect(result.isError).toBe(false);
            expect(result.structuredContent).toMatchObject({
              threadId: targetThreadId,
              restarted: true,
            });
            expect(woken).toEqual([targetThreadId]);
          }),
        ).pipe(Effect.provide(testLayer));
      } finally {
        store.close();
        NodeFS.rmSync(f.root, { recursive: true, force: true });
      }
    }),
  );

  it.effect(
    "inbox exposes human questions to roster admins and only addressed questions to agents",
    () =>
      Effect.gen(function* () {
        const f = fixture();
        const store = openExistingBoardStore({ path: f.database, readOnly: false });
        try {
          installCoordinationSource(store);
          installTaskSchema(store);
          setTaskProjectEnabled(store, projectA, true);
          setTaskProjectEnabled(store, projectB, true);
          store.db
            .prepare("UPDATE turnless_agent_roster SET project_id=? WHERE native_thread_id=?")
            .run(projectA, targetThreadId);
          const current = { ...snapshot, threads: [source, { ...target, projectId: projectA }] };
          const query = {
            getArchivedShellSnapshot: () => Effect.succeed({ ...snapshot, threads: [] }),
            getShellSnapshot: () => Effect.succeed(current),
            getThreadDetailSnapshot: () => Effect.succeed(Option.none()),
          } as unknown as ProjectionSnapshotQuery["Service"];
          const settings = {
            ...DEFAULT_SERVER_SETTINGS,
            rosterAdministrators: [sourceThreadId],
          };
          const settingsService = {
            getSettings: Effect.sync(() => settings),
          } as unknown as ServerSettings.ServerSettingsService["Service"];
          const board = yield* make(f.root, query).pipe(
            Effect.provideService(ServerSettings.ServerSettingsService, settingsService),
          );
          const testLayer = ProjectBoardToolkitRegistrationLive.pipe(
            Layer.provideMerge(modelDependencies),
            Layer.provideMerge(McpServer.McpServer.layer),
            Layer.provideMerge(Layer.succeed(ProjectionSnapshotQuery, query)),
            Layer.provideMerge(Layer.succeed(ProjectBoardService, board)),
            Layer.provideMerge(
              Layer.succeed(ServerSettings.ServerSettingsService, settingsService),
            ),
            Layer.provideMerge(NodeServices.layer),
          );
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* McpServer.McpServer;
              const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
              const call = (threadId: ThreadId, request: Record<string, unknown>) =>
                server
                  .callTool({ name: "turnless", arguments: { request } })
                  .pipe(
                    Effect.provideService(
                      McpInvocationContext.McpInvocationContext,
                      invocation(threadId),
                    ),
                    Effect.provideService(McpSchema.McpServerClient, client),
                  );
              const humanTodo = yield* call(sourceThreadId, {
                command: "todo.create",
                key: "inbox-admin-todo",
                id: "inbox-admin-todo",
                title: "Approve deployment",
                ask: "May we deploy?",
                userOnly: true,
              });
              expect(humanTodo.isError).toBe(false);
              const assigned = yield* call(sourceThreadId, {
                command: "task.assign",
                key: "inbox-agent-question",
                id: "inbox-agent-question",
                title: "Agent question",
                body: "Check the configuration",
                owner: targetThreadId,
                summary: "Check the requested configuration.",
              });
              expect(assigned.isError).toBe(false);
              const addressedQuestion = yield* json({
                id: "question:inbox-agent-question:2",
                text: "Which configuration?",
                answerer: targetThreadId,
              });
              store.db
                .prepare(
                  "UPDATE turnless_tasks SET state='waiting',version=2,question=? WHERE id=?",
                )
                .run(addressedQuestion, "inbox-agent-question");
              store.db
                .prepare("UPDATE turnless_tasks SET updated_at=? WHERE id=?")
                .run("1969-12-31T18:00:00.000Z", "inbox-agent-question");
              store.db
                .prepare("UPDATE turnless_tasks SET updated_at=? WHERE id=?")
                .run("1969-12-31T18:00:00.000Z", "inbox-admin-todo");
              const agedPeerTask = yield* call(sourceThreadId, {
                command: "task.assign",
                key: "inbox-aged-question",
                id: "inbox-aged-question",
                title: "Aged peer question",
                body: "Ask another seat for the dependency status",
                owner: targetThreadId,
                summary: "Check the dependency status.",
              });
              expect(agedPeerTask.isError).toBe(false);
              const agedPeerQuestion = yield* json({
                id: "question:inbox-aged-question:2",
                text: "Can you confirm the dependency status?",
                answerer: sourceThreadId,
              });
              store.db
                .prepare("UPDATE turnless_tasks SET state='waiting',version=2,question=?,updated_at=? WHERE id=?")
                .run(agedPeerQuestion, "1969-12-31T18:00:00.000Z", "inbox-aged-question");
              const adminInbox = yield* call(sourceThreadId, { command: "inbox" });
              expect(adminInbox.isError).toBe(false);
              expect(adminInbox.structuredContent).toMatchObject({
                result: [expect.objectContaining({ id: "inbox-admin-todo" })],
              });
              expect(yield* json(adminInbox.structuredContent)).not.toContain(
                "inbox-agent-question",
              );
              const quietPark = yield* call(sourceThreadId, {
                command: "task.assign", key: "inbox-aged-park", id: "inbox-aged-park",
                title: "Wait for the outside artifact", body: "Inspect when it arrives.",
                owner: targetThreadId, summary: "Wait for the outside artifact.",
              });
              expect(quietPark.isError).toBe(false);
              store.db.prepare("UPDATE turnless_tasks SET state='waiting',version=2,question=NULL,next_action=?,updated_at=? WHERE id=?")
                .run("Inspect after the outside artifact arrives.", "1969-12-31T18:00:00.000Z", "inbox-aged-park");
              store.db.prepare("INSERT INTO history VALUES(?,?,?,?,?)").run(
                "task:inbox-aged-park:2:disposition", "inbox-aged-park", "task-disposition",
                JSON.stringify({ disposition: "waiting", quietPark: true }), "1969-12-31T18:00:00.000Z",
              );
              const heartbeat = yield* call(sourceThreadId, { command: "heartbeat.scan" });
              expect(heartbeat.isError).toBe(false);
              expect(heartbeat.structuredContent).toMatchObject({
                waitingOnHuman: [expect.objectContaining({
                  id: "inbox-admin-todo",
                  owner: sourceThreadId,
                  question: "May we deploy?",
                  kind: "decision",
                  ageMinutes: expect.any(Number),
                })],
                seats: expect.arrayContaining([
                  expect.objectContaining({ id: sourceThreadId, runningTurn: false, queuedDeliveries: expect.any(Number) }),
                  expect.objectContaining({ id: targetThreadId, runningTurn: false, queuedDeliveries: expect.any(Number) }),
                ]),
                staleTasks: expect.any(Array),
                unansweredQuestions: [expect.objectContaining({
                  id: "inbox-aged-question",
                  owner: targetThreadId,
                  answerer: sourceThreadId,
                  question: "Can you confirm the dependency status?",
                  ageMinutes: expect.any(Number),
                })],
                generatedAt: expect.any(String),
              });
              const heartbeatJson = yield* json(heartbeat.structuredContent);
              expect(heartbeatJson).toContain("inbox-agent-question");
              const heartbeatResult = heartbeat.structuredContent as {
                staleTasks: Array<{ id: string }>;
                unansweredQuestions: Array<{ id: string }>;
              };
              expect(heartbeatResult.staleTasks.map(({ id }) => id)).toContain("inbox-aged-park");
              expect(heartbeatResult.staleTasks.map(({ id }) => id)).not.toContain("inbox-admin-todo");
              expect(heartbeatResult.unansweredQuestions.map(({ id }) => id)).not.toContain("inbox-admin-todo");
              const heartbeatAgent = yield* call(targetThreadId, { command: "heartbeat.scan" });
              expect(heartbeatAgent.isError).toBe(true);
              expect(yield* json(heartbeatAgent)).toContain(
                "Only roster administrators can run heartbeat.scan.",
              );
              const agentInbox = yield* call(targetThreadId, { command: "inbox" });
              expect(agentInbox.isError).toBe(false);
              expect(agentInbox.structuredContent).toMatchObject({
                result: [expect.objectContaining({ id: "inbox-agent-question" })],
              });
              expect(yield* json(agentInbox.structuredContent)).not.toContain("inbox-admin-todo");

              const guide = yield* call(sourceThreadId, { command: "help", group: "work" });
              expect(guide.isError).toBe(false);
              expect(guide.structuredContent).toMatchObject({
                content: expect.stringContaining("Roster administrators also"),
              });
              // The published schema is slim; plain help is where every command is listed.
              const index = yield* call(sourceThreadId, { command: "help" });
              expect(index.structuredContent).toMatchObject({
                content: expect.stringContaining("inbox, heartbeat.scan"),
              });
            }),
          ).pipe(Effect.provide(testLayer));
        } finally {
          store.close();
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
  );

  it.effect("assigns across company projects without contact settings", () =>
    Effect.gen(function* () {
      const f = fixture();
      const store = openExistingBoardStore({ path: f.database, readOnly: false });
      try {
        installCoordinationSource(store);
        installTaskSchema(store);
        setTaskProjectEnabled(store, projectA, true);
        setTaskProjectEnabled(store, projectB, true);
        const seat = { title: "Release owner", kind: "owner" as const, outcome: "Ship it." };
        putSeat(store, projectA, sourceThreadId, { ...seat, context: "Private why" }, null);
        const settings = DEFAULT_SERVER_SETTINGS;
        const settingsService = {
          getSettings: Effect.sync(() => settings),
        } as unknown as ServerSettings.ServerSettingsService["Service"];
        let teamSnapshot = snapshot;
        const query = {
          getArchivedShellSnapshot: () => Effect.succeed({ ...snapshot, threads: [] }),
          getShellSnapshot: () => Effect.succeed(teamSnapshot),
          getThreadDetailSnapshot: () => Effect.succeed(Option.none()),
        } as unknown as ProjectionSnapshotQuery["Service"];
        const board = yield* make(f.root, query).pipe(
          Effect.provideService(ServerSettings.ServerSettingsService, settingsService),
        );
        const testLayer = McpServer.toolkit(ProjectBoardToolkit).pipe(
          Layer.provide(ProjectBoardToolkitHandlersLive),
          Layer.provideMerge(modelDependencies),
          Layer.provideMerge(McpServer.McpServer.layer),
          Layer.provideMerge(Layer.succeed(ProjectionSnapshotQuery, query)),
          Layer.provideMerge(Layer.succeed(ProjectBoardService, board)),
          Layer.provideMerge(Layer.succeed(ServerSettings.ServerSettingsService, settingsService)),
          Layer.provideMerge(NodeServices.layer),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const call = (id: string) =>
              server
                .callTool({
                  name: "turnless",
                  arguments: {
                    request: {
                      command: "task.assign",
                      key: id,
                      id,
                      title: id,
                      body: "Deliver once",
                      owner: targetThreadId,
                      summary: "Deliver the assigned work.",
                    },
                  },
                })
                .pipe(
                  Effect.provideService(
                    McpInvocationContext.McpInvocationContext,
                    invocation(sourceThreadId),
                  ),
                  Effect.provideService(McpSchema.McpServerClient, client),
                );
            expect(server.tools.map(({ tool }) => tool.name)).toEqual(["turnless"]);
            expect((yield* call("linked-task")).isError).toBe(false);
            expect(
              store.db
                .prepare("SELECT project_id FROM turnless_tasks WHERE id='linked-task'")
                .get(),
            ).toMatchObject({ project_id: projectB });
            expect((yield* call("linked-task")).isError).toBe(false);
            expect((yield* call("second-task")).isError).toBe(false);
            expect(store.db.prepare("SELECT COUNT(*) n FROM turnless_tasks").get()).toMatchObject({
              n: 2,
            });
          }),
        ).pipe(Effect.provide(testLayer));
      } finally {
        store.close();
        NodeFS.rmSync(f.root, { recursive: true, force: true });
      }
    }),
  );
  it.effect(
    "uses one authenticated tool for a different owner's task and same-task answer/resume",
    () =>
      Effect.gen(function* () {
        const f = fixture();
        const store = openExistingBoardStore({ path: f.database, readOnly: false });
        try {
          installCoordinationSource(store);
          installTaskSchema(store);
          setTaskProjectEnabled(store, projectA, true);
          const current = { ...snapshot, threads: [source, { ...target, projectId: projectA }] };
          store.db
            .prepare("UPDATE turnless_agent_roster SET project_id=? WHERE native_thread_id=?")
            .run(projectA, targetThreadId);
          let recoveryPage:
            | {
                thread: {
                  id: ThreadId;
                  projectId: ProjectId;
                  session?: { activeTurnId: string };
                  messages?: { id: string; role: string; text: string }[];
                };
                turns: ReadonlyArray<{
                  turnId: string;
                  userMessageId: string;
                  state: string;
                  startedAt: string;
                  quotaRecoveryOf: string | null;
                  quotaFailure: number;
                  stopRequested: number;
                }>;
              }
            | undefined;
          const query = {
            getArchivedShellSnapshot: () => Effect.succeed({ ...snapshot, threads: [] }),
            getShellSnapshot: () => Effect.succeed(current),
            getThreadDetailSnapshot: () =>
              Effect.succeed(recoveryPage ? Option.some(recoveryPage) : Option.none()),
          } as unknown as ProjectionSnapshotQuery["Service"];
          const board = yield* make(f.root, query).pipe(Effect.provide(ServerSettings.layerTest()));
          const testLayer = ProjectBoardToolkitRegistrationLive.pipe(
            Layer.provideMerge(modelDependencies),
            Layer.provideMerge(McpServer.McpServer.layer),
            Layer.provideMerge(Layer.succeed(ProjectionSnapshotQuery, query)),
            Layer.provideMerge(Layer.succeed(ProjectBoardService, board)),
            Layer.provideMerge(ServerSettings.layerTest()),
            Layer.provideMerge(NodeServices.layer),
          );
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* McpServer.McpServer;
              const call = (actor: ThreadId, request: Record<string, unknown>) =>
                server
                  .callTool({ name: "turnless", arguments: { request } })
                  .pipe(
                    Effect.provideService(
                      McpInvocationContext.McpInvocationContext,
                      invocation(actor),
                    ),
                    Effect.provideService(McpSchema.McpServerClient, client),
                  );
              const guide = yield* call(sourceThreadId, {
                command: "help",
              });
              expect(guide.isError).toBe(false);
              expect(guide.structuredContent).toMatchObject({
                content: expect.stringContaining("task.assign"),
              });
              const advertised = server.tools.find(({ tool }) => tool.name === "turnless")!.tool
                .inputSchema;
              const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
              const advertisedJson = yield* encodeJson(advertised);
              expect(advertisedJson).not.toContain("remote.run");
              // The published schema is only {request:{command, ...fields}}; the frequent
              // commands and their fields are in the description, the rest in help.
              expect(advertised).toEqual({
                type: "object",
                properties: {
                  request: {
                    type: "object",
                    properties: { command: { type: "string" } },
                    required: ["command"],
                    additionalProperties: true,
                  },
                },
                required: ["request"],
                additionalProperties: false,
              });
              const published = server.tools.find(({ tool }) => tool.name === "turnless")!.tool;
              expect(published.description).toContain("task.dispose");
              expect(published.description).toContain("userOnly");
              expect(guide.structuredContent).toMatchObject({
                content: expect.stringContaining("needs a connected remote account"),
              });
              const work = yield* call(sourceThreadId, { command: "help", group: "work" });
              const workText = (work.structuredContent as { content: string }).content;
              expect(workText).toContain(
                "task.assign {key, id, title, body, owner, summary, parentId?, issue?}",
              );
              expect(workText).toContain("## work:");
              expect(workText).not.toContain("## people:");
              const issues = yield* call(sourceThreadId, { command: "help", group: "issues" });
              expect(issues.structuredContent).toMatchObject({
                content: expect.stringContaining(
                  "issue.comment {key, issue, body, askOpener?, needsAnswerNow?}",
                ),
              });
              expect(issues.structuredContent).toMatchObject({
                content: expect.stringContaining("set `askOpener: true`"),
              });
              const people = yield* call(sourceThreadId, { command: "help", group: "people" });
              expect(people.structuredContent).toMatchObject({
                content: expect.stringContaining('a pass, a second "back", a stop or a failure wakes you'),
              });
              const boatHelp = yield* call(sourceThreadId, { command: "help", group: "boat" });
              const boatText = (boatHelp.structuredContent as { content: string }).content;
              expect(boatText).toBe("Remote computing needs a connected remote account.");
              expect(boatText).not.toContain("remote.run");
              const help = (group: string) =>
                call(sourceThreadId, { command: "help", group }).pipe(
                  Effect.map((reply) => (reply.structuredContent as { content: string }).content),
                );
              const index = (yield* call(sourceThreadId, { command: "help" }))
                .structuredContent as { content: string };
              const vaultLine = index.content.split("\n").find((line) => line.startsWith("- actas "));
              expect(vaultLine?.includes("needs a connected vault account")).toBe(true);
              expect(vaultLine?.includes("actas.connect")).toBe(false);
              expect(yield* help("work")).not.toMatch(/Boat job|remote runs/);
              expect(yield* help("todo")).not.toMatch(/actasHandoffId|passwordPath|ActAs identity/);
              expect(yield* help("people")).not.toMatch(/vaultPaths|ActAs vault paths|Boat job/);
              expect(yield* help("browser")).toContain("needs a connected vault account");
              const computer = yield* help("computer");
              expect(computer).toContain("needs a connected remote account");
              expect(computer).toContain("needs a connected vault account");
              expect(computer).not.toMatch(/computer_start|computer_chrome_|computerUse\.site\.list/);
              const todo = yield* help("todo");
              expect(todo).toMatch(/^secret\.deliver \{/m);
              expect(todo).toMatch(/^secret\.shape \{/m);
              expect(todo).toContain("To hand the user a secret");
              expect(computer).toMatch(/^computerUse\.receipt\.reconcile \{key, done\?, issue\?\}$/m);
              expect(computer).not.toContain("machineId");
              const bundledBrowser = yield* help("browser").pipe(
                Effect.provideService(ServerConfig, {
                  agentBrowserDir: f.root,
                } as ServerConfig["Service"]),
              );
              for (const command of ["open", "close", "list"]) {
                expect(bundledBrowser).toContain("\nbrowser." + command + " {");
              }
              expect(bundledBrowser).toContain("needs a connected vault account");
              const outage = "Could not reach the remote service.";
              const outageHelp = yield* Effect.acquireUseRelease(
                Effect.sync(() => {
                  boatStatus.mockReturnValue({ available: false, reason: outage, failedCheck: "api" });
                }),
                () => help("boat"),
                () => Effect.sync(() => { boatStatus.mockReset(); }),
              );
              expect(outageHelp).toBe(outage);
              const custody = {
                url: "http://127.0.0.1:1/custody",
                token: "fixture-only",
              };
              const connected = yield* Effect.acquireUseRelease(
                Effect.sync(() =>
                  vi.spyOn(globalThis, "fetch").mockResolvedValue(
                    Response.json({ result: { connected: true } }),
                  ),
                ),
                () => help("actas").pipe(
                  Effect.provideService(ServerConfig, { actasCustody: custody } as ServerConfig["Service"]),
                ),
                (fetchMock) => Effect.sync(() => { fetchMock.mockRestore(); }),
              );
              expect(connected).toContain("actas.connect");
              expect(connected).not.toContain("needs a connected vault account");
              const wrongField = yield* call(sourceThreadId, {
                command: "message",
                to: targetThreadId,
                text: "hello",
              }).pipe(Effect.flip);
              expect(wrongField.message).toBe(
                "message: unknown field 'text'; expected {body, id?, key?, to?, title?, parentId?, urgency?, notify?}",
              );
              const unknownCommand = yield* call(sourceThreadId, { command: "task.done" }).pipe(
                Effect.flip,
              );
              expect(unknownCommand.message).toBe(
                "Unknown command 'task.done'. Call {request:{command:\"help\"}} for the groups.",
              );
              const oldRemote = yield* call(sourceThreadId, {
                command: "remote.run",
                product: "fixture",
                dir: f.root,
                run: "true",
              });
              expect(oldRemote.isError).toBe(true);
              const oldRemoteJson = yield* encodeJson(oldRemote.content);
              expect(oldRemoteJson).not.toContain("Invalid parameters");
              const discovery = yield* call(sourceThreadId, { command: "skills.list" });
              expect(discovery.isError).toBe(false);
              expect(discovery.structuredContent).toMatchObject({
                skills: [],
              });
              const skillHelp = yield* call(sourceThreadId, { command: "help", group: "skills" });
              expect(skillHelp.structuredContent).toMatchObject({
                content: expect.stringContaining("skills.proposal {proposal, full?}"),
              });
              const skillText = "Check the draft.\n";
              const createdSkill = yield* call(sourceThreadId, {
                command: "skills.create", key: "create-fixture", name: "draft-check", text: skillText,
              });
              expect(createdSkill.isError).toBe(false);
              const revisedText = skillText + "Check the title.\n";
              const proposedSkill = yield* call(targetThreadId, {
                command: "skills.propose", key: "propose-fixture", skill: "draft-check",
                reason: "Add a title check.", text: revisedText,
              });
              expect(proposedSkill.isError).toBe(false);
              const proposal = (proposedSkill.structuredContent as { proposal: number }).proposal;
              const preview = yield* call(sourceThreadId, { command: "skills.proposal", proposal });
              expect(preview.structuredContent).toMatchObject({
                proposal,
                changes: { files: [{ path: "SKILL.md", patch: expect.stringContaining("+Check the title.") }] },
              });
              const full = yield* call(sourceThreadId, { command: "skills.proposal", proposal, full: true });
              expect(full.structuredContent).toMatchObject({
                changes: { files: [{ path: "SKILL.md", text: revisedText }] },
              });
              const posted = yield* call(sourceThreadId, {
                command: "message",
                id: "note",
                to: targetThreadId,
                title: "Note",
                body: "No wake",
              });
              expect(posted.isError).toBe(false);
              const neutralTodo = {
                command: "todo.create",
                key: "neutral-todo",
                id: "neutral-todo",
                title: "Approve a purchase",
                ask: "May we buy this?",
                userOnly: true,
              };
              const created = yield* call(targetThreadId, neutralTodo);
              expect(created.isError).toBe(false);
              expect(created.structuredContent).toMatchObject({
                result: { question: { userOnly: true } },
              });
              const publicJson = yield* encodeJson(created.structuredContent);
              const replayed = yield* call(targetThreadId, neutralTodo);
              expect(replayed.structuredContent).toEqual(created.structuredContent);
              const assigned = yield* call(sourceThreadId, {
                command: "task.assign",
                key: "assign",
                id: "work",
                title: "Work",
                body: "Deliver",
                owner: targetThreadId,
                summary: "Deliver the assigned work.",
              });
              expect(assigned.structuredContent).toMatchObject({
                result: { owner: targetThreadId, state: "queued", version: 1 },
              });
              const start = (version: number) => {
                current.threads[1] = {
                  ...current.threads[1]!,
                  session: {
                    ...current.threads[1]!.session,
                    activeTurnId: TurnId.make(`turn-${version}`),
                  } as NonNullable<OrchestrationThreadShell["session"]>,
                };
                const eventId = `task:work:${version}`;
                claimTaskEvent(store, eventId);
                if (version === 1) {
                  // Native execution precedes the consumer's eventual POST/readback.
                  const command = {
                    type: "thread.turn.start",
                    commandId: eventId,
                    threadId: targetThreadId,
                    expectedProjectId: projectA,
                    requireIdle: true,
                    message: { messageId: eventId, role: "user", text: "Exact assigned work" },
                  };
                  store.db
                    .prepare("UPDATE turnless_task_events SET receipt=? WHERE id=?")
                    .run(JSON.stringify({ command }), eventId);
                  recoveryPage = {
                    thread: {
                      id: targetThreadId,
                      projectId: projectA,
                      session: { activeTurnId: `turn-${version}` },
                      messages: [{ id: eventId, role: "user", text: command.message.text }],
                    },
                    turns: [
                      {
                        turnId: `turn-${version}`,
                        userMessageId: eventId,
                        state: "running",
                        startedAt: now,
                        quotaRecoveryOf: null,
                        quotaFailure: 0,
                        stopRequested: 0,
                      },
                    ],
                  };
                } else
                  recordTaskStarted(store, {
                    eventId,
                    nativeTurnId: `turn-${version}`,
                    receipt: { commandId: eventId, turnId: `turn-${version}`, startedAt: now },
                  });
              };
              start(1);
              const earlyRead = yield* call(targetThreadId, { command: "task.get", id: "work" });
              // The loop binds the turn when it sees it; the owner's own dispose binds it too.
              expect(earlyRead.structuredContent).toMatchObject({
                result: { state: "working", version: 1, turnId: null },
              });
              const waiting = yield* call(targetThreadId, {
                command: "task.dispose",
                key: "wait",
                id: "work",
                expectedVersion: 1,
                disposition: "waiting",
                summary: "Ask which format to use.",
                question: "Which format?",
                answerer: sourceThreadId,
              });
              expect(waiting.structuredContent).toMatchObject({
                result: { state: "waiting", version: 2 },
              });
              const answer = {
                command: "task.answer",
                key: "answer",
                id: "work",
                expectedVersion: 2,
                questionId: "question:work:2",
                answer: "Markdown",
              };
              const resumed = yield* call(sourceThreadId, answer);
              expect(resumed.structuredContent).toMatchObject({
                result: { state: "queued", version: 3 },
              });
              expect((yield* call(sourceThreadId, answer)).structuredContent).toEqual(
                resumed.structuredContent,
              );
              start(3);
              recoveryPage = {
                thread: {
                  id: targetThreadId,
                  projectId: projectA,
                  session: { activeTurnId: "quota-recovered" },
                },
                turns: [
                  {
                    turnId: "turn-3",
                    userMessageId: "task:work:3",
                    state: "error",
                    startedAt: now,
                    quotaRecoveryOf: null,
                    quotaFailure: 1,
                    stopRequested: 0,
                  },
                  {
                    turnId: "quota-recovered",
                    userMessageId: "quota-command",
                    state: "running",
                    startedAt: now,
                    quotaRecoveryOf: "turn-3",
                    quotaFailure: 0,
                    stopRequested: 0,
                  },
                ],
              };
              current.threads[1] = {
                ...current.threads[1]!,
                session: {
                  ...current.threads[1]!.session!,
                  activeTurnId: TurnId.make("unrelated-turn"),
                },
              };
              const refused = yield* call(targetThreadId, {
                command: "task.dispose",
                key: "stale-version",
                id: "work",
                expectedVersion: 2,
                disposition: "done",
                summary: "Deliver the artifact.",
                result: "A stale task version must not finish this",
              });
              expect(refused.isError).toBe(true);
              current.threads[1] = {
                ...current.threads[1]!,
                session: {
                  ...current.threads[1]!.session!,
                  activeTurnId: TurnId.make("turn-3"),
                },
              };
              const closed = yield* call(targetThreadId, {
                command: "task.dispose",
                key: "close",
                id: "work",
                expectedVersion: 3,
                disposition: "done",
                summary: "Deliver the artifact.",
                result: "Delivered artifact.md",
              });
              expect(closed.structuredContent).toMatchObject({
                result: { state: "done", result: "Delivered artifact.md" },
              });
              expect(store.db.prepare("SELECT COUNT(*) AS n FROM jobs").get()).toMatchObject({
                n: 0,
              });
              expect(
                store.db.prepare("SELECT COUNT(*) AS n FROM turnless_tasks WHERE id='work'").get(),
              ).toMatchObject({ n: 1 });
              expect(
                store.db.prepare("SELECT COUNT(*) AS n FROM turnless_task_events").get(),
              ).toMatchObject({ n: 3 });
              current.threads[1] = { ...current.threads[1]!, projectId: projectB };
              store.db
                .prepare("UPDATE turnless_agent_roster SET project_id=? WHERE native_thread_id=?")
                .run(projectB, targetThreadId);
              const handoff = {
                command: "task.assign",
                key: "handoff",
                id: "handoff",
                owner: targetThreadId,
                title: "Handoff",
                body: "Deliver once",
                summary: "Deliver the handoff.",
              };
              expect((yield* call(sourceThreadId, handoff)).isError).toBe(true);
              setTaskProjectEnabled(store, projectB, true);
              const accepted = yield* call(sourceThreadId, handoff);
              expect(accepted.isError).toBe(false);
              expect((yield* call(sourceThreadId, handoff)).structuredContent).toEqual(
                accepted.structuredContent,
              );
              expect(
                store.db.prepare("SELECT project_id FROM turnless_tasks WHERE id='handoff'").get(),
              ).toMatchObject({ project_id: projectB });
              expect(
                (yield* call(targetThreadId, { command: "task.get", id: "handoff" })).isError,
              ).toBe(false);
              expect(
                (yield* call(sourceThreadId, { command: "read", id: "handoff" })).isError,
              ).toBe(false);
              expect(
                (yield* call(sourceThreadId, { command: "task.get", id: "handoff" })).isError,
              ).toBe(false);
              expect(
                (yield* call(targetThreadId, { command: "task.get", id: "handoff" })).isError,
              ).toBe(false);
            }),
          ).pipe(Effect.provide(testLayer));
        } finally {
          store.close();
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
  );
});
