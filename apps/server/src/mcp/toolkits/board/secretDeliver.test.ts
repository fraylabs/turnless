// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off - the fixture verifies the MCP-to-SQLite path and scans the disk.
import {
  makeLocalFileTracer,
  makeTraceSink,
  type TraceRecord,
} from "@t3tools/shared/observability";
import { codexSecretShellRestriction } from "../../../provider/Layers/CodexSessionRuntime.ts";
import { makeLocalTracePolicy } from "../../../observability/localTracePolicy.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

vi.mock("../../../coordination/BoatAvailability.ts", async (original) => ({
  ...(await original<typeof import("../../../coordination/BoatAvailability.ts")>()),
  boatAvailability: async () => ({ available: false, reason: "Off in this fixture." }),
}));
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationShellSnapshot,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { McpSchema, McpServer } from "effect/unstable/ai";

import { ServerConfig } from "../../../config.ts";
import {
  clearMcpProviderSession,
  setMcpProviderSession,
  secretShellRestriction,
  setSecretShellRestriction,
} from "../../McpProviderSession.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { make, ProjectBoardService } from "../../ProjectBoardService.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectBoardToolkitRegistrationLive } from "../../McpHttpServer.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { BoardStore, openExistingBoardStore } from "@turnless/board-engine";
import { installCoordinationSource } from "../../../../../../turnless/modules/coordination/source-schema.mjs";
import {
  installTaskSchema,
  setTaskProjectEnabled,
} from "../../../../../../turnless/modules/coordination/tasks.mjs";
import {
  closeDeliveredSecretTodo,
  readTask,
} from "../../../../../../turnless/modules/coordination/tasks.mjs";
import { installRosterSchema } from "../../../../../../turnless/modules/coordination/roster.mjs";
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
const seat = ThreadId.make("thread-seat");
const otherSeat = ThreadId.make("other-seat");

const thread: OrchestrationThreadShell = {
  id: seat,
  projectId: projectA,
  title: "Fixture Owner",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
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
const snapshot = {
  snapshotSequence: 1,
  projects: [],
  threads: [thread],
  updatedAt: now,
} satisfies OrchestrationShellSnapshot;

const invocation = (extra: Record<string, unknown> = {}) => ({
  environmentId: EnvironmentId.make("environment-board-test"),
  threadId: seat,
  providerSessionId: "provider-session-seat",
  providerInstanceId: ProviderInstanceId.make("codex"),
  capabilities: new Set<never>(),
  issuedAt: 1,
  ...extra,
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "secret-deliver-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const childRun = process.env.SECRET_DELIVERY_PROOF_CHILD === "1";
const VALUE = process.env.SECRET_DELIVERY_PROOF_MARKER ?? "";
const markerReceipt = (value: string) =>
  `184 fixture marker SHA-256: ${NodeCrypto.createHash("sha256").update(value).digest("hex")}`;

it.skipIf(childRun)("184 captures delivery stdout and stderr in a separate process", async () => {
  const value = VALUE || `fake-Z9${NodeCrypto.randomBytes(6).toString("hex")}!?`;
  const { error, stdout, stderr } = await new Promise<{
    error: Error | null;
    stdout: string;
    stderr: string;
  }>((resolve) => {
    NodeChildProcess.execFile(
      "pnpm",
      [
        "exec",
        "vp",
        "test",
        "run",
        "secretDeliver.test.ts",
        "--pool=threads",
        "-t",
        "184 child fixture",
      ],
      {
        cwd: NodePath.resolve(import.meta.dirname, "../../../.."),
        env: {
          ...process.env,
          SECRET_DELIVERY_PROOF_CHILD: "1",
          SECRET_DELIVERY_PROOF_MARKER: value,
        },
        timeout: 90_000,
      },
      (error, stdout, stderr) => resolve({ error, stdout, stderr }),
    );
  });
  // A boolean assertion keeps the fixture value out of assertion diffs.
  expect(stdout.includes(value), "delivery leaked to stdout (fd 1)").toBe(false);
  expect(stderr.includes(value), "delivery leaked to stderr (fd 2)").toBe(false);
  if (error) throw new Error(`Delivery fixture failed.\n${stdout}\n${stderr}`);
  expect(stdout).toContain(markerReceipt(value));
});
const textOf = (result: { readonly content: ReadonlyArray<unknown> }) =>
  result.content.map((part) => (part as { text?: string }).text ?? "").join("");

function fixture() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "secret-deliver-board-")),
  );
  NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "synthetic\n", { mode: 0o600 });
  const database = NodePath.join(root, "board.sqlite");
  const db = new BoardStore({ path: database });
  installRosterSchema(db);
  db.db
    .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
    .run(thread.projectId, thread.id);
  db.close();
  // As in the app, the project's task lifecycle is on: the Inbox To-do needs it.
  const store = openExistingBoardStore({ path: database, readOnly: false });
  installCoordinationSource(store);
  installTaskSchema(store);
  setTaskProjectEnabled(store, projectA, true);
  store.close();
  NodeFS.writeFileSync(
    NodePath.join(root, "board-view.json"),
    JSON.stringify({
      version: "turnless.board-view.v2",
      projects: [{ projectId: projectA, title: "A", database }],
    }),
    { mode: 0o600 },
  );
  // The made-up value lives outside the Board root and the secrets dir; the seat only names `cat`.
  const source = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "secret-source-")),
  );
  NodeFS.writeFileSync(NodePath.join(source, "value.txt"), `${VALUE}\n`);
  const secretsDir = NodePath.join(root, "state", "secrets");
  return { root, database, source, secretsDir };
}

