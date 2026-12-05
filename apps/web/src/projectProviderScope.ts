import type { ProviderInstanceId } from "@t3tools/contracts";

export type ProjectProviderScope = readonly ProviderInstanceId[] | null | undefined;

/** A stopped runtime records history, not the account selected for the next turn. */
export function nextThreadProviderInstanceId(
  session:
    | {
        readonly status: string;
        readonly providerInstanceId?: ProviderInstanceId | null | undefined;
      }
    | null
    | undefined,
  intendedInstanceId: ProviderInstanceId | undefined,
): ProviderInstanceId | undefined {
  return session?.status !== "stopped"
    ? (session?.providerInstanceId ?? intendedInstanceId)
    : intendedInstanceId;
}

/** Null/absent is intentionally open-ended so accounts connected later are included. */
export function isProjectProviderInstanceAllowed(
  allowedProviderInstanceIds: ProjectProviderScope,
  instanceId: ProviderInstanceId,
): boolean {
  return allowedProviderInstanceIds == null || allowedProviderInstanceIds.includes(instanceId);
}

/**
 * Limit a new selection to the project's account scope. An existing thread may
 * retain its historical account so the UI can explain why its next turn is
 * blocked instead of silently presenting a different provider.
 */
export function filterProviderInstancesForProject<
  T extends { readonly instanceId: ProviderInstanceId },
>(
  instances: ReadonlyArray<T>,
  allowedProviderInstanceIds: ProjectProviderScope,
  retainedInstanceId?: ProviderInstanceId | null,
): ReadonlyArray<T> {
  if (allowedProviderInstanceIds == null) return instances;
  return instances.filter(
    (instance) =>
      allowedProviderInstanceIds.includes(instance.instanceId) ||
      instance.instanceId === retainedInstanceId,
  );
}

export function projectProviderScopeEquals(
  left: ProjectProviderScope,
  right: ProjectProviderScope,
): boolean {
  if (left == null || right == null) return left == null && right == null;
  if (left.length !== right.length) return false;
  const rightIds = new Set(right);
  return left.every((instanceId) => rightIds.has(instanceId));
}

export function isExistingThreadProviderScopeBlocked(input: {
  readonly allowedProviderInstanceIds: ProjectProviderScope;
  readonly existingInstanceId: ProviderInstanceId | null;
  readonly selectedInstanceId: ProviderInstanceId | null;
  readonly explicitSelectedInstanceId: ProviderInstanceId | null;
}): boolean {
  if (
    input.existingInstanceId === null ||
    isProjectProviderInstanceAllowed(input.allowedProviderInstanceIds, input.existingInstanceId)
  ) {
    return false;
  }
  return !(
    input.explicitSelectedInstanceId !== null &&
    input.explicitSelectedInstanceId === input.selectedInstanceId &&
    input.selectedInstanceId !== null &&
    isProjectProviderInstanceAllowed(input.allowedProviderInstanceIds, input.selectedInstanceId)
  );
}
