// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off - set-aside folders are stamped with wall-clock time.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { claudeProjectKey } from "./ClaudeShadowHome.ts";

/**
 * One auto-memory folder per project, shared by every pooled Claude account.
 *
 * Claude keeps a project's memory in <CLAUDE_CONFIG_DIR>/projects/<key>/memory, so each
 * account had its own and a seat that moved accounts lost its learned rules. Turnless
 * points every session at this folder with the `autoMemoryDirectory` setting instead.
 * A symlinked default folder is no substitute: Claude Code 2.1.294 loads the linked
 * MEMORY.md but treats the files behind it as outside the memory folder and asks for
 * permission to read them.
 *
 * Only memory is shared, never credentials, settings, session-env or caches.
 */
export function claudeSharedMemoryRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.TURNLESS_CLAUDE_MEMORY_ROOT?.trim();
  return NodePath.resolve(
    override || NodePath.join(NodeOS.homedir(), ".turnless-accounts", "claude-memory"),
  );
}

/**
 * The folder Claude names a project's memory after: the main working copy of its git
 * repository, so subfolders and worktrees share one memory, or the folder itself.
 */
export function claudeMemoryProjectPath(cwd: string): string {
  const start = realpathOr(cwd);
  for (let dir = start; ; dir = NodePath.dirname(dir)) {
    const dotGit = NodePath.join(dir, ".git");
    const stat = lstatOrUndefined(dotGit);
    if (stat?.isDirectory()) return dir;
    if (stat?.isFile()) return mainWorkingCopy(dir, dotGit) ?? dir;
    if (NodePath.dirname(dir) === dir) return start;
  }
}

function mainWorkingCopy(dir: string, dotGit: string): string | undefined {
  try {
    const match = /^gitdir:\s*(.+)$/m.exec(NodeFS.readFileSync(dotGit, "utf8"));
    if (!match?.[1]) return undefined;
    const gitDir = NodePath.resolve(dir, match[1].trim());
    const commonDir = NodePath.resolve(
      gitDir,
      NodeFS.readFileSync(NodePath.join(gitDir, "commondir"), "utf8").trim(),
    );
    return NodePath.basename(commonDir) === ".git"
      ? realpathOr(NodePath.dirname(commonDir))
      : undefined;
  } catch {
    return undefined;
  }
}

export function claudeSharedMemoryDir(root: string, cwd: string): string {
  return NodePath.join(root, claudeProjectKey(claudeMemoryProjectPath(cwd)));
}

const pending = new Map<string, Promise<unknown>>();

/**
 * Makes the shared folder for this project and adopts each account's own memory folder
 * into it. Files are only ever added: a file missing here is copied, an identical one
 * is skipped, MEMORY.md takes the union of both indexes' lines, and any other file
 * that differs is kept beside ours as <name>.from-<account><ext>. The adopted folder
 * is then set aside as memory.pre-merge-<stamp> and replaced with a link here, so a
 * plain `claude` run sees the same index. Links already in place (pointing anywhere)
 * have their target merged and are re-pointed; their target is never touched.
 */
export async function prepareClaudeSharedMemory(input: {
  readonly root: string;
  readonly cwd: string;
  readonly configDirs: ReadonlyArray<string>;
  readonly now?: Date;
}): Promise<{ readonly dir: string; readonly failures: ReadonlyArray<string> }> {
  const dir = claudeSharedMemoryDir(input.root, input.cwd);
  const previous = pending.get(dir) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(() => adoptAll(dir, input.cwd, input.configDirs, input.now ?? new Date()));
  pending.set(dir, run);
  try {
    return { dir, failures: await run };
  } finally {
    if (pending.get(dir) === run) pending.delete(dir);
  }
}

/**
 * A character's own memory folder for this project: <root>/characters/<thread>/<key>.
 * Project keys start with "-", so "characters" never collides with one.
 */
export function claudeCharacterMemoryDir(root: string, threadId: string, cwd: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(threadId)) throw new Error("Invalid character thread id.");
  return NodePath.join(
    root,
    "characters",
    threadId,
    claudeProjectKey(claudeMemoryProjectPath(cwd)),
  );
}

/**
 * Gives a character its own memory, so what one character saves is never loaded by
 * another. The first time, the folder starts as a copy of the project's shared folder
 * (`seedFrom`), which is only read and stays as it was; from then on the two diverge
 * and the character's folder is never seeded again. Plain files and folders are copied;
 * anything else is skipped.
 */
export async function prepareClaudeCharacterMemory(input: {
  readonly root: string;
  readonly threadId: string;
  readonly cwd: string;
  readonly seedFrom: string;
}): Promise<{ readonly dir: string; readonly seeded: boolean }> {
  const dir = claudeCharacterMemoryDir(input.root, input.threadId, input.cwd);
  const previous = pending.get(dir) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(() => seedOnce(dir, input.seedFrom));
  pending.set(dir, run);
  try {
    return { dir, seeded: await run };
  } finally {
    if (pending.get(dir) === run) pending.delete(dir);
  }
}

async function seedOnce(dir: string, seedFrom: string): Promise<boolean> {
  if (await NodeFSP.lstat(dir).catch(() => undefined)) return false;
  const parent = NodePath.dirname(dir);
  await NodeFSP.mkdir(parent, { recursive: true, mode: 0o700 });
  const temp = await NodeFSP.mkdtemp(NodePath.join(parent, ".seed-"));
  try {
    await NodeFSP.chmod(temp, 0o700);
    const seed = await NodeFSP.stat(seedFrom).catch(() => undefined);
    if (seed?.isDirectory()) await copyTree(seedFrom, temp);
    await NodeFSP.rename(temp, dir);
    return true;
  } catch (cause) {
    await NodeFSP.rm(temp, { recursive: true, force: true });
    // Another server got there first: theirs is the character's folder.
    if (await NodeFSP.lstat(dir).catch(() => undefined)) return false;
    throw cause;
  }
}

