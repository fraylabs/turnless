// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import {
  DEFAULT_CODEX_SUBSCRIPTION_POLICY,
  SUBSCRIPTION_POOLING_INCLUDED,
  type AccountPoolAccount,
  type CodexSubscriptionPolicy,
  type ModelSelection,
  type OrchestrationProjectShell,
  type ProviderCapacityBlocker,
  type ProviderCapacityWaitReason,
  type ProviderProjectPriority,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type ServerSettings,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { isProjectProviderInstanceAllowed } from "../orchestration/ProjectProviderPolicy.ts";

/** Older usage is unknown, but can still admit a turn while it refreshes. */
const CAPACITY_USAGE_MAX_AGE_MS = 120_000;
/**
 * A thread that used its account this recently keeps a warm prompt cache there;
 * moving it would write its whole conversation to the new account's cache.
 */
const ACCOUNT_AFFINITY_MS = 60 * 60_000;
/**
 * How old a warm account's usage may be and still keep its thread there. The
 * periodic health check and each use refresh it well within this.
 */
const AFFINITY_USAGE_MAX_AGE_MS = 15 * 60_000;
/** A selected account's usage older than this is refreshed after use, for the next turn. */
const CAPACITY_REFRESH_AFTER_USE_MS = 60_000;

/** The drivers whose accounts admission pools; every other driver runs unmanaged. */
export const isPooledDriver = (driver: string): boolean =>
  driver === "codex" || driver === "claudeAgent";

/** An account that can take work at all, before its sign-in, models and quota are read. */
export const isAccountRunnable = (p: ServerProvider): boolean =>
  p.enabled &&
  p.installed &&
  p.status !== "error" &&
  p.status !== "disabled" &&
  p.availability !== "unavailable";

/** A runnable, signed-in account that offers the model. */
export const canRunModel = (p: ServerProvider, model: string): boolean =>
  isAccountRunnable(p) &&
  p.auth.status === "authenticated" &&
  p.models.some((m) => m.slug === model);

/** Accounts in one continuation group can resume each other's conversations. */
const continuationGroup = (p: ServerProvider): string =>
  p.continuation?.groupKey ?? `instance:${p.instanceId}`;

/** The used percentage at which a window counts as exhausted: Codex's policy threshold, else all of it. */
const quotaThreshold = (driver: string, codexThreshold: number): number =>
  driver === "codex" ? codexThreshold : 100;

/**
 * Whether a usage window counts against a turn on `model`. A window with no
 * `model` is account-wide and counts for every turn; a model-only window (Claude's
 * "Weekly · Fable") counts only for turns on that model, matched by the name the
 * provider gives it appearing in the model's slug. With no model named, every
 * window counts.
 */
export const windowAppliesToModel = (
  window: Pick<ServerProviderUsageWindow, "model">,
  model: string | undefined,
): boolean =>
  window.model === undefined ||
  model === undefined ||
  model.toLowerCase().includes(window.model.toLowerCase());

/** Automatic recovery may retry a rejected account only after a later reading
 * positively establishes subscription capacity. Explicit new turns do not use this gate. */
export function hasCapacityAfterRejection(
  provider: ServerProvider | undefined,
  rejectedAt: number,
  now: number,
  codexThreshold: number,
  model?: string,
): boolean {
  const usage = provider?.usageLimits;
  const windows = (usage?.windows ?? []).filter((window) => windowAppliesToModel(window, model));
  if (!usage || usage.unavailable || !windows.length || !Number.isFinite(rejectedAt))
    return false;
  const checkedAt = Date.parse(usage.checkedAt);
  if (
    !Number.isFinite(checkedAt) ||
    checkedAt <= rejectedAt ||
    checkedAt > now ||
    now - checkedAt > CAPACITY_USAGE_MAX_AGE_MS
  )
    return false;
  const threshold = quotaThreshold(provider?.driver ?? "", codexThreshold);
  return windows.every((window) => {
    const reset = window.resetsAt ? Date.parse(window.resetsAt) : undefined;
    return (
      Number.isFinite(window.usedPercent) &&
      window.usedPercent >= 0 &&
      window.usedPercent < threshold &&
      (reset === undefined || (Number.isFinite(reset) && reset > now))
    );
  });
}

