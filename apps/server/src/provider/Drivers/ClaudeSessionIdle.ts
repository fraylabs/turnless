// @effect-diagnostics nodeBuiltinImport:off
import * as path from "node:path";
import * as childProcess from "node:child_process";
import * as fs from "node:fs/promises";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";

const execFile = promisify(childProcess.execFile);

export interface ProcessIdentity {
  readonly pid: number;
  readonly ppid: number;
  readonly executable: string;
  readonly startedAt: string;
  /** Only queried for orphaned JS runtimes; undefined means unknown. */
  readonly cwd?: string;
}

/** Parse pid, parent pid, start time and executable name from ps; no arguments. */
export function parseProcessNames(output: string): ProcessIdentity[] | undefined {
  const lines = output.trim().split("\n");
  if (!output.trim() || lines.length > 100_000) return undefined;
  const result: ProcessIdentity[] = [];
  const pids = new Set<number>();
  for (const line of lines) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+?)\s*$/.exec(line);
    if (!match) return undefined;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid < 0 || pids.has(pid)) return undefined;
    pids.add(pid);
    const startedAt = match[3]!;
    if (!Number.isFinite(Date.parse(startedAt))) return undefined;
    result.push({ pid, ppid: Number(match[2]), startedAt, executable: match[4]! });
  }
  return result;
}

/**
 * Inventory process names and, only for orphaned JS runtimes, their cwd.
 * Failure or ambiguous output returns undefined and callers must skip repair.
 * The captured cwd is never logged.
 */
export async function readClaudeProcessInventory(onUnstable?: (blocker: ClaudeWriterBlocker) => void): Promise<ProcessIdentity[] | undefined> {
  if (process.platform !== "darwin") return undefined;
  try {
    // Bound the entire inventory, not just each of potentially many lsof calls.
    const signal = AbortSignal.timeout(10_000);
    const output = await execFile("/bin/ps", ["-axo", "pid=,ppid=,lstart=,comm="], {
      timeout: 5_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" }, signal,
    });
    if (output.stderr.trim()) return undefined;
    const parsed = parseProcessNames(output.stdout);
    if (!parsed) return undefined;
    // Each ps invocation observes itself with a different PID.
    const identities = parsed.filter((item) => path.basename(item.executable) !== "ps");
    for (let i = 0; i < identities.length; i++) {
      const item = identities[i]!;
      const executable = path.basename(item.executable).toLowerCase();
      if (item.ppid !== 1 || (executable !== "node" && executable !== "bun")) continue;
      try {
        const cwdResult = await execFile("/usr/sbin/lsof", ["-a", "-p", String(item.pid), "-d", "cwd", "-Fn"], {
          timeout: 5_000, maxBuffer: 64 * 1024, signal,
        });
        if (cwdResult.stderr.trim()) throw new Error("cwd inspection failed");
        const names = cwdResult.stdout.split("\n").filter((line) => line.startsWith("n")).map((line) => line.slice(1));
        if (names.length !== 1 || !path.isAbsolute(names[0]!)) throw new Error("cwd inspection incomplete");
        identities[i] = { ...item, cwd: await fs.realpath(names[0]!) };
      } catch {
        onUnstable?.({ pid: item.pid, commandClass: executable === "node" ? "node" : "bun", pathClass: "unknown-cwd" });
        return undefined;
      }
    }
    // A process entering, leaving or changing parent while cwd was inspected
    // makes the snapshot inconclusive; retry at a later startup.
    const after = await execFile("/bin/ps", ["-axo", "pid=,ppid=,lstart=,comm="], {
      timeout: 5_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" }, signal,
    });
    if (after.stderr.trim()) return undefined;
    const afterParsed = parseProcessNames(after.stdout);
    if (!afterParsed) return undefined;
    const afterIdentities = afterParsed.filter((item) => path.basename(item.executable) !== "ps");
    if (afterIdentities.length !== identities.length) return undefined;
    const prior = new Map(identities.map((item) => [item.pid, item]));
    if (prior.size !== identities.length) return undefined;
    for (const item of afterIdentities) {
      const earlier = prior.get(item.pid);
      if (!earlier || earlier.ppid !== item.ppid || earlier.executable !== item.executable || earlier.startedAt !== item.startedAt)
        return undefined;
    }
    return identities;
  } catch {
    return undefined;
  }
}

