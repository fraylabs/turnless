// @effect-diagnostics nodeBuiltinImport:off - task-finalization metadata in local scratch
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { spawnSync } from "node:child_process";

import { workspaceDirName } from "./workspaceDir.ts";

export type TaskScratchManifestState = "done" | "cancelled";

export interface TaskScratchManifestInput {
  readonly workspaceRoot: string;
  readonly taskId: string;
  readonly title: string;
  readonly owner: string;
  readonly finalState: TaskScratchManifestState;
  readonly result: string;
  /** Only task text already recorded in the Board is inspected for artifact hashes. */
  readonly recordedText: ReadonlyArray<string>;
}

export interface TaskScratchManifest {
  readonly schema: "turnless.task-scratch-manifest.v1";
  readonly taskId: string;
  readonly title: string;
  readonly owner: string;
  readonly finalState: TaskScratchManifestState;
  readonly result: string;
  readonly repositories: ReadonlyArray<{
    readonly path: string;
    readonly commit: string;
    readonly branch: string | null;
    readonly pushed: boolean;
  }>;
  readonly artifacts: ReadonlyArray<{ readonly name: string; readonly sha256: string }>;
}

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const SHA256 = /^[0-9a-f]{64}$/i;
const ARTIFACT_FILE =
  /(?:^|[\\/`'"\s])([^\\/`'"\s<>]+\.(?:appimage|zip|dmg|asar|tar\.gz|tgz|ipa|apk|exe|msi|pkg|deb|rpm|pdf))\b/gi;
const RECORDED_SHA256 = /\bsha[\s-]?256(?:sum)?\b[^a-f0-9]{0,24}([a-f0-9]{64})\b/gi;

const git = (directory: string, args: ReadonlyArray<string>) => {
  const result = spawnSync("git", ["-C", directory, ...args], {
    encoding: "utf8",
    timeout: 2_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    windowsHide: true,
  });
  return result.error || result.status !== 0 ? null : result.stdout.trim();
};

const localDirectory = (directory: string) => {
  const stat = NodeFS.lstatSync(directory);
  return (
    stat.isDirectory() && !stat.isSymbolicLink() && NodeFS.realpathSync(directory) === directory
  );
};

function ensureLocalDirectory(directory: string): void {
  if (!NodeFS.existsSync(directory)) NodeFS.mkdirSync(directory, { mode: 0o700 });
  if (!localDirectory(directory)) throw new Error("Task scratch path is redirected.");
}

function taskScratchRoot(workspaceRoot: string, taskId: string): string {
  if (!TASK_ID.test(taskId)) throw new Error("Task ID cannot be used as a scratch folder name.");
  if (!NodePath.isAbsolute(workspaceRoot)) throw new Error("Project workspace must be absolute.");
  const workspace = NodePath.resolve(workspaceRoot);
  if (!localDirectory(workspace)) throw new Error("Project workspace is not a local directory.");

  const turnlessDirectory = NodePath.join(workspace, workspaceDirName());
  ensureLocalDirectory(turnlessDirectory);
  const workDirectory = NodePath.join(turnlessDirectory, "work");
  ensureLocalDirectory(workDirectory);
  const scratch = NodePath.join(workDirectory, taskId);
  ensureLocalDirectory(scratch);
  if (NodePath.dirname(scratch) !== workDirectory) throw new Error("Task scratch path escaped.");
  return scratch;
}

function findGitRepositories(scratch: string): ReadonlyArray<string> {
  const found: string[] = [];
  const queue: Array<{ directory: string; depth: number }> = [{ directory: scratch, depth: 0 }];
  let visited = 0;
  const skipped = new Set([".git", "node_modules", "dist", "build", "target", "vendor"]);
  while (queue.length && visited < 2_000) {
    const current = queue.shift()!;
    visited += 1;
    if (NodeFS.existsSync(NodePath.join(current.directory, ".git"))) {
      const top = git(current.directory, ["rev-parse", "--show-toplevel"]);
      if (top && NodePath.resolve(top) === NodePath.resolve(current.directory))
        found.push(current.directory);
      continue;
    }
    if (current.depth >= 6) continue;
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(current.directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || skipped.has(entry.name)) continue;
      queue.push({
        directory: NodePath.join(current.directory, entry.name),
        depth: current.depth + 1,
      });
    }
  }
  return found.sort((a, b) => a.localeCompare(b));
}

function repositoryManifest(scratch: string): TaskScratchManifest["repositories"] {
  return findGitRepositories(scratch).flatMap((directory) => {
    const commit = git(directory, ["rev-parse", "HEAD"]);
    if (!commit || !/^[0-9a-f]{40,64}$/i.test(commit)) return [];
    const branch = git(directory, ["branch", "--show-current"]) || null;
    const remoteRefs = git(directory, [
      "for-each-ref",
      "--contains=HEAD",
      "--format=%(refname)",
      "refs/remotes",
    ]);
    return [
      {
        path: NodePath.relative(scratch, directory).split(NodePath.sep).join("/") || ".",
        commit,
        branch,
        pushed: Boolean(remoteRefs),
      },
    ];
  });
}

export function recordedArtifacts(
  recordedText: ReadonlyArray<string>,
): TaskScratchManifest["artifacts"] {
  const artifacts = new Map<string, string>();
  for (const text of recordedText) {
    if (!text) continue;
    const names = [...text.matchAll(ARTIFACT_FILE)];
    const hashes = [...text.matchAll(RECORDED_SHA256)];
    for (const hash of hashes) {
      const digest = hash[1]?.toLowerCase();
      if (!digest || !SHA256.test(digest)) continue;
      const hashAt = hash.index ?? 0;
      const nearest = names
        .filter((name) => Math.abs((name.index ?? 0) - hashAt) <= 320)
        .sort((a, b) => Math.abs((a.index ?? 0) - hashAt) - Math.abs((b.index ?? 0) - hashAt))[0];
      const name = nearest?.[1];
      if (name) artifacts.set(name, digest);
    }
  }
  return [...artifacts]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, sha256]) => ({ name, sha256 }));
}