/** Whether a selected account needs a nonblocking usage refresh. */
export function needsCapacityRefresh(
  provider: ServerProvider | undefined,
  now: number,
  cooldown: number | undefined,
  codexThreshold: number,
): boolean {
  const usage = provider?.usageLimits;
  if (usage?.unavailable?.reason === "unsupported") return false;
  if (!usage || usage.unavailable || !usage.windows.length) return true;
  const checkedAt = Date.parse(usage.checkedAt);
  if (
    !Number.isFinite(checkedAt) ||
    checkedAt > now ||
    now - checkedAt >= CAPACITY_REFRESH_AFTER_USE_MS ||
    (cooldown !== undefined && checkedAt < cooldown)
  )
    return true;
  const threshold = quotaThreshold(provider?.driver ?? "", codexThreshold);
  return usage.windows.some((window) => {
    const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    return (
      !Number.isFinite(window.usedPercent) ||
      window.usedPercent < 0 ||
      window.usedPercent > 100 ||
      (window.resetsAt !== undefined && !Number.isFinite(reset)) ||
      (window.usedPercent >= threshold && !Number.isFinite(reset)) ||
      (Number.isFinite(reset) && reset <= now)
    );
  });
}

/** Probes of an account a held turn waits on: 15 s, 30 s, 1 min, 2 min, then every 5 min. */
export const CAPACITY_PROBE_BACKOFF_MS = [15_000, 30_000, 60_000, 120_000, 300_000] as const;
/** The wait after an account's nth probe for the turns held on it. */
export const capacityProbeBackoffMs = (probes: number): number =>
  CAPACITY_PROBE_BACKOFF_MS[Math.min(probes, CAPACITY_PROBE_BACKOFF_MS.length) - 1]!;

/** A held turn: why, the next known reset, and what blocks it. */
export interface CapacityWait {
  readonly kind: "waiting";
  readonly reason: ProviderCapacityWaitReason;
  readonly nextCheckAt: number | null;
  readonly blocker?: ProviderCapacityBlocker;
  /** The accounts to probe before admission can decide: errored, or with
   * usage admission could not use. */
  readonly accounts: ReadonlyArray<ModelSelection["instanceId"]>;
}

/**
 * What makes a held turn's wait row new: a new reason, blocker or reset is a new
 * row; the same wait checked again is not.
 */
export const capacityWaitKey = (wait: {
  readonly reason: ProviderCapacityWaitReason;
  readonly blocker?: ProviderCapacityBlocker | undefined;
  readonly nextCheckAt: number | null;
}): string => `${wait.reason}${wait.blocker ? `:${wait.blocker.kind}` : ""}:${wait.nextCheckAt}`;

/** A quota wait in words, with its reset as an ISO time when one is known. */
export const quotaWaitText = (nextCheckAt: number | null): string =>
  `Waiting for subscription quota${nextCheckAt === null ? " — waiting until usage changes" : ` — resets at ${DateTime.formatIso(DateTime.makeUnsafe(nextCheckAt))}`}`;

/** The account's last probe could not read it; the text says why, when known. */
const probeFailure = (p: ServerProvider): { readonly detail?: string } | undefined => {
  if (p.usageLimits?.unavailable?.reason !== "probeFailed") return undefined;
  const detail = p.usageLimits.unavailable.message ?? p.message;
  return detail ? { detail } : {};
};

/** What keeps a wait from clearing, for the person watching it. When no
 * account qualifies, it is what is wrong with the thread's own account. */
function capacityBlocker(
  reason: ProviderCapacityWaitReason,
  source: ServerProvider,
  candidates: readonly ServerProvider[],
  model: string,
): ProviderCapacityBlocker | undefined {
  if (reason === "waiting-for-subscription-quota" || reason === "capacity-exhausted")
    return { kind: "over-quota" };
  if (reason === "capacity-unknown") {
    const failure = candidates.map(probeFailure).find((found) => found !== undefined);
    return failure && { kind: "probe-failed", ...failure };
  }
  const failure = probeFailure(source);
  if (failure) return { kind: "probe-failed", ...failure };
  if (source.auth.status !== "authenticated")
    return { kind: "signed-out", providerInstanceId: source.instanceId };
  if (!source.models.some((m) => m.slug === model)) return { kind: "model-not-offered" };
  return undefined;
}

