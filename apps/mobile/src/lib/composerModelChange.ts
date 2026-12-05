import type { ModelSelection } from "@t3tools/contracts";

import { modelSelectionsEqual } from "../state/thread-outbox-model";

/**
 * A composer pick saves to the thread only when it differs from the saved
 * model. The guard pins the save to the model the phone last read, so the
 * server refuses it if the thread changed elsewhere.
 */
export type ComposerModelChange =
  | { readonly kind: "unchanged" }
  | { readonly kind: "save"; readonly expectedModelSelection: ModelSelection };

export function resolveComposerModelChange(input: {
  readonly saved: ModelSelection | undefined;
  readonly picked: ModelSelection;
}): ComposerModelChange {
  if (input.saved === undefined || modelSelectionsEqual(input.picked, input.saved)) {
    return { kind: "unchanged" };
  }
  return { kind: "save", expectedModelSelection: input.saved };
}

export function composerModelChangeFailureMessage(error: unknown): string {
  return error instanceof Error && error.message.includes("Thread model selection changed")
    ? "The model changed on another device. This chat now shows its current model."
    : "The model could not be saved. The thread keeps its current model.";
}
