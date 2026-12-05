// @effect-diagnostics nodeBuiltinImport:off
import { createHash } from "node:crypto";
import { createReadStream, constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { expandHomePath } from "../../pathExpansion.ts";
import { claudeProjectKey } from "./ClaudeShadowHome.ts";

export type ClaudeRepairStage = "backup-recover" | "resolve-link" | "match-sources" | "stage" | "publish";
export type ClaudeRepairErrno = "ENOENT" | "EACCES" | "EPERM" | "EEXIST" | "ENOTDIR" | "ELOOP" | "EXDEV" | "OTHER";
export type ClaudeRepairSkip = { readonly stage: ClaudeRepairStage; readonly code: ClaudeRepairErrno; readonly count: number };
const repairErrnos: readonly string[] = ["ENOENT", "EACCES", "EPERM", "EEXIST", "ENOTDIR", "ELOOP", "EXDEV"];
/** Suffix of a session folder set aside while its link is published; recovered on the next start. */
export const SESSION_BACKUP_SUFFIX = ".turnless-backup";

/**
 * Resolve only a session link created for a configured pooled account and
 * backed by the same transcript. This only reads filesystem metadata.
 */
export async function resolveClaudeSessionArtifactLink(input: {
  readonly configDir: string;
  readonly configDirs: readonly string[];
  readonly cwd: string;
  readonly sessionId: string;
}): Promise<{ readonly destination: string; readonly expectedTarget: string } | undefined> {
  return resolveLink(input, "");
}

async function resolveLink(input: {
  readonly configDir: string;
  readonly configDirs: readonly string[];
  readonly cwd: string;
  readonly sessionId: string;
}, suffix: "" | typeof SESSION_BACKUP_SUFFIX): Promise<{ readonly destination: string; readonly expectedTarget: string } | undefined> {
  if (!/^[a-zA-Z0-9-]+$/.test(input.sessionId))
    throw new Error("Invalid Claude session ID.");
  const key = claudeProjectKey(path.resolve(input.cwd));
  const project = (dir: string) =>
    path.join(path.resolve(expandHomePath(dir)), "projects", key);
  const ownProject = project(input.configDir);
  const destination = path.join(ownProject, input.sessionId + suffix);
  let ownProjectReal: string;
  try {
    ownProjectReal = await fs.realpath(ownProject);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  // Linked projects are managed by shared-history setup, not this repair.
  if (ownProjectReal !== ownProject) return undefined;
  let entry;
  try {
    entry = await fs.lstat(destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!entry.isSymbolicLink()) return undefined;
  const target = await fs.realpath(destination);
  const ownTranscript = await fs.realpath(path.join(ownProject, `${input.sessionId}.jsonl`));
  for (const configDir of input.configDirs) {
    const candidateProject = project(configDir);
    const candidate = path.join(candidateProject, input.sessionId);
    try {
      if ((await fs.realpath(candidateProject)) !== candidateProject) continue;
      const stat = await fs.lstat(candidate);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      if ((await fs.realpath(candidate)) !== target) continue;
      if ((await fs.realpath(path.join(candidateProject, `${input.sessionId}.jsonl`))) !== ownTranscript)
        continue;
      return { destination, expectedTarget: target };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  throw new Error("Claude session link does not match a configured account and transcript.");
}

/** Find real session directories belonging to the same linked transcript. */
async function matchingSessionDirectories(input: {
  readonly configDir: string;
  readonly configDirs: readonly string[];
  readonly cwd: string;
  readonly sessionId: string;
}): Promise<string[]> {
  if (!/^[a-zA-Z0-9-]+$/.test(input.sessionId)) throw new Error("Invalid Claude session ID.");
  const key = claudeProjectKey(path.resolve(input.cwd));
  const project = (dir: string) => path.join(path.resolve(expandHomePath(dir)), "projects", key);
  const ownProject = project(input.configDir);
  if ((await fs.realpath(ownProject)) !== ownProject) return [];
  const ownTranscript = await fs.realpath(path.join(ownProject, `${input.sessionId}.jsonl`));
  const seen = new Set<string>();
  for (const config of input.configDirs) {
    const candidateProject = project(config);
    try {
      if ((await fs.realpath(candidateProject)) !== candidateProject) continue;
      if ((await fs.realpath(path.join(candidateProject, `${input.sessionId}.jsonl`))) !== ownTranscript)
        continue;
      const candidate = path.join(candidateProject, input.sessionId);
      const stat = await fs.lstat(candidate);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      seen.add(await fs.realpath(candidate));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return [...seen];
}

async function digest(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * Stage a lossless union without modifying any input. The caller must ensure all
 * writers are stopped; this helper does not establish an idle boundary or
 * publish the staged directory. It rejects links and conflicting artifacts.
 */
export async function stageClaudeSessionArtifacts(
  sources: readonly string[],
  stage: string,
): Promise<void> {
  await fs.mkdir(stage, { mode: 0o700 });
  try {
    for (const source of sources) await mergeDirectory(source, stage);
  } catch (error) {
    await fs.rm(stage, { recursive: true, force: true });
    throw error;
  }
}

async function mergeDirectory(source: string, target: string): Promise<void> {
  const sourceStat = await fs.lstat(source);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink())
    throw new Error("Claude session artifact source must be a real directory.");
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) {
      try {
        await fs.mkdir(to, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const existing = await fs.lstat(to);
        if (!existing.isDirectory() || existing.isSymbolicLink())
          throw new Error("Claude session artifacts conflict.");
      }
      await mergeDirectory(from, to);
    } else if (entry.isFile()) {
      try {
        await fs.copyFile(from, to, constants.COPYFILE_EXCL);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const existing = await fs.lstat(to);
        if (!existing.isFile() || existing.isSymbolicLink() || (await digest(from)) !== (await digest(to)))
          throw new Error("Claude session artifacts conflict.");
      }
    } else {
      throw new Error("Claude session artifacts contain an unsupported entry.");
    }
  }
}

/**
 * Publish a staged directory over an expected link. The backup link is kept:
 * it is both recovery evidence and a reference to the original data. Caller
 * must exclude writers and other publishers for the whole operation.
 */
export async function publishClaudeSessionArtifacts(input: {
  readonly stage: string;
  readonly destination: string;
  readonly expectedTarget: string;
  readonly backup: string;
}): Promise<void> {
  const staged = await fs.lstat(input.stage);
  if (!staged.isDirectory() || staged.isSymbolicLink())
    throw new Error("Claude session staging path is not a real directory.");
  const current = await fs.lstat(input.destination);
  if (!current.isSymbolicLink() || (await fs.realpath(input.destination)) !== input.expectedTarget)
    throw new Error("Claude session directory changed before repair.");
  // Create a new symlink exclusively: macOS link() follows a symlink and
  // cannot hard-link a directory target. Both links live in the same parent,
  // so a relative link text has the same meaning in each location.
  const targetText = await fs.readlink(input.destination);
  await fs.symlink(targetText, input.backup);
  try {
    const saved = await fs.lstat(input.backup);
    const latest = await fs.lstat(input.destination);
    if (
      !saved.isSymbolicLink() ||
      latest.dev !== current.dev || latest.ino !== current.ino ||
      (await fs.readlink(input.backup)) !== targetText ||
      (await fs.readlink(input.destination)) !== targetText ||
      (await fs.realpath(input.backup)) !== input.expectedTarget
    )
      throw new Error("Claude session directory changed before repair.");
    await fs.unlink(input.destination);
    await fs.rename(input.stage, input.destination);
  } catch (error) {
    // Restore only into an absent path; retain the backup if another actor
    // created a destination in the meantime.
    try {
      await recoverClaudeSessionArtifacts(input.destination, input.backup, input.expectedTarget);
    } catch (recoveryError) {
      throw new AggregateError([error, recoveryError], "Claude session repair requires recovery.");
    }
    throw error;
  }
}

/** Restore an interrupted publication only when the destination is absent. */
export async function recoverClaudeSessionArtifacts(
  destination: string,
  backup: string,
  expectedTarget: string,
): Promise<boolean> {
  try {
    await fs.lstat(destination);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const saved = await fs.lstat(backup);
  if (!saved.isSymbolicLink() || (await fs.realpath(backup)) !== expectedTarget)
    throw new Error("Claude session repair backup is invalid.");
  // symlink() is exclusive: an already recreated destination is not replaced.
  // Both names must share a parent so relative symlinks keep their meaning.
  if (path.dirname(destination) !== path.dirname(backup))
    throw new Error("Claude session repair backup is not adjacent.");
  const targetText = await fs.readlink(backup);
  await fs.symlink(targetText, destination);
  await fs.unlink(backup);
  return true;
}

/**
 * Prepare and publish one already-validated link. The caller must establish
 * that the session's writers are stopped and keep them stopped throughout;
 * this function deliberately performs no process discovery.
 */
export async function materializeClaudeSessionArtifacts(input: {
  readonly destination: string;
  readonly expectedTarget: string;
  readonly sources: readonly string[];
  readonly backup: string;
  readonly onStage?: (stage: ClaudeRepairStage) => void;
}): Promise<void> {
  const parent = path.dirname(input.destination);
  if (path.dirname(input.backup) !== parent)
    throw new Error("Claude session backup must be beside the session.");
  input.onStage?.("stage");
  const scratch = await fs.mkdtemp(path.join(parent, ".turnless-session-"));
  const stage = path.join(scratch, "staged");
  try {
    await stageClaudeSessionArtifacts(input.sources, stage);
    input.onStage?.("publish");
    await publishClaudeSessionArtifacts({
      stage,
      destination: input.destination,
      expectedTarget: input.expectedTarget,
      backup: input.backup,
    });
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Repair only while a caller-provided guard holds exclusive access and has
 * confirmed that the session's writers have exited. A missing guard is a
 * refusal, not evidence of idleness.
 */
export async function repairClaudeSessionArtifactLink(input: {
  readonly configDir: string;
  readonly configDirs: readonly string[];
  readonly cwd: string;
  readonly sessionId: string;
  readonly acquireIdle: () => Promise<(() => Promise<void>) | undefined>;
  readonly onStage?: (stage: ClaudeRepairStage) => void;
}): Promise<"repaired" | "unchanged" | "not-idle"> {
  const release = await input.acquireIdle();
  if (!release) return "not-idle";
  try {
    input.onStage?.("backup-recover");
    const backup = await resolveLink(input, SESSION_BACKUP_SUFFIX);
    if (backup) {
      const destination = backup.destination.slice(0, -SESSION_BACKUP_SUFFIX.length);
      const restored = await recoverClaudeSessionArtifacts(destination, backup.destination, backup.expectedTarget);
      if (!restored) {
        const [saved, current] = await Promise.all([fs.lstat(backup.destination), fs.lstat(destination)]);
        // Before unlink both names may be distinct symlinks with the same
        // link text. Remove only a validated redundant backup.
        if (current.isSymbolicLink() && saved.isSymbolicLink() &&
            (await fs.readlink(destination)) === (await fs.readlink(backup.destination)) &&
            (await fs.realpath(destination)) === backup.expectedTarget)
          await fs.unlink(backup.destination);
      }
    }
    input.onStage?.("resolve-link");
    const link = await resolveClaudeSessionArtifactLink(input);
    if (!link) return "unchanged";
    input.onStage?.("match-sources");
    const sources = await matchingSessionDirectories(input);
    await materializeClaudeSessionArtifacts({
      ...link,
      sources,
      backup: `${link.destination}${SESSION_BACKUP_SUFFIX}`,
      ...(input.onStage ? { onStage: input.onStage } : {}),
    });
    return "repaired";
  } finally {
    await release();
  }
}

/**
 * Prepare known sessions while the caller holds the startup idle fence. No
 * contents or paths are reported. The caller must prevent session starts
 * until this completes, including on errors.
 */
export async function repairClaudeSessionsAtStartup(input: {
  readonly configDirs: readonly string[];
  readonly workspaces: readonly string[];
  readonly acquireIdle: () => Promise<(() => Promise<void>) | undefined>;
}): Promise<{ readonly repaired: number; readonly skipped: number; readonly idle: boolean; readonly skipCounts?: readonly ClaudeRepairSkip[] }> {
  const release = await input.acquireIdle();
  if (!release) return { repaired: 0, skipped: 0, idle: false };
  try {
    const candidates: Array<{ configDir: string; cwd: string; sessionId: string }> = [];
    for (const configDir of new Set(input.configDirs)) {
      for (const cwd of new Set(input.workspaces)) {
        const dir = path.join(path.resolve(expandHomePath(configDir)), "projects", claudeProjectKey(path.resolve(cwd)));
        let entries;
        try {
          if ((await fs.realpath(dir)) !== dir) continue;
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        const ids = new Set<string>();
        for (const entry of entries) {
          const name = entry.name.endsWith(SESSION_BACKUP_SUFFIX)
            ? entry.name.slice(0, -SESSION_BACKUP_SUFFIX.length)
            : entry.name;
          // Project folders may contain links such as "memory" that are not
          // sessions. Only a session link has a sibling transcript; keep any
          // interrupted backup eligible for recovery even if it is missing.
          if (entry.isSymbolicLink() && !entry.name.endsWith(SESSION_BACKUP_SUFFIX)) {
            try { await fs.lstat(path.join(dir, `${name}.jsonl`)); }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
              throw error;
            }
          }
          if ((entry.isDirectory() || entry.isSymbolicLink()) && /^[a-zA-Z0-9-]+$/.test(name))
            ids.add(name);
        }
        for (const sessionId of ids) candidates.push({ configDir, cwd, sessionId });
        if (candidates.length > 10_000) throw new Error("Claude session repair inventory is too large.");
      }
    }
    let repaired = 0;
    let skipped = 0;
    const skips = new Map<string, ClaudeRepairSkip>();
    for (const candidate of candidates) {
      let stage: ClaudeRepairStage = "backup-recover";
      try {
        const outcome = await repairClaudeSessionArtifactLink({
          ...candidate,
          configDirs: input.configDirs,
          acquireIdle: async () => async () => {},
          onStage: (value) => { stage = value; },
        });
        if (outcome === "repaired") repaired++;
      } catch (error) {
        const raw = (error as NodeJS.ErrnoException | null)?.code;
        const code: ClaudeRepairErrno = typeof raw === "string" && repairErrnos.includes(raw) ? raw as ClaudeRepairErrno : "OTHER";
        const key = `${stage}:${code}`;
        const old = skips.get(key);
        skips.set(key, { stage, code, count: (old?.count ?? 0) + 1 });
        skipped++;
      }
    }
    return { repaired, skipped, idle: true, ...(skips.size ? { skipCounts: [...skips.values()] } : {}) };
  } finally {
    await release();
  }
}
