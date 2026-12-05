// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { AuthRelayWriteScope, EnvironmentAuthorizationError } from "@t3tools/contracts";
import { isLocalDesktopOwner, type AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import type {
  TurnlessDeliveredSecretDeleteResult,
  TurnlessDeliveredSecretRevealResult,
  TurnlessDeliveredSecretsResult,
} from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ServerConfig } from "../config.ts";
import { reconcileDeliveredSecretNotices } from "./deliveredSecretNotices.ts";
import { DeliveredSecretStore } from "./secretDelivery.ts";

/**
 * What the person's own session may do with delivered secrets (issue #57): list their labels, reveal
 * one value, delete one. Nothing here logs, traces or returns a value except `reveal`.
 */
const withStore = <A>(none: A, use: (store: DeliveredSecretStore) => A, reconcile = true) =>
  Effect.serviceOption(ServerConfig).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(none),
        onSome: (config) =>
          Effect.gen(function* () {
            const store = new DeliveredSecretStore(config.secretsDir, yield* HostProcessPlatform);
            return yield* Effect.try(() => use(store)).pipe(
              Effect.orElseSucceed(() => none),
              Effect.tap(() => (reconcile ? reconcileDeliveredSecretNotices(store) : Effect.void)),
            );
          }),
      }),
    ),
  );

// This bearer is issued from the desktop bootstrap transported over trusted IPC.
// Neither a paired client nor a desktop-origin header alone grants Reveal.
export const mayRevealDeliveredSecret = isLocalDesktopOwner;

export const deliveredSecrets = {
  list: withStore<TurnlessDeliveredSecretsResult>({ secrets: [] }, (store) => ({
    secrets: store.list().map((item) => ({ ...item })),
  })),
  reveal: (id: string, session: AuthenticatedSession, origin: string | undefined) =>
    mayRevealDeliveredSecret(session, origin)
      ? withStore<TurnlessDeliveredSecretRevealResult>(
          { value: null },
          (store) => ({ value: store.reveal(id) ?? null }),
          false,
        )
      : Effect.fail(
          new EnvironmentAuthorizationError({
            message: "Reveal is available only in the local Turnless desktop app.",
            requiredScope: AuthRelayWriteScope,
          }),
        ),
  remove: (id: string) =>
    withStore<TurnlessDeliveredSecretDeleteResult>({ deleted: false }, (store) => ({
      deleted: store.remove(id),
    })),
};
