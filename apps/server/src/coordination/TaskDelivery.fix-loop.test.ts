// @effect-diagnostics globalDate:off
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { BoardStore } from "@turnless/board-engine";
import type { OrchestrationShellSnapshot } from "@t3tools/contracts";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { expect, it } from "vite-plus/test";
import { ensureProjectBoards } from "../board/AutoProjectBoards.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { assignTask, bindTaskMembers } from "../../../../turnless/modules/coordination/tasks.mjs";
import {
  beginDelivery,
  nextDeliveries,
  startedDeliveries,
} from "../../../../turnless/modules/coordination/delivery.mjs";
import { installRosterSchema } from "../../../../turnless/modules/coordination/roster.mjs";
import { make } from "../coordination/TaskDelivery.ts";

for (const variant of [
  "starting",
  "held-ready",
  "person-failure",
  "transient-readiness",
  "serialized",
] as const)
  it("refuses a stale hung Restart while a NEW start is in flight (" + variant + ")", async () => {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hung-fix-probe-")),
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
      const checkedAt = Date.now();
      const currentAt = new Date(checkedAt).toISOString();
      const interruptedAt = new Date(checkedAt - 60_000).toISOString();
      const old = new Date(Date.now() - 30 * 60_000).toISOString();
      const thread: any = {
        modelSelection: { instanceId: "codex", model: "test" },
        id: "owner",
        projectId: "p",
        title: "Builder",
        archivedAt: null,
        latestUserMessageAt: old,
        latestTurn: {
          turnId: "T1",
          state: "running",
          requestedAt: old,
          startedAt: old,
          completedAt: null,
        },
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        backgroundLiveness: null,
        session: { status: "running", activeTurnId: "T1", updatedAt: old },
      };
      const snapshot = {
        snapshotSequence: 1,
        projects: [{ id: "p", title: "Project" }],
        threads: [thread],
      } as unknown as OrchestrationShellSnapshot;
      let shellReads = 0;
      let maxShellReads = 0;
      let phase: "hung" | "after" = "hung";
      const dispatched: Array<{ type: string; status: string }> = [];
      const sql: any = (parts: TemplateStringsArray, ..._values: unknown[]) =>
        Effect.sync(() => {
          const q = parts.join("?");
          if (variant === "person-failure" && q.includes('AS "safe"'))
            return [
              {
                commandId: "person",
                messageId: "person",
                activityId: "person-failed",
                createdAt: old,
                safe: null,
                toolReadiness: null,
                detail: "The app quit before this turn started",
              },
            ];
          if (q.includes("SELECT json_extract(payload_json,") && phase === "after")
            return [{ messageId: "retry" }];
          if (q.includes("FROM projection_turns") && q.includes("pending_message_id"))
            return phase === "hung"
              ? [{ turnId: "T1", state: "running", requestedAt: old, startedAt: old }]
              : [];
          if (q.includes("MAX(created_at) FROM projection_thread_activities"))
            return [{ activity: old, message: old, openToolSince: null }];
          if (q.includes("AS held FROM orchestration_events"))
            return variant === "held-ready" && phase === "after" ? [{ held: 1 }] : [];
          return [];
        });
      sql.unsafe = () => Effect.succeed([]);
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const service = yield* make;
            yield* service.prepare;
            assignTask(
              store,
              { actor: "author", projectId: "p", memberIds: ["author", "owner"] },
              { key: "w", id: "w", owner: "owner", title: "Work", body: "Do it" },
            );
            if (variant === "serialized") {
              yield* Effect.all([service.fix("reload:p"), service.fix("reload:p")], {
                concurrency: "unbounded",
              });
              expect(maxShellReads).toBe(1);
              return;
            }
            if (variant === "transient-readiness") {
              thread.session = { ...thread.session, status: "ready", activeTurnId: null };
              thread.latestTurn = null;
              thread.latestUserMessageAt = null;
              yield* service.fix("reload:p");
              expect(
                (yield* service.getStatus).problems.some((p) => p.fix?.id === "session:owner"),
              ).toBe(false);
              return;
            }
            if (variant === "person-failure") {
              thread.session = { ...thread.session, status: "stopped", activeTurnId: null };
              thread.latestTurn = null;
              yield* service.fix("reload:p");
              const task = store.db
                .prepare("SELECT state,retry_at FROM turnless_tasks WHERE id='w'")
                .get() as { state: string; retry_at: string | null };
              // The prior delivery is still started while the person-owned start
              // is in flight. NULL is the no-cooldown sentinel; it is not a date.
              expect(task).toEqual({ state: "working", retry_at: null });
              expect(nextDeliveries(store, "p")).toHaveLength(0);
              yield* service.fix("reload:p");
              expect(dispatched.some((d) => d.type === "thread.session.stop")).toBe(false);
              expect(
                store.db.prepare("SELECT state,retry_at FROM turnless_tasks WHERE id='w'").get(),
              ).toMatchObject({ state: "queued" });
              const retried = store.db.prepare("SELECT retry_at FROM turnless_tasks WHERE id='w'").get() as { retry_at: string | null };
              expect(retried.retry_at).not.toBeNull();
              expect(Date.parse(retried.retry_at!)).toBeGreaterThan(checkedAt);
              return;
            }
            beginDelivery(store, nextDeliveries(store, "p")[0]!.eventId);
            yield* service.fix("reload:p"); // one tick: the delivered turn T1 is hung -> requeued, interrupted, hung:owner set
            const status = yield* service.getStatus;
            const hung = status.problems.find((p) =>
              p.incident?.id.startsWith("delivery:hung:owner"),
            );
            expect(hung?.fix?.id).toBe("session:owner");
            expect(startedDeliveries(store, "p")).toHaveLength(0);
            // T1 was interrupted. A NEW start is now in flight: the person's message (or the retry) was requested,
            // the reactor is spawning the session ("starting"), or it is held for quota on a ready session.
            phase = "after";
            thread.latestTurn = {
              ...thread.latestTurn,
              state: "interrupted",
              completedAt: interruptedAt,
            };
            thread.latestUserMessageAt = currentAt;
            thread.session =
              variant === "starting"
                ? { status: "starting", activeTurnId: null, updatedAt: currentAt }
                : { status: "ready", activeTurnId: null, updatedAt: currentAt };
            const still = (yield* service.getStatus).problems.find((p) =>
              p.incident?.id.startsWith("delivery:hung:owner"),
            );
            expect(still).toBeDefined();
            const result = yield* service.fix("session:owner");
            expect(result.fixed).toBe(false);
            expect(dispatched.some((d) => d.type === "thread.session.stop")).toBe(false);
          }),
        ).pipe(
          Effect.provideService(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: root }),
          Effect.provideService(ProjectionSnapshotQuery, {
            getShellSnapshot: () =>
              Effect.gen(function* () {
                shellReads++;
                maxShellReads = Math.max(maxShellReads, shellReads);
                yield* Effect.sleep("5 millis");
                shellReads--;
                return snapshot;
              }),
          } as any),
          Effect.provideService(OrchestrationEngineService, {
            bootSequence: 0,
            dispatch: (command: { type: string }) =>
              Effect.sync(() => {
                dispatched.push({ type: command.type, status: thread.session.status });
                if (command.type === "thread.session.stop")
                  thread.session = { ...thread.session, status: "stopped" };
                return { sequence: 1 };
              }),
          } as any),
          Effect.provideService(ProviderService, {
            listSessions: () => Effect.succeed([]),
            getInstanceInfo: () => Effect.succeed({ enabled: true }),
            getTurnlessToolReadiness: () =>
              Effect.succeed(
                variant === "transient-readiness"
                  ? { state: "unavailable", reason: "Transient tool lookup" }
                  : { state: "verified" },
              ),
          } as any),
          Effect.provideService(ServerSettingsService, {} as any),
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.provide(NodeServices.layer),
        ),
      );
    } finally {
      store.close();
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
