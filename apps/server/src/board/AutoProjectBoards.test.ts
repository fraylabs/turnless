// @effect-diagnostics nodeBuiltinImport:off - the fixture checks real files and SQLite Boards.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { BoardStore, openExistingBoardStore } from "@turnless/board-engine";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";

import { ensureBoardCatalog, ensureProjectBoards } from "./AutoProjectBoards.ts";
import { boardViewEnabled, listProjectBoards, make } from "./BoardViewService.ts";

function freshRoot() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-auto-boards-")),
  );
  NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "test", { mode: 0o600 });
  return root;
}
const writeCatalog = (root: string, value: unknown) => {
  const text = JSON.stringify(value);
  NodeFS.writeFileSync(NodePath.join(root, "board-view.json"), text, { mode: 0o600 });
  return text;
};
const catalog = (root: string) =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(root, "board-view.json"), "utf8"));

it.layer(NodeServices.layer)("AutoProjectBoards", (it) => {
  it.effect("a fresh root joins every new project to the first task-enabled Board", () =>
    Effect.gen(function* () {
      const root = freshRoot();
      try {
        ensureBoardCatalog(root);
        expect(catalog(root)).toEqual({ version: "turnless.board-view.v2", projects: [] });
        expect(NodeFS.statSync(NodePath.join(root, "board-view.json")).mode & 0o777).toBe(0o600);
        // An empty catalog still turns the Board on; Boards follow projects.
        expect(yield* boardViewEnabled(root)).toBe(true);

        const result = ensureProjectBoards(root, [
          { id: "project-a", title: "Alpha" },
          { id: "project/b", title: "Beta" },
        ]);
        expect(result).toEqual({ created: ["project-a", "project/b"], legacyProfile: false });
        const boards = yield* listProjectBoards(root);
        expect(boards.map(({ projectId, title }) => ({ projectId, title }))).toEqual([
          { projectId: "project-a", title: "Alpha" },
          { projectId: "project/b", title: "Beta" },
        ]);
        expect(boards[0]!.database).toBe(NodePath.join(root, "boards", "project-a.sqlite"));
        expect(boards[1]!.database).toBe(boards[0]!.database);
        expect(NodeFS.statSync(NodePath.join(root, "boards")).mode & 0o777).toBe(0o700);
        for (const board of boards) {
          expect(NodeFS.statSync(board.database).mode & 0o777).toBe(0o600);
          const store = openExistingBoardStore({ path: board.database, readOnly: true });
          try {
            expect(
              store.db
                .prepare<{ enabled: number }>(
                  "SELECT enabled FROM turnless_task_projects WHERE project_id=?",
                )
                .get(board.projectId)?.enabled,
            ).toBe(1);
          } finally {
            store.close();
          }
        }
        const service = yield* make(root);
        expect((yield* service.list({ projectId: "project-a" })).posts).toEqual([]);

        // Idempotent; a new project is appended without touching existing mappings.
        const before = catalog(root).projects;
        expect(ensureProjectBoards(root, [{ id: "project-a", title: "Renamed" }]).created).toEqual(
          [],
        );
        ensureProjectBoards(root, [
          { id: "project-a", title: "Renamed" },
          { id: "project-c", title: "Gamma" },
        ]);
        expect(catalog(root).projects).toEqual([
          ...before,
          {
            projectId: "project-c",
            title: "Gamma",
            database: boards[0]!.database,
          },
        ]);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("leaves a v1 profile and existing v2 mappings alone", () =>
    Effect.gen(function* () {
      const root = freshRoot();
      try {
        const v1 = writeCatalog(root, {
          version: "turnless.board-view.v1",
          database: "/elsewhere",
        });
        expect(ensureProjectBoards(root, [{ id: "p", title: "P" }])).toEqual({
          created: [],
          legacyProfile: true,
        });
        expect(NodeFS.readFileSync(NodePath.join(root, "board-view.json"), "utf8")).toBe(v1);
        expect(NodeFS.existsSync(NodePath.join(root, "boards"))).toBe(false);

        const custom = { projectId: "p", title: "Mine", database: "/custom/board.sqlite" };
        writeCatalog(root, { version: "turnless.board-view.v2", projects: [custom] });
        expect(ensureProjectBoards(root, [{ id: "p", title: "P" }]).created).toEqual([]);
        expect(catalog(root).projects).toEqual([custom]);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("moves empty Boards to the most-used database and preserves Boards with data", () =>
    Effect.sync(() => {
      const root = freshRoot();
      try {
        const entries = ["empty", "messages", "tasks", "company"].map((id) => ({
          projectId: id,
          title: id,
          database: NodePath.join(root, `${id}.sqlite`),
        }));
        for (const entry of entries) {
          const store = new BoardStore({ path: entry.database });
          try {
            if (entry.projectId === "messages") {
              store.register([{ id: "human", title: "Human", routeId: "human" }]);
              store.post({
                id: "m",
                title: "Kept",
                body: "Data",
                author: "human",
                recipients: ["human"],
              });
            }
            if (entry.projectId === "tasks") {
              store.db.exec(
                "CREATE TABLE turnless_tasks (id TEXT); INSERT INTO turnless_tasks VALUES('t')",
              );
            }
          } finally {
            store.close();
          }
        }
        const emptyBytes = NodeFS.readFileSync(entries[0]!.database);
        writeCatalog(root, {
          version: "turnless.board-view.v2",
          projects: [...entries, { ...entries[3], projectId: "company-two" }],
        });
        ensureProjectBoards(root, [{ id: "new", title: "New" }]);
        const mapped = catalog(root).projects;
        expect(mapped[0].database).toBe(entries[3]!.database);
        expect(mapped[1]).toEqual(entries[1]);
        expect(mapped[2]).toEqual(entries[2]);
        expect(mapped[5].database).toBe(entries[3]!.database);
        expect(NodeFS.readFileSync(entries[0]!.database)).toEqual(emptyBytes);
        const company = openExistingBoardStore({ path: entries[3]!.database, readOnly: true });
        try {
          for (const id of ["empty", "new"])
            expect(
              company.db
                .prepare("SELECT enabled FROM turnless_task_projects WHERE project_id=?")
                .get(id),
            ).toEqual({ enabled: 1 });
        } finally {
          company.close();
        }
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("does nothing outside a Turnless root", () =>
    Effect.sync(() => {
      const root = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-auto-boards-none-")),
      );
      try {
        ensureBoardCatalog(root);
        expect(ensureProjectBoards(root, [{ id: "p", title: "P" }]).created).toEqual([]);
        expect(ensureProjectBoards(undefined, [{ id: "p", title: "P" }]).created).toEqual([]);
        expect(NodeFS.readdirSync(root)).toEqual([]);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );
});
