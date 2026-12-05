// @effect-diagnostics nodeBuiltinImport:off - Exercise host receipt files with isolated temporary roots.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { ThreadId } from "@t3tools/contracts";
import { ProjectBoardService } from "../../ProjectBoardService.ts";
import { computerUseReceiptPointerPath, reconcileComputerUseReceipt, registerComputerUseSecretProvider } from "./computerUse.ts";
import { isComputerReceiptSettled } from "./computerUseReceiptAcknowledgement.ts";

const host = vi.hoisted(() => ({ observe: vi.fn() }));
vi.mock("../../../coordination/BoatAvailability.ts", () => ({
  boatAvailability: async () => ({ available: true, binary: "/approved/boat", home: "/approved/boat-home" }),
}));
vi.mock("../../../coordination/RemoteRun.ts", () => ({
  startEphemeralComputerMachine: vi.fn(),
  stopEphemeralComputerMachineById: vi.fn(),
  observeEphemeralComputerMachineById: (...args: unknown[]) => host.observe(...args),
}));

const targetThreadId = "a1b2c3d4-e5f6-4789-8abc-1234567890ab" as ThreadId;
const adminThreadId = "b1c2d3e4-f5a6-4789-8abc-1234567890ab" as ThreadId;
const machineId = "bx_stale123";
const temporaryRoots: string[] = [];
const board = { admins: () => Effect.succeed({ administrators: [adminThreadId] }) } as unknown as ProjectBoardService["Service"];
const scope = { projectId: "project" as never, invokingThreadId: adminThreadId, threads: [] };

function setupReceipt(changes: Record<string, unknown> = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-reconcile-")));
  temporaryRoots.push(root);
  process.env.TURNLESS_EXPERIMENT_ROOT = root;
  const pointer = computerUseReceiptPointerPath(root, targetThreadId);
  const seat = path.dirname(pointer);
  const machineDirectory = path.join(seat, "machines", machineId);
  fs.mkdirSync(path.join(machineDirectory, "screenshots"), { recursive: true });
  const receiptPath = path.join(machineDirectory, "session.json");
  const receipt = {
    version: 3,
    threadId: targetThreadId,
    jobId: "job-synthetic",
    machineId,
    startRequest: { type: "small", ttlSeconds: 1800, noEnv: true, noSnapshots: true },
    purpose: "public",
    status: "cleanup_failed",
    startedAt: "2026-10-19T10:00:00.000Z",
    deadlineAt: "2026-10-19T10:30:00.000Z",
    stopVerified: false,
    stopRequested: true,
    terminalStopCompletion: "unknown",
    diskErasure: "unknown",
    finalBillingCutoff: "unknown",
    secretLeaseIssuance: "not_requested",
    actionCount: 0,
    screenshots: [],
    operations: [{ at: "2026-10-19T10:01:00.000Z", operation: "stop" }],
    failures: [],
    ...changes,
  };
  fs.writeFileSync(receiptPath, JSON.stringify(receipt));
  fs.writeFileSync(pointer, JSON.stringify({ jobId: receipt.jobId, machineId }));
  return { root, pointer, receiptPath, receipt };
}

afterEach(() => {
  host.observe.mockReset();
  registerComputerUseSecretProvider(undefined);
  delete process.env.TURNLESS_EXPERIMENT_ROOT;
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("computer-use stale receipt reconciliation", () => {
  it("settles only after the authenticated Boat inventory confirms absence and lease evidence is clean", async () => {
    const { receiptPath } = setupReceipt();
    host.observe.mockImplementation(async (_id: string, options: Record<string, unknown>) => {
      expect(options).toMatchObject({
        boat: "/approved/boat",
        environment: { HOME: "/approved/boat-home" },
      });
      return { machineId, state: "absent", evidenceSha256: "a".repeat(64) };
    });
    const result = await Effect.runPromise(reconcileComputerUseReceipt(scope, { targetThreadId, machineId }).pipe(
      Effect.provideService(ProjectBoardService, board),
    ));
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    expect(result).toMatchObject({ reconciled: true, machineId, stopVerified: true, stopSettlement: "complete_inventory_absent_no_secret" });
    expect(isComputerReceiptSettled(receipt)).toBe(true);
    expect(JSON.stringify(result)).not.toContain("synthetic secret");
  });

  it("keeps an absent-machine receipt failed and names missing provider-copy evidence", async () => {
    const { receiptPath } = setupReceipt({
      purpose: "site-sign-in",
      startedAt: "2099-10-19T10:00:00.000Z",
      deadlineAt: "2099-10-19T10:30:00.000Z",
      secretLeaseIssuance: "unknown",
      operations: [
        { at: "2026-10-19T10:01:00.000Z", operation: "secret_create" },
        { at: "2026-10-19T10:02:00.000Z", operation: "stop" },
      ],
    });
    host.observe.mockImplementation(async (_id: string, options: Record<string, unknown>) => {
      expect(options).toHaveProperty("boat", "/approved/boat");
      return { machineId, state: "absent", evidenceSha256: "b".repeat(64) };
    });
    const result = await Effect.runPromise(reconcileComputerUseReceipt(scope, { targetThreadId, machineId }).pipe(
      Effect.provideService(ProjectBoardService, board),
    ));
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    expect(result).toMatchObject({ reconciled: false, machineId, stopVerified: true, missingEvidence: "provider_copy_absence_unconfirmed" });
    expect(receipt).toMatchObject({ status: "cleanup_failed", stopVerified: true, stopError: "provider_copy_absence_unconfirmed" });
    expect(isComputerReceiptSettled(receipt)).toBe(false);
  });

  it("repairs counts only for a durable-ledger receipt after copies and handles reconcile", async () => {
    const { receiptPath } = setupReceipt({
      purpose: "site-sign-in", siteId: "synthetic-site", privateHandleAccounting: "durable_v1", secretLeaseIssuance: "unknown",
      operations: [
        { at: "2026-10-19T10:01:00.000Z", operation: "secret_create" },
        { at: "2026-10-19T10:02:00.000Z", operation: "stop" },
      ],
    });
    registerComputerUseSecretProvider({
      reconcileJobCopies: async () => true,
      reconcileJobLeases: async () => ({ issuedCount: 2, revokedCount: 2, pendingCount: 0, copiesAbsent: true }),
    } as never);
    host.observe.mockResolvedValue({ machineId, state: "absent", evidenceSha256: "c".repeat(64) });
    const result = await Effect.runPromise(reconcileComputerUseReceipt(scope, { targetThreadId, machineId }).pipe(
      Effect.provideService(ProjectBoardService, board),
    ));
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    expect(result).toMatchObject({ reconciled: true, stopVerified: true, stopSettlement: "complete_inventory_absent_secret_handles_revoked" });
    expect(receipt).toMatchObject({ secretLeaseIssuance: "issued", issuedPrivateHandleCount: 2, providerCopySettlement: "confirmed_absent" });
    expect(receipt.privateHandleRevocations).toHaveLength(2);
    expect(receipt.privateHandleRevocations.every((entry: { outcome: string }) => entry.outcome === "confirmed")).toBe(true);
  });
});
