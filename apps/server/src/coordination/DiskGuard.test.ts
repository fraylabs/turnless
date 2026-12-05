import { describe, expect, it } from "vite-plus/test";
import {
  DISK_CHECK_INTERVAL_MS,
  DISK_CLEAR_FREE_BYTES,
  DISK_LOW_FREE_BYTES,
  DISK_RENOTIFY_MS,
  DISK_SEAT_SOFT_QUOTA_BYTES,
} from "@t3tools/contracts";
import {
  DiskGuard,
  heaviestSeats,
  measureScratch,
  seatForFolder,
  type DiskSample,
  type ScratchEntry,
  type ScratchFs,
} from "./DiskGuard.ts";

const GB = 1_000_000_000;
const HOUR = 60 * 60_000;
const ROOM = 100 * GB;

const sample = (overrides: Partial<DiskSample> = {}): DiskSample => ({
  now: 0,
  freeBytes: ROOM,
  usage: new Map(),
  reportsTo: new Map(),
  administrators: ["admin-1"],
  ...overrides,
});

describe("DiskGuard thresholds", () => {
  it("uses the agreed numbers", () => {
    expect(DISK_SEAT_SOFT_QUOTA_BYTES).toBe(10 * GB);
    expect(DISK_LOW_FREE_BYTES).toBe(25 * GB);
    expect(DISK_CLEAR_FREE_BYTES).toBe(30 * GB);
    expect(DISK_CHECK_INTERVAL_MS).toBe(10 * 60_000);
    expect(DISK_RENOTIFY_MS).toBe(24 * HOUR);
  });
});

describe("seat over quota", () => {
  it("notifies the seat and its manager once, then again at most every 24 hours", () => {
    const guard = new DiskGuard();
    const usage = new Map([["seat-a", 11 * GB]]);
    const reportsTo = new Map([["seat-a", "boss"]]);

    const first = guard.evaluate(sample({ now: 0, usage, reportsTo }));
    expect(first).toEqual([
      {
        kind: "seat-over-quota",
        threadId: "seat-a",
        recipients: ["seat-a", "boss"],
        bytes: 11 * GB,
      },
    ]);

    expect(guard.evaluate(sample({ now: HOUR, usage, reportsTo }))).toEqual([]);
    expect(guard.evaluate(sample({ now: DISK_RENOTIFY_MS - 1, usage, reportsTo }))).toEqual([]);
    const again = guard.evaluate(sample({ now: DISK_RENOTIFY_MS, usage, reportsTo }));
    expect(again.map((action) => action.kind)).toEqual(["seat-over-quota"]);
  });

  it("does not send to the owner or to a missing manager", () => {
    const guard = new DiskGuard();
    const usage = new Map([
      ["seat-a", 11 * GB],
      ["seat-b", 12 * GB],
    ]);
    const reportsTo = new Map<string, string | null>([
      ["seat-a", "owner"],
      ["seat-b", null],
    ]);
    const actions = guard.evaluate(sample({ usage, reportsTo }));
    expect(actions).toEqual([
      { kind: "seat-over-quota", threadId: "seat-a", recipients: ["seat-a"], bytes: 11 * GB },
      { kind: "seat-over-quota", threadId: "seat-b", recipients: ["seat-b"], bytes: 12 * GB },
    ]);
  });

  it("notifies again after a seat drops under quota and goes back over", () => {
    const guard = new DiskGuard();
    guard.evaluate(sample({ now: 0, usage: new Map([["seat-a", 11 * GB]]) }));
    guard.evaluate(sample({ now: HOUR, usage: new Map([["seat-a", 1 * GB]]) }));
    const back = guard.evaluate(sample({ now: 2 * HOUR, usage: new Map([["seat-a", 11 * GB]]) }));
    expect(back.map((action) => action.kind)).toEqual(["seat-over-quota"]);
  });

  it("treats exactly the soft quota as within it", () => {
    const guard = new DiskGuard();
    const actions = guard.evaluate(
      sample({ usage: new Map([["seat-a", DISK_SEAT_SOFT_QUOTA_BYTES]]) }),
    );
    expect(actions).toEqual([]);
  });
});

describe("low disk", () => {
  it("alerts once per episode, with the three heaviest seats", () => {
    const guard = new DiskGuard();
    const usage = new Map([
      ["s1", 2 * GB],
      ["s2", 9 * GB],
      ["s3", 5 * GB],
      ["s4", 7 * GB],
    ]);
    const first = guard.evaluate(sample({ now: 0, freeBytes: 24 * GB, usage }));
    expect(first).toContainEqual({
      kind: "low-disk",
      freeBytes: 24 * GB,
      administrators: ["admin-1"],
      heaviest: [
        { threadId: "s2", bytes: 9 * GB },
        { threadId: "s4", bytes: 7 * GB },
        { threadId: "s3", bytes: 5 * GB },
      ],
    });
    expect(guard.state().low).toBe(true);

    const later = guard.evaluate(sample({ now: HOUR, freeBytes: 20 * GB, usage }));
    expect(later.filter((action) => action.kind === "low-disk")).toEqual([]);
  });

  it("holds while free space sits between 25 and 30 GB, and clears only above 30 GB", () => {
    const guard = new DiskGuard();
    guard.evaluate(sample({ freeBytes: 20 * GB }));
    expect(guard.state().low).toBe(true);

    // Recovering into the band keeps the episode open: no second alert on a dip.
    expect(guard.evaluate(sample({ freeBytes: 28 * GB }))).toEqual([]);
    expect(guard.state().low).toBe(true);

    expect(guard.evaluate(sample({ freeBytes: DISK_CLEAR_FREE_BYTES }))).toEqual([]);
    expect(guard.state().low).toBe(true);

    expect(guard.evaluate(sample({ freeBytes: 31 * GB }))).toEqual([
      { kind: "low-disk-cleared", freeBytes: 31 * GB },
    ]);
    expect(guard.state().low).toBe(false);

    // A fresh dip below 25 GB is a new episode and alerts again.
    const again = guard.evaluate(sample({ freeBytes: 24 * GB }));
    expect(again.map((action) => action.kind)).toEqual(["low-disk"]);
  });

  it("does not alert while free space stays at or above 25 GB", () => {
    const guard = new DiskGuard();
    expect(guard.evaluate(sample({ freeBytes: DISK_LOW_FREE_BYTES }))).toEqual([]);
    expect(guard.state().low).toBe(false);
  });
});

