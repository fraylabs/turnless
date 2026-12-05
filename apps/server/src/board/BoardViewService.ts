import {
  type BoardDetailResult,
  type BoardListFilters,
  type BoardListResult,
  type BoardMessage,
  type BoardMessageSummary,
} from "@t3tools/contracts";
import { openExistingBoardStore, type BoardStore } from "@turnless/board-engine";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { taskView, scheduleView } from "../../../../turnless/modules/board/task-view.mjs";
import { messageBadges } from "../../../../turnless/modules/coordination/messages.mjs";
import type { CallerType } from "../observability/CallerType.ts";

import {
  readDeliveryStatus,
  type DeliveryStatus,
} from "../../../../turnless/modules/coordination/delivery-status.mjs";

const PROFILE_NAME = "board-view.json";
const MARKER_NAME = ".turnless-experiment";
const PROFILE_VERSION = "turnless.board-view.v1";

const BoardViewProfile = Schema.Union([
  Schema.Struct({
    version: Schema.Literal(PROFILE_VERSION),
    database: Schema.String,
  }),
  Schema.Struct({
    version: Schema.Literal("turnless.board-view.v2"),
    projects: Schema.Array(
      Schema.Struct({ projectId: Schema.String, title: Schema.String, database: Schema.String }),
    ),
  }),
]);
const decodeBoardViewProfile = Schema.decodeUnknownEffect(Schema.fromJsonString(BoardViewProfile), {
  onExcessProperty: "error",
});

const PendingSchedule = Schema.Struct({
  recipient: Schema.String,
  until: Schema.Union([Schema.String, Schema.Number]),
});
const decodePendingSchedule = Schema.decodeUnknownOption(Schema.fromJsonString(PendingSchedule));

export const BoardViewFailureReason = Schema.Literals([
  "not_configured",
  "invalid_configuration",
  "message_not_found",
]);
export type BoardViewFailureReason = typeof BoardViewFailureReason.Type;

export class BoardViewFailure extends Schema.TaggedErrorClass<BoardViewFailure>()(
  "BoardViewFailure",
  {
    reason: BoardViewFailureReason,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

const isBoardViewFailure = Schema.is(BoardViewFailure);
type ResolvedBoardProject =
  | { readonly projectId: string; readonly title: string; readonly database: string }
  | { readonly projectId: string; readonly title: string; readonly error: BoardViewFailure };
type ResolvedBoardCatalog = {
  readonly legacyDatabase?: string | BoardViewFailure;
  readonly projects: ReadonlyArray<ResolvedBoardProject>;
};

const failure = (reason: BoardViewFailureReason, cause?: unknown) =>
  new BoardViewFailure({ reason, ...(cause === undefined ? {} : { cause }) });

const validateCanonicalFile = Effect.fn("BoardViewService.validateCanonicalFile")(function* (
  file: string,
  privateFile = false,
): Effect.fn.Return<string, BoardViewFailure, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!path.isAbsolute(file)) return yield* failure("invalid_configuration");
  const info = yield* fileSystem
    .stat(file)
    .pipe(Effect.mapError((cause) => failure("invalid_configuration", cause)));
  const canonical = yield* fileSystem
    .realPath(file)
    .pipe(Effect.mapError((cause) => failure("invalid_configuration", cause)));
  if (
    info.type !== "File" ||
    canonical !== path.resolve(file) ||
    (privateFile && (info.mode & 0o077) !== 0)
  ) {
    return yield* failure("invalid_configuration");
  }
  return canonical;
});