async function copyTree(source: string, destination: string): Promise<void> {
  for (const entry of await NodeFSP.readdir(source, { withFileTypes: true })) {
    const from = NodePath.join(source, entry.name);
    const to = NodePath.join(destination, entry.name);
    if (entry.isDirectory()) {
      await NodeFSP.mkdir(to, { mode: 0o700 });
      await copyTree(from, to);
    } else if (entry.isFile()) {
      await NodeFSP.copyFile(from, to, NodeFS.constants.COPYFILE_EXCL);
    }
  }
}

async function adoptAll(
  dir: string,
  cwd: string,
  configDirs: ReadonlyArray<string>,
  now: Date,
): Promise<ReadonlyArray<string>> {
  await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
  const shared = await NodeFSP.realpath(dir);
  const key = claudeProjectKey(claudeMemoryProjectPath(cwd));
  const failures: string[] = [];
  const seen = new Set<string>();
  for (const configDir of configDirs) {
    const projectDir = NodePath.join(configDir, "projects", key);
    const realProjectDir = await NodeFSP.realpath(projectDir).catch(() => undefined);
    // An account that never opened this project has nothing to adopt.
    if (!realProjectDir || seen.has(realProjectDir)) continue;
    seen.add(realProjectDir);
    try {
      await adoptOne(NodePath.join(realProjectDir, "memory"), shared, accountTag(configDir), now);
    } catch (cause) {
      failures.push(`${configDir}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
  return failures;
}

async function adoptOne(memory: string, shared: string, tag: string, now: Date): Promise<void> {
  const stat = await NodeFSP.lstat(memory).catch(() => undefined);
  if (stat?.isSymbolicLink()) {
    const target = await NodeFSP.realpath(memory).catch(() => undefined);
    if (target === shared) return;
    if (target && (await NodeFSP.stat(target)).isDirectory()) await mergeInto(target, shared, tag);
    await NodeFSP.unlink(memory);
  } else if (stat?.isDirectory()) {
    await mergeInto(memory, shared, tag);
    await NodeFSP.rename(memory, await freeName(memory, `memory.pre-merge-${stamp(now)}`));
  } else if (stat) {
    return; // Not a folder: leave it for a person to look at.
  }
  await NodeFSP.symlink(shared, memory);
}

async function mergeInto(source: string, destination: string, tag: string): Promise<void> {
  await NodeFSP.mkdir(destination, { recursive: true, mode: 0o700 });
  for (const entry of await NodeFSP.readdir(source, { withFileTypes: true })) {
    const from = NodePath.join(source, entry.name);
    const to = NodePath.join(destination, entry.name);
    if (entry.isDirectory()) {
      await mergeInto(from, to, tag);
      continue;
    }
    if (!entry.isFile()) continue;
    const incoming = await NodeFSP.readFile(from);
    const existing = await NodeFSP.readFile(to).catch(() => undefined);
    if (existing === undefined) {
      await NodeFSP.copyFile(from, to, NodeFS.constants.COPYFILE_EXCL);
    } else if (existing.equals(incoming)) {
      continue;
    } else if (entry.name === "MEMORY.md") {
      await NodeFSP.writeFile(to, unionLines(existing.toString("utf8"), incoming.toString("utf8")));
    } else {
      await keepBeside(to, incoming, tag);
    }
  }
}

function unionLines(ours: string, theirs: string): string {
  const have = new Set(ours.split("\n").map((line) => line.trimEnd()));
  const added = theirs
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0 && !have.has(line));
  if (added.length === 0) return ours;
  return `${ours.replace(/\n*$/, "\n")}${added.join("\n")}\n`;
}

async function keepBeside(to: string, incoming: Buffer, tag: string): Promise<void> {
  const ext = NodePath.extname(to);
  const stem = to.slice(0, to.length - ext.length);
  for (let n = 1; ; n++) {
    const candidate = `${stem}.from-${tag}${n === 1 ? "" : `-${n}`}${ext}`;
    const existing = await NodeFSP.readFile(candidate).catch(() => undefined);
    if (existing?.equals(incoming)) return;
    if (existing === undefined) {
      await NodeFSP.writeFile(candidate, incoming, { flag: "wx" });
      return;
    }
  }
}

async function freeName(memory: string, base: string): Promise<string> {
  const parent = NodePath.dirname(memory);
  for (let n = 1; ; n++) {
    const candidate = NodePath.join(parent, n === 1 ? base : `${base}-${n}`);
    if (!(await NodeFSP.lstat(candidate).catch(() => undefined))) return candidate;
  }
}

function accountTag(configDir: string): string {
  return (
    NodePath.basename(configDir)
      .replace(/^\./, "")
      .replace(/[^a-zA-Z0-9_-]/g, "-") || "account"
  );
}

function stamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
}

function realpathOr(path: string): string {
  try {
    return NodeFS.realpathSync(path);
  } catch {
    return NodePath.resolve(path);
  }
}

function lstatOrUndefined(path: string): NodeFS.Stats | undefined {
  try {
    return NodeFS.lstatSync(path);
  } catch {
    return undefined;
  }
}
