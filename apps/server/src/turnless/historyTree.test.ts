// @effect-diagnostics preferSchemaOverJson:off - test fixtures write and read raw JSON rows and files.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as TestClock from "effect/testing/TestClock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Layer from "effect/Layer";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import { TextGenerationError } from "@t3tools/contracts";
import { TextGeneration, TextGenerationAccountRefusal } from "../textGeneration/TextGeneration.ts";
import { historyTreeNewestDays } from "./historyTreeSeats.ts";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { stripScaffolding } from "../coordination/Scaffold.ts";
import {
  activityItem,
  buildLine,
  closeAnswered,
  coveredHistory,
  creditsHuman,
  compactThread,
  compactHistorySeat,
  historyTreeResume,
  historyTreeCommand,
  historyRoundDelay,
  HistoryTreeCompactorLive,
  KINDS,
  fullIds,
  dueNodes,
  emptyTree,
  fit,
  messageKind,
  missingIdNote,
  NODE_BYTES,
  SEEN_HIGH,
  PAGE_CHARS,
  pages,
  readTree,
  renderView,
  runHistorySeatRound,
  roots,
  slot,
  span,
  historyTreeSeats,
  makeAccountHolds,
  ACCOUNT_HOLD_MS,
  type HistoryTree,
} from "./historyTree.ts";

const testSeats = [
  "f0000007-0000-8000-b000-000000000007",
  "f0000005-0000-8000-b000-000000000005",
  "f0000003-0000-8000-b000-000000000003",
  "f0000008-0000-4000-8000-000000000008",
];
const enableSeats = (root: string) =>
  fs.writeFileSync(path.join(root, "history-tree-seats.json"), JSON.stringify(testSeats));

const treeOf = (count: number, line: (index: number) => string): HistoryTree => {
  const tree = emptyTree();
  for (let i = 0; i < count; i++) {
    tree.leaves.push({ src: `m:${i}`, at: `2026-10-${String(10 + (i % 9)).padStart(2, "0")}T00:00:00Z`, kind: "agent" });
    tree.lines.set(slot(0, i), line(i));
  }
  return tree;
};

const coverage = (lines: string[]) => {
  let next = 0;
  for (const line of lines) {
    const [id, n] = line.split("|")[0]!.split("+").map(Number);
    expect(id).toBe(next);
    next += n!;
  }
  return next;
};

const writeOversizedSeen = (root: string) => {
  const dir = path.join(root, "history-tree");
  fs.mkdirSync(dir, { recursive: true });
  const leaves = Array.from({ length: 400 }, (_, i) => ({ src: `m:${i}`, at: "2026-11-01T00:00:00Z", kind: "agent" }));
  const parts = leaves.map((_, i) => [0, i]);
  fs.writeFileSync(path.join(dir, "seat.v2.json"), JSON.stringify({ version: 2, leaves, view: { parts, batch: true }, seen: { parts, batch: true } }));
  fs.writeFileSync(path.join(dir, "seat.v3.lines.jsonl"), leaves.map((_, i) => JSON.stringify({ l: 0, i, text: `agent: ${i} ${"é".repeat(150)}` })).join("\n") + "\n");
};