const capacityWait = (
  reason: ProviderCapacityWaitReason,
  nextCheckAt: number | null,
  source: ServerProvider,
  candidates: readonly ServerProvider[],
  model: string,
  unknown: ReadonlyArray<string> = [],
): CapacityWait => {
  const blocker = capacityBlocker(reason, source, candidates, model);
  return {
    kind: "waiting",
    reason,
    nextCheckAt,
    ...(blocker ? { blocker } : {}),
    // Errored accounts, and those admission could not read. A probe cannot
    // add usage a driver does not report.
    accounts: candidates
      .filter(
        (p) =>
          p.enabled &&
          (p.status === "error" ||
            (unknown.includes(p.instanceId) &&
              p.usageLimits?.unavailable?.reason !== "unsupported")),
      )
      .map((p) => p.instanceId),
  };
};

/** A project folder as configured: `~/` expands to the home folder; the result is absolute. */
const resolvePoolFolder = (folder: string): string =>
  NodePath.resolve(
    folder === "~" || folder.startsWith("~/")
      ? NodePath.join(NodeOS.homedir(), folder.slice(1))
      : folder,
  );

/**
 * The pool priority an account has for work in `cwd`. The longest configured
 * project folder that contains `cwd` (equal, or below it on a path-segment
 * boundary) overrides the account's default `priority`. With no `cwd`, only the
 * default applies. Absent means no priority is set.
 */
export function effectivePoolPriority(
  account: {
    readonly priority?: number | undefined;
    readonly projectPriorities?: ReadonlyArray<ProviderProjectPriority> | undefined;
  },
  cwd?: string,
): number | undefined {
  if (cwd === undefined) return account.priority;
  const target = NodePath.resolve(cwd);
  let match: { readonly length: number; readonly priority: number } | undefined;
  for (const entry of account.projectPriorities ?? []) {
    const folder = resolvePoolFolder(entry.path);
    const inside =
      target === folder ||
      target.startsWith(folder.endsWith(NodePath.sep) ? folder : `${folder}${NodePath.sep}`);
    if (inside && (match === undefined || folder.length > match.length))
      match = { length: folder.length, priority: entry.priority };
  }
  return match?.priority ?? account.priority;
}

/**
 * The pool a project's work is admitted from: the accounts its policy allows, and
 * the account settings admission applies. With no project, no account is allowed.
 */
export const projectPool = (
  project: Pick<OrchestrationProjectShell, "allowedProviderInstanceIds"> | undefined,
  settings: Pick<ServerSettings, "codexSubscriptionPolicy" | "allowSubscriptionAccountPooling">,
) => ({
  allowed: (id: ModelSelection["instanceId"]) =>
    project !== undefined && isProjectProviderInstanceAllowed(project, id),
  codexSubscriptionPolicy: settings.codexSubscriptionPolicy,
  // Public builds fold the setting's name out of the bundle.
  ...(SUBSCRIPTION_POOLING_INCLUDED
    ? { allowSubscriptionAccountPooling: settings.allowSubscriptionAccountPooling }
    : {}),
});

