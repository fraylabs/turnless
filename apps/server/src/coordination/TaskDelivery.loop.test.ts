// @effect-diagnostics nodeBuiltinImport:off - isolated local Board fixture.
// @effect-diagnostics globalDate:off - persisted delivery timestamps use wall-clock ISO time.
// @effect-diagnostics preferSchemaOverJson:off - write the disposable Board catalog fixture.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import { BoardStore, openExistingBoardStore } from "@turnless/board-engine";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS, ThreadId, type OrchestrationShellSnapshot } from "@t3tools/contracts";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { expect, it } from "vite-plus/test";
import { ensureProjectBoards } from "../board/AutoProjectBoards.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { assignTask, bindTaskMembers, setTaskProjectEnabled } from "../../../../turnless/modules/coordination/tasks.mjs";
import {
  beginDelivery,
  nextDeliveries,
  startedDeliveries,
  beginMessageDelivery,
  bounceMessage,
  pendingMessageDeliveries,
} from "../../../../turnless/modules/coordination/delivery.mjs";
import { installWorkSchema } from "../../../../turnless/modules/coordination/work-schema.mjs";
import { installRosterSchema } from "../../../../turnless/modules/coordination/roster.mjs";
import { sendLinkedMessage, sendMessage } from "../../../../turnless/modules/coordination/messages.mjs";
import { make, stageDeliveryNotes, toolChangeNote } from "./TaskDelivery.ts";

