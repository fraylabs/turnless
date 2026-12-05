// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - the fixture verifies the authenticated MCP-to-SQLite path.
// @effect-diagnostics preferSchemaOverJson:off - the fixture reads stored payloads back as opaque JSON.
// @effect-diagnostics globalConsole:off - the fixture spies on the console to prove nothing is logged.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationEvent,
  type OrchestrationShellSnapshot,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { BoardStore } from "@turnless/board-engine";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { McpSchema, McpServer } from "effect/unstable/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ProjectBoardServiceModule from "../../ProjectBoardService.ts";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { createEmptyReadModel, projectEvent } from "../../../orchestration/projector.ts";
import { OrchestrationEventStore } from "../../../persistence/Services/OrchestrationEventStore.ts";
import { OrchestrationEventStoreLive } from "../../../persistence/Layers/OrchestrationEventStore.ts";
import { ProjectionThreadActivityRepositoryLive } from "../../../persistence/Layers/ProjectionThreadActivities.ts";
import { ProjectionThreadActivityRepository } from "../../../persistence/Services/ProjectionThreadActivities.ts";
import { SqlitePersistenceMemory } from "../../../persistence/Layers/Sqlite.ts";
import { OrchestrationCommandReceiptRepository } from "../../../persistence/Services/OrchestrationCommandReceipts.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { claudeProjectKey } from "../../../provider/Drivers/ClaudeShadowHome.ts";
import { ProjectBoardToolkitRegistrationLive } from "../../McpHttpServer.ts";
import { installRosterSchema } from "../../../../../../turnless/modules/coordination/roster.mjs";

const now = "2026-11-12T01:40:00.000Z";
const projectId = ProjectId.make("project-purge");
const admin = ThreadId.make("thread-admin");
const seat = ThreadId.make("thread-seat");
const stranger = ThreadId.make("thread-stranger");
const SECRET = "synthetic-screenshot-bytes";
const IMAGE = { type: "image", source: { type: "base64", data: SECRET } };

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

const shell = (id: ThreadId): OrchestrationThreadShell => ({
  id,
  projectId,
  title: String(id),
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
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "image-purge-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const invocation = (threadId: ThreadId) => ({
  environmentId: EnvironmentId.make("environment-image-purge"),
  threadId,
  providerSessionId: `provider-session-${threadId}`,
  providerInstanceId: ProviderInstanceId.make("codex"),
  capabilities: new Set<never>(),
  issuedAt: 1,
});

let counter = 0;
const wrap = (
  type: string,
  aggregateId: string,
  body: unknown,
): Omit<OrchestrationEvent, "sequence"> =>
  ({
    eventId: EventId.make(`evt-${++counter}`),
    type,
    aggregateKind: "thread",
    aggregateId: ThreadId.make(aggregateId),
    occurredAt: now,
    commandId: CommandId.make(`cmd-${counter}`),
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: body,
  }) as unknown as Omit<OrchestrationEvent, "sequence">;

const activityBody = (
  threadId: string,
  id: string,
  toolCallId: string,
  content: unknown[],
  createdAt: string,
) => {
  const activity = {
    id: EventId.make(id),
    tone: "tool",
    kind: "tool.completed",
    summary: "browser_screenshot",
    payload: { itemType: "mcp_tool_call", toolCallId, status: "completed", data: { content } },
    turnId: null,
    createdAt,
  };
  return { threadId, activity };
};

function fixture() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "image-purge-")),
  );
  NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "synthetic\n", { mode: 0o600 });
  const database = NodePath.join(root, "board.sqlite");
  const db = new BoardStore({ path: database });
  installRosterSchema(db);
  for (const id of [admin, seat, stranger])
    db.db
      .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
      .run(projectId, id);
  db.close();
  NodeFS.writeFileSync(
    NodePath.join(root, "board-view.json"),
    JSON.stringify({
      version: "turnless.board-view.v2",
      projects: [{ projectId, title: "P", database }],
    }),
    { mode: 0o600 },
  );
  return root;
}

const persistence = Layer.mergeAll(
  OrchestrationEventStoreLive,
  ProjectionThreadActivityRepositoryLive,
).pipe(Layer.provideMerge(SqlitePersistenceMemory));

