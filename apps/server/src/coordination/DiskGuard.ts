// @effect-diagnostics nodeBuiltinImport:off
// Disk guard: how much scratch each seat keeps, and what to do about it. The walk and the
// free-space read are injected so tests use fake trees; TaskDelivery runs a check off the
// tick and applies the actions it returns.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  DISK_CLEAR_FREE_BYTES,
  DISK_LOW_FREE_BYTES,
  DISK_RENOTIFY_MS,
  DISK_SEAT_SOFT_QUOTA_BYTES,
} from "@t3tools/contracts";

export interface ScratchEntry {
  /** Apparent size in bytes; directories are walked, not counted. */
  readonly size: number;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
}

/** The filesystem calls the walk makes. Never follows a symlink. */
export interface ScratchFs {
  readonly lstat: (path: string) => Promise<ScratchEntry>;
  readonly readdir: (path: string) => Promise<ReadonlyArray<string>>;
}

export const nodeScratchFs: ScratchFs = {
  lstat: async (path) => {
    const stat = await NodeFS.promises.lstat(path);
    return {
      size: stat.size,
      isDirectory: stat.isDirectory(),
      isSymbolicLink: stat.isSymbolicLink(),
    };
  },
  readdir: (path) => NodeFS.promises.readdir(path),
};

/**
 * Bytes under one scratch folder. A walk that runs past its time budget stops and
 * reports `complete: false`; the bytes are then a lower bound.
 */
export const measureScratch = async (
  folder: string,
  options: { readonly fs: ScratchFs; readonly budgetMs: number; readonly now: () => number },
): Promise<{ readonly bytes: number; readonly complete: boolean }> => {
  const deadline = options.now() + options.budgetMs;
  let bytes = 0;
  let complete = true;
  const pending = [folder];
  while (pending.length > 0) {
    if (options.now() > deadline) {
      complete = false;
      break;
    }
    const path = pending.pop()!;
    let entry: ScratchEntry;
    try {
      entry = await options.fs.lstat(path);
    } catch {
      continue;
    }
    if (entry.isDirectory && !entry.isSymbolicLink) {
      let names: ReadonlyArray<string>;
      try {
        names = await options.fs.readdir(path);
      } catch {
        continue;
      }
      for (const name of names) pending.push(NodePath.join(path, name));
    } else {
      bytes += entry.size;
    }
  }
  return { bytes, complete };
};

/**
 * The roster seat a scratch folder belongs to. Folders are named by the full thread ID,
 * or, in older installs, its first 8 characters. Ambiguous or unknown names map to null.
 */
export const seatForFolder = (folder: string, threadIds: ReadonlyArray<string>): string | null => {
  if (threadIds.includes(folder)) return folder;
  if (folder.length !== 8) return null;
  const matches = threadIds.filter((id) => id.startsWith(folder));
  return matches.length === 1 ? matches[0]! : null;
};

/** The n seats holding the most scratch, heaviest first; ties broken by ID. */
export const heaviestSeats = (
  usage: ReadonlyMap<string, number>,
  n = 3,
): Array<{ readonly threadId: string; readonly bytes: number }> =>
  [...usage]
    .filter(([, bytes]) => bytes > 0)
    .toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, n)
    .map(([threadId, bytes]) => ({ threadId, bytes }));

export interface DiskSample {
  readonly now: number;
  /** Free bytes on the smallest volume holding a workspace. */
  readonly freeBytes: number;
  /** Scratch bytes per seat. A seat with no folder is absent. */
  readonly usage: ReadonlyMap<string, number>;
  /** Each seat's reporting manager seat ID; null or "owner" when none is a seat. */
  readonly reportsTo: ReadonlyMap<string, string | null>;
  readonly administrators: ReadonlyArray<string>;
}

export type DiskAction =
  | {
      readonly kind: "seat-over-quota";
      readonly threadId: string;
      /** The seat, then its manager when it is a seat. */
      readonly recipients: ReadonlyArray<string>;
      readonly bytes: number;
    }
  | {
      readonly kind: "low-disk";
      readonly freeBytes: number;
      readonly administrators: ReadonlyArray<string>;
      readonly heaviest: ReadonlyArray<{ readonly threadId: string; readonly bytes: number }>;
    }
  | { readonly kind: "low-disk-cleared"; readonly freeBytes: number };

export interface DiskState {
  readonly low: boolean;
  readonly freeBytes: number | null;
  readonly lowSince: number | null;
  /** Seats whose new task starts wait: over quota while the disk is low. */
  readonly held: ReadonlyArray<string>;
}

export class DiskGuard {
  private readonly lastNotified = new Map<string, number>();
  private low = false;
  private lowSince: number | null = null;
  private freeBytes: number | null = null;
  private held = new Set<string>();

  /** Applies one sample and returns what to send or change. Idempotent between changes. */
  evaluate(sample: DiskSample): DiskAction[] {
    const actions: DiskAction[] = [];
    this.freeBytes = sample.freeBytes;

    for (const [threadId, bytes] of sample.usage) {
      if (bytes <= DISK_SEAT_SOFT_QUOTA_BYTES) {
        this.lastNotified.delete(threadId);
        continue;
      }
      const last = this.lastNotified.get(threadId);
      if (last !== undefined && sample.now - last < DISK_RENOTIFY_MS) continue;
      this.lastNotified.set(threadId, sample.now);
      const manager = sample.reportsTo.get(threadId) ?? null;
      const recipients = [threadId];
      if (manager && manager !== "owner" && manager !== threadId) recipients.push(manager);
      actions.push({ kind: "seat-over-quota", threadId, recipients, bytes });
    }
    for (const threadId of [...this.lastNotified.keys()])
      if (!sample.usage.has(threadId)) this.lastNotified.delete(threadId);

    if (!this.low && sample.freeBytes < DISK_LOW_FREE_BYTES) {
      this.low = true;
      this.lowSince = sample.now;
      actions.push({
        kind: "low-disk",
        freeBytes: sample.freeBytes,
        administrators: [...sample.administrators],
        heaviest: heaviestSeats(sample.usage, 3),
      });
    } else if (this.low && sample.freeBytes > DISK_CLEAR_FREE_BYTES) {
      this.low = false;
      this.lowSince = null;
      actions.push({ kind: "low-disk-cleared", freeBytes: sample.freeBytes });
    }

    this.held = new Set(
      this.low
        ? [...sample.usage]
            .filter(([, bytes]) => bytes > DISK_SEAT_SOFT_QUOTA_BYTES)
            .map(([threadId]) => threadId)
        : [],
    );
    return actions;
  }

  /** True only while the disk is low and this seat is over quota. Holds new task starts. */
  holds(threadId: string): boolean {
    return this.held.has(threadId);
  }

  /** Rechecking an alert can discover a prune since the full sweep sampled this seat. */
  confirmOverQuota(threadId: string, bytes: number): boolean {
    if (bytes > DISK_SEAT_SOFT_QUOTA_BYTES) return true;
    this.lastNotified.delete(threadId);
    this.held.delete(threadId);
    return false;
  }

  state(): DiskState {
    return {
      low: this.low,
      freeBytes: this.freeBytes,
      lowSince: this.lowSince,
      held: [...this.held],
    };
  }
}

/** The one-line health message for a low disk. */
export const lowDiskCause = (freeBytes: number): string =>
  `Disk low: ${formatGb(freeBytes)} GB free. New tasks for agents over ${formatGb(DISK_SEAT_SOFT_QUOTA_BYTES)} GB of scratch wait until space frees up.`;

export const formatGb = (bytes: number): string => (bytes / 1_000_000_000).toFixed(1);
