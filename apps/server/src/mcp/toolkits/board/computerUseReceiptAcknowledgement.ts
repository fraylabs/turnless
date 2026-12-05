// @effect-diagnostics globalDate:off - lease expiry compares receipt wall-clock times.
/**
 * Receipt-only administrative resolution. This module is deliberately not
 * registered in any MCP toolkit: an administrator surface must provide the
 * authenticated administrator list and actor before calling it.
 */
export type AcknowledgedOperation = {
  kind: "acknowledged_unverified";
  by: string;
  evidence: string;
  evidenceSha256: string;
  inventoryEvidence: string;
  inventoryEvidenceSha256: string;
  actAsClientsEvidence?: string;
  actAsClientsEvidenceSha256?: string;
  actAsOwnerThread?: string;
  releaseLeaseAttestation?: string;
  actAsOwnerLeaseAttestation?: string;
  custodyEvidenceRecord?: string;
  custodyEvidenceRecordSha256?: string;
  jobCopyHistoryComplete?: boolean;
  at: string;
};

export type InventoryAbsenceSettlement =
  | "complete_inventory_absent_no_secret"
  | "complete_inventory_absent_secret_handles_revoked"
  | "complete_inventory_absent_secret_handles_revoked_provider_copies_absent"
  | "leases_expired";

export type ProviderInventoryAbsenceOperation = {
  kind: "provider_inventory_absent";
  at: string;
  machineId: string;
  /** Omitted when machine absence is proven but secret-lease cleanup is still incomplete. */
  settlement?: InventoryAbsenceSettlement;
  inventoryEvidenceSha256: string;
};

export type ProviderStopCompletedOperation = {
  kind: "provider_stop_completed";
  at: string;
  machineId: string;
  evidenceSha256?: string;
  stopOperationId?: string;
};

export type ReceiptOperation = { at: string; operation: string } | AcknowledgedOperation | ProviderInventoryAbsenceOperation | ProviderStopCompletedOperation;

export type AcknowledgableReceipt = {
  status: string;
  machineId?: string;
  purpose?: "public" | "apple-asc" | "stripe-dashboard" | "site-sign-in";
  stopVerified?: boolean;
  removalConfirmed?: boolean;
  terminalStopCompletion?: "completed" | "unknown" | "failed";
  diskErasure?: "unknown";
  finalBillingCutoff?: "unknown";
  secretLeaseIssuance?: "not_requested" | "issued" | "unknown";
  issuedPrivateHandleCount?: number;
  providerCopySettlement?: "unknown" | "confirmed_absent";
  privateHandleRevocations?: ReadonlyArray<unknown>;
  operations: ReadonlyArray<ReceiptOperation>;
  [key: string]: unknown;
};

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as RecordValue : undefined;
const validInventoryEvidence = (value: unknown, machineId: string): boolean => {
  const root = record(value);
  const inventory = record(root?.inventory);
  const pageInfo = record(inventory?.pageInfo);
  const meter = record(root?.accountMeter);
  const hasMore = pageInfo?.hasMore ?? inventory?.hasMore;
  return root?.machineId === machineId && inventory?.machinePresent === false && hasMore === false &&
    meter?.activeSandboxes === 0 && meter?.liveUsageSeconds === 0;
};

export type NoLeaseCustodyEvidence = {
  evidencePath: string;
  evidenceSha256: string;
  ownerThread: string;
  targetMachineId: string;
  targetThreadId: string;
  templateIds: ReadonlyArray<string>;
  templateName: string;
  jobCopyHistoryComplete: true;
  releaseAttestation: string;
  ownerAttestation: string;
};

