// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import {
  aiAccountPresetMembers,
  DEFAULT_CODEX_SUBSCRIPTION_POLICY,
  resolveAiAccountPreset,
  type AccountPool,
  type AccountPoolAccount,
  type AccountPoolName,
  type AccountPoolsReport,
  type AiAccountPresets,
  type CodexSubscriptionPolicy,
  type OrchestrationProjectShell,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { accountQuotaState, effectivePoolPriority } from "./accountPool.ts";
import { ProviderRegistry } from "./Services/ProviderRegistry.ts";

const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

/** An account's state for the report, its reset as an ISO time. */
function accountState(
  provider: ServerProvider,
  policy: CodexSubscriptionPolicy,
  now: number,
): Pick<AccountPoolAccount, "state" | "resetsAt"> {
  const { state, resetsAt } = accountQuotaState(provider, policy, now);
  return { state, ...(resetsAt !== undefined ? { resetsAt: isoAt(resetsAt) } : {}) };
}

/**
 * Each account pool, the projects on it, and per project the accounts in the
 * order a new turn tries them: per-project folder priority first, then the
 * account's default priority, then the project's default account. Labels only;
 * no emails or credentials.
 */
export function buildAccountPoolsReport(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly presets: AiAccountPresets;
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly codexSubscriptionPolicy?: CodexSubscriptionPolicy;
  readonly now: number;
}): AccountPoolsReport {
  const policy = input.codexSubscriptionPolicy ?? DEFAULT_CODEX_SUBSCRIPTION_POLICY;
  const accounts = input.providers.map((provider): AccountPoolAccount => ({
    instanceId: provider.instanceId,
    label: provider.displayName ?? provider.instanceId,
    driver: provider.driver,
    enabled: provider.enabled,
    signedIn: provider.auth.status === "authenticated",
    priority: provider.priority ?? 0,
    ...accountState(provider, policy, input.now),
  }));
  const members = (allowed: ReadonlyArray<ProviderInstanceId> | null | undefined) =>
    allowed == null
      ? input.providers
      : input.providers.filter((provider) => allowed.includes(provider.instanceId));
  const presetMembers = (name: AccountPoolName) => aiAccountPresetMembers(input.presets, name);
  const pools = new Map<string, AccountPool & { projects: AccountPool["projects"][number][] }>();
  const poolFor = (name: AccountPoolName, allowed: ReadonlyArray<ProviderInstanceId> | null) => {
    // Custom (pre-preset) lists can differ per project; each distinct list is its own pool.
    const key = name === "custom" ? `custom:${[...(allowed ?? [])].sort().join(",")}` : name;
    let pool = pools.get(key);
    if (!pool) {
      pool = {
        pool: name,
        isDefault: name === input.presets.defaultPreset,
        accounts: members(allowed).map((provider) => provider.instanceId),
        projects: [],
      };
      pools.set(key, pool);
    }
    return pool;
  };
  // Named pools show even with no project on them, so an empty one is visible.
  for (const name of ["work", "personal", "any"] as const)
    if (name === input.presets.defaultPreset || presetMembers(name)?.length)
      poolFor(name, presetMembers(name) ?? null);
  for (const project of input.projects) {
    const name = resolveAiAccountPreset(project, input.presets);
    // Projection projects carry the resolved scope; enforcement reads the same field.
    const allowed = project.allowedProviderInstanceIds ?? null;
    const defaultId = project.defaultModelSelection?.instanceId;
    const ordered = members(allowed)
      .map((provider) => {
        const priority = effectivePoolPriority(provider, project.workspaceRoot) ?? 0;
        return {
          provider,
          entry: {
            instanceId: provider.instanceId,
            priority,
            projectPriority: priority !== (provider.priority ?? 0),
          },
        };
      })
      .toSorted(
        (a, b) =>
          a.provider.driver.localeCompare(b.provider.driver) ||
          b.entry.priority - a.entry.priority ||
          Number(b.provider.instanceId === defaultId) -
            Number(a.provider.instanceId === defaultId) ||
          a.provider.instanceId.localeCompare(b.provider.instanceId),
      );
    poolFor(name, allowed).projects.push({
      projectId: project.id,
      title: project.title,
      accounts: ordered.map(({ entry }) => entry),
    });
  }
  return {
    generatedAt: isoAt(input.now),
    accounts,
    pools: [...pools.values()],
  };
}

const EMAIL = /[^\s@()<>,;:"']+@[^\s@()<>,;:"']+\.[^\s@()<>,;:"']+/g;

/** Agents read this report; account labels often are the sign-in email, so hide those. */
export function maskLabelEmails(report: AccountPoolsReport): AccountPoolsReport {
  return {
    ...report,
    accounts: report.accounts.map((account) => ({
      ...account,
      label: account.label.replace(EMAIL, "(email hidden)"),
    })),
  };
}

/** The report for seats (accounts.get): same as Settings, with emails in labels masked. */
export const readAccountPoolsReport = Effect.fn("AccountPools.read")(function* () {
  const providers = yield* (yield* ProviderRegistry).getProviders;
  const settings = yield* (yield* ServerSettingsService).getSettings;
  const snapshot = yield* (yield* ProjectionSnapshotQuery).getShellSnapshot();
  return maskLabelEmails(
    buildAccountPoolsReport({
      providers,
      presets: settings.aiAccountPresets,
      projects: snapshot.projects,
      codexSubscriptionPolicy: settings.codexSubscriptionPolicy,
      now: yield* Clock.currentTimeMillis,
    }),
  );
});
