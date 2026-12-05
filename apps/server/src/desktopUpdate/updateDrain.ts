// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { DesktopUpdateDrainInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProviderCommandReactorShape } from "../orchestration/Services/ProviderCommandReactor.ts";
import type { ProviderService } from "../provider/Services/ProviderService.ts";

export class DesktopUpdateDrainRejectedError extends Schema.TaggedErrorClass<DesktopUpdateDrainRejectedError>()(
  "DesktopUpdateDrainRejectedError",
  { reason: Schema.String },
) {
  override get message() {
    return this.reason;
  }
}

/** Pause is ordered with turn admission; existing provider outcomes still flow. */
export const handleDesktopUpdateDrain = (
  engine: Pick<OrchestrationEngineShape, "readAdmissions" | "pauseAdmissions" | "resumeAdmissions">,
  input: typeof DesktopUpdateDrainInput.Type,
  reactor: Pick<ProviderCommandReactorShape, "readMaintenanceWork">,
  providers: Pick<ProviderService["Service"], "listSessions">,
) =>
  Effect.gen(function* () {
    if (
      !engine.readAdmissions ||
      !engine.pauseAdmissions ||
      !engine.resumeAdmissions ||
      !reactor.readMaintenanceWork ||
      !providers.listSessions
    ) {
      return yield* new DesktopUpdateDrainRejectedError({
        reason: "This server cannot safely drain for an update.",
      });
    }
    const token = `desktop-update:${input.token}`;
    let barrier = yield* engine.readAdmissions;
    if (input.action === "begin")
      barrier = yield* engine.pauseAdmissions(token, barrier.generation);
    else if (barrier.paused && barrier.ownerToken !== token) {
      return yield* new DesktopUpdateDrainRejectedError({
        reason: "Another maintenance operation owns the pause.",
      });
    }
    if (input.action === "status" && (!barrier.paused || barrier.ownerToken !== token)) {
      return yield* new DesktopUpdateDrainRejectedError({
        reason: "The update drain is no longer active.",
      });
    }
    if (input.action === "cancel" && barrier.paused) {
      barrier = yield* engine.resumeAdmissions(barrier.generation, token);
    }
    const maintenance = yield* reactor.readMaintenanceWork;
    // Projection status may be stale; live transports and in-flight reactor calls
    // are the restart barrier. Parked intents wait for resume and must not deadlock it.
    const sessions = yield* providers.listSessions();
    const activeTurns = sessions.filter(
      (s) =>
        s.status !== "closed" &&
        s.status !== "error" &&
        (s.activeTurnId || s.status === "running" || s.status === "connecting"),
    ).length;
    return {
      activeTurns: activeTurns + (maintenance.drained ? 0 : 1),
      generation: barrier.generation,
    };
  });
