import { describe, expect, it } from "vite-plus/test";
import { absentInventorySettlementFor, acknowledgeUnverifiedReceipt, leaseWindowClosed, decodeNoLeaseCustodyEvidence, isComputerReceiptSettled, missingSecretLeaseEvidence, reconcileAbsentInventoryReceipt, type AcknowledgableReceipt, type NoLeaseCustodyEvidence } from "./computerUseReceiptAcknowledgement.ts";

const admin = "owner-thread";
const machineId = "bx_example1";
const targetThreadId = "f0000001-0000-8000-a000-000000000001";
const actAsPath = ".fray/work/actas-codes-copy-evidence-20261011/clients-snapshot.json";
const actAsSha = "f".repeat(64);
const custodyEvidence: NoLeaseCustodyEvidence = {
  evidencePath: actAsPath, evidenceSha256: actAsSha, ownerThread: "owner-thread-id", targetMachineId: machineId, targetThreadId,
  templateIds: ["template-one", "template-two"], templateName: "codes-template",
  jobCopyHistoryComplete: true,
  releaseAttestation: "Release says probe only and no secret lease.", ownerAttestation: "Owner attests grant chronology and copy list limits.",
};
const receiptSha256 = "a".repeat(64);
const evidence = {
  machineId,
  originalReceiptSha256: receiptSha256,
};
const inventoryEvidence = {
  machineId,
  originalReceiptSha256: receiptSha256,
  inventory: { machinePresent: false, pageInfo: { hasMore: false } },
  accountMeter: { activeSandboxes: 0, liveUsageSeconds: 0 },
};
const actAsClientsEvidence = {
  source: "SELECT * FROM api_clients; query has no revoked_at filter",
  clientCount: 226,
  revokedIncluded: 2,
  appleInboxIdentityClients: [
    { id: "template-one", name: "codes-template" },
    { id: "template-two", name: "codes-template" },
  ],
  turnlessJobClients: [],
};
const receipt: AcknowledgableReceipt = {
  status: "cleanup_failed",
  purpose: "public",
  stopVerified: false,
  secretLeaseIssuance: "not_requested",
  terminalStopCompletion: "unknown",
  diskErasure: "unknown",
  operations: [{ at: "2026-10-10T00:00:00.000Z", operation: "stop" }],
};
const legacyAppleReceipt = (): AcknowledgableReceipt => {
  const value: AcknowledgableReceipt = { ...receipt, purpose: "apple-asc" };
  delete value.secretLeaseIssuance;
  return value;
};