it.effect("bounds oversized seen context while building missing parents", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-seen-bound-"));
    try {
      yield* sql`CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, role TEXT, text TEXT, created_at TEXT, is_streaming INTEGER)`;
      yield* sql`CREATE TABLE projection_thread_activities (activity_id TEXT, thread_id TEXT, kind TEXT, payload_json TEXT, created_at TEXT)`;
      writeOversizedSeen(root);
      const chats: string[] = [];
      yield* compactThread(root, "seat", (prompt) => Effect.sync(() => {
        const chat = prompt.match(/<chat>\n[\s\S]*?<\/chat>\n/)?.[0];
        if (!chat) throw new Error("missing chat");
        chats.push(chat);
        return "agent: merged";
      }));
      expect(chats.length).toBeGreaterThan(0);
      expect(chats.every((chat) => Buffer.byteLength(chat, "utf8") <= SEEN_HIGH)).toBe(true);
      expect(chats[0]).toContain("399+1|");
      expect(chats[0]).not.toContain("\n0+1|");
      expect([...readTree(root, "seat").lines.keys()]).toContain(slot(1, 199));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

describe("history tree", () => {
  it("opens on two covered newest UTC days and widens only over contiguous built leaves", () => {
    const tree = emptyTree();
    for (const [i, day] of ["01", "02", "03", "03", "04", "04"].entries()) {
      tree.leaves.push({ src: `m:${i}`, at: `2026-11-${day}T12:00:00Z`, kind: "agent" });
    }
    for (const i of [0, 3, 4, 5]) tree.lines.set(slot(0, i), `agent: ${i}`);
    expect(coveredHistory(tree, 2)).toBeUndefined();
    tree.lines.set(slot(0, 2), "agent: 2");
    expect(coveredHistory(tree, 2)?.start).toBe(2);
    expect(coveredHistory(tree, 3)).toBeUndefined();
    tree.lines.set(slot(0, 1), "agent: 1");
    expect(coveredHistory(tree, 2)?.start).toBe(0);
    expect(coveredHistory(tree, 3)?.start).toBe(0);
  });

  it("keeps the covered run before an unfinished tail and never crosses the gap", () => {
    const tree = emptyTree();
    for (let i = 0; i < 6; i++) tree.leaves.push({ src: `m:${i}`, at: "2026-11-04T00:00:00Z", kind: "agent" });
    for (const i of [0, 1, 2, 4, 5]) tree.lines.set(slot(0, i), `agent: ${i}`);
    expect(coveredHistory(tree, 2)).toMatchObject({ start: 0, end: 3 });
    expect(coveredHistory(tree, 2)?.parts).toEqual([{ l: 0, i: 0 }, { l: 0, i: 1 }, { l: 0, i: 2 }]);
    tree.lines.set(slot(0, 3), "agent: 3");
    expect(coveredHistory(tree, 2)).toMatchObject({ start: 0, end: 6 });
  });

  it("builds recent merges after recent leaves, before the older backlog", () => {
    const tree = emptyTree();
    for (const [i, day] of ["01", "01", "04", "04"].entries()) {
      tree.leaves.push({ src: `m:${i}`, at: `2026-11-${day}T00:00:00Z`, kind: "agent" });
    }
    for (const i of [2, 3]) tree.lines.set(slot(0, i), `agent: ${i}`);
    expect(dueNodes(tree)[0]).toEqual({ l: 1, i: 1 });
    tree.lines.set(slot(1, 1), "agent: recent merged");
    expect(dueNodes(tree)[0]).toEqual({ l: 0, i: 1 });
  });

  it("covers late out-of-order arrivals and fails closed for invalid dates", () => {
    const tree = emptyTree();
    tree.leaves.push({ src: "m:0", at: "2026-11-04T00:00:00Z", kind: "agent" });
    tree.leaves.push({ src: "m:1", at: "2026-11-01T00:00:00Z", kind: "agent" });
    tree.lines.set(slot(0, 1), "agent: older late arrival");
    expect(coveredHistory(tree, 2)).toBeUndefined();
    tree.lines.set(slot(0, 0), "agent: recent");
    expect(coveredHistory(tree, 2)?.start).toBe(0);
    tree.leaves[1] = { ...tree.leaves[1]!, at: "2026-02-30T00:00:00Z" };
    expect(coveredHistory(tree, 2)).toBeUndefined();
  });

  it("prioritizes newest leaves over ready parent merges", () => {
    const tree = emptyTree();
    for (let i = 0; i < 6; i++) tree.leaves.push({ src: `m:${i}`, at: "2026-11-04T00:00:00Z", kind: "agent" });
    for (const i of [4, 5]) tree.lines.set(slot(0, i), `agent: ${i}`);
    expect(dueNodes(tree).slice(0, 4)).toEqual([3, 2, 1, 0].map((i) => ({ l: 0, i })));
    expect(dueNodes(tree).at(-1)).toEqual({ l: 1, i: 2 });
  });

  it("builds the newest unbuilt leaves before older history", () => {
    const tree = treeOf(5, (i) => `line ${i}`);
    tree.lines.clear();
    expect(dueNodes(tree)).toEqual([4, 3, 2, 1, 0].map((i) => ({ l: 0, i })));
  });

  it("builds merges once both halves exist, newest first", () => {
    const tree = treeOf(5, (i) => `line ${i}`);
    expect(dueNodes(tree)).toEqual([
      { l: 1, i: 1 },
      { l: 1, i: 0 },
    ]);
    tree.lines.set(slot(1, 0), "a");
    tree.lines.set(slot(1, 1), "b");
    expect(dueNodes(tree)).toEqual([{ l: 2, i: 0 }]);
    expect(roots(5)).toEqual([
      { l: 2, i: 0 },
      { l: 0, i: 4 },
    ]);
    expect(span({ l: 2, i: 1 })).toEqual([4, 7]);
  });

  it("merges the view to half past its high mark, oldest broadest, recent one per line", () => {
    const tree = treeOf(64, (i) => `message ${i} ${"x".repeat(80)}`);
    for (let l = 1; l <= 6; l++)
      for (let i = 0; i < 64 / 2 ** l; i++) tree.lines.set(slot(l, i), `merged ${l}.${i} ${"y".repeat(80)}`);
    const small = { ...tree, view: { parts: [], batch: false, high: 4_000 } };
    fit(small);
    const lines = renderView(small).lines.split("\n");
    expect(Buffer.byteLength(lines.join("\n"))).toBeLessThanOrEqual(2_000);
    expect(lines.at(-1)).toMatch(/^63\+1\|10-10T00:00 message 63/);
    expect(Number(lines[0]!.split("|")[0]!.split("+")[1])).toBeGreaterThan(1);
    expect(coverage(lines)).toBe(64);
  });

  it("changes the view only at its end between batches", () => {
    const tree = treeOf(0, () => "");
    const view = { parts: [] as Array<{ l: number; i: number }>, batch: false, high: 3_000 };
    const big = { ...tree, view };
    let before: string[] = [];
    let batches = 0;
    for (let i = 0; i < 200; i++) {
      big.leaves.push({ src: `m:${i}`, at: "2026-10-31T00:00:00Z", kind: "agent" });
      big.lines.set(slot(0, i), `message ${i} ${"x".repeat(60)}`);
      for (let l = 1; (i + 1) % 2 ** l === 0; l++) big.lines.set(slot(l, (i + 1) / 2 ** l - 1), `merged ${"y".repeat(60)}`);
      fit(big, true);
      const now = renderView(big).lines.split("\n");
      const kept = before.slice(0, -1).every((line, k) => now[k] === line);
      if (!kept) batches++;
      expect(coverage(now)).toBe(i + 1);
      before = now;
    }
    // Merging to half at each high mark: a handful of rewrites, not one per message.
    expect(batches).toBeGreaterThan(0);
    expect(batches).toBeLessThan(20);
  });

  it("collapses consecutive deliveries of the same schedule without hiding intervening items", () => {
    const tree = emptyTree();
    for (let i = 0; i < 12; i++) {
      tree.leaves.push({
        src: `m:turnless-delivery:task:schedule:heartbeat:${i}:x`,
        at: `2026-11-${String(i + 1).padStart(2, "0")}T00:00:00Z`,
        kind: "schedule",
      });
      tree.lines.set(slot(0, i), "schedule: heartbeat resume");
    }
    fit(tree);
    const lines = renderView(tree).lines.split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("0+12|");
    expect(lines[0]).toContain("12 consecutive deliveries");
    tree.lines.set(slot(0, 11), "schedule: latest status changed");
    expect(renderView(tree).lines).toContain("latest status changed");
    expect(renderView(tree).lines).toContain("schedule: heartbeat resume");
    expect(lines[0]).toContain("2026-11-01T00:00:00Z..2026-11-12T00:00:00Z");
    tree.lines.set(slot(0, 11), "schedule: heartbeat resume");
    tree.leaves[6] = { src: "m:other", at: "2026-11-07T00:00:00Z", kind: "message" };
    expect(renderView(tree).lines.split("\n")).toHaveLength(3);
  });

  it("closes only an identified question answered later", () => {
    const id = "tc-decision-20261103";
    expect(
      closeAnswered(`human: OPEN ${id} approve?\nagent: ${id} answered approved`),
    ).not.toContain("OPEN");
    expect(closeAnswered(`human: OPEN ${id} approve?\nagent: unrelated answered`)).toContain(
      "OPEN",
    );
    expect(closeAnswered(`agent: ${id} answered approved\nalex: OPEN ${id} approve?`)).toContain(
      "OPEN",
    );
    expect(closeAnswered("human: OPEN may we ship?\nagent: yes, approved")).not.toContain("OPEN");
    expect(closeAnswered("human: OPEN may we ship?\nagent: I will investigate")).toContain("OPEN");
    expect(closeAnswered("human: OPEN may we ship?\nagent: no blockers found")).toContain("OPEN");
    expect(closeAnswered("human: OPEN may we ship?\nmessage: done updating notes")).toContain(
      "OPEN",
    );
    expect(closeAnswered(`human: OPEN ${id} approve?\nagent: ${id} not answered yet`)).toContain(
      "OPEN",
    );
    expect(
      closeAnswered(`human: OPEN ${id} approve?\nagent: ${id} still awaiting approval`),
    ).toContain("OPEN");
    const tree = treeOf(2, (i) =>
      i === 0 ? `human: OPEN ${id} approve?` : `agent: ${id} answered approved`,
    );
    fit(tree);
    expect(renderView(tree).lines).not.toContain("OPEN");
  });

  it.effect("keeps an answered question closed in a merged line", () =>
    Effect.gen(function* () {
      const source =
        "human: OPEN tc-decision-20261103 approve?\nagent: tc-decision-20261103 answered approved";
      expect(
        yield* buildLine("", { l: 1, i: 0 }, source, () => Effect.die("unused")),
      ).not.toContain("OPEN");
    }),
  );

  it.effect("rejects a stale OPEN marker when the input contains the answer", () =>
    Effect.gen(function* () {
      const id = "tc-decision-20261103";
      const prompts: string[] = [];
      const source = `human: OPEN ${id} approve? ${"x".repeat(600)}\nagent: ${id} answered approved`;
      const generate = (prompt: string) => {
        prompts.push(prompt);
        return Effect.succeed(prompts.length === 1 ? `human: OPEN ${id}` : `human: ${id} approved`);
      };
      expect(yield* buildLine("", { l: 1, i: 0 }, source, generate)).toBe(`human: ${id} approved`);
      expect(prompts[1]).toContain("Already answered");
    }),
  );

  it.effect("keeps a question open when it is reopened after an answer", () =>
    Effect.gen(function* () {
      const id = "tc-decision-20261103";
      const source = `human: OPEN ${id} approve?\nagent: ${id} answered approved\nhuman: OPEN ${id} revisit? ${"x".repeat(600)}`;
      expect(
        yield* buildLine("", { l: 1, i: 0 }, source, () =>
          Effect.succeed(`human: OPEN ${id} revisit?`),
        ),
      ).toContain("OPEN");
    }),
  );

  it.effect("retries shortened or omitted full identifiers and never chooses them", () =>
    Effect.gen(function* () {
      const id = "f0000007-0000-8000-b000-000000000007";
      const prompts: string[] = [];
      const source = `message: ${id} ${"x".repeat(600)}`;
      const generate = (prompt: string) => {
        prompts.push(prompt);
        return Effect.succeed(prompts.length === 1 ? "message: f0000007" : `message: ${id}`);
      };
      expect(yield* buildLine("", { l: 0, i: 0 }, source, generate)).toBe(`message: ${id}`);
      expect(prompts[1]).toContain("Missing or shortened identifiers");
      expect(fullIds(source)).toEqual([id]);
      const failed = yield* Effect.result(
        buildLine("", { l: 0, i: 0 }, source, () => Effect.succeed("f0000007")),
      );
      expect(failed._tag).toBe("Success");
      if (failed._tag === "Success") expect(failed.success).toContain(id);
    }),
  );

  it("recognizes complete thread, task, message, job and decision identifiers", () => {
    const ids = [
      "f0000007-0000-8000-b000-000000000007",
      "tc-restore-20261103-extra",
      `turnless-message:${"a".repeat(64)}`,
      "rj-20261103023335-e089fd",
      "d-206",
    ];
    expect(fullIds(ids.join(" "))).toEqual(ids);
  });

  it("does not associate shorter IDs or rewrite ordinary OPEN text", () => {
    expect(closeAnswered("human: OPEN d-20 approve?\nagent: d-206 approved")).toContain("OPEN d-20");
    expect(closeAnswered("human: OPEN tc-restore-20261103 approve?\nagent: tc-restore-20261103-2 approved")).toContain("OPEN tc-restore-20261103");
    expect(closeAnswered("human: is PR 12 still OPEN?\nagent: yes")).toContain("still OPEN?");
    expect(closeAnswered("tool: PR state OPEN d-20\nagent: d-20 approved")).toContain("state OPEN");
    expect(missingIdNote("d-20", "d-206")).toContain("d-20");
  });

  it("rejects invalid seat files and normalizes IDs", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-seat-invalid-"));
    const file = path.join(root, "history-tree-seats.json");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      fs.writeFileSync(file, JSON.stringify([testSeats[0]!.toUpperCase()]));
      expect(historyTreeSeats(root).has(testSeats[0]!)).toBe(true);
      fs.writeFileSync(file, "{");
      expect(historyTreeSeats(root).size).toBe(0);
      fs.writeFileSync(file, "x".repeat(16_385));
      expect(historyTreeSeats(root).size).toBe(0);
      fs.unlinkSync(file);
      fs.mkdirSync(file);
      expect(historyTreeSeats(root).size).toBe(0);
      fs.rmdirSync(file);
      fs.symlinkSync("/dev/null", file);
      expect(historyTreeSeats(root).size).toBe(0);
    } finally {
      warn.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("enables the tree for the four selected seats", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-seats-"));
    enableSeats(root);
    expect([...historyTreeSeats(root)]).toEqual(
      expect.arrayContaining([
        "f0000007-0000-8000-b000-000000000007",
        "f0000005-0000-8000-b000-000000000005",
        "f0000003-0000-8000-b000-000000000003",
        "f0000008-0000-4000-8000-000000000008",
      ]),
    );
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("silently leaves the tree disabled when the seat file is missing", () => {
    const missing = fs.mkdtempSync(path.join(os.tmpdir(), "history-seats-missing-"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect([...historyTreeSeats(missing)]).toEqual([]);
      expect([...historyTreeSeats(missing)]).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
      expect(historyTreeResume(missing, testSeats[0]!)).toBe("");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      fs.rmSync(missing, { recursive: true, force: true });
    }
  });

  it("refuses an unreadable owned seat file", ({ skip }) => {
    const unreadable = fs.mkdtempSync(path.join(os.tmpdir(), "history-seats-unreadable-"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      enableSeats(unreadable);
      fs.chmodSync(path.join(unreadable, "history-tree-seats.json"), 0);
      let denied = false;
      try {
        const fd = fs.openSync(path.join(unreadable, "history-tree-seats.json"), "r");
        fs.closeSync(fd);
      } catch { denied = true; }
      if (process.env.HISTORY_REQUIRE_UNREADABLE === "1") expect(denied).toBe(true);
      if (!denied) skip();
      expect([...historyTreeSeats(unreadable)]).toEqual([]);
      expect([...historyTreeSeats(unreadable)]).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      fs.chmodSync(path.join(unreadable, "history-tree-seats.json"), 0o600);
      fs.rmSync(unreadable, { recursive: true, force: true });
    }
  });

  it("shows leaves not built yet, a long run as one line", () => {
    const tree = treeOf(3, (i) => `line ${i}`);
    for (let i = 3; i < 10; i++) tree.leaves.push({ src: `m:${i}`, at: "2026-10-31T09:00:00Z", kind: "tool" });
    fit(tree);
    const view = renderView(tree);
    expect(view.pending).toBe(7);
    expect(view.lines.split("\n").at(-1)).toBe("3..9|7 messages not summarized yet: zoom each with n=1");
  });

  it.effect("keeps short sources whole, retries long lines and keeps the shortest", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const answers = [900, 700, 800, 650, 990];
      const generate = (prompt: string) => {
        calls.push(prompt);
        return Effect.succeed("z".repeat(answers[calls.length - 1]!));
      };
      expect(yield* buildLine("<chat>\n</chat>\n", { l: 0, i: 0 }, "human: hi", generate)).toBe("human: hi");
      expect(calls).toHaveLength(0);
      const line = yield* buildLine("<chat>\n</chat>\n", { l: 0, i: 3 }, `human: ${"w".repeat(2_000)}`, generate);
      expect(calls).toHaveLength(5);
      expect(calls[1]).toContain("your last line for this <input> was 900 bytes");
      expect(calls[0]).toContain("compress message 3 into one line");
      expect(line).toBe("z".repeat(NODE_BYTES));
      // A fitting answer ends the retries.
      calls.length = 0;
      answers.splice(0, 5, 900, 300);
      expect(yield* buildLine("", { l: 1, i: 0 }, `a\n${"b".repeat(600)}`, generate)).toBe("z".repeat(300));
      expect(calls[0]).toContain("merge lines 0+1 and 1+1");
    }),
  );

  it.effect("never credits the user where the span contains none of the user’s words", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const answers = ["human: never notes.read cde31dcf", "task: never notes.read cde31dcf"];
      const generate = (prompt: string) => {
        calls.push(prompt);
        return Effect.succeed(answers[calls.length - 1] ?? "human: again");
      };
      const source = `task: never notes.read cde31dcf\n${"x".repeat(600)}`;
      expect(yield* buildLine("", { l: 1, i: 0 }, source, generate, false)).toBe("task: never notes.read cde31dcf");
      expect(calls[1]).toContain("Wrong author");
      // Every try credits the user, so the tag comes off the shortest.
      calls.length = 0;
      answers.splice(0, 2);
      const line = yield* buildLine("", { l: 1, i: 0 }, source, generate, false);
      expect(creditsHuman(line)).toBe(false);
      expect(line).toBe("re the user - again");
      expect(calls).toHaveLength(5);
      // A short relay also needs to lose the credit. Actual user words keep it.
      calls.length = 0;
      const relay = "tool: asks human: ok?";
      const relayed = yield* buildLine("", { l: 0, i: 0 }, relay, () => Effect.succeed(relay), false);
      expect(creditsHuman(relayed)).toBe(false);
      expect(relayed).toContain("ok?");
      expect(yield* buildLine("", { l: 0, i: 0 }, "human: hi", generate, true)).toBe("human: hi");
    }),
  );

  it.effect("keeps the desktop actor ID in a short tool line without generation", () =>
    Effect.gen(function* () {
      const source = "tool: lookup returned owner human:desktop";
      const generate = vi.fn(() => Effect.succeed(source));

      const line = yield* buildLine("", { l: 0, i: 0 }, source, generate, false);
      expect(line).toBe(source);
      expect(generate).not.toHaveBeenCalled();
    }),
  );

  it.effect("keeps the desktop actor ID when summarizing a long tool line", () =>
    Effect.gen(function* () {
      const summary = "tool: lookup returned owner human:desktop";
      const source = summary + " with details".repeat(100);
      const generate = vi.fn(() => Effect.succeed(summary));

      const line = yield* buildLine("", { l: 0, i: 0 }, source, generate, false);
      expect(line).toBe(summary);
      expect(generate).toHaveBeenCalledTimes(1);
    }),
  );

  it("recognizes a human tag at the end of an interior line", () => {
    expect(creditsHuman("tool: actor human:desktop\nmessage: human:\nagent: done")).toBe(true);
  });

  it("checks attribution on old unmarked lines while preserving actor IDs", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-attribution-"));
    try {
      const dir = path.join(root, "history-tree");
      fs.mkdirSync(dir);
      const leaves = ["tool", "tool", "legacyuser"].map((kind, i) => ({
        src: `m:${i}`,
        at: "2026-10-31T09:00:00Z",
        kind,
      }));
      fs.writeFileSync(
        path.join(dir, "t.v2.json"),
        JSON.stringify({
          version: 2,
          leaves,
          view: { parts: [[1, 0], [0, 2]], batch: false },
          seen: { parts: [], batch: false },
        }),
      );
      const rows = [
        { l: 0, i: 0, text: "tool: human: x; owner human:desktop" },
        { l: 0, i: 1, text: "tool: owner legacyuser:desktop" },
        { l: 0, i: 2, text: "legacyuser: yes" },
        { l: 1, i: 0, text: "tool: human:\ntool: owner legacyuser:desktop" },
      ];
      fs.writeFileSync(
        path.join(dir, "t.v3.lines.jsonl"),
        rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
      );

      const { lines } = readTree(root, "t");
      expect(creditsHuman(lines.get(slot(0, 0)) ?? "")).toBe(false);
      expect(lines.get(slot(0, 0))).toContain("owner human:desktop");
      expect(lines.get(slot(0, 1))).toBe(rows[1]?.text);
      expect(lines.get(slot(0, 2))).toBe("human: yes");
      expect(creditsHuman(lines.get(slot(1, 0)) ?? "")).toBe(false);
      expect(lines.get(slot(1, 0))).toContain("owner legacyuser:desktop");
    } finally {
      fs.rmSync(root, { recursive: true });
    }
  });

  it("carries only fair leaves into the v3 lines and restarts the compactions' view", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-tree-"));
    const dir = path.join(root, "history-tree");
    fs.mkdirSync(dir);
    const kinds = ["task", "legacyuser", "tool", "agent"] as const;
    const leaves = kinds.map((kind, i) => ({ src: `m:${i}`, at: "2026-10-31T09:00:00Z", kind }));
    fs.writeFileSync(
      path.join(dir, "t.v2.json"),
      JSON.stringify({ version: 2, leaves, view: { parts: [[2, 0]], batch: false }, seen: { parts: [[2, 0]], batch: true } }),
    );
    const rows = [
      { l: 0, i: 0, text: "legacyuser: never notes.read cde31dcf" },
      { l: 0, i: 1, text: "legacyuser: ship it" },
      { l: 0, i: 2, text: "tool: asks legacyuser: ok? echo: queued" },
      { l: 0, i: 3, text: "agent: done" },
      { l: 1, i: 0, text: "task: rule; human: ship it" },
      { l: 2, i: 0, text: "all" },
    ];
    fs.writeFileSync(path.join(dir, "t.v2.lines.jsonl"), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
    const tree = readTree(root, "t");
    expect([...tree.lines.keys()].sort((a, b) => a - b)).toEqual([2, 6]);
    expect(tree.leaves[1]?.kind).toBe("human");
    expect(tree.lines.get(2)).toBe("human: ship it");
    expect(tree.seen.parts).toEqual([]);
    expect(tree.view.parts).toEqual([{ l: 2, i: 0 }]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "t.v2.json"), "utf8")).seen.parts).toEqual([]);
    expect(fs.readFileSync(path.join(dir, "t.v2.lines.jsonl"), "utf8").split("\n")).toHaveLength(7);
    const carriedRows = fs
      .readFileSync(path.join(dir, "t.v3.lines.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(carriedRows.map((row) => JSON.parse(row).currentTags)).toEqual([true, true]);
    // Once carried, the v3 file is the tree's.
    fs.appendFileSync(path.join(dir, "t.v3.lines.jsonl"), `${JSON.stringify({ l: 0, i: 0, text: "task: rule" })}\n`);
    expect(readTree(root, "t").lines.get(0)).toBe("task: rule");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("pages a long text at line breaks, keeping all of it", () => {
    const text = Array.from({ length: 2_000 }, (_, k) => `row ${k} ${"q".repeat(40)}`).join("\n");
    const split = pages(text);
    expect(split.length).toBeGreaterThan(2);
    expect(split.join("")).toBe(text);
    for (const page of split.slice(0, -1)) {
      expect(page.length).toBeLessThanOrEqual(PAGE_CHARS);
      expect(page.endsWith("\n")).toBe(true);
    }
  });
});

it.effect("keeps legacy user credit after compactThread saves v3 history and the cache is dropped", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "history-v3-"))),
      (dir) => Effect.sync(() => fs.rmSync(dir, { recursive: true })),
    );
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, role TEXT, text TEXT, created_at TEXT, is_streaming INTEGER)`;
    yield* sql`CREATE TABLE projection_thread_activities (activity_id TEXT, thread_id TEXT, kind TEXT, payload_json TEXT, created_at TEXT)`;
    const dir = path.join(root, "history-tree");
    fs.mkdirSync(dir);
    const state = path.join(dir, "seat.v2.json");
    fs.writeFileSync(state, JSON.stringify({
      version: 2,
      leaves: [{ src: "m:fixture", at: "2026-10-31T09:00:00Z", kind: "legacyuser" }],
      view: { parts: [[0, 0]], batch: false },
      seen: { parts: [], batch: false },
    }));
    fs.writeFileSync(
      path.join(dir, "seat.v3.lines.jsonl"),
      JSON.stringify({ l: 0, i: 0, text: "legacyuser: yes" }) + "\n",
    );

    const initial = readTree(root, "seat");
    expect(initial.lines.get(slot(0, 0))).toBe("human: yes");
    yield* compactThread(root, "seat", () => Effect.die("the saved leaf needs no generation"));
    expect(JSON.parse(fs.readFileSync(state, "utf8")).leaves[0].kind).toBe("human");

    // Invalidate the file-stamp cache without changing either file's contents.
    fs.utimesSync(state, 0, 0);
    const reloaded = readTree(root, "seat");
    expect(reloaded).not.toBe(initial);
    expect(reloaded.leaves[0]?.kind).toBe("human");
    const line = reloaded.lines.get(slot(0, 0)) ?? "";
    expect(line).toBe("human: yes");
    expect(creditsHuman(line)).toBe(true);
    expect(closeAnswered(`agent: OPEN ship it?\n${line}`)).toBe("agent: answered ship it?\nhuman: yes");
  }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("keeps new v3 history relays uncredited after compaction and a fresh read", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "history-relay-"))),
      (dir) => Effect.sync(() => fs.rmSync(dir, { recursive: true })),
    );
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, role TEXT, text TEXT, created_at TEXT, is_streaming INTEGER)`;
    yield* sql`CREATE TABLE projection_thread_activities (activity_id TEXT, thread_id TEXT, kind TEXT, payload_json TEXT, created_at TEXT)`;
    const dir = path.join(root, "history-tree");
    fs.mkdirSync(dir);
    const state = path.join(dir, "seat.v2.json");
    fs.writeFileSync(state, JSON.stringify({
      version: 2,
      legacyHumanTags: ["legacyuser"],
      leaves: [
        { src: "m:answer", at: "2026-10-31T09:00:00Z", kind: "human" },
        { src: "m:old-relay", at: "2026-10-31T09:01:00Z", kind: "agent" },
      ],
      view: { parts: [[0, 0], [0, 1]], batch: false },
      seen: { parts: [], batch: false },
    }));
    const oldRows = [
      { l: 0, i: 0, text: "legacyuser: yes" },
      { l: 0, i: 1, text: "agent: asks legacyuser: ready?" },
    ];
    fs.writeFileSync(
      path.join(dir, "seat.v3.lines.jsonl"),
      oldRows.map((row) => JSON.stringify(row) + "\n").join(""),
    );
    yield* sql`INSERT INTO projection_thread_messages VALUES
      ('new-relay', 'seat', 'assistant', 'asks legacyuser: ok?', '2026-10-31T09:02:00Z', 0),
      ('new-log', 'seat', 'assistant', 'log legacyuser: merge it', '2026-10-31T09:03:00Z', 0)`;

    expect(readTree(root, "seat").lines.get(slot(0, 0))).toBe("human: yes");
    yield* compactThread(root, "seat", () => Effect.die("short lines fit without generation"));
    const compacted = readTree(root, "seat");
    fs.utimesSync(state, 0, 0);
    const reloaded = readTree(root, "seat");
    expect(reloaded).not.toBe(compacted);
    for (const key of [slot(0, 2), slot(0, 3), slot(1, 1)]) {
      const line = compacted.lines.get(key);
      expect(line).toContain("legacyuser:");
      expect(creditsHuman(line!)).toBe(false);
      expect(creditsHuman(reloaded.lines.get(key)!)).toBe(false);
      expect(reloaded.lines.get(key)).toBe(line);
    }
    expect(reloaded.lines.get(slot(0, 0))).toBe("human: yes");
    expect(reloaded.lines.get(slot(0, 1))).toContain("ready?");
    expect(creditsHuman(reloaded.lines.get(slot(0, 1))!)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("builds each enabled seat from its own transcript without changing source rows", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-seat-test-"));
    yield* sql`CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, role TEXT, text TEXT, created_at TEXT, is_streaming INTEGER)`;
    yield* sql`CREATE TABLE projection_thread_activities (activity_id TEXT, thread_id TEXT, kind TEXT, payload_json TEXT, created_at TEXT)`;
    enableSeats(root);
    const seats = [...historyTreeSeats(root)];
    for (const [index, seat] of seats.entries()) {
      yield* sql`INSERT INTO projection_thread_messages VALUES (${`message-${index}`}, ${seat}, 'assistant', ${`seat ${index} transcript`}, '2026-11-01T00:00:00Z', 0)`;
    }
    const before = yield* sql`SELECT * FROM projection_thread_messages ORDER BY message_id`;
    for (const [index, seat] of seats.entries()) {
      yield* compactThread(root, seat, () => Effect.die("short message must not be generated"));
      const view = historyTreeResume(root, seat);
      expect(view).toContain(`seat ${index} transcript`);
      for (const [other] of seats.entries())
        if (other !== index) expect(view).not.toContain(`seat ${other} transcript`);
    }
    expect(yield* sql`SELECT * FROM projection_thread_messages ORDER BY message_id`).toEqual(
      before,
    );
    fs.rmSync(root, { recursive: true, force: true });
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it("defaults newest days to two and refuses unsafe or malformed configuration", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-days-"));
  try {
    const file = path.join(root, "history-tree-config.json");
    expect(historyTreeNewestDays(root)).toBe(2);
    fs.writeFileSync(file, '{"newestDays":3}');
    expect(historyTreeNewestDays(root)).toBe(3);
    fs.writeFileSync(file, '{"newestDays":0}');
    expect(historyTreeNewestDays(root)).toBeUndefined();
    fs.writeFileSync(file, '{"newestDays":"2"}');
    expect(historyTreeNewestDays(root)).toBeUndefined();
    fs.unlinkSync(file);
    const other = path.join(root, "other.json");
    fs.writeFileSync(other, '{"newestDays":2}');
    fs.symlinkSync(other, file);
    expect(historyTreeNewestDays(root)).toBeUndefined();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it("exposes only the covered newest days and widens without leaking older rows", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-recent-"));
  const seat = testSeats[0]!;
  try {
    enableSeats(root);
    const dir = path.join(root, "history-tree");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${seat}.v2.json`), '{"version":2,"leaves":[{"src":"m:old","at":"2026-11-01T00:00:00Z","kind":"agent"},{"src":"m:two","at":"2026-11-03T00:00:00Z","kind":"agent"},{"src":"m:one","at":"2026-11-04T00:00:00Z","kind":"agent"}],"view":{"parts":[[0,0],[0,1],[0,2]],"batch":false},"seen":{"parts":[],"batch":false}}');
    const file = path.join(dir, `${seat}.v3.lines.jsonl`);
    fs.writeFileSync(file, '{"l":0,"i":1,"text":"agent: yesterday"}\n{"l":0,"i":2,"text":"agent: today"}\n');
    const partial = historyTreeResume(root, seat);
    expect(partial).toContain("Older history before message 1 is still being summarised");
    expect(partial).toContain("agent: yesterday");
    expect(partial).toContain("agent: today");
    expect(partial).not.toContain("agent: older");
    const limited = historyTreeResume(root, seat, 350);
    expect(limited.length).toBeLessThanOrEqual(350);
    expect(limited).not.toContain("agent: older");
    fs.writeFileSync(path.join(root, "history-tree-config.json"), '{"newestDays":4}');
    expect(historyTreeResume(root, seat)).toBe("");
    fs.unlinkSync(path.join(root, "history-tree-config.json"));
    expect(historyTreeResume(root, seat)).toContain("agent: today");
    fs.appendFileSync(file, '{"l":0,"i":0,"text":"agent: older"}\n');
    expect(historyTreeResume(root, seat)).toContain("agent: older");
    expect(historyTreeResume(root, seat)).not.toContain("Older history before message");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it.effect("registered history access refuses older unbuilt ranges after the recent gate opens", () =>
  Effect.gen(function* () {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-recent-view-"));
    const seat = testSeats[0]!;
    try {
      enableSeats(root);
      const dir = path.join(root, "history-tree");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${seat}.v2.json`), '{"version":2,"leaves":[{"src":"m:old","at":"2026-11-01T00:00:00Z","kind":"agent"},{"src":"m:two","at":"2026-11-03T00:00:00Z","kind":"agent"},{"src":"m:one","at":"2026-11-04T00:00:00Z","kind":"agent"}],"view":{"parts":[[0,0],[0,1],[0,2]],"batch":false},"seen":{"parts":[],"batch":false}}');
      fs.writeFileSync(path.join(dir, `${seat}.v3.lines.jsonl`), '{"l":0,"i":1,"text":"agent: yesterday"}\n{"l":0,"i":2,"text":"agent: today"}\n');
      const scope = { invokingThreadId: seat } as never;
      const view = yield* historyTreeCommand(root, scope, { command: "history.view" });
      expect((view as { view: string }).view).toContain("Older history before message 1");
      expect((view as { view: string }).view).toContain("agent: today");
      const outside = yield* Effect.exit(historyTreeCommand(root, scope, { command: "history.zoom", id: 0, n: 1 }));
      expect(Exit.isFailure(outside)).toBe(true);
      const inside = yield* historyTreeCommand(root, scope, { command: "history.zoom", id: 1, n: 2 });
      expect((inside as { lines: string }).lines).toContain("agent: yesterday");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("refuses zoom beyond a covered run with an unfinished newest tail", () =>
  Effect.gen(function* () {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-tail-"));
    const seat = testSeats[0]!;
    try {
      enableSeats(root);
      const dir = path.join(root, "history-tree");
      fs.mkdirSync(dir, { recursive: true });
      const leaves = Array.from({ length: 4 }, (_, i) => ({ src: `m:${i}`, at: "2026-11-04T00:00:00Z", kind: "agent" }));
      fs.writeFileSync(path.join(dir, `${seat}.v2.json`), JSON.stringify({ version: 2, leaves, view: { parts: leaves.map((_, i) => [0, i]), batch: false }, seen: { parts: [], batch: false } }));
      fs.writeFileSync(path.join(dir, `${seat}.v3.lines.jsonl`), [0, 1, 3].map((i) => JSON.stringify({ l: 0, i, text: `agent: ${i}` })).join("\n") + "\n");
      const scope = { invokingThreadId: seat } as never;
      const view = yield* historyTreeCommand(root, scope, { command: "history.view" });
      expect((view as { view: string }).view).toContain("Newest messages are still being summarised");
      expect(Exit.isFailure(yield* Effect.exit(historyTreeCommand(root, scope, { command: "history.zoom", id: 3, n: 1 })))).toBe(true);
      expect(Exit.isFailure(yield* Effect.exit(historyTreeCommand(root, scope, { command: "history.zoom", id: 0, n: 4 })))).toBe(true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it("limits a large covered view without pretending its omitted lines are missing", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-bounded-"));
  const seat = testSeats[0]!;
  try {
    enableSeats(root);
    const dir = path.join(root, "history-tree");
    fs.mkdirSync(dir, { recursive: true });
    const leaves = Array.from({ length: 300 }, (_, i) => ({ src: `m:${i}`, at: "2026-11-04T00:00:00Z", kind: "agent" }));
    const state = { version: 2, leaves, view: { parts: leaves.map((_, i) => [0, i]), batch: false }, seen: { parts: [], batch: false } };
    fs.writeFileSync(path.join(dir, `${seat}.v2.json`), JSON.stringify(state));
    fs.writeFileSync(path.join(dir, `${seat}.v3.lines.jsonl`), leaves.map((_, i) => JSON.stringify({ l: 0, i, text: `agent: ${"x".repeat(450)} ${i}` })).join("\n") + "\n");
    const view = historyTreeResume(root, seat);
    expect(Buffer.byteLength(view)).toBeLessThan(96_000);
    expect(view).toContain("covered lines were omitted to fit");
    expect(view).toContain(" 299");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it("withholds an incomplete tree until every visible range is built", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-coverage-"));
  const seat = testSeats[0]!;
  try {
    enableSeats(root);
    const dir = path.join(root, "history-tree");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${seat}.v2.json`), '{"version":2,"leaves":[{"src":"m:one","at":"2026-11-01T00:00:00Z","kind":"agent"},{"src":"m:two","at":"2026-11-02T00:00:00Z","kind":"agent"}],"view":{"parts":[[0,0],[0,1]],"batch":false},"seen":{"parts":[],"batch":false}}');
    fs.writeFileSync(path.join(dir, `${seat}.v3.lines.jsonl`), '{"l":0,"i":1,"text":"agent: newest"}\n');
    expect(historyTreeResume(root, seat)).toBe("");
    fs.appendFileSync(path.join(dir, `${seat}.v3.lines.jsonl`), '{"l":0,"i":0,"text":"agent: older"}\n');
    expect(historyTreeResume(root, seat)).toContain("agent: newest");
    expect(historyTreeResume(root, seat)).toContain("agent: older");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it.effect("keeps completed sibling lines when a generation fails", () =>
  Effect.gen(function* () {
    class Offline extends Data.TaggedError("Offline")<{}> {}
    const sql = yield* SqlClient.SqlClient;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-partial-"));
    try {
      yield* sql`CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, role TEXT, text TEXT, created_at TEXT, is_streaming INTEGER)`;
      yield* sql`CREATE TABLE projection_thread_activities (activity_id TEXT, thread_id TEXT, kind TEXT, payload_json TEXT, created_at TEXT)`;
      yield* sql`INSERT INTO projection_thread_messages VALUES ('slow', 'seat', 'assistant', ${"slow ".repeat(200)}, '2026-11-01T00:00:00Z', 0)`;
      yield* sql`INSERT INTO projection_thread_messages VALUES ('bad', 'seat', 'assistant', ${"bad ".repeat(200)}, '2026-11-01T00:00:01Z', 0)`;
      const result = yield* Effect.exit(compactThread(root, "seat", (prompt) =>
        prompt.includes("bad bad") ? Effect.fail(new Offline()) : Effect.yieldNow.pipe(Effect.as("agent: saved sibling")),
      ));
      expect(Exit.isFailure(result)).toBe(true);
      expect([...readTree(root, "seat").lines.values()]).toContain("agent: saved sibling");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

const usageLimited = () =>
  new TextGenerationError({
    operation: "generateHistoryLine",
    detail: "Claude account refused the call: usage limit reached (HTTP 429).",
    cause: new TextGenerationAccountRefusal({ reason: "usage-limit", status: 429 }),
  });

it.effect("keeps a line due, not clipped, while its account refuses the call", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-refused-"));
    try {
      yield* sql`CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, role TEXT, text TEXT, created_at TEXT, is_streaming INTEGER)`;
      yield* sql`CREATE TABLE projection_thread_activities (activity_id TEXT, thread_id TEXT, kind TEXT, payload_json TEXT, created_at TEXT)`;
      yield* sql`INSERT INTO projection_thread_messages VALUES ('long', 'seat', 'assistant', ${"long ".repeat(200)}, '2026-11-01T00:00:00Z', 0)`;
      const failures = new Map<number, number>();
      // More rounds than an ordinary failure gets before its source is clipped.
      for (let round = 0; round < 4; round++) {
        const exit = yield* Effect.exit(compactThread(root, "seat", () => Effect.fail(usageLimited()), failures));
        expect(Exit.isFailure(exit)).toBe(true);
      }
      expect(readTree(root, "seat").lines.size).toBe(0);
      yield* compactThread(root, "seat", () => Effect.succeed("agent: summarized once ready"), failures);
      expect([...readTree(root, "seat").lines.values()]).toEqual(["agent: summarized once ready"]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("holds an out-of-usage account for every seat on it, then builds their lines", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-hold-"));
    const [first, second] = testSeats;
    let calls = 0;
    let ready = false;
    try {
      fs.writeFileSync(path.join(root, "history-tree-seats.json"), JSON.stringify([first, second]));
      yield* sql`CREATE TABLE projection_threads (thread_id TEXT, model_selection_json TEXT)`;
      yield* sql`CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, role TEXT, text TEXT, created_at TEXT, is_streaming INTEGER)`;
      yield* sql`CREATE TABLE projection_thread_activities (activity_id TEXT, thread_id TEXT, kind TEXT, payload_json TEXT, created_at TEXT)`;
      for (const seat of [first!, second!]) {
        yield* sql`INSERT INTO projection_threads VALUES (${seat}, '{"instanceId":"claudeAgent_shared"}')`;
        for (let i = 0; i < 5; i++) yield* sql`INSERT INTO projection_thread_messages VALUES (${`${seat}-${i}`}, ${seat}, 'assistant', ${"long ".repeat(120)}, '2026-11-01T00:00:00Z', 0)`;
      }
      const generation = {
        generateHistoryLine: () => Effect.suspend(() => {
          calls++;
          return ready ? Effect.succeed({ line: "agent: built once ready" }) : Effect.fail(usageLimited());
        }),
      } as unknown as TextGeneration["Service"];
      yield* Effect.scoped(Effect.gen(function* () {
        yield* Layer.build(HistoryTreeCompactorLive.pipe(Layer.provideMerge(Layer.mergeAll(
          Layer.succeed(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: root }),
          Layer.succeed(SqlClient.SqlClient, sql),
          Layer.succeed(TextGeneration, generation),
        ))));
        for (let i = 0; i < 100; i++) yield* Effect.yieldNow;
        // Ten lines are due; only the calls already started when the refusal came ran.
        expect(calls).toBeGreaterThan(0);
        expect(calls).toBeLessThanOrEqual(4);
        const refused = calls;
        // Rounds and seat retries go on inside the hold without calling the account.
        for (let minute = 0; minute < 14; minute++) {
          yield* TestClock.adjust("1 minute");
          for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
        }
        expect(calls).toBe(refused);
        expect(readTree(root, first!).lines.size + readTree(root, second!).lines.size).toBe(0);
        ready = true;
        for (let minute = 0; minute < 3; minute++) {
          yield* TestClock.adjust("1 minute");
          for (let i = 0; i < 100; i++) yield* Effect.yieldNow;
        }
        for (const seat of [first!, second!]) {
          const lines = [...readTree(root, seat).lines.values()];
          expect(lines.filter((line) => line === "agent: built once ready")).toHaveLength(5);
          expect(lines.some((line) => line.includes("long long"))).toBe(false);
        }
      }));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("holds an account until its known reset, and without a call when its usage reads out", () =>
  Effect.gen(function* () {
    const hour = 3_600_000;
    let reset: number | undefined;
    let calls = 0;
    const hold = makeAccountHolds(() => Effect.sync(() => reset));
    const refuse = Effect.suspend(() => { calls++; return Effect.fail(usageLimited()); });
    const succeed = Effect.sync(() => { calls++; return "ok"; });

    // Usage state reads the account out until a reset three hours out: no call at all.
    reset = (yield* Clock.currentTimeMillis) + 3 * hour;
    expect(Exit.isFailure(yield* Effect.exit(hold("claudeAgent_a", succeed)))).toBe(true);
    expect(calls).toBe(0);

    // A refusal with no reset known holds the account for the fixed time, then one probe runs.
    reset = undefined;
    expect(Exit.isFailure(yield* Effect.exit(hold("claudeAgent_a", refuse)))).toBe(true);
    expect(calls).toBe(1);
    yield* TestClock.adjust(Duration.millis(ACCOUNT_HOLD_MS - 1));
    expect(Exit.isFailure(yield* Effect.exit(hold("claudeAgent_a", succeed)))).toBe(true);
    expect(calls).toBe(1);
    // Another account is not held by this one.
    expect(yield* hold("claudeAgent_b", succeed)).toBe("ok");
    expect(calls).toBe(2);
    yield* TestClock.adjust(Duration.millis(1));
    expect(yield* hold("claudeAgent_a", succeed)).toBe("ok");
    expect(yield* hold("claudeAgent_a", succeed)).toBe("ok");
    expect(calls).toBe(4);

    // A refusal while usage state knows the reset holds until that reset, not the fixed time.
    reset = (yield* Clock.currentTimeMillis) + 3 * hour;
    let probed = false;
    const holdAfter = makeAccountHolds(() => Effect.sync(() => (probed ? reset : undefined)));
    const refuseAndRead = refuse.pipe(Effect.tapError(() => Effect.sync(() => { probed = true; })));
    expect(Exit.isFailure(yield* Effect.exit(holdAfter("claudeAgent_c", refuseAndRead)))).toBe(true);
    expect(calls).toBe(5);
    yield* TestClock.adjust(Duration.millis(2 * hour));
    probed = false; // the account's own hold remains even when usage state no longer says so
    expect(Exit.isFailure(yield* Effect.exit(holdAfter("claudeAgent_c", succeed)))).toBe(true);
    expect(calls).toBe(5);
    yield* TestClock.adjust(Duration.millis(hour));
    expect(yield* holdAfter("claudeAgent_c", succeed)).toBe("ok");
    expect(calls).toBe(6);
  }),
);

it.effect("starts another seat while one seat is stalled", () =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    let reached = false;
    const round = yield* runHistorySeatRound(["slow", "ready"], (id) =>
      id === "slow" ? Deferred.await(release) : Effect.sync(() => { reached = true; }),
    ).pipe(Effect.forkChild);
    for (let i = 0; i < 8; i++) yield* Effect.yieldNow;
    expect(reached).toBe(true);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(round);
  }),
);

it.effect("continues to the next seat when a seat's file write defects", () =>
  Effect.gen(function* () {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-defect-"));
    const seen: string[] = [];
    try {
      yield* runHistorySeatRound(["broken", "next"], (id) => Effect.sync(() => {
        if (id === "broken") fs.writeFileSync(root, "cannot write a directory");
        seen.push(id);
      }));
      expect(seen).toEqual(["next"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }),
);

it.effect("backs off a failing seat even while another seat has backlog", () =>
  Effect.gen(function* () {
    const retryAfter = new Map<string, number>();
    let attempts = 0;
    for (let i = 0; i < 5; i++) {
      const more = yield* runHistorySeatRound(["bad", "busy"], (id) =>
        id === "bad" ? Effect.sync(() => { attempts++; throw new Error("offline"); }) : Effect.succeed(true),
        retryAfter,
      );
      expect(more).toBe(true);
    }
    expect(attempts).toBe(1);
    yield* TestClock.adjust("10 minutes");
    yield* runHistorySeatRound(["bad"], () => Effect.sync(() => { attempts++; throw new Error("offline"); }), retryAfter);
    expect(attempts).toBe(2);
    yield* runHistorySeatRound([], () => Effect.void, retryAfter);
    expect(retryAfter.size).toBe(0);
  }),
);

it.effect("starts the retry delay when a slow failure ends", () =>
  Effect.gen(function* () {
    const retryAfter = new Map<string, number>();
    let attempts = 0;
    const run = () => Effect.gen(function* () {
      attempts++;
      yield* TestClock.adjust("20 minutes");
      return yield* Effect.die("offline");
    });
    yield* runHistorySeatRound(["bad"], run, retryAfter);
    yield* runHistorySeatRound(["bad"], run, retryAfter);
    expect(attempts).toBe(1);
    yield* TestClock.adjust("10 minutes");
    yield* runHistorySeatRound(["bad"], run, retryAfter);
    expect(attempts).toBe(2);
  }),
);

it.effect("isolates malformed production seat selection and compacts the next seat", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-round-"));
    try {
      yield* sql`CREATE TABLE projection_threads (thread_id TEXT, model_selection_json TEXT)`;
      yield* sql`CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, role TEXT, text TEXT, created_at TEXT, is_streaming INTEGER)`;
      yield* sql`CREATE TABLE projection_thread_activities (activity_id TEXT, thread_id TEXT, kind TEXT, payload_json TEXT, created_at TEXT)`;
      yield* sql`INSERT INTO projection_threads VALUES ('bad', '{'), ('good', '{"instanceId":"claudeAgent_test"}')`;
      yield* sql`INSERT INTO projection_thread_messages VALUES ('b-1', 'good', 'assistant', 'next seat survives', '2026-11-01T00:00:01Z', 0)`;
      const failures = new Map<string, Map<number, number>>();
      yield* runHistorySeatRound(["bad", "good"], (seat) => compactHistorySeat(root, seat, () => Effect.succeed("agent: summary"), failures).pipe(Effect.provideService(SqlClient.SqlClient, sql)));
      expect([...readTree(root, "good").lines.values()]).toContain("agent: next seat survives");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("stops the round on interruption instead of running another seat", () =>
  Effect.gen(function* () {
    const seen: string[] = [];
    const exit = yield* Effect.exit(runHistorySeatRound(["first", "next"], (id) => {
      seen.push(id);
      return Effect.interrupt;
    }));
    expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
    expect(seen).toEqual(["first"]);
  }),
);

it.effect("propagates interruption from the production seat compactor", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-interrupt-"));
    try {
      yield* sql`CREATE TABLE projection_threads (thread_id TEXT, model_selection_json TEXT)`;
      yield* sql`CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, role TEXT, text TEXT, created_at TEXT, is_streaming INTEGER)`;
      yield* sql`CREATE TABLE projection_thread_activities (activity_id TEXT, thread_id TEXT, kind TEXT, payload_json TEXT, created_at TEXT)`;
      yield* sql`INSERT INTO projection_threads VALUES ('first', '{"instanceId":"claudeAgent_test"}'), ('next', '{"instanceId":"claudeAgent_test"}')`;
      yield* sql`INSERT INTO projection_thread_messages VALUES ('one', 'first', 'assistant', ${"x".repeat(800)}, '2026-11-01T00:00:00Z', 0), ('two', 'next', 'assistant', 'must not run', '2026-11-01T00:00:01Z', 0)`;
      const failures = new Map<string, Map<number, number>>();
      const exit = yield* Effect.exit(runHistorySeatRound(["first", "next"], (seat) =>
        compactHistorySeat(root, seat, () => Effect.interrupt, failures).pipe(Effect.provideService(SqlClient.SqlClient, sql))));
      expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
      expect(readTree(root, "next").leaves).toHaveLength(0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("bounds a large backlog so another seat can be compacted in the same round", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-backlog-"));
    try {
      yield* sql`CREATE TABLE projection_threads (thread_id TEXT, model_selection_json TEXT)`;
      yield* sql`CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, role TEXT, text TEXT, created_at TEXT, is_streaming INTEGER)`;
      yield* sql`CREATE TABLE projection_thread_activities (activity_id TEXT, thread_id TEXT, kind TEXT, payload_json TEXT, created_at TEXT)`;
      yield* sql`INSERT INTO projection_threads VALUES ('seat-a', '{"instanceId":"claudeAgent_test"}'), ('seat-b', '{"instanceId":"claudeAgent_test"}')`;
      for (let i = 0; i < 80; i++)
        yield* sql`INSERT INTO projection_thread_messages VALUES (${`a-${i}`}, 'seat-a', 'assistant', ${`first seat ${i}`}, '2026-11-01T00:00:00Z', 0)`;
      yield* sql`INSERT INTO projection_thread_messages VALUES ('b-1', 'seat-b', 'assistant', 'second seat work', '2026-11-01T00:00:01Z', 0)`;
      const failures = new Map<string, Map<number, number>>();
      const step = (seat: string) => compactHistorySeat(root, seat, () => Effect.succeed("agent: merged"), failures).pipe(Effect.provideService(SqlClient.SqlClient, sql));
      const more = yield* runHistorySeatRound(["seat-a", "seat-b"], step);
      expect(more).toBe(true);
      expect(historyRoundDelay(more)).toBe("1 second");
      expect([...readTree(root, "seat-a").lines.values()].length).toBeLessThanOrEqual(32);
      expect([...readTree(root, "seat-b").lines.values()]).toContain("agent: second seat work");
      const empty = yield* runHistorySeatRound(["seat-b"], step);
      expect(empty).toBe(false);
      expect(historyRoundDelay(empty)).toBe("60 seconds");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("the live compactor reads configured seats and continues backlog on its scheduler", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-live-"));
    const seat = testSeats[0]!;
    try {
      fs.writeFileSync(path.join(root, "history-tree-seats.json"), `["${seat}"]`);
      yield* sql`CREATE TABLE projection_threads (thread_id TEXT, model_selection_json TEXT)`;
      yield* sql`CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, role TEXT, text TEXT, created_at TEXT, is_streaming INTEGER)`;
      yield* sql`CREATE TABLE projection_thread_activities (activity_id TEXT, thread_id TEXT, kind TEXT, payload_json TEXT, created_at TEXT)`;
      yield* sql`INSERT INTO projection_threads VALUES (${seat}, '{"instanceId":"claudeAgent_test"}')`;
      for (let i = 0; i < 80; i++) yield* sql`INSERT INTO projection_thread_messages VALUES (${`m-${i}`}, ${seat}, 'assistant', ${`message ${i}`}, '2026-11-01T00:00:00Z', 0)`;
      const generation = { generateHistoryLine: () => Effect.succeed({ line: "agent: merged" }) } as unknown as TextGeneration["Service"];
      yield* Effect.scoped(Effect.gen(function* () {
        yield* Layer.build(HistoryTreeCompactorLive.pipe(Layer.provideMerge(Layer.mergeAll(
          Layer.succeed(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: root }),
          Layer.succeed(SqlClient.SqlClient, sql),
          Layer.succeed(TextGeneration, generation),
        ))));
        for (let i = 0; i < 60; i++) yield* Effect.yieldNow;
        const initial = readTree(root, seat).lines.size;
        expect(initial).toBeGreaterThan(0);
        expect(initial).toBeLessThanOrEqual(32);
        yield* TestClock.adjust("1 second");
        expect(readTree(root, seat).lines.size).toBeGreaterThan(initial);
      }));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("the live scheduler advances a healthy seat through later rounds while another hangs", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-workers-"));
    const [slow, fast] = testSeats;
    try {
      fs.writeFileSync(path.join(root, "history-tree-seats.json"), `["${slow}","${fast}"]`);
      yield* sql`CREATE TABLE projection_threads (thread_id TEXT, model_selection_json TEXT)`;
      yield* sql`CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, role TEXT, text TEXT, created_at TEXT, is_streaming INTEGER)`;
      yield* sql`CREATE TABLE projection_thread_activities (activity_id TEXT, thread_id TEXT, kind TEXT, payload_json TEXT, created_at TEXT)`;
      yield* sql`INSERT INTO projection_threads VALUES (${slow}, '{"instanceId":"claudeAgent_slow"}'), (${fast}, '{"instanceId":"claudeAgent_fast"}')`;
      for (let i = 0; i < 80; i++) yield* sql`INSERT INTO projection_thread_messages VALUES (${`fast-${i}`}, ${fast}, 'assistant', ${"long ".repeat(120)}, '2026-11-01T00:00:00Z', 0)`;
      yield* sql`INSERT INTO projection_thread_messages VALUES ('slow-message', ${slow}, 'assistant', ${"slow ".repeat(120)}, '2026-11-01T00:00:00Z', 0)`;
      let slowStarted = false;
      let slowActive = 0;
      const generation = { generateHistoryLine: ({ modelSelection }: { modelSelection: { instanceId: string } }) =>
        modelSelection.instanceId === "claudeAgent_slow"
          ? Effect.sync(() => { slowStarted = true; slowActive++; }).pipe(Effect.andThen(Effect.never), Effect.ensuring(Effect.sync(() => { slowActive--; })))
          : Effect.succeed({ line: "agent: summary" }),
      } as unknown as TextGeneration["Service"];
      yield* Effect.scoped(Effect.gen(function* () {
        yield* Layer.build(HistoryTreeCompactorLive.pipe(Layer.provideMerge(Layer.mergeAll(
          Layer.succeed(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: root }),
          Layer.succeed(SqlClient.SqlClient, sql),
          Layer.succeed(TextGeneration, generation),
        ))));
        for (let i = 0; i < 60; i++) yield* Effect.yieldNow;
        expect(slowStarted).toBe(true);
        const first = readTree(root, fast!).lines.size;
        expect(first).toBeGreaterThan(0);
        yield* TestClock.adjust("1 second");
        for (let i = 0; i < 60; i++) yield* Effect.yieldNow;
        expect(readTree(root, fast!).lines.size).toBeGreaterThan(first);
        expect(slowActive).toBe(1);
        fs.writeFileSync(path.join(root, "history-tree-seats.json"), `["${fast}"]`);
        yield* TestClock.adjust("1 second");
        for (let i = 0; i < 60; i++) yield* Effect.yieldNow;
        expect(slowActive).toBe(0);
      }));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("the live scheduler bounds calls per seat and cleans them up on shutdown", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-limits-"));
    const active = new Map<string, number>();
    let maximum = 0;
    try {
      enableSeats(root);
      yield* sql`CREATE TABLE projection_threads (thread_id TEXT, model_selection_json TEXT)`;
      yield* sql`CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, role TEXT, text TEXT, created_at TEXT, is_streaming INTEGER)`;
      yield* sql`CREATE TABLE projection_thread_activities (activity_id TEXT, thread_id TEXT, kind TEXT, payload_json TEXT, created_at TEXT)`;
      for (const [index, seat] of testSeats.entries()) {
        const selection = `{"instanceId":"claudeAgent_${index}"}`;
        yield* sql`INSERT INTO projection_threads VALUES (${seat}, ${selection})`;
        for (let i = 0; i < 5; i++) yield* sql`INSERT INTO projection_thread_messages VALUES (${`${index}-${i}`}, ${seat}, 'assistant', ${"long ".repeat(120)}, '2026-11-01T00:00:00Z', 0)`;
      }
      const generation = { generateHistoryLine: ({ modelSelection }: { modelSelection: { instanceId: string } }) =>
        Effect.sync(() => {
          active.set(modelSelection.instanceId, (active.get(modelSelection.instanceId) ?? 0) + 1);
          maximum = Math.max(maximum, [...active.values()].reduce((a, b) => a + b, 0));
        }).pipe(Effect.andThen(Effect.never), Effect.ensuring(Effect.sync(() => {
          active.set(modelSelection.instanceId, (active.get(modelSelection.instanceId) ?? 1) - 1);
        }))),
      } as unknown as TextGeneration["Service"];
      yield* Effect.scoped(Effect.gen(function* () {
        yield* Layer.build(HistoryTreeCompactorLive.pipe(Layer.provideMerge(Layer.mergeAll(
          Layer.succeed(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: root }),
          Layer.succeed(SqlClient.SqlClient, sql), Layer.succeed(TextGeneration, generation),
        ))));
        for (let i = 0; i < 100; i++) yield* Effect.yieldNow;
        expect([...active.values()]).toEqual([2, 2, 2, 2]);
        expect(maximum).toBe(8);
      }));
      expect([...active.values()].every((count) => count === 0)).toBe(true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("keeps making progress when a source has too many IDs to fit", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-id-test-"));
    enableSeats(root);
    const seat = [...historyTreeSeats(root)][0]!;
    yield* sql`CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, role TEXT, text TEXT, created_at TEXT, is_streaming INTEGER)`;
    yield* sql`CREATE TABLE projection_thread_activities (activity_id TEXT, thread_id TEXT, kind TEXT, payload_json TEXT, created_at TEXT)`;
    const ids = Array.from(
      { length: 20 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    ).join(" ");
    yield* sql`INSERT INTO projection_thread_messages VALUES ('heavy', ${seat}, 'assistant', ${ids}, '2026-11-01T00:00:00Z', 0)`;
    yield* sql`INSERT INTO projection_thread_messages VALUES ('after', ${seat}, 'assistant', 'later item', '2026-11-02T00:00:00Z', 0)`;
    const result = yield* compactThread(root, seat, () =>
      Effect.succeed("agent: later item [IDs in source: zoom]"),
    );
    expect(result.messages).toBe(2);
    expect(historyTreeResume(root, seat)).toContain("IDs in source: zoom");
    expect(historyTreeResume(root, seat)).toContain("later item");
    fs.rmSync(root, { recursive: true, force: true });
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("retains summary text and propagates the zoom marker when identifiers overflow", () =>
  Effect.gen(function* () {
    const ids = Array.from({ length: 20 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`).join(" ");
    const source = `agent: customer needs help ${ids}`;
    const leaf = yield* buildLine("", { l: 0, i: 0 }, source, () => Effect.succeed("agent: customer needs help [IDs in source: zoom]"));
    expect(leaf).toContain("customer needs help");
    expect(leaf).toContain("[IDs in source: zoom]");
    expect(Buffer.byteLength(leaf)).toBeLessThanOrEqual(NODE_BYTES);
    const prompts: string[] = [];
    const merged = yield* buildLine("", { l: 1, i: 0 }, `${leaf}\nagent: ${"later ".repeat(120)}`, (prompt) => {
      prompts.push(prompt);
      return Effect.succeed(prompts.length === 1 ? "agent: customer needs help" : "agent: customer needs help [IDs in source: zoom]");
    });
    expect(prompts.length).toBeGreaterThan(1);
    expect(merged).toContain("customer needs help");
    expect(merged).toContain("[IDs in source: zoom]");
    const left = `agent: left detail ${ids}`;
    const right = `agent: right detail ${ids}`;
    const fallback = yield* buildLine("", { l: 1, i: 0 }, `${left}\n${right}`, () => Effect.succeed(""));
    expect(fallback).toContain("left detail");
    expect(fallback).toContain("right detail");
    expect(fallback).toContain("[IDs in source: zoom]");
  }),
);

