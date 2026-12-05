// @effect-diagnostics nodeBuiltinImport:off
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ServerSettings } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  publishClaudeSessionArtifacts,
  recoverClaudeSessionArtifacts,
  stageClaudeSessionArtifacts,
  materializeClaudeSessionArtifacts,
  resolveClaudeSessionArtifactLink,
  repairClaudeSessionArtifactLink,
  repairClaudeSessionsAtStartup,
} from "./ClaudeSessionArtifacts.ts";
import { claudeProjectKey } from "./ClaudeShadowHome.ts";
import { prepareClaudeSessionDirectoriesAtStartup, runGuardedClaudeSessionRepair } from "./ClaudeSessionStartup.ts";
import { inspectClaudeWriterInventory } from "./ClaudeSessionIdle.ts";

describe("staging Claude session artifacts", () => {
  it("leaves a session link untouched when a native Claude writer remains", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "claude-persistent-writer-")));
    try {
      const cwd = path.join(root, "workspace");
      await fs.mkdir(cwd);
      const key = claudeProjectKey(cwd);
      const source = path.join(root, "source"), own = path.join(root, "own");
      const original = path.join(source, "projects", key), target = path.join(own, "projects", key);
      await fs.mkdir(path.join(original, "session-1"), { recursive: true });
      await fs.mkdir(target, { recursive: true });
      await fs.writeFile(path.join(original, "session-1.jsonl"), "synthetic");
      await fs.symlink(path.join(original, "session-1.jsonl"), path.join(target, "session-1.jsonl"));
      await fs.symlink(path.join(original, "session-1"), path.join(target, "session-1"));
      let elapsed = 0;
      const server = { pid: 10, ppid: 1, executable: "/bin/server", startedAt: "Wed Nov  4 20:01:00 2026" };
      const writer = { pid: 11, ppid: 1, executable: "/bin/claude", startedAt: "Wed Nov  4 20:00:00 2026" };
      const result = await runGuardedClaudeSessionRepair({
        configDirs: [source, own], workspaces: [cwd], now: () => elapsed,
        wait: async () => { elapsed += 500; },
        inspect: async (roots) => inspectClaudeWriterInventory({ serverPid: 10, projectRoots: roots, configuredExecutables: ["claude"], inventory: [server, writer] }),
      });
      expect(result).toMatchObject({ repaired: 0, idle: false, reason: "native-claude-outside-server" });
      expect((await fs.lstat(path.join(target, "session-1"))).isSymbolicLink()).toBe(true);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  it("repairs after an old Claude process exits several seconds into startup", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "claude-old-writer-")));
    try {
      const cwd = path.join(root, "workspace");
      await fs.mkdir(cwd);
      const key = claudeProjectKey(cwd);
      const source = path.join(root, "source"), own = path.join(root, "own");
      const original = path.join(source, "projects", key), target = path.join(own, "projects", key);
      await fs.mkdir(path.join(original, "session-1"), { recursive: true });
      await fs.mkdir(target, { recursive: true });
      await fs.writeFile(path.join(original, "session-1.jsonl"), "synthetic");
      await fs.writeFile(path.join(original, "session-1", "result"), "fixture");
      await fs.symlink(path.join(original, "session-1.jsonl"), path.join(target, "session-1.jsonl"));
      await fs.symlink(path.join(original, "session-1"), path.join(target, "session-1"));
      let elapsed = 0;
      const server = { pid: 10, ppid: 1, executable: "/bin/server", startedAt: "Wed Nov  4 20:01:00 2026" };
      const old = { pid: 11, ppid: 1, executable: "/bin/claude", startedAt: "Wed Nov  4 20:00:00 2026" };
      const result = await runGuardedClaudeSessionRepair({
        configDirs: [source, own], workspaces: [cwd], now: () => elapsed,
        wait: async () => { elapsed += 500; },
        inspect: async (roots) => inspectClaudeWriterInventory({ serverPid: 10, projectRoots: roots, configuredExecutables: ["claude"], inventory: elapsed < 3000 ? [server, old] : [server] }),
      });
      expect(result).toMatchObject({ repaired: 1, idle: true, reason: "ready", attempts: 7 });
      expect((await fs.lstat(path.join(target, "session-1"))).isDirectory()).toBe(true);
      expect(await fs.readFile(path.join(target, "session-1", "result"), "utf8")).toBe("fixture");
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  it("does not use hard links for symlink publication or recovery", async () => {
    const source = await fs.readFile(new URL("./ClaudeSessionArtifacts.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/\bfs\.link\s*\(/);
  });
  it("ignores non-session links without counting a failure", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "claude-memory-link-")));
    try {
      const cwd = path.join(root, "workspace");
      const configDir = path.join(root, "config");
      const project = path.join(configDir, "projects", claudeProjectKey(cwd));
      await fs.mkdir(project, { recursive: true });
      await fs.mkdir(path.join(root, "memory"));
      await fs.symlink(path.join(root, "memory"), path.join(project, "memory"));
      expect(await repairClaudeSessionsAtStartup({ configDirs: [configDir], workspaces: [cwd], acquireIdle: async () => async () => {} }))
        .toEqual({ repaired: 0, skipped: 0, idle: true });
      expect((await fs.lstat(path.join(project, "memory"))).isSymbolicLink()).toBe(true);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  it("counts bounded stage and errno when a candidate link cannot resolve", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "claude-skip-reason-")));
    try {
      const cwd = path.join(root, "workspace");
      const configDir = path.join(root, "config");
      const project = path.join(configDir, "projects", claudeProjectKey(cwd));
      await fs.mkdir(project, { recursive: true });
      await fs.writeFile(path.join(project, "session-1.jsonl"), "synthetic");
      await fs.symlink(path.join(root, "missing"), path.join(project, "session-1"));
      const result = await repairClaudeSessionsAtStartup({ configDirs: [configDir], workspaces: [cwd], acquireIdle: async () => async () => {} });
      expect(result).toEqual({ repaired: 0, skipped: 1, idle: true, skipCounts: [{ stage: "resolve-link", code: "ENOENT", count: 1 }] });
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  it.skipIf(process.platform !== "linux")("reaches the startup inventory when another workspace is missing", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "claude-missing-workspace-")));
    try {
      const settings = { providerInstances: {}, providers: {} } as unknown as ServerSettings;
      const result = await prepareClaudeSessionDirectoriesAtStartup({ settings, workspaces: [root, path.join(root, "missing")] });
      // Linux has no Darwin process inventory. Reaching all three attempts proves
      // the missing workspace did not trigger the earlier startup return.
      expect(result).toMatchObject({ idle: false, reason: "inventory-unstable", attempts: 3 });
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  it("repairs a session after an unstable inventory becomes stable", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "claude-retry-repair-")));
    try {
      const cwd = path.join(root, "workspace");
      await fs.mkdir(cwd);
      const key = claudeProjectKey(cwd);
      const source = path.join(root, "source");
      const own = path.join(root, "own");
      const original = path.join(source, "projects", key);
      const target = path.join(own, "projects", key);
      await fs.mkdir(path.join(original, "session-1"), { recursive: true });
      await fs.mkdir(target, { recursive: true });
      await fs.writeFile(path.join(original, "session-1.jsonl"), "synthetic");
      await fs.writeFile(path.join(original, "session-1", "result"), "result");
      await fs.symlink(path.join(original, "session-1.jsonl"), path.join(target, "session-1.jsonl"));
      await fs.symlink(path.join(original, "session-1"), path.join(target, "session-1"));
      let attempts = 0;
      const result = await runGuardedClaudeSessionRepair({
        configDirs: [source, own], workspaces: [cwd, path.join(root, "missing")],
        inspect: async (roots) => {
          expect(roots).toEqual([cwd]);
          return { reason: ++attempts === 1 ? "inventory-unstable" : "ready" };
        },
        wait: async () => {},
      });
      expect(attempts).toBe(2);
      expect(result.repaired).toBe(1);
      expect((await fs.lstat(path.join(target, "session-1"))).isDirectory()).toBe(true);
      expect(await fs.readFile(path.join(target, "session-1", "result"), "utf8")).toBe("result");
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  it("refuses unresolvable workspaces without inspecting processes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "claude-unresolvable-"));
    try {
      const file = path.join(root, "file");
      await fs.writeFile(file, "fixture");
      let inspected = false;
      const result = await runGuardedClaudeSessionRepair({
        configDirs: [], workspaces: [path.join(file, "child")],
        inspect: async () => { inspected = true; return { reason: "ready" }; },
      });
      expect(result).toMatchObject({ idle: false, reason: "workspace-unresolvable", attempts: 0 });
      expect(inspected).toBe(false);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  it("repairs known linked sessions only under a held startup guard", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "claude-artifacts-")));
    try {
      const cwd = path.join(root, "workspace");
      const key = claudeProjectKey(cwd);
      const source = path.join(root, "source");
      const own = path.join(root, "own");
      const original = path.join(source, "projects", key);
      const target = path.join(own, "projects", key);
      await fs.mkdir(path.join(original, "session-1"), { recursive: true });
      await fs.mkdir(target, { recursive: true });
      await fs.writeFile(path.join(original, "session-1.jsonl"), "synthetic");
      await fs.writeFile(path.join(original, "session-1", "result"), "result");
      await fs.symlink(path.join(original, "session-1.jsonl"), path.join(target, "session-1.jsonl"));
      await fs.symlink(path.join(original, "session-1"), path.join(target, "session-1"));
      const input = { configDirs: [source, own], workspaces: [cwd] };
      expect((await repairClaudeSessionsAtStartup({ ...input, acquireIdle: async () => undefined })).idle).toBe(false);
      expect((await fs.lstat(path.join(target, "session-1"))).isSymbolicLink()).toBe(true);
      let released = false;
      const result = await repairClaudeSessionsAtStartup({
        ...input, acquireIdle: async () => async () => { released = true; },
      });
      expect(result).toEqual({ repaired: 1, skipped: 0, idle: true });
      expect(released).toBe(true);
      expect(await fs.readFile(path.join(target, "session-1", "result"), "utf8")).toBe("result");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it("accepts only the configured account holding the same transcript", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "claude-artifacts-")));
    try {
      const cwd = path.join(root, "workspace");
      const key = claudeProjectKey(cwd);
      const source = path.join(root, "source");
      const own = path.join(root, "own");
      const sourceProject = path.join(source, "projects", key);
      const ownProject = path.join(own, "projects", key);
      const session = "session-1";
      await fs.mkdir(path.join(sourceProject, session), { recursive: true });
      await fs.mkdir(ownProject, { recursive: true });
      await fs.writeFile(path.join(sourceProject, session + ".jsonl"), "synthetic");
      await fs.symlink(path.join(sourceProject, session + ".jsonl"), path.join(ownProject, session + ".jsonl"));
      await fs.symlink(path.join(sourceProject, session), path.join(ownProject, session));
      const input = { configDir: own, configDirs: [source, own], cwd, sessionId: session };
      expect(await resolveClaudeSessionArtifactLink(input)).toEqual({
        destination: path.join(ownProject, session),
        expectedTarget: path.join(sourceProject, session),
      });
      await expect(resolveClaudeSessionArtifactLink({ ...input, configDirs: [own] })).rejects.toThrow();
      expect(await repairClaudeSessionArtifactLink({ ...input, acquireIdle: async () => undefined })).toBe("not-idle");
      expect((await fs.lstat(path.join(ownProject, session))).isSymbolicLink()).toBe(true);
      await fs.unlink(path.join(ownProject, session + ".jsonl"));
      await fs.writeFile(path.join(ownProject, session + ".jsonl"), "other");
      await expect(resolveClaudeSessionArtifactLink(input)).rejects.toThrow();
      let releasedOnFailure = false;
      await expect(repairClaudeSessionArtifactLink({
        ...input,
        acquireIdle: async () => async () => { releasedOnFailure = true; },
      })).rejects.toThrow();
      expect(releasedOnFailure).toBe(true);
      await fs.unlink(path.join(ownProject, session + ".jsonl"));
      await fs.symlink(path.join(sourceProject, session + ".jsonl"), path.join(ownProject, session + ".jsonl"));
      // Simulate a crash after the old link was saved but before publication.
      await fs.rename(path.join(ownProject, session), path.join(ownProject, session + ".turnless-backup"));
      let released = false;
      expect(await repairClaudeSessionArtifactLink({
        ...input,
        acquireIdle: async () => async () => { released = true; },
      })).toBe("repaired");
      expect(released).toBe(true);
      expect((await fs.lstat(path.join(ownProject, session))).isDirectory()).toBe(true);
      await fs.writeFile(path.join(sourceProject, session, "later"), "later");
      expect(await repairClaudeSessionArtifactLink({
        ...input,
        acquireIdle: async () => async () => {},
      })).toBe("unchanged");
      await expect(fs.lstat(path.join(ownProject, session, "later"))).rejects.toThrow();
      expect(await fs.readFile(path.join(sourceProject, session, "later"), "utf8")).toBe("later");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it("materializes a linked directory without changing the original", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "claude-artifacts-"));
    try {
      const original = path.join(root, "original");
      const destination = path.join(root, "session");
      const backup = path.join(root, "backup");
      await fs.mkdir(original);
      await fs.writeFile(path.join(original, "result"), "saved");
      await fs.symlink(original, destination);
      await materializeClaudeSessionArtifacts({
        destination,
        expectedTarget: original,
        sources: [original],
        backup,
      });
      expect((await fs.lstat(destination)).isDirectory()).toBe(true);
      expect(await fs.readFile(path.join(destination, "result"), "utf8")).toBe("saved");
      expect(await fs.readFile(path.join(original, "result"), "utf8")).toBe("saved");
      expect(await fs.realpath(backup)).toBe(original);
      expect((await fs.readdir(root)).some((name) => name.startsWith(".turnless-session-"))).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it("merges identical and distinct artifacts without changing the sources", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "claude-artifacts-"));
    try {
      const one = path.join(root, "one");
      const two = path.join(root, "two");
      const stage = path.join(root, "stage");
      await fs.mkdir(one);
      await fs.mkdir(two);
      await fs.writeFile(path.join(one, "same"), "same");
      await fs.writeFile(path.join(two, "same"), "same");
      await fs.writeFile(path.join(two, "new"), "new");
      await stageClaudeSessionArtifacts([one, two], stage);
      expect(await fs.readFile(path.join(stage, "same"), "utf8")).toBe("same");
      expect(await fs.readFile(path.join(stage, "new"), "utf8")).toBe("new");
      expect(await fs.readFile(path.join(one, "same"), "utf8")).toBe("same");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses conflicting files and removes the incomplete stage", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "claude-artifacts-"));
    try {
      const one = path.join(root, "one");
      const two = path.join(root, "two");
      const stage = path.join(root, "stage");
      await fs.mkdir(one);
      await fs.mkdir(two);
      await fs.writeFile(path.join(one, "same"), "one");
      await fs.writeFile(path.join(two, "same"), "two");
      await expect(stageClaudeSessionArtifacts([one, two], stage)).rejects.toThrow();
      await expect(fs.lstat(stage)).rejects.toThrow();
      expect(await fs.readFile(path.join(one, "same"), "utf8")).toBe("one");
      expect(await fs.readFile(path.join(two, "same"), "utf8")).toBe("two");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a symlink inside an artifact tree without reading through it", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "claude-artifacts-"));
    try {
      const source = path.join(root, "source");
      const stage = path.join(root, "stage");
      const outside = path.join(root, "outside");
      await fs.mkdir(source);
      await fs.writeFile(outside, "outside");
      await fs.symlink(outside, path.join(source, "link"));
      await expect(stageClaudeSessionArtifacts([source], stage)).rejects.toThrow();
      await expect(fs.lstat(stage)).rejects.toThrow();
      expect(await fs.readFile(outside, "utf8")).toBe("outside");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("publishes a real folder while retaining a link to the original", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "claude-artifacts-"));
    try {
      const original = path.join(root, "original");
      const stage = path.join(root, "stage");
      const destination = path.join(root, "session");
      const backup = path.join(root, "backup");
      await fs.mkdir(original);
      await fs.writeFile(path.join(original, "result"), "original");
      await fs.symlink(original, destination);
      await stageClaudeSessionArtifacts([original], stage);
      await publishClaudeSessionArtifacts({ stage, destination, expectedTarget: original, backup });
      expect((await fs.lstat(destination)).isDirectory()).toBe(true);
      expect(await fs.readFile(path.join(destination, "result"), "utf8")).toBe("original");
      expect(await fs.realpath(backup)).toBe(original);
      expect(await fs.readFile(path.join(original, "result"), "utf8")).toBe("original");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("restores the original link after interruption before publication", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "claude-artifacts-"));
    try {
      const original = path.join(root, "original");
      const destination = path.join(root, "session");
      const backup = path.join(root, "backup");
      await fs.mkdir(original);
      await fs.symlink(original, backup);
      expect(await recoverClaudeSessionArtifacts(destination, backup, original)).toBe(true);
      expect(await fs.realpath(destination)).toBe(original);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("does not overwrite an existing recovery backup", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "claude-artifacts-"));
    try {
      const original = path.join(root, "original");
      const stage = path.join(root, "stage");
      const destination = path.join(root, "session");
      const backup = path.join(root, "backup");
      await fs.mkdir(original);
      await fs.mkdir(stage);
      await fs.symlink(original, destination);
      await fs.writeFile(backup, "keep");
      await expect(
        publishClaudeSessionArtifacts({ stage, destination, expectedTarget: original, backup }),
      ).rejects.toThrow();
      expect(await fs.realpath(destination)).toBe(original);
      expect(await fs.readFile(backup, "utf8")).toBe("keep");
      expect((await fs.lstat(stage)).isDirectory()).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("leaves an already restored destination and backup intact", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "claude-artifacts-"));
    try {
      const original = path.join(root, "original");
      const destination = path.join(root, "session");
      const backup = path.join(root, "backup");
      await fs.mkdir(original);
      await fs.mkdir(destination);
      await fs.writeFile(path.join(destination, "new"), "keep");
      await fs.symlink(original, backup);
      expect(await recoverClaudeSessionArtifacts(destination, backup, original)).toBe(false);
      expect(await fs.readFile(path.join(destination, "new"), "utf8")).toBe("keep");
      expect(await fs.realpath(backup)).toBe(original);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a destination linked to an unexpected target", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "claude-artifacts-"));
    try {
      const expectedTarget = path.join(root, "expected");
      const actualTarget = path.join(root, "actual");
      const destination = path.join(root, "session");
      const backup = path.join(root, "backup");
      const stage = path.join(root, "stage");
      await fs.mkdir(expectedTarget);
      await fs.mkdir(actualTarget);
      await fs.mkdir(stage);
      await fs.symlink(actualTarget, destination);
      await expect(
        publishClaudeSessionArtifacts({ stage, destination, expectedTarget, backup }),
      ).rejects.toThrow();
      expect(await fs.realpath(destination)).toBe(actualTarget);
      expect((await fs.lstat(stage)).isDirectory()).toBe(true);
      await expect(fs.lstat(backup)).rejects.toThrow();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
