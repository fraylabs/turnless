// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as Schema from "effect/Schema";

export const VAULT_ACCOUNT_REQUIRED = "This feature needs a connected vault account.";
export const REMOTE_ACCOUNT_REQUIRED = "Remote computing needs a connected remote account.";

export const TurnlessServiceAvailability = Schema.Struct({
  vaultAvailable: Schema.Boolean,
  remoteAvailable: Schema.Boolean,
});
export type TurnlessServiceAvailability = typeof TurnlessServiceAvailability.Type;

/**
 * Turnless Mobile on the Mac's server: phones register for push here (no account),
 * and the Mac can be reached from anywhere through its relay-provisioned tunnel.
 */

/** Keys of the data a Turnless push carries: the Mac's server writes them and the phone reads them. */
export const TURNLESS_PUSH_DATA = {
  /** On every Turnless push; the phone shows and routes only pushes that carry it. */
  environmentId: "turnlessTodoEnvironmentId",
  itemId: "turnlessItemId",
  doneTaskId: "turnlessDoneTaskId",
} as const;

export const TurnlessMobileApsEnvironment = Schema.Literals(["production", "sandbox"]);
export type TurnlessMobileApsEnvironment = typeof TurnlessMobileApsEnvironment.Type;

export const TurnlessMobileRegisterDeviceInput = Schema.Struct({
  /** Stable per phone install; re-registering replaces the token. */
  deviceId: Schema.String.check(Schema.isMinLength(8), Schema.isMaxLength(100)),
  /** The APNs device token, hex. */
  pushToken: Schema.String.check(Schema.isPattern(/^[0-9a-fA-F]{64,200}$/)),
  apsEnvironment: TurnlessMobileApsEnvironment,
  label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
});
export type TurnlessMobileRegisterDeviceInput = typeof TurnlessMobileRegisterDeviceInput.Type;

export const TurnlessMobileUnregisterDeviceInput = Schema.Struct({
  deviceId: Schema.String.check(Schema.isMaxLength(100)),
});
export type TurnlessMobileUnregisterDeviceInput = typeof TurnlessMobileUnregisterDeviceInput.Type;

export const TurnlessMobileDeviceResult = Schema.Struct({ ok: Schema.Literal(true) });

export const TurnlessRemoteAccessStatus = Schema.Struct({
  enabled: Schema.Boolean,
  state: Schema.Literals(["off", "starting", "running", "failed"]),
  /** The stable public address, e.g. https://mac-abc.turnless.sh, once provisioned. */
  url: Schema.NullOr(Schema.String),
  /** Plain-language reason when state is "failed", or "off" because it can't start here. */
  reason: Schema.NullOr(Schema.String),
  /** The phones linked to this Mac from the account, by phone ID. */
  linkedPhoneIds: Schema.Array(Schema.String),
});
export type TurnlessRemoteAccessStatus = typeof TurnlessRemoteAccessStatus.Type;

export const TurnlessRemoteAccessSetInput = Schema.Struct({ enabled: Schema.Boolean });

/** The phone to remove from this Mac. Phones link automatically from the account; there's no pairing. */
export const TurnlessUnlinkPhoneInput = Schema.Struct({
  phoneId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
});
export type TurnlessUnlinkPhoneInput = typeof TurnlessUnlinkPhoneInput.Type;

export const TurnlessUnlinkPhoneResult = Schema.Struct({
  ok: Schema.Literal(true),
});
export type TurnlessUnlinkPhoneResult = typeof TurnlessUnlinkPhoneResult.Type;

/**
 * How this Mac signs in, the same three ways as the phone. Google and Apple open the browser. Email
 * is two calls: the address alone mails a code; the address with the code signs in.
 */
export const TurnlessAccountSignInInput = Schema.Struct({
  method: Schema.optional(Schema.Literals(["google", "apple", "email"])),
  email: Schema.optional(Schema.String.check(Schema.isMaxLength(254))),
  code: Schema.optional(Schema.String.check(Schema.isMaxLength(16))),
});
export type TurnlessAccountSignInInput = typeof TurnlessAccountSignInInput.Type;

/** A sign-in on this Mac: the browser or a mailed code, then the Mac's phones link from the account. */
export const TurnlessAccountSignInResult = Schema.Struct({
  signedIn: Schema.Boolean,
  /** Plain-language reason when signedIn is false. */
  reason: Schema.NullOr(Schema.String),
  /** True when an email code was sent and the Mac now waits for it. */
  codeSent: Schema.optional(Schema.Boolean),
});
export type TurnlessAccountSignInResult = typeof TurnlessAccountSignInResult.Type;

/** The Turnless account this Mac is signed in to, for the sidebar's account button. */
export const TurnlessAccountState = Schema.Struct({
  signedIn: Schema.Boolean,
  /** The account's email address when Google gave one at sign-in. */
  email: Schema.NullOr(Schema.String),
});
export type TurnlessAccountState = typeof TurnlessAccountState.Type;

/**
 * Add a secret from the phone or the Mac: the value and an optional note go one way to ActAs,
 * which files it under /new/ for the custody seat. Only the path comes back, never the value.
 */
