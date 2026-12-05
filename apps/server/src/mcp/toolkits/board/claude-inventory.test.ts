// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - isolated MCP fixture and SDK probe.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { Ajv } from "ajv";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpProtocol, McpServer } from "effect/unstable/ai";
import { HttpRouter, HttpServer } from "effect/unstable/http";
import { vi } from "vite-plus/test";
import { __testing as mcpTesting } from "../../McpHttpServer.ts";
import { ProjectBoardService } from "../../ProjectBoardService.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import { layerTest, ServerConfig } from "../../../config.ts";
import { TaskDelivery } from "../../../coordination/TaskDelivery.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { OrchestrationCommandReceiptRepository } from "../../../persistence/Services/OrchestrationCommandReceipts.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";

vi.mock("../../../coordination/BoatAvailability.ts", async (original) => ({
  ...(await original<typeof import("../../../coordination/BoatAvailability.ts")>()),
  boatAvailability: async () => ({
    available: false,
    reason: "Remote computing is off in this fixture.",
  }),
}));
const ajv = new Ajv({ strict: false });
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

it.layer(NodeServices.layer)("project Board MCP handlers", (it) => {
  it.effect(
    "registers the full MCP layer including Board and desktop tools for a bundled Mac",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* Effect.acquireRelease(
            Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "combined-mcp-"))),
            (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
          );
          const desktop = NodePath.join(root, "desktop");
          NodeFS.mkdirSync(desktop);
          NodeFS.writeFileSync(NodePath.join(desktop, "agent-desktop"), "", { mode: 0o755 });
          const config = yield* ServerConfig.pipe(
            Effect.provide(layerTest(root, root).pipe(Layer.provide(NodeServices.layer))),
            Effect.orDie,
          );
          const registration = mcpTesting.toolkitLive.pipe(
            Layer.provideMerge(modelDependencies),
            Layer.provideMerge(
              McpServer.layerHttp({
                name: "T3 Code",
                version: "0.0.397",
                path: "/mcp",
                protocols: [McpProtocol.v2025_06_18],
              }),
            ),
            Layer.provideMerge(
              PreviewAutomationBroker.layer.pipe(Layer.provide(NodeServices.layer)),
            ),
            Layer.provideMerge(Layer.succeed(HostProcessPlatform, "darwin")),
            Layer.provideMerge(
              Layer.succeed(ServerConfig, {
                ...config,
                agentDesktopDir: desktop,
                installIdentity: { bundleId: "com.example.test", dataRoot: root },
              }),
            ),
            Layer.provideMerge(
              Layer.succeed(ProjectionSnapshotQuery, {} as ProjectionSnapshotQuery["Service"]),
            ),
            Layer.provideMerge(
              Layer.succeed(ProjectBoardService, {} as ProjectBoardService["Service"]),
            ),
            Layer.provideMerge(Layer.succeed(TaskDelivery, {} as TaskDelivery["Service"])),
            Layer.provideMerge(
              Layer.succeed(ServerSettings.ServerSettingsService, {
                getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
              } as unknown as ServerSettings.ServerSettingsService["Service"]),
            ),
          );
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* McpServer.McpServer;
              const tools = server.tools.map(({ tool }) => tool);
              expect(tools.filter((tool) => tool.name === "turnless")).toHaveLength(1);
              expect(
                tools
                  .filter((tool) => tool.name.startsWith("desktop_"))
                  .map((tool) => tool.name)
                  .toSorted(),
              ).toEqual(["desktop_act", "desktop_apps", "desktop_read"]);
              // The five Boat sign-in and key-capture tools were retired on purpose (e828bfde).
              expect(
                tools
                  .map((tool) => tool.name)
                  .filter((name) =>
                    [
                      "computer_site_api_key_capture_arm",
                      "computer_site_api_key_capture",
                      "computer_site_password_promote",
                      "computer_stripe_pairing_start",
                      "computer_stripe_capture_test_key",
                    ].includes(name),
                  ),
              ).toEqual([]);
              // This fixture bundles no agent browser, so no browser_* tool is registered:
              // turnless 1 + desktop 3 + thread 1 + preview 15 + computer 22 = 42.
              expect(tools.filter((tool) => tool.name.startsWith("browser_"))).toEqual([]);
              expect(tools).toHaveLength(42);
              expect(tools.find((tool) => tool.name === "desktop_apps")?.inputSchema).toEqual({
                type: "object",
                properties: {},
                additionalProperties: false,
              });
              for (const tool of tools) {
                expect(tool.inputSchema, tool.name).toMatchObject({
                  type: "object",
                  properties: expect.any(Object),
                });
                expect(
                  ajv.validateSchema(tool.inputSchema),
                  `${tool.name}: ${ajv.errorsText()}`,
                ).toBe(true);
              }
              // The Boat check supplies the pinned CLI; ordinary tests still validate every schema.
              const claudeBin = process.env.QA_CLAUDE_BIN;
              if (!claudeBin) return;
              const httpServer = yield* HttpServer.HttpServer;
              const address = httpServer.address as HttpServer.TcpAddress;
              const url = `http://127.0.0.1:${address.port}/mcp`;
              const controller = new AbortController();
              async function* prompt(): AsyncGenerator<SDKUserMessage> {
                await new Promise<void>((resolve) =>
                  controller.signal.addEventListener("abort", () => resolve(), { once: true }),
                );
              }
              const q = yield* Effect.acquireRelease(
                Effect.sync(() =>
                  query({
                    prompt: prompt(),
                    options: {
                      pathToClaudeCodeExecutable: claudeBin,
                      abortController: controller,
                      env: {
                        HOME: root,
                        PATH: process.env.PATH,
                        ANTHROPIC_API_KEY: "sk-ant-dummy",
                        ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
                        T3_MCP_BEARER_TOKEN: "dummy",
                        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
                        DISABLE_AUTOUPDATER: "1",
                      },
                      settingSources: [],
                      mcpServers: {
                        "t3-code": {
                          type: "http",
                          url,
                          headers: { Authorization: "Bearer ${T3_MCP_BEARER_TOKEN}" },
                        },
                      },
                    },
                  }),
                ),
                (q) =>
                  Effect.sync(() => {
                    controller.abort();
                    q.close();
                  }),
              );
              const status = yield* Effect.tryPromise(async () => {
                for (let attempt = 0; attempt < 35; attempt++) {
                  const status = await q.mcpServerStatus();
                  if (status.some((s) => s.name === "t3-code" && s.status !== "pending"))
                    return status;
                  await new Promise((resolve) => setTimeout(resolve, 1000));
                }
                throw new Error("SDK MCP status remained pending for 35 attempts");
              });
              const serverStatus = status.find((item) => item.name === "t3-code");
              expect(serverStatus?.status).toBe("connected");
              expect(serverStatus?.tools?.map((tool) => tool.name)).toContain("turnless");
              expect(serverStatus?.tools?.map((tool) => tool.name).toSorted()).toEqual(
                tools.map((tool) => tool.name).toSorted(),
              );
            }),
          ).pipe(
            Effect.provide(
              HttpRouter.serve(registration, { disableListenLog: true, disableLogger: true }),
            ),
            Effect.provide(NodeHttpServer.layerTest),
          );
        }),
      ),
  );
});
