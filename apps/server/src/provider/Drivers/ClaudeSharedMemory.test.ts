// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off - a fixed wall-clock stamp.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  claudeCharacterMemoryDir,
  claudeMemoryProjectPath,
  claudeSharedMemoryDir,
  prepareClaudeCharacterMemory,
  prepareClaudeSharedMemory,
} from "./ClaudeSharedMemory.ts";
import { claudeProjectKey } from "./ClaudeShadowHome.ts";

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "turnless-claude-memory-")),
  );
  try {
    await run(root);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
}

async function write(path: string, text: string): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  await NodeFSP.writeFile(path, text);
}

// A repository of its own, so a temp folder inside another checkout keys the same.
async function makeProject(path: string): Promise<string> {
  await NodeFSP.mkdir(NodePath.join(path, ".git"), { recursive: true });
  return path;
}

const read = (path: string) => NodeFSP.readFile(path, "utf8");
const list = async (path: string) => (await NodeFSP.readdir(path)).toSorted();

describe("Claude shared memory", () => {
  it("merges two accounts' memory without overwriting either", async () => {
    await withRoot(async (root) => {
      const project = await makeProject(NodePath.join(root, "project"));
      const key = claudeProjectKey(project);
      const one = NodePath.join(root, ".claude-one");
      const two = NodePath.join(root, "claudeAgent_2");
      const oneMemory = NodePath.join(one, "projects", key, "memory");
      const twoMemory = NodePath.join(two, "projects", key, "memory");
      await write(
        NodePath.join(oneMemory, "MEMORY.md"),
        "- [A](a.md) — a\n- [Same](same.md) — s\n",
      );
      await write(NodePath.join(oneMemory, "a.md"), "rule a\n");
      await write(NodePath.join(oneMemory, "same.md"), "same\n");
      await write(NodePath.join(oneMemory, "clash.md"), "ours\n");
      await write(
        NodePath.join(twoMemory, "MEMORY.md"),
        "- [B](b.md) — b\n- [Same](same.md) — s\n",
      );
      await write(NodePath.join(twoMemory, "b.md"), "rule b\n");
      await write(NodePath.join(twoMemory, "same.md"), "same\n");
      await write(NodePath.join(twoMemory, "clash.md"), "theirs\n");
      await write(NodePath.join(twoMemory, "notes", "deep.md"), "deep\n");

      const { dir, failures } = await prepareClaudeSharedMemory({
        root: NodePath.join(root, "shared"),
        cwd: project,
        configDirs: [one, two],
        now: new Date("2026-10-27T08:00:00Z"),
      });

      expect(failures).toEqual([]);
      expect(dir).toBe(NodePath.join(root, "shared", key));
      expect(await list(dir)).toEqual([
        "MEMORY.md",
        "a.md",
        "b.md",
        "clash.from-claudeAgent_2.md",
        "clash.md",
        "notes",
        "same.md",
      ]);
      expect(await read(NodePath.join(dir, "MEMORY.md"))).toBe(
        "- [A](a.md) — a\n- [Same](same.md) — s\n- [B](b.md) — b\n",
      );
      expect(await read(NodePath.join(dir, "clash.md"))).toBe("ours\n");
      expect(await read(NodePath.join(dir, "clash.from-claudeAgent_2.md"))).toBe("theirs\n");
      expect(await read(NodePath.join(dir, "notes", "deep.md"))).toBe("deep\n");
      for (const account of [one, two]) {
        const projectDir = NodePath.join(account, "projects", key);
        expect(await NodeFSP.realpath(NodePath.join(projectDir, "memory"))).toBe(dir);
        // The adopted folder is set aside whole.
        expect(await list(NodePath.join(projectDir, "memory.pre-merge-20261027-080000"))).toContain(
          "clash.md",
        );
      }
    });
  });

  it("adopts hand-made links and leaves their target and earlier set-asides alone", async () => {
    await withRoot(async (root) => {
      const project = await makeProject(NodePath.join(root, "northwind"));
      const key = claudeProjectKey(project);
      const gmail = NodePath.join(root, ".claude-gmail");
      const two = NodePath.join(root, "claudeAgent_2");
      const twoMemory = NodePath.join(two, "projects", key, "memory");
      const gmailProject = NodePath.join(gmail, "projects", key);
      await write(NodePath.join(twoMemory, "MEMORY.md"), "- [PR bar](pr.md) — ready bar\n");
      await write(NodePath.join(twoMemory, "pr.md"), "PR ready bar\n");
      await write(NodePath.join(gmailProject, "memory.pre-merge-20261027", "old.md"), "old\n");
      await NodeFSP.symlink(twoMemory, NodePath.join(gmailProject, "memory"));

      const shared = NodePath.join(root, "shared");
      const { dir } = await prepareClaudeSharedMemory({
        root: shared,
        cwd: project,
        configDirs: [gmail, two],
      });

      expect(await list(dir)).toEqual(["MEMORY.md", "pr.md"]);
      expect(await NodeFSP.realpath(NodePath.join(gmailProject, "memory"))).toBe(dir);
      expect(await list(NodePath.join(gmailProject, "memory.pre-merge-20261027"))).toEqual([
        "old.md",
      ]);
      const twoSetAside = (await list(NodePath.dirname(twoMemory))).filter((name) =>
        name.startsWith("memory.pre-merge-"),
      );
      expect(twoSetAside).toHaveLength(1);
      expect(await list(NodePath.join(NodePath.dirname(twoMemory), twoSetAside[0]!))).toEqual([
        "MEMORY.md",
        "pr.md",
      ]);
    });
  });

  it("is settled after one run: a forgotten file stays forgotten", async () => {
    await withRoot(async (root) => {
      const project = await makeProject(NodePath.join(root, "project"));
      const account = NodePath.join(root, ".claude");
      await write(
        NodePath.join(account, "projects", claudeProjectKey(project), "memory", "stale.md"),
        "stale\n",
      );
      const input = { root: NodePath.join(root, "shared"), cwd: project, configDirs: [account] };
      const { dir } = await prepareClaudeSharedMemory(input);
      await NodeFSP.rm(NodePath.join(dir, "stale.md"));
      await prepareClaudeSharedMemory(input);
      expect(await list(dir)).toEqual([]);
    });
  });

  it("leaves accounts that never opened the project untouched", async () => {
    await withRoot(async (root) => {
      const project = await makeProject(NodePath.join(root, "project"));
      const account = NodePath.join(root, ".claude");
      await NodeFSP.mkdir(account);
      await prepareClaudeSharedMemory({
        root: NodePath.join(root, "shared"),
        cwd: project,
        configDirs: [account],
      });
      expect(await list(account)).toEqual([]);
    });
  });

  it("names memory after the main working copy, like Claude does", async () => {
    await withRoot(async (root) => {
      const repo = NodePath.join(root, "repo");
      const worktreeGitDir = NodePath.join(repo, ".git", "worktrees", "wt");
      await makeProject(repo);
      await NodeFSP.mkdir(NodePath.join(repo, "sub"), { recursive: true });
      await write(NodePath.join(worktreeGitDir, "commondir"), "../..\n");
      await write(NodePath.join(root, "wt", ".git"), `gitdir: ${worktreeGitDir}\n`);

      expect(claudeMemoryProjectPath(repo)).toBe(repo);
      expect(claudeMemoryProjectPath(NodePath.join(repo, "sub"))).toBe(repo);
      expect(claudeMemoryProjectPath(NodePath.join(root, "wt"))).toBe(repo);
      expect(claudeSharedMemoryDir("/shared", NodePath.join(root, "wt"))).toBe(
        NodePath.join("/shared", claudeProjectKey(repo)),
      );
    });
  });
});