export function selectPooledModel(input: {
  readonly providers: readonly ServerProvider[];
  readonly selection: ModelSelection;
  readonly allowed: (id: ModelSelection["instanceId"]) => boolean;
  readonly now: number;
  readonly hasHistory: boolean;
  /** The thread's project folder (its worktree or workspace root). Selects the per-project priority. */
  readonly cwd?: string | undefined;
  readonly allowSubscriptionAccountPooling?: boolean;
  readonly preferredInstanceId?: ModelSelection["instanceId"];
  /** When the thread last used its preferred account (epoch milliseconds). */
  readonly preferredUsedAt?: number;
  /**
   * Keep the preferred account ahead of priority while it has room: a thread resumed
   * mid-turn after a restart. Otherwise it ranks first only among equal priorities,
   * so a project's first account wins its threads back once it has capacity.
   */
  readonly keepPreferred?: boolean;
  readonly blockedUntil?: ReadonlyMap<string, number>;
  /**
   * Automatic recovery: the account that refused the failed turn, and when. It stays
   * out until a usage reading after the refusal shows capacity.
   */
  readonly rejected?: { readonly instanceId: string; readonly at: number };
  readonly codexSubscriptionPolicy?: CodexSubscriptionPolicy;
}) {
  const rejected = input.rejected;
  const blockedUntil =
    rejected &&
    !hasCapacityAfterRejection(
      input.providers.find((p) => p.instanceId === rejected.instanceId),
      rejected.at,
      input.now,
      (input.codexSubscriptionPolicy ?? DEFAULT_CODEX_SUBSCRIPTION_POLICY).thresholdPercent,
      input.selection.model,
    )
      ? new Map(input.blockedUntil).set(rejected.instanceId, Infinity)
      : input.blockedUntil;
  const source = input.providers.find((p) => p.instanceId === input.selection.instanceId);
  // API-key/custom harnesses are not silently moved into subscription billing.
  if (!source)
    return {
      kind: "waiting",
      reason: "no-compatible-account",
      nextCheckAt: null,
      accounts: [],
    } satisfies CapacityWait;
  // Unmanaged admission still requires a configured, enabled source. In
  // particular, unsupported Claude telemetry must not bypass a disabled account.
  const sourceAvailable =
    input.allowed(source.instanceId) && canRunModel(source, input.selection.model);
  if (!isPooledDriver(source.driver))
    return { kind: "unmanaged" as const, selection: input.selection };
  // API billing can pool with API billing, independently of subscription opt-in.
  // Never cross billing modes, and preserve account-bound continuation groups.
  if (source.auth.type === "apiKey") {
    const candidates = input.providers.filter(
      (p) => p.auth.type === "apiKey" && p.driver === source.driver && input.allowed(p.instanceId),
    );
    const compatible = candidates.filter(
      (p) =>
        canRunModel(p, input.selection.model) &&
        (!input.hasHistory || continuationGroup(p) === continuationGroup(source)),
    );
    const ready = compatible.filter(
      (p) => (blockedUntil?.get(p.instanceId) ?? 0) <= input.now,
    );
    const chosen =
      ready.find((p) => p.instanceId === (input.preferredInstanceId ?? source.instanceId)) ??
      ready[0];
    if (chosen)
      return {
        kind:
          chosen.instanceId === source.instanceId ? ("unmanaged" as const) : ("selected" as const),
        selection: { ...input.selection, instanceId: chosen.instanceId },
      };
    const resets = compatible
      .map((p) => blockedUntil?.get(p.instanceId))
      .filter((at): at is number => at !== undefined && Number.isFinite(at) && at > input.now);
    return capacityWait(
      compatible.length ? "capacity-exhausted" : "no-compatible-account",
      resets.length ? Math.min(...resets) : null,
      source,
      candidates,
      input.selection.model,
    );
  }
  if (
    source.driver !== "codex" &&
    source.usageLimits?.unavailable?.reason === "unsupported" &&
    sourceAvailable
  ) {
    // Losing telemetry does not erase a quota rejection already observed on
    // this account. Keep the existing reset wake-up and exact request claim.
    const until = blockedUntil?.get(source.instanceId);
    if (until !== undefined && until > input.now)
      return capacityWait(
        "capacity-exhausted",
        Number.isFinite(until) ? until : null,
        source,
        [source],
        input.selection.model,
      );
    return { kind: "unmanaged" as const, selection: input.selection };
  }
  // Public bundles constant-fold this to [source]. No runtime setting or
  // preferred account can restore subscription failover.
  const sourceIdentity =
    source.driver === "claudeAgent"
      ? (source.lastAuthenticatedEmail ?? source.auth.email)?.trim().toLowerCase()
      : undefined;
  const sameAccountAliases = sourceIdentity
    ? input.providers.filter(
        (provider) =>
          provider.instanceId !== source.instanceId &&
          provider.driver === source.driver &&
          provider.auth.type !== "apiKey" &&
          provider.auth.status === "authenticated" &&
          provider.auth.email?.trim().toLowerCase() === sourceIdentity &&
          continuationGroup(provider) === continuationGroup(source),
      )
    : [];
  const subscriptionProviders = SUBSCRIPTION_POOLING_INCLUDED
    ? input.providers
    : sameAccountAliases.length > 0
      ? [source, ...sameAccountAliases]
      : [source];
  const poolingEnabled =
    SUBSCRIPTION_POOLING_INCLUDED && input.allowSubscriptionAccountPooling === true;
  const policy = {
    driver: source.driver,
    now: input.now,
    model: input.selection.model,
    maxAgeMs: CAPACITY_USAGE_MAX_AGE_MS,
    ...(input.codexSubscriptionPolicy
      ? { codexSubscriptionPolicy: input.codexSubscriptionPolicy }
      : {}),
    ...(input.hasHistory ? { continuationGroup: continuationGroup(source) } : {}),
  };
  const toAccount = (p: ServerProvider): PoolAccount => {
    const priority = effectivePoolPriority(p, input.cwd);
    return {
      id: p.instanceId,
      driver: p.driver,
      allowed:
        (poolingEnabled ||
          p.instanceId === source.instanceId ||
          sameAccountAliases.some((alias) => alias.instanceId === p.instanceId)) &&
        input.allowed(p.instanceId) &&
        p.auth.type !== "apiKey",
      authenticated: p.auth.status === "authenticated",
      available: isAccountRunnable(p),
      supportsModel: p.models.some((m) => m.slug === input.selection.model),
      continuationGroup: continuationGroup(p),
      ...(priority !== undefined ? { priority } : {}),
      ...((p.auth.email ?? p.lastAuthenticatedEmail)?.trim()
        ? { accountIdentity: (p.auth.email ?? p.lastAuthenticatedEmail)!.trim().toLowerCase() }
        : {}),
      usage: p.usageLimits,
      ...(blockedUntil?.has(p.instanceId) ? { blockedUntil: blockedUntil.get(p.instanceId)! } : {}),
    };
  };
  // Reuse the last execution account when its subscription snapshot still passes
  // every admission rule: its threshold, cooldown and eligibility. A thread that
  // used it within the hour accepts an older snapshot there rather than move away
  // from its warm cache. Credits require the full pool decision below.
  // The warm affinity is the thread's last account. Without one, the selected
  // account only ranks first among equal priorities, so a configured project
  // priority can move the thread to another account.
  const preferredId = poolingEnabled ? input.preferredInstanceId : source.instanceId;
  const preferred =
    preferredId === undefined
      ? undefined
      : subscriptionProviders.find((p) => p.instanceId === preferredId);
  const warm =
    input.preferredUsedAt !== undefined &&
    input.preferredUsedAt <= input.now &&
    input.now - input.preferredUsedAt < ACCOUNT_AFFINITY_MS;
  // A usable account ranked above the preferred one for this project wins the thread
  // back: the full decision below picks among them.
  const preferredPriority = preferred ? (effectivePoolPriority(preferred, input.cwd) ?? 0) : 0;
  // Only higher-ranked accounts are read here: the fast path never evaluates the rest of the pool.
  const outranked =
    preferred !== undefined &&
    input.keepPreferred !== true &&
    subscriptionProviders.some(
      (p) =>
        p.instanceId !== preferred.instanceId &&
        (effectivePoolPriority(p, input.cwd) ?? 0) > preferredPriority &&
        isEligible(toAccount(p), policy),
    );
  if (preferred && !outranked) {
    const fast = selectPoolAccount({
      ...policy,
      ...(warm ? { maxAgeMs: AFFINITY_USAGE_MAX_AGE_MS } : {}),
      accounts: [toAccount(preferred)],
      allowUnknown: false,
      codexSubscriptionPolicy: {
        ...(input.codexSubscriptionPolicy ?? DEFAULT_CODEX_SUBSCRIPTION_POLICY),
        allowCredits: false,
      },
    });
    if (fast.kind === "selected")
      return {
        kind: "selected" as const,
        selection: { ...input.selection, instanceId: preferred.instanceId },
      };
  }
  const accounts = subscriptionProviders.map(toAccount);
  const decision = selectPoolAccount({
    ...policy,
    accounts,
    preferredId,
    defaultId: source.instanceId,
    ...(input.keepPreferred ? { preferredOverPriority: true } : {}),
  });
  if (decision.kind === "waiting")
    return capacityWait(
      decision.reason,
      decision.nextCheckAt,
      source,
      subscriptionProviders.filter((_, index) => inPoolScope(accounts[index]!, policy)),
      input.selection.model,
      decision.unknown,
    );
  const target = input.providers.find((p) => p.instanceId === decision.accountId)!;
  return {
    kind: "selected" as const,
    selection: { ...input.selection, instanceId: target.instanceId },
  };
}

