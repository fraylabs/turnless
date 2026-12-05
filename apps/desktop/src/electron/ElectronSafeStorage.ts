import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Electron from "electron";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";

import { DesktopEnvironment } from "../app/DesktopEnvironment.ts";
import {
  createLocalSecretStorage,
  isLocalSecret,
  usesLocalSecretStorage,
} from "./LocalSecretStorage.ts";

declare const __TURNLESS_DEV_BUILD__: boolean;

const electronSafeStorageErrorFields = {
  cause: Schema.Defect(),
};

export class ElectronSafeStorageAvailabilityError extends Schema.TaggedErrorClass<ElectronSafeStorageAvailabilityError>()(
  "ElectronSafeStorageAvailabilityError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to check encryption availability.";
  }
}

export class ElectronSafeStorageEncryptError extends Schema.TaggedErrorClass<ElectronSafeStorageEncryptError>()(
  "ElectronSafeStorageEncryptError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to encrypt a string.";
  }
}

export class ElectronSafeStorageDecryptError extends Schema.TaggedErrorClass<ElectronSafeStorageDecryptError>()(
  "ElectronSafeStorageDecryptError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to decrypt a string.";
  }
}

export const ElectronSafeStorageError = Schema.Union([
  ElectronSafeStorageAvailabilityError,
  ElectronSafeStorageEncryptError,
  ElectronSafeStorageDecryptError,
]);
export type ElectronSafeStorageError = typeof ElectronSafeStorageError.Type;

export class ElectronSafeStorage extends Context.Service<
  ElectronSafeStorage,
  {
    readonly isEncryptionAvailable: Effect.Effect<boolean, ElectronSafeStorageAvailabilityError>;
    readonly encryptString: (
      value: string,
    ) => Effect.Effect<Uint8Array, ElectronSafeStorageEncryptError>;
    readonly decryptString: (
      value: Uint8Array,
    ) => Effect.Effect<string, ElectronSafeStorageDecryptError>;
    readonly shouldMigrate?: (value: Uint8Array) => boolean;
    readonly selectedStorageBackend: Effect.Effect<Option.Option<string>>;
  }
>()("@t3tools/desktop/electron/ElectronSafeStorage") {}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcessPlatform;
  const environment = yield* DesktopEnvironment;
  const devBuild = typeof __TURNLESS_DEV_BUILD__ !== "undefined" && __TURNLESS_DEV_BUILD__;
  const useLocal = devBuild || (platform === "darwin" && usesLocalSecretStorage(environment.stateDir));
  const local = createLocalSecretStorage(environment.stateDir);

  return ElectronSafeStorage.of({
    shouldMigrate: (value) => useLocal !== isLocalSecret(value),
    isEncryptionAvailable: Effect.try({
      try: () => useLocal || Electron.safeStorage.isEncryptionAvailable(),
      catch: (cause) => new ElectronSafeStorageAvailabilityError({ cause }),
    }),
    encryptString: (value) =>
      Effect.try({
        try: () => (useLocal ? local.encrypt(value) : Electron.safeStorage.encryptString(value)),
        catch: (cause) => new ElectronSafeStorageEncryptError({ cause }),
      }),
    decryptString: (value) =>
      Effect.try({
        try: () =>
          isLocalSecret(value)
            ? local.decrypt(value)
            : devBuild
              ? (() => { throw new Error("Dev builds cannot decrypt Keychain-backed secrets."); })()
              : Electron.safeStorage.decryptString(Buffer.from(value)),
        catch: (cause) => new ElectronSafeStorageDecryptError({ cause }),
      }),
    selectedStorageBackend: Effect.sync(() => {
      if (devBuild || platform !== "linux") {
        return Option.none();
      }
      try {
        return Option.fromNullishOr(Electron.safeStorage.getSelectedStorageBackend());
      } catch {
        return Option.none();
      }
    }),
  });
});

export const layer = Layer.effect(ElectronSafeStorage, make);
