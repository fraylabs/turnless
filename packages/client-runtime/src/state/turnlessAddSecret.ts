import type { TurnlessSecretsAddResult } from "@t3tools/contracts";

export type AddSecretOutcome =
  | { readonly saved: true; readonly text: string }
  | { readonly saved: false; readonly reason: string };

export const ADD_SECRET_NOT_SAVED = "Not saved";
export const ADD_SECRET_KEEP = "Your value is still here; try again.";
export const ADD_SECRET_UNREACHABLE = "Couldn't reach the Mac.";
export const ADD_SECRET_NO_PATH = "ActAs didn't save it.";

/**
 * Add secret: saved only when the Mac returns a /new/ path. Anything else, a refusal, a
 * reply without a path, or no reply at all (null), is shown as "Not saved" with its reason.
 */
export function addSecretOutcome(reply: TurnlessSecretsAddResult | null): AddSecretOutcome {
  if (reply?.path?.startsWith("/new/")) return { saved: true, text: `Saved to ${reply.path}` };
  if (!reply) return { saved: false, reason: ADD_SECRET_UNREACHABLE };
  return { saved: false, reason: reply.reason?.trim() || ADD_SECRET_NO_PATH };
}

/** The form after a save: cleared only when it saved; otherwise the value and note stay. */
export function addSecretAfterSave(
  fields: { readonly value: string; readonly note: string },
  reply: TurnlessSecretsAddResult | null,
): { readonly value: string; readonly note: string; readonly outcome: AddSecretOutcome } {
  const outcome = addSecretOutcome(reply);
  return outcome.saved ? { value: "", note: "", outcome } : { ...fields, outcome };
}
