import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { makeLocalFileTracer, makeTraceSink } from "@t3tools/shared/observability";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { makeLocalTracePolicy } from "../../observability/localTracePolicy.ts";
import { recordClaudeSessionStartup } from "./ClaudeSessionStartupRecord.ts";

it.effect("retains the startup outcome in the production-policy trace", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "session-startup-trace-" });
    const filePath = path.join(dir, "trace.ndjson");
    const sink = yield* makeTraceSink({ filePath, maxBytes: 100_000, maxFiles: 2, batchWindowMs: 10_000 });
    const tracer = yield* makeLocalFileTracer({ filePath, maxBytes: 100_000, maxFiles: 2, batchWindowMs: 10_000, sink, shouldExportSpan: makeLocalTracePolicy(false) });
    yield* recordClaudeSessionStartup({ repaired: 0, skipped: 0, idle: false, failed: false, reason: "orphan-under-root", attempts: 3, blocker: { pid: 40, commandClass: "node", pathClass: "under-project-root" } }).pipe(Effect.withTracer(tracer));
    yield* recordClaudeSessionStartup({ repaired: 1, skipped: 2, idle: true, failed: false, reason: "ready", attempts: 2 }).pipe(Effect.withTracer(tracer));
    yield* recordClaudeSessionStartup({ repaired: 0, skipped: 1, idle: false, failed: true, reason: "inventory-unstable", attempts: 0 }).pipe(Effect.withTracer(tracer));
    yield* recordClaudeSessionStartup({ repaired: 0, skipped: 0, idle: false, failed: false, reason: "workspace-unresolvable", attempts: 0 }).pipe(Effect.withTracer(tracer));
    yield* recordClaudeSessionStartup({ repaired: 0, skipped: 1, idle: true, failed: false, reason: "ready", attempts: 2, skipCounts: [{ stage: "resolve-link", code: "ENOENT", count: 1 }] }).pipe(Effect.withTracer(tracer));
    yield* sink.close();
    const text = yield* fs.readFileString(filePath);
    const records = text.trim().split("\n").map((line) => JSON.parse(line) as { name: string; attributes: Record<string, unknown> });
    const results = records.filter((entry) => entry.name === "claude.session-directory.startup");
    assert.deepEqual(results.map((entry) => entry.attributes), [
      { repaired: 0, skipped: 0, unsafeInventory: 1, failed: 0, reason: "orphan-under-root", attempts: 3, pid: 40, commandClass: "node", pathClass: "under-project-root" },
      { repaired: 1, skipped: 2, unsafeInventory: 0, failed: 0, reason: "ready", attempts: 2 },
      { repaired: 0, skipped: 1, unsafeInventory: 1, failed: 1, reason: "inventory-unstable", attempts: 0 },
      { repaired: 0, skipped: 0, unsafeInventory: 1, failed: 0, reason: "workspace-unresolvable", attempts: 0 },
      { repaired: 0, skipped: 1, unsafeInventory: 0, failed: 0, reason: "ready", attempts: 2, "skip.resolve-link.ENOENT": 1 },
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
