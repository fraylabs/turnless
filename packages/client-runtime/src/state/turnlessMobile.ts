import { WS_METHODS } from "@t3tools/contracts";
import { Atom } from "effect/unstable/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/**
 * Turnless Mobile on the Mac's server: a paired phone registers its push token, and the
 * desktop turns "Reach from anywhere" (the relay-provisioned tunnel) on or off.
 */
export function createTurnlessMobileEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    registerDevice: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-mobile:register-device",
      tag: WS_METHODS.turnlessMobileRegisterDevice,
    }),
    unregisterDevice: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-mobile:unregister-device",
      tag: WS_METHODS.turnlessMobileUnregisterDevice,
    }),
    remoteAccess: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-mobile:remote-access",
      tag: WS_METHODS.turnlessRemoteAccessGet,
    }),
    setRemoteAccess: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-mobile:set-remote-access",
      tag: WS_METHODS.turnlessRemoteAccessSet,
    }),
    unlinkPhone: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-mobile:unlink-phone",
      tag: WS_METHODS.turnlessUnlinkPhone,
    }),
    signInToAccount: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-mobile:account-sign-in",
      tag: WS_METHODS.turnlessAccountSignIn,
    }),
    account: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-mobile:account",
      tag: WS_METHODS.turnlessAccountGet,
    }),
    signOutOfAccount: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-mobile:account-sign-out",
      tag: WS_METHODS.turnlessAccountSignOut,
    }),
    serviceAvailability: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:turnless:service-availability",
      tag: WS_METHODS.turnlessServiceAvailability,
      refreshIntervalMs: 60_000,
    }),
    /** The user adds a secret to ActAs /new/ and receives only the path. */
    addSecret: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-mobile:add-secret",
      tag: WS_METHODS.turnlessSecretsAdd,
    }),
    /** Delivered secrets (issue #57): the list is metadata; reveal is the only call that returns a value. */
    deliveredSecrets: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-mobile:delivered-secrets",
      tag: WS_METHODS.turnlessSecretsDelivered,
    }),
    deleteSecret: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-mobile:delete-secret",
      tag: WS_METHODS.turnlessSecretsDelete,
    }),
    /** Extension screens, relayed through the Mac's custody; the phone never holds the key. */
    extensionManifest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-mobile:extension-manifest",
      tag: WS_METHODS.turnlessExtensionManifest,
    }),
    extensionScreen: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-mobile:extension-screen",
      tag: WS_METHODS.turnlessExtensionScreen,
    }),
    extensionAction: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-mobile:extension-action",
      tag: WS_METHODS.turnlessExtensionAction,
    }),
  };
}

export * from "./turnlessAddSecret.ts";