describe("holding new starts", () => {
  it("holds only over-quota seats, and only while the disk is low", () => {
    const guard = new DiskGuard();
    const usage = new Map([
      ["big", 12 * GB],
      ["small", 1 * GB],
    ]);

    guard.evaluate(sample({ freeBytes: ROOM, usage }));
    expect(guard.holds("big")).toBe(false);

    guard.evaluate(sample({ freeBytes: 10 * GB, usage }));
    expect(guard.holds("big")).toBe(true);
    expect(guard.holds("small")).toBe(false);
    expect(guard.state().held).toEqual(["big"]);

    guard.evaluate(sample({ freeBytes: 40 * GB, usage }));
    expect(guard.holds("big")).toBe(false);
  });

  it("releases a seat once its scratch drops under quota while still low", () => {
    const guard = new DiskGuard();
    guard.evaluate(sample({ freeBytes: 10 * GB, usage: new Map([["big", 12 * GB]]) }));
    expect(guard.holds("big")).toBe(true);
    guard.evaluate(sample({ freeBytes: 10 * GB, usage: new Map([["big", 3 * GB]]) }));
    expect(guard.holds("big")).toBe(false);
  });
});

describe("heaviestSeats", () => {
  it("returns the largest first, skips empty folders, breaks ties by ID", () => {
    expect(
      heaviestSeats(
        new Map([
          ["b", 5],
          ["a", 5],
          ["c", 0],
          ["d", 9],
          ["e", 1],
        ]),
        3,
      ),
    ).toEqual([
      { threadId: "d", bytes: 9 },
      { threadId: "a", bytes: 5 },
      { threadId: "b", bytes: 5 },
    ]);
  });
});

describe("seatForFolder", () => {
  const ids = ["019e1a2b-aaaa-7000-8000-000000000001", "019e9f00-bbbb-7000-8000-000000000002"];

  it("matches a full thread ID", () => {
    expect(seatForFolder(ids[0]!, ids)).toBe(ids[0]);
  });

  it("maps an 8-character prefix to its one seat", () => {
    expect(seatForFolder("019e9f00", ids)).toBe(ids[1]);
  });

  it("refuses an ambiguous prefix and unknown names", () => {
    const shared = ["abcdef12-1", "abcdef12-2"];
    expect(seatForFolder("abcdef12", shared)).toBeNull();
    expect(seatForFolder("ffffffff", ids)).toBeNull();
    expect(seatForFolder("019e1a", ids)).toBeNull();
  });
});

// A fake tree: directories map to their children, files to their size.
const fakeFs = (
  tree: Record<string, number | "symlink" | Record<string, unknown>>,
): ScratchFs & { readonly reads: string[] } => {
  const reads: string[] = [];
  const entryAt = (path: string): unknown => {
    let node: unknown = tree;
    for (const part of path.split("/").filter(Boolean)) {
      if (typeof node !== "object" || node === null || !(part in node)) return undefined;
      node = (node as Record<string, unknown>)[part];
    }
    return node;
  };
  return {
    reads,
    lstat: async (path): Promise<ScratchEntry> => {
      reads.push(path);
      const node = entryAt(path);
      if (node === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      if (node === "symlink") return { size: 0, isDirectory: false, isSymbolicLink: true };
      if (typeof node === "number")
        return { size: node, isDirectory: false, isSymbolicLink: false };
      return { size: 4096, isDirectory: true, isSymbolicLink: false };
    },
    readdir: async (path) => {
      const node = entryAt(path);
      if (typeof node !== "object" || node === null) throw new Error("ENOTDIR");
      return Object.keys(node);
    },
  };
};

describe("measureScratch", () => {
  it("sums file sizes under a folder without following symlinks", async () => {
    const fs = fakeFs({
      scratch: {
        build: { "out.bin": 3 * GB, "obj.o": 2 * GB },
        "notes.txt": 10,
        loop: "symlink",
      },
    });
    const result = await measureScratch("scratch", { fs, budgetMs: 1_000, now: () => 0 });
    expect(result).toEqual({ bytes: 5 * GB + 10, complete: true });
  });

  it("stops at the time budget and reports the bytes as a lower bound", async () => {
    const fs = fakeFs({ scratch: { a: 1, b: 2, c: 4 } });
    let clock = 0;
    const result = await measureScratch("scratch", {
      fs,
      budgetMs: 10,
      now: () => {
        clock += 6;
        return clock;
      },
    });
    expect(result.complete).toBe(false);
    expect(result.bytes).toBeLessThan(7);
  });

  it("returns zero for a missing folder", async () => {
    const fs = fakeFs({});
    expect(await measureScratch("gone", { fs, budgetMs: 1_000, now: () => 0 })).toEqual({
      bytes: 0,
      complete: true,
    });
  });
});
