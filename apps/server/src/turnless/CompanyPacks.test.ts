// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - Isolated local pack installation fixture.
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { openExistingBoardStore } from "@turnless/board-engine";
import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerSettings from "../serverSettings.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { withConversationKinds } from "../board/ConversationKind.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationEngineLive } from "../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../orchestration/ThreadPlanProgress.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { make as makeFirstRun } from "./FirstRun.ts";
import { make } from "./CompanyPacks.ts";

const instanceId = ProviderInstanceId.make("fixture-provider");
const model = "fixture-model";

const registry = {
  getProviders: Effect.succeed([
    {
      instanceId,
      status: "ready",
      enabled: true,
      models: [{ slug: model }],
    } as unknown as ServerProvider,
  ]),
} as unknown as ProviderRegistry["Service"];

const liveSetup = OrchestrationEngineLive.pipe(
  Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
  Layer.provide(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provide(OrchestrationProjectionPipelineLive),
  Layer.provide(OrchestrationEventStoreLive),
  Layer.provide(OrchestrationCommandReceiptRepositoryLive),
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provide(SqlitePersistenceMemory),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "setup-conversation-kind-" })),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(Layer.succeed(ProviderRegistry, registry)),
);

it.layer(liveSetup)("setup conversation kind", (it) => {
  it.effect("reads new characters without a restart and preserves the existing administrator", () =>
    Effect.gen(function* () {
      const root = FS.realpathSync(FS.mkdtempSync(Path.join(OS.tmpdir(), "setup-kinds-")));
      const oldRoot = process.env.TURNLESS_EXPERIMENT_ROOT;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (oldRoot === undefined) delete process.env.TURNLESS_EXPERIMENT_ROOT;
          else process.env.TURNLESS_EXPERIMENT_ROOT = oldRoot;
          FS.rmSync(root, { recursive: true });
        }),
      );
      FS.writeFileSync(Path.join(root, ".turnless-experiment"), "fixture");
      process.env.TURNLESS_EXPERIMENT_ROOT = root;
      const firstRun = yield* makeFirstRun;
      const first = yield* firstRun.createTeam({
        title: "Fixture team",
        displayName: "Fixture user",
        instanceId,
        model,
      });
      const packs = yield* make;
      const staged = yield* packs.preview({ source: "bundled:starter" });
      const pack = yield* packs.install({
        stageId: staged.stageId,
        digest: staged.digest,
        operationId: "read-character-kinds",
        companyName: "Fixture pack",
        workFolder: Path.join(root, "pack"),
        instanceId,
        model,
      });

      const settings = yield* ServerSettings.ServerSettingsService;
      expect((yield* settings.getSettings).rosterAdministrators).toEqual([first.threadId]);
      const store = openExistingBoardStore({
        path: Path.join(root, "companies", pack.companyId, "board.sqlite"),
        readOnly: true,
      });
      try {
        expect(
          store.db
            .prepare("SELECT native_thread_id,role FROM turnless_agent_roster ORDER BY role")
            .all(),
        ).toEqual([
          { native_thread_id: "pack-agent-read-character-kinds-team-lead", role: "owner" },
          { native_thread_id: "pack-agent-read-character-kinds-maker", role: "worker" },
        ]);
      } finally {
        store.close();
      }

      const query = yield* ProjectionSnapshotQuery;
      const snapshot = withConversationKinds(yield* query.getShellSnapshot());
      const ids = [first.threadId, ...pack.agents.map((agent) => agent.threadId)];
      expect(ids).toHaveLength(3);
      expect(ids.map((id) => snapshot.threads.find((thread) => thread.id === id)?.kind)).toEqual([
        "character",
        "character",
        "character",
      ]);
    }).pipe(Effect.scoped),
  );
});
