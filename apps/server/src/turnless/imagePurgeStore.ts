// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics preferSchemaOverJson:off - stored activity payloads are opaque JSON.
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  holdsImagePlaceholder,
  IMAGE_PLACEHOLDER,
  redactActivityPair,
  toolCallIdOf,
} from "./imageRedaction.ts";

export const MAX_PURGE_ACTIVITIES = 100;

/** A refusal with nothing changed; the detail never holds image content. */
export class ImagePurgeRefused extends Schema.TaggedErrorClass<ImagePurgeRefused>()(
  "ImagePurgeRefused",
  { detail: Schema.String, missing: Schema.optionalKey(Schema.Boolean) },
) {}

export type ImagePurgeSelection =
  | { readonly activityIds: readonly string[] }
  | { readonly since: string; readonly until: string };

export interface ImagePurgeStoreResult {
  /** Activities whose event and projection copies held at least one image. */
  readonly activities: number;
  /** Image blocks replaced in each store (the two are equal or the purge refuses). */
  readonly images: number;
  /** Requested activities with no image to remove; left untouched. */
  readonly withoutImages: number;
  /** Selected activities whose images an earlier purge already replaced; their transcripts may still hold them. */
  readonly alreadyPurged: number;
  /** Tool call IDs of the activities that held images now or were purged earlier, for the transcript step. */
  readonly toolCallIds: readonly string[];
  /** Those activities (held or purged images) that name no tool call, so no transcript can be matched to them. */
  readonly withoutToolCallId: number;
}

const refuse = (detail: string) => new ImagePurgeRefused({ detail });

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** An ISO time with an explicit zone, as the full ISO string stored in created_at; undefined if invalid. */
export const normalizeWindowTime = (value: string): string | undefined => {
  if (!ISO_TIME.test(value)) return undefined;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
};

/**
 * Remove image blocks from the matching tool.completed activities of one thread.
 * The event store copy (what replay projects from) and the projection copy are
 * matched by thread and activity ID and written in one transaction; any refusal
 * rolls both back. With dryRun nothing is written. Counts only: no image or
 * payload text is returned. The caller must have authorized the operation.
 */
export const redactThreadImages = Effect.fn("Turnless.redactThreadImages")(function* (
  threadId: string,
  selection: ImagePurgeSelection,
  dryRun: boolean,
) {
  const sql = yield* SqlClient.SqlClient;
  const body = Effect.gen(function* () {
    let ids: readonly string[];
    if ("activityIds" in selection) {
      ids = selection.activityIds;
      if (
        ids.length === 0 ||
        ids.length > MAX_PURGE_ACTIVITIES ||
        new Set(ids).size !== ids.length ||
        ids.some((id) => id === "")
      )
        return yield* refuse(`Give 1 to ${MAX_PURGE_ACTIVITIES} distinct activity IDs.`);
    } else {
      const since = normalizeWindowTime(selection.since);
      const until = normalizeWindowTime(selection.until);
      if (since === undefined || until === undefined)
        return yield* refuse(
          "since and until must be ISO times with a zone, like 2026-11-12T01:35:00Z.",
        );
      if (since > until) return yield* refuse("since must not be after until.");
      const found = yield* sql<{ activityId: string }>`
        SELECT activity_id AS "activityId" FROM projection_thread_activities
        WHERE thread_id = ${threadId} AND kind = 'tool.completed'
          AND created_at >= ${since} AND created_at <= ${until}
          AND (instr(payload_json, '"image"') > 0 OR instr(payload_json, ${IMAGE_PLACEHOLDER}) > 0)
        ORDER BY created_at, activity_id LIMIT ${MAX_PURGE_ACTIVITIES + 1}`;
      if (found.length > MAX_PURGE_ACTIVITIES)
        return yield* refuse(
          `More than ${MAX_PURGE_ACTIVITIES} activities match; narrow the window.`,
        );
      ids = found.map((row) => row.activityId);
    }
    let activities = 0;
    let images = 0;
    let withoutImages = 0;
    let alreadyPurged = 0;
    let withoutToolCallId = 0;
    const toolCallIds: string[] = [];
    for (const id of ids) {
      const rows = yield* sql<{ payload: string }>`
        SELECT payload_json AS payload FROM projection_thread_activities
        WHERE thread_id = ${threadId} AND activity_id = ${id} AND kind = 'tool.completed'`;
      const events = yield* sql<{ sequence: number; payload: string }>`
        SELECT sequence, payload_json AS payload FROM orchestration_events
        WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
          AND event_type = 'thread.activity-appended'
          AND json_extract(payload_json, '$.activity.id') = ${id}`;
      if (rows.length !== 1 || events.length !== 1)
        return yield* refuse(
          "An activity has no tool result in this thread, or its stored copies are ambiguous.",
        );
      const pair = yield* Effect.try({
        try: () =>
          redactActivityPair(
            JSON.parse(events[0]!.payload),
            JSON.parse(rows[0]!.payload),
            threadId,
            id,
          ),
        catch: (cause) =>
          refuse(
            cause instanceof Error ? cause.message : "An activity's stored copies are invalid.",
          ),
      });
      const toolCallId = toolCallIdOf(JSON.parse(rows[0]!.payload));
      if (pair.images === 0) {
        withoutImages++;
        // An earlier purge left its placeholder: the transcript may still hold the image.
        if (holdsImagePlaceholder(JSON.parse(rows[0]!.payload))) {
          alreadyPurged++;
          if (toolCallId) toolCallIds.push(toolCallId);
          else withoutToolCallId++;
        }
        continue;
      }
      if (toolCallId) toolCallIds.push(toolCallId);
      else withoutToolCallId++;
      if (!dryRun) {
        const eventJson = JSON.stringify(pair.eventPayload);
        const projectionJson = JSON.stringify(pair.projectionPayload);
        yield* sql`UPDATE orchestration_events SET payload_json = ${eventJson}
          WHERE sequence = ${events[0]!.sequence}`;
        yield* sql`UPDATE projection_thread_activities SET payload_json = ${projectionJson}
          WHERE thread_id = ${threadId} AND activity_id = ${id}`;
      }
      activities++;
      images += pair.images;
    }
    return {
      activities,
      images,
      withoutImages,
      alreadyPurged,
      toolCallIds,
      withoutToolCallId,
    } satisfies ImagePurgeStoreResult;
  });
  return yield* dryRun ? body : sql.withTransaction(body);
});
