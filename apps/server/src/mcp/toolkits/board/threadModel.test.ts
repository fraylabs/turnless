import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  ThreadId,
  ProviderInstanceId,
  type OrchestrationThreadShell,
  type ServerProvider,
  type OrchestrationCommand,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { threadModel } from "./threadModel.ts";
import { threadRuntime } from "./threadRuntime.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectBoardService, mapStoreFailure } from "../../ProjectBoardService.ts";

const projectId = ProjectId.make("test-project");
const threadId = ThreadId.make("source");
const selection = {
  instanceId: ProviderInstanceId.make("existing-account"),
  model: "model-a",
  options: [{ id: "effort", value: "medium" }],
};
const target = {
  id: threadId,
  projectId,
  archivedAt: null,
  modelSelection: selection,
} as unknown as OrchestrationThreadShell;
const scope = { projectId, invokingThreadId: threadId, threads: [target] };
const provider = {
  instanceId: selection.instanceId,
  enabled: true,
  models: [
    {
      slug: "model-a",
      name: "A",
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            type: "select",
            label: "Effort",
            options: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
            ],
          },
        ],
      },
    },
    { slug: "model-b", name: "B", capabilities: null },
  ],
} as unknown as ServerProvider;
const other = {
  instanceId: ProviderInstanceId.make("working-account"),
  driver: "claudeAgent",
  enabled: true,
  models: [{ slug: "model-c", name: "C", capabilities: null }],
} as unknown as ServerProvider;
function run<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  commands: OrchestrationCommand[],
  overrides: {
    foreign?: boolean;
    disabled?: boolean;
    newThread?: boolean;
    admin?: boolean;
    dangling?: boolean;
  } = {},
) {
  return effect.pipe(
    // Only "company" is on the caller's Board besides its own project.
    Effect.provideService(ProjectBoardService, {
      roster: (_scope: unknown, use: (store: unknown, principal: unknown) => unknown) =>
        Effect.try({
          try: () =>
            use(null, {
              nativeThreadId: threadId,
              projectId,
              attachedProjectIds: new Set([projectId, "company"]),
              rosterAdministrators: overrides.admin ? [threadId] : [],
            }),
          catch: mapStoreFailure,
        }),
      admins: () =>
        Effect.succeed({ administrators: overrides.admin ? [threadId] : ["someone-else"] }),
    } as unknown as ProjectBoardService["Service"]),
    Effect.provideService(ProjectionSnapshotQuery, {
      getThreadShellById: () =>
        Effect.succeed(
          Option.some(
            overrides.foreign ? { ...target, projectId: ProjectId.make("foreign") } : target,
          ),
        ),
      getProjectShellById: () =>
        Effect.succeed(
          Option.some({
            allowedProviderInstanceIds: overrides.disabled
              ? []
              : [selection.instanceId, other.instanceId],
          }),
        ),
    } as unknown as ProjectionSnapshotQuery["Service"]),
    Effect.provideService(ProviderRegistry, {
      getProviders: Effect.succeed([
        ...(overrides.dangling
          ? []
          : [{ ...provider, requiresNewThreadForModelChange: overrides.newThread ?? false }]),
        other,
      ]),
    } as unknown as ProviderRegistry["Service"]),
    Effect.provideService(OrchestrationEngineService, {
      readEvents: () => Stream.fromIterable([{sequence:12,type:"thread.runtime-mode-set",payload:{threadId,runtimeMode:"full-access"}}]),
      dispatch: (c: OrchestrationCommand) => {
        commands.push(c);
        return Effect.succeed({ sequence: 12 });
      },
    } as unknown as OrchestrationEngineService["Service"]),
  );
}
it.effect("discovers live models and updates only next-turn metadata with a stable key", () =>
  Effect.gen(function* () {
    const commands: OrchestrationCommand[] = [];
    const catalog = yield* run(threadModel(scope, { command: "thread.model.get" }), commands);
    expect(catalog).toMatchObject({
      modelSelection: selection,
      models: [{ model: "model-a" }, { model: "model-b" }],
    });
    const request = {
      command: "thread.model.set" as const,
      key: "same-request",
      expectedModelSelection: selection,
      model: "model-a",
      options: [{ id: "effort", value: "high" }],
    };
    const result = yield* run(threadModel(scope, request), commands);
    yield* run(threadModel(scope, request), commands);
    expect(result).toMatchObject({
      appliesTo: "next-turn",
      modelSelection: { instanceId: selection.instanceId, options: request.options },
    });
    expect(commands[0]).toEqual(commands[1]);
    expect(commands[0]).toMatchObject({
      type: "thread.meta.update",
      modelChangeGuard: { sourceThreadId: threadId, expectedModelSelection: selection },
    });
  }),
);
it.effect("only administrators set an active app thread's runtime for its next turn", () =>
  Effect.gen(function* () {
    const commands: OrchestrationCommand[] = [];
    const request = {command:"thread.runtime.set" as const,threadId,key:"mode-test",runtimeMode:"full-access" as const};
    const denied = yield* run(threadRuntime(scope, request), commands).pipe(Effect.result);
    expect(denied._tag).toBe("Failure");
    if (denied._tag === "Failure") expect(denied.failure.code).toBe("permission_denied");
    expect(commands).toHaveLength(0);
    const result = yield* run(threadRuntime(scope, request), commands, {admin:true});
    yield* run(threadRuntime(scope, request), commands, {admin:true});
    expect(result).toEqual({threadId,runtimeMode:"full-access",sequence:12});
    expect(commands[0]).toMatchObject({type:"thread.runtime-mode.set",threadId,runtimeMode:"full-access"});
    expect(commands[0]?.commandId).toBe(commands[1]?.commandId);
    expect(commands.every(command => command.type === "thread.runtime-mode.set")).toBe(true);
  }),
);
it.effect(
  "rejects unavailable models/options, account policy and foreign threads without dispatch",
  () =>
    Effect.gen(function* () {
      const commands: OrchestrationCommand[] = [];
      const request = {
        command: "thread.model.set" as const,
        key: "x",
        expectedModelSelection: selection,
        model: "model-a",
      };
      for (const [input, config] of [
        [{ ...request, model: "invented" }, {}],
        [{ ...request, model: "model-b" }, {}],
        [{ ...request, options: [{ id: "effort", value: "invented" }] }, {}],
        [request, { disabled: true }],
        [request, { foreign: true }],
        [{ ...request, model: "model-b", options: [] }, { newThread: true }],
      ] as const) {
        const result = yield* run(threadModel(scope, input), commands, config).pipe(Effect.result);
        expect(result._tag).toBe("Failure");
      }
      expect(commands).toHaveLength(0);
    }),
);
it.effect("lets roster admins move a foreign thread off a missing account", () =>
  Effect.gen(function* () {
    const commands: OrchestrationCommand[] = [];
    const config = { foreign: true, dangling: true, admin: true };
    const catalog = yield* run(
      threadModel(scope, { command: "thread.model.get", instanceId: other.instanceId }),
      commands,
      config,
    );
    expect(catalog).toMatchObject({
      currentAccountUsable: false,
      accounts: [{ instanceId: other.instanceId }],
      models: [{ model: "model-c" }],
    });
    const request = {
      command: "thread.model.set" as const,
      key: "switch",
      instanceId: other.instanceId,
      expectedModelSelection: selection,
      model: "model-c",
      options: [],
    };
    const result = yield* run(threadModel(scope, request), commands, config);
    expect(result).toMatchObject({
      modelSelection: { instanceId: other.instanceId, model: "model-c" },
    });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toHaveProperty("modelChangeGuard", {
      sourceThreadId: threadId,
      expectedModelSelection: selection,
    });
    for (const [input, extra] of [
      [request, { admin: false }],
      [{ ...request, expectedModelSelection: { ...selection, model: "model-b" } }, {}],
      [{ ...request, instanceId: ProviderInstanceId.make("missing") }, {}],
      [{ ...request, model: "model-a" }, {}],
    ] as const) {
      const failed = yield* run(threadModel(scope, input), commands, {
        ...config,
        ...extra,
      }).pipe(Effect.result);
      expect(failed._tag).toBe("Failure");
    }
    expect(commands).toHaveLength(1);
  }),
);
