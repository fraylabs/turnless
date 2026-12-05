// @effect-diagnostics globalFetchInEffect:off - narrow native request to Electron's inherited custody broker, as the actas.* commands do.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ServerConfig } from "../config.ts";
import { nativeActAsRoster } from "../mcp/toolkits/board/actasConnect.ts";
import type { ProjectBoardService } from "../mcp/ProjectBoardService.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";

/**
 * ActAs treats every seat binding as revoked once the enrolled roster's 5-minute lifetime passes. While host custody
 * holds an enrolled roster, re-send the current complete native roster well inside that lifetime, and at once when
 * the roster changes so an archive revokes promptly. Any failure only lets the roster lapse: access fails closed.
 */
export const ACTAS_ROSTER_REFRESH_MS = 2 * 60_000;
/** Local roster reads only (no ActAs call) between refreshes, to catch changes no thread event announced. */
export const ACTAS_ROSTER_CHECK_MS = 30_000;
/** Retries after consecutive failures; never faster than every 30 s, at worst every 5 minutes. */
export const ACTAS_ROSTER_RETRY_MS = [30_000, 60_000, 120_000, 240_000, 300_000] as const;

export type NativeActAsRoster = { readonly activeThreadIds: ReadonlyArray<string>; readonly nativeRosterProofDigest: string };
export type ActAsRosterKeepaliveOutcome =
  | "refreshed" | "not-loaded" | "not-owner" | "not-enrolled"
  | "custody-refused" | "custody-unavailable" | "invalid-response";
const settled = new Set<ActAsRosterKeepaliveOutcome>(["refreshed", "not-loaded", "not-owner", "not-enrolled"]);
const rosterEvents = new Set(["thread.created", "thread.archived", "thread.unarchived", "thread.deleted"]);

/** Fixed outcome codes from the custody reply; never its body. */
export function custodyKeepaliveOutcome(status: number, body: unknown): ActAsRosterKeepaliveOutcome {
  if (status < 200 || status >= 300) return "custody-refused";
  const value = typeof body === "object" && body !== null ? (body as Record<string, unknown>).result : undefined;
  if (typeof value !== "object" || value === null) return "invalid-response";
  const result = value as Record<string, unknown>;
  if (result.refreshed === true && Number.isSafeInteger(result.revision) && typeof result.expiresAt === "string") return "refreshed";
  if (result.refreshed === false && (result.reason === "not-loaded" || result.reason === "not-owner" || result.reason === "not-enrolled"))
    return result.reason;
  return "invalid-response";
}

/** The named custody owner or configured vault seat, if custody is loaded. */
export function custodyInfrastructureSeat(status: number, body: unknown): string | undefined {
  const value = typeof body === "object" && body !== null ? (body as Record<string, unknown>).result : undefined;
  if (status < 200 || status >= 300 || typeof value !== "object" || value === null) return undefined;
  const seatId = (value as Record<string, unknown>).seatId;
  return typeof seatId === "string" && seatId.length > 0 && seatId.length <= 200 ? seatId : undefined;
}

/**
 * The schedule: read the native roster every check (or on a roster event), send it when its proof changed since the
 * last send or the refresh/retry is due. One log line per outcome change, with counts and fixed codes only.
 */
export const runActAsRosterKeepalive = (deps: {
  /** The current complete native roster, or undefined when it can't be read now. */
  readonly roster: Effect.Effect<NativeActAsRoster | undefined>;
  readonly send: (roster: NativeActAsRoster) => Effect.Effect<ActAsRosterKeepaliveOutcome>;
  /** Completes when the native roster may have changed. */
  readonly changed: Effect.Effect<void>;
}): Effect.Effect<never> => {
  let sentProof: string | undefined;
  let dueAt = 0;
  let failures = 0;
  let last: string | undefined;
  const note = (outcome: string, seats: number) => {
    if (outcome === last) return Effect.void;
    last = outcome;
    const fields = { outcome, seats, failures };
    return settled.has(outcome as ActAsRosterKeepaliveOutcome)
      ? Effect.logInfo("turnless.actas.roster-keepalive", fields)
      : Effect.logWarning("turnless.actas.roster-keepalive", fields);
  };
  const step = Effect.gen(function* () {
    const roster = yield* deps.roster;
    const now = yield* Clock.currentTimeMillis;
    if (roster === undefined) return yield* note("roster-unavailable", 0);
    if (roster.nativeRosterProofDigest === sentProof && now < dueAt) return;
    const outcome = yield* deps.send(roster);
    sentProof = roster.nativeRosterProofDigest;
    failures = settled.has(outcome) ? 0 : failures + 1;
    // Unloaded custody can't renew; ask again on the next check so the roster renews soon after custody loads.
    dueAt = outcome === "not-loaded" ? now : now + (failures === 0 ? ACTAS_ROSTER_REFRESH_MS
      : ACTAS_ROSTER_RETRY_MS[Math.min(failures, ACTAS_ROSTER_RETRY_MS.length) - 1]!);
    yield* note(outcome, roster.activeThreadIds.length);
  }).pipe(Effect.catchCause(() => Effect.void));
  return step.pipe(
    Effect.andThen(Effect.raceFirst(Effect.sleep(ACTAS_ROSTER_CHECK_MS), deps.changed)),
    Effect.forever,
  );
};

