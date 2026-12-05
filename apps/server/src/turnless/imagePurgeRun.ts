// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics preferSchemaOverJson:off - session cursors are opaque provider JSON.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { expandHomePath } from "../pathExpansion.ts";
import { claudeProjectKey } from "../provider/Drivers/ClaudeShadowHome.ts";
import {
  ImagePurgeRefused,
  redactThreadImages,
  type ImagePurgeSelection,
} from "./imagePurgeStore.ts";
import { rewriteImageTranscripts, type WriterStatus } from "./imageTranscriptRewrite.ts";

/** The purge could not run (storage or inventory failure). Nothing was changed. */
export class ImagePurgeUnavailable extends Schema.TaggedErrorClass<ImagePurgeUnavailable>()(
  "ImagePurgeUnavailable",
  { detail: Schema.String },
) {}

const isRefused = Schema.is(ImagePurgeRefused);

export const IMAGE_PURGE_LIMITS = [
  "Transcript counts and completion cover only the Claude Code project folders searched.",
  "Transcripts are rewritten only when no running session may append to the file; a refused file is left unchanged and counted, and rerunning the same command later retries it.",
  "Not covered: SQLite WAL and free pages, backups, provider-side copies, optional provider event logs, context a model already saw, and copies already delivered to open clients.",
  "A running server may keep a recent copy in memory until it restarts.",
] as const;

export interface ImagePurgeRunInput {
  readonly threadId: string;
  readonly selection: ImagePurgeSelection;
  readonly dryRun: boolean;
  /** Claude config directories whose transcripts to inventory. */
  readonly configDirs: ReadonlyArray<string>;
  /** Test seam: runs in each transcript rewrite after the new copy is written, before the final checks. */
  readonly beforeTranscriptRename?: (realPath: string) => void | Promise<void>;
}

const writerFor = (statuses: ReadonlyArray<string>): WriterStatus =>
  statuses.length === 0
    ? "unknown"
    : statuses.some((status) => status !== "stopped" && status !== "error")
      ? "active"
      : "inactive";

const transcriptResult = (
  dryRun: boolean,
  counts: {
    matchingFiles: number;
    rewrittenFiles: number;
    eligibleFiles: number;
    refusedFiles: number;
  },
): string =>
  counts.matchingFiles === 0
    ? "no transcript holds a matching image"
    : dryRun
      ? `dry run: ${counts.eligibleFiles} of ${counts.matchingFiles} transcripts could be rewritten now`
      : counts.refusedFiles === 0
        ? "transcripts rewritten"
        : `${counts.rewrittenFiles} of ${counts.matchingFiles} transcripts rewritten, the rest refused`;

/**
 * Redact the thread's matching tool-result images in the event store and the
 * projection together, then rewrite the transcript files that still hold a matching
 * image (also for results an earlier purge already removed from the stores), refusing
 * any file a session may append to. The caller must have authorized the operation.
 */
