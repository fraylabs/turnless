// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - Isolated local Board fixture.
// @effect-diagnostics preferSchemaOverJson:off - The fixture writes a local Board catalog.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { BoardStore } from "@turnless/board-engine";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { vi } from "vite-plus/test";
import { installWorkSchema } from "../../../../turnless/modules/coordination/work-schema.mjs";
import {
  forgetConversationKinds,
  kindOf,
  rememberConversationKind,
  storedConversationKind,
  withConversationKinds,
} from "../board/ConversationKind.ts";
import { BoardViewService, make as makeBoardView } from "../board/BoardViewService.ts";
import { make as makeHuman } from "../turnless/HumanSnapshotService.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ServerSettings from "../serverSettings.ts";
import { make } from "./ProjectBoardService.ts";

const projectId = ProjectId.make("roster-kind-project");
const admin = ThreadId.make("roster-kind-admin");
const chat = ThreadId.make("roster-kind-chat");
const agent = ThreadId.make("roster-kind-agent");
const at = "2099-01-01T00:00:00.000Z";
const threads = [admin, chat, agent].map((id): OrchestrationThreadShell => ({
  id,
  projectId,
  title: id,
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "fixture-model" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  latestTurn: null,
  createdAt: at,
  updatedAt: at,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  session: null,
  latestUserMessageAt: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
}));

const fixture = Effect.gen(function* () {
  yield* Effect.addFinalizer(() => Effect.sync(forgetConversationKinds));
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "roster-kind-")),
  );
  yield* Effect.addFinalizer(() => Effect.sync(() => NodeFS.rmSync(root, { recursive: true })));
  NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "fixture");
  const database = NodePath.join(root, "board.sqlite");
  const store = new BoardStore({ path: database });
  try {
    installWorkSchema(store);
    store.db
      .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
      .run(projectId, admin);
  } finally {
    store.close();
  }
  NodeFS.writeFileSync(
    NodePath.join(root, "board-view.json"),
    JSON.stringify({
      version: "turnless.board-view.v2",
      projects: [{ projectId, title: "Fixture", database }],
    }),
    { mode: 0o600 },
  );
  const query = {
    getShellSnapshot: () =>
      Effect.succeed({ snapshotSequence: 1, projects: [], threads, updatedAt: at }),
    getArchivedShellSnapshot: () =>
      Effect.succeed({ snapshotSequence: 1, projects: [], threads: [], updatedAt: at }),
  } as unknown as ProjectionSnapshotQuery["Service"];
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE conversation_kinds (thread_id TEXT PRIMARY KEY, kind TEXT, legacy INTEGER)`;
  yield* sql`INSERT INTO conversation_kinds VALUES (${chat}, 'chat', 1), (${agent}, 'agent', 0)`;
  rememberConversationKind(chat, { kind: "chat", legacy: true });
  rememberConversationKind(agent, { kind: "agent", legacy: false });
  return { root, query, sql };
});

it.layer(
  Layer.mergeAll(NodeServices.layer, ServerSettings.layerTest({ rosterAdministrators: [admin] })),
)("roster conversation kind", (it) => {
  it.effect(
    "245 S2 settles an existing rostered chat before restart and preserves agent kind",
    () =>
      Effect.gen(function* () {
        const { root, query, sql } = yield* fixture;
        const service = yield* make(root, query);
        for (const id of [chat, agent]) {
          yield* service.execute(
            { invokingThreadId: admin, projectId, threads },
            {
              command: "roster.put",
              key: id,
              id,
              expectedVersion: 0,
              role: "worker",
              reportsTo: admin,
              lifecycle: "active",
              aliases: [],
            },
          );
        }
        expect(kindOf(chat)).toBe("character");
        expect(storedConversationKind(chat)?.legacy).toBe(true);
        expect(kindOf(agent)).toBe("agent");
        expect(yield* sql`SELECT kind, legacy FROM conversation_kinds ORDER BY thread_id`).toEqual([
          { kind: "agent", legacy: 0 },
          { kind: "character", legacy: 1 },
        ]);
      }).pipe(Effect.provide(NodeSqliteClient.layerMemory()), Effect.scoped),
  );

  it.effect(
    "245 S2 puts a chat on the human team and updates its shell and row before restart",
    () =>
      Effect.gen(function* () {
        const { root, query, sql } = yield* fixture;
        vi.stubEnv("TURNLESS_EXPERIMENT_ROOT", root);
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
        const board = yield* makeBoardView(root);
        const human = yield* makeHuman.pipe(
          Effect.provideService(BoardViewService, board),
          Effect.provideService(ProjectionSnapshotQuery, query),
        );
        expect(
          withConversationKinds(yield* query.getShellSnapshot()).threads.find((t) => t.id === chat)
            ?.kind,
        ).toBe("chat");
        expect(
          yield* human.team({ mutationId: "fixture-team", threadId: chat, onTeam: true }),
        ).toMatchObject({ status: "accepted", explanation: "On the team." });
        expect(
          withConversationKinds(yield* query.getShellSnapshot()).threads.find((t) => t.id === chat)
            ?.kind,
        ).toBe("character");
        expect(
          yield* sql`SELECT kind, legacy FROM conversation_kinds WHERE thread_id = ${chat}`,
        ).toEqual([{ kind: "character", legacy: 1 }]);
      }).pipe(Effect.provide(NodeSqliteClient.layerMemory()), Effect.scoped),
  );
});