it.effect("falls back to the answered source instead of reviving OPEN", () =>
  Effect.gen(function* () {
    const id = "tc-answer-20261103";
    const source = `human: OPEN ${id} approve?\nagent: ${id} answered approved ${"x".repeat(600)}`;
    const line = yield* buildLine("", { l: 1, i: 0 }, source, () => Effect.succeed(`human: OPEN ${id} approve?`));
    expect(line).not.toContain("OPEN");
    expect(line).not.toContain("IDs in source: zoom");
    expect(line).toContain(id);
  }),
);

it.effect("retains a generated summary when it omits an identifier", () =>
  Effect.gen(function* () {
    const source = `agent: report tc-unique-20261103 ${"x".repeat(600)}`;
    const line = yield* buildLine("", { l: 0, i: 0 }, source, () => Effect.succeed("agent: useful generated report"));
    expect(line).toContain("useful generated report");
    expect(line).toContain("[IDs in source: zoom]");
  }),
);

it.effect("does not retain OPEN when repeated generation failures force merge fallback", () =>
  Effect.gen(function* () {
    class Failed extends Data.TaggedError("Failed")<{}> {}
    const sql = yield* SqlClient.SqlClient;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-merge-failure-"));
    try {
      yield* sql`CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, role TEXT, text TEXT, created_at TEXT, is_streaming INTEGER)`;
      yield* sql`CREATE TABLE projection_thread_activities (activity_id TEXT, thread_id TEXT, kind TEXT, payload_json TEXT, created_at TEXT)`;
      yield* sql`INSERT INTO projection_thread_messages VALUES ('a', 'seat', 'user', ${`OPEN d-20 approve? ${"x".repeat(300)}`}, '2026-11-01T00:00:00Z', 0), ('b', 'seat', 'assistant', ${`d-20 answered approved ${"y".repeat(300)}`}, '2026-11-01T00:00:01Z', 0)`;
      const failures = new Map<number, number>();
      for (let i = 0; i < 3; i++) yield* compactThread(root, "seat", () => Effect.fail(new Failed()), failures).pipe(Effect.ignore);
      const tree = readTree(root, "seat");
      const merged = tree.lines.get(slot(1, 0));
      expect(merged).toBeDefined();
      expect(merged).toContain("answered");
      expect(merged).not.toContain("OPEN");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("opens a collapsed twelve-delivery range into valid zoomable parts", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-zoom-test-"));
    enableSeats(root);
    const seat = [...historyTreeSeats(root)][0]!;
    yield* sql`CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, role TEXT, text TEXT, created_at TEXT, is_streaming INTEGER)`;
    yield* sql`CREATE TABLE projection_thread_activities (activity_id TEXT, thread_id TEXT, kind TEXT, payload_json TEXT, created_at TEXT)`;
    for (let i = 0; i < 12; i++) {
      yield* sql`INSERT INTO projection_thread_messages VALUES (${`turnless-delivery:task:schedule:heartbeat:${i}:x`}, ${seat}, 'user', 'heartbeat', ${`2026-11-${String(i + 1).padStart(2, "0")}T00:00:00Z`}, 0)`;
    }
    yield* compactThread(root, seat, () => Effect.succeed("schedule: heartbeat"));
    expect(historyTreeResume(root, seat)).toContain("0+12|");
    const range = yield* historyTreeCommand(root, { invokingThreadId: seat } as never, {
      command: "history.zoom",
      id: 0,
      n: 12,
    });
    expect(range).toMatchObject({ lines: expect.stringContaining("0+8|") });
    expect((range as { lines: string }).lines).toContain("8+4|");
    const leaf = yield* historyTreeCommand(root, { invokingThreadId: seat } as never, {
      command: "history.zoom",
      id: 11,
      n: 1,
    });
    expect(leaf).toMatchObject({ text: expect.stringContaining("heartbeat") });
    fs.rmSync(root, { recursive: true, force: true });
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("closes answered markers consistently in zoomed summary lines", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-zoom-answer-"));
    try {
      enableSeats(root);
      const seat = testSeats[0]!;
      yield* sql`CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, role TEXT, text TEXT, created_at TEXT, is_streaming INTEGER)`;
      yield* sql`CREATE TABLE projection_thread_activities (activity_id TEXT, thread_id TEXT, kind TEXT, payload_json TEXT, created_at TEXT)`;
      yield* sql`INSERT INTO projection_thread_messages VALUES ('one', ${seat}, 'user', 'OPEN d-20 approve?', '2026-11-01T00:00:00Z', 0), ('two', ${seat}, 'assistant', 'considering', '2026-11-01T00:00:01Z', 0), ('three', ${seat}, 'assistant', 'd-20 answered approved', '2026-11-01T00:00:02Z', 0)`;
      yield* compactThread(root, seat, () => Effect.succeed("agent: answered"));
      const view = yield* historyTreeCommand(root, { invokingThreadId: seat } as never, { command: "history.view" });
      const zoom = yield* historyTreeCommand(root, { invokingThreadId: seat } as never, { command: "history.zoom", id: 0, n: 2 });
      expect((view as { view: string }).view).not.toContain("OPEN d-20");
      expect((zoom as { lines: string }).lines).not.toContain("OPEN d-20");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

describe("history tree sources", () => {
  it("labels messages by their source, not their text", () => {
    expect(messageKind("assistant", "assistant:1")).toEqual({ kind: "agent" });
    expect(messageKind("user", "turnless-delivery:messages:abc:1")).toEqual({ kind: "message" });
    expect(messageKind("user", "turnless-delivery:task:schedule:heartbeat:7:x")).toEqual({ kind: "schedule" });
    expect(messageKind("user", "turnless-delivery:task:turnless-x-20261031:3:y")).toEqual({
      kind: "task",
      taskId: "turnless-x-20261031",
    });
    expect(messageKind("user", "7c1b3f2e-0000-4000-8000-000000000000")).toEqual({ kind: "human" });
  });

  it("strips a history-tree view from a delivery", () => {
    const delivery =
      "Your notes (what you chose to remember; update them with notes.write):\n\nnote\n\n---\n\n" +
      "Your long memory (your whole conversation, oldest first; its latest word on a thing is the truth)\n\n<chat>\n0+1|10-31T09:00 human: hi\n</chat>\n\nhint history.view shows this view again.\n\n---\n\n" +
      "Turnless resume · x v2";
    expect(stripScaffolding(delivery)).toBe("[agent notes omitted]\n\n[view omitted]\n\nTurnless resume · x v2");
  });

  it("makes one leaf of a tool call and its result", () => {
    const payload = {
      status: "completed",
      data: {
        toolName: "mcp__t3-code__turnless",
        input: { request: { command: "task.dispose", id: "t1", outcome: "done" } },
        result: { content: [{ type: "text", text: '{"ok":true}' }, { type: "image" }] },
      },
    };
    const item = activityItem({ id: "a1", kind: "tool.completed", payload: JSON.stringify(payload), at: "x" });
    expect(item).toEqual({
      src: "a:a1",
      at: "x",
      kind: "tool",
      text: 'turnless {"command":"task.dispose","id":"t1","outcome":"done"}\necho: {"ok":true}\n[image]',
    });
    const compacted = activityItem({
      id: "a2",
      kind: "context-compaction",
      payload: JSON.stringify({ state: "compacted", beforeTokens: 900000, afterTokens: 40000 }),
      at: "y",
    });
    expect(compacted?.kind).toBe("system");
    expect(compacted?.text).toContain("900000 to 40000 tokens");
  });
});

it("245 S11 preserves each history kind when reading saved v2 leaves", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-kinds-"));
  try {
    const dir = path.join(root, "history-tree");
    fs.mkdirSync(dir);
    const leaves = KINDS.map((kind) => ({ src: `m:${kind}`, at: "2099-01-01", kind }));
    fs.writeFileSync(
      path.join(dir, "seat.v2.json"),
      JSON.stringify({
        version: 2,
        leaves,
        view: { parts: [], batch: false },
        seen: { parts: [], batch: false },
      }),
    );
    fs.writeFileSync(
      path.join(dir, "seat.v3.lines.jsonl"),
      KINDS.map((kind, i) => JSON.stringify({ l: 0, i, text: `${kind}: fixture` })).join("\n") +
        "\n",
    );
    const read = readTree(root, "seat");
    expect(read.leaves.map(({ kind }) => kind)).toEqual([...KINDS]);
    expect(KINDS.map((kind, i) => read.lines.get(slot(0, i)) === `${kind}: fixture`)).toEqual(
      KINDS.map(() => true),
    );
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});
