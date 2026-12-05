// @effect-diagnostics nodeBuiltinImport:off - cleanup uses Node's retrying rm, which the FileSystem service does not expose.
// @effect-diagnostics globalTimers:off - real process exit polling must not depend on TestClock.
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { describe, vi } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import { ClaudeSettings } from "@t3tools/contracts";
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { makeLocalFileTracer, makeTraceSink } from "@t3tools/shared/observability";
import { makeLocalTracePolicy } from "../../observability/localTracePolicy.ts";
import { mayRunBrowserFixture } from "../../agentBrowser/browserFixtureGuard.ts";

import {
  buildClaudeCapabilitiesProbeQueryOptions,
  CLAUDE_CAPABILITIES_PROBE_SETTING_SOURCES,
  probeClaudeCapabilities,
} from "./ClaudeProvider.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

it("isolates Claude capability probes without dropping workspace setting sources", () => {
  const abortController = new AbortController();
  const options = buildClaudeCapabilitiesProbeQueryOptions({
    executablePath: "/usr/bin/claude",
    abortController,
    environment: {
      HOME: "/home/user",
      ENABLE_CLAUDEAI_MCP_SERVERS: "true",
      FORCE_CODE_TERMINAL: "1",
    },
    cwd: "/workspace/project",
  });

  assert.deepEqual(options.mcpServers, {});
  assert.equal(options.strictMcpConfig, true);
  assert.equal(options.cwd, "/workspace/project");
  assert.deepEqual(options.settingSources, [...CLAUDE_CAPABILITIES_PROBE_SETTING_SOURCES]);
  assert.deepEqual(options.settings, { disableAllHooks: true });
  assert.deepEqual(options.allowedTools, []);
  assert.equal(options.persistSession, false);
  assert.equal(options.pathToClaudeCodeExecutable, "/usr/bin/claude");
  assert.equal(options.abortController, abortController);
  assert.equal(options.env?.HOME, "/home/user");
  assert.equal(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
  assert.equal(options.env?.FORCE_CODE_TERMINAL, undefined);
  assert.equal(options.env?.CLAUDE_CODE_AUTO_CONNECT_IDE, "0");
  assert.equal(options.env?.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL, "1");
});

// This fixture launches a long-lived fake CLI; keep it off the Mac even if
// opted in. The remaining SDK-mocked tests run normally on every platform.
describe.skipIf(!mayRunBrowserFixture(process.platform, process.env.T3_BOAT_CLAUDE_PROBE_TESTS))("real SDK probe fixture", () => {
it.layer(NodeServices.layer)("Claude capability probe SDK boundary", (it) => {
  it.effect("serializes strict no-MCP options and still resolves account capabilities", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-probe-sdk-" });
      const executablePath = path.join(tempDir, "fake-claude.mjs");
      const invocationPath = path.join(tempDir, "invocation.json");
      const pidPath = path.join(tempDir, "child.pid");
      // The probe aborts the SDK without awaiting the child's exit, and on
      // Windows a directory that is still some process's cwd cannot be
      // removed. Keep the workspace outside the scoped directory and let it
      // go with a retrying removal once the child has gone.
      const workspaceCwd = yield* fs.makeTempDirectory({ prefix: "t3-claude-probe-cwd-" });
      // Node's own retry rather than an Effect schedule: it.effect runs on a
      // TestClock, so a scheduled retry would wait for time nobody advances.
      // If the child still holds the directory after that, an empty temp
      // directory is left behind rather than failing the test for it.
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          NodeFSP.rm(workspaceCwd, {
            recursive: true,
            force: true,
            maxRetries: 20,
            retryDelay: 250,
          }).catch(() => undefined),
        ),
      );
      // This fake CLI deliberately outlives SDK abort. Kill only the PID it
      // publishes itself, and wait for exit before deleting its cwd.
      yield* Effect.addFinalizer(() => Effect.promise(async () => {
        let pid: number;
        try { pid = Number(await NodeFSP.readFile(pidPath, "utf8")); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
          throw error;
        }
        if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("Invalid fixture child PID");
        try { process.kill(pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
        for (let attempt = 0; attempt < 100; attempt++) {
          try { process.kill(pid, 0); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return; throw error; }
          await new Promise<void>((resolve) => setTimeout(resolve, 20));
        }
        throw new Error("Fixture child did not exit");
      }));

      yield* fs.writeFileString(
        executablePath,
        [
          "#!/usr/bin/env node",
          'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
          'import { createInterface } from "node:readline";',
          'writeFileSync(process.env.T3_PROBE_PID_PATH, String(process.pid));',
          'if (process.env.T3_PROBE_AUDIT_PATH) writeFileSync(process.env.T3_PROBE_AUDIT_PATH, String(process.pid));',
          'process.on("SIGTERM", () => {});',
          "const args = process.argv.slice(2);",
          'const mcpConfigIndex = args.indexOf("--mcp-config");',
          "const rawMcpConfig = mcpConfigIndex >= 0 ? args[mcpConfigIndex + 1] : undefined;",
          "let mcpConfig;",
          "if (rawMcpConfig) {",
          '  const contents = existsSync(rawMcpConfig) ? readFileSync(rawMcpConfig, "utf8") : rawMcpConfig;',
          "  try { mcpConfig = JSON.parse(contents); } catch { mcpConfig = contents; }",
          "}",
          "writeFileSync(process.env.T3_PROBE_INVOCATION_PATH, JSON.stringify({",
          "  args,",
          "  cwd: process.cwd(),",
          "  connectorEnv: process.env.ENABLE_CLAUDEAI_MCP_SERVERS,",
          "  mcpConfig,",
          "}));",
          "const lines = createInterface({ input: process.stdin });",
          'lines.on("line", (line) => {',
          "  const message = JSON.parse(line);",
          '  if (message.type !== "control_request") return;',
          "  const reply = (response) => process.stdout.write(JSON.stringify({",
          '    type: "control_response",',
          '    response: { subtype: "success", request_id: message.request_id, response },',
          '  }) + "\\n");',
          '  if (message.request?.subtype === "initialize") {',
          "    reply({",
          '      commands: [{ name: "review", description: "Review changes", argumentHint: "[path]" }],',
          "      agents: [],",
          '      output_style: "default",',
          '      available_output_styles: ["default"],',
          "      models: [],",
          '      account: { email: "dev@example.com", subscriptionType: "pro", tokenSource: "oauth" },',
          "    });",
          "  }",
          "  // The probe follows initialize with get_usage on the same process.",
          '  if (message.request?.subtype === "get_usage") {',
          "    reply({",
          "      session: {},",
          '      subscription_type: "pro",',
          "      rate_limits_available: true,",
          '      rate_limits: { five_hour: { utilization: 12, resets_at: "2026-07-18T14:39:00Z" } },',
          "      behaviors: null,",
          "    });",
          "  }",
          "});",
          "setInterval(() => {}, 1_000);",
          "",
        ].join("\n"),
      );
      yield* fs.chmod(executablePath, 0o755);

      const capabilities = yield* probeClaudeCapabilities(
        decodeClaudeSettings({ binaryPath: executablePath }),
        {
          ...process.env,
          T3_PROBE_INVOCATION_PATH: invocationPath,
          T3_PROBE_PID_PATH: pidPath,
          ENABLE_CLAUDEAI_MCP_SERVERS: "true",
        },
        workspaceCwd,
      );

      assert.deepEqual(capabilities, {
        email: "dev@example.com",
        subscriptionType: "pro",
        tokenSource: "oauth",
        apiProvider: undefined,
        slashCommands: [
          {
            name: "review",
            description: "Review changes",
            input: { hint: "[path]" },
          },
        ],
        usage: {
          rate_limits_available: true,
          rate_limits: { five_hour: { utilization: 12, resets_at: "2026-07-18T14:39:00Z" } },
        },
      });

      // @effect-diagnostics-next-line preferSchemaOverJson:off
      const invocation = JSON.parse(yield* fs.readFileString(invocationPath)) as {
        readonly args: ReadonlyArray<string>;
        readonly cwd: string;
        readonly connectorEnv: string;
        readonly mcpConfig: unknown;
      };
      assert.equal(invocation.cwd, yield* fs.realPath(workspaceCwd));
      assert.equal(invocation.connectorEnv, "false");
      assert.equal(invocation.args.includes("--strict-mcp-config"), true);
      assert.equal(invocation.args.includes("--mcp-config"), false);
      assert.equal(invocation.mcpConfig, undefined);

      assert.equal(invocation.args.includes("--setting-sources=user,project,local"), true);

      const settingsFlagIndex = invocation.args.indexOf("--settings");
      assert.notEqual(settingsFlagIndex, -1);
      // @effect-diagnostics-next-line preferSchemaOverJson:off
      const flagSettings = JSON.parse(invocation.args[settingsFlagIndex + 1] ?? "{}") as {
        readonly disableAllHooks?: boolean;
      };
      assert.equal(flagSettings.disableAllHooks, true);
    }).pipe(Effect.scoped),
  );
});
});

