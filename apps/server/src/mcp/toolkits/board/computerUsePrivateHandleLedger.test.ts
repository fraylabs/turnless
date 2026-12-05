// @effect-diagnostics nodeBuiltinImport:off - Exercise the host-only encrypted ledger on temporary files.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, expect, it } from "vite-plus/test";
import { ComputerUsePrivateHandleLedger } from "./computerUsePrivateHandleLedger.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const makeLedger = () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "turnless-private-handle-ledger-"))); roots.push(root);
  return { root, ledger: new ComputerUsePrivateHandleLedger(path.join(root, "private-handles.enc")) };
};

it("a completed issuance survives a crash before receipt persistence and duplicate replay does not count twice", () => {
  const first = makeLedger();
  first.ledger.reserve({ issuanceId: "issuance_01234567890123456789", threadId: "thread-a", jobId: "job_01234567890123456789",
    machineId: "bx_abcd1234", flow: "site-sign-in", kind: "code", issuedAt: "2026-10-20T00:00:00.000Z" });
  first.ledger.complete("issuance_01234567890123456789", "provider-handle-never-for-receipt", "123e4567-e89b-12d3-a456-426614174000");
  // Simulate the process dying before it can update session.json.
  const afterRestart = new ComputerUsePrivateHandleLedger(path.join(first.root, "private-handles.enc"));
  const replay = afterRestart.reserve({ issuanceId: "issuance_01234567890123456789", threadId: "thread-a", jobId: "job_01234567890123456789",
    machineId: "bx_abcd1234", flow: "site-sign-in", kind: "code", issuedAt: "2026-10-20T00:00:00.000Z" });
  expect(replay.created).toBe(false);
  expect(afterRestart.summary("thread-a", "job_01234567890123456789")).toMatchObject({ issuedCount: 1, revokedCount: 0, pendingCount: 0 });
  const ciphertext = fs.readFileSync(path.join(first.root, "private-handles.enc"), "utf8");
  expect(ciphertext).not.toContain("provider-handle-never-for-receipt");
});

it("job reconciliation updates each record once and keeps unissued reservations out of issued counts", () => {
  const { ledger } = makeLedger();
  ledger.reserve({ issuanceId: "issuance_01234567890123456789", threadId: "thread-a", jobId: "job_01234567890123456789",
    machineId: "bx_abcd1234", flow: "site-sign-in", kind: "code", issuedAt: "2026-10-20T00:00:00.000Z" });
  ledger.complete("issuance_01234567890123456789", "provider-handle-one");
  ledger.reserve({ issuanceId: "issuance_98765432109876543210", threadId: "thread-a", jobId: "job_01234567890123456789",
    machineId: "bx_abcd1234", flow: "site-sign-in", kind: "identifier", issuedAt: "2026-10-20T00:00:01.000Z" });
  ledger.markJobRevoked("thread-a", "job_01234567890123456789");
  ledger.markJobRevoked("thread-a", "job_01234567890123456789");
  expect(ledger.summary("thread-a", "job_01234567890123456789")).toMatchObject({ issuedCount: 1, revokedCount: 1, pendingCount: 0 });
});

it("keeps a crash-interrupted issuance pending until its job copies are confirmed absent", () => {
  const first = makeLedger();
  first.ledger.reserve({ issuanceId: "issuance_pending_0123456789", threadId: "thread-a", jobId: "job_01234567890123456789",
    machineId: "bx_abcd1234", flow: "site-sign-in", kind: "code", issuedAt: "2026-10-20T00:00:00.000Z" });
  const afterRestart = new ComputerUsePrivateHandleLedger(path.join(first.root, "private-handles.enc"));
  expect(afterRestart.summary("thread-a", "job_01234567890123456789")).toMatchObject({ issuedCount: 0, revokedCount: 0, pendingCount: 1 });
  // The provider reconciles the copy by the durable job label before closing this no-handle reservation.
  afterRestart.markJobRevoked("thread-a", "job_01234567890123456789");
  expect(afterRestart.summary("thread-a", "job_01234567890123456789")).toMatchObject({ issuedCount: 0, revokedCount: 0, pendingCount: 0 });
});
