import { describe, expect, it } from "vite-plus/test";
import { assessClaudeWriters, inspectClaudeWriterInventory, claudeWritersAbsent, parseProcessNames, waitForClaudeWritersAbsent, type ProcessIdentity } from "./ClaudeSessionIdle.ts";

describe("Claude writer inventory", () => {
  const old = "Wed Nov  4 20:00:00 2026";
  const start = "Wed Nov  4 20:01:00 2026";
  const later = "Wed Nov  4 20:01:01 2026";
  const server: ProcessIdentity = { pid: 10, ppid: 1, executable: "/bin/server", startedAt: start };
  const proc = (pid: number, ppid: number, executable: string, startedAt = later): ProcessIdentity => ({ pid, ppid, executable, startedAt });
  const input = { serverPid: 10, configuredExecutables: ["/opt/claude-v2/claude"], projectRoots: ["/seats/work"] };

  it("parses bounded metadata and rejects malformed or duplicate inventories", () => {
    expect(parseProcessNames("")).toBeUndefined();
    expect(parseProcessNames(`10 1 ${start} /bin/server\nmissing fields`)).toBeUndefined();
    expect(parseProcessNames(`10 1 ${start} /bin/server\n10 1 ${start} /bin/server`)).toBeUndefined();
    expect(parseProcessNames(`0 0 ${old} kernel_task\n10 1 ${start} /bin/server`)).toEqual([proc(0, 0, "kernel_task", old), server]);
  });

  it("accepts new native and JS probes descended from the server", () => {
    expect(claudeWritersAbsent({ ...input, inventory: [server, proc(11, 10, "/opt/claude-v2/claude"), proc(12, 10, "/bin/node")] })).toBe(true);
  });

  it("retries an unstable inventory but never accepts a persistent unsafe writer", async () => {
    const outcomes = [{ reason: "inventory-unstable" }, { reason: "ready" }] as const;
    let index = 0;
    let waits = 0;
    expect(await waitForClaudeWritersAbsent({ inspect: async () => outcomes[index++]!, wait: async () => { waits++; } })).toEqual({ reason: "ready", attempts: 2 });
    expect(waits).toBe(1);
    let inspections = 0;
    expect(await waitForClaudeWritersAbsent({ inspect: async () => { inspections++; return { reason: "orphan-under-root" }; }, wait: async () => {} })).toEqual({ reason: "orphan-under-root", attempts: 3 });
    expect(inspections).toBe(3);
  });

  it("refuses a native writer that remains beyond the bounded wait", async () => {
    let elapsed = 0;
    const result = await waitForClaudeWritersAbsent({
      now: () => elapsed, wait: async () => { elapsed += 500; },
      inspect: async () => inspectClaudeWriterInventory({ ...input, inventory: [server, proc(11, 1, "/bin/claude", old)] }),
    });
    expect(result).toMatchObject({ reason: "native-claude-outside-server", attempts: 31 });
    expect(elapsed).toBe(15_000);
  });

  it("refuses other external native Claude immediately, even beside an old orphan", async () => {
    const inventory = [server, { ...proc(30, 1, "/bin/node"), cwd: "/seats/work/project" }, proc(11, 1, "/bin/claude", old), proc(12, 20, "/bin/claude", old), proc(20, 1, "/bin/other", old)];
    let waits = 0;
    const result = await waitForClaudeWritersAbsent({
      inspect: async () => inspectClaudeWriterInventory({ ...input, inventory }),
      wait: async () => { waits++; },
    });
    expect(result).toMatchObject({ reason: "native-claude-outside-server", attempts: 1, blocker: { pid: 12 } });
    expect(waits).toBe(0);
    const recentOrphan = await waitForClaudeWritersAbsent({ inspect: async () => inspectClaudeWriterInventory({ ...input, inventory: [server, proc(11, 1, "/bin/claude", start)] }) });
    expect(recentOrphan.attempts).toBe(1);
  });

  it("classifies native and orphan blockers without returning process details", () => {
    const blockers: unknown[] = [];
    const onBlocker = (value: unknown) => blockers.push(value);
    expect(assessClaudeWriters({ ...input, onBlocker, inventory: [server, proc(11, 1, "/opt/claude-v1/claude", old)] })).toBe("native-claude-outside-server");
    expect(assessClaudeWriters({ ...input, onBlocker, inventory: [server, { ...proc(30, 1, "/bin/node"), cwd: "/seats/work/project" }] })).toBe("orphan-under-root");
    expect(assessClaudeWriters({ ...input, onBlocker, inventory: [server, proc(12, 10, "/bin/bun", old)] })).toBe("started-before-server");
    expect(blockers).toEqual([
      { pid: 11, commandClass: "native-claude", pathClass: "unknown-cwd" },
      { pid: 30, commandClass: "node", pathClass: "under-project-root" },
      { pid: 12, commandClass: "bun", pathClass: "unknown-cwd" },
    ]);
    expect(assessClaudeWriters({ ...input, inventory: undefined })).toBe("inventory-unstable");
  });

  it("refuses ambiguous, old or orphaned Claude writers", () => {
    expect(claudeWritersAbsent({ ...input, inventory: undefined })).toBe(false);
    for (const candidate of [proc(11, 10, "/bin/claude", old), proc(11, 10, "/bin/claude", start), proc(11, 1, "/opt/claude-v1/claude", later), proc(11, 10, "/bin/node", start)]) {
      expect(claudeWritersAbsent({ ...input, inventory: [server, candidate] })).toBe(false);
    }
    expect(claudeWritersAbsent({ ...input, inventory: [{ ...server, startedAt: "unknown" }] })).toBe(false);
  });

  it("ignores other applications but checks orphan runtime working directories", () => {
    expect(claudeWritersAbsent({ ...input, inventory: [server, proc(30, 22, "/bin/node"), proc(22, 1, "/bin/other")] })).toBe(true);
    expect(claudeWritersAbsent({ ...input, inventory: [server, { ...proc(30, 1, "/bin/node"), cwd: "/seats/work/project" }] })).toBe(false);
    expect(claudeWritersAbsent({ ...input, inventory: [server, proc(30, 1, "/bin/node")] })).toBe(false);
    expect(claudeWritersAbsent({ ...input, inventory: [server, { ...proc(30, 1, "/bin/node"), cwd: "/elsewhere" }] })).toBe(true);
  });

  it("refuses incomplete ancestry and accepts a complete idle inventory", () => {
    expect(claudeWritersAbsent({ ...input, inventory: [server, proc(20, 99, "/bin/node")] })).toBe(false);
    expect(claudeWritersAbsent({ ...input, inventory: [server, proc(0, 0, "kernel_task", old), proc(2, 1, "/usr/bin/other", old)] })).toBe(true);
  });
});