it("restricts the real SDK probe fixture to explicitly opted-in Linux", () => {
  assert.isFalse(mayRunBrowserFixture("darwin", "1"));
  assert.isFalse(mayRunBrowserFixture("linux", undefined));
  assert.isTrue(mayRunBrowserFixture("linux", "1"));
});

function usageSpanRecorder() {
  const spans: Tracer.Span[] = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (time, exit) => {
        end(time, exit);
        if (span.name === "ClaudeProvider.readSubscriptionUsage") spans.push(span);
      };
      return span;
    },
  });
  return { tracer, spans };
}

function assertUsageSpan(spans: Tracer.Span[], outcome: string, instanceKind: string) {
  assert.lengthOf(spans, 1);
  const attributes = Object.fromEntries(spans[0]!.attributes);
  assert.deepEqual(Object.keys(attributes).sort(), ["durationMs", "instanceKind", "outcome"]);
  assert.equal(attributes.outcome, outcome);
  assert.equal(attributes.instanceKind, instanceKind);
  assert.isNumber(attributes.durationMs);
  assert.isAtLeast(attributes.durationMs as number, 0);
}

function capacityStageRecorder() {
  const messages: unknown[] = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (time, exit) => {
        end(time, exit);
        if (span.name === "claude.capacity.stage")
          messages.push(Object.fromEntries(span.attributes));
      };
      return span;
    },
  });
  return { messages, tracer };
}