/**
 * The live keepalive for the desktop custody broker, run for the delivery loop's lifetime. The roster is read from
 * the company Board as the custody seat that enrolled it, exactly as its
 * actas.management.request roster PUT reads it; custody then refreshes only an already enrolled roster. Until custody
 * is loaded nothing is read or sent. No broker (not the desktop app): nothing runs.
 */
export const makeActAsRosterKeepalive = Effect.fn("Turnless.makeActAsRosterKeepalive")(function* (input: {
  readonly projectBoard: ProjectBoardService["Service"];
  readonly query: ProjectionSnapshotQueryShape;
  readonly engine: OrchestrationEngineShape;
}) {
  const broker = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig))?.actasCustody;
  if (!broker) return Effect.void as Effect.Effect<void>;
  const infrastructureSeat = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({ operation: "infrastructure-seat" }).pipe(
    Effect.flatMap((body) => Effect.tryPromise(async () => {
      const response = await fetch(broker.url, {
        method: "POST", headers: { Authorization: "Bearer " + broker.token, "Content-Type": "application/json" },
        body, signal: AbortSignal.timeout(30_000), redirect: "error",
      });
      return custodyInfrastructureSeat(response.status, await response.json().catch(() => undefined));
    })),
  );
  const roster: Effect.Effect<NativeActAsRoster | undefined> = Effect.gen(function* () {
    const infrastructureThreadId = yield* infrastructureSeat;
    if (infrastructureThreadId === undefined) return undefined;
    const shell = yield* input.query.getShellSnapshot();
    const infrastructure = shell.threads.find((thread) => thread.id === infrastructureThreadId && thread.archivedAt === null);
    if (!infrastructure) return undefined;
    return yield* input.projectBoard.roster(
      { projectId: infrastructure.projectId, invokingThreadId: infrastructure.id, threads: shell.threads },
      (store, principal) => principal.memberIds.includes(infrastructure.id) ? nativeActAsRoster(store, principal.memberIds) : undefined,
      undefined, { readOnly: true });
  }).pipe(Effect.timeout("30 seconds"), Effect.orElseSucceed(() => undefined));
  const send = (current: NativeActAsRoster): Effect.Effect<ActAsRosterKeepaliveOutcome> =>
    Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({ operation: "agent-access-roster-keepalive",
      activeThreadIds: current.activeThreadIds, nativeRosterProofDigest: current.nativeRosterProofDigest }).pipe(
      Effect.flatMap((body) => Effect.tryPromise(async () => {
        // The capability and the custody reply never reach logs; only the fixed outcome code does.
        const response = await fetch(broker.url, {
          method: "POST", headers: { Authorization: "Bearer " + broker.token, "Content-Type": "application/json" },
          body, signal: AbortSignal.timeout(60_000), redirect: "error",
        });
        return custodyKeepaliveOutcome(response.status, await response.json().catch(() => undefined));
      })),
      Effect.orElseSucceed(() => "custody-unavailable" as const),
    );
  const keepalive: Effect.Effect<void> = Effect.gen(function* () {
    const wake = yield* Queue.dropping<void>(1);
    yield* input.engine.streamDomainEvents.pipe(
      Stream.runForEach((event) => rosterEvents.has(event.type) ? Queue.offer(wake, undefined) : Effect.void),
      Effect.forkChild,
    );
    return yield* runActAsRosterKeepalive({ roster, send, changed: Queue.take(wake) });
  });
  return keepalive;
});