export function decodeNoLeaseCustodyEvidence(value: unknown): NoLeaseCustodyEvidence {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Custody evidence record must be an object.");
  const record = value as Record<string, unknown>;
  const strings = ["evidencePath", "evidenceSha256", "ownerThread", "targetMachineId", "targetThreadId", "templateName", "releaseAttestation", "ownerAttestation"];
  if (strings.some((key) => typeof record[key] !== "string" || !(record[key] as string).trim()) || !/^[a-f0-9]{64}$/i.test(String(record.evidenceSha256)))
    throw new Error("Custody evidence record has missing or invalid text fields.");
  if (!Array.isArray(record.templateIds) || record.templateIds.length === 0 || record.templateIds.some((id) => typeof id !== "string" || !id.trim()) || new Set(record.templateIds).size !== record.templateIds.length)
    throw new Error("Custody evidence template IDs must be a non-empty unique string list.");
  if (record.jobCopyHistoryComplete !== true) throw new Error("Custody evidence must attest complete job-copy history.");
  return record as unknown as NoLeaseCustodyEvidence;
}

function validNoLeaseCustodyEvidence(input: { value: unknown; expectedSha256: string | undefined; evidence?: NoLeaseCustodyEvidence | undefined; machineId: string; targetThreadId: string }): boolean {
  const evidence = input.evidence;
  if (!evidence || evidence.evidenceSha256 !== input.expectedSha256 || evidence.targetMachineId !== input.machineId || evidence.targetThreadId !== input.targetThreadId || !evidence.ownerThread || !evidence.releaseAttestation.trim() || !evidence.ownerAttestation.trim() || !evidence.templateIds.length || new Set(evidence.templateIds).size !== evidence.templateIds.length || !evidence.templateName.trim()) return false;
  const snapshot = record(input.value);
  const clients = snapshot?.appleInboxIdentityClients;
  const jobCopies = snapshot?.turnlessJobClients;
  if (!Array.isArray(clients) || !Array.isArray(jobCopies) || snapshot?.revokedIncluded === undefined || typeof snapshot.revokedIncluded !== "number" || !Number.isInteger(snapshot.revokedIncluded) || snapshot.revokedIncluded < 0 || typeof snapshot.clientCount !== "number" || !Number.isInteger(snapshot.clientCount) || snapshot.revokedIncluded > snapshot.clientCount || typeof snapshot.source !== "string" || !snapshot.source.includes("no revoked_at filter") || !snapshot.source.includes("SELECT * FROM api_clients")) return false;
  if (![...clients, ...jobCopies].every((client) => record(client) && typeof record(client)?.name === "string")) return false;
  const templates = clients.map(record).filter((client) => client && evidence.templateIds.includes(String(client.id)));
  if (templates.length !== evidence.templateIds.length || templates.some((client) => client?.name !== evidence.templateName)) return false;
  return !clients.some((value) => {
    const client = record(value);
    return typeof client?.name === "string" && (client.name.startsWith(`turnless-seat ${input.targetThreadId} `) || client.name.startsWith(`turnless-job ${input.targetThreadId} `));
  }) && !jobCopies.some((value) => {
    const client = record(value);
    return typeof client?.name === "string" && client.name.startsWith(`turnless-job ${input.targetThreadId} `);
  });
}

export function isAcknowledgedUnverified(receipt: AcknowledgableReceipt): boolean {
  return receipt.operations.some((operation) => "kind" in operation && operation.kind === "acknowledged_unverified");
}

/**
 * Inventory disappearance can settle the operational pointer only after an
 * explicit complete-inventory read. A secret-bearing receipt also requires
 * every recorded private handle revocation to have succeeded.
 */
export function absentInventorySettlementFor(
  receipt: AcknowledgableReceipt,
  pendingPrivateHandles = 0,
): Exclude<InventoryAbsenceSettlement, "leases_expired"> | undefined {
  if (!Number.isInteger(pendingPrivateHandles) || pendingPrivateHandles !== 0) return undefined;
  if (receipt.secretLeaseIssuance === "not_requested") {
    return (receipt.issuedPrivateHandleCount ?? 0) === 0 && (receipt.privateHandleRevocations?.length ?? 0) === 0
      ? "complete_inventory_absent_no_secret"
      : undefined;
  }
  const revocations = receipt.privateHandleRevocations;
  if (receipt.secretLeaseIssuance === "issued" && Number.isInteger(receipt.issuedPrivateHandleCount) &&
      receipt.issuedPrivateHandleCount! > 0 && revocations && revocations.length === receipt.issuedPrivateHandleCount &&
      revocations.every((revocation) => record(revocation)?.outcome === "confirmed"))
    return "complete_inventory_absent_secret_handles_revoked";
  if (receipt.secretLeaseIssuance === "unknown" && receipt.providerCopySettlement === "confirmed_absent" &&
      (revocations ?? []).every((revocation) => record(revocation)?.outcome === "confirmed"))
    return "complete_inventory_absent_secret_handles_revoked_provider_copies_absent";
  return undefined;
}

