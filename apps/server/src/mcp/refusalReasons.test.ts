// @effect-diagnostics nodeBuiltinImport:off -- Private fixture databases only; no live service or remote job.
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import { BoardStore } from "@turnless/board-engine";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as Effect from "effect/Effect";
import {
  ProjectBoardService,
  mapStoreFailure,
  type ProjectBoardScope,
} from "./ProjectBoardService.ts";
import { heartbeatScan } from "./toolkits/board/heartbeatScan.ts";
import { remoteRun, remoteWorkspaceAdmission } from "./toolkits/board/remoteRun.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { installWorkSchema } from "../../../../turnless/modules/coordination/work-schema.mjs";

const remote = vi.hoisted(() => ({ started: 0 }));
vi.mock("../coordination/BoatAvailability.ts", () => ({
  boatAvailability: async () => ({ available: true }),
}));
vi.mock("../coordination/RemoteRun.ts", async (original) => ({
  ...(await original<typeof import("../coordination/RemoteRun.ts")>()),
  processRemoteRunner: () => ({
    start: () => {
      remote.started++;
      throw new Error("Unexpected remote start");
    },
  }),
}));
vi.mock("../coordination/WriteBoundaries.ts", async (original) => ({
  ...(await original<typeof import("../coordination/WriteBoundaries.ts")>()),
  boardWorkspaces: () => [],
}));
const projectId = ProjectId.make("reason-project");
const threadId = ThreadId.make("reason-caller");
const scope = { invokingThreadId: threadId, projectId, threads: [] } satisfies ProjectBoardScope;

for (const row of [
  {
    name: "missing configured administrator",
    admin: false,
    current: true,
    archived: false,
    detail: "Only roster administrators can run heartbeat.scan.",
  },
  {
    name: "missing verified native membership",
    admin: true,
    current: false,
    archived: false,
    detail: "Verified current roster membership required",
  },
  {
    name: "archived administrator",
    admin: true,
    current: true,
    archived: true,
    detail: "Archived roster members cannot administer the roster",
  },
]) {
  it.effect(`heartbeat preserves the real ${row.name} check`, () =>
    Effect.gen(function* () {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "access-reason-"));
      const store = new BoardStore({ path: path.join(root, "board.sqlite") });
      try {
        installWorkSchema(store);
        store.db
          .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,?,? ,?,1)")
          .run(projectId, threadId, "owner", null, row.archived ? "archived" : "active");
        const before = store.db.prepare("SELECT * FROM turnless_agent_roster").all();
        const service = {
          roster: (_scope: unknown, use: (store: BoardStore, principal: unknown) => unknown) =>
            Effect.try({
              try: () =>
                use(store, {
                  nativeThreadId: threadId,
                  projectId,
                  rosterAdministrators: row.admin ? [threadId] : [],
                  rosterThreads: row.current ? [{ id: threadId, projectId }] : [],
                  attachedProjectIds: [projectId],
                }),
              catch: mapStoreFailure,
            }),
        } as unknown as ProjectBoardService["Service"];
        const denial = yield* heartbeatScan(scope).pipe(
          Effect.provideService(ProjectBoardService, service),
          Effect.flip,
        );
        expect(denial.detail).toBe(row.detail);
        expect(store.db.prepare("SELECT * FROM turnless_agent_roster").all()).toEqual(before);
      } finally {
        store.close();
        fs.rmSync(root, { recursive: true, force: true });
      }
    }),
  );
}

for (const kind of ["relative", "missing", "data"] as const) {
  it.effect(`remote upload explains its ${kind} directory refusal before starting a job`, () =>
    Effect.gen(function* () {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "upload-reason-")));
      const data = path.join(root, "data");
      const project = path.join(root, "project");
      fs.mkdirSync(data);
      fs.mkdirSync(project);
      const previous = process.env.TURNLESS_EXPERIMENT_ROOT;
      process.env.TURNLESS_EXPERIMENT_ROOT = data;
      remote.started = 0;
      try {
        const dir =
          kind === "relative"
            ? "relative"
            : kind === "missing"
              ? path.join(project, "absent")
              : data;
        const detail =
          kind === "relative"
            ? "The upload directory must be an absolute path."
            : kind === "missing"
              ? "The upload directory does not exist or cannot be resolved."
              : "The upload directory is inside Turnless data.";
        const query = {
          getShellSnapshot: () =>
            Effect.succeed({
              projects: [{ id: projectId, workspaceRoot: project }],
              threads: [{ id: threadId, projectId }],
            }),
        } as unknown as ProjectionSnapshotQuery["Service"];
        const denial = yield* remoteRun(scope, {
          command: "remote.run",
          product: "fixture",
          dir,
          run: "true",
        }).pipe(
          Effect.provideService(ProjectionSnapshotQuery, query),
          Effect.provideService(ProjectBoardService, {
            roster: () =>
              Effect.die(new Error("Invalid directory must refuse before Board access")),
          } as unknown as ProjectBoardService["Service"]),
          Effect.flip,
        );
        expect(denial.detail).toBe(detail);
        expect(remote.started).toBe(0);
      } finally {
        if (previous === undefined) delete process.env.TURNLESS_EXPERIMENT_ROOT;
        else process.env.TURNLESS_EXPERIMENT_ROOT = previous;
        fs.rmSync(root, { recursive: true, force: true });
      }
    }),
  );
}

for (const kind of [
  "home",
  "hidden",
  "not-directory",
  "outside",
  "escape",
  "allowed",
  "workspace-cache",
] as const) {
  it(`canonical upload admission identifies ${kind} without changing source files`, () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "upload-scope-")));
    try {
      const home = path.join(root, "home");
      const data = path.join(root, "data");
      const project = path.join(home, "project");
      const outside = path.join(root, "outside");
      for (const folder of [
        home,
        data,
        project,
        outside,
        path.join(project, ".ssh"),
        path.join(project, ".turnless", "work"),
      ])
        fs.mkdirSync(folder, { recursive: true });
      const file = path.join(project, "plain.txt");
      fs.writeFileSync(file, "synthetic marker");
      const link = path.join(project, "escape");
      fs.symlinkSync(outside, link);
      const dir =
        kind === "home"
          ? home
          : kind === "hidden"
            ? path.join(project, ".ssh")
            : kind === "not-directory"
              ? file
              : kind === "outside"
                ? outside
                : kind === "escape"
                  ? link
                  : kind === "workspace-cache"
                    ? path.join(project, ".turnless", "work")
                    : project;
      const result = remoteWorkspaceAdmission(data, project, dir, home);
      if (kind === "allowed" || kind === "workspace-cache")
        expect(result).toEqual({ allowed: true, folder: dir, workspace: project });
      else {
        const detail =
          kind === "home"
            ? "The home folder cannot be uploaded."
            : kind === "hidden"
              ? "Hidden configuration directories cannot be uploaded."
              : kind === "not-directory"
                ? "The upload path must be a directory."
                : "The upload directory is outside the project's and company workspace roots; symlinks cannot extend this grant.";
        expect(result).toMatchObject({ allowed: false, detail });
      }
      expect(fs.readFileSync(file, "utf8")).toBe("synthetic marker");
      expect(fs.readlinkSync(link)).toBe(outside);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
