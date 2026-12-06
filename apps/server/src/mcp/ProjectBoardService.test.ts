// @effect-diagnostics anyUnknownInErrorContext:off - refusal assertions flip an intentionally opaque tool-result channel.
// @effect-diagnostics preferSchemaOverJson:off - fixtures inspect exact serialized local config and storage.
// @effect-diagnostics nodeBuiltinImport:off - the fixture exercises the real SQLite boundary.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { BoardStore, openExistingBoardStore } from "@turnless/board-engine";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  make,
  mapStoreFailure,
  ProjectBoardService,
  ROSTER_ADMINISTRATORS_FILE,
  type ProjectBoardScope,
} from "./ProjectBoardService.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { readSkillVersion, skillCommand } from "./toolkits/board/skills.ts";
import { threadRename } from "./toolkits/board/threadRename.ts";
import * as ServerSettings from "../serverSettings.ts";
import { installWorkSchema } from "../../../../turnless/modules/coordination/work-schema.mjs";
import {
  assignHumanTask,
  disposeTask,
  setTaskProjectEnabled,
} from "../../../../turnless/modules/coordination/tasks.mjs";
import {
  beginDelivery,
  bindDeliveryTurn,
  bounceMessage,
} from "../../../../turnless/modules/coordination/delivery.mjs";
import {
  linkBounces,
  markLinkBounceRelayed,
  relayLinkBounce,
} from "../../../../turnless/modules/coordination/messages.mjs";
import { workspaceDirName } from "../coordination/workspaceDir.ts";
import { MESSAGE_LINK_FILE } from "./MessageLink.ts";
import { bindTaskMembers } from "../../../../turnless/modules/coordination/tasks.mjs";
import { ISSUES_ONLY_POINTER } from "./issuesOnly.ts";

const now = "2099-09-16T00:00:00.000Z";
const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const projectC = ProjectId.make("project-c");
const sourceThreadId = ThreadId.make("import:codex:legacy-source");
const targetThreadId = ThreadId.make("thread-target");
const otherThreadId = ThreadId.make("thread-other-board");

function thread(id: ThreadId, projectId: ProjectId, title: string): OrchestrationThreadShell {
  return {
    id,
    projectId,
    title,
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
  };
}

function fixture({ includeOtherBoard = true } = {}) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "project-board-mcp-")),
  );
  NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "synthetic\n", {
    mode: 0o600,
  });
  const sharedDatabase = NodePath.join(root, "shared.sqlite");
  const otherDatabase = NodePath.join(root, "other.sqlite");
  const shared = new BoardStore({ path: sharedDatabase });
  shared.register([
    { id: "legacy-source", title: "Legacy Source" },
    { id: "departed", title: "Departed Agent" },
  ]);
  shared.post({
    id: "historical",
    title: "Historical handoff",
    body: "Preserve this result after its author leaves.",
    author: "departed",
    recipients: ["legacy-source"],
    requestOwner: "legacy-source",
  });
  installWorkSchema(shared);
  shared.db
    .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
    .run(projectA, sourceThreadId);
  shared.db
    .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
    .run(projectB, targetThreadId);
  shared.close();
  if (includeOtherBoard) new BoardStore({ path: otherDatabase }).close();
  NodeFS.writeFileSync(
    NodePath.join(root, "board-view.json"),
    JSON.stringify({
      version: "turnless.board-view.v2",
      projects: [
        { projectId: projectA, title: "A", database: sharedDatabase },
        { projectId: projectB, title: "B", database: sharedDatabase },
        ...(includeOtherBoard ? [{ projectId: projectC, title: "C", database: otherDatabase }] : []),
      ],
    }),
    { mode: 0o600 },
  );
  const threads = [
    thread(sourceThreadId, projectA, "Source"),
    thread(targetThreadId, projectB, "Target"),
    ...(includeOtherBoard ? [thread(otherThreadId, projectC, "Other")] : []),
  ];
  const scope = (
    invokingThreadId: ThreadId,
    projectId: ProjectId,
    currentThreads = threads,
  ): ProjectBoardScope => ({ invokingThreadId, projectId, threads: currentThreads });
  return { root, sharedDatabase, threads, scope };
}

function queryFor(
  readThreads: () => ReadonlyArray<OrchestrationThreadShell>,
  projectIds: ReadonlyArray<ProjectId> = [],
  workspaceRoot?: string,
) {
  return {
    getArchivedShellSnapshot: () =>
      Effect.succeed({
        threads: readThreads().filter((t) => t.archivedAt !== null),
        projects: [],
        snapshotSequence: 1,
        updatedAt: now,
      }),
    getThreadDetailSnapshot: () => Effect.succeed(Option.none()),
    getShellSnapshot: () =>
      Effect.succeed({
        snapshotSequence: 1,
        projects: projectIds.map((id) => ({ id, title: id, workspaceRoot })),
        threads: readThreads(),
        updatedAt: now,
      }),
  } as unknown as ProjectionSnapshotQuery["Service"];
}