/** Leases are capped at 900s and ActAs host copies at TTL + 60s, and can only be minted while the machine lives. */
const LEASE_WINDOW_MS = 900_000 + 60_000;
const MACHINE_TTL_MS = 1_800_000;

/**
 * Revocation outcomes can stay unknown (and pre-ledger receipts never listed
 * their handles), but every lease a job could issue has expired once its
 * machine is gone and the lease window after its deadline has passed.
 */
export function leaseWindowClosed(receipt: AcknowledgableReceipt, now = Date.now()): boolean {
  if (receipt.secretLeaseIssuance !== "issued" && receipt.secretLeaseIssuance !== "unknown") return false;
  if (receipt.stopVerified !== true || receipt.removalConfirmed !== true) return false;
  // No lease can be minted after the machine ended, or past its TTL deadline.
  const ends = [receipt.endedAt, receipt.deadlineAt].filter((at): at is string => typeof at === "string").map(Date.parse)
    .filter(Number.isFinite);
  const startedAt = typeof receipt.startedAt === "string" ? Date.parse(receipt.startedAt) : NaN;
  if (Number.isFinite(startedAt)) ends.push(startedAt + MACHINE_TTL_MS);
  return ends.length > 0 && now > Math.min(...ends) + LEASE_WINDOW_MS;
}

/** Safe, value-free reason a machine stop cannot yet be called fully clean. */
export function missingSecretLeaseEvidence(receipt: AcknowledgableReceipt): string | undefined {
  if (leaseWindowClosed(receipt)) return undefined;
  const revocations = receipt.privateHandleRevocations ?? [];
  if (receipt.secretLeaseIssuance === "not_requested")
    return (receipt.issuedPrivateHandleCount ?? 0) > 0 || revocations.length > 0 ? "lease_issuance_record_inconsistent" : undefined;
  if (receipt.secretLeaseIssuance === "issued") {
    if (!Number.isInteger(receipt.issuedPrivateHandleCount) || receipt.issuedPrivateHandleCount! < 1)
      return "issued_handle_count_unrecorded";
    if (revocations.length !== receipt.issuedPrivateHandleCount ||
        revocations.some((revocation) => record(revocation)?.outcome !== "confirmed"))
      return "private_handle_revocation_unconfirmed";
    return undefined;
  }
  if (receipt.secretLeaseIssuance === "unknown") {
    if (receipt.providerCopySettlement !== "confirmed_absent") return "provider_copy_absence_unconfirmed";
    if (revocations.some((revocation) => record(revocation)?.outcome !== "confirmed"))
      return "private_handle_revocation_unconfirmed";
    return undefined;
  }
  return "lease_issuance_unclassified";
}

