// @effect-diagnostics globalFetchInEffect:off - narrow native request to Electron's inherited custody broker, as the actas.* commands do.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import { ServerConfig } from "../config.ts";
import { liveWorkflowRuns, onWorkflowRunsChanged } from "../mcp/agentRunSeats.ts";

/** Re-sent this often even with no change, so custody relearns the live runs after its own restart. */
export const ACTAS_WORKFLOW_RUNS_REFRESH_MS = 60_000;

/**
 * Host custody lets a workflow's ActAs seat act only for a run of it that is live. Tell custody the complete
 * list at once whenever a workflow run starts or ends (an ended run's copies are revoked then), and every
 * minute regardless. A failed send only leaves custody's last list: an ended run may keep a copy until its
 * own expiry (at most 15 minutes), and a new run is refused until the next send.
 */
export const makeActAsWorkflowRuns = Effect.fn("Turnless.makeActAsWorkflowRuns")(function* () {
  const broker = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig))?.actasCustody;
  if (!broker) return Effect.void as Effect.Effect<void>;
  const send = Effect.suspend(() =>
    Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({ operation: "workflow-runs", runs: liveWorkflowRuns() })).pipe(
    Effect.flatMap((body) => Effect.tryPromise(async () => {
      // The capability and the custody reply never reach logs.
      const response = await fetch(broker.url, {
        method: "POST", headers: { Authorization: "Bearer " + broker.token, "Content-Type": "application/json" },
        body, signal: AbortSignal.timeout(60_000), redirect: "error",
      });
      await response.body?.cancel().catch(() => {});
      return response.ok;
    })),
    Effect.orElseSucceed(() => false),
  );
  const loop: Effect.Effect<void> = Effect.gen(function* () {
    const wake = yield* Queue.dropping<void>(1);
    const stop = onWorkflowRunsChanged(() => { Queue.offerUnsafe(wake, undefined); });
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    let failures = 0;
    for (;;) {
      const ok = yield* send;
      failures = ok ? 0 : Math.min(failures + 1, 5);
      yield* Effect.raceFirst(Effect.sleep(ok ? ACTAS_WORKFLOW_RUNS_REFRESH_MS : 5_000 * failures), Queue.take(wake));
    }
  }).pipe(Effect.scoped);
  return loop;
});