it.layer(Layer.mergeAll(NodeServices.layer, ServerSettings.layerTest()))(
  "ProjectBoardService",
  (it) => {
    it.effect("239 review: an outer Board COMMIT refusal restores a skill save", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const service = yield* make(
            f.root,
            queryFor(() => f.threads, [projectA, projectB], f.root),
          );
          const scope = f.scope(sourceThreadId, projectA);
          const repo = yield* service.skillRepo!(scope);
          const save = (request: { command: string } & Record<string, unknown>) =>
            skillCommand(scope, request).pipe(Effect.provideService(ProjectBoardService, service));
          const before = yield* save({
            command: "skills.create", key: "create", name: "film", text: "Check the cut.",
          });
          const head = () => NodeChildProcess.execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
          const previousHead = head();
          const db = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
          try {
            db.db.exec(`
              CREATE TABLE skill_test_parent (id INTEGER PRIMARY KEY);
              CREATE TABLE skill_test_child (parent INTEGER REFERENCES skill_test_parent(id)
                DEFERRABLE INITIALLY DEFERRED);
              CREATE TRIGGER refuse_skill_commit AFTER INSERT ON turnless_skill_versions
              WHEN NEW.version = 2 BEGIN INSERT INTO skill_test_child VALUES (1); END;
            `);
            const update = {
              command: "skills.update", key: "update", skill: "film",
              text: "Check every cut.", reason: "Clarify the instructions.",
            };
            const refused = yield* save(update).pipe(Effect.flip);
            expect(String(refused.cause)).toContain("FOREIGN KEY constraint failed");
            expect(head(), "A refused outer COMMIT leaves Git HEAD at the prior version").toBe(previousHead);
            const main = NodePath.join(repo, "film", "SKILL.md");
            expect(NodeFS.readFileSync(main, "utf8")).toBe("Check the cut.");
            const after = yield* readSkillVersion(scope, { skill: "film" }).pipe(
              Effect.provideService(ProjectBoardService, service),
            );
            expect(after).toMatchObject({ version: 1, commit: previousHead });
            expect(before).toMatchObject({ version: 1, commit: previousHead });
            db.db.exec("INSERT INTO skill_test_parent VALUES (1)");
            expect(yield* save(update)).toMatchObject({ version: 2 });
            expect(NodeFS.readFileSync(main, "utf8")).toBe("Check every cut.");
          } finally {
            db.close();
          }
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect("task completion writes a manifest into only that task's scratch folder", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const db = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
          setTaskProjectEnabled(db, projectA, true);
          setTaskProjectEnabled(db, projectB, true);
          db.close();
          const service = yield* make(
            f.root,
            queryFor(() => f.threads, [projectA, projectB], f.root),
          );
          f.threads[1] = {
            ...f.threads[1]!,
            session: {
              threadId: targetThreadId,
              status: "running",
              providerName: "codex",
              runtimeMode: "approval-required",
              activeTurnId: "manifest-run" as never,
              lastError: null,
              updatedAt: now,
            },
          };
          const task = yield* service.execute(f.scope(sourceThreadId, projectA), {
            command: "task.assign",
            summary: "Complete the assigned task.",
            id: "manifest-fixture",
            key: "assign-manifest-fixture",
            owner: targetThreadId,
            title: "Record manifest",
            body: "Write task artifacts.",
          });
          expect(task.result).toMatchObject({ state: "queued" });

          const deliveryStore = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
          try {
            expect(beginDelivery(deliveryStore, "task:manifest-fixture:1")).not.toBeNull();
            expect(bindDeliveryTurn(deliveryStore, "task:manifest-fixture:1", "manifest-run")).toBe(
              true,
            );
          } finally {
            deliveryStore.close();
          }

          yield* service.execute(f.scope(targetThreadId, projectB), {
            command: "task.dispose",
            summary: "Record the task update.",
            id: "manifest-fixture",
            key: "finish-manifest-fixture",
            expectedVersion: 1,
            disposition: "done",
            result:
              "Created Bundle.AppImage (SHA-256 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef).",
          });
          const manifestPath = NodePath.join(
            f.root,
            workspaceDirName(),
            "work",
            "manifest-fixture",
            "manifest.json",
          );
          const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as {
            taskId: string;
            title: string;
            owner: string;
            finalState: string;
            result: string;
            artifacts: Array<{ name: string; sha256: string }>;
          };
          expect(manifest).toMatchObject({
            taskId: "manifest-fixture",
            title: "Record manifest",
            owner: targetThreadId,
            finalState: "done",
            artifacts: [
              {
                name: "Bundle.AppImage",
                sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
              },
            ],
          });
          expect(manifest.result).toContain("Created Bundle.AppImage");
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect("scheduled task ids with colons still dispose when no manifest path is valid", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const db = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
          setTaskProjectEnabled(db, projectA, true);
          setTaskProjectEnabled(db, projectB, true);
          db.close();
          const service = yield* make(
            f.root,
            queryFor(() => f.threads, [projectA, projectB], f.root),
          );
          f.threads[1] = {
            ...f.threads[1]!,
            session: {
              threadId: targetThreadId,
              status: "running",
              providerName: "codex",
              runtimeMode: "approval-required",
              activeTurnId: "scheduled-manifest-run" as never,
              lastError: null,
              updatedAt: now,
            },
          };
          const scheduledId = "schedule:op-heartbeat-hourly:26:2026-10-18T10:00:00.000Z";
          const task = yield* service.execute(f.scope(sourceThreadId, projectA), {
            command: "task.assign",
            summary: "Complete the assigned task.",
            id: scheduledId,
            key: "assign-scheduled-manifest-fixture",
            owner: targetThreadId,
            title: "Scheduled task",
            body: "Scheduled disposal regression.",
          });
          expect(task.result).toMatchObject({ state: "queued" });

          const deliveryStore = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
          try {
            expect(beginDelivery(deliveryStore, `task:${scheduledId}:1`)).not.toBeNull();
            expect(
              bindDeliveryTurn(deliveryStore, `task:${scheduledId}:1`, "scheduled-manifest-run"),
            ).toBe(true);
          } finally {
            deliveryStore.close();
          }

          const disposed = yield* service.execute(f.scope(targetThreadId, projectB), {
            command: "task.dispose",
            summary: "Record the task update.",
            id: scheduledId,
            key: "finish-scheduled-manifest-fixture",
            expectedVersion: 1,
            disposition: "done",
            result: "Scheduled task disposed.",
          });
          expect(disposed.result).toMatchObject({ state: "done" });
          expect(
            NodeFS.existsSync(NodePath.join(f.root, ".fray", "work", scheduledId, "manifest.json")),
          ).toBe(false);
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect(
      "an authenticated owner thread can close with missing, stale or ended turn projections",
      () =>
        Effect.gen(function* () {
          for (const snapshot of ["running", "missing", "different", "completed"]) {
            const f = fixture();
            try {
              const db = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
              setTaskProjectEnabled(db, projectA, true);
              setTaskProjectEnabled(db, projectB, true);
              db.close();
              const service = yield* make(
                f.root,
                queryFor(() => f.threads, [projectA, projectB], f.root),
              );
              const turnId = "delivered-turn-with-stale-session";
              f.threads[1] = {
                ...f.threads[1]!,
                latestTurn:
                  snapshot === "missing"
                    ? null
                    : {
                        turnId: TurnId.make(turnId),
                        state: snapshot === "completed" ? "completed" : "running",
                        requestedAt: now,
                        startedAt: now,
                        completedAt: null,
                        assistantMessageId: null,
                      },
                session: {
                  threadId: targetThreadId,
                  status: "running",
                  providerName: "codex",
                  runtimeMode: "approval-required",
                  activeTurnId: snapshot === "different" ? TurnId.make("other-turn") : null,
                  lastError: null,
                  updatedAt: now,
                },
              };
              const task = yield* service.execute(f.scope(sourceThreadId, projectA), {
                command: "task.assign",
                summary: "Complete the assigned task.",
                id: "stale-active-turn-projection",
                key: "assign-stale-active-turn-projection",
                owner: targetThreadId,
                title: "Finish delivered work",
                body: "Dispose through the delivered running turn.",
              });
              expect(task.result).toMatchObject({ state: "queued" });

              const deliveryStore = openExistingBoardStore({
                path: f.sharedDatabase,
                readOnly: false,
              });
              try {
                const eventId = "task:stale-active-turn-projection:1";
                expect(beginDelivery(deliveryStore, eventId)).not.toBeNull();
                expect(bindDeliveryTurn(deliveryStore, eventId, turnId)).toBe(true);
              } finally {
                deliveryStore.close();
              }

              const refused = yield* service
                .execute(f.scope(sourceThreadId, projectA), {
                  command: "task.dispose",
                  id: "stale-active-turn-projection",
                  key: "assigner-cannot-park",
                  summary: "Wait for the artifact.",
                  expectedVersion: 1,
                  disposition: "waiting",
                  nextAction: "Inspect the outside artifact when it arrives.",
                })
                .pipe(Effect.result);
              expect(refused._tag).toBe("Failure");
              if (refused._tag === "Failure")
                expect(refused.failure.detail).toBe("Only the assigned owner may dispose work");

              const disposed = yield* service.execute(f.scope(targetThreadId, projectB), {
                command: "task.dispose",
                summary: "Record the task update.",
                id: "stale-active-turn-projection",
                key: "finish-stale-active-turn-projection",
                expectedVersion: 1,
                disposition: "done",
                result: "Finished from the delivered turn.",
              });
              expect(disposed.result).toMatchObject({ state: "done" });
            } finally {
              NodeFS.rmSync(f.root, { recursive: true, force: true });
            }
          }
        }),
    );

    it.effect(
      "the checked table permits a verified administrator close of another assigner's work",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            const setup = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
            try {
              setup.register([{ id: targetThreadId, title: "Builder" }]);
              installWorkSchema(setup);
              setTaskProjectEnabled(setup, projectA, true);
              setTaskProjectEnabled(setup, projectB, true);
              assignHumanTask(
                setup,
                projectB,
                {
                  id: "admin-verified-close",
                  key: "assign-admin-verified-close",
                  owner: targetThreadId,
                  title: "Inspect the artifact",
                  body: "Return a verified result.",
                },
                { memberIds: [targetThreadId] },
              );
            } finally {
              setup.close();
            }
            const service = yield* make(
              f.root,
              queryFor(() => f.threads),
            ).pipe(
              Effect.provide(ServerSettings.layerTest({ rosterAdministrators: [sourceThreadId] })),
            );
            const request = {
              command: "task.dispose" as const,
              id: "admin-verified-close",
              key: "admin-close",
              expectedVersion: 1,
              summary: "The artifact is verified.",
              disposition: "done" as const,
              result: "The administrator verified the artifact.",
            };
            const closed = yield* service.execute(f.scope(sourceThreadId, projectA), request);
            expect(closed.result).toMatchObject({
              state: "done",
              version: 2,
              result: request.result,
            });
            expect(
              (yield* service.execute(f.scope(sourceThreadId, projectA), request)).result,
            ).toEqual(closed.result);
            const duplicate = yield* service
              .execute(f.scope(sourceThreadId, projectA), {
                ...request,
                key: "fresh-admin-close",
                expectedVersion: 2,
              })
              .pipe(Effect.result);
            expect(duplicate._tag).toBe("Failure");
            if (duplicate._tag === "Failure") expect(duplicate.failure.code).toBe("work_conflict");
          } finally {
            NodeFS.rmSync(f.root, { recursive: true, force: true });
          }
        }),
    );

    it.effect("schedule local times and specific validation reasons cross the Board boundary", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const db = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
          setTaskProjectEnabled(db, projectA, true);
          db.close();
          const service = yield* make(
            f.root,
            queryFor(() => f.threads),
          );
          const scope = f.scope(sourceThreadId, projectA);
          const request = {
            command: "schedule.create" as const,
            key: "local-schedule",
            id: "local-schedule",
            owner: sourceThreadId,
            title: "Report",
            body: "Authorized schedule test",
            timezone: "Asia/Singapore",
            at: "2099-10-18T10:00",
          };
          const made = yield* service.execute(scope, request);
          expect(made).toMatchObject({ result: { nextAt: "2099-10-18T02:00:00.000Z" } });
          for (const [patch, detail] of [
            [{ at: "invalid" }, "One-time date must be an ISO date-time"],
            [{ timezone: "invalid" }, "Schedule timezone must be a valid IANA timezone"],
            [{ at: "", cron: "bad cron spec goes here" }, "Invalid five-field cron expression"],
            [{ at: "2020-10-18T10:00" }, "A new schedule must start in the future"],
            [{ body: "" }, "body is required"],
          ] as const) {
            const refused = yield* service
              .execute(scope, { ...request, key: "bad-schedule", id: "bad-schedule", ...patch })
              .pipe(Effect.flip);
            expect(refused.detail).toContain(detail);
            expect(refused.code).toBe("work_conflict");
          }
          expect(mapStoreFailure(new Error("Limit must be 1–100")).detail).toBe(
            "Limit must be 1–100",
          );
          // System errors name their code, never their message.
          const storage = mapStoreFailure(
            Object.assign(new Error("Private storage/runtime detail"), { code: "SQLITE_IOERR" }),
          );
          expect(storage.code).toBe("storage_failed");
          expect(storage.detail).toBe("The project Board operation failed: system error SQLITE_IOERR");
          // A code error names its type and the function that threw, never its message.
          const bug = mapStoreFailure(
            Object.assign(new TypeError("Private detail"), {
              stack: "TypeError: Private detail\n    at memberLine (file:///x/onboarding.mjs:64:9)",
            }),
          );
          expect(bug.detail).toBe(
            "The project Board operation failed: internal TypeError in memberLine; this is a Turnless bug, so report it to your administrator",
          );
          expect(bug.detail).not.toContain("Private");
          // Message text shaped like a frame is not a frame; an unnamed top frame names none.
          const posing = new SyntaxError("Private\n    at posing (x)");
          posing.stack = `${posing.name}: ${posing.message}\n    at Object.<anonymous> (file:///x.mjs:1:1)\n    at caller (file:///x.mjs:2:2)`;
          expect(mapStoreFailure(posing).detail).toBe(
            "The project Board operation failed: internal SyntaxError; this is a Turnless bug, so report it to your administrator",
          );
          const bare = new RangeError("Private");
          delete bare.stack;
          expect(mapStoreFailure(bare).detail).toBe(
            "The project Board operation failed: internal RangeError; this is a Turnless bug, so report it to your administrator",
          );
          // A plain validation error nobody mapped explains itself.
          const plain = mapStoreFailure(new Error("where must be text of at most 2000 characters"));
          expect(plain.code).toBe("storage_failed");
          expect(plain.detail).toBe(
            "The project Board operation failed: where must be text of at most 2000 characters",
          );
          const rule = mapStoreFailure(
            new Error("Only company administrators can record rules; they are the company basics"),
          );
          expect(rule.code).toBe("permission_denied");
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );
    it.effect("a roster administrator pauses a schedule it neither created nor owns", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const db = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
          setTaskProjectEnabled(db, projectA, true);
          setTaskProjectEnabled(db, projectB, true);
          db.close();
          const service = yield* make(
            f.root,
            queryFor(() => f.threads),
          ).pipe(
            Effect.provide(ServerSettings.layerTest({ rosterAdministrators: [sourceThreadId] })),
          );
          yield* service.execute(f.scope(targetThreadId, projectB), {
            command: "schedule.create",
            key: "worker-schedule",
            id: "worker-schedule",
            owner: targetThreadId,
            title: "Report",
            body: "Worker's own schedule",
            timezone: "Asia/Singapore",
            at: "2099-10-18T10:00",
          });
          const paused = yield* service.execute(f.scope(sourceThreadId, projectA), {
            command: "schedule.update",
            key: "admin-pause",
            id: "worker-schedule",
            expectedVersion: 1,
            state: "paused",
          });
          expect(paused).toMatchObject({ result: { state: "paused" } });
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );
    it.effect("Turnless replies omit the repeated members list", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const db = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
          setTaskProjectEnabled(db, projectA, true);
          setTaskProjectEnabled(db, projectB, true);
          db.close();
          const service = yield* make(
            f.root,
            queryFor(() => f.threads),
          );
          const scope = f.scope(sourceThreadId, projectA);
          for (const request of [
            { command: "list" as const },
            { command: "roster.list" as const },
            { command: "message" as const, to: targetThreadId, body: "Hello" },
            {
              command: "task.assign" as const,
              summary: "Complete the assigned task.",
              id: "lean-task",
              key: "lean-task",
              owner: targetThreadId,
              title: "Work",
              body: "Work",
            },
            { command: "task.get" as const, id: "lean-task" },
          ]) {
            const reply = yield* service.execute(scope, request);
            expect(reply).not.toHaveProperty("members");
            if (request.command === "roster.list") expect(reply).toHaveProperty("result.members");
          }
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );
    it.effect("an issues-only Board refuses messages, tasks, meetings and outcomes, pointing to issues", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const db = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
          setTaskProjectEnabled(db, projectA, true);
          db.close();
          const service = yield* make(
            f.root,
            queryFor(() => f.threads),
          );
          const scope = f.scope(sourceThreadId, projectA);
          const writeIssues = (config: unknown) => {
            NodeFS.mkdirSync(NodePath.join(f.root, "company"), { recursive: true });
            NodeFS.writeFileSync(
              NodePath.join(f.root, "company", "issues.json"),
              JSON.stringify(config),
              { mode: 0o600 },
            );
          };
          writeIssues({ issuesOnly: true });
          expect(yield* service.issuesOnly!(projectA)).toBe(true);
          for (const request of [
            { command: "message" as const, to: targetThreadId, body: "Hello" },
            { command: "message" as const, to: "team" as const, body: "Hello all" },
            { command: "list" as const },
            { command: "inbox" as const },
            {
              command: "task.assign" as const,
              summary: "Complete the assigned task.",
              id: "refused-task",
              key: "refused-task",
              owner: targetThreadId,
              title: "Work",
              body: "Work",
            },
            { command: "outcome.list" as const },
          ]) {
            const refused = yield* service.execute(scope, request).pipe(Effect.flip);
            expect(refused.detail).toContain(ISSUES_ONLY_POINTER);
          }
          // Everything else still works.
          const roster = yield* service.execute(scope, { command: "roster.list" as const });
          expect(roster).toHaveProperty("result.members");
          // Off again: messages go through.
          writeIssues({ issuesOnly: false });
          expect(yield* service.issuesOnly!(projectA)).toBe(false);
          const sent = yield* service.execute(scope, {
            command: "message" as const,
            to: targetThreadId,
            body: "Hello",
          });
          expect(sent).toHaveProperty("result");
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );
    it.effect("plain chats can call Turnless and be enrolled, but cannot be targeted", () =>
      Effect.gen(function* () {
        const f = fixture();
        const plain = ThreadId.make("plain-chat");
        f.threads.push(thread(plain, projectA, "Personal chat"));
        try {
          const db = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
          setTaskProjectEnabled(db, projectA, true);
          setTaskProjectEnabled(db, projectB, true);
          db.close();
          const service = yield* make(
            f.root,
            queryFor(() => f.threads),
          ).pipe(
            Effect.provide(ServerSettings.layerTest({ rosterAdministrators: [sourceThreadId] })),
          );
          const caller = f.scope(sourceThreadId, projectA);
          const own = f.scope(plain, projectA);
          const roster = yield* service.execute(own, { command: "roster.list" });
          expect(JSON.stringify(roster)).not.toContain("plain-chat");
          yield* service.notes(own, { command: "notes.write", text: "Personal notes" });
          yield* service.execute(own, {
            command: "message",
            to: targetThreadId,
            body: "Hello from a person",
          });
          for (const request of [
            { command: "message" as const, to: plain, body: "Cannot target this" },
            {
              command: "task.assign" as const,
              summary: "Complete the assigned task.",
              id: "plain-task",
              key: "plain-task",
              owner: plain,
              title: "No",
              body: "No",
            },
          ]) {
            expect((yield* service.execute(caller, request).pipe(Effect.result))._tag).toBe(
              "Failure",
            );
          }
          yield* service.execute(caller, {
            command: "roster.put",
            key: "enrol-plain",
            id: plain,
            expectedVersion: 0,
            role: "worker",
            reportsTo: sourceThreadId,
            lifecycle: "active",
            aliases: [],
          });
          yield* service.execute(caller, { command: "message", to: plain, body: "Welcome" });
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );
    it.effect(
      "Inbox delegates are retired: a configured delegate can't read or answer the user's To-dos",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          const config = NodePath.join(f.root, "inbox-delegates.json");
          try {
            const setup = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
            installWorkSchema(setup);
            setTaskProjectEnabled(setup, projectA, true);
            setTaskProjectEnabled(setup, projectB, true);
            setup.close();
            const service = yield* make(
              f.root,
              queryFor(() => f.threads),
            );
            yield* service.execute(f.scope(targetThreadId, projectB), { command: "schedule.list" });
            const store = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
            try {
              assignHumanTask(
                store,
                projectB,
                {
                  id: "delegate-question",
                  key: "assign-human",
                  owner: targetThreadId,
                  title: "Choose an adapter",
                  body: "Use the existing adapter?",
                },
                { memberIds: [targetThreadId] },
              );
              store.db
                .prepare("UPDATE turnless_tasks SET state='working' WHERE id=?")
                .run("delegate-question");
              disposeTask(
                store,
                { actor: targetThreadId, projectId: projectB },
                {
                  id: "delegate-question",
                  key: "wait-human",
                  expectedVersion: 1,
                  disposition: "waiting",
                  question: "Use the existing adapter?",
                  answerer: "human",
                },
              );
            } finally {
              store.close();
            }
            const caller = f.scope(sourceThreadId, projectA);
            // Even when listed as a delegate (an agent never answers for the user).
            NodeFS.writeFileSync(
              config,
              JSON.stringify({ version: 1, delegates: [sourceThreadId] }),
              { mode: 0o600 },
            );
            expect(yield* service.execute(caller, { command: "inbox" })).toEqual({ result: [] });
            const answered = yield* service
              .execute(caller, {
                command: "task.answer",
                id: "delegate-question",
                key: "delegate-answer",
                expectedVersion: 2,
                questionId: "question:delegate-question:2",
                answer: "Use the existing adapter",
              })
              .pipe(Effect.result);
            expect(answered._tag).toBe("Failure");
          } finally {
            NodeFS.rmSync(f.root, { recursive: true, force: true });
          }
        }),
    );
    it.effect(
      "a roster administrator can record the human answer but another seat cannot",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          f.threads[0] = { ...f.threads[0]!, title: "Operator" };
          const questionId = "question:admin-answer-todo:2";
          try {
            const setup = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
            try {
              setup.register([{ id: targetThreadId, title: "Builder" }]);
              installWorkSchema(setup);
              setTaskProjectEnabled(setup, projectA, true);
              setTaskProjectEnabled(setup, projectB, true);
              assignHumanTask(
                setup,
                projectB,
                {
                  id: "admin-answer-todo",
                  key: "assign-admin-answer-todo",
                  owner: targetThreadId,
                  title: "Expo approval",
                  body: "Wait for Alex's approval in chat.",
                },
                { memberIds: [targetThreadId] },
              );
              const question = {
                id: questionId,
                answerer: "human",
                text: "Approve the Expo release?",
              };
              setup.db
                .prepare(
                  "UPDATE turnless_tasks SET state='waiting',version=2,question=? WHERE id=?",
                )
                .run(JSON.stringify(question), "admin-answer-todo");
            } finally {
              setup.close();
            }
            const service = yield* make(
              f.root,
              queryFor(() => f.threads),
            ).pipe(
              Effect.provide(ServerSettings.layerTest({ rosterAdministrators: [sourceThreadId] })),
            );
            const request = {
              command: "task.answer" as const,
              id: "admin-answer-todo",
              key: "answer-from-non-admin",
              expectedVersion: 2,
              questionId,
              answer: "  Approved in chat, verbatim.  ",
            };
            const refused = yield* service
              .execute(f.scope(targetThreadId, projectB), request)
              .pipe(Effect.result);
            expect(refused._tag).toBe("Failure");
            if (refused._tag === "Failure")
              expect(refused.failure.detail).toBe("Not the requested answerer");

            const answered = yield* service.execute(f.scope(sourceThreadId, projectA), {
              ...request,
              key: "answer-from-admin",
            });
            expect(answered.result).toMatchObject({
              state: "queued",
              lastAnswer: "  Approved in chat, verbatim.  ",
              lastAnswerBy: { title: "Human via Operator", for: "human" },
            });
          } finally {
            NodeFS.rmSync(f.root, { recursive: true, force: true });
          }
        }),
    );
    it.effect(
      "message refusals reach callers and cross-project messages run in the recipient project",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            const setup = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
            installWorkSchema(setup);
            setup.close();
            const archivedId = ThreadId.make("archived-agent");
            f.threads.push({ ...thread(archivedId, projectA, "Archived"), archivedAt: now });
            {
              const db = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
              db.db
                .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'archived',0)")
                .run(projectA, archivedId);
              db.db
                .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
                .run(projectC, otherThreadId);
              db.close();
            }
            const service = yield* make(
              f.root,
              queryFor(() => f.threads),
            );
            const scope = f.scope(sourceThreadId, projectA);
            for (const [to, reason] of [
              ["missing", "unknown member"],
              [archivedId, "archived"],
              [otherThreadId, "another Board"],
            ] as const) {
              const denied = yield* service
                .execute(scope, { command: "message", to, body: "Hi" })
                .pipe(Effect.flip);
              expect(denied.detail).toContain(reason);
            }
            const sent = yield* service.execute(scope, {
              command: "message",
              to: targetThreadId,
              body: "Hello target",
            });
            expect(sent).toMatchObject({ result: { to: targetThreadId, delivery: "queued" } });
            const store = openExistingBoardStore({ path: f.sharedDatabase, readOnly: true });
            try {
              expect(
                store.db.prepare("SELECT project_id FROM turnless_message_deliveries").get(),
              ).toMatchObject({ project_id: projectB });
            } finally {
              store.close();
            }
          } finally {
            NodeFS.rmSync(f.root, { recursive: true, force: true });
          }
        }),
    );
    it.effect("0494-61 each Board uses its own issue lead and nothing crosses Boards", () =>
      Effect.gen(function* () {
        const f = fixture();
        const cLead = ThreadId.make("thread-c-lead");
        const writeIssues = (config: unknown) => {
          NodeFS.mkdirSync(NodePath.join(f.root, "company"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(f.root, "company", "issues.json"),
            JSON.stringify(config),
            { mode: 0o600 },
          );
        };
        try {
          f.threads.push(thread(cLead, projectC, "C Lead"));
          const other = new BoardStore({ path: NodePath.join(f.root, "other.sqlite") });
          installWorkSchema(other);
          for (const id of [otherThreadId, cLead])
            other.db
              .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
              .run(projectC, id);
          other.close();
          const service = yield* make(
            f.root,
            queryFor(() => f.threads),
          );
          const open = { command: "issue.open" as const, title: "Card fails", body: "made up" };
          const wakes = (database: string) => {
            const db = openExistingBoardStore({ path: database, readOnly: true });
            try {
              return db.db
                .prepare(
                  "SELECT recipient FROM turnless_message_deliveries WHERE message_id LIKE 'turnless-issue-wake:%'",
                )
                .all() as ReadonlyArray<{ recipient: string }>;
            } finally {
              db.close();
            }
          };
          const otherDb = NodePath.join(f.root, "other.sqlite");
          const asC = f.scope(otherThreadId, projectC);
          const leadC = f.scope(cLead, projectC);

          // Old file: one default lead on the first Board. Board C is refused plainly.
          writeIssues({ lead: sourceThreadId });
          const refused = yield* service.execute(asC, { ...open, key: "k0" }).pipe(Effect.flip);
          expect(refused.detail).toContain("No issue lead for this Board");
          expect(refused.detail).toContain("has no entry for it");
          expect(refused.detail).toContain("company/issues.json");
          expect(refused.detail).toContain(`"boards":{"${projectC}":`);
          expect(wakes(f.sharedDatabase)).toEqual([]);
          expect(wakes(otherDb)).toEqual([]);
          // The first Board still works unchanged with the old file.
          const old = yield* service.execute(f.scope(targetThreadId, projectB), { ...open, key: "k1" });
          expect(old).toMatchObject({ result: { number: 1 } });
          expect(wakes(f.sharedDatabase).length).toBe(1);

          // Per-Board map: Board C gets its own lead; the default stays for A and B.
          writeIssues({ lead: sourceThreadId, boards: { [projectC]: cLead } });
          const opened = yield* service.execute(asC, { ...open, key: "k2" });
          expect(opened).toMatchObject({ result: { number: 1, owner: null } });
          expect(wakes(otherDb).map((x) => x.recipient)).toHaveLength(1);
          expect(wakes(f.sharedDatabase).length).toBe(1); // nothing new on the first Board
          const assigned = yield* service.execute(leadC, {
            command: "issue.assign",
            key: "k3",
            issue: 1,
            owner: otherThreadId,
            rank: 1,
          });
          expect(assigned).toMatchObject({ result: { number: 1 } });
          yield* service.execute(asC, { command: "issue.comment", key: "k4", issue: 1, body: "hi" });
          const listed = yield* service.execute(asC, { command: "issue.list", state: "all" });
          expect(JSON.stringify(listed)).toContain("Card fails");
          yield* service.execute(asC, { command: "issue.close", key: "k5", issue: 1, body: "done" });
          expect(wakes(f.sharedDatabase).length).toBe(1);
          // A map without the default: a Board with no entry is refused, C still works.
          writeIssues({ boards: { [projectC]: cLead } });
          const noEntry = yield* service
            .execute(f.scope(targetThreadId, projectB), { ...open, key: "k7" })
            .pipe(Effect.flip);
          expect(noEntry.detail).toContain("No issue lead for this Board");
          expect(noEntry.detail).toContain("a roster administrator adds");
          yield* service.execute(asC, { ...open, key: "k8" });
          // A bad entry (not a string) makes the file invalid for everyone, closed.
          writeIssues({ boards: { [projectC]: 5 } });
          const invalid = yield* service.execute(asC, { ...open, key: "k9" }).pipe(Effect.flip);
          expect(invalid.code).toBe("permission_denied");
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );
    it.effect("R61 review: a boards entry never reads or wakes across Boards", () =>
      Effect.gen(function* () {
        const f = fixture();
        const cLead = ThreadId.make("thread-c-lead");
        const writeIssues = (config: unknown) => {
          NodeFS.mkdirSync(NodePath.join(f.root, "company"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(f.root, "company", "issues.json"),
            JSON.stringify(config),
            { mode: 0o600 },
          );
        };
        try {
          f.threads.push(thread(cLead, projectC, "C Lead"));
          const other = new BoardStore({ path: NodePath.join(f.root, "other.sqlite") });
          installWorkSchema(other);
          for (const id of [otherThreadId, cLead])
            other.db
              .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
              .run(projectC, id);
          other.close();
          const service = yield* make(
            f.root,
            queryFor(() => f.threads),
          );
          const wakes = (database: string) => {
            const db = openExistingBoardStore({ path: database, readOnly: true });
            try {
              return (
                db.db
                  .prepare(
                    "SELECT recipient FROM turnless_message_deliveries WHERE message_id LIKE 'turnless-issue-wake:%'",
                  )
                  .all() as ReadonlyArray<{ recipient: string }>
              ).map((x) => x.recipient);
            } finally {
              db.close();
            }
          };
          const otherDb = NodePath.join(f.root, "other.sqlite");
          const asC = f.scope(otherThreadId, projectC);
          const asB = f.scope(targetThreadId, projectB);
          const open = (key: string, title: string) => ({
            command: "issue.open" as const,
            key,
            title,
            body: "made up",
          });

          // R61-1: Board C's entry names a seat on the A/B Board: refused, nobody woken anywhere.
          writeIssues({ boards: { [projectC]: sourceThreadId } });
          const r1 = yield* service.execute(asC, open("r1", "C one")).pipe(Effect.flip);
          expect(r1.detail).toContain(
            "its boards entry names import:codex:legacy-source, which is on another Board",
          );
          expect(r1.detail).toContain(`"boards":{"${projectC}":`);
          expect(wakes(otherDb)).toEqual([]);
          expect(wakes(f.sharedDatabase)).toEqual([]);

          // R61-2: an entry keyed by A's project naming C's seat: B (same Board as A) is refused.
          writeIssues({ boards: { [projectA]: cLead } });
          const r2 = yield* service.execute(asB, open("r2", "B one")).pipe(Effect.flip);
          expect(r2.detail).toContain("its boards entry names thread-c-lead, which is on another Board");
          expect(r2.detail).toContain(`"boards":{"${projectA}":`);
          expect(wakes(otherDb)).toEqual([]);
          expect(wakes(f.sharedDatabase)).toEqual([]);

          // R61-3: default + C entry: B uses the default lead (on its own Board), C uses its own.
          writeIssues({ lead: sourceThreadId, boards: { [projectC]: cLead } });
          yield* service.execute(asB, open("r3", "Acme private bug"));
          const sharedAfterB = wakes(f.sharedDatabase);
          expect(sharedAfterB).toHaveLength(1);
          expect(wakes(otherDb)).toEqual([]);
          yield* service.execute(asC, open("r4", "Other private bug"));
          const otherAfterC = wakes(otherDb);
          expect(otherAfterC).toHaveLength(1);
          expect(wakes(f.sharedDatabase)).toEqual(sharedAfterB);

          // R61-4: neither Board lists or reads the other's issues.
          const listC = JSON.stringify(
            yield* service.execute(asC, { command: "issue.list", state: "all" }),
          );
          const listB = JSON.stringify(
            yield* service.execute(asB, { command: "issue.list", state: "all" }),
          );
          expect(listC).toContain("Other private bug");
          expect(listC).not.toContain("Acme private bug");
          expect(listB).toContain("Acme private bug");
          expect(listB).not.toContain("Other private bug");
          const readC = JSON.stringify(
            yield* service.execute(asC, { command: "issue.read", issue: 1 }),
          );
          expect(readC).not.toContain("Acme private bug");

          // R61-5: C's lead cannot be named as an owner from the B Board, nor B's seats from C.
          const r5 = yield* service
            .execute(asB, { ...open("r5", "x"), owner: cLead })
            .pipe(Effect.flip);
          expect(r5.detail.length).toBeGreaterThan(0);
          expect(wakes(otherDb)).toEqual(otherAfterC);
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );
    it.effect("0494-61 the issue-lead refusal keeps its cause and entry inside the 300-character cut", () =>
      Effect.gen(function* () {
        const f = fixture();
        const projectD = ProjectId.make("d0d0d0d0-0000-4000-8000-0000000000d0");
        const caller = ThreadId.make("d1d1d1d1-0000-4000-8000-0000000000d1");
        const gone = ThreadId.make("d2d2d2d2-0000-4000-8000-0000000000d2");
        const ghost = ThreadId.make("d3d3d3d3-0000-4000-8000-0000000000d3");
        const aLead = ThreadId.make("a1a1a1a1-0000-4000-8000-0000000000a1");
        const prefix = "The project Board operation failed: ";
        const writeIssues = (config: unknown) => {
          NodeFS.mkdirSync(NodePath.join(f.root, "company"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(f.root, "company", "issues.json"),
            JSON.stringify(config),
            { mode: 0o600 },
          );
        };
        try {
          for (const id of [projectD, caller, gone, ghost, aLead]) expect(id.length).toBe(36);
          NodeFS.writeFileSync(
            NodePath.join(f.root, "board-view.json"),
            JSON.stringify({
              version: "turnless.board-view.v2",
              projects: [
                { projectId: projectA, title: "A", database: f.sharedDatabase },
                { projectId: projectB, title: "B", database: f.sharedDatabase },
                { projectId: projectD, title: "D", database: NodePath.join(f.root, "other.sqlite") },
              ],
            }),
            { mode: 0o600 },
          );
          f.threads.push(
            thread(aLead, projectA, "A Lead"),
            thread(caller, projectD, "D Caller"),
            { ...thread(gone, projectD, "D Gone"), archivedAt: now },
          );
          {
            const shared = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
            shared.db
              .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
              .run(projectA, aLead);
            shared.close();
            const other = new BoardStore({ path: NodePath.join(f.root, "other.sqlite") });
            installWorkSchema(other);
            for (const [id, lifecycle] of [
              [caller, "active"],
              [gone, "archived"],
            ] as const)
              other.db
                .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,?,0)")
                .run(projectD, id, lifecycle);
            other.close();
          }
          const service = yield* make(
            f.root,
            queryFor(() => f.threads),
          );
          const asD = f.scope(caller, projectD);
          const refusedWith = (key: string) =>
            service
              .execute(asD, { command: "issue.open", key, title: "Card fails", body: "made up" })
              .pipe(
                Effect.flip,
                Effect.map((failed) => {
                  expect(failed.detail.startsWith(prefix)).toBe(true);
                  const seen = failed.detail.slice(prefix.length);
                  // A text that hit the cut is exactly 300 characters long.
                  expect(seen.length).toBeLessThan(300);
                  expect(seen.startsWith("No issue lead for this Board: ")).toBe(true);
                  expect(seen).toContain(`"boards":{"${projectD}":"<seat id on this Board>"}`);
                  expect(seen).toContain("company/issues.json");
                  return seen;
                }),
              );
          const entry = (id: ThreadId) => `its boards entry names ${id}, which is `;

          // No entry for this Board: the default lead (a seat on another Board) is named.
          writeIssues({ lead: aLead });
          expect(yield* refusedWith("n1")).toContain(
            `has no entry for it, and the default lead ${aLead} is on another Board`,
          );
          // No issues.json at all: the Board has no issue lead.
          NodeFS.rmSync(NodePath.join(f.root, "company", "issues.json"));
          expect(yield* refusedWith("n2")).toContain("a roster administrator adds");
          // An entry naming a seat on another Board.
          writeIssues({ lead: aLead, boards: { [projectD]: aLead } });
          expect(yield* refusedWith("n3")).toContain(`${entry(aLead)}on another Board`);
          // An entry naming an archived seat.
          writeIssues({ boards: { [projectD]: gone } });
          expect(yield* refusedWith("n4")).toContain(`${entry(gone)}archived`);
          // An entry naming an unknown seat.
          writeIssues({ boards: { [projectD]: ghost } });
          expect(yield* refusedWith("n5")).toContain(`${entry(ghost)}unknown`);
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );
    {
      it.effect("settings roster authority applies to every company Board", () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            const setup = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
            installWorkSchema(setup);
            setup.close();
            const service = yield* make(
              f.root,
              queryFor(() => f.threads),
            ).pipe(
              Effect.provide(ServerSettings.layerTest({ rosterAdministrators: [sourceThreadId] })),
            );
            const request = {
              command: "roster.put" as const,
              key: "settings-admin",
              id: sourceThreadId,
              expectedVersion: 0,
              role: "Company administrator",
              reportsTo: "owner",
              lifecycle: "active" as const,
              aliases: [],
            };
            {
              const result = yield* service.execute(f.scope(sourceThreadId, projectA), request);
              expect(result).toMatchObject({
                result: { id: sourceThreadId, reportsTo: "owner", version: 1 },
              });
              const denied = yield* service
                .execute(f.scope(targetThreadId, projectB), {
                  ...request,
                  key: "not-admin",
                  expectedVersion: 1,
                })
                .pipe(Effect.flip);
              expect(denied.code).toBe("permission_denied");
            }
          } finally {
            NodeFS.rmSync(f.root, { recursive: true, force: true });
          }
        }),
      );
    }
    it.effect("administrators manage administrators through MCP, never leaving none", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const service = yield* make(
            f.root,
            queryFor(() => f.threads),
          ).pipe(
            Effect.provide(ServerSettings.layerTest({ rosterAdministrators: [sourceThreadId] })),
          );
          const admin = f.scope(sourceThreadId, projectA);
          const member = f.scope(targetThreadId, projectB);
          expect(yield* service.admins(member, { command: "admins" })).toEqual({
            administrators: [sourceThreadId],
            changed: false,
          });
          const denied = yield* service
            .admins(member, {
              command: "admins.set",
              key: "k1",
              threadId: targetThreadId,
              admin: true,
            })
            .pipe(Effect.flip);
          expect(denied.code).toBe("permission_denied");
          expect(
            yield* service.admins(admin, {
              command: "admins.set",
              key: "k2",
              threadId: targetThreadId,
              admin: true,
            }),
          ).toMatchObject({ changed: true });
          const file = NodePath.join(f.root, "roster-administrators.json");
          expect(NodeFS.statSync(file).mode & 0o777).toBe(0o600);
          expect(
            ((yield* service.admins(member, { command: "admins" })) as { administrators: string[] })
              .administrators,
          ).toEqual(expect.arrayContaining([sourceThreadId, targetThreadId]));
          // Settings-based administrators can be removed through Turnless.
          expect(
            yield* service.admins(admin, {
              command: "admins.set",
              key: "k3",
              threadId: sourceThreadId,
              admin: false,
            }),
          ).toMatchObject({ changed: true, administrators: [targetThreadId] });
          const settings = yield* ServerSettings.ServerSettingsService;
          expect((yield* settings.getSettings).rosterAdministrators).toEqual([]);
          const cannotRemoveLast = yield* service
            .admins(f.scope(targetThreadId, projectB), {
              command: "admins.set",
              key: "k4",
              threadId: targetThreadId,
              admin: false,
            })
            .pipe(Effect.flip);
          expect(cannotRemoveLast.code).toBe("work_conflict");
          expect(
            yield* service.admins(f.scope(targetThreadId, projectB), { command: "admins" }),
          ).toMatchObject({ administrators: [targetThreadId] });
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect("removes a stale listed ID absent from the active seat snapshot", () =>
      Effect.gen(function* () {
        const f = fixture();
        const staleId = "agent-archived-or-removed";
        try {
          NodeFS.writeFileSync(
            NodePath.join(f.root, ROSTER_ADMINISTRATORS_FILE),
            JSON.stringify({ version: 1, administrators: [sourceThreadId, staleId] }),
            { mode: 0o600 },
          );
          const service = yield* make(
            f.root,
            queryFor(() => f.threads),
          );
          expect(
            yield* service.admins(f.scope(sourceThreadId, projectA), {
              command: "admins.set",
              key: "remove-stale",
              threadId: staleId,
              admin: false,
            }),
          ).toMatchObject({ changed: true, administrators: [sourceThreadId] });
          const inactiveAdd = yield* service
            .admins(f.scope(sourceThreadId, projectA), {
              command: "admins.set",
              key: "add-stale",
              threadId: staleId,
              admin: true,
            })
            .pipe(Effect.flip);
          expect(inactiveAdd.code).toBe("source_unavailable");
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect("decisions and Board-record search cross the MCP boundary", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const service = yield* make(
            f.root,
            queryFor(() => f.threads),
          ).pipe(
            Effect.provide(ServerSettings.layerTest({ rosterAdministrators: [sourceThreadId] })),
          );
          const admin = f.scope(sourceThreadId, projectA);
          const member = f.scope(targetThreadId, projectB);
          const decision = {
            command: "decision.record",
            key: "example-domain",
            text: "example.invalid exists; use it.",
            decidedBy: "user",
            source: "the user in chat",
          } as const;
          // A member that is neither administrator nor owner can't record one.
          const denied = yield* service.execute(member, decision).pipe(Effect.flip);
          expect(denied.detail).toMatch(/administrators and owners/);
          expect(yield* service.execute(admin, decision)).toMatchObject({
            result: { id: "d-1", decidedBy: "the user", scope: "company" },
          });
          expect(yield* service.execute(member, { command: "decision.list" })).toMatchObject({
            result: { decisions: [{ id: "d-1", text: "example.invalid exists; use it." }] },
          });
          expect(
            yield* service.execute(member, { command: "history.search", query: "example.invalid" }),
          ).toMatchObject({ result: { results: [{ kind: "decision", id: "d-1" }] } });
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );

    it.effect(
      "everyone reads the company basics; only administrators replace them, within 4,000 characters",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            const service = yield* make(
              f.root,
              queryFor(() => f.threads),
            ).pipe(
              Effect.provide(ServerSettings.layerTest({ rosterAdministrators: [sourceThreadId] })),
            );
            const admin = f.scope(sourceThreadId, projectA);
            const member = f.scope(targetThreadId, projectB);
            expect(yield* service.company(member, { command: "company.read" })).toEqual({
              text: "",
              intro: "",
              rules: [],
              characters: 0,
              limit: 4000,
            });
            const denied = yield* service
              .company(member, { command: "company.write", text: "Mine now." })
              .pipe(Effect.flip);
            expect(denied.code).toBe("permission_denied");
            // A change reaches the current team as an announcement, not only future hires.
            expect(
              yield* service.company(admin, {
                command: "company.write",
                text: "Write plainly.",
                announce: "Write plainly.",
              }),
            ).toMatchObject({
              saved: true,
              characters: 14,
              limit: 4000,
              announced: { recipients: 1 },
            });
            expect(yield* service.company(member, { command: "company.read" })).toMatchObject({
              text: "Write plainly.",
            });
            expect(yield* service.companyText).toBe("Write plainly.");
            const tooLong = yield* service
              .company(admin, { command: "company.write", text: "x".repeat(4001) })
              .pipe(Effect.flip);
            expect(tooLong.code).toBe("work_conflict");
            expect(tooLong.detail).toMatch(/4001 characters; the limit is 4000.*Nothing was saved/);
            expect(yield* service.companyText).toBe("Write plainly.");
            expect(
              yield* service.company(admin, {
                command: "company.write",
                text: "x".repeat(4000),
                announce: false,
              }),
            ).toEqual({ saved: true, characters: 4000, limit: 4000 });
            expect((yield* service.companyText).length).toBe(4000);
          } finally {
            NodeFS.rmSync(f.root, { recursive: true, force: true });
          }
        }),
    );
    it.effect(
      "company basics are an intro plus rule decisions grouped by heading; a replacing rule changes them",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            const service = yield* make(
              f.root,
              queryFor(() => f.threads),
            ).pipe(
              Effect.provide(ServerSettings.layerTest({ rosterAdministrators: [sourceThreadId] })),
            );
            const admin = f.scope(sourceThreadId, projectA);
            const rule = (key: string, heading: string, text: string, replaces?: string) =>
              service.execute(admin, {
                command: "decision.record",
                key,
                text,
                decidedBy: "user",
                rule: true,
                heading,
                ...(replaces ? { replaces } : {}),
              });
            yield* service.company(admin, {
              command: "company.write",
              text: "We ship apps.",
              announce: false,
            });
            const first = (yield* rule("build-1", "How we build", "Build, try, swap.")).result;
            expect(first).toMatchObject({
              id: "d-1",
              rule: true,
              heading: "How we build",
              announced: { recipients: expect.any(Number) },
            });
            yield* rule("talk-1", "How we talk", "Write plainly.\n\nNo jargon.");
            const quiet = yield* service.execute(admin, {
              command: "decision.record",
              key: "build-2",
              text: "Test on the Boat.",
              decidedBy: "user",
              rule: true,
              heading: "How we build",
              announce: false,
            });
            expect(quiet.result).not.toHaveProperty("announced");
            const read = () =>
              service
                .company(admin, { command: "company.read" })
                .pipe(Effect.map((out) => out as { text: string; rules: unknown }));
            expect((yield* read()).text).toBe(
              "We ship apps.\n\n## How we build\n\nBuild, try, swap.\n\nTest on the Boat.\n\n## How we talk\n\nWrite plainly.\n\nNo jargon.",
            );
            // A replacing rule takes the old one's place; the old one drops out.
            yield* rule("build-1b", "How we build", "Build, try, swap, check.", "d-1");
            expect(yield* read()).toMatchObject({
              text: "We ship apps.\n\n## How we build\n\nBuild, try, swap, check.\n\nTest on the Boat.\n\n## How we talk\n\nWrite plainly.\n\nNo jargon.",
              rules: [
                { heading: "How we build", ids: ["d-4", "d-3"] },
                { heading: "How we talk", ids: ["d-2"] },
              ],
            });
            // Plain decisions aren't basics; with rules in place, company.write is the intro only.
            yield* service.execute(admin, {
              command: "decision.record",
              key: "plain",
              text: "Use Haiku.",
              decidedBy: "user",
            });
            expect((yield* read()).text).not.toContain("Haiku");
            const long = yield* service
              .company(admin, { command: "company.write", text: "x".repeat(601), announce: false })
              .pipe(Effect.flip);
            expect(long.detail).toMatch(/only the intro, at most 600/);
          } finally {
            NodeFS.rmSync(f.root, { recursive: true, force: true });
          }
        }),
    );
    it.effect("records a decision with any scope, source and announce", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const service = yield* make(
            f.root,
            queryFor(() => f.threads),
          ).pipe(
            Effect.provide(ServerSettings.layerTest({ rosterAdministrators: [sourceThreadId] })),
          );
          const admin = f.scope(sourceThreadId, projectA);
          let n = 0;
          // The Board's projects reach the command as a Set; a project scope is checked against it.
          for (const scope of [undefined, "company", "project", projectA])
            for (const source of [undefined, "the user in chat"])
              for (const announce of [undefined, true, false]) {
                n++;
                const out = yield* service.execute(admin, {
                  command: "decision.record",
                  key: `combo-${n}`,
                  text: `Decision ${n}.`,
                  decidedBy: "user",
                  ...(scope ? { scope } : {}),
                  ...(source ? { source } : {}),
                  ...(announce !== undefined ? { announce } : {}),
                });
                expect(out.result).toMatchObject({
                  id: `d-${n}`,
                  scope: scope === undefined || scope === "company" ? "company" : projectA,
                  source: source ?? null,
                });
              }
          // Left out, decidedBy is the calling seat's own call, the same as "self".
          const own = yield* service.execute(admin, {
            command: "decision.record",
            key: "own-call",
            text: "My own call.",
          });
          const self = yield* service.execute(admin, {
            command: "decision.record",
            key: "self-call",
            text: "Also my call.",
            decidedBy: "self",
          });
          expect((own.result as { decidedBy: string }).decidedBy).toBe(
            (self.result as { decidedBy: string }).decidedBy,
          );
          expect((own.result as { decidedBy: string }).decidedBy).not.toBe("the user");
          const other = yield* service
            .execute(admin, {
              command: "decision.record",
              key: "elsewhere",
              text: "Elsewhere.",
              decidedBy: "user",
              scope: "not-a-board-project",
            })
            .pipe(Effect.flip);
          expect(other.detail).toMatch(/scope must be company, project, or a project ID/);
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );
    it.effect(
      "agents read and replace only their own notes; administrators may read anyone's",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            const service = yield* make(
              f.root,
              queryFor(() => f.threads),
            ).pipe(
              Effect.provide(ServerSettings.layerTest({ rosterAdministrators: [sourceThreadId] })),
            );
            const target = f.scope(targetThreadId, projectB);
            expect(yield* service.notes(target, { command: "notes.read" })).toMatchObject({
              threadId: targetThreadId,
              text: "",
            });
            expect(
              yield* service.notes(target, {
                command: "notes.write",
                text: "Ship the signed build.",
              }),
            ).toMatchObject({ threadId: targetThreadId, saved: true, bytes: 22, limit: 16384 });
            expect(yield* service.notes(target, { command: "notes.read" })).toMatchObject({
              text: "Ship the signed build.",
            });
            // Another agent can't read them; an administrator can.
            const other = f.scope(otherThreadId, projectC);
            const denied = yield* service
              .notes(other, { command: "notes.read", threadId: targetThreadId })
              .pipe(Effect.flip);
            expect(denied.code).toBe("permission_denied");
            const admin = f.scope(sourceThreadId, projectA);
            expect(
              yield* service.notes(admin, { command: "notes.read", threadId: targetThreadId }),
            ).toMatchObject({ threadId: targetThreadId, text: "Ship the signed build." });
            // Writes always go to the caller's own notes.
            yield* service.notes(other, { command: "notes.write", text: "mine" });
            expect(yield* service.notes(target, { command: "notes.read" })).toMatchObject({
              text: "Ship the signed build.",
            });
            // Adding and removing lines also go to the caller's own notes.
            expect(
              yield* service.notes(target, { command: "notes.add", line: "Boat run green" }),
            ).toMatchObject({
              saved: true,
              added: expect.stringMatching(/^- \d{4}-\d{2}-\d{2} Boat run green$/),
            });
            expect(
              yield* service.notes(target, { command: "notes.remove", match: "Boat run" }),
            ).toMatchObject({ saved: true });
            const ambiguous = yield* service
              .notes(target, { command: "notes.remove", match: "absent" })
              .pipe(Effect.flip);
            expect(ambiguous.code).toBe("work_conflict");
            expect(
              yield* service.notes(target, { command: "notes.add", line: "x".repeat(5000) }),
            ).toMatchObject({ hint: expect.stringContaining("decision.record") });
            yield* service.notes(target, {
              command: "notes.write",
              text: "Ship the signed build.",
            });
            const tooBig = yield* service
              .notes(target, { command: "notes.write", text: "x".repeat(16_385) })
              .pipe(Effect.flip);
            expect(tooBig.code).toBe("work_conflict");
            expect(tooBig.detail).toMatch(
              /16385 bytes; the limit is 16384 bytes \(16 KB\).*Nothing was saved/,
            );
            expect(yield* service.notes(target, { command: "notes.read" })).toMatchObject({
              text: "Ship the signed build.",
            });
          } finally {
            NodeFS.rmSync(f.root, { recursive: true, force: true });
          }
        }),
    );

    it.effect(
      "roster metadata uses native authority and aliases preserve Board history and native team round trips",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          const operator = ThreadId.make("00000000-0000-4000-8000-0000000000ad");
          f.threads.push(thread(operator, projectA, "Operator 2"));
          // Authority is local deployment configuration, not a source constant.
          NodeFS.writeFileSync(
            NodePath.join(f.root, ROSTER_ADMINISTRATORS_FILE),
            JSON.stringify({ version: 1, administrators: [operator] }),
            { mode: 0o600 },
          );
          try {
            const setup = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
            installWorkSchema(setup);
            setup.db
              .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
              .run(projectA, operator);
            setTaskProjectEnabled(setup, projectA, true);
            setup.close();
            const service = yield* make(
              f.root,
              queryFor(() => f.threads),
            );
            const write = {
              command: "roster.put" as const,
              key: "roster-create",
              id: sourceThreadId,
              expectedVersion: 0,
              role: "Builder",
              reportsTo: operator,
              lifecycle: "active" as const,
              aliases: ["builder-alias"],
            };
            const denied = yield* service
              .execute(f.scope(sourceThreadId, projectA), write)
              .pipe(Effect.flip);
            expect(denied.message).toContain("configured roster administrators");
            const put = yield* service.execute(f.scope(operator, projectA), write);
            expect(put).toMatchObject({
              result: { id: sourceThreadId, role: "Builder", version: 1 },
            });
            const listed = yield* service.execute(f.scope(operator, projectA), {
              command: "roster.list",
            });
            expect(listed).toMatchObject({
              result: {
                schemaVersion: 1,
                members: expect.arrayContaining([
                  expect.objectContaining({
                    id: sourceThreadId,
                    aliases: ["builder-alias", "legacy-source"],
                  }),
                ]),
              },
            });
            const sharedPut = yield* service.execute(f.scope(operator, projectA), {
              ...write,
              id: targetThreadId,
              key: "roster-shared",
              aliases: ["shared-alias"],
            });
            expect(sharedPut).toMatchObject({
              result: { id: targetThreadId, projectId: projectB, reportsTo: operator },
            });
            const sharedList = yield* service.execute(f.scope(targetThreadId, projectB), {
              command: "roster.list",
            });
            expect(sharedList).toMatchObject({
              result: {
                attachedProjectIds: [projectA, projectB],
                members: expect.arrayContaining([
                  expect.objectContaining({
                    id: targetThreadId,
                    projectId: projectB,
                    aliases: ["shared-alias"],
                  }),
                  expect.objectContaining({ id: operator, projectId: projectA }),
                ]),
              },
            });
            const outside = yield* service
              .execute(f.scope(operator, projectA), {
                ...write,
                id: otherThreadId,
                key: "roster-outside",
                aliases: [],
              })
              .pipe(Effect.flip);
            expect(outside.message).toContain("native thread");
            const cycle = yield* service
              .execute(f.scope(operator, projectA), {
                ...write,
                id: operator,
                key: "roster-cycle",
                reportsTo: targetThreadId,
                aliases: [],
              })
              .pipe(Effect.flip);
            expect(cycle.message).toContain("cycle");
            yield* service.execute(f.scope(operator, projectA), {
              command: "task.assign",
              summary: "Complete the assigned task.",
              key: "alias-task",
              id: "alias-task",
              title: "Synthetic",
              body: "Do not send live",
              owner: "builder-alias",
            });
            const check = openExistingBoardStore({ path: f.sharedDatabase, readOnly: true });
            try {
              expect(check.get("alias-task").requestOwner).toBe("legacy-source");
              expect(check.get("historical").body).toBe(
                "Preserve this result after its author leaves.",
              );
            } finally {
              check.close();
            }
          } finally {
            NodeFS.rmSync(f.root, { recursive: true, force: true });
          }
        }),
    );
    it.effect.each([
      { catalogChange: "first read failed", to: "synthetic-alias" },
      { catalogChange: "first read failed", to: [targetThreadId, "synthetic-alias"] },
      { catalogChange: "local Board absent on second read", to: "synthetic-alias" },
    ])(
      "M2: requires full seat IDs after an incomplete catalog read (%j)",
      ({ catalogChange, to }) =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            const otherDatabase = NodePath.join(f.root, "other.sqlite");
            for (const [database, projectId, threadId] of [
              [f.sharedDatabase, projectB, targetThreadId],
              [otherDatabase, projectC, otherThreadId],
            ] as const) {
              const store = openExistingBoardStore({ path: database, readOnly: false });
              try {
                if (projectId === projectC) {
                  installWorkSchema(store);
                  store.db
                    .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
                    .run(projectId, threadId);
                }
                store.db
                  .prepare("INSERT INTO turnless_agent_aliases VALUES(?,?,?)")
                  .run(projectId, "synthetic-alias", threadId);
              } finally {
                store.close();
              }
            }
            const fileSystem = yield* FileSystem.FileSystem;
            const catalogPath = NodePath.join(f.root, "board-view.json");
            const peerOnlyCatalog = JSON.stringify({
              version: "turnless.board-view.v2",
              projects: [{ projectId: projectC, title: "C", database: otherDatabase }],
            });
            let catalogReads = 0;
            const transientFileSystem = FileSystem.FileSystem.of({
              ...fileSystem,
              readFileString: (path, encoding) => {
                if (path === catalogPath) {
                  catalogReads++;
                  if (catalogReads === 1 && catalogChange === "first read failed")
                    return Effect.succeed("{");
                  if (catalogReads === 2 && catalogChange === "local Board absent on second read")
                    return Effect.succeed(peerOnlyCatalog);
                }
                return fileSystem.readFileString(path, encoding);
              },
            });
            const service = yield* make(f.root, queryFor(() => f.threads)).pipe(
              Effect.provideService(FileSystem.FileSystem, transientFileSystem),
            );
            const refused = yield* service
              .execute(f.scope(sourceThreadId, projectA), {
                command: "message",
                to,
                body: "Test message",
              })
              .pipe(Effect.flip);

            expect(refused.detail).toContain("another Board's roster is unavailable");
            expect(catalogReads).toBeGreaterThan(1);
          } finally {
            NodeFS.rmSync(f.root, { recursive: true });
          }
        }),
    );

    it.effect("M2: an alias still sends when the catalog confirms a single Board", () =>
      Effect.gen(function* () {
        const f = fixture({ includeOtherBoard: false });
        try {
          const local = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
          try {
            local.db
              .prepare("INSERT INTO turnless_agent_aliases VALUES(?,?,?)")
              .run(projectB, "synthetic-recipient", targetThreadId);
          } finally {
            local.close();
          }
          const service = yield* make(f.root, queryFor(() => f.threads));
          const sent = yield* service.execute(f.scope(sourceThreadId, projectA), {
            command: "message",
            to: "synthetic-recipient",
            body: "Test message",
          });

          expect(sent.result).toMatchObject({ to: targetThreadId, delivery: "queued" });
        } finally {
          NodeFS.rmSync(f.root, { recursive: true });
        }
      }),
    );

    for (const [unavailable, invalidate] of [
      ["catalog database", (file: string) => NodeFS.unlinkSync(file)],
      ["Board roster", (file: string) => NodeFS.writeFileSync(file, "unreadable synthetic Board")],
    ] as const) {
      it.effect(`M2: an unavailable ${unavailable} refuses aliases while exact local addresses work`, () =>
        Effect.gen(function* () {
          const f = fixture();
          try {
            invalidate(NodePath.join(f.root, "other.sqlite"));
            const service = yield* make(f.root, queryFor(() => f.threads));
            const scope = f.scope(sourceThreadId, projectA);
            const local = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
            try {
              local.db
                .prepare("INSERT INTO turnless_agent_aliases VALUES(?,?,?)")
                .run(projectB, "synthetic-recipient", targetThreadId);
              local.db
                .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
                .run(projectC, otherThreadId);
            } finally {
              local.close();
            }
            const refused = yield* service
              .execute(scope, { command: "message", to: "synthetic-recipient", body: "Test message" })
              .pipe(Effect.flip);
            expect(refused.detail).toContain("another Board's roster is unavailable");
            const sent = yield* service.execute(scope, {
              command: "message",
              to: targetThreadId,
              body: "Test message",
            });
            expect(sent.result).toMatchObject({ to: targetThreadId, delivery: "queued" });
            const unavailableRecipient = yield* service
              .execute(scope, { command: "message", to: otherThreadId, body: "Test message" })
              .pipe(Effect.flip);
            expect(unavailableRecipient.detail).toContain("another Board's roster is unavailable");
          } finally {
            NodeFS.rmSync(f.root, { recursive: true });
          }
        }),
      );
    }

    it.effect("messages and replies cross between the Acme and Northwind Boards both ways", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const otherDatabase = NodePath.join(f.root, "other.sqlite");
          const other = openExistingBoardStore({ path: otherDatabase, readOnly: false });
          installWorkSchema(other);
          other.register([{ id: otherThreadId, title: "Northwind Chief of Staff" }]);
          other.db
            .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
            .run(projectC, otherThreadId);
          bindTaskMembers(other, projectC, [
            { actor: otherThreadId, nativeThreadId: otherThreadId },
          ]);
          other.close();
          NodeFS.writeFileSync(
            NodePath.join(f.root, "companies.json"),
            JSON.stringify({
              version: 1,
              companies: [
                {
                  id: "acme",
                  name: "Acme",
                  database: f.sharedDatabase,
                  basicsRoot: f.root,
                  projectIds: [projectA, projectB],
                  teams: [],
                },
                {
                  id: "northwind",
                  name: "Northwind",
                  database: otherDatabase,
                  basicsRoot: f.root,
                  projectIds: [projectC],
                  teams: [],
                },
              ],
            }),
            { mode: 0o600 },
          );
          // The configured pair keeps the names it goes by across.
          NodeFS.writeFileSync(
            NodePath.join(f.root, MESSAGE_LINK_FILE),
            JSON.stringify({
              version: 1,
              seats: [
                { threadId: sourceThreadId, title: "Acme Lead", alias: "acme-lead" },
                {
                  threadId: otherThreadId,
                  title: "Northwind Chief of Staff",
                  alias: "northwind-cos",
                },
              ],
            }),
            { mode: 0o600 },
          );
          const service = yield* make(
            f.root,
            queryFor(() => f.threads),
          );
          const operator = f.scope(sourceThreadId, projectA);
          const target = f.scope(targetThreadId, projectB);
          const cos = f.scope(otherThreadId, projectC);

          // Acme to Northwind, by name.
          const sent = (yield* service.execute(operator, {
            command: "message",
            to: "northwind-cos",
            body: "Test from the Operator",
          })).result as { id: string; to: string; delivery: string };
          expect(sent).toMatchObject({ to: otherThreadId, side: "Northwind", delivery: "queued" });
          const read = (database: string) =>
            openExistingBoardStore({ path: database, readOnly: true });
          let store = read(otherDatabase);
          expect(
            store.db
              .prepare(
                "SELECT recipient,project_id,sender_project_id,state FROM turnless_message_deliveries WHERE message_id=?",
              )
              .get(sent.id),
          ).toEqual({
            recipient: otherThreadId,
            project_id: projectC,
            sender_project_id: projectC,
            state: "queued",
          });
          // Only the text and the name cross; no ids from the sender's Board.
          expect(store.get(sent.id)).toMatchObject({
            author: "turnless-link:acme-lead",
            body: "Test from the Operator",
          });
          expect(
            store.db.prepare("SELECT 1 FROM recipients WHERE id=?").get(sourceThreadId),
          ).toBeUndefined();
          store.close();
          store = read(f.sharedDatabase);
          expect(store.get(sent.id)).toMatchObject({ author: "legacy-source" });
          expect(
            store.db
              .prepare("SELECT 1 FROM turnless_message_deliveries WHERE message_id=?")
              .get(sent.id),
          ).toBeUndefined();
          store.close();
          // A retry lands once.
          yield* service.execute(operator, {
            command: "message",
            to: "northwind-cos",
            body: "Test from the Operator",
          });
          // Northwind replies with no 'to'; it goes back across.
          const reply = (yield* service.execute(cos, {
            command: "message",
            parentId: sent.id,
            body: "Reply from the Chief of Staff",
          })).result as { id: string; to: string };
          expect(reply).toMatchObject({ to: sourceThreadId, side: "Acme" });
          store = read(f.sharedDatabase);
          expect(
            store.db
              .prepare(
                "SELECT recipient,project_id,state FROM turnless_message_deliveries WHERE message_id=?",
              )
              .get(reply.id),
          ).toEqual({ recipient: "legacy-source", project_id: projectA, state: "queued" });
          expect(store.get(reply.id)).toMatchObject({
            parentId: sent.id,
            author: "turnless-link:northwind-cos",
          });
          store.close();
          // And the Operator answers that reply, again with no 'to'.
          const back = (yield* service.execute(operator, {
            command: "message",
            parentId: reply.id,
            body: "Thanks",
          })).result as { id: string; to: string };
          expect(back).toMatchObject({ to: otherThreadId, side: "Northwind" });
          store = read(otherDatabase);
          expect(store.get(back.id)).toMatchObject({
            parentId: reply.id,
            author: "turnless-link:acme-lead",
          });
          expect(
            store.db.prepare("SELECT COUNT(*) AS n FROM turnless_message_deliveries").get(),
          ).toEqual({ n: 2 });
          store.close();

          // Any seat reaches any seat: an unconfigured Acme seat, and Northwind back by full id.
          const fromTarget = (yield* service.execute(target, {
            command: "message",
            to: otherThreadId,
            body: "Hello from Target",
          })).result as { id: string };
          store = read(otherDatabase);
          expect(store.get(fromTarget.id)).toMatchObject({ author: `turnless-link:${targetThreadId}` });
          expect(
            store.db.prepare("SELECT title FROM recipients WHERE id=?").get(`turnless-link:${targetThreadId}`),
          ).toEqual({ title: "Target (Acme)" });
          store.close();
          const toTarget = (yield* service.execute(cos, {
            command: "message",
            to: targetThreadId,
            body: "Hello Target",
          })).result as { id: string };
          expect(toTarget).toMatchObject({ to: targetThreadId, side: "Acme" });
          const targetReply = (yield* service.execute(target, {
            command: "message",
            parentId: toTarget.id,
            body: "Hello back",
          })).result as { id: string };
          expect(targetReply).toMatchObject({ to: otherThreadId, side: "Northwind" });
          store = read(f.sharedDatabase);
          expect(
            store.db
              .prepare("SELECT recipient,state FROM turnless_message_deliveries WHERE message_id=?")
              .get(toTarget.id),
          ).toEqual({ recipient: targetThreadId, state: "queued" });
          store.close();

          // A bounce on the recipient's Board reaches the sender on its own Board.
          let remote = openExistingBoardStore({ path: otherDatabase, readOnly: false });
          bounceMessage(remote, sent.id, "attempts used up");
          expect(linkBounces(remote)).toEqual([sent.id]);
          expect(relayLinkBounce(remote, sent.id)).toBe(false);
          let local = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
          expect(relayLinkBounce(local, sent.id)).toBe(true);
          markLinkBounceRelayed(remote, sent.id);
          expect(linkBounces(remote)).toEqual([]);
          expect(
            local.db
              .prepare(
                "SELECT recipient,project_id,state FROM turnless_message_deliveries WHERE message_id=?",
              )
              .get(`turnless-message-bounce:${sent.id}`),
          ).toEqual({ recipient: "legacy-source", project_id: projectA, state: "queued" });
          local.close();
          remote.close();

          const refusal = (scope: ProjectBoardScope, input: Record<string, unknown>) =>
            service.execute(scope, { command: "message", ...input } as never).pipe(
              Effect.flip,
              Effect.map((e) => e.message),
            );
          expect(
            yield* refusal(operator, { to: "northwind-cos", body: "Later", urgency: "fyi" }),
          ).toBe(
            "Message refused: messages to 'northwind-cos' wake the recipient; use normal or now",
          );
          expect(
            yield* refusal(operator, { to: ["northwind-cos", targetThreadId], body: "Hi" }),
          ).toBe("Message refused: send to 'northwind-cos' on its own, not in a list");
          expect(
            yield* refusal(operator, { to: "northwind-cos", parentId: "historical", body: "Hi" }),
          ).toBe(
            "Message refused: the reply target isn't a message between you and 'northwind-cos'",
          );
          // Ordinary messages on each Board are untouched.
          const plain = (yield* service.execute(operator, {
            command: "message",
            to: targetThreadId,
            body: "Local",
          })).result as { id: string; side?: string };
          expect(plain.side).toBeUndefined();
          const answer = (yield* service.execute(target, {
            command: "message",
            parentId: plain.id,
            body: "Local answer",
          })).result;
          expect(answer).not.toHaveProperty("side");
          // A seat that left is not guessed at.
          f.threads[2] = { ...f.threads[2]!, archivedAt: now };
          expect(yield* refusal(operator, { parentId: reply.id, body: "Hi" })).toBe(
            "Message refused: 'northwind-cos' isn't available right now",
          );
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );
    it.effect("administrators rename a character on another side; non-members and non-admins are refused", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const other = openExistingBoardStore({
            path: NodePath.join(f.root, "other.sqlite"),
            readOnly: false,
          });
          installWorkSchema(other);
          other.register([{ id: otherThreadId, title: "Northwind Chief of Staff" }]);
          other.db
            .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,'Chief of Staff',NULL,'active',0)")
            .run(projectC, otherThreadId);
          other.db
            .prepare("INSERT INTO turnless_agent_aliases VALUES(?,?,?)")
            .run(projectC, "ops", otherThreadId);
          other.close();
          const stray = thread(ThreadId.make("thread-stray"), projectC, "Stray");
          const threads = [...f.threads, stray];
          const query = {
            ...queryFor(() => threads),
            getThreadShellById: (id: ThreadId) =>
              Effect.succeed(Option.fromUndefinedOr(threads.find((t) => t.id === id))),
          } as unknown as ProjectionSnapshotQuery["Service"];
          const service = yield* make(f.root, query).pipe(
            Effect.provide(ServerSettings.layerTest({ rosterAdministrators: [sourceThreadId] })),
          );
          const commands: Array<{ type: string; threadId: string; title?: string }> = [];
          const rename = (actor: ThreadId, projectId: ProjectId, threadId: ThreadId) =>
            threadRename(f.scope(actor, projectId, threads), {
              command: "thread.rename",
              threadId,
              key: `rename-${actor}-${threadId}`,
              title: "Northwind Owner",
            }).pipe(
              Effect.provideService(ProjectBoardService, service),
              Effect.provideService(ProjectionSnapshotQuery, query),
              Effect.provideService(OrchestrationEngineService, {
                dispatch: (command: { type: string; threadId: string; title?: string }) => {
                  commands.push(command);
                  return Effect.succeed({ sequence: 1 });
                },
              } as unknown as OrchestrationEngineService["Service"]),
              Effect.result,
            );
          expect(yield* rename(sourceThreadId, projectA, otherThreadId)).toMatchObject({
            _tag: "Success",
            success: { threadId: otherThreadId, title: "Northwind Owner", changed: true, side: "C" },
          });
          expect(commands).toEqual([
            expect.objectContaining({
              type: "thread.meta.update",
              threadId: otherThreadId,
              title: "Northwind Owner",
            }),
          ]);
          expect(Object.keys(commands[0]!).toSorted()).toEqual(["commandId", "threadId", "title", "type"]);
          const strayOutcome = yield* rename(sourceThreadId, projectA, stray.id);
          expect(strayOutcome).toMatchObject({ _tag: "Failure", failure: { code: "cross_project" } });
          const memberOutcome = yield* rename(targetThreadId, projectB, otherThreadId);
          expect(memberOutcome).toMatchObject({
            _tag: "Failure",
            failure: { code: "permission_denied" },
          });
          expect(commands).toHaveLength(1);
          // The alias still reaches it.
          const listed = (yield* service.execute(f.scope(sourceThreadId, projectA, threads), {
            command: "roster.list",
          })).result as { members: ReadonlyArray<{ id: string; aliases: ReadonlyArray<string> }> };
          expect(listed.members).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ id: otherThreadId, aliases: expect.arrayContaining(["ops"]) }),
            ]),
          );
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );
    it.effect("a name on both Boards is refused; its full id works; roster.list shows sides", () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const otherDatabase = NodePath.join(f.root, "other.sqlite");
          const other = openExistingBoardStore({ path: otherDatabase, readOnly: false });
          installWorkSchema(other);
          other.register([{ id: otherThreadId, title: "Northwind Chief of Staff" }]);
          other.db
            .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,'Chief of Staff',NULL,'active',0)")
            .run(projectC, otherThreadId);
          other.db
            .prepare("INSERT INTO turnless_agent_aliases VALUES(?,?,?)")
            .run(projectC, "ops", otherThreadId);
          bindTaskMembers(other, projectC, [
            { actor: otherThreadId, nativeThreadId: otherThreadId },
          ]);
          other.close();
          const shared = openExistingBoardStore({ path: f.sharedDatabase, readOnly: false });
          shared.db
            .prepare("INSERT INTO turnless_agent_aliases VALUES(?,?,?)")
            .run(projectB, "ops", targetThreadId);
          shared.close();
          const service = yield* make(
            f.root,
            queryFor(() => f.threads),
          );
          const operator = f.scope(sourceThreadId, projectA);
          const refused = yield* service
            .execute(operator, { command: "message", to: "ops", body: "Hi" })
            .pipe(Effect.flip);
          expect(refused.code).toBe("cross_project");
          // No companies.json here: each side goes by its Board's first project.
          expect(refused.message).toBe(
            `Message refused: 'ops' is more than one character (Target on A: ${targetThreadId}; Other on C: ${otherThreadId}); use its full id`,
          );
          const sent = (yield* service.execute(operator, {
            command: "message",
            to: otherThreadId,
            body: "Hi by id",
          })).result;
          expect(sent).toMatchObject({ to: otherThreadId, side: "C" });
          const local = (yield* service.execute(operator, {
            command: "message",
            to: targetThreadId,
            body: "Hi locally",
          })).result;
          expect(local).toMatchObject({ to: targetThreadId });
          // Seen from Northwind, the same name is refused too.
          const fromOther = yield* service
            .execute(f.scope(otherThreadId, projectC), { command: "message", to: "ops", body: "Hi" })
            .pipe(Effect.flip);
          expect(fromOther.message).toMatch(/^Message refused: 'ops' is more than one character/);
          const listed = (yield* service.execute(operator, { command: "roster.list" })).result as {
            members: ReadonlyArray<{ id: string; side: string; aliases: ReadonlyArray<string> }>;
          };
          expect(listed.members).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ id: sourceThreadId, side: "A" }),
              expect.objectContaining({ id: targetThreadId, side: "A" }),
              expect.objectContaining({
                id: otherThreadId,
                side: "C",
                role: "Chief of Staff",
                aliases: expect.arrayContaining(["ops"]),
              }),
            ]),
          );
          // One Board only: no sides and nothing crosses.
          NodeFS.writeFileSync(
            NodePath.join(f.root, "board-view.json"),
            JSON.stringify({
              version: "turnless.board-view.v2",
              projects: [
                { projectId: projectA, title: "A", database: f.sharedDatabase },
                { projectId: projectB, title: "B", database: f.sharedDatabase },
              ],
            }),
            { mode: 0o600 },
          );
          const alone = (yield* service.execute(operator, { command: "roster.list" })).result as {
            members: ReadonlyArray<object>;
          };
          expect(alone.members.every((member) => !("side" in member))).toBe(true);
          expect(alone.members.some((member) => "id" in member && member.id === otherThreadId)).toBe(false);
          expect(
            (yield* service.execute(operator, { command: "message", to: "ops", body: "Solo" }))
              .result,
          ).toMatchObject({ to: targetThreadId });
        } finally {
          NodeFS.rmSync(f.root, { recursive: true, force: true });
        }
      }),
    );
  },
);
