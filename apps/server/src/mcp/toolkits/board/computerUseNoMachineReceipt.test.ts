// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Synthetic receipts in private temporary roots; no machine starts.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { afterEach, describe, vi } from "vite-plus/test";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { computerUse, computerUseReceiptPointerPath } from "./computerUse.ts";
import {
  computerStartRefusedBeforeCreate,
  computerUseSafeGuardDetail,
} from "./computerUseErrors.ts";
import type { McpInvocationScope } from "../../McpInvocationContext.ts";

const host = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("../../../coordination/BoatAvailability.ts", () => ({
  boatAvailability: async () => ({ available: true }),
}));
vi.mock("../../../coordination/RemoteRun.ts", () => ({
  startEphemeralComputerMachine: (...args: unknown[]) => host.start(...args),
  stopEphemeralComputerMachineById: vi.fn(() => {
    throw Error("Unexpected real-machine stop path");
  }),
  observeEphemeralComputerMachineById: vi.fn(() => {
    throw Error("Unexpected provider observation");
  }),
}));

const roots: string[] = [];
afterEach(() => {
  host.start.mockReset();
  delete process.env.TURNLESS_EXPERIMENT_ROOT;
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

/** A seat whose last computer_start wrote its receipt but never learned the machine ID. */
function seatWithNoMachineId(startedAt: string, changes: Record<string, unknown> = {}) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "computer-no-machine-"));
  roots.push(root);
  process.env.TURNLESS_EXPERIMENT_ROOT = root;
  const invocation: McpInvocationScope = {
    environmentId: EnvironmentId.make("synthetic-environment"),
    threadId: ThreadId.make(`synthetic-seat-${roots.length}`),
    providerInstanceId: ProviderInstanceId.make("fixture"),
    providerSessionId: "fixture-session",
    capabilities: new Set<"preview">(),
    issuedAt: 0,
  };
  const pointer = computerUseReceiptPointerPath(root, invocation.threadId);
  NodeFS.mkdirSync(NodePath.dirname(pointer), { recursive: true });
  NodeFS.writeFileSync(
    pointer,
    // @effect-diagnostics-next-line preferSchemaOverJson:off
    JSON.stringify({
      version: 3,
      threadId: invocation.threadId,
      jobId: "job-synthetic",
      startRequest: { type: "small", ttlSeconds: 1800, noEnv: true, noSnapshots: true },
      purpose: "public",
      status: "starting",
      startedAt,
      deadlineAt: new Date(Date.parse(startedAt) + 1_800_000).toISOString(),
      secretLeaseIssuance: "not_requested",
      privateHandleAccounting: "durable_v1",
      actionCount: 0,
      screenshots: [],
      operations: [{ at: startedAt, operation: "start" }],
      failures: [],
      ...changes,
    }),
  );
  return invocation;
}

const failureDetail = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.flip(effect).pipe(Effect.map((error) => (error as { detail?: string }).detail ?? ""));
const notCreated = (message: string) =>
  Object.assign(new Error(message), { name: "ComputerMachineNotCreatedError" });
const receiptAt = (invocation: McpInvocationScope) =>
  // @effect-diagnostics-next-line preferSchemaOverJson:off
  JSON.parse(
    NodeFS.readFileSync(
      computerUseReceiptPointerPath(process.env.TURNLESS_EXPERIMENT_ROOT!, invocation.threadId),
      "utf8",
    ),
  ) as {
    status: string;
    stopSettlement?: string;
    failures: Array<{ operation: string; detail: string }>;
  };
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