const resolveProfile = Effect.fn("BoardViewService.resolveProfile")(function* (
  root: string | undefined,
) {
  if (root === undefined || root.trim() === "") return yield* failure("not_configured");
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!path.isAbsolute(root)) return yield* failure("invalid_configuration");
  const resolvedRoot = path.resolve(root);
  const rootInfo = yield* fileSystem
    .stat(root)
    .pipe(Effect.mapError((cause) => failure("invalid_configuration", cause)));
  const canonicalRoot = yield* fileSystem
    .realPath(root)
    .pipe(Effect.mapError((cause) => failure("invalid_configuration", cause)));
  if (rootInfo.type !== "Directory" || canonicalRoot !== resolvedRoot) {
    return yield* failure("invalid_configuration");
  }

  yield* validateCanonicalFile(path.join(canonicalRoot, MARKER_NAME));
  const profilePath = yield* validateCanonicalFile(path.join(canonicalRoot, PROFILE_NAME), true);
  const profileRelative = path.relative(canonicalRoot, profilePath);
  if (
    !profileRelative ||
    profileRelative === ".." ||
    profileRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(profileRelative)
  ) {
    return yield* failure("invalid_configuration");
  }
  const profile = yield* fileSystem.readFileString(profilePath).pipe(
    Effect.mapError((cause) => failure("invalid_configuration", cause)),
    Effect.flatMap(decodeBoardViewProfile),
    Effect.mapError((cause) => failure("invalid_configuration", cause)),
  );
  if (
    profile.version === "turnless.board-view.v2" &&
    (new Set(profile.projects.map((p) => p.projectId)).size !== profile.projects.length ||
      profile.projects.some(
        (p) => !p.projectId.trim() || p.projectId !== p.projectId.trim() || !p.title.trim(),
      ))
  )
    return yield* failure("invalid_configuration");
  return profile;
});

export const resolveProjectBoardDatabase = Effect.fn(
  "BoardViewService.resolveProjectBoardDatabase",
)(function* (
  root: string | undefined,
  projectId?: string,
  callerType: CallerType = "unknown",
): Effect.fn.Return<string, BoardViewFailure, FileSystem.FileSystem | Path.Path> {
  yield* Effect.annotateCurrentSpan("caller.type", callerType);
  const profile = yield* resolveProfile(root);
  const target =
    profile.version === PROFILE_VERSION
      ? projectId === undefined
        ? profile.database
        : undefined
      : profile.projects.find((p) => p.projectId === projectId)?.database;
  if (target === undefined) return yield* failure("not_configured");
  return yield* resolveBoardDatabaseFile(target);
});

/** Every project Board in the host catalog; the delivery loop serves each one. */
export const listProjectBoards = Effect.fn("BoardViewService.listProjectBoards")(function* (
  root: string | undefined,
  callerType: CallerType = "unknown",
): Effect.fn.Return<
  ReadonlyArray<{ readonly projectId: string; readonly title: string; readonly database: string }>,
  BoardViewFailure,
  FileSystem.FileSystem | Path.Path
> {
  yield* Effect.annotateCurrentSpan("caller.type", callerType);
  const profile = yield* resolveProfile(root);
  if (profile.version === PROFILE_VERSION) return [];
  // Most projects share one company Board; check each database file once.
  const resolved = new Map<string, string>();
  const boards = [];
  for (const project of profile.projects) {
    let database = resolved.get(project.database);
    if (database === undefined) {
      database = yield* resolveBoardDatabaseFile(project.database);
      resolved.set(project.database, database);
    }
    boards.push({ projectId: project.projectId, title: project.title, database });
  }
  return boards;
});

export const resolveProjectBoardCatalog = Effect.fn("BoardViewService.resolveProjectBoardCatalog")(
  function* (
    root: string | undefined,
  ): Effect.fn.Return<ResolvedBoardCatalog, BoardViewFailure, FileSystem.FileSystem | Path.Path> {
    const profile = yield* resolveProfile(root);
    if (profile.version === PROFILE_VERSION) {
      const legacyDatabase = yield* resolveBoardDatabaseFile(profile.database).pipe(
        Effect.match({ onFailure: (error) => error, onSuccess: (value) => value }),
      );
      return { legacyDatabase, projects: [] };
    }
    const resolved = new Map<string, string | BoardViewFailure>();
    const projects = [];
    for (const project of profile.projects) {
      let database = resolved.get(project.database);
      if (database === undefined) {
        database = yield* resolveBoardDatabaseFile(project.database).pipe(
          Effect.match({ onFailure: (error) => error, onSuccess: (value) => value }),
        );
        resolved.set(project.database, database);
      }
      projects.push(
        isBoardViewFailure(database)
          ? { projectId: project.projectId, title: project.title, error: database }
          : { projectId: project.projectId, title: project.title, database },
      );
    }
    return { projects };
  },
);