it("starts every ready seat in one delivery tick", async () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-starts-")),
  );
  NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "test");
  ensureProjectBoards(root, [{ id: "p", title: "Project" }]);
  const profile = JSON.parse(NodeFS.readFileSync(NodePath.join(root, "board-view.json"), "utf8"));
  const store = new BoardStore({ path: profile.projects[0].database });
  try {
    const owners = Array.from({ length: 8 }, (_, i) => `owner-${i}`);
    store.register([{ id: "author", title: "Author" }, ...owners.map((id) => ({ id, title: id }))]);
    bindTaskMembers(
      store,
      "p",
      ["author", ...owners].map((id) => ({ actor: id, nativeThreadId: id })),
    );
    installRosterSchema(store);
    const at = new Date().toISOString();
    const snapshot = {
      snapshotSequence: 1,
      projects: [{ id: "p", title: "Project" }],
      threads: owners.map((id) => ({
        id,
        projectId: "p",
        title: id,
        modelSelection: { instanceId: "codex", model: "test" },
        archivedAt: null,
        latestUserMessageAt: null,
        latestTurn: null,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        backgroundLiveness: null,
        session: { status: "ready", activeTurnId: null, updatedAt: at },
      })),
    } as unknown as OrchestrationShellSnapshot;
    const started: string[] = [];
    const sql = (() => Effect.succeed([])) as unknown as SqlClient.SqlClient;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* make;
          yield* service.prepare;
          for (const owner of owners)
            assignTask(
              store,
              { actor: "author", projectId: "p", memberIds: ["author", ...owners] },
              {
                key: owner,
                id: owner,
                owner,
                title: "Work",
                body: "Do it",
              },
            );
          yield* service.fix("reload:p");
          expect(started).toHaveLength(owners.length);
          expect(startedDeliveries(store, "p")).toHaveLength(owners.length);
        }),
      ).pipe(
        Effect.provideService(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: root }),
        Effect.provideService(ProjectionSnapshotQuery, {
          getShellSnapshot: () => Effect.succeed(snapshot),
        } as unknown as ProjectionSnapshotQuery["Service"]),
        Effect.provideService(OrchestrationEngineService, {
          bootSequence: 10,
          dispatch: (command: { type: string }) =>
            Effect.sync(() => {
              if (command.type === "thread.turn.start") started.push(command.type);
              return { sequence: 1 };
            }),
        } as unknown as OrchestrationEngineService["Service"]),
        Effect.provideService(ProviderService, {
          listSessions: () => Effect.succeed([]),
          getInstanceInfo: () => Effect.succeed({ enabled: true }),
          getTurnlessToolReadiness: () =>
            Effect.succeed({ state: "unavailable", reason: "turnless-server-connecting" }),
        } as unknown as ProviderService["Service"]),
        Effect.provideService(ServerSettingsService, {} as ServerSettingsService["Service"]),
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.provide(NodeServices.layer),
      ),
    );
  } finally {
    store.close();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  { placeholder: false, kind: "task" },
  { placeholder: false, kind: "task", paused: true },
  { placeholder: true, kind: "task" },
  { placeholder: false, kind: "message" },
  { placeholder: true, kind: "message" },
  { placeholder: false, kind: "message", claimed: true },
  { placeholder: false, kind: "task", claimed: true, receiptOnly: true },
  { placeholder: false, kind: "message", claimed: true, currentClaim: true },
  { placeholder: false, kind: "message", cancelled: true },
  { placeholder: false, kind: "task", shared: true },
  { placeholder: false, kind: "task", cancelled: true, safeFailure: true },
  { placeholder: true, kind: "task", stalePlaceholder: true },
])(
  "reports held $kind input (placeholder turn: $placeholder), preserves it and clears health on adoption",
  async ({
    placeholder,
    kind,
    claimed,
    receiptOnly,
    currentClaim,
    cancelled,
    shared,
    safeFailure,
    paused,
    stalePlaceholder,
  }) => {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-held-loop-")),
    );
    NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "test");
    ensureProjectBoards(root, [
      { id: "p", title: "Project" },
      ...(shared ? [{ id: "q", title: "Other project" }] : []),
    ]);
    const profile = JSON.parse(NodeFS.readFileSync(NodePath.join(root, "board-view.json"), "utf8"));
    let boardTime = Date.now() - 180_000;
    const store = new BoardStore({
      path: profile.projects[0].database,
      clock: () => boardTime,
    });
    try {
      store.register([
        { id: "author", title: "Author" },
        { id: "owner", title: "Builder" },
      ]);
      bindTaskMembers(store, "p", [
        { actor: "author", nativeThreadId: "author" },
        { actor: "owner", nativeThreadId: "owner" },
      ]);
      installRosterSchema(store);
      let acceptedLookups = 0;
      let pendingId = "";
      let adopted = false;
      let completed = !receiptOnly;
      let checked = false;
      const dispatched: string[] = [];
      let requestedAt = new Date(boardTime).toISOString();
      stageDeliveryNotes(store, "task-adopted", [toolChangeNote(store, "adopted")]);
      stageDeliveryNotes(store, "task-crashed", [toolChangeNote(store, "crashed")]);
      const snapshot = {
        snapshotSequence: 1,
        projects: [
          { id: "p", title: "Project" },
          ...(shared ? [{ id: "q", title: "Other project" }] : []),
        ],
        threads: [
          {
            id: "owner",
            projectId: "p",
            title: "Builder",
            archivedAt: null,
            latestUserMessageAt: requestedAt,
            latestTurn: null,
            hasPendingApprovals: false,
            hasPendingUserInput: false,
            backgroundLiveness: null,
            session: { status: "ready", activeTurnId: null, updatedAt: requestedAt },
          },
        ],
      } as unknown as OrchestrationShellSnapshot;
      const sql = ((parts: TemplateStringsArray, ...values: unknown[]) =>
        Effect.sync(() => {
          const query = parts.join("?");
          if (query.includes('AS "safe"') && safeFailure && checked && !adopted)
            return [
              {
                commandId: pendingId,
                messageId: pendingId,
                activityId: "stopped-wait",
                createdAt: requestedAt,
                safe: 1,
                toolReadiness: null,
                detail: "Stopped while waiting for account capacity",
              },
            ];
          if (query.includes("AS held FROM orchestration_events"))
            return (cancelled || stalePlaceholder) && checked ? [] : [{ held: 1 }];
          if (query.includes("SELECT COUNT(*) AS n FROM orchestration_events m"))
            return [{ n: values[0] === "task-adopted" ? 1 : 0 }];
          if (query.includes("FROM projection_turns") && query.includes("pending_message_id"))
            return adopted && !receiptOnly
              ? [{ turnId: "turn", state: "completed", requestedAt, startedAt: requestedAt }]
              : placeholder
                ? [{ turnId: null, state: "pending", requestedAt, startedAt: null }]
                : [];
          if (query.includes("kind='provider.turn.input.accepted'")) {
            acceptedLookups++;
            expect(query).toContain("created_at>=");
            return adopted ? [{ turnId: "turn", n: 1 }] : [];
          }
          if (query.includes("FROM projection_turns") && query.includes("turn_id="))
            return adopted
              ? [
                  {
                    turnId: "turn",
                    state: completed ? "completed" : "running",
                    requestedAt,
                    startedAt: requestedAt,
                  },
                ]
              : [];
          if (query.includes("IN ('provider.capacity.waiting'"))
            return [
              {
                sequence: currentClaim ? 20 : 1,
                kind: claimed ? "provider.capacity.claimed" : "provider.capacity.waiting",
                reason: "no-compatible-account",
                summary: "No account",
              },
            ];
          return [];
        })) as unknown as SqlClient.SqlClient;
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const service = yield* make;
            yield* service.prepare;
            if (paused) {
              assignTask(
                store,
                { actor: "author", projectId: "p", memberIds: ["author", "owner"] },
                {
                  key: "paused-work",
                  id: "paused-work",
                  owner: "owner",
                  title: "Work",
                  body: "Do it",
                },
              );
              sendMessage(
                store,
                { actor: "author", projectId: "p", memberIds: ["author", "owner"] },
                { to: "owner", body: "Urgent" },
              );
              for (let i = 0; i < 4; i++) yield* service.fix("reload:p");
              expect(dispatched).toEqual([]);
              expect(startedDeliveries(store, "p")).toEqual([]);
              expect(nextDeliveries(store, "p")).toHaveLength(1);
              expect(pendingMessageDeliveries(store, "p")).toEqual([]);
              expect(NodeFS.existsSync(NodePath.join(root, "draining"))).toBe(false);
              return;
            }
            const indexReader = openExistingBoardStore({ path: profile.projects[0].database });
            const plan = indexReader.db
              .prepare(
                "EXPLAIN QUERY PLAN SELECT 1 FROM turnless_tasks WHERE project_id=? AND owner=? AND state IN ('queued','working')",
              )
              .all("p", "owner") as Array<{ detail: string }>;
            indexReader.close();
            expect(plan.map((row) => row.detail)).toEqual([expect.stringContaining("SEARCH")]);
            expect(toolChangeNote(store, "adopted")).toBeNull();
            expect(toolChangeNote(store, "crashed")).not.toBeNull();
            expect(
              store.db
                .prepare("SELECT key FROM turnless_delivery_meta WHERE key LIKE 'delivery-notes:%'")
                .all(),
            ).toEqual([]);
            if (kind === "task") {
              assignTask(
                store,
                { actor: "author", projectId: "p", memberIds: ["author", "owner"] },
                {
                  key: "work",
                  id: "work",
                  owner: "owner",
                  title: "Work",
                  body: "Do it",
                },
              );
              beginDelivery(store, nextDeliveries(store, "p")[0]!.eventId);
              const delivery = startedDeliveries(store, "p")[0]!;
              requestedAt = delivery.startedAt!;
            } else {
              sendMessage(
                store,
                { actor: "author", projectId: "p", memberIds: ["author", "owner"] },
                { to: "owner", body: "Update" },
              );
              beginMessageDelivery(store, "p", "owner");
              requestedAt = pendingMessageDeliveries(store, "p")[0]!.startedAt;
            }

            const pendingCommand =
              kind === "task"
                ? startedDeliveries(store, "p")[0]!.messageId!
                : pendingMessageDeliveries(store, "p")[0]!.commandId;
            pendingId = pendingCommand;
            stageDeliveryNotes(store, pendingCommand, [toolChangeNote(store, "owner")]);
            let otherCommand: string | undefined;
            if (shared) {
              store.register([
                { id: "author-q", title: "Other author" },
                { id: "owner-q", title: "Other owner" },
              ]);
              bindTaskMembers(store, "q", [
                { actor: "author-q", nativeThreadId: "author-q" },
                { actor: "owner-q", nativeThreadId: "owner-q" },
              ]);
              assignTask(
                store,
                { actor: "author-q", projectId: "q", memberIds: ["author-q", "owner-q"] },
                {
                  key: "other-work",
                  id: "other-work",
                  owner: "owner-q",
                  title: "Other work",
                  body: "Do it",
                },
              );
              beginDelivery(store, nextDeliveries(store, "q")[0]!.eventId);
              otherCommand = startedDeliveries(store, "q")[0]!.messageId!;
              stageDeliveryNotes(store, otherCommand, [toolChangeNote(store, "owner-q")]);
            }
            yield* service.prepare;
            expect(
              store.db
                .prepare("SELECT key FROM turnless_delivery_meta WHERE key=?")
                .get(`delivery-notes:${pendingCommand}`),
            ).toBeDefined();
            if (kind === "task") expect(startedDeliveries(store, "p")).toHaveLength(1);
            if (otherCommand) {
              expect(
                store.db
                  .prepare("SELECT key FROM turnless_delivery_meta WHERE key=?")
                  .get(`delivery-notes:${otherCommand}`),
              ).toBeDefined();
              expect(startedDeliveries(store, "q")).toHaveLength(1);
            }
            checked = true;
            acceptedLookups = 0;
            if (stalePlaceholder) boardTime += 180_000;
            yield* service.fix("reload:p");
            if (stalePlaceholder) {
              expect(startedDeliveries(store, "p")).toEqual([]);
              const recovered = store.db
                .prepare("SELECT state,version,next_action FROM turnless_tasks WHERE id='work'")
                .get() as { state: string; version: number; next_action: string };
              expect(recovered).toMatchObject({ state: "queued", version: 2 });
              expect(recovered.next_action).toContain("The turn never started");
              expect((yield* service.getStatus).problems).toContainEqual(
                expect.objectContaining({
                  code: "provider-start-never-adopted",
                  cause: expect.stringContaining("provider session did not start"),
                }),
              );
              return;
            }
            expect(acceptedLookups).toBeLessThanOrEqual(shared ? 2 : 1);
            const held = yield* service.getStatus;
            if (currentClaim || cancelled) {
              expect(held.problems.filter((p) => p.incident?.threadId === "owner")).toEqual([]);
              expect(held.problems.some((p) => p.fix?.id === "session:owner")).toBe(false);
              if (currentClaim) {
                expect(pendingMessageDeliveries(store, "p")).toHaveLength(1);
                expect((yield* service.fix("session:owner")).fixed).toBe(false);
                expect(dispatched).not.toContain("thread.session.stop");
              }
              if (cancelled) expect(pendingMessageDeliveries(store, "p")).toHaveLength(0);
            } else {
              expect(held.problems).toContainEqual(
                expect.objectContaining({
                  cause: expect.stringContaining(claimed ? "may have started" : "signed-in"),
                  fix: claimed
                    ? { id: "session:owner", label: "Check chat, then restart agent" }
                    : null,
                }),
              );
              expect(held.problems.filter((p) => p.incident?.threadId === "owner")).toHaveLength(1);
              expect(
                held.problems.find((p) => p.incident?.threadId === "owner")?.incident,
              ).toMatchObject({
                id: expect.stringContaining("delivery:held:owner:"),
                threadId: "owner",
                since: expect.any(String),
              });
              expect(held.problems.some((p) => p.cause.includes("Can't deliver"))).toBe(false);
              if (kind === "message") expect(pendingMessageDeliveries(store, "p")).toHaveLength(1);
            }
            if (safeFailure) {
              expect(startedDeliveries(store, "p")).toHaveLength(0);
              expect(nextDeliveries(store, "p")).toHaveLength(1);
              expect(
                held.problems.some(
                  (p) => p.cause.includes("couldn’t start") || p.cause.includes("couldn't start"),
                ),
              ).toBe(false);
            }
            adopted = true;
            yield* service.fix("reload:p");
            expect(
              (yield* service.getStatus).problems.some((p) =>
                p.cause.includes(claimed ? "may have started" : "signed-in"),
              ),
            ).toBe(false);
            if (receiptOnly) {
              expect(startedDeliveries(store, "p")[0]?.turnId).toBe("turn");
              expect(
                (yield* service.getStatus).problems.filter((p) => p.incident?.threadId === "owner"),
              ).toEqual([]);
              expect((yield* service.fix("session:owner")).fixed).toBe(false);
              expect(dispatched).not.toContain("thread.session.stop");
              completed = true;
              yield* service.fix("reload:p");
            }
            expect(startedDeliveries(store, "p")).toEqual([]);
            expect(pendingMessageDeliveries(store, "p")).toEqual([]);
            if (cancelled) expect(toolChangeNote(store, "owner")).not.toBeNull();
            else expect(toolChangeNote(store, "owner")).toBeNull();
          }),
        ).pipe(
          Effect.provideService(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: root }),
          Effect.provideService(ProjectionSnapshotQuery, {
            getShellSnapshot: () => Effect.succeed(snapshot),
          } as unknown as ProjectionSnapshotQuery["Service"]),
          Effect.provideService(OrchestrationEngineService, {
            bootSequence: 10,
            readAdmissions: Effect.succeed({
              paused: paused === true,
              generation: 1,
              ownerToken: paused ? "desktop-update:test" : null,
            }),
            dispatch: (command: { type: string }) =>
              Effect.sync(() => {
                dispatched.push(command.type);
                return { sequence: 1 };
              }),
          } as unknown as OrchestrationEngineService["Service"]),
          Effect.provideService(ProviderService, {
            listSessions: () => Effect.succeed([]),
          } as unknown as ProviderService["Service"]),
          Effect.provideService(ServerSettingsService, {} as ServerSettingsService["Service"]),
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.provide(NodeServices.layer),
        ),
      );
    } finally {
      store.close();
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

it.each(["task", "message", "urgent"] as const)(
  "delivers %s work to a live agent whose Turnless tool is still connecting",
  async (kind) => {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-connecting-loop-")),
    );
    NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "test");
    ensureProjectBoards(root, [{ id: "p", title: "Project" }]);
    const profile = JSON.parse(NodeFS.readFileSync(NodePath.join(root, "board-view.json"), "utf8"));
    const store = new BoardStore({ path: profile.projects[0].database });
    try {
      store.register([
        { id: "author", title: "Author" },
        { id: "owner", title: "Builder" },
      ]);
      bindTaskMembers(store, "p", [
        { actor: "author", nativeThreadId: "author" },
        { actor: "owner", nativeThreadId: "owner" },
      ]);
      installRosterSchema(store);
      const at = new Date().toISOString();
      const snapshot = {
        snapshotSequence: 1,
        projects: [{ id: "p", title: "Project" }],
        threads: [
          {
            id: "owner",
            projectId: "p",
            title: "Builder",
            modelSelection: { instanceId: "codex", model: "test" },
            archivedAt: null,
            latestUserMessageAt: null,
            latestTurn: null,
            hasPendingApprovals: false,
            hasPendingUserInput: false,
            backgroundLiveness: null,
            session: {
              status: kind === "urgent" ? "running" : "ready",
              activeTurnId: kind === "urgent" ? "active-turn" : null,
              updatedAt: at,
            },
          },
        ],
      } as unknown as OrchestrationShellSnapshot;
      const dispatched: Array<{ type: string; message?: { text: string } }> = [];
      const sql = (() => Effect.succeed([])) as unknown as SqlClient.SqlClient;
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const service = yield* make;
            yield* service.prepare;
            const scope = { actor: "author", projectId: "p", memberIds: ["author", "owner"] };
            if (kind === "task")
              assignTask(store, scope, {
                key: "w",
                id: "w",
                owner: "owner",
                title: "Work",
                body: "Do it",
              });
            else if (kind === "urgent") {
              for (let i = 0; i < 8; i++)
                sendMessage(store, scope, { to: "owner", body: `Backlog ${i} ${"x".repeat(15_000)}` });
              sendMessage(store, scope, { to: "owner", body: "Pause the synthetic work", urgency: "now" });
            } else sendMessage(store, scope, { to: "owner", body: "Update" });
            // Held for the new app: nothing starts, nothing is marked as tried; given back, all of it starts.
            const queued = () => [
              store.db.prepare("SELECT message_id, state, attempts, command_id FROM turnless_message_deliveries ORDER BY message_id").all(),
              startedDeliveries(store, "p"),
            ];
            const before = queued();
            NodeFS.mkdirSync(NodePath.join(root, "held-seats"));
            NodeFS.writeFileSync(NodePath.join(root, "held-seats", "owner"), "");
            yield* service.fix("reload:p");
            expect(dispatched).toEqual([]);
            expect(queued()).toEqual(before);
            NodeFS.rmSync(NodePath.join(root, "held-seats", "owner"));
            yield* service.fix("reload:p");
            expect(dispatched.map(({ type }) => type)).toEqual(["thread.turn.start"]);
            if (kind === "message")
              expect(dispatched[0]?.message?.text).toContain("No task.dispose is needed");
            if (kind === "urgent") {
              const text = dispatched[0]?.message?.text ?? "";
              expect(text.length).toBeLessThan(PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
              expect(text.includes("Pause the synthetic work")).toBe(true);
              expect(text.includes("arrived while you were working")).toBe(true);
              expect(store.db.prepare(`SELECT count(*) AS n FROM turnless_message_deliveries
                WHERE recipient='owner' AND state='queued'`).get()).toMatchObject({ n: 8 });
            }
            expect((yield* service.getStatus).problems).toEqual([]);
            if (kind === "task") expect(startedDeliveries(store, "p")).toHaveLength(1);
            else expect(pendingMessageDeliveries(store, "p")).toHaveLength(1);
          }),
        ).pipe(
          Effect.provideService(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: root }),
          Effect.provideService(ProjectionSnapshotQuery, {
            getShellSnapshot: () => Effect.succeed(snapshot),
          } as unknown as ProjectionSnapshotQuery["Service"]),
          Effect.provideService(OrchestrationEngineService, {
            bootSequence: 10,
            dispatch: (command: { type: string; message?: { text: string } }) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 1 };
              }),
          } as unknown as OrchestrationEngineService["Service"]),
          Effect.provideService(ProviderService, {
            listSessions: () => Effect.succeed([]),
            getInstanceInfo: () => Effect.succeed({ enabled: true }),
            getTurnlessToolReadiness: () =>
              Effect.succeed({ state: "unavailable", reason: "turnless-server-connecting" }),
          } as unknown as ProviderService["Service"]),
          Effect.provideService(ServerSettingsService, {} as ServerSettingsService["Service"]),
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.provide(NodeServices.layer),
        ),
      );
    } finally {
      store.close();
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

it("explicitly wakes queued messages for a stopped seat and reports only an accepted start", async () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-stopped-wake-")),
  );
  NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "test");
  ensureProjectBoards(root, [{ id: "p", title: "Project" }]);
  const profile = JSON.parse(NodeFS.readFileSync(NodePath.join(root, "board-view.json"), "utf8"));
  const store = new BoardStore({ path: profile.projects[0].database });
  try {
    store.register([
      { id: "author", title: "Author" },
      { id: "owner", title: "Builder" },
    ]);
    bindTaskMembers(store, "p", [
      { actor: "author", nativeThreadId: "author" },
      { actor: "owner", nativeThreadId: "owner" },
    ]);
    installRosterSchema(store);
    const completedAt = "2026-10-25T18:01:00.000Z";
    const snapshot = {
      snapshotSequence: 1,
      projects: [{ id: "p", title: "Project" }],
      threads: [
        {
          id: "owner",
          projectId: "p",
          title: "Builder",
          modelSelection: { instanceId: "codex", model: "test" },
          archivedAt: null,
          latestUserMessageAt: completedAt,
          latestTurn: {
            turnId: "old-turn",
            state: "completed",
            requestedAt: "2026-10-25T18:00:00.000Z",
            startedAt: "2026-10-25T18:00:01.000Z",
            completedAt,
          },
          hasPendingApprovals: false,
          hasPendingUserInput: false,
          backgroundLiveness: null,
          session: { status: "stopped", activeTurnId: null, updatedAt: completedAt },
        },
      ],
    } as unknown as OrchestrationShellSnapshot;
    const dispatched: string[] = [];
    const sql = (() => Effect.succeed([])) as unknown as SqlClient.SqlClient;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* make;
          yield* service.prepare;
          sendMessage(
            store,
            { actor: "author", projectId: "p", memberIds: ["author", "owner"] },
            { to: "owner", body: "Wake the stopped seat" },
          );
          expect(yield* service.wakeThread(ThreadId.make("owner"))).toEqual({ started: true });
          expect(dispatched).toEqual(["thread.turn.start"]);
          expect(pendingMessageDeliveries(store, "p")).toHaveLength(1);
        }),
      ).pipe(
        Effect.provideService(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: root }),
        Effect.provideService(ProjectionSnapshotQuery, {
          getShellSnapshot: () => Effect.succeed(snapshot),
        } as unknown as ProjectionSnapshotQuery["Service"]),
        Effect.provideService(OrchestrationEngineService, {
          bootSequence: 10,
          dispatch: (command: { type: string }) =>
            Effect.sync(() => {
              dispatched.push(command.type);
              return { sequence: 1 };
            }),
        } as unknown as OrchestrationEngineService["Service"]),
        Effect.provideService(ProviderService, {
          listSessions: () => Effect.succeed([]),
          getInstanceInfo: () => Effect.succeed({ enabled: true }),
          getTurnlessToolReadiness: () => Effect.succeed({ state: "verified" }),
        } as unknown as ProviderService["Service"]),
        Effect.provideService(ServerSettingsService, {} as ServerSettingsService["Service"]),
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.provide(NodeServices.layer),
      ),
    );
  } finally {
    store.close();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  { kind: "message", responseMode: "message", delivered: true },
  { kind: "task", responseMode: "message", delivered: true },
  { kind: "message", responseMode: "native", delivered: false },
] as const)(
  "$kind delivery to an idle seat with an open $responseMode question: delivered $delivered",
  async ({ kind, responseMode, delivered }) => {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-async-question-")),
    );
    NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "test");
    ensureProjectBoards(root, [{ id: "p", title: "Project" }]);
    const profile = JSON.parse(NodeFS.readFileSync(NodePath.join(root, "board-view.json"), "utf8"));
    const store = new BoardStore({ path: profile.projects[0].database });
    try {
      store.register([
        { id: "author", title: "Author" },
        { id: "owner", title: "Builder" },
      ]);
      bindTaskMembers(store, "p", [
        { actor: "author", nativeThreadId: "author" },
        { actor: "owner", nativeThreadId: "owner" },
      ]);
      installRosterSchema(store);
      const completedAt = "2026-11-01T04:09:35.000Z";
      const snapshot = {
        snapshotSequence: 1,
        projects: [{ id: "p", title: "Project" }],
        threads: [
          {
            id: "owner",
            projectId: "p",
            title: "Builder",
            modelSelection: { instanceId: "codex", model: "test" },
            archivedAt: null,
            latestUserMessageAt: "2026-11-01T04:06:00.000Z",
            latestTurn: {
              turnId: "old-turn",
              state: "completed",
              requestedAt: "2026-11-01T04:06:00.000Z",
              startedAt: "2026-11-01T04:06:01.000Z",
              completedAt,
            },
            hasPendingApprovals: false,
            hasPendingUserInput: true,
            backgroundLiveness: null,
            session: { status: "ready", activeTurnId: null, updatedAt: completedAt },
          },
        ],
      } as unknown as OrchestrationShellSnapshot;
      const activities = [
        {
          kind: "user-input.requested",
          payload: {
            requestId: "question-1",
            ...(responseMode === "message" ? { responseMode: "message" } : {}),
          },
        },
      ];
      const dispatched: string[] = [];
      const sql = (() => Effect.succeed([])) as unknown as SqlClient.SqlClient;
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const service = yield* make;
            yield* service.prepare;
            if (kind === "message")
              sendMessage(
                store,
                { actor: "author", projectId: "p", memberIds: ["author", "owner"] },
                { to: "owner", body: "Queued behind the question" },
              );
            else
              assignTask(
                store,
                { actor: "author", projectId: "p", memberIds: ["author", "owner"] },
                { key: "queued-task", id: "queued-task", owner: "owner", title: "Queued task", body: "Do it" },
              );
            expect(yield* service.wakeThread(ThreadId.make("owner"))).toEqual({
              started: delivered,
            });
            expect(dispatched).toEqual(
              delivered ? ["thread.user-input.dismiss", "thread.turn.start"] : [],
            );
          }),
        ).pipe(
          Effect.provideService(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: root }),
          Effect.provideService(ProjectionSnapshotQuery, {
            getShellSnapshot: () => Effect.succeed(snapshot),
            getThreadDetailSnapshot: () =>
              Effect.succeed(Option.some({ thread: { activities } })),
          } as unknown as ProjectionSnapshotQuery["Service"]),
          Effect.provideService(OrchestrationEngineService, {
            bootSequence: 10,
            dispatch: (command: { type: string }) =>
              Effect.sync(() => {
                dispatched.push(command.type);
                return { sequence: 1 };
              }),
          } as unknown as OrchestrationEngineService["Service"]),
          Effect.provideService(ProviderService, {
            listSessions: () => Effect.succeed([]),
            getInstanceInfo: () => Effect.succeed({ enabled: true }),
            getTurnlessToolReadiness: () => Effect.succeed({ state: "verified" }),
          } as unknown as ProviderService["Service"]),
          Effect.provideService(ServerSettingsService, {} as ServerSettingsService["Service"]),
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.provide(NodeServices.layer),
        ),
      );
    } finally {
      store.close();
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

effectIt.effect("0349 review: the loop relays the plain refusal reason across linked Boards", () =>
  Effect.gen(function* () {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-linked-bounce-")),
    );
    const projects = [{ id: "p", title: "Source" }, { id: "q", title: "Destination" }];
    NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "test");
    ensureProjectBoards(root, projects.slice(0, 1));
    const catalogPath = NodePath.join(root, "board-view.json");
    const profile = JSON.parse(NodeFS.readFileSync(catalogPath, "utf8"));
    const local = new BoardStore({ path: profile.projects[0].database });
    const remotePath = NodePath.join(root, "boards", "q.sqlite");
    const remote = new BoardStore({ path: remotePath });
    installWorkSchema(remote);
    profile.projects.push({ projectId: "q", title: "Destination", database: remotePath });
    NodeFS.writeFileSync(catalogPath, JSON.stringify(profile));
    try {
      const snapshot = { snapshotSequence: 1, projects, threads: [] } as unknown as OrchestrationShellSnapshot;
      const sql = (() => Effect.succeed([])) as unknown as SqlClient.SqlClient;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* make;
          yield* service.prepare;
          local.register([{ id: "author", title: "Author" }]);
          remote.register([{ id: "owner", title: "Recipient" }]);
          const { id } = sendLinkedMessage(
          local,
          remote,
          {
            link: "synthetic",
            to: "owner",
            sender: { actor: "author", standIn: "linked-author", projectId: "p", title: "Author" },
            recipient: { actor: "owner", standIn: "linked-owner", projectId: "q", title: "Recipient" },
          },
          { title: "Synthetic report", body: "Report details" },
        );
        bounceMessage(remote, id, "Expected a value with a length of at most 120000");
          yield* service.fix("reload:p");
          const body = local.get(`turnless-message-bounce:${id}`).body;
          expect(body).toContain("the turn was too long for the agent to accept");
          expect(body).not.toContain("Expected a value");
        }),
      ).pipe(
        Effect.provideService(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: root }),
        Effect.provideService(ProjectionSnapshotQuery, {
          getShellSnapshot: () => Effect.succeed(snapshot),
        } as unknown as ProjectionSnapshotQuery["Service"]),
        Effect.provideService(OrchestrationEngineService, {
          bootSequence: 1,
        } as unknown as OrchestrationEngineService["Service"]),
        Effect.provideService(ProviderService, {
          listSessions: () => Effect.succeed([]),
        } as unknown as ProviderService["Service"]),
        Effect.provideService(ServerSettingsService, {} as ServerSettingsService["Service"]),
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.provide(NodeServices.layer),
      );
    } finally {
      remote.close();
      local.close();
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);

