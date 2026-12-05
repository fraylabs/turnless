import { CommandId, EventId, type ThreadId } from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { isTurnlessDelivery } from "../coordination/TaskDeliveryCommand.ts";
import * as OrchestrationEngine from "./Services/OrchestrationEngine.ts";

/** The failure detail for a turn start the app quit before; delivery treats it as safe to retry. */
export const APP_QUIT_BEFORE_START = "The app quit before this turn started";

/** Holds survive restart until an explicit successor or a provider receipt resolves them. */
export const providerStartIsHeld = (threadId: ThreadId, messageId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ held: number }>`
      SELECT 1 AS held FROM orchestration_events a
      WHERE a.aggregate_kind='thread' AND a.stream_id=${threadId}
        AND a.sequence > (SELECT m.sequence FROM orchestration_events m
          WHERE m.aggregate_kind='thread' AND m.stream_id=a.stream_id AND m.event_type='thread.message-sent'
            AND json_extract(m.payload_json,'$.messageId')=${messageId}
          ORDER BY m.sequence DESC LIMIT 1)
        AND a.event_type='thread.activity-appended'
        AND json_extract(a.payload_json,'$.activity.kind') IN ('provider.capacity.waiting','provider.capacity.claimed')
        AND json_extract(a.payload_json,'$.activity.payload.requestId')=${messageId}
        AND NOT EXISTS (SELECT 1 FROM orchestration_events x
          WHERE x.aggregate_kind='thread' AND x.stream_id=a.stream_id AND x.sequence>a.sequence
            AND (x.event_type IN ('thread.session-stop-requested','thread.turn-interrupt-requested',
              'thread.turn-start-requested','thread.settled','thread.deleted')
              OR (x.event_type='thread.activity-appended'
                AND json_extract(x.payload_json,'$.activity.kind') IN ('provider.turn.input.accepted','provider.turn.start.failed')
                AND json_extract(x.payload_json,'$.activity.payload.requestId')=${messageId})))
      LIMIT 1`;
    return rows.length > 0;
  });

/** A start's latest capacity state. Waiting holds it; a claim has ended the hold, whether or not a receipt followed. */
export const latestStartCapacity = (threadId: ThreadId, messageId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      kind: string;
      eventId: string | null;
      reason: string | null;
      summary: string;
      sequence: number;
      blockerKind: string | null;
      blockerDetail: string | null;
      blockerAccount: string | null;
      nextCheckAt: number | null;
    }>`
      SELECT json_extract(payload_json,'$.activity.kind') AS kind,
        json_extract(payload_json,'$.activity.payload.eventId') AS "eventId",
        json_extract(payload_json,'$.activity.summary') AS summary, sequence,
        json_extract(payload_json,'$.activity.payload.reason') AS reason,
        json_extract(payload_json,'$.activity.payload.blocker.kind') AS "blockerKind",
        json_extract(payload_json,'$.activity.payload.blocker.detail') AS "blockerDetail",
        json_extract(payload_json,'$.activity.payload.blocker.providerInstanceId') AS "blockerAccount",
        json_extract(payload_json,'$.activity.payload.nextCheckAt') AS "nextCheckAt"
      FROM orchestration_events WHERE aggregate_kind='thread' AND stream_id=${threadId}
        AND event_type='thread.activity-appended'
        AND sequence>(SELECT sequence FROM orchestration_events WHERE aggregate_kind='thread' AND stream_id=${threadId}
          AND event_type='thread.message-sent' AND json_extract(payload_json,'$.messageId')=${messageId} ORDER BY sequence DESC LIMIT 1)
        AND json_extract(payload_json,'$.activity.kind') IN ('provider.capacity.waiting','provider.capacity.selected','provider.capacity.claimed')
        AND json_extract(payload_json,'$.activity.payload.requestId')=${messageId}
      ORDER BY sequence DESC LIMIT 1`;
    return rows[0];
  });

