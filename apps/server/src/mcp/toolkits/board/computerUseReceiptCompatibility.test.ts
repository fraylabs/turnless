// @effect-diagnostics nodeBuiltinImport:off - Isolated temporary filesystem fixtures verify receipt compatibility paths.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { ThreadId } from "@t3tools/contracts";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import { computerUseReceiptPointerPath, parseComputerUseReceipt } from "./computerUse.ts";
import { isComputerReceiptSettled, reconcileAbsentInventoryReceipt } from "./computerUseReceiptAcknowledgement.ts";

const threadId = "receipt-compatibility-seat" as ThreadId;
const settledReceipt = (purpose: string, extra: Record<string, unknown> = {}) => ({
  version: 3,
  threadId,
  jobId: "job-1",
  machineId: "bx_1234abcd",
  startRequest: { type: "small", ttlSeconds: 1800, noEnv: true, noSnapshots: true },
  purpose,
  status: "stopped",
  startedAt: "2026-10-18T00:00:00.000Z",
  deadlineAt: "2026-10-18T00:30:00.000Z",
  endedAt: "2026-10-18T00:01:00.000Z",
  stopSettlement: "complete_inventory_absent_no_secret",
  stopVerified: false,
  terminalStopCompletion: "unknown",
  diskErasure: "unknown",
  finalBillingCutoff: "unknown",
  actionCount: 1,
  screenshots: [],
  operations: [{ at: "2026-10-18T00:00:00.000Z", operation: "start" }, { at: "2026-10-18T00:01:00.000Z", operation: "stop" }],
  failures: [],
  ...extra,
});

it("reads the existing seat pointer under the configured computer-use data root", () => {
  const dataRoot = "/tmp/turnless-candidate";
  const seatHash = createHash("sha256").update(threadId).digest("hex");
  expect(computerUseReceiptPointerPath(dataRoot, threadId)).toBe(join(dataRoot, "computer-use", seatHash, "current.json"));
});

it("finds a legacy pointer beside a nested t3/userdata root without creating a shadow pointer", () => {
  const root = mkdtempSync(join(tmpdir(), "turnless-receipt-root-"));
  try {
    const configuredRoot = join(root, "t3", "userdata");
    const oldPointer = join(root, "computer-use", createHash("sha256").update(threadId).digest("hex"), "current.json");
    mkdirSync(join(root, "computer-use", createHash("sha256").update(threadId).digest("hex")), { recursive: true });
    writeFileSync(oldPointer, "{}");
    expect(computerUseReceiptPointerPath(configuredRoot, threadId)).toBe(oldPointer);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("accepts a settled receipt from the retired site-sign-in purpose", () => {
  const receipt = parseComputerUseReceipt(JSON.stringify(settledReceipt("site-sign-in", { siteId: "legacy-site" })), threadId);
  expect(receipt).toMatchObject({ purpose: "site-sign-in", siteId: "legacy-site", status: "stopped" });
});

it("keeps a retired site-sign-in secret receipt readable until provider-backed stop reconciliation", () => {
  const receipt = {
    ...settledReceipt("site-sign-in", { siteId: "legacy-site" }),
    status: "cleanup_failed",
    stopVerified: false,
    stopSettlement: undefined,
    removalConfirmed: true,
    secretLeaseIssuance: "issued",
    issuedPrivateHandleCount: 2,
    privateHandleRevocations: [
      { at: "2026-10-18T00:00:01.000Z", outcome: "confirmed" },
      { at: "2026-10-18T00:00:02.000Z", outcome: "confirmed" },
    ],
    operations: [
      { at: "2026-10-18T00:00:00.000Z", operation: "secret_type" },
      { at: "2026-10-18T00:00:00.500Z", operation: "secret_submit" },
    ],
  };
  const parsed = parseComputerUseReceipt(JSON.stringify(receipt), threadId);
  expect(parsed?.purpose).toBe("site-sign-in");
  expect(isComputerReceiptSettled(parsed!)).toBe(false);
  const reconciled = reconcileAbsentInventoryReceipt({
    receipt: parsed!,
    machineId: "bx_1234abcd",
    settlement: "complete_inventory_absent_secret_handles_revoked",
    inventoryEvidenceSha256: "a".repeat(64),
    at: "2026-10-19T00:00:00.000Z",
  });
  expect(isComputerReceiptSettled(reconciled)).toBe(true);
  expect(reconciled.terminalStopCompletion).toBe("unknown");
  expect(reconciled.diskErasure).toBe("unknown");
  expect(reconciled.finalBillingCutoff).toBe("unknown");
});

it("accepts a settled receipt from a still-supported purpose with old failure metadata", () => {
  const receipt = parseComputerUseReceipt(JSON.stringify(settledReceipt("stripe-dashboard", {
    failures: [{ at: "2026-10-18T00:00:30.000Z", operation: "start", detail: "preflight unavailable" }],
  })), threadId);
  expect(receipt).toMatchObject({ purpose: "stripe-dashboard", status: "stopped", failures: [{ operation: "start" }] });
});

it("accepts older upload entries in stopped receipt history", () => {
  const receipt = parseComputerUseReceipt(JSON.stringify(settledReceipt("public", {
    operations: [{ at: "2026-10-18T00:00:00.000Z", operation: "upload" }],
  })), threadId);
  expect(receipt?.operations).toEqual([{ at: "2026-10-18T00:00:00.000Z", operation: "upload" }]);
});

it("does not accept an unknown purpose while a receipt may still need reconciliation", () => {
  const receipt = parseComputerUseReceipt(JSON.stringify({
    ...settledReceipt("retired-purpose"),
    status: "cleanup_failed",
    stopSettlement: undefined,
  }), threadId);
  expect(receipt).toBeUndefined();
});
