// @effect-diagnostics nodeBuiltinImport:off - deterministic IDs and local project folder creation are synchronous.
import { CommandId, ProjectId } from "@t3tools/contracts";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeFS from "node:fs";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import { ensureProjectBoards, isTurnlessBoardRoot } from "../../../board/AutoProjectBoards.ts";
import { reconcileCompanies, registerTeam } from "../../../board/CompanyDirectory.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  ProjectBoardFailure,
  ProjectBoardService,
  type ProjectBoardScope,
} from "../../ProjectBoardService.ts";
import { requireHiringAuthority } from "../../../../../../turnless/modules/coordination/roster.mjs";

export interface ProjectCreateRequest {
  readonly key: string;
  readonly title: string;
  readonly path: string;
  readonly scratch?: boolean;
}

const fail = (code: ProjectBoardFailure["code"], detail: string, cause?: unknown) =>
  new ProjectBoardFailure({ code, detail, ...(cause === undefined ? {} : { cause }) });

/** Deterministic native IDs for one caller's keyed project.create, so retries never duplicate. */
export function projectCreateIds(actor: string, key: string) {
  const hex = NodeCrypto.createHash("sha256")
    .update(`turnless.project.create\0${actor}\0${key}`)
    .digest("hex");
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return {
    projectId: ProjectId.make(
      `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`,
    ),
    commandId: CommandId.make(`turnless:project-create:${hex.slice(0, 48)}`),
  };
}

/**
 * Creates a real T3 project with the same `project.create` command the app
 * dispatches when a person adds a project, then gives it its Board straight
 * away (tasks on) instead of waiting for the next delivery tick. Only roster
 * administrators and owners may call it. Idempotent by key.
 */
export const projectCreate = Effect.fn("Turnless.projectCreate")(function* (
  scope: ProjectBoardScope,
  request: ProjectCreateRequest,
) {
  if (!NodePath.isAbsolute(request.path))
    return yield* fail("work_conflict", "Project path must be an absolute folder path.");
  const workspaceRoot = NodePath.resolve(request.path);
  const board = yield* ProjectBoardService;
  yield* board.roster(
    scope,
    (store, principal) => {
      requireHiringAuthority(store, principal);
    },
    undefined,
    { readOnly: true },
  );

  const query = yield* ProjectionSnapshotQuery;
  const environment = yield* HostProcessEnvironment;
  const root = environment.TURNLESS_EXPERIMENT_ROOT;
  const ids = projectCreateIds(scope.invokingThreadId, request.key);
  const readProject = query
    .getProjectShellById(ids.projectId)
    .pipe(Effect.mapError((cause) => fail("query_failed", "Could not read the project.", cause)));
  const sameRequest = (project: { readonly title: string; readonly workspaceRoot: string }) =>
    project.title === request.title && project.workspaceRoot === workspaceRoot;

  let created = false;
  const prior = yield* readProject;
  if (Option.isSome(prior)) {
    if (!sameRequest(prior.value))
      return yield* fail("idempotency_conflict", "Operation key conflicts with prior request");
  } else {
    let companyRoot: string | undefined;
    let persistCompany: (() => void) | undefined;
    if (isTurnlessBoardRoot(root)) {
      const snapshot = yield* query
        .getShellSnapshot()
        .pipe(
          Effect.mapError((cause) => fail("query_failed", "Could not read the company.", cause)),
        );
      const directory = yield* Effect.try({
        try: () =>
          reconcileCompanies(root, snapshot.projects, snapshot.threads, { persist: false }),
        catch: (cause) => fail("board_unavailable", "Could not read the company folder.", cause),
      });
      companyRoot =
        directory.companies.find((company) => company.projectIds.includes(scope.projectId))
          ?.folder ?? undefined;
      if (!companyRoot || !isWithin(workspaceRoot, companyRoot))
        return yield* fail("work_conflict", "Team folders must stay inside the company's folder.");
      persistCompany = () => {
        reconcileCompanies(root, snapshot.projects, snapshot.threads);
      };
    }
    // Native dispatch bypasses the app's command normalizer, which creates folders.
    yield* Effect.try({
      try: () => NodeFS.mkdirSync(workspaceRoot, { recursive: true }),
      catch: (cause) => fail("work_conflict", "Could not create the project folder.", cause),
    });
    if (isTurnlessBoardRoot(root)) {
      yield* Effect.try({
        try: () => {
          // Persist the admitted company before recording its new team.
          // The path admission above only derived the directory without writing.
          persistCompany?.();
          registerTeam(root, scope.projectId, {
            projectId: ids.projectId,
            name: request.title,
            folder: workspaceRoot,
          });
        },
        catch: (cause) =>
          fail("board_unavailable", "Could not save this team in its company.", cause),
      });
    }
    const engine = yield* OrchestrationEngineService;
    const exit = yield* engine
      .dispatch({
        type: "project.create",
        commandId: ids.commandId,
        projectId: ids.projectId,
        title: request.title,
        workspaceRoot,
        createWorkspaceRootIfMissing: true,
        createdAt: DateTime.formatIso(yield* DateTime.now),
      })
      .pipe(Effect.exit);
    const after = yield* readProject;
    if (Option.isNone(after)) {
      const reason = Exit.isFailure(exit)
        ? Cause.squash(exit.cause)
        : "the project was removed after it was created; use a new key";
      return yield* fail(
        "work_conflict",
        `Project was not created: ${reason instanceof Error ? reason.message : String(reason)}`,
        Exit.isFailure(exit) ? exit.cause : undefined,
      );
    }
    if (!sameRequest(after.value))
      return yield* fail("idempotency_conflict", "Operation key conflicts with prior request");
    created = Exit.isSuccess(exit);
    if (created && request.scratch)
      yield* setScratch(ids.projectId, true, `${ids.commandId}:scratch`);
  }

  // The delivery loop also does this each tick; doing it now makes tasks usable at once.
  const ready = yield* Effect.try({
    try: () => {
      if (!isTurnlessBoardRoot(root)) return false;
      ensureProjectBoards(root, [{ id: ids.projectId, title: request.title }]);
      return true;
    },
    catch: (cause) => fail("board_unavailable", "Could not set up the project Board yet.", cause),
  }).pipe(
    Effect.catch((failure) =>
      Effect.logWarning("turnless.project-create.board-pending", {
        cause: String(failure.cause),
      }).pipe(Effect.as(false)),
    ),
  );
  return {
    projectId: ids.projectId,
    title: request.title,
    path: workspaceRoot,
    created,
    ...(created ? {} : { replayed: true }),
    board: ready ? "ready" : "pending",
  };
});

