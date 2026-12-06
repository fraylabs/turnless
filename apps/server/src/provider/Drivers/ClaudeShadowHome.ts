// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import type { ClaudeSettings } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { expandHomePath } from "../../pathExpansion.ts";
import { resolveClaudeSecureStorageConfigDir } from "./ClaudeHome.ts";

const execute = NodeUtil.promisify(NodeChildProcess.execFile);
const AuthStatus = Schema.Struct({
  loggedIn: Schema.Boolean,
  email: Schema.optionalKey(Schema.String),
  authMethod: Schema.optionalKey(Schema.String),
});
const decodeAuth = Schema.decodeUnknownSync(Schema.fromJsonString(AuthStatus));

// Claude SDK 0.3.260's project key (nm/xu) uses this encoding, including its
// 200-character limit. Share this one project's transcripts, not all projects.
export function claudeProjectKey(cwd: string): string {
  const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  if (encoded.length <= 200) return encoded;
  let hash = 0;
  for (let i = 0; i < cwd.length; i++) hash = ((hash << 5) - hash + cwd.charCodeAt(i)) | 0;
  return `${encoded.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

/**
 * The project key Claude files a session's transcript under. Claude runs in the real
 * folder, so a linked workspace (one folder a link to another) is keyed by its target.
 */
export function claudeCwdKey(cwd: string): string {
  const resolved = NodePath.resolve(cwd);
  try {
    return claudeProjectKey(NodeFS.realpathSync(resolved));
  } catch {
    return claudeProjectKey(resolved);
  }
}

/**
 * Whether Claude has a saved conversation to resume: its transcript under any of the
 * account's config folders. A brand-new seat records its session ID before its first
 * turn runs; if that first start fails, there is nothing to resume, and resuming
 * fails every retry with "No conversation found with session ID".
 */
export function claudeTranscriptExists(
  configDirs: ReadonlyArray<string | undefined>,
  cwd: string,
  sessionId: string,
): boolean {
  if (!/^[a-zA-Z0-9-]+$/.test(sessionId)) return false;
  const key = claudeCwdKey(cwd);
  return configDirs.some(
    (dir) =>
      dir !== undefined &&
      dir.trim() !== "" &&
      NodeFS.existsSync(
        NodePath.join(NodePath.resolve(expandHomePath(dir)), "projects", key, `${sessionId}.jsonl`),
      ),
  );
}

/**
 * A shadow account either stands alone (its login folder holds its own
 * history) or shares one project's history with a base directory. Sharing is
 * requested by setting the base directory or the shared project; it then
 * needs both.
 */
export function claudeSharesShadowHistory(
  config: Pick<ClaudeSettings, "homePath"> &
    Partial<Pick<ClaudeSettings, "shadowHomePath" | "historyProjectPath">>,
): boolean {
  if (!config.shadowHomePath?.trim()) return false;
  const home = config.homePath.trim();
  const project = config.historyProjectPath?.trim() ?? "";
  if (!home && !project) return false;
  if (!home || !project)
    throw new Error(
      "Claude shared history needs both a base history directory and a shared project. Set both, or clear both to use the account's own login folder.",
    );
  return true;
}

export async function verifyClaudeShadowAccount(
  config: ClaudeSettings,
  environment: NodeJS.ProcessEnv,
  executable?: string,
  cwd?: string,
  instanceId = "claudeAgent",
  scopeClaudeSecureStorage = false,
): Promise<void> {
  if (!config.shadowHomePath?.trim()) return;
  if (!config.expectedAccountEmail?.trim())
    throw new Error("Claude account directory requires an expected account email.");
  claudeSharesShadowHistory(config);
  for (const name of [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
    "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
    "CLAUDE_CODE_PROJECT_DIR_NAME",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
  ]) {
    if (environment[name]?.trim())
      throw new Error(
        `Claude shadow subscription conflicts with ${name}. Remove the override for this account.`,
      );
  }
  const shadow = NodePath.resolve(expandHomePath(config.shadowHomePath));
  if (
    environment.CLAUDE_CONFIG_DIR !== shadow ||
    environment.CLAUDE_SECURESTORAGE_CONFIG_DIR !==
      resolveClaudeSecureStorageConfigDir(config, instanceId, environment, scopeClaudeSecureStorage)
  ) {
    throw new Error("Claude shadow account environment does not match its configured directory.");
  }
  if (!(await NodeFSP.stat(shadow)).isDirectory())
    throw new Error("Claude shadow account directory is missing.");
  const result = await execute(
    executable ?? expandHomePath(config.binaryPath || "claude"),
    ["auth", "status", "--json"],
    {
      env: environment,
      ...(cwd ? { cwd } : {}),
      timeout: 20_000,
      maxBuffer: 64 * 1024,
    },
  );
  const auth = decodeAuth(result.stdout);
  if (
    !auth.loggedIn ||
    auth.authMethod !== "claude.ai" ||
    auth.email?.toLowerCase() !== config.expectedAccountEmail.trim().toLowerCase()
  ) {
    throw new Error(
      "Claude shadow login does not match the expected subscription account. Sign in to the configured shadow directory.",
    );
  }
}

async function linkDirectory(source: string, destination: string): Promise<void> {
  for (const parent of [NodePath.dirname(source), NodePath.dirname(destination)]) {
    await NodeFSP.mkdir(parent, { recursive: true, mode: 0o700 });
    if ((await NodeFSP.realpath(parent)) !== parent)
      throw new Error("Claude history parents must not redirect to another directory.");
  }
  await NodeFSP.mkdir(source, { recursive: true, mode: 0o700 });
  if ((await NodeFSP.realpath(source)) !== source)
    throw new Error("Claude shared history must not redirect to another project.");
  try {
    const existing = await NodeFSP.lstat(destination);
    if (
      !existing.isSymbolicLink() ||
      (await NodeFSP.realpath(destination)) !== (await NodeFSP.realpath(source))
    ) {
      throw new Error(
        `Claude history destination already exists: ${destination}. It was not overwritten.`,
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await NodeFSP.symlink(source, destination, "dir");
  }
}

export async function prepareClaudeShadowHistory(
  config: ClaudeSettings,
  cwd: string,
  sessionId: string,
  resuming = false,
): Promise<void> {
  // A standalone account keeps its own history in its login folder.
  if (!claudeSharesShadowHistory(config)) return;
  const project = NodePath.resolve(expandHomePath(config.historyProjectPath));
  if (NodePath.resolve(cwd) !== project)
    throw new Error("This workspace is outside the Claude account's shared history project.");
  if (!/^[a-zA-Z0-9-]+$/.test(sessionId)) throw new Error("Invalid Claude session ID.");
  const base = await NodeFSP.realpath(NodePath.resolve(expandHomePath(config.homePath)));
  const shadow = await NodeFSP.realpath(NodePath.resolve(expandHomePath(config.shadowHomePath)));
  if (base === shadow) throw new Error("Claude shadow and history directories must be separate.");
  const key = claudeProjectKey(project);
  if (resuming) {
    const transcript = NodePath.join(base, "projects", key, `${sessionId}.jsonl`);
    if (
      !(await NodeFSP.lstat(transcript)).isFile() ||
      (await NodeFSP.realpath(transcript)) !== transcript
    ) {
      throw new Error("Claude resume transcript must exist inside the shared project.");
    }
  }
  await linkDirectory(NodePath.join(base, "projects", key), NodePath.join(shadow, "projects", key));
  // SDK 0.3.260 fileHistory is scoped by sessionId. Do not share session-env
  // (shell exports may contain account secrets), settings, credentials or caches.
  for (const directory of ["file-history"]) {
    await linkDirectory(
      NodePath.join(base, directory, sessionId),
      NodePath.join(shadow, directory, sessionId),
    );
  }
}
