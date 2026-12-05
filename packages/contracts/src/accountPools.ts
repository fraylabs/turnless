// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as Schema from "effect/Schema";

import { IsoDateTime, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/**
 * Where an account stands for new turns. `out-of-quota` carries the time its
 * blocking windows reset; `unknown` means its usage could not be read.
 */
export const AccountPoolAccountState = Schema.Literals([
  "ready",
  "out-of-quota",
  "signed-out",
  "disabled",
  "error",
  "unknown",
]);
export type AccountPoolAccountState = typeof AccountPoolAccountState.Type;

/** One account by its label. Never an email, token or credential. */
export const AccountPoolAccount = Schema.Struct({
  instanceId: ProviderInstanceId,
  label: TrimmedNonEmptyString,
  driver: ProviderDriverKind,
  enabled: Schema.Boolean,
  signedIn: Schema.Boolean,
  state: AccountPoolAccountState,
  /** When the out-of-quota windows reset; absent when not out of quota or unknown. */
  resetsAt: Schema.optional(IsoDateTime),
  /** The account's default pool priority (higher is tried first; absent is 0). */
  priority: Schema.Number,
});
export type AccountPoolAccount = typeof AccountPoolAccount.Type;

/** An account's place in one project's order. */
export const AccountPoolEntry = Schema.Struct({
  instanceId: ProviderInstanceId,
  priority: Schema.Number,
  /** The priority comes from a per-project folder setting, not the account default. */
  projectPriority: Schema.Boolean,
});
export type AccountPoolEntry = typeof AccountPoolEntry.Type;

export const AccountPoolProject = Schema.Struct({
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  /** The order new turns try, for each provider kind; a turn only moves within its own kind. */
  accounts: Schema.Array(AccountPoolEntry),
});
export type AccountPoolProject = typeof AccountPoolProject.Type;

/** The named account presets a project can pick. */
export const AiAccountPresetName = Schema.Literals(["any", "personal", "work"]);
export type AiAccountPresetName = typeof AiAccountPresetName.Type;

/** A named preset, or "custom" for a project still on its pre-preset account list. */
export const AccountPoolName = Schema.Literals([...AiAccountPresetName.literals, "custom"]);
export type AccountPoolName = typeof AccountPoolName.Type;

export const AccountPool = Schema.Struct({
  pool: AccountPoolName,
  /** Projects with no choice of their own use this pool. */
  isDefault: Schema.Boolean,
  accounts: Schema.Array(ProviderInstanceId),
  projects: Schema.Array(AccountPoolProject),
});
export type AccountPool = typeof AccountPool.Type;

export const AccountPoolsReport = Schema.Struct({
  generatedAt: IsoDateTime,
  accounts: Schema.Array(AccountPoolAccount),
  pools: Schema.Array(AccountPool),
});
export type AccountPoolsReport = typeof AccountPoolsReport.Type;