/**
 * Assess a complete process-name inventory captured before any sessions start.
 * Unknown inventories and orphan working directories are unsafe. Callers
 * query only process identities and orphan working directories, not arguments.
 * Paths are never returned or logged.
 */
export type ClaudeWriterAssessment = "ready" | "inventory-unstable" | "native-claude-outside-server" | "started-before-server" | "orphan-under-root";
export type ClaudeWriterBlocker = { readonly pid: number; readonly commandClass: "native-claude" | "node" | "bun"; readonly pathClass: "under-project-root" | "outside" | "unknown-cwd" };

export function assessClaudeWriters(input: {
  readonly inventory: readonly ProcessIdentity[] | undefined;
  readonly serverPid: number;
  readonly configuredExecutables: readonly string[];
  readonly projectRoots: readonly string[];
  readonly onBlocker?: (blocker: ClaudeWriterBlocker) => void;
}): ClaudeWriterAssessment {
  if (!input.inventory?.length || !Number.isSafeInteger(input.serverPid) || input.serverPid <= 0)
    return "inventory-unstable";
  if (!input.inventory.some((p) => p.pid === input.serverPid)) return "inventory-unstable";
  if (input.configuredExecutables.length === 0 || input.projectRoots.length === 0 ||
      input.projectRoots.some((root) => !path.isAbsolute(root))) return "inventory-unstable";
  const configuredNames = new Set(input.configuredExecutables.map((p) => path.basename(p).toLowerCase()));
  if ([...configuredNames].some((name) => !name || name === "ps")) return "inventory-unstable";
  const byPid = new Map(input.inventory.map((p) => [p.pid, p]));
  if (byPid.size !== input.inventory.length) return "inventory-unstable";
  const serverStart = Date.parse(byPid.get(input.serverPid)!.startedAt);
  if (!Number.isFinite(serverStart)) return "inventory-unstable";
  const descendantOfServer = (p: ProcessIdentity): boolean | undefined => {
    const seen = new Set<number>();
    let parent = p.ppid;
    while (parent !== 1 && parent !== 0) {
      if (parent === input.serverPid) return true;
      if (seen.has(parent)) return undefined;
      seen.add(parent);
      const ancestor = byPid.get(parent);
      if (!ancestor) return undefined;
      parent = ancestor.ppid;
    }
    return false;
  };
  for (const process of input.inventory) {
    if (!Number.isSafeInteger(process.pid) || process.pid < 0 ||
        !Number.isSafeInteger(process.ppid) || process.ppid < 0 || !process.executable)
      return "inventory-unstable";
    const executable = path.basename(process.executable).toLowerCase();
    const nativeClaude = executable === "claude" || (configuredNames.has(executable) && executable !== "node" && executable !== "bun");
    const commandClass = nativeClaude ? "native-claude" : executable === "node" ? "node" : executable === "bun" ? "bun" : undefined;
    const report = (pathClass: ClaudeWriterBlocker["pathClass"]) => {
      if (commandClass) input.onBlocker?.({ pid: process.pid, commandClass, pathClass });
    };
    if (nativeClaude && process.pid !== input.serverPid) {
      const descendant = descendantOfServer(process);
      const started = Date.parse(process.startedAt);
      // Same-second starts are ambiguous at ps's timestamp precision.
      if (descendant === false) { report("unknown-cwd"); return "native-claude-outside-server"; }
      if (descendant !== true || !Number.isFinite(started)) { report("unknown-cwd"); return "inventory-unstable"; }
      if (started <= serverStart) { report("unknown-cwd"); return "started-before-server"; }
    }
    if (process.pid === input.serverPid || (executable !== "node" && executable !== "bun")) continue;
    const descendant = descendantOfServer(process);
    if (descendant === undefined) { report("unknown-cwd"); return "inventory-unstable"; }
    if (descendant) {
      const started = Date.parse(process.startedAt);
      if (!Number.isFinite(started)) { report("unknown-cwd"); return "inventory-unstable"; }
      if (started <= serverStart) { report("unknown-cwd"); return "started-before-server"; }
    } else if (process.ppid === 1) {
      if (!process.cwd || !path.isAbsolute(process.cwd)) { report("unknown-cwd"); return "inventory-unstable"; }
      if (input.projectRoots.some((root) => {
        const relative = path.relative(root, process.cwd!);
        return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
      })) { report("under-project-root"); return "orphan-under-root"; }
    }
  }
  return "ready";
}