function isWithin(path: string, root: string): boolean {
  const resolvedRoot = NodePath.resolve(root);
  return path === resolvedRoot || path.startsWith(`${resolvedRoot}${NodePath.sep}`);
}

const setScratch = (projectId: ProjectId, scratch: boolean, commandId: string) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    yield* engine
      .dispatch({
        type: "project.meta.update",
        commandId: CommandId.make(commandId),
        projectId,
        scratch,
      })
      .pipe(
        Effect.mapError((cause) =>
          fail("work_conflict", "Could not change whether the project is scratch.", cause),
        ),
      );
  });

/**
 * Marks a project as scratch (it moves under Cleanroom) or back to a normal
 * project. Nothing else about the project changes. Administrators may mark any
 * project; owners only the projects attached to their Board.
 */
export const projectScratch = Effect.fn("Turnless.projectScratch")(function* (
  scope: ProjectBoardScope,
  request: { readonly key: string; readonly projectId: string; readonly scratch: boolean },
) {
  const board = yield* ProjectBoardService;
  const authority = yield* board.roster(
    scope,
    (store, principal) => requireHiringAuthority(store, principal),
    undefined,
    { readOnly: true },
  );
  if (!authority.administrator && !authority.projects.has(request.projectId))
    return yield* fail("permission_denied", "Owners may mark only their own projects as scratch.");
  const query = yield* ProjectionSnapshotQuery;
  const project = yield* query
    .getProjectShellById(ProjectId.make(request.projectId))
    .pipe(Effect.mapError((cause) => fail("query_failed", "Could not read the project.", cause)));
  if (Option.isNone(project)) return yield* fail("work_conflict", "No such project.");
  if ((project.value.scratch ?? false) !== request.scratch) {
    const hex = NodeCrypto.createHash("sha256")
      .update(`turnless.project.scratch\0${scope.invokingThreadId}\0${request.key}`)
      .digest("hex");
    yield* setScratch(
      project.value.id,
      request.scratch,
      `turnless:project-scratch:${hex.slice(0, 48)}`,
    );
  }
  return { projectId: project.value.id, title: project.value.title, scratch: request.scratch };
});
