import type {
  OrchestrationProjectShell,
  OrchestrationThreadShell,
  ProviderInstanceId,
} from "@t3tools/contracts";

export function isProjectProviderInstanceAllowed(
  project: Pick<OrchestrationProjectShell, "allowedProviderInstanceIds"> | null | undefined,
  instanceId: ProviderInstanceId,
): boolean {
  const allowedProviderInstanceIds = project?.allowedProviderInstanceIds;
  return (
    allowedProviderInstanceIds == null ||
    allowedProviderInstanceIds.some((allowedInstanceId) => allowedInstanceId === instanceId)
  );
}

export function resolveTurnProviderInstanceId(
  thread: Pick<OrchestrationThreadShell, "modelSelection" | "session">,
  requestedInstanceId: ProviderInstanceId | undefined,
): ProviderInstanceId {
  if (requestedInstanceId !== undefined) {
    return requestedInstanceId;
  }
  if (thread.session !== null && thread.session.status !== "stopped") {
    return thread.session.providerInstanceId ?? thread.modelSelection.instanceId;
  }
  return thread.modelSelection.instanceId;
}
