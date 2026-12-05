// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import {
  addSecretAfterSave,
  type AddSecretOutcome,
} from "@t3tools/client-runtime/state/turnless-mobile";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  TurnlessSecretsAddInput,
  TurnlessSecretsAddResult,
} from "@t3tools/contracts";

/** Where the Inbox's Add secret button goes: today's secret screen, for the same computer. */
export const inboxAddSecretRoute = (environmentId: string) =>
  ({ name: "AddSecret", params: { environmentId } }) as const;

export interface SecretFields {
  readonly value: string;
  readonly note: string;
}

/**
 * One save of Add secret, the same for the Inbox button and the screen it opens: the value
 * and an optional note go to the Mac's `turnless.secrets.add`; the fields clear only when it
 * returns a /new/ path.
 */
export async function saveSecret(
  add: (request: {
    readonly environmentId: EnvironmentId;
    readonly input: TurnlessSecretsAddInput;
  }) => Promise<AtomCommandResult<TurnlessSecretsAddResult, unknown>>,
  environmentId: EnvironmentId,
  fields: SecretFields,
): Promise<SecretFields & { readonly outcome: AddSecretOutcome }> {
  const result = await add({
    environmentId,
    input: { value: fields.value, ...(fields.note.trim() ? { note: fields.note.trim() } : {}) },
  });
  return addSecretAfterSave(fields, result._tag === "Success" ? result.value : null);
}