export interface PoolAccount {
  readonly id: string;
  readonly driver: string;
  readonly allowed: boolean;
  readonly authenticated: boolean;
  readonly available: boolean;
  readonly supportsModel: boolean;
  readonly continuationGroup?: string;
  readonly accountIdentity?: string;
  /** Pool order for this work: higher is used first among usable accounts; absent is 0. */
  readonly priority?: number;
  readonly usage?: ServerProviderUsageLimits | undefined;
  readonly reserved?: number;
  readonly blockedUntil?: number;
}

interface PoolScope {
  readonly driver: string;
  readonly continuationGroup?: string;
}

/** An account this pool may consider: allowed here, same driver and continuation group. */
const inPoolScope = (account: PoolAccount, scope: PoolScope): boolean =>
  account.allowed &&
  account.driver === scope.driver &&
  (scope.continuationGroup === undefined || account.continuationGroup === scope.continuationGroup);

/** In scope and able to run this turn's model now, before its quota is read. */
const isEligible = (account: PoolAccount, scope: PoolScope): boolean =>
  inPoolScope(account, scope) &&
  account.authenticated &&
  account.available &&
  account.supportsModel;

/** Pure admission decision. The caller owns refreshed snapshots and durable
 * reservations; a passed reset time is not proof that capacity was replenished. */
