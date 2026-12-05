import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

vi.mock("../coordination/BoatAvailability.ts", async (original) => ({
  ...(await original<typeof import("../coordination/BoatAvailability.ts")>()),
  // A connected install publishes the most commands.
  boatAvailability: async () => ({ available: true, reason: "" }),
}));
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpServer } from "effect/unstable/ai";

import { ProjectBoardToolkitRegistrationLive } from "./McpHttpServer.ts";
import { ProjectBoardService } from "./ProjectBoardService.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { OrchestrationCommandReceiptRepository } from "../persistence/Services/OrchestrationCommandReceipts.ts";
import * as ServerSettings from "../serverSettings.ts";

const unused = <T>() => ({}) as T;

it.effect("the published turnless tool entry stays under 3,000 characters", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const tool = server.tools.find(({ tool }) => tool.name === "turnless")!.tool;
    // What a session reads each step from tools/list: name, description and input schema.
    const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
    const entry = yield* json({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    });
    const description = (tool.description ?? "").length;
    const schema = (yield* json(tool.inputSchema)).length;
    const line = `TURNLESS_TOOL_ENTRY_CHARS total=${entry.length} description=${description} inputSchema=${schema}`;
    yield* Effect.sync(() => process.stdout.write(`${line}\n`));
    expect(entry.length).toBeLessThan(3000);
  }).pipe(
    Effect.provide(
      ProjectBoardToolkitRegistrationLive.pipe(
        Layer.provideMerge(McpServer.McpServer.layer),
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(ProjectionSnapshotQuery, unused<ProjectionSnapshotQuery["Service"]>()),
            Layer.succeed(ProjectBoardService, unused<ProjectBoardService["Service"]>()),
            Layer.succeed(
              OrchestrationCommandReceiptRepository,
              unused<OrchestrationCommandReceiptRepository["Service"]>(),
            ),
            Layer.succeed(ProviderRegistry, unused<ProviderRegistry["Service"]>()),
            Layer.succeed(
              OrchestrationEngineService,
              unused<OrchestrationEngineService["Service"]>(),
            ),
            ServerSettings.layerTest(),
            NodeServices.layer,
          ),
        ),
      ),
    ),
  ),
);
