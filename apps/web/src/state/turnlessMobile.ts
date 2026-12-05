import { createEnvironmentCommand } from "@t3tools/client-runtime/state/runtime";
import { request } from "@t3tools/client-runtime/rpc";
import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { createTurnlessMobileEnvironmentAtoms } from "@t3tools/client-runtime/state/turnless-mobile";

import { connectionAtomRuntime } from "../connection/runtime";

export const turnlessMobileEnvironment =
  createTurnlessMobileEnvironmentAtoms(connectionAtomRuntime);

// Consume the response during the command. Its settled atom contains void,
// so hiding the component releases the only renderer state holding the value.
export const showDeliveredSecret = createEnvironmentCommand(connectionAtomRuntime, {
  label: "environment-data:turnless-mobile:reveal-secret",
  execute: (input: { id: string; show: (value: string | null) => void }) =>
    request(WS_METHODS.turnlessSecretsReveal, { id: input.id }).pipe(
      Effect.map(({ value }) => input.show(value)),
    ),
});