it.effect("writes safe capacity stages to the production-policy trace sink on cancellation", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "capacity-trace-" });
    const tracePath = path.join(dir, "trace.ndjson");
    const sink = yield* makeTraceSink({
      filePath: tracePath,
      maxBytes: 1024 * 1024,
      maxFiles: 2,
      batchWindowMs: 10_000,
    });
    const tracer = yield* makeLocalFileTracer({
      filePath: tracePath,
      maxBytes: 1024 * 1024,
      maxFiles: 2,
      batchWindowMs: 10_000,
      sink,
      shouldExportSpan: makeLocalTracePolicy(false),
    });
    const started = yield* Deferred.make<void>();
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: async () => ({
            account: { email: "private@example.com" },
            commands: [],
          }),
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => {
            Deferred.doneUnsafe(started, Effect.void);
            return new Promise(() => {});
          },
        }) as unknown as ReturnType<typeof ClaudeSdk.query>,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const probe = yield* probeClaudeCapabilities(
      decodeClaudeSettings({ binaryPath: "claude" }),
    ).pipe(Effect.withTracer(tracer), Effect.forkChild);
    yield* Deferred.await(started);
    yield* Fiber.interrupt(probe);
    yield* sink.close();
    const text = yield* fs.readFileString(tracePath);
    const records = text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { name: string; attributes: Record<string, unknown> });
    const stages = records.filter((record) => record.name === "claude.capacity.stage");
    assert.deepEqual(
      stages.map(({ attributes }) => [attributes.stage, attributes.outcome]),
      [
        ["initialization", "start"],
        ["initialization", "ok"],
        ["usage", "start"],
        ["usage", "interrupted"],
      ],
    );
    for (const { attributes } of stages) {
      assert.deepEqual(Object.keys(attributes).sort(), ["outcome", "probeId", "stage"]);
      assert.isNumber(attributes.probeId);
    }
    // @effect-diagnostics-next-line preferSchemaOverJson:off
    assert.notInclude(JSON.stringify(stages), "private@example.com");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reports initialization failure without logging provider details", () => {
  const { messages, tracer } = capacityStageRecorder();
  return Effect.gen(function* () {
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: async () => {
            throw new Error("private-provider-detail");
          },
        }) as unknown as ReturnType<typeof ClaudeSdk.query>,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const result = yield* probeClaudeCapabilities(decodeClaudeSettings({ binaryPath: "claude" }));
    assert.isUndefined(result);
    // @effect-diagnostics-next-line preferSchemaOverJson:off
    const logs = JSON.stringify(messages);
    assert.include(logs, '"stage":"initialization","outcome":"start"');
    assert.include(logs, '"stage":"initialization"');
    assert.include(logs, "failed");
    assert.notInclude(logs, "private-provider-detail");
  }).pipe(Effect.scoped, Effect.withTracer(tracer), Effect.provide(NodeServices.layer));
});