it.layer(NodeServices.layer)("thread.images.purge through the Board tool", (it) => {
  it.effect(
    "32-F/89-E admin purge removes the image from event store and projection, and the transcript follows after the purge: writers refused, non-admin refused, folders listed",
    () =>
      Effect.gen(function* () {
        const root = fixture();
        const transcripts = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "image-purge-claude-"),
        );
        try {
          const workspace = NodePath.join(root, "workspace");
          NodeFS.mkdirSync(workspace);
          const projectDir = NodePath.join(transcripts, "projects", claudeProjectKey(workspace));
          NodeFS.mkdirSync(projectDir, { recursive: true });
          const absentHome = NodePath.join(root, "absent-config");
          const transcript = (id: string) =>
            JSON.stringify({
              message: { content: [{ type: "tool_result", tool_use_id: id, content: [IMAGE] }] },
            });
          NodeFS.writeFileSync(
            NodePath.join(projectDir, "session-1.jsonl"),
            `${transcript("call-shot")}\n${transcript("call-shot2")}\n`,
          );
          NodeFS.symlinkSync(
            NodePath.join(projectDir, "session-1.jsonl"),
            NodePath.join(projectDir, "session-1-link.jsonl"),
          );

          const query = {
            getArchivedShellSnapshot: () =>
              Effect.succeed({ snapshotSequence: 1, projects: [], threads: [], updatedAt: now }),
            getShellSnapshot: () =>
              Effect.succeed({
                snapshotSequence: 1,
                projects: [],
                threads: [shell(admin), shell(seat), shell(stranger)],
                updatedAt: now,
              } satisfies OrchestrationShellSnapshot),
            getThreadDetailSnapshot: () => Effect.succeed(Option.none()),
            getThreadShellById: (id: ThreadId) => Effect.succeed(Option.some(shell(id))),
          } as unknown as ProjectionSnapshotQuery["Service"];
          const settings = {
            ...DEFAULT_SERVER_SETTINGS,
            rosterAdministrators: [admin],
            providerInstances: {
              claude_absent_test: {
                driver: ProviderDriverKind.make("claudeAgent"),
                config: { homePath: absentHome },
              },
              claude_purge_test: {
                driver: ProviderDriverKind.make("claudeAgent"),
                config: { homePath: transcripts },
              },
            },
          } as unknown as typeof DEFAULT_SERVER_SETTINGS;
          const settingsService = {
            getSettings: Effect.sync(() => settings),
          } as unknown as ServerSettings.ServerSettingsService["Service"];
          const testLayer = ProjectBoardToolkitRegistrationLive.pipe(
            Layer.provideMerge(modelDependencies),
            Layer.provideMerge(McpServer.McpServer.layer),
            Layer.provideMerge(ProjectBoardServiceModule.layer),
            Layer.provideMerge(Layer.succeed(ProjectionSnapshotQuery, query)),
            Layer.provideMerge(
              Layer.succeed(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: root }),
            ),
            Layer.provideMerge(
              Layer.succeed(ServerSettings.ServerSettingsService, settingsService),
            ),
            Layer.provideMerge(persistence),
            Layer.provideMerge(NodeServices.layer),
          );
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* McpServer.McpServer;
              const sql = yield* SqlClient.SqlClient;
              const events = yield* OrchestrationEventStore;
              const activities = yield* ProjectionThreadActivityRepository;
              const call = (threadId: ThreadId, request: Record<string, unknown>) =>
                server
                  .callTool({ name: "turnless", arguments: { request } })
                  .pipe(
                    Effect.provideService(
                      McpInvocationContext.McpInvocationContext,
                      invocation(threadId),
                    ),
                    Effect.provideService(McpSchema.McpServerClient, client),
                  );

              // A refused or unknown command becomes an error result, so a run without the
              // fix reaches its assertions about the stored images.
              const tryCall = (threadId: ThreadId, request: Record<string, unknown>) =>
                call(threadId, request).pipe(
                  Effect.exit,
                  Effect.map((exit) =>
                    Exit.isSuccess(exit)
                      ? exit.value
                      : { isError: true as const, structuredContent: undefined },
                  ),
                );

              yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
              VALUES (${projectId}, 'P', ${workspace}, '[]', ${now}, ${now})`;
              for (const id of [seat, stranger])
                yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, created_at, updated_at)
                VALUES (${id}, ${projectId}, ${String(id)}, '{}', 'full-access', 'default', ${now}, ${now})`;

              // Seed: one screenshot result with text beside it, one clean result,
              // and one screenshot in a different thread.
              const later = "2026-11-12T03:00:00.000Z";
              const seed = (
                threadId: ThreadId,
                id: string,
                toolCallId: string,
                content: unknown[],
                createdAt = now,
              ) =>
                Effect.gen(function* () {
                  const body = activityBody(threadId, id, toolCallId, content, createdAt);
                  yield* events.append(wrap("thread.activity-appended", threadId, body));
                  yield* activities.upsert({
                    activityId: EventId.make(id),
                    threadId,
                    turnId: null,
                    tone: "tool",
                    kind: "tool.completed",
                    summary: "browser_screenshot",
                    payload: body.activity.payload,
                    createdAt,
                  });
                });
              yield* events.append(
                wrap("thread.created", seat, {
                  threadId: seat,
                  projectId,
                  title: "seat",
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-5-codex",
                  },
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  createdAt: now,
                  updatedAt: now,
                }),
              );
              const shotText = { type: "text", text: "page title: synthetic sign-up" };
              yield* seed(seat, "act-shot", "call-shot", [shotText, IMAGE]);
              yield* seed(seat, "act-clean", "call-clean", [
                { type: "text", text: "no image here" },
              ]);
              yield* seed(stranger, "act-other", "call-other", [IMAGE]);
              // A second screenshot outside the time window used below.
              yield* seed(seat, "act-shot2", "call-shot2", [shotText, IMAGE], later);

              const stored = () =>
                Effect.gen(function* () {
                  const rows = yield* sql<{ id: string; payload: string }>`
                  SELECT activity_id AS id, payload_json AS payload FROM projection_thread_activities ORDER BY activity_id`;
                  const evs = yield* sql<{
                    payload: string;
                  }>`SELECT payload_json AS payload FROM orchestration_events`;
                  return { rows, evs };
                });
              const imagesIn = (text: string) =>
                (text.match(/synthetic-screenshot-bytes/g) ?? []).length;

              // The purge, by time window. Without it the screenshot stays in both stores.
              const purged = yield* tryCall(admin, {
                command: "thread.images.purge",
                threadId: seat,
                // Minute precision, and the screenshot sits at the window's first second
                // (01:40:00.000Z): a raw text comparison would skip it.
                since: "2026-11-12T01:40Z",
                until: "2026-11-12T02:00Z",
              });
              const after = yield* stored();
              // act-clean, act-other, act-shot, act-shot2: the seat's windowed screenshot is gone
              // from both stores, the later one and the other thread's stay, and every row survives.
              expect(after.rows.map((r) => imagesIn(r.payload))).toEqual([0, 1, 0, 1]);
              expect(after.evs.map((r) => imagesIn(r.payload))).toEqual([0, 0, 0, 1, 1]);
              expect(after.rows).toHaveLength(4);
              expect(purged.isError).toBe(false);
              expect(purged.structuredContent).toMatchObject({
                dryRun: false,
                eventStore: { activities: 1, images: 1 },
                projection: { activities: 1, images: 1 },
                // The transcript's writer is unknown (no session record), so it is refused, not touched.
                transcripts: {
                  purged: false,
                  matchingFiles: 1,
                  rewrittenFiles: 0,
                  writerUnknown: 1,
                  refusedFiles: 1,
                  complete: false,
                },
              });
              expect(JSON.stringify(purged.structuredContent)).not.toContain(
                "synthetic-screenshot-bytes",
              );

              // Replay the stored event stream through the real projector.
              const replayed = yield* events.readAll().pipe(Stream.runCollect);
              let model = createEmptyReadModel(now);
              // Only this thread's stream: the other thread's events have no created event here.
              for (const event of replayed)
                if (event.aggregateId === seat) model = yield* projectEvent(model, event);
              const replayedShot = model.threads
                .find((t) => t.id === seat)
                ?.activities.find((a) => a.id === "act-shot");
              expect(replayedShot).toBeDefined();
              expect(JSON.stringify(replayedShot)).not.toContain("synthetic-screenshot-bytes");
              expect(JSON.stringify(replayedShot?.payload)).toContain("[Image removed]");
              expect(JSON.stringify(replayedShot?.payload)).toContain(
                "page title: synthetic sign-up",
              );
              expect(
                model.threads
                  .find((t) => t.id === seat)
                  ?.activities.map((a) => a.id)
                  .toSorted(),
              ).toEqual(["act-clean", "act-shot", "act-shot2"]);

              // A seat that is not a roster administrator is refused and nothing changes.
              const refused = yield* tryCall(seat, {
                command: "thread.images.purge",
                threadId: seat,
                activityIds: ["act-shot2"],
              });
              expect(refused.isError).toBe(true);
              expect((yield* stored()).rows.map((r) => imagesIn(r.payload))).toEqual([0, 1, 0, 1]);

              // Dry run reports counts and changes nothing.
              const dry = yield* tryCall(admin, {
                command: "thread.images.purge",
                threadId: seat,
                activityIds: ["act-shot2", "act-clean"],
                dryRun: true,
              });
              expect(dry.isError).toBe(false);
              expect(dry.structuredContent).toMatchObject({
                dryRun: true,
                eventStore: { activities: 1, images: 1 },
                projection: { activities: 1, images: 1 },
                requestedWithoutImages: 1,
                transcripts: {
                  purged: false,
                  matchingFiles: 1,
                  eligibleFiles: 0,
                  activeWriters: 0,
                  writerUnknown: 1,
                  searchedFolders: [projectDir],
                },
              });
              expect(JSON.stringify(dry.structuredContent)).not.toContain(
                "synthetic-screenshot-bytes",
              );
              expect((yield* stored()).rows.map((r) => imagesIn(r.payload))).toEqual([0, 1, 0, 1]);

              // An activity from another thread is out of scope: refused, nothing changed, even next to a valid one.
              const crossThread = yield* tryCall(admin, {
                command: "thread.images.purge",
                threadId: seat,
                activityIds: ["act-shot2", "act-other"],
              });
              expect(crossThread.isError).toBe(true);
              const afterCross = yield* stored();
              expect(afterCross.rows.map((r) => imagesIn(r.payload))).toEqual([0, 1, 0, 1]);
              expect(afterCross.evs.map((r) => imagesIn(r.payload))).toEqual([0, 0, 0, 1, 1]);

              // Both ways of choosing at once, or neither, are refused.
              for (const extra of [{}, { activityIds: ["act-shot2"], since: "a", until: "b" }]) {
                const bad = yield* tryCall(admin, {
                  command: "thread.images.purge",
                  threadId: seat,
                  ...extra,
                });
                expect(bad.isError).toBe(true);
              }

              // A junk, zoneless, space-separated or reversed window is refused, nothing changed.
              for (const window of [
                { since: "a", until: "b" },
                { since: "2026-11-12 01:40", until: "2026-11-12 02:00" },
                { since: "2026-11-12T01:40", until: "2026-11-12T02:00" },
                { since: "2026-13-45T01:40Z", until: "2026-11-12T02:00Z" },
                { since: "2026-11-12T03:30Z", until: "2026-11-12T02:00Z" },
              ]) {
                const bad = yield* tryCall(admin, {
                  command: "thread.images.purge",
                  threadId: seat,
                  ...window,
                });
                expect(bad.isError).toBe(true);
              }
              const afterBadWindows = yield* stored();
              expect(afterBadWindows.rows.map((r) => imagesIn(r.payload))).toEqual([0, 1, 0, 1]);
              expect(afterBadWindows.evs.map((r) => imagesIn(r.payload))).toEqual([0, 0, 0, 1, 1]);

              // A window with an offset selects by instant: 04:00+01:00 is 03:00Z, so the window
              // is exactly the later screenshot's instant (03:00:00.000Z).
              const offset = yield* tryCall(admin, {
                command: "thread.images.purge",
                threadId: seat,
                since: "2026-11-12T03:00:00+00:00",
                until: "2026-11-12T04:00:00+01:00",
                dryRun: true,
              });
              expect(offset.isError).toBe(false);
              expect(offset.structuredContent).toMatchObject({
                eventStore: { activities: 1, images: 1 },
              });

              // By activity ID, then again: the second run finds nothing left to remove.
              const byId = yield* tryCall(admin, {
                command: "thread.images.purge",
                threadId: seat,
                activityIds: ["act-shot2"],
              });
              expect(byId.structuredContent).toMatchObject({
                eventStore: { activities: 1, images: 1 },
              });
              expect((yield* stored()).rows.map((r) => imagesIn(r.payload))).toEqual([0, 1, 0, 0]);
              const again = yield* tryCall(admin, {
                command: "thread.images.purge",
                threadId: seat,
                activityIds: ["act-shot2"],
              });
              expect(again.structuredContent).toMatchObject({
                eventStore: { activities: 0, images: 0 },
                requestedWithoutImages: 1,
              });

              // ---- 89-E: the stores are purged already; the transcript still holds both images.
              const shared = NodePath.join(projectDir, "session-1.jsonl");
              const sharedLink = NodePath.join(projectDir, "session-1-link.jsonl");
              const sha = () =>
                NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(shared)).digest("hex");
              const aged = () => NodeFS.utimesSync(shared, 1_000, 1_000);
              aged();
              const untouched = sha();
              expect(NodeFS.readFileSync(shared, "utf8").split(SECRET).length - 1).toBe(2);
              const logged: string[] = [];
              const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
                vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
                  logged.push(args.map(String).join(" "));
                }),
              );
              const outputs: unknown[] = [];
              const both = {
                command: "thread.images.purge",
                threadId: seat,
                since: "2026-11-12T01:40Z",
                until: "2026-11-12T03:00Z",
              };

              // A running session may append to the file: refused, file byte-identical.
              yield* sql`INSERT INTO provider_session_runtime (thread_id, provider_name, adapter_key, status, last_seen_at, resume_cursor_json)
                VALUES (${seat}, 'claudeAgent', 'claudeAgent', 'running', ${now}, '{"resume":"session-1"}')`;
              yield* sql`INSERT INTO projection_thread_sessions (thread_id, status, updated_at)
                VALUES (${seat}, 'running', ${now})`;
              const running = yield* tryCall(admin, both);
              outputs.push(running.structuredContent);
              expect(running.isError).toBe(false);
              expect(running.structuredContent).toMatchObject({
                eventStore: { activities: 0, images: 0 },
                alreadyPurged: 2,
                transcripts: {
                  purged: false,
                  matchingFiles: 1,
                  activeWriters: 1,
                  rewrittenFiles: 0,
                  refusedFiles: 1,
                },
              });
              expect(sha()).toBe(untouched);

              // A runtime error projects the session as "error" while the runtime row still says
              // "running" (the session is alive): still a writer, so refused with the file intact,
              // in a dry run and a real run.
              yield* sql`UPDATE projection_thread_sessions SET status = 'error' WHERE thread_id = ${seat}`;
              for (const dryRun of [true, false]) {
                const runtimeAlive = yield* tryCall(admin, { ...both, dryRun });
                outputs.push(runtimeAlive.structuredContent);
                expect(runtimeAlive.isError).toBe(false);
                expect(runtimeAlive.structuredContent).toMatchObject({
                  transcripts: {
                    purged: false,
                    matchingFiles: 1,
                    activeWriters: 1,
                    eligibleFiles: 0,
                    rewrittenFiles: 0,
                    refusedFiles: 1,
                  },
                });
                expect(sha()).toBe(untouched);
              }

              // A seat that is not an administrator is refused, with no write.
              const notAdmin = yield* tryCall(seat, both);
              expect(notAdmin.isError).toBe(true);
              expect(sha()).toBe(untouched);

              // The session stopped: a dry run says the file could be rewritten, and changes nothing.
              yield* sql`UPDATE provider_session_runtime SET status = 'stopped' WHERE thread_id = ${seat}`;
              yield* sql`UPDATE projection_thread_sessions SET status = 'stopped' WHERE thread_id = ${seat}`;
              const dryAfter = yield* tryCall(admin, { ...both, dryRun: true });
              outputs.push(dryAfter.structuredContent);
              expect(dryAfter.structuredContent).toMatchObject({
                dryRun: true,
                transcripts: { matchingFiles: 1, eligibleFiles: 1, rewrittenFiles: 0 },
              });
              expect(sha()).toBe(untouched);

              // The rewrite: both images leave the shared file, the symlink stays, and the
              // rest of the file is intact JSON.
              const rewritten = yield* tryCall(admin, both);
              outputs.push(rewritten.structuredContent);
              expect(rewritten.structuredContent).toMatchObject({
                eventStore: { activities: 0, images: 0 },
                alreadyPurged: 2,
                transcripts: {
                  purged: true,
                  matchingFiles: 1,
                  rewrittenFiles: 1,
                  imagesRemoved: 2,
                  refusedFiles: 0,
                  complete: true,
                },
              });
              expect(NodeFS.lstatSync(sharedLink).isSymbolicLink()).toBe(true);
              const rewrittenText = NodeFS.readFileSync(sharedLink, "utf8");
              expect(rewrittenText).not.toContain(SECRET);
              expect(rewrittenText).toContain("[Image removed]");
              const rewrittenLines = rewrittenText.split("\n").filter((line) => line !== "");
              expect(rewrittenLines).toHaveLength(2);
              for (const line of rewrittenLines) JSON.parse(line);

              // Run again: nothing is left to find.
              const rerun = yield* tryCall(admin, both);
              outputs.push(rerun.structuredContent);
              expect(rerun.structuredContent).toMatchObject({
                transcripts: { matchingFiles: 0, rewrittenFiles: 0 },
              });

              // Counts only: no image bytes in any output or in anything logged.
              for (const output of outputs) expect(JSON.stringify(output)).not.toContain(SECRET);
              for (const spy of spies) spy.mockRestore();
              expect(logged.join("\n")).not.toContain(SECRET);
            }),
          ).pipe(Effect.provide(testLayer));
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
          NodeFS.rmSync(transcripts, { recursive: true, force: true });
        }
      }),
  );
});