export function selectPoolAccount(input: {
  readonly accounts: readonly PoolAccount[];
  readonly driver: string;
  readonly continuationGroup?: string;
  readonly now: number;
  readonly maxAgeMs: number;
  /** The turn's model: a model-only window of another model does not hold an account. */
  readonly model?: string | undefined;
  readonly codexSubscriptionPolicy?: CodexSubscriptionPolicy;
  /** Ranked first among equal priorities: the thread's cache is there. */
  readonly preferredId?: string | undefined;
  /** Rank preferredId first among all usable accounts, ahead of priority. */
  readonly preferredOverPriority?: boolean;
  /** Ranked first among equal priorities when there is no preferredId: the thread's selected account. */
  readonly defaultId?: string | undefined;
  /** Skip unknowns only for the preferred-account fast path; the full pool tries known-ready accounts first. */
  readonly allowUnknown?: boolean;
}) {
  const eligibleByIdentity = input.accounts.filter((account) => isEligible(account, input));
  const eligible = Array.from(
    eligibleByIdentity
      .reduce((byIdentity, account) => {
        const identity = account.accountIdentity?.trim().toLowerCase() || account.id;
        const existing = byIdentity.get(identity);
        const ranked = input.preferredId ?? input.defaultId;
        if (!existing || account.id === ranked) byIdentity.set(identity, account);
        return byIdentity;
      }, new Map<string, PoolAccount>())
      .values(),
  );
  const policy = input.codexSubscriptionPolicy ?? DEFAULT_CODEX_SUBSCRIPTION_POLICY;
  const threshold = quotaThreshold(input.driver, policy.thresholdPercent);
  const ready: { account: PoolAccount; reset: number }[] = [];
  const creditReady: { account: PoolAccount; reset: number }[] = [];
  const unknownReady: { account: PoolAccount; reset: number }[] = [];
  const unknown = new Set<string>();
  let nextCheckAt = Infinity;
  for (const account of eligible) {
    if (account.blockedUntil !== undefined && account.blockedUntil > input.now) {
      nextCheckAt = Math.min(nextCheckAt, account.blockedUntil);
      continue;
    }
    const usage = account.usage;
    const checkedAt = usage ? Date.parse(usage.checkedAt) : NaN;
    // Only the windows that count for this turn's model: the account-wide ones
    // and the model-only ones for this model.
    const windows = (usage?.windows ?? []).filter((window) =>
      windowAppliesToModel(window, input.model),
    );
    // A known exhausted window remains a hold until its recorded reset even
    // when the snapshot is stale. A rejection cooldown is checked above.
    const exhaustedResets = windows
      .filter(
        (window) =>
          Number.isFinite(window.usedPercent) &&
          window.usedPercent >= threshold &&
          window.usedPercent <= 100,
      )
      .map((window) => (window.resetsAt === undefined ? NaN : Date.parse(window.resetsAt)))
      .filter((at) => Number.isFinite(at) && at > input.now);
    if (exhaustedResets.length) {
      nextCheckAt = Math.min(nextCheckAt, ...exhaustedResets);
      // Credits are considered below only for fresh, fully known usage.
      if (
        !usage ||
        usage.unavailable ||
        !Number.isFinite(checkedAt) ||
        checkedAt > input.now ||
        input.now - checkedAt > input.maxAgeMs ||
        (account.blockedUntil !== undefined && checkedAt < account.blockedUntil)
      )
        continue;
    }
    // A fresh threshold breach is known exhaustion even without a reset or
    // when the reading predates a cooldown that has since passed.
    const exhaustedWithoutReset =
      usage &&
      !usage.unavailable &&
      Number.isFinite(checkedAt) &&
      checkedAt <= input.now &&
      input.now - checkedAt <= input.maxAgeMs &&
      windows.some(
        (window) =>
          Number.isFinite(window.usedPercent) &&
          window.usedPercent >= threshold &&
          window.usedPercent <= 100 &&
          !window.resetsAt,
      );
    if (exhaustedWithoutReset) continue;
    if (
      !usage ||
      usage.unavailable ||
      !windows.length ||
      !Number.isFinite(checkedAt) ||
      checkedAt > input.now ||
      input.now - checkedAt > input.maxAgeMs ||
      (account.blockedUntil !== undefined && checkedAt < account.blockedUntil)
    ) {
      unknown.add(account.id);
      unknownReady.push({ account, reset: Infinity });
      continue;
    }
    let blocked = false;
    let invalid = false;
    let reset = Infinity;
    for (const window of windows) {
      const at = window.resetsAt === undefined ? NaN : Date.parse(window.resetsAt);
      if (
        !Number.isFinite(window.usedPercent) ||
        window.usedPercent < 0 ||
        window.usedPercent > 100
      ) {
        blocked = true;
        invalid = true;
        unknown.add(account.id);
      }
      if (Number.isFinite(at) && at <= input.now) {
        blocked = true;
        invalid = true;
        unknown.add(account.id);
      }
      if (window.usedPercent >= threshold && Number.isFinite(at) && at > input.now) {
        blocked = true;
        nextCheckAt = Math.min(nextCheckAt, at);
      } else if (window.usedPercent >= threshold) {
        invalid = true;
        unknown.add(account.id);
      }
      if (at > input.now) reset = Math.min(reset, at);
    }
    if (invalid && exhaustedResets.length) unknown.delete(account.id);
    if (invalid && !exhaustedResets.length) unknownReady.push({ account, reset: Infinity });
    else if (!blocked) ready.push({ account, reset });
    else {
      const creditsAt = usage.creditsCheckedAt ? Date.parse(usage.creditsCheckedAt) : NaN;
      if (
        !invalid &&
        input.driver === "codex" &&
        policy.allowCredits &&
        usage.credits?.hasCredits === true &&
        Number.isFinite(creditsAt) &&
        creditsAt <= input.now &&
        input.now - creditsAt <= input.maxAgeMs
      )
        creditReady.push({ account, reset });
    }
  }
  // Known subscription capacity wins; unknown can run without authorizing credits.
  const candidates = ready.length
    ? ready
    : unknownReady.length && input.allowUnknown !== false
      ? unknownReady
      : unknown.size
        ? []
        : creditReady;
  const isPreferred = (candidate: { account: PoolAccount }) =>
    Number(candidate.account.id === input.preferredId);
  const isDefault = (candidate: { account: PoolAccount }) =>
    Number(input.preferredId === undefined && candidate.account.id === input.defaultId);
  candidates.sort(
    (a, b) =>
      (input.preferredOverPriority ? isPreferred(b) - isPreferred(a) : 0) ||
      (b.account.priority ?? 0) - (a.account.priority ?? 0) ||
      isPreferred(b) - isPreferred(a) ||
      isDefault(b) - isDefault(a) ||
      (a.account.reserved ?? 0) - (b.account.reserved ?? 0) ||
      a.reset - b.reset ||
      a.account.id.localeCompare(b.account.id),
  );
  const reason: ProviderCapacityWaitReason = !eligible.length
    ? "no-compatible-account"
    : unknown.size
      ? "capacity-unknown"
      : input.driver === "codex"
        ? "waiting-for-subscription-quota"
        : "capacity-exhausted";
  return candidates[0]
    ? { kind: "selected" as const, accountId: candidates[0].account.id }
    : {
        kind: "waiting" as const,
        reason,
        // An unknown account may have allowance now. Probe it immediately,
        // rather than parking it until a different exhausted account resets.
        nextCheckAt: !unknown.size && Number.isFinite(nextCheckAt) ? nextCheckAt : null,
        unknown: [...unknown],
      };
}