// it.live: the TTL check reads the real clock, which it.effect would replace with a TestClock at 0.
describe("a computer start that never recorded its machine ID", () => {
  it.live(
    "settles on computer_stop once Boat's TTL has passed, and computer_start then goes ahead",
    () => {
      const invocation = seatWithNoMachineId(minutesAgo(45));
      return Effect.gen(function* () {
        const stopped = yield* computerUse.stop(invocation);
        expect(stopped).toMatchObject({
          stopped: true,
          stopSettlement: "boat_ttl_elapsed_no_machine",
        });

        host.start.mockRejectedValue(new Error("synthetic Boat refused the new machine"));
        expect(yield* failureDetail(computerUse.start(invocation, {}))).toMatch(
          /^Boat did not confirm a new computer machine; Boat ends any machine it made by /,
        );
        expect(host.start).toHaveBeenCalledTimes(1);
      });
    },
  );

  it.live("refuses before Boat's TTL has passed and says when it clears", () => {
    const startedAt = minutesAgo(1);
    const invocation = seatWithNoMachineId(startedAt);
    const clearsAt = new Date(Date.parse(startedAt) + 2_520_000).toISOString();
    return Effect.gen(function* () {
      expect(yield* failureDetail(computerUse.stop(invocation))).toContain(`by ${clearsAt}`);
      expect(yield* failureDetail(computerUse.start(invocation, {}))).toContain("pending receipt");
      expect(host.start).not.toHaveBeenCalled();
    });
  });

  it.live(
    "keeps refusing past the TTL when its private-input record says a handle was issued",
    () => {
      const invocation = seatWithNoMachineId(minutesAgo(45), { issuedPrivateHandleCount: 1 });
      return Effect.gen(function* () {
        expect(yield* failureDetail(computerUse.stop(invocation))).toContain("inconsistent");
        expect(yield* failureDetail(computerUse.start(invocation, {}))).toContain(
          "pending receipt",
        );
      });
    },
  );

  it.live(
    "a start Boat refused before creating anything settles at once, with its reason, and the next start goes ahead",
    () => {
      const invocation = seatWithNoMachineId(minutesAgo(45), {
        status: "stopped",
        stopSettlement: "boat_ttl_elapsed_no_machine",
      });
      return Effect.gen(function* () {
        host.start.mockRejectedValueOnce(
          notCreated("boat refused a new machine: synthetic; no computer-use machine was created"),
        );
        expect(yield* failureDetail(computerUse.start(invocation, {}))).toBe(
          computerStartRefusedBeforeCreate,
        );
        expect(receiptAt(invocation)).toMatchObject({
          status: "stopped",
          stopSettlement: "boat_refused_before_create",
          failures: [
            {
              operation: "start",
              detail: "boat refused a new machine: synthetic; no computer-use machine was created",
            },
          ],
        });

        host.start.mockRejectedValueOnce(new Error("synthetic second refusal"));
        expect(yield* failureDetail(computerUse.start(invocation, {}))).toMatch(
          /^Boat did not confirm a new computer machine;/,
        );
        expect(host.start).toHaveBeenCalledTimes(2);
      });
    },
  );

  it.live(
    "a start that may have reached boat new records its reason and stays pending for the TTL",
    () => {
      const invocation = seatWithNoMachineId(minutesAgo(45), {
        status: "stopped",
        stopSettlement: "boat_ttl_elapsed_no_machine",
      });
      return Effect.gen(function* () {
        host.start.mockRejectedValueOnce(new Error("synthetic boat new timed out"));
        yield* failureDetail(computerUse.start(invocation, {}));
        expect(receiptAt(invocation)).toMatchObject({
          status: "starting",
          failures: [{ operation: "start", detail: "synthetic boat new timed out" }],
        });
      });
    },
  );

  it.live("callers see each start and stop refusal text, not the generic failure", () => {
    const startedAt = minutesAgo(1);
    const invocation = seatWithNoMachineId(startedAt);
    return Effect.gen(function* () {
      const ttlRefusal = yield* failureDetail(computerUse.stop(invocation));
      host.start.mockRejectedValueOnce(new Error("synthetic boat new timed out"));
      const second = seatWithNoMachineId(minutesAgo(45), { status: "stopped" });
      const unconfirmed = yield* failureDetail(computerUse.start(second, {}));
      const third = seatWithNoMachineId(minutesAgo(45), { status: "stopped" });
      host.start.mockRejectedValueOnce(
        notCreated("boat limits failed (spawn ENOENT); no computer-use machine was created"),
      );
      const unreadable = yield* failureDetail(computerUse.start(third, {}));
      for (const detail of [ttlRefusal, unconfirmed, unreadable, computerStartRefusedBeforeCreate])
        expect(computerUseSafeGuardDetail(detail)).toBe(detail);
      expect(unreadable).toContain("could not be read");
      expect(
        computerUseSafeGuardDetail(
          "boat limits failed (spawn ENOENT); no computer-use machine was created",
        ),
      ).toBeUndefined();
    });
  });
});