it.effect("384 disables 1M context for the SDK capability probe", () =>
  Effect.gen(function* () {
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: async () => ({ commands: [] }),
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({}),
        }) as unknown as ReturnType<typeof ClaudeSdk.query>,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    yield* probeClaudeCapabilities(decodeClaudeSettings({ binaryPath: "claude" }), {
      CLAUDE_CODE_DISABLE_1M_CONTEXT: "0",
    });
    assert.equal(query.mock.calls[0]?.[0].options?.env?.CLAUDE_CODE_DISABLE_1M_CONTEXT, "1");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reports an initialization timeout and aborts the probe", () => {
  const { messages, tracer } = capacityStageRecorder();
  return Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    let signal: AbortSignal | undefined;
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
      signal = options?.abortController?.signal;
      Deferred.doneUnsafe(started, Effect.void);
      return { initializationResult: () => new Promise(() => {}) } as unknown as ReturnType<
        typeof ClaudeSdk.query
      >;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const probe = yield* probeClaudeCapabilities(
      decodeClaudeSettings({ binaryPath: "claude" }),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* TestClock.adjust("25 seconds");
    assert.isUndefined(yield* Fiber.join(probe));
    assert.isTrue(signal?.aborted);
    // @effect-diagnostics-next-line preferSchemaOverJson:off
    const logs = JSON.stringify(messages);
    assert.include(logs, '"stage":"initialization"');
    assert.include(logs, "timeout");
    assert.notInclude(logs, '"stage":"usage"');
  }).pipe(Effect.scoped, Effect.withTracer(tracer), Effect.provide(NodeServices.layer));
});