export const TurnlessSecretsAddInput = Schema.Struct({
  value: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65536)),
  note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
});
export type TurnlessSecretsAddInput = typeof TurnlessSecretsAddInput.Type;

export const TurnlessSecretsAddResult = Schema.Struct({
  /** The new entry's path, e.g. /new/20261102-3fa9, when it saved. */
  path: Schema.NullOr(Schema.String),
  /** Plain-language reason when it did not save. */
  reason: Schema.NullOr(Schema.String),
});
export type TurnlessSecretsAddResult = typeof TurnlessSecretsAddResult.Type;

/**
 * Secrets a seat delivered to the person with secret.deliver (issue #57). The list carries labels and
 * lengths only; the value comes back from one reveal call and is never in a snapshot, feed or push.
 */
export const isDeliveredSecretNotice = (id: string) => /^secret-sec_[a-f0-9]{24}$/.test(id);

export const TurnlessDeliveredSecretId = Schema.String.check(
  Schema.isPattern(/^sec_[a-f0-9]{24}$/),
);
export const TurnlessDeliveredSecret = Schema.Struct({
  id: TurnlessDeliveredSecretId,
  label: Schema.String,
  from: Schema.String,
  deliveredAt: Schema.String,
  length: Schema.Number,
  shape: Schema.Array(Schema.String),
  unreadable: Schema.optionalKey(Schema.Boolean),
});
export type TurnlessDeliveredSecret = typeof TurnlessDeliveredSecret.Type;
export const TurnlessDeliveredSecretsResult = Schema.Struct({
  secrets: Schema.Array(TurnlessDeliveredSecret),
});
export type TurnlessDeliveredSecretsResult = typeof TurnlessDeliveredSecretsResult.Type;
export const TurnlessDeliveredSecretInput = Schema.Struct({ id: TurnlessDeliveredSecretId });
export type TurnlessDeliveredSecretInput = typeof TurnlessDeliveredSecretInput.Type;
export const TurnlessDeliveredSecretRevealResult = Schema.Struct({
  /** Null when the secret is already deleted or cannot be read. */
  value: Schema.NullOr(Schema.String),
});
export type TurnlessDeliveredSecretRevealResult = typeof TurnlessDeliveredSecretRevealResult.Type;
export const TurnlessDeliveredSecretDeleteResult = Schema.Struct({ deleted: Schema.Boolean });
export type TurnlessDeliveredSecretDeleteResult = typeof TurnlessDeliveredSecretDeleteResult.Type;

/**
 * Extensions (docs/turnless-extension-blocks.md): the phone asks the Mac, and the desktop's custody
 * calls the extension with its own key. Screens and replies pass through as JSON; the phone
 * validates and draws them. Form input is never logged.
 */
const TurnlessExtensionId = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/));
const TurnlessExtensionScreenId = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/));
const TurnlessExtensionName = Schema.String.check(Schema.isPattern(/^[a-z][a-zA-Z0-9_]{0,63}$/));
/** Screen params: each value at most 200 characters. */
const TurnlessExtensionParams = Schema.Record(
  TurnlessExtensionName,
  Schema.String.check(Schema.isMaxLength(200)),
);
/** Form input: each value is held to its field's max, at most 65536 (Add secret's value). */
const TurnlessExtensionInput = Schema.Record(
  TurnlessExtensionName,
  Schema.String.check(Schema.isMaxLength(65536)),
);

export const TurnlessExtensionManifestResult = Schema.Struct({
  /** The extension's raw manifest when it answered. */
  manifest: Schema.NullOr(Schema.Unknown),
  /** Plain-language reason when it is unavailable. */
  reason: Schema.NullOr(Schema.String),
});
export type TurnlessExtensionManifestResult = typeof TurnlessExtensionManifestResult.Type;

export const TurnlessExtensionScreenInput = Schema.Struct({
  extension: TurnlessExtensionId,
  screen: TurnlessExtensionScreenId,
  params: Schema.optionalKey(TurnlessExtensionParams),
});
export type TurnlessExtensionScreenInput = typeof TurnlessExtensionScreenInput.Type;

export const TurnlessExtensionScreenResult = Schema.Struct({
  /** The raw {title, blocks} screen when it answered. */
  screen: Schema.NullOr(Schema.Unknown),
  reason: Schema.NullOr(Schema.String),
});
export type TurnlessExtensionScreenResult = typeof TurnlessExtensionScreenResult.Type;

export const TurnlessExtensionActionInput = Schema.Struct({
  extension: TurnlessExtensionId,
  action: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/)),
  input: TurnlessExtensionInput,
});
export type TurnlessExtensionActionInput = typeof TurnlessExtensionActionInput.Type;

export const TurnlessExtensionActionResult = Schema.Struct({
  /** The raw {outcome, message, open?} reply when it answered. */
  reply: Schema.NullOr(Schema.Unknown),
  reason: Schema.NullOr(Schema.String),
});
export type TurnlessExtensionActionResult = typeof TurnlessExtensionActionResult.Type;