export const runImagePurge = Effect.fn("Turnless.runImagePurge")(function* (
  input: ImagePurgeRunInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const unavailable = (detail: string) => () => new ImagePurgeUnavailable({ detail });
  const threads = yield* sql<{ worktreePath: string | null; workspaceRoot: string | null }>`
    SELECT t.worktree_path AS "worktreePath", p.workspace_root AS "workspaceRoot"
    FROM projection_threads t LEFT JOIN projection_projects p ON p.project_id = t.project_id
    WHERE t.thread_id = ${input.threadId}`.pipe(
    Effect.mapError(unavailable("Could not read the thread.")),
  );
  if (threads.length !== 1)
    return yield* new ImagePurgeRefused({ detail: "No thread has that ID.", missing: true });
  const stored = yield* redactThreadImages(input.threadId, input.selection, input.dryRun).pipe(
    Effect.mapError((cause) =>
      isRefused(cause)
        ? cause
        : new ImagePurgeUnavailable({ detail: "The image purge failed; nothing was changed." }),
    ),
  );

  // Transcripts: the writer check reads live session state again for each call.
  const services = yield* Effect.context<never>();
  const readStatuses = Effect.gen(function* () {
    // Both records count: a Claude runtime error projects as "error" while the runtime row
    // can still say "running", so a row is inactive only when both say stopped or error.
    const sessions = yield* sql<{ status: string; runtimeStatus: string; cursor: string }>`
      SELECT s.status AS status, r.status AS "runtimeStatus", r.resume_cursor_json AS cursor
      FROM provider_session_runtime r JOIN projection_thread_sessions s ON s.thread_id = r.thread_id
      WHERE r.resume_cursor_json IS NOT NULL`;
    const statusBySession = new Map<string, string[]>();
    for (const row of sessions) {
      try {
        const cursor = JSON.parse(row.cursor) as { resume?: unknown };
        if (typeof cursor.resume === "string")
          statusBySession.set(cursor.resume, [
            ...(statusBySession.get(cursor.resume) ?? []),
            row.status,
            row.runtimeStatus,
          ]);
      } catch {
        // An unparsable cursor attributes nothing; its files report as writer-unknown.
      }
    }
    return statusBySession;
  });
  // A failed read counts as an unknown writer, so the file is refused.
  const writerOf = async (realPath: string): Promise<WriterStatus> => {
    try {
      const statuses = await Effect.runPromiseWith(services)(readStatuses);
      return writerFor(statuses.get(NodePath.basename(realPath, ".jsonl")) ?? []);
    } catch {
      return "unknown";
    }
  };
  const worktreePath = threads[0]!.worktreePath;
  const workspaceRoot = threads[0]!.workspaceRoot;
  const inventory = yield* Effect.tryPromise({
    try: async () => {
      const keys = new Set<string>();
      let unresolved = 0;
      for (const cwd of [worktreePath, workspaceRoot]) {
        if (!cwd) continue;
        keys.add(claudeProjectKey(NodePath.resolve(cwd)));
        try {
          keys.add(claudeProjectKey(await NodeFSP.realpath(cwd)));
        } catch {
          unresolved++;
        }
      }
      const files: string[] = [];
      const searchedFolders: string[] = [];
      for (const configDir of new Set(input.configDirs)) {
        for (const key of keys) {
          const dir = NodePath.join(NodePath.resolve(expandHomePath(configDir)), "projects", key);
          try {
            for (const name of await NodeFSP.readdir(dir))
              if (name.endsWith(".jsonl")) files.push(NodePath.join(dir, name));
            searchedFolders.push(dir);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") unresolved++;
          }
        }
      }
      const counts =
        stored.toolCallIds.length === 0
          ? {
              filesScanned: 0,
              matchingFiles: 0,
              rewrittenFiles: 0,
              eligibleFiles: 0,
              imagesRemoved: 0,
              activeWriters: 0,
              writerUnknown: 0,
              changedDuringRewrite: 0,
              unreadable: 0,
              refusedFiles: 0,
            }
          : await rewriteImageTranscripts(files, stored.toolCallIds, {
              dryRun: input.dryRun,
              writerOf,
              beforeRename: input.beforeTranscriptRename,
            });
      return {
        ...counts,
        searchedFolders,
        directoriesSearched: searchedFolders.length,
        directoriesUnresolved: unresolved,
      };
    },
    catch: unavailable("Could not inventory the transcripts."),
  });
  const complete =
    inventory.directoriesSearched > 0 &&
    inventory.directoriesUnresolved === 0 &&
    stored.withoutToolCallId === 0 &&
    inventory.refusedFiles === 0;
  return {
    threadId: input.threadId,
    dryRun: input.dryRun,
    eventStore: { activities: stored.activities, images: stored.images },
    projection: { activities: stored.activities, images: stored.images },
    requestedWithoutImages: stored.withoutImages,
    alreadyPurged: stored.alreadyPurged,
    transcripts: {
      purged: !input.dryRun && inventory.rewrittenFiles > 0 && inventory.refusedFiles === 0,
      result: transcriptResult(input.dryRun, inventory),
      ...inventory,
      activitiesWithoutToolCallId: stored.withoutToolCallId,
      complete,
      ...(complete
        ? {}
        : {
            uncertainty:
              "Some transcripts were refused or could not be matched to a tool call, so images may remain in them; rerun when the writers have stopped.",
          }),
    },
    limits: IMAGE_PURGE_LIMITS,
  };
});