const resolveBoardDatabaseFile = Effect.fn("BoardViewService.resolveBoardDatabaseFile")(function* (
  target: string,
): Effect.fn.Return<string, BoardViewFailure, FileSystem.FileSystem | Path.Path> {
  const database = yield* validateCanonicalFile(target);
  const fileSystem = yield* FileSystem.FileSystem;
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${database}${suffix}`;
    const exists = yield* fileSystem
      .exists(sidecar)
      .pipe(Effect.mapError((cause) => failure("invalid_configuration", cause)));
    if (!exists) continue;
    // SQLite removes its -wal/-shm files when the last connection closes, so a
    // sidecar can vanish between the two checks. Gone is fine; anything else isn't.
    yield* validateCanonicalFile(sidecar).pipe(
      Effect.catch((error) =>
        fileSystem.exists(sidecar).pipe(
          Effect.orElseSucceed(() => true),
          Effect.flatMap((still) => (still ? Effect.fail(error) : Effect.void)),
        ),
      ),
    );
  }
  return database;
});

interface PendingRow {
  readonly payload: string;
}

interface DeliveryRow {
  readonly recipientId: string;
  readonly state: string;
  readonly revision: number;
  readonly error: string | null;
}

interface CountRow {
  readonly n: number;
}

interface IdRow {
  readonly id: string;
}

interface PersonRow {
  readonly id: string;
  readonly title: string;
}

function deferredUntil(
  store: BoardStore,
  message: ReturnType<BoardStore["get"]>,
  nowMs: number,
): string | null {
  const schedule = store.db
    .prepare<PendingRow>(
      "SELECT payload FROM history WHERE message_id=? AND kind='assignment-queue' ORDER BY rowid DESC LIMIT 1",
    )
    .get(message.id);
  if (schedule === undefined) return null;
  const pending = decodePendingSchedule(schedule.payload);
  if (Option.isNone(pending)) return null;
  const until = DateTime.make(pending.value.until);
  if (
    Option.isNone(until) ||
    DateTime.toEpochMillis(until.value) <= nowMs ||
    pending.value.recipient !== message.requestOwner ||
    message.archived ||
    message.requestStatus === "done"
  ) {
    return null;
  }
  return DateTime.formatIso(until.value);
}

function decorate(
  store: BoardStore,
  message: ReturnType<BoardStore["get"]>,
  nowMs: number,
  body: false,
): BoardMessageSummary;
function decorate(
  store: BoardStore,
  message: ReturnType<BoardStore["get"]>,
  nowMs: number,
  body: true,
): BoardMessage;
function decorate(
  store: BoardStore,
  message: ReturnType<BoardStore["get"]>,
  nowMs: number,
  body: boolean,
): BoardMessageSummary | BoardMessage {
  const task = taskView(store, message.id);
  const base = {
    id: message.id,
    title: message.title,
    author: message.author,
    recipients: message.recipients.map(({ id, readRevision }) => ({ id, readRevision })),
    requestOwner: message.requestOwner,
    requestStatus: message.requestStatus,
    ...(task ? { task: task.task } : {}),
    updatedAt: message.updatedAt,
    revision: message.revision,
    parentId: message.parentId,
    kind: message.kind,
    ...messageBadges(store, message),
    archived: message.archived,
    createdAt: message.date,
    deferredUntil: deferredUntil(store, message, nowMs),
    delivery: task
      ? task.delivery
      : store.db
          .prepare<DeliveryRow>(
            "SELECT recipient_id AS recipientId,state,revision,last_error AS error FROM jobs WHERE message_id=? AND revision=? AND state != 'superseded' ORDER BY rowid",
          )
          .all(message.id, message.revision)
          .map(({ recipientId, state, revision, error }) => ({
            recipientId,
            state,
            revision,
            ...(typeof error === "string" ? { error } : {}),
          })),
  };
  return body ? { ...base, body: message.body } : base;
}

function withStore<A>(database: string, use: (store: BoardStore) => A): A {
  const store = openExistingBoardStore({ path: database, readOnly: true });
  try {
    return use(store);
  } finally {
    store.close();
  }
}

export class BoardViewService extends Context.Service<
  BoardViewService,
  {
    readonly enabled: Effect.Effect<boolean>;
    /** Bounded legacy process state only; no reasons, counters or delivery proof. */
    readonly legacyDeliveryState: Effect.Effect<DeliveryStatus["state"] | undefined>;
    /**
     * Read every catalog project's Board read-only with `use`. A project that can't be
     * read is reported by name with its cause, never dropped, so coverage stays honest.
     */
    readonly humanRead: <A>(use: (projectId: string, store: BoardStore) => A) => Effect.Effect<
      {
        readonly projects: ReadonlyArray<{
          readonly projectId: string;
          readonly title: string;
          /** The Board file it was read from, when its mapping resolved. */
          readonly database?: string;
          readonly value?: A;
          readonly cause?: unknown;
        }>;
      },
      BoardViewFailure
    >;
    /** Read one catalog project's Board, without scanning unrelated projects. */
    readonly humanReadProject: <A>(projectId: string, use: (store: BoardStore) => A) => Effect.Effect<A, BoardViewFailure>;
    /** One catalog project's Board, writable. Only the user's Inbox answers use this. */
    readonly humanWrite: <A>(
      projectId: string,
      use: (store: BoardStore) => A,
    ) => Effect.Effect<A, BoardViewFailure>;
    /** Resolve Board paths through the shared bounded catalog cache. */
    readonly listProjects: (callerType?: CallerType) => Effect.Effect<
      ReadonlyArray<{
        readonly projectId: string;
        readonly title: string;
        readonly database: string;
      }>,
      BoardViewFailure
    >;
    readonly catalog: Effect.Effect<
      { projects: ReadonlyArray<{ projectId: string; title: string }> },
      BoardViewFailure
    >;
    readonly list: (filters?: BoardListFilters) => Effect.Effect<BoardListResult, BoardViewFailure>;
    readonly detail: (
      messageId: string,
      projectId?: string,
    ) => Effect.Effect<BoardDetailResult, BoardViewFailure>;
  }
>()("t3/board/BoardViewService") {}

export const boardViewEnabled = (root: string | undefined) =>
  Effect.gen(function* () {
    const profile = yield* resolveProfile(root);
    if (profile.version === PROFILE_VERSION) {
      yield* resolveBoardDatabaseFile(profile.database);
      return true;
    }
    // Boards are created for projects automatically, so an empty catalog is still on.
    if (profile.projects.length === 0) return true;
    for (const project of profile.projects) {
      const usable = yield* resolveBoardDatabaseFile(project.database).pipe(
        Effect.match({ onFailure: () => false, onSuccess: () => true }),
      );
      if (usable) return true;
    }
    return false;
  }).pipe(Effect.orElseSucceed(() => false));

export const make = Effect.fn("BoardViewService.make")(function* (
  root: string | undefined,
): Effect.fn.Return<
  BoardViewService["Service"],
  never,
  FileSystem.FileSystem | Path.Path | Scope.Scope
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // A phone snapshot asks for Board facts repeatedly while opening its three
  // subscriptions. Resolve and validate the private Board catalog once for a
  // short window, then re-read it so edited/replaced catalog and database files
  // are picked up without requiring a server restart.
  const resolvedBoards = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "boards") =>
      resolveProjectBoardCatalog(root).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    timeToLive: "30 seconds",
  });
  const resolvedBoardCatalog = Cache.get(resolvedBoards, "boards");
  const resolve = (projectId?: string) =>
    Effect.flatMap(resolvedBoardCatalog, (catalog) => {
      if (catalog.legacyDatabase !== undefined) {
        if (projectId !== undefined) return failure("not_configured");
        return isBoardViewFailure(catalog.legacyDatabase)
          ? Effect.fail(catalog.legacyDatabase)
          : Effect.succeed(catalog.legacyDatabase);
      }
      if (projectId === undefined) return failure("not_configured");
      const project = catalog.projects.find((candidate) => candidate.projectId === projectId);
      if (!project) return failure("not_configured");
      return "error" in project ? Effect.fail(project.error) : Effect.succeed(project.database);
    });
  const listProjects = Effect.fn("BoardViewService.listProjects")(function* (
    callerType: CallerType = "unknown",
  ): Effect.fn.Return<
    ReadonlyArray<{
      readonly projectId: string;
      readonly title: string;
      readonly database: string;
    }>,
    BoardViewFailure
  > {
    yield* Effect.annotateCurrentSpan("caller.type", callerType);
    const catalog = yield* resolvedBoardCatalog.pipe(
      Effect.catchTag("BoardViewFailure", (error) =>
        Cache.invalidate(resolvedBoards, "boards").pipe(Effect.andThen(Effect.fail(error))),
      ),
    );
    if (catalog.legacyDatabase !== undefined) return [];
    const projects = [];
    for (const project of catalog.projects) {
      if ("error" in project) {
        yield* Cache.invalidate(resolvedBoards, "boards");
        return yield* project.error;
      }
      projects.push(project);
    }
    return projects;
  });
  const catalog = resolveProfile(root).pipe(
    Effect.map((profile) => ({
      projects:
        profile.version === PROFILE_VERSION
          ? []
          : profile.projects.map(({ projectId, title }) => ({ projectId, title })),
    })),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  const enabled = boardViewEnabled(root).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );

  const list = Effect.fn("BoardViewService.list")(function* (
    filters: BoardListFilters = {},
  ): Effect.fn.Return<BoardListResult, BoardViewFailure> {
    const database = yield* resolve(filters.projectId);
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    return yield* Effect.try({
      try: () =>
        withStore(database, (store) => {
          const where = ["m.id NOT LIKE 'turnless-meeting-copy:%'", "json_extract(m.metadata, '$.meeting') IS NULL"];
          const parameters: Array<string | number> = [];
          if (!(filters.includeArchived ?? false)) where.push("m.archived=0");
          if (filters.announcementsOnly ?? false) where.push("m.kind='broadcast'");
          if (filters.status !== undefined) {
            where.push("m.request_owner IS NOT NULL AND m.request_status=?");
            parameters.push(filters.status);
          }
          if (filters.agent !== undefined) {
            where.push(
              "(m.author=? OR m.request_owner=? OR EXISTS(SELECT 1 FROM message_recipients x WHERE x.message_id=m.id AND x.recipient_id=?))",
            );
            parameters.push(filters.agent, filters.agent, filters.agent);
          }
          if ((filters.search ?? "") !== "") {
            where.push("(instr(lower(m.title),lower(?))>0 OR instr(lower(r.body),lower(?))>0)");
            parameters.push(filters.search ?? "", filters.search ?? "");
          }
          const from = `FROM messages m JOIN revisions r ON r.message_id=m.id AND r.revision=m.revision WHERE ${where.join(" AND ")}`;
          const total = store.db
            .prepare<CountRow>(`SELECT count(*) AS n ${from}`)
            .get(...parameters)?.n;
          if (total === undefined) throw failure("invalid_configuration");
          return {
            total,
            schedules: scheduleView(store, filters.projectId),
            posts: store.db
              .prepare<IdRow>(
                `SELECT m.id ${from} ORDER BY m.updated_at DESC,m.id DESC LIMIT ? OFFSET ?`,
              )
              .all(...parameters, filters.limit ?? 50, filters.offset ?? 0)
              .map((row) => decorate(store, store.get(row.id), nowMs, false)),
            people: store.db
              .prepare<PersonRow>("SELECT id,title FROM recipients ORDER BY title,id")
              .all()
              .map(({ id, title }) => ({ id, title })),
          };
        }),
      catch: (cause) =>
        isBoardViewFailure(cause) ? cause : failure("invalid_configuration", cause),
    });
  });

  const detail = Effect.fn("BoardViewService.detail")(function* (
    messageId: string,
    projectId?: string,
  ): Effect.fn.Return<BoardDetailResult, BoardViewFailure> {
    const database = yield* resolve(projectId);
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    return yield* Effect.try({
      try: () =>
        withStore(database, (store) => {
          if (
            store.db.prepare<IdRow>("SELECT id FROM messages WHERE id=?").get(messageId) ===
            undefined
          ) {
            throw failure("message_not_found");
          }
          let message = store.get(messageId);
          const seen = new Set<string>();
          while (message.parentId !== null) {
            if (seen.has(message.id)) throw failure("invalid_configuration");
            seen.add(message.id);
            message = store.get(message.parentId);
          }
          return {
            message: decorate(store, message, nowMs, true),
            replies: store.db
              .prepare<IdRow>(
                "WITH RECURSIVE replies(id) AS (SELECT id FROM messages WHERE parent_id=? UNION SELECT m.id FROM messages m JOIN replies r ON m.parent_id=r.id) SELECT m.id FROM messages m JOIN replies r ON m.id=r.id ORDER BY m.created_at,m.id",
              )
              .all(message.id)
              .map((row) => decorate(store, store.get(row.id), nowMs, true)),
          };
        }),
      catch: (cause) =>
        isBoardViewFailure(cause) ? cause : failure("invalid_configuration", cause),
    });
  });

  // Resolve from the host's private catalog for each call. Client input never supplies
  // a database, account, owner, coordinator or authorization reference.
  const workUse = Effect.fn("BoardViewService.workUse")(function* <A>(
    projectId: string,
    writable: boolean,
    use: (store: BoardStore) => A,
  ) {
    if (!projectId.trim() || projectId.length > 1000) return yield* failure("not_configured");
    const database = yield* resolve(projectId);
    return yield* Effect.try({
      try: () => {
        const store = openExistingBoardStore({ path: database, readOnly: !writable });
        try {
          return use(store);
        } finally {
          store.close();
        }
      },
      catch: (cause) => failure("invalid_configuration", cause),
    });
  });
  // Most projects share one company Board: open each database once per read,
  // not once per project.
  const humanRead = <A>(use: (projectId: string, store: BoardStore) => A) =>
    Effect.gen(function* () {
      // listProjectBoards validates each unique database once and returns its
      // canonical path. Resolving by projectId here re-read and revalidated the
      // same profile and database for every project (often dozens of times per
      // phone snapshot).
      const { projects } = yield* resolvedBoardCatalog;
      const resolved = projects.map((project) =>
        "error" in project
          ? { project, error: project.error }
          : { project, database: project.database },
      );
      const reads = yield* Effect.try({
        try: () => {
          const stores = new Map<string, BoardStore>();
          try {
            return resolved.map((entry) => {
              if ("error" in entry)
                return { ...entry.project, cause: entry.error.cause ?? entry.error };
              try {
                let store = stores.get(entry.database);
                if (!store) {
                  store = openExistingBoardStore({ path: entry.database, readOnly: true });
                  stores.set(entry.database, store);
                }
                return { ...entry.project, value: use(entry.project.projectId, store) };
              } catch (cause) {
                return { ...entry.project, cause };
              }
            });
          } finally {
            for (const store of stores.values()) store.close();
          }
        },
        catch: (cause) => failure("invalid_configuration", cause),
      });
      return { projects: reads };
    });
  return BoardViewService.of({
    enabled,
    legacyDeliveryState: Effect.sync(() => {
      const state = readDeliveryStatus(root)?.state;
      return ["idle", "running", "stalled", "stopped"].includes(state ?? "") ? state : undefined;
    }).pipe(Effect.catchCause(() => Effect.succeed(undefined))),
    humanRead,
    humanReadProject: (projectId, use) => workUse(projectId, false, use),
    humanWrite: (projectId, use) => workUse(projectId, true, use),
    listProjects,
    catalog,
    list,
    detail,
  });
});

export const layer = Layer.effect(
  BoardViewService,
  Effect.flatMap(HostProcessEnvironment, (environment) =>
    make(environment.TURNLESS_EXPERIMENT_ROOT),
  ),
);
