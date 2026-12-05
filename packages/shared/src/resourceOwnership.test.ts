// @effect-diagnostics nodeBuiltinImport:off -- These host-adapter tests create isolated files and invoke the pinned compiler on Boat.
import { describe, it, expect } from "vite-plus/test";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { setTimeout as delay } from "node:timers/promises";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import {
  admitHostResource,
  withHostResourceTransaction,
  HostResourceOwnershipError,
  type HostResourceClaim,
  type HostResourceTransaction,
} from "./hostResourceOwnership.ts";
import {
  decideResourceOwnership,
  type HostResourceKind,
  type HostResourceOperation,
} from "./resourceOwnership.ts";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const resources: HostResourceKind[] = ["runtime-state", "control-socket", "listening-port"];
const operations: HostResourceOperation[] = ["acquire", "update", "remove", "transfer"];
const actions = ["create", "retain", "renew", "update", "remove", "transfer", "refuse", "adopt"];
const actor = {
  bundleId: "sh.turnless.desktop",
  dataRoot: "/qa/Turnless Candidate",
  generation: "current",
};
const recipient = {
  bundleId: "sh.turnless.desktop.dev",
  dataRoot: "/qa/Turnless Dev",
  generation: "next",
};

describe("native Mac resource laws", () => {
  it("compiler-checks the laws and rejects takeover/cleanup/adoption mutations", () => {
    execFileSync("python3", [path.join(repo, "turnless/laws/mac-ownership/check.py")], {
      stdio: "pipe",
      timeout: 600_000,
    });
  }, 600_000);
  it("drives every native row through the production policy and common IO admission gate", () => {
    const lines = fs
      .readFileSync(path.join(repo, "turnless/laws/mac-ownership/table.csv"), "utf8")
      .trim()
      .split("\n")
      .slice(1);
    expect(lines).toHaveLength(1280);
    for (const line of lines) {
      const [r, o, op, m, a, e, l, result] = line.split(",").map(Number) as [
        number,
        number,
        number,
        number,
        number,
        number,
        number,
        number,
      ];
      const resource = resources[r]!,
        operation = operations[op]!;
      const owner = o === 3 ? { ...actor, generation: "previous" } : o === 4 ? recipient : actor;
      const current =
        o === 0
          ? { kind: "free" as const }
          : o === 1
            ? { kind: "unknown" as const }
            : { kind: "owned" as const, owner };
      const decision = decideResourceOwnership({
        resource,
        operation,
        actor,
        current,
        resourceMatches: !!m,
        ownerRunning: !!a,
        ...(e ? { handoff: { expectedOwner: owner, recipient } } : {}),
        ...(l
          ? {
              legacyTransfer: {
                expectedInstall: actor,
                previousOwnerRunning: !!a,
                resourceMatches: !!m,
              },
            }
          : {}),
      });
      expect(decision.allowed ? decision.action : "refuse", line).toBe(actions[result]);
      const record: HostResourceClaim | null =
        o < 2 ? null : { version: 1, resource, owner, pid: 1, fingerprint: "owned-target" };
      const observed = o === 0 ? null : m ? "owned-target" : "changed-target";
      const before = JSON.stringify(record);
      const transaction: HostResourceTransaction = {
        current: record,
        legacy: l
          ? {
              version: 1,
              id: "installer-once",
              resource,
              owner: actor,
              previousPids: [1],
              expiresAt: Effect.runSync(Clock.currentTimeMillis) + 60_000,
              fingerprint: "owned-target",
            }
          : null,
        write: () => {
          throw Error("Admission cannot mutate the resource");
        },
        remove: () => {
          throw Error("Admission cannot remove the resource");
        },
        audit: () => {},
        consumeLegacy: () => {},
        stageLegacy: () => {},
      };
      let actual = "refuse";
      try {
        actual = admitHostResource({
          resource,
          operation,
          actor,
          transaction,
          observedFingerprint: observed,
          ownerRunning: !!a,
          processIsAlive: () => !!a,
          ...(e ? { recipient } : {}),
        }).action;
      } catch (error) {
        expect(error).toBeInstanceOf(HostResourceOwnershipError);
      }
      expect(actual, line).toBe(actions[result]);
      expect(JSON.stringify(record), line).toBe(before);
    }
  });
  it("serializes concurrent writers and releases the transaction on failure", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "resource-ledger-"));
    const options = { directory, resource: "listening-port" as const, key: "listening-port:443" };
    let enter!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let leave!: () => void;
    const allowedToLeave = new Promise<void>((resolve) => {
      leave = resolve;
    });
    const order: string[] = [];
    try {
      const first = withHostResourceTransaction(options, async (tx) => {
        order.push("first");
        enter();
        await allowedToLeave;
        tx.write({
          version: 1,
          resource: "listening-port",
          owner: actor,
          pid: process.pid,
          fingerprint: "route",
        });
      });
      await firstEntered;
      const second = withHostResourceTransaction(options, async (tx) => {
        order.push("second");
        expect(tx.current?.owner).toEqual(actor);
      });
      await delay(75);
      expect(order).toEqual(["first"]);
      leave();
      await Promise.all([first, second]);
      await expect(
        withHostResourceTransaction(options, async (tx) => {
          tx.remove();
          throw Error("injected failure");
        }),
      ).rejects.toThrow("injected failure");
      await withHostResourceTransaction(options, async (tx) => {
        expect(tx.current?.fingerprint).toBe("route");
      });
    } finally {
      leave?.();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