describe("computer-use unverified receipt acknowledgement", () => {
    const acknowledge = (changes: Partial<Parameters<typeof acknowledgeUnverifiedReceipt>[0]> = {}) =>
      acknowledgeUnverifiedReceipt({
      receipt,
      machineId,
      targetThreadId,
      administratorThreadId: admin,
      administrators: [admin],
      evidencePath: ".turnless/work/example-task/bx_example1/documented-reconciliation.json",
      inventoryEvidencePath: ".turnless/work/example-task/bx_example1/reconciliation.json",
      receiptSha256,
      evidenceSha256: "b".repeat(64),
      inventoryEvidenceSha256: "c".repeat(64),
      evidence,
      inventoryEvidence,
      at: "2026-10-11T00:00:00.000Z",
      ...changes,
    });

  it("refuses when any secret lease was issued", () => {
    expect(() => acknowledge({ receipt: { ...receipt, secretLeaseIssuance: "issued" } })).toThrow(/secret lease/);
  });

  it("settles an uncertain issuance only after provider-copy absence and handle revocation are confirmed", () => {
    const uncertain: AcknowledgableReceipt = { ...receipt, machineId, purpose: "site-sign-in", jobId: "job-1",
      secretLeaseIssuance: "unknown", privateHandleRevocations: [{ outcome: "confirmed" }], operations: [...receipt.operations] };
    expect(absentInventorySettlementFor(uncertain)).toBeUndefined();
    expect(absentInventorySettlementFor({ ...uncertain, providerCopySettlement: "confirmed_absent" }))
      .toBe("complete_inventory_absent_secret_handles_revoked_provider_copies_absent");
    expect(absentInventorySettlementFor({ ...uncertain, providerCopySettlement: "confirmed_absent",
      privateHandleRevocations: [{ outcome: "unknown" }] })).toBeUndefined();
    const settled = reconcileAbsentInventoryReceipt({ receipt: { ...uncertain, providerCopySettlement: "confirmed_absent" },
      machineId, settlement: "complete_inventory_absent_secret_handles_revoked_provider_copies_absent",
      inventoryEvidenceSha256: "e".repeat(64), at: "2026-10-19T13:00:00.000Z" });
    expect(isComputerReceiptSettled(settled)).toBe(true);
  });

  it("accepts the approved ActAs snapshot for this legacy Apple receipt and records the not-issued basis", () => {
    const result = acknowledge({
      receipt: legacyAppleReceipt(),
      actAsClientsEvidencePath: actAsPath,
      actAsClientsEvidenceSha256: actAsSha,
      actAsClientsEvidence,
      noLeaseCustodyEvidence: custodyEvidence,
      noLeaseCustodyEvidenceRecordPath: ".fray/work/receipt-ack/custody-evidence.json",
      noLeaseCustodyEvidenceRecordSha256: "d".repeat(64),
    });
    expect(result.secretLeaseIssuance).toBe("not_requested");
    expect(result.operations.at(-1)).toEqual({
      kind: "acknowledged_unverified",
      by: admin,
      evidence: ".turnless/work/example-task/bx_example1/documented-reconciliation.json",
      evidenceSha256: "b".repeat(64),
      inventoryEvidence: ".turnless/work/example-task/bx_example1/reconciliation.json",
      inventoryEvidenceSha256: "c".repeat(64),
      actAsClientsEvidence: actAsPath,
      actAsClientsEvidenceSha256: actAsSha,
      actAsOwnerThread: "owner-thread-id",
      releaseLeaseAttestation: custodyEvidence.releaseAttestation,
      actAsOwnerLeaseAttestation: custodyEvidence.ownerAttestation,
      custodyEvidenceRecord: ".fray/work/receipt-ack/custody-evidence.json",
      custodyEvidenceRecordSha256: "d".repeat(64),
      jobCopyHistoryComplete: true,
      at: "2026-10-11T00:00:00.000Z",
    });
    expect(result.stopVerified).toBe(false);
    expect(result.terminalStopCompletion).toBe("unknown");
    expect(result.diskErasure).toBe("unknown");
    expect(result.finalBillingCutoff).toBe("unknown");
    expect(isComputerReceiptSettled(result)).toBe(true);
  });

  it("refuses legacy Apple receipts unless the approved exact snapshot and expected entries are present", () => {
    const apple = legacyAppleReceipt();
    expect(() => acknowledge({ receipt: apple })).toThrow(/secret lease/);
    expect(() => acknowledge({ receipt: apple, actAsClientsEvidencePath: actAsPath, actAsClientsEvidenceSha256: "e".repeat(64), actAsClientsEvidence, noLeaseCustodyEvidence: custodyEvidence })).toThrow(/secret lease/);
    expect(() => acknowledge({ receipt: apple, actAsClientsEvidencePath: actAsPath, actAsClientsEvidenceSha256: actAsSha, actAsClientsEvidence: { ...actAsClientsEvidence, appleInboxIdentityClients: [...actAsClientsEvidence.appleInboxIdentityClients, { name: `turnless-seat ${targetThreadId} codes-template` }] }, noLeaseCustodyEvidence: custodyEvidence })).toThrow(/secret lease/);
    expect(() => acknowledge({ receipt: { ...apple, secretLeaseIssuance: "issued" }, actAsClientsEvidencePath: actAsPath, actAsClientsEvidenceSha256: actAsSha, actAsClientsEvidence, noLeaseCustodyEvidence: custodyEvidence })).toThrow(/secret lease/);
  });

  it("binds custody evidence to the exact machine and target seat", () => {
    const apple = legacyAppleReceipt();
    expect(() => acknowledge({ receipt: apple, machineId: "bx_other", actAsClientsEvidencePath: actAsPath, actAsClientsEvidenceSha256: actAsSha, actAsClientsEvidence, noLeaseCustodyEvidence: custodyEvidence })).toThrow(/secret lease/);
    expect(() => acknowledge({ receipt: apple, targetThreadId: "another-thread", actAsClientsEvidencePath: actAsPath, actAsClientsEvidenceSha256: actAsSha, actAsClientsEvidence, noLeaseCustodyEvidence: custodyEvidence })).toThrow(/secret lease/);
  });

  it("fails closed without revoked-inclusive job-copy history and refuses a matching job copy", () => {
    const apple = legacyAppleReceipt();
    const args = { receipt: apple, actAsClientsEvidencePath: actAsPath, actAsClientsEvidenceSha256: actAsSha, actAsClientsEvidence, noLeaseCustodyEvidence: custodyEvidence, noLeaseCustodyEvidenceRecordPath: ".fray/work/receipt-ack/custody-evidence.json", noLeaseCustodyEvidenceRecordSha256: "d".repeat(64) };
    expect(() => acknowledge({ ...args, actAsClientsEvidence: { ...actAsClientsEvidence, turnlessJobClients: undefined } })).toThrow(/secret lease/);
    expect(() => acknowledge({ ...args, actAsClientsEvidence: { ...actAsClientsEvidence, revokedIncluded: undefined } })).toThrow(/secret lease/);
    expect(() => acknowledge({ ...args, actAsClientsEvidence: { ...actAsClientsEvidence, turnlessJobClients: [{ name: `turnless-job ${targetThreadId} job-1 connection` }] } })).toThrow(/secret lease/);
  });

  it("requires a hashed company-local custody evidence record for the legacy path", () => {
    expect(() => acknowledge({ receipt: legacyAppleReceipt(), actAsClientsEvidencePath: actAsPath, actAsClientsEvidenceSha256: actAsSha, actAsClientsEvidence, noLeaseCustodyEvidence: custodyEvidence })).toThrow(/custody evidence record/);
  });

  it("validates the external custody manifest shape before use", () => {
    expect(() => decodeNoLeaseCustodyEvidence({ ...custodyEvidence, templateIds: "template-one" })).toThrow(/template IDs/);
    expect(() => decodeNoLeaseCustodyEvidence({ ...custodyEvidence, evidenceSha256: "bad" })).toThrow(/invalid text/);
    expect(() => decodeNoLeaseCustodyEvidence({ ...custodyEvidence, jobCopyHistoryComplete: false })).toThrow(/complete job-copy history/);
    expect(decodeNoLeaseCustodyEvidence(custodyEvidence)).toEqual(custodyEvidence);
  });

  it("fails closed for older receipts with neither a purpose nor an issuance marker", () => {
    const unclassified = { ...receipt };
    delete unclassified.purpose;
    delete unclassified.secretLeaseIssuance;
    expect(() => acknowledge({ receipt: unclassified })).toThrow(/secret lease/);
  });

  it("refuses when no evidence path is supplied", () => {
    expect(() => acknowledge({ evidencePath: "" })).toThrow(/evidence path/);
  });

  it("records the administrator acknowledgement without changing unknown terminal states", () => {
    const result = acknowledge();
    expect(result.operations.at(-1)).toEqual({
      kind: "acknowledged_unverified",
      by: admin,
      evidence: ".turnless/work/example-task/bx_example1/documented-reconciliation.json",
      evidenceSha256: "b".repeat(64),
      inventoryEvidence: ".turnless/work/example-task/bx_example1/reconciliation.json",
      inventoryEvidenceSha256: "c".repeat(64),
      at: "2026-10-11T00:00:00.000Z",
    });
    expect(result.stopVerified).toBe(false);
    expect(result.terminalStopCompletion).toBe("unknown");
    expect(result.diskErasure).toBe("unknown");
    expect(result.finalBillingCutoff).toBe("unknown");
    expect(isComputerReceiptSettled(result)).toBe(true);
    expect(isComputerReceiptSettled(receipt)).toBe(false);
  });

  it("refuses an actor who is not an administrator or incomplete inventory evidence", () => {
    expect(() => acknowledge({ administrators: [] })).toThrow(/roster administrator/);
    expect(() => acknowledge({ inventoryEvidence: { ...inventoryEvidence, inventory: { machinePresent: false, pageInfo: {} } } })).toThrow(/complete inventory/);
    expect(() => acknowledge({ inventoryEvidence: { ...inventoryEvidence, originalReceiptSha256: "d".repeat(64) } })).toThrow(/complete inventory/);
  });

  it("requires the evidence to bind to the exact source receipt hash", () => {
    expect(() => acknowledge({ receiptSha256: "e".repeat(64) })).toThrow(/complete inventory/);
  });
});