export const claudeWritersAbsent = (input: Parameters<typeof assessClaudeWriters>[0]): boolean =>
  assessClaudeWriters(input) === "ready";

/** PID 1 and an older start time suggest an old orphan; they do not prove its former parent. */
export function inspectClaudeWriterInventory(input: Parameters<typeof assessClaudeWriters>[0]): {
  reason: ClaudeWriterAssessment; blocker?: ClaudeWriterBlocker; possibleOldOrphan?: boolean;
} {
  const server = input.inventory?.find((item) => item.pid === input.serverPid);
  const serverStart = server ? Date.parse(server.startedAt) : NaN;
  const isPossibleOldOrphan = (item: ProcessIdentity) => item.ppid === 1 &&
    Number.isFinite(serverStart) && Number.isFinite(Date.parse(item.startedAt)) &&
    Date.parse(item.startedAt) < serverStart;
  const configuredNames = new Set(input.configuredExecutables.map((name) => path.basename(name).toLowerCase()));
  const priority = (item: ProcessIdentity) => {
    const executable = path.basename(item.executable).toLowerCase();
    const native = executable === "claude" || (configuredNames.has(executable) && executable !== "node" && executable !== "bun");
    return native && !isPossibleOldOrphan(item) ? 0 : isPossibleOldOrphan(item) ? 2 : 1;
  };
  // Inspect other native processes first so an external Claude refuses immediately
  // even when a different unsafe process appears earlier in the inventory.
  const inventory = input.inventory && [...input.inventory].sort((a, b) =>
    priority(a) - priority(b));
  let blocker: ClaudeWriterBlocker | undefined;
  const reason = assessClaudeWriters({ ...input, inventory, onBlocker: (value) => { blocker = value; input.onBlocker?.(value); } });
  const process = blocker && inventory?.find((item) => item.pid === blocker!.pid);
  return { reason, ...(blocker ? { blocker } : {}),
    ...(reason === "native-claude-outside-server" && process && isPossibleOldOrphan(process) ? { possibleOldOrphan: true } : {}) };
}

/** Retry only before session admission opens; every attempt must pass all checks. */
export async function waitForClaudeWritersAbsent(input: {
  readonly inspect: () => Promise<{ readonly reason: ClaudeWriterAssessment; readonly blocker?: ClaudeWriterBlocker; readonly possibleOldOrphan?: boolean }>;
  readonly wait?: () => Promise<unknown>;
  readonly now?: () => number;
}): Promise<{ readonly reason: ClaudeWriterAssessment; readonly attempts: number; readonly blocker?: ClaudeWriterBlocker }> {
  const wait = input.wait ?? (() => sleep(500));
  const now = input.now ?? Date.now;
  const deadline = now() + 15_000;
  // Older native children can take several seconds to exit after the old app.
  // Preserve the shorter refusal for other uncertainty or unsafe writers.
  for (let attempts = 1; attempts <= 31; attempts++) {
    const assessment = await input.inspect();
    const { possibleOldOrphan, ...result } = assessment;
    if (assessment.reason === "ready" || attempts === 31 || now() >= deadline ||
        (assessment.reason === "native-claude-outside-server" && !possibleOldOrphan) ||
        (attempts >= 3 && assessment.reason !== "native-claude-outside-server"))
      return { ...result, attempts };
    await wait();
  }
  throw new Error("Unreachable inventory retry state.");
}
