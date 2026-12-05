// @effect-diagnostics globalDate:off
import { expect, it } from "vite-plus/test";
import { computerUseReceiptIsReadable } from "./computerUse.ts";

it("reads the stopped v3 site receipt that includes its legacy siteId field", () => {
  const threadId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const receipt = {
    version: 3,
    threadId,
    jobId: "4c90e59d-3af0-4719-849b-f855c4656a48",
    machineId: "bx_example1",
    siteId: "example",
    status: "stopped",
    startedAt: "2026-10-17T00:00:00.000Z",
    deadlineAt: "2026-10-17T00:30:00.000Z",
    endedAt: "2026-10-17T00:05:00.000Z",
    actionCount: 2,
    screenshots: [],
    operations: [{ at: "2026-10-17T00:00:00.000Z", operation: "start" }],
    failures: [],
  };
  expect(computerUseReceiptIsReadable(JSON.stringify(receipt), threadId as never)).toBe(true);
});