/** Record provider-confirmed inventory absence without inferring stop, erasure or billing facts. */
export function reconcileAbsentInventoryReceipt(input: {
  receipt: AcknowledgableReceipt;
  machineId: string;
  settlement?: InventoryAbsenceSettlement;
  inventoryEvidenceSha256: string;
  at: string;
}): AcknowledgableReceipt {
  const { receipt, machineId, settlement, inventoryEvidenceSha256, at } = input;
  if ((receipt.status !== "cleanup_failed" && receipt.status !== "running" && receipt.status !== "starting") || receipt.stopVerified === true)
    throw new Error("Only an unverified cleanup_failed receipt can be reconciled from inventory absence.");
  if (!machineId || receipt.machineId !== machineId)
    throw new Error("Provider inventory evidence must match the receipt machine.");
  const provenSettlement = absentInventorySettlementFor(receipt);
  if (settlement !== undefined && provenSettlement !== settlement)
    throw new Error("The requested secret-lease settlement is not supported by this receipt's evidence.");
  if (!/^[a-f0-9]{64}$/i.test(inventoryEvidenceSha256))
    throw new Error("A complete provider inventory evidence hash is required.");
  if (!Number.isFinite(Date.parse(at))) throw new Error("Provider inventory observation time is invalid.");
  if ((receipt.terminalStopCompletion !== undefined && receipt.terminalStopCompletion !== "unknown") ||
      (receipt.diskErasure !== undefined && receipt.diskErasure !== "unknown") ||
      (receipt.finalBillingCutoff !== undefined && receipt.finalBillingCutoff !== "unknown"))
    throw new Error("Known terminal, erasure or billing facts cannot be rewritten by inventory reconciliation.");
  return {
    ...receipt,
    removalConfirmed: true,
    stopVerified: true,
    ...(provenSettlement ? { stopSettlement: provenSettlement } : {}),
    terminalStopCompletion: "unknown",
    diskErasure: "unknown",
    finalBillingCutoff: "unknown",
    operations: [...receipt.operations, {
      kind: "provider_inventory_absent",
      at,
      machineId,
      ...(provenSettlement ? { settlement: provenSettlement } : {}),
      inventoryEvidenceSha256: inventoryEvidenceSha256.toLowerCase(),
    }],
  };
}

export function isComputerReceiptSettled(receipt: AcknowledgableReceipt): boolean {
  if (isAcknowledgedUnverified(receipt)) return true;
  if (leaseWindowClosed(receipt)) return true;
  if (receipt.status === "stopped") return missingSecretLeaseEvidence(receipt) === undefined;
  if (receipt.status === "cleanup_failed" && receipt.stopVerified === true &&
      receipt.terminalStopCompletion === "completed" && missingSecretLeaseEvidence(receipt) === undefined) {
    return receipt.operations.some((operation) => "kind" in operation &&
      operation.kind === "provider_stop_completed" && operation.machineId === receipt.machineId &&
      ((operation.evidenceSha256 !== undefined && /^[a-f0-9]{64}$/i.test(operation.evidenceSha256)) ||
        (operation.stopOperationId !== undefined && operation.stopOperationId.length > 0)));
  }
  if (receipt.status !== "cleanup_failed" || receipt.removalConfirmed !== true || receipt.stopVerified !== true ||
      receipt.terminalStopCompletion !== "unknown" || receipt.diskErasure !== "unknown" || receipt.finalBillingCutoff !== "unknown") return false;
  const settlement = receipt.stopSettlement;
  const providerEvidence = [...receipt.operations].reverse().find((operation) => "kind" in operation &&
    operation.kind === "provider_inventory_absent" && operation.machineId === receipt.machineId &&
    (operation.settlement === undefined || operation.settlement === settlement) &&
    /^[a-f0-9]{64}$/i.test(operation.inventoryEvidenceSha256));
  return providerEvidence !== undefined && settlement !== undefined &&
    absentInventorySettlementFor(receipt) === settlement && missingSecretLeaseEvidence(receipt) === undefined;
}

