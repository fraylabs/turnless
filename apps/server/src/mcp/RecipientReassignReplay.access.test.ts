// @effect-diagnostics preferSchemaOverJson:off - exact synthetic baseline receipts and complete storage snapshots.
// @effect-diagnostics nodeBuiltinImport:off - real scratch file/SQLite boundary on Boat.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { BoardStore, openExistingBoardStore } from "@turnless/board-engine";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { make, type ProjectBoardScope } from "./ProjectBoardService.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ServerSettings from "../serverSettings.ts";
import { installWorkSchema } from "../../../../turnless/modules/coordination/work-schema.mjs";
import { putRoster } from "../../../../turnless/modules/coordination/roster.mjs";
import { setTaskProjectEnabled } from "../../../../turnless/modules/coordination/tasks.mjs";
const now = "2099-09-16T00:00:00.000Z";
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

function files(root: string, relative = ""): unknown {
  return fs
    .readdirSync(path.join(root, relative))
    .sort()
    .filter((name) => !name.startsWith("board.sqlite") && !name.startsWith("other.sqlite"))
    .map((name) => {
      const p = path.join(relative, name),
        absolute = path.join(root, p),
        info = fs.lstatSync(absolute);
      return [
        p,
        info.mode & 0o777,
        info.isSymbolicLink()
          ? { link: fs.readlinkSync(absolute) }
          : info.isDirectory()
            ? files(root, p)
            : fs.readFileSync(absolute).toString("base64"),
      ];
    });
}
function databaseState(database: string) {
  const store = openExistingBoardStore({ path: database, readOnly: true });
  try {
    return {
      schema: store.db
        .prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name")
        .all(),
      tables: store.db
        .prepare<{ name: string }>(
          "SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name",
        )
        .all()
        .map(({ name }) => [
          name,
          store.db
            .prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`)
            .all()
            .map((row) => JSON.stringify(row))
            .sort(),
        ]),
    };
  } finally {
    store.close();
  }
}

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const A = ProjectId.make("replay-A"),
  B = ProjectId.make("replay-B");
const caller = ThreadId.make("replay-assigner"),
  oldOwner = ThreadId.make("replay-old-owner");
const marker = "identical reassignment replay changed its receipt";
function replayCase(cross: boolean, variation = "exact") {
  return Effect.gen(function* () {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "reassign-replay-"))),
      database = path.join(root, "board.sqlite");
    const threads = [thread(caller, A, "Assigner"), thread(oldOwner, B, "Old owner")];
    try {
      const store = new BoardStore({ path: database });
      try {
        installWorkSchema(store);
        for (const t of threads)
          store.tx(() =>
            putRoster(
              store,
              {
                projectId: t.projectId,
                nativeThreadId: t.id,
                rosterThreads: threads,
                attachedProjectIds: [A, B],
                rosterAdministrators: [t.id],
              },
              {
                key: "setup-" + t.id,
                id: t.id,
                expectedVersion: 0,
                role: "worker",
                reportsTo: null,
                lifecycle: "active",
                aliases: [],
              },
            ),
          );
        setTaskProjectEnabled(store, A, true);
        setTaskProjectEnabled(store, B, true);
      } finally {
        store.close();
      }
      fs.writeFileSync(path.join(root, ".turnless-experiment"), "synthetic\n", { mode: 0o600 });
      fs.writeFileSync(
        path.join(root, "board-view.json"),
        JSON.stringify({
          version: "turnless.board-view.v2",
          projects: [
            { projectId: A, title: "A", database },
            { projectId: B, title: "B", database },
          ],
        }),
        { mode: 0o600 },
      );
      const snapshot = {
        snapshotSequence: 1,
        projects: [A, B].map((id) => ({ id, title: id, workspaceRoot: root })),
        threads,
        updatedAt: now,
      };
      const query = {
        getShellSnapshot: () => Effect.succeed(snapshot),
        getArchivedShellSnapshot: () => Effect.succeed({ ...snapshot, threads: [] }),
        getThreadDetailSnapshot: () => Effect.succeed(Option.none()),
      } as unknown as ProjectionSnapshotQuery["Service"];
      const scope: ProjectBoardScope = { projectId: A, invokingThreadId: caller, threads };
      const service = yield* make(root, query);
      const assigned = yield* service.execute(scope, {
        command: "task.assign",
        key: "assign-origin",
        id: "replay-task",
        owner: cross ? oldOwner : caller,
        title: "Synthetic work",
        body: "Synthetic work",
        summary: "Finish the synthetic work.",
      });
      expect(assigned.result, marker).toMatchObject({
        owner: cross ? oldOwner : caller,
        projectId: cross ? B : A,
        version: 1,
        state: "queued",
      });
      const input = {
        command: "task.reassign" as const,
        key: "reassign-owner",
        id: "replay-task",
        owner: caller,
        expectedVersion: 1,
      };
      const changed = yield* service.execute(scope, input).pipe(
        Effect.match({
          onFailure: (error) => ({
            ok: false as const,
            error: { code: error.code, detail: error.detail },
          }),
          onSuccess: (value) => ({ ok: true as const, value }),
        }),
      );
      expect(changed.ok, marker).toBe(true);
      if (!changed.ok) return;
      expect(changed.value.result, marker).toMatchObject({
        id: "replay-task",
        projectId: A,
        owner: caller,
        version: 2,
        state: "queued",
      });
      if (variation === "intervening") {
        const movedAgain = yield* service.execute(scope, {
          ...input,
          key: "another-reassignment",
          owner: oldOwner,
          expectedVersion: 2,
        });
        expect(movedAgain.result, marker).toMatchObject({
          owner: oldOwner,
          projectId: B,
          version: 3,
        });
      }
      if (variation === "detached") {
        const other = new BoardStore({ path: path.join(root, "other.sqlite") });
        other.close();
        fs.writeFileSync(
          path.join(root, "board-view.json"),
          JSON.stringify({
            version: "turnless.board-view.v2",
            projects: [
              { projectId: A, title: "A", database },
              { projectId: B, title: "B", database: path.join(root, "other.sqlite") },
            ],
          }),
          { mode: 0o600 },
        );
      }
      const replayInput =
        variation === "owner"
          ? { ...input, owner: oldOwner }
          : variation === "version"
            ? { ...input, expectedVersion: 9 }
            : variation === "key"
              ? { ...input, key: "other-key" }
              : input;
      const otherDatabase = path.join(root, "other.sqlite");
      const beforeOther = fs.existsSync(otherDatabase) ? databaseState(otherDatabase) : null;
      const before = databaseState(database),
        beforeFiles = files(root),
        settings = yield* ServerSettings.ServerSettingsService,
        beforeSettings = JSON.stringify(yield* settings.getSettings);
      const repeated = yield* service.execute(scope, replayInput).pipe(
        Effect.match({
          onFailure: (error) => ({
            ok: false as const,
            error: { code: error.code, detail: error.detail },
          }),
          onSuccess: (value) => ({ ok: true as const, value }),
        }),
      );
      expect(databaseState(database), marker).toEqual(before);
      expect(files(root), marker).toEqual(beforeFiles);
      expect(JSON.stringify(yield* settings.getSettings), marker).toBe(beforeSettings);
      if (beforeOther) expect(databaseState(otherDatabase), marker).toEqual(beforeOther);
      if (["owner", "version", "detached"].includes(variation))
        expect(repeated, marker).toEqual({
          ok: false,
          error: {
            code: "idempotency_conflict",
            detail: "Operation key conflicts with prior request",
          },
        });
      else if (variation === "key")
        expect(repeated, marker).toEqual({
          ok: false,
          error: {
            code: "work_conflict",
            detail: "Task version conflict. Read current state before acting again.",
          },
        });
      else expect(repeated, marker).toEqual(changed);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }).pipe(Effect.provide(ServerSettings.layerTest({ rosterAdministrators: [] })));
}
it.layer(NodeServices.layer)("Existing task reassignment replay", (it) => {
  // Replay-harness check: runs only when the harness sets ACCESS_REASSIGN_PHASE.
  it.effect.skipIf(!process.env.ACCESS_REASSIGN_PHASE)("pins exact phase sources", () =>
    Effect.sync(() => {
      const phase = process.env.ACCESS_REASSIGN_PHASE;
      expect(["candidate", "baseline"]).toContain(phase);
      const pins = JSON.parse(
        fs.readFileSync(path.join(repo, `.qa-access-reassign-replay/${phase}-hashes.json`), "utf8"),
      ) as Record<string, string | null>;
      for (const [file, sha] of Object.entries(pins))
        if (sha === null) expect(fs.existsSync(path.join(repo, file))).toBe(false);
        else
          expect(
            createHash("sha256")
              .update(fs.readFileSync(path.join(repo, file)))
              .digest("hex"),
          ).toBe(sha);
    }),
  );
  it.effect("same project exact replay", () => replayCase(false));
  it.effect("cross project exact replay", () => replayCase(true));
  for (const variation of ["owner", "version", "key", "detached", "intervening"])
    it.effect(`cross project replay ${variation}`, () => replayCase(true, variation));
});
