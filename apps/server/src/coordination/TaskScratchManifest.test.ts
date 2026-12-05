// @effect-diagnostics nodeBuiltinImport:off - filesystem manifests are verified in an isolated local workspace.
import { expect, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { spawnSync } from "node:child_process";

import {
  buildTaskScratchManifest,
  recordedArtifacts,
  writeTaskScratchManifest,
} from "./TaskScratchManifest.ts";
import { workspaceDirName } from "./workspaceDir.ts";

const run = (directory: string, ...args: ReadonlyArray<string>) => {
  const result = spawnSync(args[0]!, args.slice(1), { cwd: directory, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || `Command failed: ${args[0]}`);
  return result.stdout.trim();
};

it("records repositories, pushed state and only task-recorded artifact hashes", () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "task-manifest-")),
  );
  try {
    const scratch = NodePath.join(root, workspaceDirName(), "work", "task-fixture");
    const source = NodePath.join(scratch, "source");
    NodeFS.mkdirSync(source, { recursive: true });
    run(source, "git", "init", "-q", "-b", "feature/manifest");
    run(source, "git", "config", "user.email", "test@example.invalid");
    run(source, "git", "config", "user.name", "Manifest Test");
    NodeFS.writeFileSync(NodePath.join(source, "README.md"), "fixture\n");
    run(source, "git", "add", "README.md");
    run(source, "git", "commit", "-qm", "fixture commit");

    const commit = run(source, "git", "rev-parse", "HEAD");
    const input = {
      workspaceRoot: root,
      taskId: "task-fixture",
      title: "Fixture task",
      owner: "thread-test",
      finalState: "done" as const,
      result:
        "Built Turnless-Candidate.AppImage (SHA-256 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef).",
      recordedText: [
        "Built Turnless-Candidate.AppImage (SHA-256 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef).",
      ],
    };
    expect(recordedArtifacts(input.recordedText)).toEqual([
      {
        name: "Turnless-Candidate.AppImage",
        sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      },
    ]);
    expect(buildTaskScratchManifest(input).repositories).toEqual([
      { path: "source", commit, branch: "feature/manifest", pushed: false },
    ]);
    const path = writeTaskScratchManifest(input);
    if (path === null) throw new Error("Expected a valid task scratch manifest path");
    const written = JSON.parse(NodeFS.readFileSync(path, "utf8")) as ReturnType<
      typeof buildTaskScratchManifest
    >;
    expect(written.taskId).toBe("task-fixture");
    expect(NodeFS.statSync(path).mode & 0o777).toBe(0o600);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("rejects a redirected task scratch folder", () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "task-manifest-")),
  );
  const outside = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "task-manifest-outside-")),
  );
  try {
    const work = NodePath.join(root, workspaceDirName(), "work");
    NodeFS.mkdirSync(work, { recursive: true });
    NodeFS.symlinkSync(outside, NodePath.join(work, "redirect"));
    expect(() =>
      buildTaskScratchManifest({
        workspaceRoot: root,
        taskId: "redirect",
        title: "Unsafe path",
        owner: "thread-test",
        finalState: "cancelled",
        result: "Cancelled",
        recordedText: [],
      }),
    ).toThrow(/redirected/);
    expect(NodeFS.readdirSync(outside)).toEqual([]);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
    NodeFS.rmSync(outside, { recursive: true, force: true });
  }
});

it("skips scheduled task ids that cannot name a scratch folder", () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "task-manifest-scheduled-")),
  );
  try {
    expect(
      writeTaskScratchManifest({
        workspaceRoot: root,
        taskId: "schedule:op-heartbeat-hourly:26:2026-10-18T10:00:00.000Z",
        title: "Scheduled heartbeat",
        owner: "thread-test",
        finalState: "done",
        result: "Completed",
        recordedText: [],
      }),
    ).toBeNull();
    expect(NodeFS.existsSync(NodePath.join(root, workspaceDirName()))).toBe(false);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