describe("Claude character memory", () => {
  it("gives each character its own copy of the shared folder, which stays untouched", async () => {
    await withRoot(async (root) => {
      const project = await makeProject(NodePath.join(root, "project"));
      const shared = claudeSharedMemoryDir(NodePath.join(root, "memory"), project);
      await write(NodePath.join(shared, "MEMORY.md"), "- [Rule](rule.md)\n");
      await write(NodePath.join(shared, "rule.md"), "rule\n");
      await write(NodePath.join(shared, "nested", "deep.md"), "deep\n");
      const memory = NodePath.join(root, "memory");

      const a = await prepareClaudeCharacterMemory({
        root: memory,
        threadId: "character-a",
        cwd: project,
        seedFrom: shared,
      });
      const b = await prepareClaudeCharacterMemory({
        root: memory,
        threadId: "character-b",
        cwd: project,
        seedFrom: shared,
      });
      expect(a).toEqual({
        dir: claudeCharacterMemoryDir(memory, "character-a", project),
        seeded: true,
      });
      expect(b.seeded).toBe(true);
      expect(a.dir).not.toBe(b.dir);
      for (const own of [a.dir, b.dir]) {
        expect(await list(own)).toEqual(["MEMORY.md", "nested", "rule.md"]);
        expect(await read(NodePath.join(own, "nested", "deep.md"))).toBe("deep\n");
      }

      // What one character saves the other never sees, and the shared folder keeps none.
      await write(NodePath.join(a.dir, "a-only.md"), "a\n");
      await write(NodePath.join(b.dir, "b-only.md"), "b\n");
      expect(await list(a.dir)).toEqual(["MEMORY.md", "a-only.md", "nested", "rule.md"]);
      expect(await list(b.dir)).toEqual(["MEMORY.md", "b-only.md", "nested", "rule.md"]);
      expect(await list(shared)).toEqual(["MEMORY.md", "nested", "rule.md"]);

      // Later changes to the shared folder never reseed a character.
      await write(NodePath.join(shared, "later.md"), "later\n");
      const again = await prepareClaudeCharacterMemory({
        root: memory,
        threadId: "character-a",
        cwd: project,
        seedFrom: shared,
      });
      expect(again).toEqual({ dir: a.dir, seeded: false });
      expect(await list(a.dir)).toEqual(["MEMORY.md", "a-only.md", "nested", "rule.md"]);
    });
  });

  it("starts empty when there is nothing shared, and seeds once under concurrent starts", async () => {
    await withRoot(async (root) => {
      const project = await makeProject(NodePath.join(root, "project"));
      const memory = NodePath.join(root, "memory");
      const input = {
        root: memory,
        threadId: "character",
        cwd: project,
        seedFrom: NodePath.join(root, "missing"),
      };
      const results = await Promise.all([
        prepareClaudeCharacterMemory(input),
        prepareClaudeCharacterMemory(input),
      ]);
      expect(results.map((r) => r.seeded).toSorted()).toEqual([false, true]);
      expect(await list(results[0].dir)).toEqual([]);
      expect(await list(NodePath.dirname(results[0].dir))).toEqual([
        claudeProjectKey(claudeMemoryProjectPath(project)),
      ]);
    });
  });

  it("refuses a thread id that could leave the characters folder", () => {
    expect(() => claudeCharacterMemoryDir("/memory", "../escape", "/project")).toThrow();
    expect(() => claudeCharacterMemoryDir("/memory", "", "/project")).toThrow();
  });
});
