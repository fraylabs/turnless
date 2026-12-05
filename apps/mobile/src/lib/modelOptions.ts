import type {
  ModelCapabilities,
  ModelSelection,
  ProviderInstanceId,
  ServerConfig as T3ServerConfig,
} from "@t3tools/contracts";
import {
  buildExplicitProviderOptionSelectionsFromDescriptors,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";

export type ModelOption = {
  readonly key: string;
  readonly label: string;
  readonly subtitle: string;
  readonly providerKey: string;
  readonly providerLabel: string;
  readonly providerDriver: string;
  readonly isDefault: boolean;
  readonly isLegacy: boolean;
  readonly isUnavailable?: boolean;
  /** Short reason shown instead of "Unavailable", e.g. "Signed out". */
  readonly unavailableReason?: string;
  readonly capabilities: ModelCapabilities | null;
  readonly selection: ModelSelection;
};

export type ProviderGroup = {
  readonly providerKey: string;
  readonly providerLabel: string;
  readonly models: ReadonlyArray<ModelOption>;
};

/** Driver marker for a selection whose account no longer exists on the host. */
export const REMOVED_ACCOUNT_DRIVER = "removed-account";

export type ProjectProviderScope = readonly ProviderInstanceId[] | null | undefined;

export function isProjectProviderInstanceAllowed(
  allowedProviderInstanceIds: ProjectProviderScope,
  instanceId: ProviderInstanceId,
): boolean {
  return allowedProviderInstanceIds == null || allowedProviderInstanceIds.includes(instanceId);
}

export function resolveProjectScopedModelSelection(
  allowedProviderInstanceIds: ProjectProviderScope,
  selection: ModelSelection | null,
): ModelSelection | null {
  return selection &&
    isProjectProviderInstanceAllowed(allowedProviderInstanceIds, selection.instanceId)
    ? selection
    : null;
}

function providerDisplayLabel(provider: {
  readonly displayName?: string | undefined;
  readonly driver: string;
  readonly instanceId: string;
}): string {
  if (provider.displayName) return provider.displayName;
  if (provider.driver === "codex") return "Codex";
  if (provider.driver === "claudeAgent") return "Claude";
  return provider.instanceId;
}

function normalizeSelectionOptions(
  selection: ModelSelection,
  capabilities: ModelCapabilities | null,
): ModelSelection {
  if (!capabilities) {
    return selection;
  }
  const options = buildExplicitProviderOptionSelectionsFromDescriptors(
    getProviderOptionDescriptors({
      caps: capabilities,
      selections: selection.options,
    }),
    selection.options,
  );
  return options
    ? { ...selection, options }
    : {
        instanceId: selection.instanceId,
        model: selection.model,
      };
}

/** Whether a known Antigravity selection needs setup or a different model. */
export function isModelSelectionUnavailable(
  config: T3ServerConfig | null | undefined,
  selection: ModelSelection | null | undefined,
): boolean {
  if (!config || !selection) {
    return false;
  }
  const provider = config.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  const driver =
    provider?.driver ?? config.settings?.providerInstances[selection.instanceId]?.driver;
  return (
    driver === "antigravity" &&
    (!provider ||
      !provider.enabled ||
      !provider.installed ||
      provider.auth.status === "unauthenticated" ||
      provider.availability === "unavailable" ||
      !provider.models.some((model) => model.slug === selection.model))
  );
}

/**
 * Keep Antigravity selections when setup or catalog changes make them
 * unavailable. Other providers fall through to the server default when they
 * are disabled, missing, or signed out. Without config, keep stored selections.
 */
export function resolveSelectableModelSelection(
  config: T3ServerConfig | null | undefined,
  selection: ModelSelection | null,
): ModelSelection | null {
  if (!selection || !config) {
    return selection;
  }
  const provider = config.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  const driver =
    provider?.driver ?? config.settings?.providerInstances[selection.instanceId]?.driver;
  if (driver === "antigravity") {
    return selection;
  }
  return provider &&
    provider.enabled &&
    provider.installed &&
    provider.auth.status !== "unauthenticated"
    ? selection
    : null;
}

/**
 * Reject legacy models for implicit defaults, except Antigravity selections,
 * which must not silently change after a catalog update. Explicit picks in
 * the settings sheet are unaffected.
 */
export function resolveDefaultableModelSelection(
  config: T3ServerConfig | null | undefined,
  selection: ModelSelection | null,
): ModelSelection | null {
  const usable = resolveSelectableModelSelection(config, selection);
  if (!usable || !config) {
    return usable;
  }
  const provider = config.providers.find((candidate) => candidate.instanceId === usable.instanceId);
  const model = provider?.models.find((candidate) => candidate.slug === usable.model);
  return provider?.driver !== "antigravity" && model?.isLegacy === true ? null : usable;
}

/**
 * The model a thread composer shows and sends. A draft's stored model counts
 * only after the user picks one in this session; otherwise the thread's saved
 * model stands, so a stale draft can't switch the thread back.
 */
export function resolveComposerModelPick(input: {
  readonly pickedThisSession: boolean;
  readonly draftSelection: ModelSelection | null | undefined;
}): ModelSelection | null {
  return input.pickedThisSession ? (input.draftSelection ?? null) : null;
}

export function resolveNewTaskModelSelection(input: {
  readonly draftSelection: ModelSelection | null;
  readonly projectDefaultSelection: ModelSelection | null;
  readonly stickySelection: ModelSelection | null;
  readonly modelOptions: ReadonlyArray<ModelOption>;
}): ModelSelection | null {
  return (
    input.draftSelection ??
    input.projectDefaultSelection ??
    input.stickySelection ??
    input.modelOptions.find((option) => option.isDefault && !option.isUnavailable)?.selection ??
    input.modelOptions.find((option) => !option.isUnavailable)?.selection ??
    null
  );
}

export function buildModelOptions(
  config: T3ServerConfig | null | undefined,
  fallbackModelSelection: ModelSelection | null,
  allowedProviderInstanceIds?: ProjectProviderScope,
): ReadonlyArray<ModelOption> {
  const options = new Map<string, ModelOption>();

  for (const provider of config?.providers ?? []) {
    if (
      !isProjectProviderInstanceAllowed(allowedProviderInstanceIds, provider.instanceId) ||
      !provider.enabled ||
      !provider.installed ||
      provider.auth.status === "unauthenticated" ||
      (provider.driver === "antigravity" && provider.availability === "unavailable")
    ) {
      continue;
    }

    const providerLabel = providerDisplayLabel(provider);
    for (const model of provider.models) {
      const key = `${provider.instanceId}:${model.slug}`;
      options.set(key, {
        key,
        label: model.name,
        subtitle: model.subProvider ?? "",
        providerKey: provider.instanceId,
        providerLabel,
        providerDriver: provider.driver,
        isDefault: model.isDefault === true,
        isLegacy: model.isLegacy === true,
        capabilities: model.capabilities,
        selection: normalizeSelectionOptions(
          {
            instanceId: provider.instanceId,
            model: model.slug,
          },
          model.capabilities,
        ),
      });
    }
  }

  if (
    fallbackModelSelection &&
    isProjectProviderInstanceAllowed(allowedProviderInstanceIds, fallbackModelSelection.instanceId)
  ) {
    const key = `${fallbackModelSelection.instanceId}:${fallbackModelSelection.model}`;
    const existing = options.get(key);
    if (existing) {
      options.set(key, {
        ...existing,
        selection:
          existing.providerDriver === "antigravity"
            ? fallbackModelSelection
            : normalizeSelectionOptions(fallbackModelSelection, existing.capabilities),
      });
    } else {
      const provider = config?.providers.find(
        (candidate) => candidate.instanceId === fallbackModelSelection.instanceId,
      );
      const instanceConfig = config?.settings?.providerInstances[fallbackModelSelection.instanceId];
      const model = provider?.models.find(
        (candidate) => candidate.slug === fallbackModelSelection.model,
      );
      const removed = config != null && !provider && !instanceConfig;
      const providerDriver = removed
        ? REMOVED_ACCOUNT_DRIVER
        : (provider?.driver ?? instanceConfig?.driver ?? fallbackModelSelection.instanceId);
      const providerLabel = removed
        ? "Account removed"
        : providerDisplayLabel({
            driver: providerDriver,
            displayName: provider?.displayName ?? instanceConfig?.displayName,
            instanceId: fallbackModelSelection.instanceId,
          });
      options.set(key, {
        key,
        label: model?.name ?? fallbackModelSelection.model,
        subtitle: model?.subProvider ?? "",
        providerKey: fallbackModelSelection.instanceId,
        providerLabel,
        providerDriver,
        isDefault: false,
        isLegacy: model?.isLegacy === true,
        ...(removed
          ? { isUnavailable: true, unavailableReason: "Account removed" }
          : isModelSelectionUnavailable(config, fallbackModelSelection)
            ? { isUnavailable: true }
            : {}),
        capabilities: model?.capabilities ?? null,
        selection: fallbackModelSelection,
      });
    }
  }

  return [...options.values()];
}

/** Signed-out accounts the project allows, shown so the picker can say why they're missing. */
function signedOutAccountOptions(
  config: T3ServerConfig | null,
  allowed: ProjectProviderScope,
): ReadonlyArray<ModelOption> {
  return (config?.providers ?? [])
    .filter(
      (provider) =>
        isProjectProviderInstanceAllowed(allowed, provider.instanceId) &&
        provider.enabled &&
        provider.installed &&
        provider.auth.status === "unauthenticated",
    )
    .map((provider) => ({
      key: `${provider.instanceId}:signed-out`,
      label: provider.auth.email ?? providerDisplayLabel(provider),
      subtitle: "Sign in on desktop to use this account",
      providerKey: provider.instanceId,
      providerLabel: providerDisplayLabel(provider),
      providerDriver: provider.driver,
      isDefault: false,
      isLegacy: false,
      isUnavailable: true,
      unavailableReason: "Signed out",
      capabilities: null,
      selection: { instanceId: provider.instanceId, model: provider.models[0]?.slug ?? "" },
    }));
}

/**
 * Existing history may move only between host-declared compatible subscription
 * homes. A thread whose account was removed, disabled or signed out has no
 * history to protect, so it may move to any account the project allows.
 */
export function buildThreadModelOptions(
  config: T3ServerConfig | null,
  selection: ModelSelection,
  allowed: ProjectProviderScope,
): ReadonlyArray<ModelOption> {
  const source = config?.providers.find((provider) => provider.instanceId === selection.instanceId);
  const stranded =
    config != null &&
    (!source ||
      !source.enabled ||
      !source.installed ||
      source.auth.status === "unauthenticated" ||
      source.availability === "unavailable");
  if (stranded) {
    return [
      ...buildModelOptions(config, selection, allowed),
      ...signedOutAccountOptions(config, allowed).filter(
        (option) => option.providerKey !== selection.instanceId,
      ),
    ];
  }
  return buildModelOptions(config, selection, allowed)
    .filter((option) => {
      if (option.providerKey === selection.instanceId) return true;
      const target = config?.providers.find(
        (provider) => provider.instanceId === option.providerKey,
      );
      if (!source || !target || target.driver !== source.driver) return false;
      const usable =
        target.auth.status === "authenticated" &&
        target.status !== "error" &&
        target.availability !== "unavailable";
      // Every allowed Claude account is offered, so a thread can move between them
      // from the phone the same way it moves on the Mac.
      if (source.driver === "claudeAgent") {
        return usable && option.selection.model === selection.model;
      }
      return Boolean(
        source.driver === "codex" &&
        source.continuation?.groupKey &&
        source.continuation.groupKey === target.continuation?.groupKey &&
        usable &&
        source.usageLimits?.unavailable?.reason !== "unsupported" &&
        target.usageLimits?.unavailable?.reason !== "unsupported" &&
        option.selection.model === selection.model,
      );
    })
    .map((option) =>
      option.selection.model === selection.model
        ? { ...option, selection: { ...selection, instanceId: option.selection.instanceId } }
        : option,
    )
    .reduce<ModelOption[]>(collapsePooledModel(selection), []);
}

/** Subscription drivers whose accounts form one pool: the server picks the account with capacity. */
const POOLED_DRIVERS: ReadonlySet<string> = new Set(["codex", "claudeAgent"]);

/**
 * Pooled subscription accounts offer each model once, under the driver, the way the desktop
 * picker does. The thread's own account represents the pool when it has the model, so the
 * composer keeps naming the account the thread is on. Unavailable entries stay per account.
 */
function collapsePooledModel(selection: ModelSelection) {
  return (kept: ModelOption[], option: ModelOption): ModelOption[] => {
    if (!POOLED_DRIVERS.has(option.providerDriver) || option.isUnavailable) {
      kept.push(option);
      return kept;
    }
    const providerKey = option.providerDriver;
    const index = kept.findIndex(
      (candidate) =>
        candidate.providerDriver === option.providerDriver &&
        candidate.selection.model === option.selection.model &&
        !candidate.isUnavailable,
    );
    if (index === -1) {
      kept.push({
        ...option,
        key: `${providerKey}:${option.selection.model}`,
        providerKey,
        providerLabel: providerDisplayLabel({ driver: providerKey, instanceId: providerKey }),
      });
    } else if (option.selection.instanceId === selection.instanceId) {
      kept[index] = {
        ...kept[index]!,
        selection: option.selection,
      };
    }
    return kept;
  };
}

export function groupByProvider(options: ReadonlyArray<ModelOption>): ReadonlyArray<ProviderGroup> {
  const groups = new Map<string, { providerLabel: string; models: ModelOption[] }>();
  for (const option of options) {
    const existing = groups.get(option.providerKey);
    if (existing) {
      existing.models.push(option);
    } else {
      groups.set(option.providerKey, {
        providerLabel: option.providerLabel,
        models: [option],
      });
    }
  }

  return [...groups.entries()].map(([providerKey, group]) => ({
    providerKey,
    providerLabel: group.providerLabel,
    models: group.models,
  }));
}