const filesUnder = (dir: string): string[] =>
  NodeFS.readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((entry) => NodePath.join(dir, entry))
    .filter((full) => NodeFS.statSync(full).isFile());

it.layer(NodeServices.layer)("57 secret.deliver and secret.shape", (it) => {
  it.effect.skipIf(!childRun)(
    "184 child fixture refuses limited and Claude seats and keeps verified delivery out of recorded surfaces",
    () =>
      Effect.gen(function* () {
        expect(VALUE.length, "the parent-provided fixture marker reached the delivery test").toBe(
          21,
        );
        const f = fixture();
        try {
          const query = {
            getArchivedShellSnapshot: () => Effect.succeed({ ...snapshot, threads: [] }),
            getShellSnapshot: () => Effect.succeed(snapshot),
            getThreadDetailSnapshot: () => Effect.succeed(Option.none()),
          } as unknown as ProjectionSnapshotQuery["Service"];
          const settings = {
            getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          } as unknown as ServerSettings.ServerSettingsService["Service"];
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
          const traceFile = NodePath.join(f.root, "trace.ndjson");
          const traceOptions = {
            filePath: traceFile,
            maxBytes: 1_000_000,
            maxFiles: 2,
            batchWindowMs: 10_000,
          };
          const sink = yield* makeTraceSink(traceOptions);
          const tracer = yield* makeLocalFileTracer({
            ...traceOptions,
            sink,
            shouldExportSpan: makeLocalTracePolicy(false),
          });
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* McpServer.McpServer;
              const call = (
                request: Record<string, unknown>,
                extra: Record<string, unknown> = {},
              ) =>
                server.callTool({ name: "turnless", arguments: { request } }).pipe(
                  Effect.provideService(
                    McpInvocationContext.McpInvocationContext,
                    invocation(extra),
                  ),
                  Effect.provideService(McpSchema.McpServerClient, client),
                  Effect.provideService(ServerConfig, {
                    secretsDir: f.secretsDir,
                  } as unknown as ServerConfig["Service"]),
                );
              const session = {
                ...invocation(),
                endpoint: "http://localhost",
                authorizationHeader: "fixture",
              };
              const marker = NodePath.join(f.source, "ran");
              const claude = {
                ...session,
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                providerSessionId: "provider-session-claude",
              };
              setMcpProviderSession(claude);
              for (const request of [
                { command: "secret.deliver", label: "Fixture", key: "claude" },
                { command: "secret.shape" },
              ]) {
                const refused = yield* call(
                  { ...request, run: `touch ${marker}` },
                  {
                    providerInstanceId: claude.providerInstanceId,
                    providerSessionId: claude.providerSessionId,
                  },
                );
                expect(JSON.parse(textOf(refused))).toMatchObject({
                  error: "runtime_restricted",
                  reason:
                    "This seat’s sandbox state cannot be verified. Secret hand-over is refused.",
                });
                expect(NodeFS.existsSync(marker)).toBe(false);
              }
              setMcpProviderSession(session);
              setSecretShellRestriction(
                session,
                codexSecretShellRestriction("approval-required", undefined, "readOnly"),
              );
              const restricted = yield* call({
                command: "secret.deliver",
                run: `touch ${marker}`,
                label: "Fixture",
                key: "restricted",
              });
              expect(JSON.parse(textOf(restricted))).toMatchObject({
                error: "runtime_restricted",
                reason: "The Codex session is read-only.",
              });
              expect(NodeFS.existsSync(marker)).toBe(false);
              const restrictedShape = yield* call({
                command: "secret.shape",
                run: `touch ${marker}`,
              });
              expect(JSON.parse(textOf(restrictedShape))).toMatchObject({
                error: "runtime_restricted",
              });
              expect(NodeFS.existsSync(marker)).toBe(false);
              setSecretShellRestriction(
                session,
                codexSecretShellRestriction("full-access", [f.root], "workspaceWrite"),
              );
              for (const request of [
                { command: "secret.shape" },
                { command: "secret.deliver", label: "Fixture", key: "bounded" },
              ]) {
                const bounded = yield* call({ ...request, run: `touch ${marker}` });
                expect(JSON.parse(textOf(bounded))).toMatchObject({
                  error: "runtime_restricted",
                  reason: "The Codex session has a write boundary.",
                });
              }
              for (const mode of ["auto", "auto-accept-edits"] as const) {
                setSecretShellRestriction(
                  session,
                  codexSecretShellRestriction(mode, undefined, "workspaceWrite"),
                );
                const workspaceWrite = yield* call({
                  command: "secret.deliver",
                  run: `touch ${marker}`,
                  label: "Fixture",
                  key: mode,
                });
                expect(JSON.parse(textOf(workspaceWrite))).toMatchObject({
                  error: "runtime_restricted",
                  reason: "The Codex session uses workspace-write.",
                });
              }
              const replacement = { ...session, providerSessionId: "provider-session-replacement" };
              setMcpProviderSession(replacement);
              // An attestation for another thread cannot restore the replaced session.
              const other = { ...session, threadId: otherSeat };
              setMcpProviderSession(other);
              setSecretShellRestriction(other, null);
              for (const providerSessionId of [
                session.providerSessionId,
                replacement.providerSessionId,
              ]) {
                const stale = yield* call(
                  {
                    command: "secret.deliver",
                    run: `touch ${marker}`,
                    label: "Fixture",
                    key: "stale",
                  },
                  { providerSessionId },
                );
                expect(JSON.parse(textOf(stale))).toMatchObject({
                  error: "runtime_restricted",
                  reason:
                    "This seat’s sandbox state cannot be verified. Secret hand-over is refused.",
                });
              }
              // A late callback from the replaced session cannot change the other thread's proof.
              setSecretShellRestriction(other, "The Codex session is read-only.");
              setSecretShellRestriction(session, null);
              expect(secretShellRestriction(otherSeat, other.providerSessionId)).toBe(
                "The Codex session is read-only.",
              );
              expect(NodeFS.existsSync(marker)).toBe(false);
              clearMcpProviderSession(otherSeat);
              setMcpProviderSession(session);
              setSecretShellRestriction(
                session,
                codexSecretShellRestriction("full-access", undefined, "dangerFullAccess"),
              );
              const cat = `printf '%s' "$(cat ${NodePath.join(f.source, "value.txt")})"`;
              const deliverRunMarker = "trace-fixture-deliver-run";
              const shapeRunMarker = "trace-fixture-shape-run";
              const refusedRunMarker = "trace-fixture-refused-run";
              const refusedLabel = "Trace fixture refused label";
              const label = "Fixture test key";
              const results: unknown[] = [];
              const recordedDelivery = {
                command: "secret.deliver",
                run: `printf '%s' '${deliverRunMarker}' >/dev/null; ${cat}`,
                label,
                key: "first",
              };

              // shape: classes and length, stores nothing
              const shape = yield* call({
                command: "secret.shape",
                run: `printf '%s' '${shapeRunMarker}' >/dev/null; ${cat}`,
              });
              results.push(shape);
              expect(shape.isError).toBe(false);
              expect(JSON.parse(textOf(shape))).toEqual({
                length: 21,
                shape: ["digits", "lower", "upper", "symbols"],
              });
              expect(NodeFS.existsSync(NodePath.join(f.secretsDir, "delivered"))).toBe(false);

              // S32: both output consumers refuse invalid UTF-8 before storing anything.
              const invalidText = "printf '\\377'";
              const binaryShape = yield* call({ command: "secret.shape", run: invalidText });
              const binaryDelivery = yield* call({
                command: "secret.deliver",
                run: invalidText,
                label: "Binary fixture",
                key: "binary",
              });
              const binaryRefusal = {
                error: "not_text",
                reason: "Command output must be UTF-8 text. Encode binary output as base64.",
              };
              expect(JSON.parse(textOf(binaryShape))).toMatchObject(binaryRefusal);
              expect(JSON.parse(textOf(binaryDelivery))).toMatchObject({
                ...binaryRefusal,
                delivered: false,
              });
              expect(NodeFS.readdirSync(NodePath.join(f.secretsDir, "delivered"))).toEqual([]);

              // deliver
              const delivered = yield* call(recordedDelivery);
              // The provider transcript records call arguments and text results.
              NodeFS.writeFileSync(
                NodePath.join(f.root, "fixture-transcript.jsonl"),
                JSON.stringify({ arguments: recordedDelivery, result: delivered }) + "\n",
              );
              results.push(delivered);
              expect(delivered.isError).toBe(false);
              expect(JSON.parse(textOf(delivered))).toEqual({
                delivered: true,
                length: 21,
                shape: ["digits", "lower", "upper", "symbols"],
                inbox: true,
              });

              const retry = yield* call({
                command: "secret.deliver",
                run: `touch ${marker}`,
                label: "Renamed",
                key: "first",
              });
              expect(JSON.parse(textOf(retry))).toEqual(JSON.parse(textOf(delivered)));
              expect(NodeFS.existsSync(marker)).toBe(false);

              // The owner's side: an Inbox To-do that names the label, and a store that holds the value
              const { DeliveredSecretStore } = yield* Effect.promise(
                () => import("../../../turnless/secretDelivery.ts"),
              );
              const store = new DeliveredSecretStore(f.secretsDir, "linux");
              const [item] = store.list();
              const todo = yield* call({ command: "task.get", id: `secret-${item!.id}` });
              results.push(todo);
              expect(todo.isError).toBe(false);
              expect(textOf(todo)).toContain("A secret is waiting: Fixture test key");
              expect(textOf(todo)).toContain("21 characters");

              // failures: one code, no echo
              const failures = [
                {
                  run: `printf '%s' '${"x".repeat(6)}'; cat ${NodePath.join(f.source, "value.txt")} >&2; exit 3`,
                  code: "command_failed",
                },
                { run: "true", code: "empty_output" },
                { run: "head -c 70000 /dev/zero | tr '\\0' a", code: "output_too_large" },
              ];
              for (const failure of failures) {
                const result = yield* call({
                  command: "secret.deliver",
                  run: failure.run,
                  label: "Nope",
                  key: failure.code,
                });
                results.push(result);
                expect(JSON.parse(textOf(result))).toEqual({
                  delivered: false,
                  error: failure.code,
                });
              }
              // a label that holds the value is refused and nothing more is stored
              const labelled = yield* call({
                command: "secret.deliver",
                run: "printf fixture-label-value",
                label: "key fixture-label-value",
                key: "bad-label",
              });
              results.push(labelled);
              expect(JSON.stringify(labelled.content)).toContain("label_contains_value");
              // an agent.run thread cannot deliver, and its command never runs
              const refused = yield* call(
                {
                  command: "secret.deliver",
                  run: `touch ${marker}; printf '%s' '${refusedRunMarker}'`,
                  label: refusedLabel,
                  key: "run",
                },
                { agentRunThreadId: ThreadId.make("agent-run-1") },
              );
              expect(refused.isError).toBe(true);
              const runShape = yield* call(
                { command: "secret.shape", run: `touch ${marker}` },
                { agentRunThreadId: ThreadId.make("agent-run-1") },
              );
              expect(runShape.isError).toBe(true);
              expect(NodeFS.existsSync(marker)).toBe(false);

              // The parent scans stdout and stderr. Check results and files in this process.
              for (const result of results)
                expect(JSON.stringify(result).includes(VALUE)).toBe(false);
              const base = NodePath.dirname(f.secretsDir);
              for (const file of [...filesUnder(f.root), ...filesUnder(base)]) {
                expect(NodeFS.readFileSync(file).includes(VALUE), file).toBe(false);
              }

              // and the one place it is readable is Alex's reveal; delete takes it away
              const items = store.list();
              expect(items).toHaveLength(1);
              expect(items[0]).toMatchObject({
                label: "Fixture test key",
                from: "Fixture Owner",
                length: 21,
              });
              expect(
                store.reveal(items[0]!.id) === VALUE,
                "Reveal returned the fixture value",
              ).toBe(true);
              expect(store.remove(items[0]!.id, "expired")).toBe(true);
              expect(store.list()).toEqual([]);
              const replay = yield* call(recordedDelivery);
              expect(JSON.parse(textOf(replay))).toEqual({
                delivered: true,
                length: 21,
                shape: ["digits", "lower", "upper", "symbols"],
                inbox: false,
              });
              const [closed] = store.closedNotices();
              expect(closed).toMatchObject({ projectId: projectA, reason: "expired" });
              const handle = openExistingBoardStore({ path: f.database, readOnly: false });
              try {
                closeDeliveredSecretTodo(handle, projectA, `secret-${items[0]!.id}`, "expired");
                const task = readTask(
                  handle,
                  { actor: seat, projectId: projectA },
                  `secret-${items[0]!.id}`,
                );
                expect(task).toMatchObject({ state: "done", result: "Cancelled: Secret expired" });
              } finally {
                handle.close();
              }

              const measured = { command: "secret.shape", run: "printf fixture" };
              const overlapping = yield* Effect.all(
                Array.from({ length: 5 }, () =>
                  call({ command: "secret.shape", run: "sleep 0.25; printf fixture" }),
                ),
                { concurrency: "unbounded" },
              );
              expect(
                overlapping.filter((response) => textOf(response).includes("rate_limited")),
              ).toHaveLength(1);
              for (let i = 0; i < 35; i++)
                expect(JSON.parse(textOf(yield* call(measured)))).toEqual({
                  length: 7,
                  shape: ["lower"],
                });
              expect(JSON.parse(textOf(yield* call(measured)))).toEqual({ error: "rate_limited" });
              expect(
                JSON.parse(
                  textOf(
                    yield* call({
                      command: "secret.deliver",
                      run: "printf fixture",
                      label: "Independent",
                      key: "independent",
                    }),
                  ),
                ),
              ).toMatchObject({ delivered: true });

              for (let i = 0; i < 28; i++) {
                const result = yield* call({
                  command: "secret.deliver",
                  run: "printf fixture",
                  label: "Quota",
                  key: `quota-${i}`,
                });
                expect(JSON.parse(textOf(result))).toMatchObject({ delivered: true });
              }
              const limited = yield* call({
                command: "secret.deliver",
                run: `touch ${marker}`,
                label: "Quota",
                key: "quota-over",
              });
              expect(JSON.parse(textOf(limited))).toEqual({
                delivered: false,
                error: "rate_limited",
              });
              expect(NodeFS.existsSync(marker)).toBe(false);

              // Fill the rest of the store directly so the per-seat quota cannot mask store_full.
              for (let i = store.list().length; i < 50; i++)
                store.add({
                  label: "Capacity fixture",
                  from: "Fixture",
                  value: Buffer.from("sample"),
                });
              const beforeFull = store.list().map(({ id }) => id);
              const full = yield* call({
                command: "secret.deliver",
                run: `touch ${marker}`,
                label: "Capacity fixture",
                key: "full",
              });
              expect(JSON.parse(textOf(full))).toEqual({ delivered: false, error: "store_full" });
              expect(store.list().map(({ id }) => id)).toEqual(beforeFull);
              expect(NodeFS.existsSync(marker)).toBe(false);

              yield* sink.close();
              const trace = NodeFS.readFileSync(traceFile, "utf8");
              for (const canary of [
                VALUE,
                deliverRunMarker,
                shapeRunMarker,
                refusedRunMarker,
                label,
                refusedLabel,
              ]) {
                expect(trace.includes(canary), "a fixture canary reached the trace").toBe(false);
              }
              const spans = trace
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line) as TraceRecord);
              const calls = spans.filter((span) => span.name === "mcp.tool.call");
              expect(
                calls.some(
                  ({ attributes }) =>
                    attributes["mcp.command"] === "task.get" &&
                    attributes["mcp.result.error"] === false,
                ),
              ).toBe(true);
              expect(
                calls.some(
                  ({ attributes }) =>
                    attributes["mcp.command"] === "secret.deliver" &&
                    attributes["mcp.result.error"] === true,
                ),
              ).toBe(true);
              expect(calls.some(({ attributes }) => Object.hasOwn(attributes, "parameters"))).toBe(
                false,
              );
              for (const [name, outcome] of [
                ["turnless.secret.deliver", "delivered"],
                ["turnless.secret.deliver", "runtime_restricted"],
                ["turnless.secret.shape", "measured"],
              ]) {
                expect(
                  spans.some((span) => span.name === name && span.attributes.outcome === outcome),
                ).toBe(true);
              }
            }).pipe(Effect.provide(layer), Effect.withTracer(tracer)),
          );
        } finally {
          clearMcpProviderSession(seat);
          clearMcpProviderSession(otherSeat);
          NodeFS.rmSync(f.root, { recursive: true });
          NodeFS.rmSync(f.source, { recursive: true });
        }
        process.stdout.write(`${markerReceipt(VALUE)}\n`);
      }),
  );
});
