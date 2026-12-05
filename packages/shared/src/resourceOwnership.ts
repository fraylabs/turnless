/** Shared admission rule for cooperative install-owned host resources.
 * IO adapters must hold the resource lock from observation through mutation.
 * A matching proxy address/PID alone is never an install ownership proof.
 */
export interface InstallIdentity {
  readonly bundleId: string;
  readonly dataRoot: string;
}

export interface ResourceActor extends InstallIdentity {
  readonly generation: string;
}

export type HostResourceKind = "runtime-state" | "control-socket" | "listening-port";
export type HostResourceOperation = "acquire" | "update" | "remove" | "transfer";
export type ResourceOwnerState =
  | { readonly kind: "free" }
  | { readonly kind: "unknown" }
  | { readonly kind: "owned"; readonly owner: ResourceActor };

export type ResourceOwnershipDecision =
  | {
      readonly allowed: true;
      readonly action: "create" | "retain" | "renew" | "update" | "remove" | "transfer" | "adopt";
    }
  | {
      readonly allowed: false;
      readonly reason:
        | "unowned"
        | "unknown-owner"
        | "another-install"
        | "stale-generation"
        | "owner-still-running"
        | "resource-changed"
        | "missing-handoff";
    };

export const sameInstall = (a: InstallIdentity, b: InstallIdentity): boolean =>
  a.bundleId === b.bundleId && a.dataRoot === b.dataRoot;

export const sameResourceActor = (a: ResourceActor, b: ResourceActor): boolean =>
  sameInstall(a, b) && a.generation === b.generation;

export function decideResourceOwnership(input: {
  readonly resource: HostResourceKind;
  readonly operation: HostResourceOperation;
  readonly actor: ResourceActor;
  readonly current: ResourceOwnerState;
  /** Compared with the claim's exact observed object/route fingerprint by IO. */
  readonly resourceMatches: boolean;
  /** Fail closed when process liveness cannot be determined. */
  readonly ownerRunning: boolean;
  /** Explicit transfer names the exact current owner and proposed recipient. */
  readonly handoff?: { readonly expectedOwner: ResourceActor; readonly recipient: ResourceActor };
  /** Produced from an explicit one-use installer receipt, not from a copied profile. */
  readonly legacyTransfer?: {
    readonly expectedInstall: InstallIdentity;
    readonly previousOwnerRunning: boolean;
    readonly resourceMatches: boolean;
  };
}): ResourceOwnershipDecision {
  const { current, operation, actor } = input;
  if (current.kind === "unknown") {
    const legacy = input.legacyTransfer;
    return operation === "acquire" &&
      legacy &&
      sameInstall(actor, legacy.expectedInstall) &&
      !legacy.previousOwnerRunning &&
      legacy.resourceMatches
      ? { allowed: true, action: "adopt" }
      : { allowed: false, reason: "unknown-owner" };
  }
  if (current.kind === "free") {
    return operation === "acquire"
      ? { allowed: true, action: "create" }
      : { allowed: false, reason: "unowned" };
  }
  if (!sameInstall(actor, current.owner)) return { allowed: false, reason: "another-install" };
  if (!input.resourceMatches) return { allowed: false, reason: "resource-changed" };
  if (!sameResourceActor(actor, current.owner)) {
    // An authorized successor of the same logical install can claim after the
    // previous runtime exits. Old callbacks never gain removal authority.
    if (operation !== "acquire") return { allowed: false, reason: "stale-generation" };
    return input.ownerRunning
      ? { allowed: false, reason: "owner-still-running" }
      : { allowed: true, action: "renew" };
  }
  if (operation === "transfer") {
    if (!input.handoff || !sameResourceActor(input.handoff.expectedOwner, current.owner)) {
      return { allowed: false, reason: "missing-handoff" };
    }
    return { allowed: true, action: "transfer" };
  }
  return { allowed: true, action: operation === "acquire" ? "retain" : operation };
}

export const resourceOwnershipRefusal = (resource: HostResourceKind, reason: string): string =>
  `Refused to change ${resource}: ${reason}. The existing resource was left untouched.`;