/**
 * Where an account stands for new turns, read from its last usage probe. Out of
 * quota carries `resetsAt` (epoch ms) when known: usable again once the last
 * blocking window resets.
 */
export function accountQuotaState(
  provider: ServerProvider,
  policy: CodexSubscriptionPolicy,
  now: number,
): { readonly state: AccountPoolAccount["state"]; readonly resetsAt?: number } {
  if (!provider.enabled || provider.status === "disabled") return { state: "disabled" };
  if (provider.auth.status !== "authenticated") return { state: "signed-out" };
  if (provider.status === "error" || provider.availability === "unavailable")
    return { state: "error" };
  const usage = provider.usageLimits;
  if (!usage || usage.unavailable?.reason === "unsupported") return { state: "ready" };
  if (usage.unavailable) return { state: "unknown" };
  const threshold = quotaThreshold(provider.driver, policy.thresholdPercent);
  let resetsAt: number | undefined;
  let blocked = false;
  for (const window of usage.windows) {
    // A model-only window being full holds the account for that model alone;
    // the account as a whole is not out of quota.
    if (window.model !== undefined) continue;
    if (window.usedPercent < threshold) continue;
    const at = window.resetsAt === undefined ? NaN : Date.parse(window.resetsAt);
    // A window whose reset has passed no longer blocks; the next probe reads it fresh.
    if (Number.isFinite(at) && at <= now) continue;
    blocked = true;
    if (Number.isFinite(at)) resetsAt = Math.max(resetsAt ?? 0, at);
  }
  if (!blocked) return { state: "ready" };
  return { state: "out-of-quota", ...(resetsAt !== undefined ? { resetsAt } : {}) };
}

/**
 * When an account its last usage probe reads as out of quota is usable again (epoch ms);
 * undefined when it isn't out of quota, or no reset time is known.
 */
export function outOfQuotaResetAt(
  provider: ServerProvider,
  now: number,
  policy: CodexSubscriptionPolicy = DEFAULT_CODEX_SUBSCRIPTION_POLICY,
): number | undefined {
  const { state, resetsAt } = accountQuotaState(provider, policy, now);
  return state === "out-of-quota" ? resetsAt : undefined;
}