describe("provider-backed absent inventory receipt reconciliation", () => {
  const secretReceipt: AcknowledgableReceipt = {
    status: "cleanup_failed",
    purpose: "site-sign-in",
    machineId: "bx_example2",
    stopVerified: false,
    removalConfirmed: true,
    secretLeaseIssuance: "issued",
    issuedPrivateHandleCount: 2,
    privateHandleRevocations: [
      { at: "2026-10-19T00:00:01.000Z", outcome: "confirmed" },
      { at: "2026-10-19T00:00:02.000Z", outcome: "confirmed" },
    ],
    terminalStopCompletion: "unknown",
    diskErasure: "unknown",
    finalBillingCutoff: "unknown",
    operations: [
      { at: "2026-10-19T00:00:00.000Z", operation: "secret_type" },
      { at: "2026-10-19T00:00:00.500Z", operation: "secret_submit" },
    ],
  };
  const evidenceSha256 = "e".repeat(64);

  it("selects secret settlement only when every private handle is confirmed revoked", () => {
    expect(absentInventorySettlementFor(secretReceipt)).toBe("complete_inventory_absent_secret_handles_revoked");
    expect(absentInventorySettlementFor(secretReceipt, 1)).toBeUndefined();
    expect(absentInventorySettlementFor({ ...secretReceipt, privateHandleRevocations: [{ outcome: "confirmed" }, { outcome: "unknown" }] })).toBeUndefined();
    expect(absentInventorySettlementFor({ ...secretReceipt, privateHandleRevocations: [] })).toBeUndefined();
    expect(absentInventorySettlementFor({ ...secretReceipt, secretLeaseIssuance: "unknown" })).toBeUndefined();
    expect(absentInventorySettlementFor({ ...secretReceipt, issuedPrivateHandleCount: 3 })).toBeUndefined();
    expect(missingSecretLeaseEvidence(secretReceipt)).toBeUndefined();
    expect(missingSecretLeaseEvidence({ ...secretReceipt, privateHandleRevocations: [{ outcome: "confirmed" }] }))
      .toBe("private_handle_revocation_unconfirmed");
    const countMissing = { ...secretReceipt };
    delete countMissing.issuedPrivateHandleCount;
    expect(missingSecretLeaseEvidence(countMissing))
      .toBe("issued_handle_count_unrecorded");
  });

  it("does not treat an unknown or contradictory no-lease record as clean", () => {
    expect(missingSecretLeaseEvidence({ ...secretReceipt, secretLeaseIssuance: "unknown", providerCopySettlement: "unknown" }))
      .toBe("provider_copy_absence_unconfirmed");
    expect(missingSecretLeaseEvidence({ ...secretReceipt, secretLeaseIssuance: "not_requested" }))
      .toBe("lease_issuance_record_inconsistent");
    const noLease: AcknowledgableReceipt = { ...receipt, operations: [{ at: "2026-10-19T00:00:00Z", operation: "stop" }] };
    expect(missingSecretLeaseEvidence(noLease)).toBeUndefined();
    const localFailureBeforeProviderCall: AcknowledgableReceipt = { ...noLease, operations: [{ at: "2026-10-19T00:00:00Z", operation: "secret_create" }] };
    expect(missingSecretLeaseEvidence(localFailureBeforeProviderCall)).toBeUndefined();
    expect(absentInventorySettlementFor(localFailureBeforeProviderCall)).toBe("complete_inventory_absent_no_secret");
  });

  it("records provider inventory evidence, keeps terminal facts unknown, and leaves secret history intact", () => {
    const result = reconcileAbsentInventoryReceipt({
      receipt: secretReceipt,
      machineId: secretReceipt.machineId!,
      settlement: "complete_inventory_absent_secret_handles_revoked",
      inventoryEvidenceSha256: evidenceSha256,
      at: "2026-10-19T00:01:00.000Z",
    });
    expect(result).toMatchObject({
      status: "cleanup_failed",
      machineId: secretReceipt.machineId,
      removalConfirmed: true,
      stopVerified: true,
      stopSettlement: "complete_inventory_absent_secret_handles_revoked",
      terminalStopCompletion: "unknown",
      diskErasure: "unknown",
      finalBillingCutoff: "unknown",
      privateHandleRevocations: secretReceipt.privateHandleRevocations,
      operations: [
        ...secretReceipt.operations,
        { kind: "provider_inventory_absent", machineId: secretReceipt.machineId, settlement: "complete_inventory_absent_secret_handles_revoked", inventoryEvidenceSha256: evidenceSha256 },
      ],
    });
    expect(isComputerReceiptSettled(result)).toBe(true);
  });

  it("rejects missing, failed, pending, mismatched or malformed provider evidence", () => {
    expect(() => reconcileAbsentInventoryReceipt({ receipt: secretReceipt, machineId: secretReceipt.machineId!, settlement: "complete_inventory_absent_secret_handles_revoked", inventoryEvidenceSha256: "bad", at: "2026-10-19T00:01:00.000Z" })).toThrow(/hash/);
    expect(() => reconcileAbsentInventoryReceipt({ receipt: secretReceipt, machineId: "bx_other", settlement: "complete_inventory_absent_secret_handles_revoked", inventoryEvidenceSha256: evidenceSha256, at: "2026-10-19T00:01:00.000Z" })).toThrow(/match/);
    expect(() => reconcileAbsentInventoryReceipt({ receipt: { ...secretReceipt, privateHandleRevocations: [{ outcome: "unknown" }] }, machineId: secretReceipt.machineId!, settlement: "complete_inventory_absent_secret_handles_revoked", inventoryEvidenceSha256: evidenceSha256, at: "2026-10-19T00:01:00.000Z" })).toThrow(/not supported by this receipt's evidence/);
    expect(() => reconcileAbsentInventoryReceipt({ receipt: { ...secretReceipt, terminalStopCompletion: "completed" }, machineId: secretReceipt.machineId!, settlement: "complete_inventory_absent_secret_handles_revoked", inventoryEvidenceSha256: evidenceSha256, at: "2026-10-19T00:01:00.000Z" })).toThrow(/cannot be rewritten/);
    expect(isComputerReceiptSettled({ ...secretReceipt, removalConfirmed: true })).toBe(false);
  });

  it("keeps the admin acknowledgement path closed for secret-bearing receipts", () => {
    expect(() => acknowledgeUnverifiedReceipt({
      receipt: secretReceipt,
      machineId,
      targetThreadId,
      administratorThreadId: admin,
      administrators: [admin],
      evidencePath: "evidence.json",
      inventoryEvidencePath: "inventory.json",
      receiptSha256,
      evidenceSha256,
      inventoryEvidenceSha256: "c".repeat(64),
      evidence,
      inventoryEvidence,
      at: "2026-10-19T00:01:00.000Z",
    })).toThrow(/secret lease/);
  });
});

describe("computer-use lease window", () => {
  const stopped = (extra: Partial<AcknowledgableReceipt> = {}): AcknowledgableReceipt => ({
    status: "cleanup_failed", machineId: "bx_example", stopVerified: true, removalConfirmed: true,
    terminalStopCompletion: "unknown", secretLeaseIssuance: "issued",
    startedAt: "2026-10-19T17:04:12.005Z", endedAt: "2026-10-19T17:05:31.950Z", deadlineAt: "2026-10-19T17:34:14.281Z",
    privateHandleRevocations: [{ outcome: "confirmed" }, { outcome: "unknown" }], operations: [], ...extra,
  });
  const ended = Date.parse("2026-10-19T17:05:31.950Z");

  it("settles a removed machine's unrecorded or unknown handles once every lease has expired", () => {
    expect(leaseWindowClosed(stopped(), ended + 960_001)).toBe(true);
    expect(missingSecretLeaseEvidence(stopped({ endedAt: "2000-01-01T00:00:00.000Z" }))).toBeUndefined();
    expect(isComputerReceiptSettled(stopped({ endedAt: "2000-01-01T00:00:00.000Z" }))).toBe(true);
  });

  it("stays open while a lease could still be live or the machine is not proven gone", () => {
    expect(leaseWindowClosed(stopped(), ended + 959_000)).toBe(false);
    expect(leaseWindowClosed(stopped({ removalConfirmed: false }), ended + 10_000_000)).toBe(false);
    expect(leaseWindowClosed(stopped({ stopVerified: false }), ended + 10_000_000)).toBe(false);
    expect(leaseWindowClosed(stopped({ secretLeaseIssuance: "not_requested" }), ended + 10_000_000)).toBe(false);
  });
});