it.effect("reports cancellation while usage is pending without exposing provider data", () => {
  const { messages, tracer } = capacityStageRecorder();
  return Effect.gen(function* () {
    const usageStarted = yield* Deferred.make<void>();
    let signal: AbortSignal | undefined;
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
      signal = options?.abortController?.signal;
      return {
        initializationResult: async () => ({
          account: { email: "private@example.com" },
          commands: [],
        }),
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => {
          Deferred.doneUnsafe(usageStarted, Effect.void);
          return new Promise(() => {});
        },
      } as unknown as ReturnType<typeof ClaudeSdk.query>;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const probe = yield* probeClaudeCapabilities(
      decodeClaudeSettings({ binaryPath: "claude" }),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(usageStarted);
    yield* Fiber.interrupt(probe);
    assert.isTrue(signal?.aborted);
    // @effect-diagnostics-next-line preferSchemaOverJson:off
    const logs = JSON.stringify(messages);
    assert.include(logs, '"stage":"usage","outcome":"interrupted"');
    assert.notInclude(logs, "private@example.com");
  }).pipe(Effect.scoped, Effect.withTracer(tracer), Effect.provide(NodeServices.layer));
});

it.effect("preserves initialized capabilities when optional usage times out", () =>
  Effect.gen(function* () {
    const { tracer, spans } = usageSpanRecorder();
    const usageStarted = yield* Deferred.make<void>();
    let abortSignal: AbortSignal | undefined;
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
      abortSignal = options?.abortController?.signal;
      return {
        initializationResult: async () => ({
          account: { email: "dev@example.com", subscriptionType: "pro", tokenSource: "oauth" },
          commands: [{ name: "review", description: "Review changes", argumentHint: "[path]" }],
        }),
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => {
          Deferred.doneUnsafe(usageStarted, Effect.void);
          return new Promise(() => {});
        },
      } as ReturnType<typeof ClaudeSdk.query>;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const probe = yield* probeClaudeCapabilities(
      decodeClaudeSettings({ binaryPath: "claude" }),
    ).pipe(Effect.withTracer(tracer), Effect.forkChild);
    yield* Deferred.await(usageStarted);
    yield* TestClock.adjust("60 seconds");
    const capabilities = yield* Fiber.join(probe);
    assert.equal(capabilities?.email, "dev@example.com");
    assert.equal(capabilities?.subscriptionType, "pro");
    assert.equal(capabilities?.tokenSource, "oauth");
    assert.deepEqual(capabilities?.slashCommands, [
      { name: "review", description: "Review changes", input: { hint: "[path]" } },
    ]);
    assert.equal(capabilities?.usage, undefined);
    assert.match(capabilities?.usageFailure ?? "", /within 60 seconds/);
    assert.equal(abortSignal?.aborted, true);
    assertUsageSpan(spans, "timeout", "default");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps subscription usage that takes longer than the local CLI deadline", () =>
  Effect.gen(function* () {
    const { tracer, spans } = usageSpanRecorder();
    const usageStarted = yield* Deferred.make<void>();
    let finishUsage: (() => void) | undefined;
    let abortSignal: AbortSignal | undefined;
    const usage = { rate_limits_available: true, rate_limits: {} };
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
      abortSignal = options?.abortController?.signal;
      return {
        initializationResult: async () => ({
          account: { email: "dev@example.com", subscriptionType: "pro", tokenSource: "oauth" },
          commands: [],
        }),
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => {
          Deferred.doneUnsafe(usageStarted, Effect.void);
          return new Promise((resolve) => {
            finishUsage = () => resolve(usage);
          });
        },
      } as unknown as ReturnType<typeof ClaudeSdk.query>;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const probe = yield* probeClaudeCapabilities(
      decodeClaudeSettings({ binaryPath: "claude" }),
    ).pipe(Effect.withTracer(tracer), Effect.forkChild);
    yield* Deferred.await(usageStarted);
    yield* TestClock.adjust("40 seconds");
    assert.equal(abortSignal?.aborted, false);
    finishUsage!();
    const capabilities = yield* Fiber.join(probe);
    assert.deepEqual(capabilities?.usage, usage);
    assert.equal(capabilities?.usageFailure, undefined);
    assertUsageSpan(spans, "ok", "default");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("traces a failed subscription read without exposing the configured account", () =>
  Effect.gen(function* () {
    const { tracer, spans } = usageSpanRecorder();
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: async () => ({
            account: { email: "private@example.com", subscriptionType: "pro" },
            commands: [],
          }),
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
            throw new Error("private provider detail");
          },
        }) as unknown as ReturnType<typeof ClaudeSdk.query>,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const capabilities = yield* probeClaudeCapabilities(
      decodeClaudeSettings({ binaryPath: "claude" }),
      undefined,
      undefined,
      "configured-private-account",
    ).pipe(Effect.withTracer(tracer));
    assert.equal(capabilities?.usage, undefined);
    assert.match(capabilities?.usageFailure ?? "", /could not read/);
    assertUsageSpan(spans, "failed", "configured");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