export function buildTaskScratchManifest(input: TaskScratchManifestInput): TaskScratchManifest {
  const scratch = taskScratchRoot(input.workspaceRoot, input.taskId);
  return {
    schema: "turnless.task-scratch-manifest.v1",
    taskId: input.taskId,
    title: input.title,
    owner: input.owner,
    finalState: input.finalState,
    result: input.result,
    repositories: repositoryManifest(scratch),
    artifacts: recordedArtifacts(input.recordedText),
  };
}

/** Atomically write only the manifest for a task that just entered a final state. */
export function writeTaskScratchManifest(input: TaskScratchManifestInput): string | null {
  // Scheduled task ids contain a colon and are intentionally not filesystem
  // names. Disposing such a task must still succeed; it has no task scratch
  // directory to receive a manifest.
  if (!TASK_ID.test(input.taskId)) return null;
  const manifest = buildTaskScratchManifest(input);
  const scratch = taskScratchRoot(input.workspaceRoot, input.taskId);
  const destination = NodePath.join(scratch, "manifest.json");
  if (NodeFS.existsSync(destination)) {
    const stat = NodeFS.lstatSync(destination);
    if (!stat.isFile() || stat.isSymbolicLink() || NodeFS.realpathSync(destination) !== destination)
      throw new Error("Task manifest path is redirected.");
    const existing = JSON.parse(NodeFS.readFileSync(destination, "utf8")) as { taskId?: unknown };
    if (existing.taskId !== input.taskId) throw new Error("Task manifest belongs to another task.");
  }
  const temporary = `${destination}.${NodeCrypto.randomUUID()}.pending`;
  const contents = `${JSON.stringify(manifest, null, 2)}\n`;
  try {
    NodeFS.writeFileSync(temporary, contents, { flag: "wx", mode: 0o600 });
    NodeFS.chmodSync(temporary, 0o600);
    NodeFS.renameSync(temporary, destination);
  } catch (error) {
    NodeFS.rmSync(temporary, { force: true });
    throw error;
  }
  return destination;
}
