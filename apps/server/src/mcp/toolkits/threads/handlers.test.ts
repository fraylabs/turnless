import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  DEFAULT_SERVER_SETTINGS,
  type OrchestrationCommand,
  type OrchestrationShellSnapshot,
  type OrchestrationThreadShell,
  type ServerSettings,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer, Tool } from "effect/unstable/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { ThreadRelayToolkitHandlersLive } from "./handlers.ts";
import { ThreadListTool, ThreadRelayToolkit } from "./tools.ts";

it("exposes an MCP-compliant object input schema for thread_list", () => {
  const schema = Tool.getJsonSchema(ThreadListTool) as { type?: string; anyOf?: unknown };
  expect(schema.type).toBe("object");
  expect(schema.anyOf).toBeUndefined();
});

const now = "2026-01-01T00:00:00.000Z";
const projectId = ProjectId.make("project-relay");
const sourceThreadId = ThreadId.make("thread-source");
const targetThreadId = ThreadId.make("thread-target");

function makeThread(
  id: ThreadId,
  input: Partial<OrchestrationThreadShell> = {},
): OrchestrationThreadShell {
  return {
    id,
    projectId,
    title: id === sourceThreadId ? "Source Agent" : "Target Agent",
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
    ...input,
  };
}

const source = makeThread(sourceThreadId);
const target = makeThread(targetThreadId, {
  branch: "feat/parser",
  worktreePath: "/tmp/worktree-target",
  updatedAt: "2026-01-01T00:00:01.000Z",
  backgroundLiveness: "working",
});

const snapshot = {
  snapshotSequence: 10,
  projects: [],
  threads: [source, target],
  updatedAt: target.updatedAt,
} satisfies OrchestrationShellSnapshot;

const invocation = {
  environmentId: EnvironmentId.make("environment-relay"),
  threadId: sourceThreadId,
  providerSessionId: "provider-session-relay",
  providerInstanceId: ProviderInstanceId.make("codex"),
  capabilities: new Set<never>(),
  issuedAt: 1,
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "thread-relay-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

function makeTestLayer(
  dispatched: Array<OrchestrationCommand>,
  options: { settings?: ServerSettings; snapshot?: OrchestrationShellSnapshot } = {},
) {
  const shell = options.snapshot ?? snapshot;
  const query = {
    getShellSnapshot: () => Effect.succeed(shell),
    getThreadShellById: (threadId: ThreadId) => {
      const thread = shell.threads.find(({ id }) => id === threadId);
      return Effect.succeed(thread === undefined ? Option.none() : Option.some(thread));
    },
  } as unknown as ProjectionSnapshotQuery["Service"];

  const engine = {
    readEvents: () => Stream.empty,
    readThreadEvents: () => Stream.empty,
    getThreadReplayStats: () => Effect.die("unused"),
    subscribeDomainEvents: Effect.succeed(Stream.empty),
    dispatch: (command) => {
      dispatched.push(command);
      return Effect.succeed({ sequence: 11 });
    },
    streamDomainEvents: Stream.empty,
    latestSequence: Effect.succeed(10),
  } satisfies OrchestrationEngineService["Service"];

  return McpServer.toolkit(ThreadRelayToolkit).pipe(
    Layer.provide(ThreadRelayToolkitHandlersLive),
    Layer.provideMerge(McpServer.McpServer.layer),
    Layer.provideMerge(Layer.succeed(ProjectionSnapshotQuery, query)),
    Layer.provideMerge(Layer.succeed(OrchestrationEngineService, engine)),
    Layer.provideMerge(
      Layer.succeed(ServerSettingsService, {
        getSettings: Effect.succeed(options.settings ?? DEFAULT_SERVER_SETTINGS),
      } as unknown as ServerSettingsService["Service"]),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
}

it.effect("lists threads without the removed send tool", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      expect(server.tools.map(({ tool }) => tool.name)).toEqual(["thread_list"]);
      const result = yield* server
        .callTool({ name: "thread_list", arguments: {} })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(result.isError).toBe(false);
      expect(result.structuredContent?.threads).toEqual(
        expect.arrayContaining([expect.objectContaining({ threadId: targetThreadId, kind: "chat" })]),
      );
    }),
  ).pipe(Effect.provide(makeTestLayer([]))),
);
