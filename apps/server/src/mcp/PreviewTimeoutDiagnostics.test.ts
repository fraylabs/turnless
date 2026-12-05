// Issue #14: the preview answer arrived after the broker's deadline and vanished,
// and the local trace could not name the MCP tool call that blocked the server.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { makeLocalFileTracer, makeTraceSink } from "@t3tools/shared/observability";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { McpSchema } from "effect/unstable/ai";
import { makeLocalTracePolicy } from "../observability/localTracePolicy.ts";
import { McpInvocationContext } from "./McpInvocationContext.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import { traceMcpToolCall } from "./StrictMcpInput.ts";

const scope = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
  providerSessionId: "provider-session-1",
  providerInstanceId: ProviderInstanceId.make("codex"),
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};

type Entry = { name: string; attributes: Record<string, unknown> };

/** Runs `body` under the production local trace policy and returns what the file kept. */
const keptSpans = <E, R>(body: Effect.Effect<unknown, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "issue14-trace-" });
    const filePath = path.join(dir, "trace.ndjson");
    const options = { filePath, maxBytes: 1_000_000, maxFiles: 2, batchWindowMs: 10_000 };
    const sink = yield* makeTraceSink(options);
    const tracer = yield* makeLocalFileTracer({
      ...options,
      sink,
      shouldExportSpan: makeLocalTracePolicy(false),
    });
    yield* body.pipe(Effect.withTracer(tracer));
    yield* sink.close();
    const text = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
    return text
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Entry);
  });

it.live("records a preview answer that lands after the broker gave up", () =>
  Effect.gen(function* () {
    const entries = yield* keptSpans(
      Effect.gen(function* () {
        const broker = yield* PreviewAutomationBroker.make;
        const events = yield* broker.connect({
          clientId: "client-1",
          environmentId: scope.environmentId,
        });
        // The host answers 150 ms after each request: past a 40 ms deadline.
        yield* Stream.runForEach(events, (event) =>
          event.type === "connected"
            ? Effect.void
            : broker
                .respond({
                  clientId: "client-1",
                  connectionId: event.connectionId,
                  requestId: event.request.requestId,
                  ok: true,
                  result: {},
                })
                .pipe(Effect.delay("150 millis")),
        ).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        const error = yield* broker
          .invoke<null>({ scope, operation: "status", input: {}, timeoutMs: 40 })
          .pipe(Effect.flip);
        assert.strictEqual(error._tag, "PreviewAutomationTimeoutError");
        yield* Effect.sleep("300 millis");
      }),
    );
    const late = entries.filter((entry) => entry.name === "preview.automation.late-answer");
    assert.strictEqual(late.length, 1);
    assert.strictEqual(late[0]!.attributes["preview.operation"], "status");
    assert.strictEqual(late[0]!.attributes["preview.ok"], true);
    const lateMs = Number(late[0]!.attributes["preview.late.ms"]);
    assert.isTrue(lateMs >= 50 && lateMs < 1_000, `late by ${lateMs} ms`);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("keeps one span per MCP tool call naming the tool, command, thread and size", () =>
  Effect.gen(function* () {
    const entries = yield* keptSpans(
      traceMcpToolCall(
        "turnless",
        { request: { command: "issue.list", body: "secret words" } },
        Effect.succeed(
          new McpSchema.CallToolResult({ content: [{ type: "text", text: "x".repeat(4_321) }] }),
        ),
      ).pipe(Effect.provideService(McpInvocationContext, scope)),
    );
    const calls = entries.filter((entry) => entry.name === "mcp.tool.call");
    assert.strictEqual(calls.length, 1);
    assert.deepInclude(calls[0]!.attributes, {
      "mcp.tool": "turnless",
      "mcp.command": "issue.list",
      "mcp.thread": "thread-1",
      "mcp.result.chars": 4_321,
      "mcp.result.error": false,
    });
    assert.notInclude(Object.values(calls[0]!.attributes).map(String).join(" "), "secret words");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("keeps any internal span that takes a second or more", () =>
  Effect.sync(() => {
    const policy = makeLocalTracePolicy(false);
    const span = { name: "BoardViewService.workUse", failed: false, hasEvents: false };
    assert.isFalse(policy({ ...span, durationMs: 999 }));
    assert.isTrue(policy({ ...span, durationMs: 1_000 }));
    assert.isTrue(policy({ ...span, durationMs: 8_400 }));
  }),
);

it.effect("waits 45 s for the host by default, not 15 s (stopgap)", () =>
  Effect.gen(function* () {
    const broker = yield* PreviewAutomationBroker.make;
    // A connected host that never answers.
    yield* Stream.runDrain(
      yield* broker.connect({ clientId: "client-1", environmentId: scope.environmentId }),
    ).pipe(Effect.forkScoped);
    yield* Effect.yieldNow;
    const call = yield* broker
      .invoke<null>({ scope, operation: "status", input: {} })
      .pipe(Effect.flip, Effect.forkScoped);
    yield* TestClock.adjust("20 seconds");
    assert.isUndefined(call.pollUnsafe(), "still waiting after 20 s");
    yield* TestClock.adjust("26 seconds");
    const error = yield* Fiber.join(call);
    assert.strictEqual(error._tag, "PreviewAutomationTimeoutError");
    assert.strictEqual((error as { timeoutMs?: number }).timeoutMs, 45_000);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
