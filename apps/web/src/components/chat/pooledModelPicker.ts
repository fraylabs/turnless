import type { ProviderInstanceId } from "@t3tools/contracts";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import type { ModelEsque } from "./providerIconUtils";

/** Models belong to the subscription pool, not to an account the user must
 * choose. The representative is only a wire-compatible model selection; native
 * admission chooses capacity within the current project/history policy. */
export function pooledModelPicker(input: {
  entries: readonly ProviderInstanceEntry[];
  options: ReadonlyMap<ProviderInstanceId, readonly ModelEsque[]>;
  activeInstanceId: ProviderInstanceId;
  lockedContinuationGroupKey?: string | null;
  excludedInstanceId?: ProviderInstanceId | undefined;
}) {
  const groups = new Map<string, ProviderInstanceEntry[]>();
  const aliases = new Map<ProviderInstanceId, ProviderInstanceId>();
  const routes = new Map<string, ProviderInstanceId>();
  const entries: ProviderInstanceEntry[] = [];
  const options = new Map<ProviderInstanceId, readonly ModelEsque[]>();
  for (const entry of input.entries) {
    if (entry.instanceId === input.excludedInstanceId) continue;
    const pooled =
      ["codex", "claudeAgent"].includes(entry.driverKind) &&
      entry.snapshot.usageLimits?.unavailable?.reason !== "unsupported";
    if (
      pooled &&
      input.lockedContinuationGroupKey &&
      entry.continuationGroupKey !== input.lockedContinuationGroupKey
    )
      continue;
    const key = pooled ? entry.driverKind : entry.instanceId;
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  for (const members of groups.values()) {
    const ready = members.filter(isProviderInstancePickerReady);
    const representative =
      ready.find((e) => e.instanceId === input.activeInstanceId) ?? ready[0] ?? members[0]!;
    const pooled =
      ["codex", "claudeAgent"].includes(representative.driverKind) &&
      representative.snapshot.usageLimits?.unavailable?.reason !== "unsupported";
    const models = new Map<string, ModelEsque>();
    for (const entry of [representative, ...members.filter((e) => e !== representative)]) {
      aliases.set(entry.instanceId, representative.instanceId);
      for (const model of input.options.get(entry.instanceId) ?? []) {
        if (!isProviderInstancePickerReady(entry) && ready.length) continue;
        const current = models.get(model.slug);
        if (!current || (current.isUnavailable && !model.isUnavailable)) {
          models.set(model.slug, model);
          routes.set(`${representative.instanceId}\0${model.slug}`, entry.instanceId);
        }
      }
    }
    entries.push(
      pooled
        ? {
            ...representative,
            displayName: representative.driverKind === "codex" ? "Codex" : "Claude",
            accentColor: undefined,
          }
        : representative,
    );
    options.set(representative.instanceId, [...models.values()]);
  }
  return {
    entries,
    options,
    activeInstanceId:
      aliases.get(input.activeInstanceId) ??
      entries.find(
        (entry) =>
          entry.driverKind ===
          input.entries.find((source) => source.instanceId === input.activeInstanceId)?.driverKind,
      )?.instanceId ??
      input.activeInstanceId,
    resolve: (id: ProviderInstanceId, model: string) => routes.get(`${id}\0${model}`) ?? id,
  };
}
