// @effect-diagnostics anyUnknownInErrorContext:off - refusal assertions flip an intentionally opaque tool-result channel.
// @effect-diagnostics nodeBuiltinImport:off - the fixture exercises the real Board SQLite boundary.
// @effect-diagnostics globalErrorInEffectFailure:off - the fake engine refuses like the real one.
// @effect-diagnostics preferSchemaOverJson:off - the test reads the Board catalog file directly.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  ThreadId,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import { BoardStore, openExistingBoardStore } from "@turnless/board-engine";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  make,
  ProjectBoardService,
  ROSTER_ADMINISTRATORS_FILE,
} from "../../ProjectBoardService.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { projectCreate, projectCreateIds } from "./projectCreate.ts";
import { installWorkSchema } from "../../../../../../turnless/modules/coordination/work-schema.mjs";
import { setTaskProjectEnabled } from "../../../../../../turnless/modules/coordination/tasks.mjs";

const now = "2026-10-04T00:00:00.000Z";
const projectA = ProjectId.make("project-a");
const admin = ThreadId.make("00000000-0000-4000-8000-0000000000ad");
const owner = ThreadId.make("owner-thread");
const plain = ThreadId.make("plain-thread");

const thread = (id: ThreadId) =>
  ({
    id,
    projectId: projectA,
    title: id,
    modelSelection: { instanceId: "personal", model: "gpt" },
    archivedAt: null,
    session: null,
  }) as unknown as OrchestrationThreadShell;

function fixture() {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "project-")));
  NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "synthetic\n", { mode: 0o600 });
  const database = NodePath.join(root, "board.sqlite");
  const store = new BoardStore({ path: database });
  installWorkSchema(store);
  setTaskProjectEnabled(store, projectA, true);
  store.db
    .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,'owner',NULL,'active',1)")
    .run(projectA, owner);
  store.close();
  const catalog = NodePath.join(root, "board-view.json");
  NodeFS.writeFileSync(
    catalog,
    JSON.stringify({
      version: "turnless.board-view.v2",
      projects: [{ projectId: projectA, title: "A", database }],
    }),
    { mode: 0o600 },
  );
  NodeFS.writeFileSync(
    NodePath.join(root, ROSTER_ADMINISTRATORS_FILE),
    JSON.stringify({ version: 1, administrators: [admin] }),
    { mode: 0o600 },
  );
  const threads = [thread(admin), thread(owner), thread(plain)];
  const projects = new Map<string, OrchestrationProjectShell>();
  const receipts = new Set<string>();
  const commands: OrchestrationCommand[] = [];
  const query = {
    getShellSnapshot: () =>
      Effect.sync(() => ({
        snapshotSequence: 1,
        projects: [{ id: projectA, title: "A", workspaceRoot: root }],
        threads,
        updatedAt: now,
      })),
    getArchivedShellSnapshot: () =>
      Effect.sync(() => ({ snapshotSequence: 1, projects: [], threads: [], updatedAt: now })),
    getProjectShellById: (id: ProjectId) =>
      Effect.sync(() => Option.fromNullishOr(projects.get(id))),
  } as unknown as ProjectionSnapshotQuery["Service"];
  // Mirrors the engine: a command ID replays its receipt and a folder holds one project.
  const engine = {
    dispatch: (command: OrchestrationCommand) =>
      Effect.suspend(() => {
        commands.push(command);
        if (command.type !== "project.create") return Effect.die("unexpected command");
        if (receipts.has(command.commandId)) return Effect.succeed({ sequence: 1 });
        const taken = [...projects.values()].find(
          (project) => project.workspaceRoot === command.workspaceRoot,
        );
        if (taken)
          return Effect.fail(
            new Error(`Active project '${taken.id}' already exists for workspace root.`),
          );
        receipts.add(command.commandId);
        projects.set(command.projectId, {
          id: command.projectId,
          title: command.title,
          workspaceRoot: command.workspaceRoot,
        } as OrchestrationProjectShell);
        return Effect.succeed({ sequence: 2 });
      }),
  } as unknown as OrchestrationEngineService["Service"];
  const scope = (invokingThreadId: ThreadId) => ({
    invokingThreadId,
    projectId: projectA,
    threads,
  });
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const board = yield* make(root, query);
      return yield* effect.pipe(
        Effect.provideService(ProjectBoardService, board),
        Effect.provideService(ProjectionSnapshotQuery, query),
        Effect.provideService(OrchestrationEngineService, engine),
        Effect.provideService(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: root }),
      );
    });
  const cleanup = () => NodeFS.rmSync(root, { recursive: true, force: true });
  return { root, database, catalog, projects, commands, scope, provide, cleanup };
}