/** A latest pre-boot input with no adoption, failure or live hold. Callers must also prove no live provider. */
export const interruptedProviderStart = (threadId: ThreadId, throughSequence = 0) =>
  Effect.gen(function* () {
    const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
    if (Option.isNone(sqlOption)) return null;
    const sql = sqlOption.value;
    const rows = yield* sql.unsafe<{ messageId: string; commandId: string; sequence: number }>(
      `
    SELECT json_extract(m.payload_json,'$.messageId') AS messageId, m.command_id AS commandId, m.sequence AS sequence
    FROM (SELECT * FROM orchestration_events
      WHERE aggregate_kind='thread' AND stream_id=? AND event_type='thread.message-sent'
        AND json_extract(payload_json,'$.role')='user'
      ORDER BY sequence DESC LIMIT 1) m
    WHERE lower(trim(json_extract(m.payload_json,'$.text'))) != '/compact'
      AND (m.sequence<=? OR (
        EXISTS (SELECT 1 FROM orchestration_events w
          WHERE w.stream_id=m.stream_id AND w.aggregate_kind='thread' AND w.sequence>m.sequence
            AND w.event_type='thread.activity-appended'
            AND json_extract(w.payload_json,'$.activity.kind')='provider.capacity.waiting'
            AND json_extract(w.payload_json,'$.activity.payload.requestId')=json_extract(m.payload_json,'$.messageId')
            AND EXISTS (SELECT 1 FROM orchestration_events stop
              WHERE stop.stream_id=m.stream_id AND stop.aggregate_kind='thread' AND stop.sequence>w.sequence
                AND stop.event_type IN ('thread.session-stop-requested','thread.turn-interrupt-requested','thread.settled'))
            AND NOT EXISTS (SELECT 1 FROM orchestration_events successor
              WHERE successor.stream_id=m.stream_id AND successor.aggregate_kind='thread' AND successor.sequence>w.sequence
                AND successor.event_type='thread.turn-start-requested'))
        AND NOT EXISTS (SELECT 1 FROM orchestration_events sent
          WHERE sent.stream_id=m.stream_id AND sent.aggregate_kind='thread' AND sent.sequence>m.sequence
            AND sent.event_type='thread.activity-appended'
            AND json_extract(sent.payload_json,'$.activity.payload.requestId')=json_extract(m.payload_json,'$.messageId')
            AND json_extract(sent.payload_json,'$.activity.kind') IN ('provider.capacity.claimed','provider.capacity.selected'))))
      AND NOT EXISTS (SELECT 1 FROM orchestration_events sent
        WHERE sent.stream_id=m.stream_id AND sent.aggregate_kind='thread' AND sent.sequence>m.sequence AND sent.sequence>?
          AND sent.event_type='thread.activity-appended'
          AND json_extract(sent.payload_json,'$.activity.payload.requestId')=json_extract(m.payload_json,'$.messageId')
          AND json_extract(sent.payload_json,'$.activity.kind') IN ('provider.capacity.claimed','provider.capacity.selected'))
      AND EXISTS (SELECT 1 FROM orchestration_events start
        WHERE start.stream_id=m.stream_id AND start.aggregate_kind='thread'
          AND start.sequence>m.sequence
          AND start.event_type='thread.turn-start-requested' AND start.command_id=m.command_id)
      AND NOT EXISTS (SELECT 1 FROM projection_turns t WHERE t.thread_id=m.stream_id
        AND t.pending_message_id=json_extract(m.payload_json,'$.messageId') AND t.turn_id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM orchestration_events a
        WHERE a.stream_id=m.stream_id AND a.aggregate_kind='thread' AND a.sequence>m.sequence
          AND a.event_type='thread.activity-appended'
          AND json_extract(a.payload_json,'$.activity.payload.requestId')=json_extract(m.payload_json,'$.messageId')
          AND json_extract(a.payload_json,'$.activity.kind') IN ('provider.turn.input.accepted','provider.turn.start.failed'))`,
      [threadId, throughSequence, throughSequence],
    );
    const old = rows[0];
    if (!old) return null;
    if (
      yield* providerStartIsHeld(threadId, old.messageId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      )
    )
      return null;
    return old;
  });

/** Recover only starts whose provider process vanished before adopting input. */
export const recoverInterruptedProviderStart = (
  threadId: ThreadId,
  throughSequence = 0,
  detail?: string,
) =>
  Effect.gen(function* () {
    const old = yield* interruptedProviderStart(threadId, throughSequence);
    if (!old) return false;
    const reason =
      detail ??
      (old.sequence > throughSequence
        ? "Stopped while waiting for account capacity"
        : APP_QUIT_BEFORE_START);
    const crypto = yield* Crypto.Crypto;
    const engine = yield* OrchestrationEngine.OrchestrationEngineService;
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* engine.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make(`interrupted-start:${old.messageId}`),
      threadId,
      createdAt,
      activity: {
        id: EventId.make(yield* crypto.randomUUIDv4),
        kind: "provider.turn.start.failed",
        tone: "error",
        summary: reason,
        turnId: null,
        createdAt,
        payload: {
          requestId: old.messageId,
          detail: reason,
          ...(reason === APP_QUIT_BEFORE_START || isTurnlessDelivery(old.commandId)
            ? { safeToRetry: true }
            : {}),
        },
      },
    });
    return true;
  });
