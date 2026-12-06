// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  assertClaudeSessionRepairNotInterrupted,
  bridgeClaudeTranscript,
} from "./ClaudePooledTranscripts.ts";
import { claudeProjectKey } from "./ClaudeShadowHome.ts";

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "turnless-claude-transcripts-")),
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

const session = "f0000006-0000-4000-b000-000000000006";

describe("Claude pooled transcripts", () => {
  it("finds a linked workspace's transcript under its real folder, where Claude files it", async () => {
    await withRoot(async (root) => {
      const real = NodePath.join(root, "real");
      await NodeFSP.mkdir(real);
      const cwd = NodePath.join(root, "link");
      await NodeFSP.symlink("real", cwd);
      const key = claudeProjectKey(real);
      const first = NodePath.join(root, "first");
      const second = NodePath.join(root, "second");
      await write(NodePath.join(first, "projects", key, `${session}.jsonl`), "transcript\n");
      expect(await bridgeClaudeTranscript({ configDir: second, configDirs: [first, second], cwd, sessionId: session })).toBe("linked");
      expect(await NodeFSP.readFile(NodePath.join(second, "projects", key, `${session}.jsonl`), "utf8")).toBe("transcript\n");
    });
  });
  it("refuses a non-directory artifact path before linking the transcript", async () => {
    await withRoot(async (root) => {
      const cwd = NodePath.join(root, "project");
      const key = claudeProjectKey(cwd);
      const first = NodePath.join(root, "first");
      const second = NodePath.join(root, "second");
      await write(NodePath.join(first, "projects", key, `${session}.jsonl`), "transcript\n");
      await write(NodePath.join(second, "projects", key, session), "existing\n");
      await expect(bridgeClaudeTranscript({ configDir: second, configDirs: [first, second], cwd, sessionId: session })).rejects.toThrow("not a directory");
      await expect(NodeFSP.lstat(NodePath.join(second, "projects", key, `${session}.jsonl`))).rejects.toThrow();
      expect(await NodeFSP.readFile(NodePath.join(second, "projects", key, session), "utf8")).toBe("existing\n");
    });
  });
  it("refuses to start a session whose interrupted repair still has a backup", async () => {
    await withRoot(async (root) => {
      const cwd = NodePath.join(root, "project");
      const own = NodePath.join(root, "account");
      const project = NodePath.join(own, "projects", claudeProjectKey(cwd));
      await NodeFSP.mkdir(project, { recursive: true });
      await NodeFSP.symlink(NodePath.join(root, "original"), NodePath.join(project, session + ".turnless-backup"));
      const input = { configDir: own, cwd, sessionId: session };
      await expect(assertClaudeSessionRepairNotInterrupted(input)).rejects.toThrow("requires recovery");
      await expect(bridgeClaudeTranscript({ ...input, configDirs: [own] })).rejects.toThrow("requires recovery");
      expect((await NodeFSP.lstat(NodePath.join(project, session + ".turnless-backup"))).isSymbolicLink()).toBe(true);
    });
  });
  it("leaves existing artifacts in each account untouched", async () => {
    await withRoot(async (root) => {
      const cwd = NodePath.join(root, "project");
      const key = claudeProjectKey(cwd);
      const first = NodePath.join(root, "first");
      const second = NodePath.join(root, "second");
      const project = (dir: string) => NodePath.join(dir, "projects", key);
      const artifact = (dir: string) => NodePath.join(project(dir), session, "tool-results", "same.txt");
      await write(NodePath.join(project(first), `${session}.jsonl`), "transcript\n");
      await NodeFSP.mkdir(project(second), { recursive: true });
      await NodeFSP.symlink(NodePath.join(project(first), `${session}.jsonl`), NodePath.join(project(second), `${session}.jsonl`));
      await write(artifact(first), "first\n");
      await write(artifact(second), "second\n");

      expect(await bridgeClaudeTranscript({ configDir: second, configDirs: [first, second], cwd, sessionId: session })).toBe("own");
      expect(await NodeFSP.readFile(artifact(first), "utf8")).toBe("first\n");
      expect(await NodeFSP.readFile(artifact(second), "utf8")).toBe("second\n");
    });
  });

  it("resumes across accounts and stores a new oversized result in a real directory", async () => {
    await withRoot(async (root) => {
      const cwd = NodePath.join(root, "project");
      const key = claudeProjectKey(cwd);
      const first = NodePath.join(root, "first");
      const second = NodePath.join(root, "second");
      const project = (dir: string) => NodePath.join(dir, "projects", key);
      const folder = (dir: string) => NodePath.join(project(dir), session);
      await write(NodePath.join(project(first), `${session}.jsonl`), "transcript\n");
      await write(NodePath.join(folder(first), "tool-results", "one.txt"), "one\n");
      const input = { cwd, sessionId: session, configDirs: [first, second] };

      await bridgeClaudeTranscript({ ...input, configDir: second });
      expect((await NodeFSP.lstat(folder(second))).isDirectory()).toBe(true);
      expect(await NodeFSP.readFile(NodePath.join(project(second), `${session}.jsonl`), "utf8")).toBe("transcript\n");
      const large = "result ".repeat(10_000);
      await write(NodePath.join(folder(second), "tool-results", "two.txt"), large);
      expect(await NodeFSP.readFile(NodePath.join(folder(second), "tool-results", "two.txt"), "utf8")).toBe(large);
      expect(await NodeFSP.readFile(NodePath.join(folder(first), "tool-results", "one.txt"), "utf8")).toBe("one\n");
      await expect(NodeFSP.lstat(NodePath.join(folder(first), "tool-results", "two.txt"))).rejects.toThrow();
    });
  });

  it("leaves an existing linked session directory for guarded startup repair", async () => {
    await withRoot(async (root) => {
      const cwd = NodePath.join(root, "project");
      const key = claudeProjectKey(cwd);
      const source = NodePath.join(root, "source");
      const target = NodePath.join(root, "target");
      const sourceProject = NodePath.join(source, "projects", key);
      const targetProject = NodePath.join(target, "projects", key);
      const sourceDir = NodePath.join(sourceProject, session);
      const targetDir = NodePath.join(targetProject, session);
      await write(NodePath.join(sourceProject, `${session}.jsonl`), "transcript\n");
      await write(NodePath.join(sourceDir, "tool-results", "result.txt"), "result\n");
      await write(NodePath.join(sourceDir, "subagents", "agent.jsonl"), "agent\n");
      await NodeFSP.mkdir(targetProject, { recursive: true });
      await NodeFSP.symlink(NodePath.join(sourceProject, `${session}.jsonl`), NodePath.join(targetProject, `${session}.jsonl`));
      await NodeFSP.symlink(sourceDir, targetDir);

      await bridgeClaudeTranscript({ configDir: target, configDirs: [target, source], cwd, sessionId: session });

      expect((await NodeFSP.lstat(targetDir)).isSymbolicLink()).toBe(true);
      expect(await NodeFSP.readFile(NodePath.join(targetDir, "tool-results", "result.txt"), "utf8")).toBe("result\n");
      expect(await NodeFSP.readFile(NodePath.join(targetDir, "subagents", "agent.jsonl"), "utf8")).toBe("agent\n");
      expect(await NodeFSP.readFile(NodePath.join(targetProject, `${session}.jsonl`), "utf8")).toBe("transcript\n");
    });
  });

  it("links a session started on another account, with a real folder and linked file history", async () => {
    await withRoot(async (root) => {
      const cwd = NodePath.join(root, "northwind");
      const key = claudeProjectKey(cwd);
      const company = NodePath.join(root, "claudeAgent_2");
      const personal = NodePath.join(root, ".claude-gmail");
      const companyProject = NodePath.join(company, "projects", key);
      await write(NodePath.join(companyProject, `${session}.jsonl`), "{}\n");
      await write(NodePath.join(companyProject, session, "subagents", "a.jsonl"), "{}\n");
      await write(NodePath.join(company, "file-history", session, "f@v1"), "v1\n");
      await write(NodePath.join(company, "session-env", session, "env"), "SECRET=1\n");
      await write(NodePath.join(personal, "projects", key, "other.jsonl"), "{}\n");

      expect(
        await bridgeClaudeTranscript({
          configDir: personal,
          configDirs: [personal, company],
          cwd,
          sessionId: session,
        }),
      ).toBe("linked");

      const personalProject = NodePath.join(personal, "projects", key);
      expect(await NodeFSP.realpath(NodePath.join(personalProject, `${session}.jsonl`))).toBe(
        NodePath.join(companyProject, `${session}.jsonl`),
      );
      expect((await NodeFSP.lstat(NodePath.join(personalProject, session))).isDirectory()).toBe(true);
      await expect(NodeFSP.lstat(NodePath.join(personalProject, session, "subagents", "a.jsonl"))).rejects.toThrow();
      expect(await NodeFSP.realpath(NodePath.join(personal, "file-history", session))).toBe(
        NodePath.join(company, "file-history", session),
      );
      // Only the session moves: never session-env, and the account's own files stay.
      await expect(NodeFSP.lstat(NodePath.join(personal, "session-env"))).rejects.toThrow();
      expect((await NodeFSP.lstat(NodePath.join(personalProject, "other.jsonl"))).isFile()).toBe(
        true,
      );

      // Appends through either account land in one conversation.
      await NodeFSP.appendFile(NodePath.join(personalProject, `${session}.jsonl`), "{}\n");
      expect(
        await NodeFSP.readFile(NodePath.join(companyProject, `${session}.jsonl`), "utf8"),
      ).toBe("{}\n{}\n");
      expect(
        await bridgeClaudeTranscript({
          configDir: personal,
          configDirs: [personal, company],
          cwd,
          sessionId: session,
        }),
      ).toBe("own");
    });
  });

  it("leaves an account's own transcript alone and reports a missing one", async () => {
    await withRoot(async (root) => {
      const cwd = NodePath.join(root, "project");
      const key = claudeProjectKey(cwd);
      const one = NodePath.join(root, "one");
      const two = NodePath.join(root, "two");
      await write(NodePath.join(one, "projects", key, `${session}.jsonl`), "one\n");
      await write(NodePath.join(two, "projects", key, `${session}.jsonl`), "two\n");
      const input = { configDirs: [one, two], cwd, sessionId: session };
      expect(await bridgeClaudeTranscript({ ...input, configDir: one })).toBe("own");
      expect(
        (await NodeFSP.lstat(NodePath.join(one, "projects", key, `${session}.jsonl`))).isFile(),
      ).toBe(true);
      expect(
        await bridgeClaudeTranscript({ ...input, sessionId: "missing-session", configDir: one }),
      ).toBe("missing");
      expect(await bridgeClaudeTranscript({ ...input, sessionId: "../x", configDir: one })).toBe(
        "missing",
      );
    });
  });

  it("replaces a link left pointing at a removed account", async () => {
    await withRoot(async (root) => {
      const cwd = NodePath.join(root, "project");
      const key = claudeProjectKey(cwd);
      const own = NodePath.join(root, "own");
      const holder = NodePath.join(root, "holder");
      const transcript = NodePath.join(own, "projects", key, `${session}.jsonl`);
      await write(NodePath.join(holder, "projects", key, `${session}.jsonl`), "{}\n");
      await NodeFSP.mkdir(NodePath.dirname(transcript), { recursive: true });
      await NodeFSP.symlink(NodePath.join(root, "gone", `${session}.jsonl`), transcript);

      expect(
        await bridgeClaudeTranscript({
          configDir: own,
          configDirs: [own, holder],
          cwd,
          sessionId: session,
        }),
      ).toBe("linked");
      expect(await NodeFSP.realpath(transcript)).toBe(
        NodePath.join(holder, "projects", key, `${session}.jsonl`),
      );
    });
  });
});