function logicalBoardState(database: string) {
  const store = openExistingBoardStore({ path: database, readOnly: true });
  try {
    return store.db
      .prepare<{ name: string }>("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
      .all()
      .map(({ name }) => [
        name,
        store.db
          .prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`)
          .all()
          .map((row) => JSON.stringify(row))
          .sort(),
      ]);
  } finally {
    store.close();
  }
}

it.layer(Layer.mergeAll(NodeServices.layer, ServerSettings.layerTest()))("project.create", (it) => {
  it.effect("preserves company files when project creation refuses an outside-company folder", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const files = ["companies.json", "board-view.json"];
        const snapshot = () =>
          files.map((name) => {
            const path = NodePath.join(f.root, name);
            return [name, NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8") : null];
          });
        const before = snapshot();
        const outside = `${f.root}-outside`;
        expect(NodeFS.existsSync(outside)).toBe(false);
        const refusal = yield* f
          .provide(
            projectCreate(f.scope(owner), {
              key: "outside-company",
              title: "Outside",
              path: outside,
            }),
          )
          .pipe(Effect.flip);
        expect(refusal.code).toBe("work_conflict");
        expect(refusal.message).toBe("Team folders must stay inside the company's folder.");
        expect(f.commands).toHaveLength(0);
        expect(NodeFS.existsSync(outside)).toBe(false);
        expect(snapshot()).toEqual(before);
      } finally {
        f.cleanup();
      }
    }),
  );
  it.effect("preserves Board state when project creation refuses a conflicting existing key", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const key = "existing-conflict";
        const id = projectCreateIds(owner, key).projectId;
        f.projects.set(id, {
          id,
          title: "Original",
          workspaceRoot: NodePath.join(f.root, "original"),
        } as OrchestrationProjectShell);
        const before = logicalBoardState(f.database);
        const refusal = yield* f
          .provide(
            projectCreate(f.scope(owner), {
              key,
              title: "Changed",
              path: NodePath.join(f.root, "changed"),
            }),
          )
          .pipe(Effect.flip);
        expect(refusal.code).toBe("idempotency_conflict");
        expect(f.commands).toHaveLength(0);
        expect(NodeFS.existsSync(NodePath.join(f.root, "changed"))).toBe(false);
        expect(logicalBoardState(f.database)).toEqual(before);
      } finally {
        f.cleanup();
      }
    }),
  );
  it.effect("dispatches the app's project.create and gives the project a task-ready Board", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const path = NodePath.join(f.root, "work", "site");
        const request = { key: "new-site", title: "Website", path };
        const result = yield* f.provide(projectCreate(f.scope(admin), request));
        expect(NodeFS.statSync(path).isDirectory()).toBe(true);
        const { projectId, commandId } = projectCreateIds(admin, "new-site");
        expect(result).toEqual({
          projectId,
          title: "Website",
          path,
          created: true,
          board: "ready",
        });
        expect(f.commands).toEqual([
          expect.objectContaining({
            type: "project.create",
            commandId,
            projectId,
            title: "Website",
            workspaceRoot: path,
            createWorkspaceRootIfMissing: true,
          }),
        ]);
        // The Board exists at once, with tasks switched on for the new project.
        const listed = JSON.parse(NodeFS.readFileSync(f.catalog, "utf8")) as {
          projects: Array<{ projectId: string; database: string }>;
        };
        const entry = listed.projects.find((project) => project.projectId === projectId);
        expect(entry).toBeDefined();
        expect(entry!.database).toBe(listed.projects[0]!.database);
        const board = openExistingBoardStore({ path: entry!.database, readOnly: true });
        try {
          expect(
            board.db
              .prepare("SELECT enabled FROM turnless_task_projects WHERE project_id=?")
              .get(projectId),
          ).toEqual({ enabled: 1 });
        } finally {
          board.close();
        }
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("is idempotent by key and refuses a different request with a used key", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const request = { key: "k", title: "Docs", path: NodePath.join(f.root, "docs") };
        const first = (yield* f.provide(projectCreate(f.scope(owner), request))) as {
          projectId: string;
        };
        const again = yield* f.provide(projectCreate(f.scope(owner), request));
        expect(again).toMatchObject({ projectId: first.projectId, created: false, replayed: true });
        expect(f.commands).toHaveLength(1);
        expect(f.projects.size).toBe(1);
        for (const changed of [
          { ...request, title: "Other" },
          { ...request, path: NodePath.join(f.root, "elsewhere") },
        ]) {
          const conflict = yield* f
            .provide(projectCreate(f.scope(owner), changed))
            .pipe(Effect.flip);
          expect(conflict.code).toBe("idempotency_conflict");
        }
        // The same key from another caller is a different project.
        const byAdmin = yield* f.provide(projectCreate(f.scope(admin), request)).pipe(Effect.flip);
        expect(byAdmin.message).toContain("already exists");
        expect(f.projects.size).toBe(1);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("only administrators and owners may create projects, with an absolute path", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const denied = yield* f
          .provide(
            projectCreate(f.scope(plain), {
              key: "k",
              title: "Nope",
              path: NodePath.join(f.root, "nope"),
            }),
          )
          .pipe(Effect.flip);
        expect(denied.code).toBe("permission_denied");
        const relative = yield* f
          .provide(projectCreate(f.scope(admin), { key: "k", title: "Rel", path: "relative/dir" }))
          .pipe(Effect.flip);
        expect(relative.message).toContain("absolute");
        expect(f.commands).toHaveLength(0);
      } finally {
        f.cleanup();
      }
    }),
  );
});