it("sends a held seat's outbox to another Board as that seat, once, and wakes nothing on its own", async () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-held-outbox-")),
  );
  NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "test");
  ensureProjectBoards(root, [{ id: "p", title: "Here" }]);
  const catalog = NodePath.join(root, "board-view.json");
  const profile = JSON.parse(NodeFS.readFileSync(catalog, "utf8"));
  profile.projects.push({
    ...profile.projects[0],
    projectId: "q",
    title: "There",
    database: NodePath.join(NodePath.dirname(profile.projects[0].database), "there.sqlite"),
  });
  NodeFS.writeFileSync(catalog, JSON.stringify(profile));
  const database = (id: string) =>
    profile.projects.find((project: { projectId: string }) => project.projectId === id).database as string;
  expect(database("p")).not.toBe(database("q"));
  const here = new BoardStore({ path: database("p") });
  const there = new BoardStore({ path: database("q") });
  installWorkSchema(there);
  setTaskProjectEnabled(there, "q", true);
  NodeFS.chmodSync(database("q"), 0o600);
  try {
    for (const [store, id, seats] of [
      [here, "p", ["seat", "near"]],
      [there, "q", ["far"]],
    ] as const) {
      store.register(seats.map((seat) => ({ id: seat, title: seat })));
      bindTaskMembers(store, id, seats.map((seat) => ({ actor: seat, nativeThreadId: seat })));
      installRosterSchema(store);
    }
    const at = new Date().toISOString();
    const snapshot = {
      snapshotSequence: 1,
      projects: [
        { id: "p", title: "Here" },
        { id: "q", title: "There" },
      ],
      threads: [
        ["seat", "p"],
        ["near", "p"],
        ["far", "q"],
      ].map(([id, projectId]) => ({
        id,
        projectId,
        title: id,
        modelSelection: { instanceId: "codex", model: "test" },
        archivedAt: null,
        latestUserMessageAt: null,
        latestTurn: null,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        backgroundLiveness: null,
        session: { status: "ready", activeTurnId: null, updatedAt: at },
      })),
    } as unknown as OrchestrationShellSnapshot;
    const folder = NodePath.join(root, "held-seats", "seat.outbox");
    NodeFS.mkdirSync(folder, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, "held-seats", "seat"), "");
    NodeFS.writeFileSync(NodePath.join(folder, "n1.json"), JSON.stringify({ to: "far", body: "From the new app" }));
    NodeFS.writeFileSync(NodePath.join(folder, "n2.json"), JSON.stringify({ to: "near", body: "Stays in the new app" }));
    const started: string[] = [];
    const tick = () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const service = yield* make;
            yield* service.prepare;
            yield* service.fix("reload:p");
          }),
        ).pipe(
          Effect.provideService(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: root }),
          Effect.provideService(ProjectionSnapshotQuery, {
            getShellSnapshot: () => Effect.succeed(snapshot),
            getArchivedShellSnapshot: () => Effect.succeed({ ...snapshot, threads: [] }),
          } as unknown as ProjectionSnapshotQuery["Service"]),
          Effect.provideService(OrchestrationEngineService, {
            bootSequence: 10,
            dispatch: (command: { type: string; threadId: string }) =>
              Effect.sync(() => {
                if (command.type === "thread.turn.start") started.push(command.threadId);
                return { sequence: 1 };
              }),
          } as unknown as OrchestrationEngineService["Service"]),
          Effect.provideService(ProviderService, {
            listSessions: () => Effect.succeed([]),
            getInstanceInfo: () => Effect.succeed({ enabled: true }),
            getTurnlessToolReadiness: () => Effect.succeed({ state: "verified" }),
          } as unknown as ProviderService["Service"]),
          Effect.provideService(ServerSettingsService, {} as ServerSettingsService["Service"]),
          Effect.provideService(SqlClient.SqlClient, (() => Effect.succeed([])) as unknown as SqlClient.SqlClient),
          Effect.provide(NodeServices.layer),
        ),
      );
    await tick();
    const answer = NodePath.join(folder, "n1.sent.json");
    const { id } = JSON.parse(NodeFS.readFileSync(answer, "utf8")) as { id: string };
    expect(there.get(id)).toMatchObject({ author: "turnless-link:seat", body: "From the new app" });
    expect(here.get(id)).toMatchObject({ author: "seat", body: "From the new app" });
    expect(JSON.parse(NodeFS.readFileSync(NodePath.join(folder, "n2.refused.json"), "utf8"))).toEqual({
      error: "to must be the full id of a character on another Board",
    });
    expect(started.filter((threadId) => threadId !== "far")).toEqual([]);
    // The answer was lost (a crash right after sending): the same file is the same message.
    NodeFS.rmSync(answer);
    await tick();
    expect(JSON.parse(NodeFS.readFileSync(answer, "utf8"))).toEqual({ id });
    expect(
      there.db.prepare<{ n: number }>("SELECT count(*) AS n FROM messages WHERE author='turnless-link:seat'").get(),
    ).toEqual({ n: 1 });
  } finally {
    here.close();
    there.close();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