export function acknowledgeUnverifiedReceipt(input: {
  receipt: AcknowledgableReceipt;
  machineId: string;
  administratorThreadId: string;
  administrators: ReadonlyArray<string>;
  evidencePath: string;
  inventoryEvidencePath: string;
  receiptSha256: string;
  evidenceSha256: string;
  inventoryEvidenceSha256: string;
  evidence?: unknown;
  inventoryEvidence?: unknown;
  actAsClientsEvidencePath?: string;
  actAsClientsEvidenceSha256?: string;
  actAsClientsEvidence?: unknown;
  noLeaseCustodyEvidence?: NoLeaseCustodyEvidence;
  noLeaseCustodyEvidenceRecordPath?: string;
  noLeaseCustodyEvidenceRecordSha256?: string;
  targetThreadId: string;
  at: string;
}): AcknowledgableReceipt {
  const { receipt, machineId, administratorThreadId, administrators, evidencePath, inventoryEvidencePath, receiptSha256, evidenceSha256, inventoryEvidenceSha256, evidence, inventoryEvidence, actAsClientsEvidencePath, actAsClientsEvidenceSha256, actAsClientsEvidence, noLeaseCustodyEvidence, at } = input;
  if (!administrators.includes(administratorThreadId)) throw new Error("Only a roster administrator may acknowledge an unverified receipt.");
  if (!evidencePath.trim() || !inventoryEvidencePath.trim() || !/^[a-f0-9]{64}$/i.test(receiptSha256) || !/^[a-f0-9]{64}$/i.test(evidenceSha256) || !/^[a-f0-9]{64}$/i.test(inventoryEvidenceSha256)) throw new Error("Inventory evidence paths and receipt/evidence hashes are required.");
  if (isAcknowledgedUnverified(receipt)) throw new Error("This receipt already has an administrator acknowledgement.");
  if (receipt.status !== "cleanup_failed" || receipt.stopVerified !== false) throw new Error("Only an unverified cleanup_failed receipt can be acknowledged.");
  const evidencedLegacyNoLease = receipt.purpose === "apple-asc" && receipt.secretLeaseIssuance === undefined && validNoLeaseCustodyEvidence({ value: actAsClientsEvidence, expectedSha256: actAsClientsEvidenceSha256, evidence: noLeaseCustodyEvidence, machineId, targetThreadId: input.targetThreadId });
  if (evidencedLegacyNoLease && (!input.noLeaseCustodyEvidenceRecordPath?.trim() || !/^[a-f0-9]{64}$/i.test(input.noLeaseCustodyEvidenceRecordSha256 ?? ""))) throw new Error("The company-local custody evidence record and hash are required.");
  if ((receipt.purpose !== "public" && !evidencedLegacyNoLease && !(receipt.purpose === "apple-asc" && receipt.secretLeaseIssuance === "not_requested")) || (receipt.secretLeaseIssuance !== undefined && receipt.secretLeaseIssuance !== "not_requested") || (receipt.privateHandleRevocations?.length ?? 0) > 0 || receipt.operations.some((operation) => "operation" in operation && operation.operation.startsWith("secret_")))
    throw new Error("A receipt with evidence of any secret lease cannot be acknowledged.");
  const primary = record(evidence);
  const primaryReceiptHash = primary?.originalReceiptSha256;
  const inventoryReceiptHash = record(inventoryEvidence)?.originalReceiptSha256;
  if (primary?.machineId !== machineId || primaryReceiptHash !== receiptSha256 || inventoryReceiptHash !== receiptSha256 || !validInventoryEvidence(inventoryEvidence, machineId))
    throw new Error("Evidence must confirm this machine is absent from a complete inventory with zero active sandboxes and live usage.");

  return {
    ...receipt,
    ...(evidencedLegacyNoLease ? { secretLeaseIssuance: "not_requested" as const } : {}),
    stopVerified: false,
    terminalStopCompletion: "unknown",
    diskErasure: "unknown",
    finalBillingCutoff: "unknown",
    operations: [
      ...receipt.operations,
      {
        kind: "acknowledged_unverified",
        by: administratorThreadId,
        evidence: evidencePath,
        evidenceSha256,
        inventoryEvidence: inventoryEvidencePath,
        inventoryEvidenceSha256,
        ...(evidencedLegacyNoLease && noLeaseCustodyEvidence ? {
          actAsClientsEvidence: noLeaseCustodyEvidence.evidencePath,
          actAsClientsEvidenceSha256: noLeaseCustodyEvidence.evidenceSha256,
          actAsOwnerThread: noLeaseCustodyEvidence.ownerThread,
          releaseLeaseAttestation: noLeaseCustodyEvidence.releaseAttestation,
          actAsOwnerLeaseAttestation: noLeaseCustodyEvidence.ownerAttestation,
          ...(input.noLeaseCustodyEvidenceRecordPath ? { custodyEvidenceRecord: input.noLeaseCustodyEvidenceRecordPath } : {}),
          ...(input.noLeaseCustodyEvidenceRecordSha256 ? { custodyEvidenceRecordSha256: input.noLeaseCustodyEvidenceRecordSha256 } : {}),
          jobCopyHistoryComplete: noLeaseCustodyEvidence.jobCopyHistoryComplete,
        } : {}),
        at,
      },
    ],
  };
}
