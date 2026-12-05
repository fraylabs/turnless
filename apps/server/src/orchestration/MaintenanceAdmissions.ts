import * as Schema from "effect/Schema";
import { OrchestrationAdmissionsPausedError } from "@t3tools/contracts";
export { OrchestrationAdmissionsPausedError };

/** Fixed lease: status polling and repeated begin requests must not extend it. */
export const DESKTOP_UPDATE_PAUSE_TTL = "30 minutes";

export interface AdmissionBarrierState {
  readonly generation: number;
  readonly paused: boolean;
  readonly ownerToken: string | null;
  readonly lastAdmittedSequence: number;
  readonly changedAt: string;
}

export class AdmissionBarrierConflictError extends Schema.TaggedErrorClass<AdmissionBarrierConflictError>()(
  "AdmissionBarrierConflictError",
  { expectedGeneration: Schema.Number, actualGeneration: Schema.Number, paused: Schema.Boolean },
) {
  override get message(): string {
    return `Admission barrier changed: expected ${this.expectedGeneration}, actual ${this.actualGeneration}, paused=${this.paused}`;
  }
}

/** Provider outcomes and stop/interrupt observations must continue during maintenance. */
export function allowedDuringMaintenance(type: string, ownerToken?: string | null): boolean {
  return (
    (ownerToken?.startsWith("desktop-update:") === true &&
      ["thread.approval.respond", "thread.user-input.respond"].includes(type)) ||
    type === "thread.turn.interrupt" ||
    type === "thread.session.stop" ||
    type === "thread.session.set" ||
    type === "thread.message.assistant.delta" ||
    type === "thread.message.assistant.complete" ||
    type === "thread.activity.append" ||
    type === "thread.turn.diff.complete" ||
    type === "thread.revert.complete" ||
    type === "thread.title.regeneration.complete"
  );
}
