// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
// @effect-diagnostics globalDate:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { findLoopFreezes, startLoopFreezeProfiler, type LoopFreeze } from "./LoopFreezeProfiler.ts";

const frame = (functionName: string, url = "", lineNumber = 0) => ({ functionName, url, lineNumber });

describe("findLoopFreezes", () => {
  it("reports a busy run as one freeze with its stacks, and skips short runs", () => {
    const profile = {
      nodes: [
        { id: 1, callFrame: frame("(root)"), children: [2, 3] },
        { id: 2, callFrame: frame("(idle)") },
        { id: 3, callFrame: frame("deliver", "file:///app/TaskDelivery.ts", 9), children: [4] },
        { id: 4, callFrame: frame("readTree", "file:///app/historyTree.ts", 399) },
      ],
      startTime: 0,
      // idle, 3 s busy (4 samples: readTree x3, deliver x1), idle, 10 ms busy, idle
      samples: [2, 4, 4, 3, 4, 2, 4, 2],
      timeDeltas: [0, 1_000_000, 750_000, 750_000, 750_000, 750_000, 1_000_000, 10_000],
      endTime: 6_020_000,
    };
    expect(findLoopFreezes(profile, 2000)).toEqual([
      {
        durationMs: 3000,
        samples: 4,
        stacks: [
          "75% readTree historyTree.ts:400 < deliver TaskDelivery.ts:10",
          "25% deliver TaskDelivery.ts:10",
        ],
      },
    ]);
  });
});

function blockOnSqlite(db: NodeSqlite.DatabaseSync, ms: number) {
  const until = Date.now() + ms;
  while (Date.now() < until) db.prepare("SELECT count(*) FROM t a, t b").get();
}
function blockOnFileRewrite(file: string, ms: number) {
  const body = "x".repeat(4 * 1024 * 1024);
  const until = Date.now() + ms;
  while (Date.now() < until) {
    NodeFS.writeFileSync(file, body);
    NodeFS.readFileSync(file, "utf8");
  }
}
function blockOnSleep(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

describe("startLoopFreezeProfiler", () => {
  it("names the function that held the loop, whether in JS, SQLite, sync file I/O or asleep", async () => {
    const freezes: LoopFreeze[] = [];
    const stop = startLoopFreezeProfiler((f) => freezes.push(f), {
      minMs: 300,
      windowMs: 400,
      intervalUs: 1000,
    });
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-freeze-"));
    const db = new NodeSqlite.DatabaseSync(":memory:");
    db.exec("CREATE TABLE t(x); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<400) INSERT INTO t SELECT i FROM n;");
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    try {
      await pause(100);
      blockOnSqlite(db, 600);
      await pause(500);
      blockOnFileRewrite(NodePath.join(dir, "state.json"), 600);
      await pause(500);
      blockOnSleep(600);
      await pause(900);
    } finally {
      stop();
      db.close();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
    const named = (fn: string) => freezes.find((f) => f.stacks.some((s) => s.includes(fn)));
    for (const fn of ["blockOnSqlite", "blockOnFileRewrite", "blockOnSleep"]) {
      const freeze = named(fn);
      expect(freeze, `${fn} in ${JSON.stringify(freezes)}`).toBeDefined();
      expect(freeze!.durationMs).toBeGreaterThanOrEqual(300);
    }
  }, 15_000);
});
