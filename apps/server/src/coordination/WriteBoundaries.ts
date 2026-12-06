// @effect-diagnostics nodeBuiltinImport:off - read once per session start, synchronously
/**
 * Where Turnless agents may write. An agent whose working folder is inside a
 * Board's company workspace writes inside that workspace; other projects use
 * their working folder. Each seat also gets private scratch and tool caches.
 * Reads are unrestricted. Each CLI enforces this natively: Codex through its
 * workspace-write sandbox, Claude through its Bash sandbox plus an edit check.
 *
 * Exceptions live in one place, `write-boundaries.json` in the Turnless data
 * root, so they change without a release:
 *   { "version": 1, "enabled": true, "workspaces": ["/abs/path"], "exceptions": ["~/.foo"],
 *     "seats": { "<threadId>": ["/some/folder"] } }
 * A seat list containing "*" leaves that seat unbounded. Administrators may
 * also change the app-wide enabled setting through the Turnless MCP command.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { storedCompanies } from "../board/CompanyDirectoryFile.ts";
import { workspaceDirName, workspacePath } from "./workspaceDir.ts";

/** Tool caches and stores that builds write outside the workspace. */
export const DEFAULT_WRITE_EXCEPTIONS: ReadonlyArray<string> = [
  "~/.npm",
  "~/.cache",
  "~/.bun",
  "~/.cargo",
  "~/.rustup",
  "~/.local/share/pnpm",
  "~/Library/pnpm",
  "~/Library/Caches",
  "~/Library/Developer",
  "~/.expo",
  "~/.aws/cli",
  "~/.aws/sso",
  "~/.wrangler",
  "~/Library/Preferences/.wrangler",
];

/**
 * Commands Claude's Bash sandbox runs outside it, when run as a single command:
 * they need the keychain or SSH, which its sandbox blocks. Codex needs none.
 */
export const DEFAULT_UNSANDBOXED_COMMANDS: ReadonlyArray<string> = ["git", "gh"];

export interface WriteBoundary {
  /** The Board workspace the agent works in. */
  readonly workspace: string;
  /** The agent's own temporary folder, used as TMPDIR instead of /tmp. */
  readonly scratch: string;
  /** Every folder the agent may write, including workspace and scratch. */
  readonly writable: ReadonlyArray<string>;
  /** Commands Claude runs outside its Bash sandbox (see DEFAULT_UNSANDBOXED_COMMANDS). */
  readonly unsandboxed: ReadonlyArray<string>;
}

interface BoundaryConfig {
  readonly enabled?: boolean;
  /** Workspaces to bound, replacing those found from the Board databases. */
  readonly workspaces?: ReadonlyArray<string>;
  readonly exceptions?: ReadonlyArray<string>;
  /** Company-specific exceptions replace that company's Downloads and legacy global defaults. */
  readonly companyExceptions?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly unsandboxedCommands?: ReadonlyArray<string>;
  readonly seats?: Readonly<Record<string, ReadonlyArray<string>>>;
  /**
   * Programs one seat runs outside Claude's sandbox, on top of unsandboxedCommands:
   * GPU and system-service tools (Blender, the iOS Simulator) that can't run inside
   * it, without taking the whole seat out. Claude seats only; Codex has no
   * per-command exception.
   */
  readonly seatCommands?: Readonly<Record<string, ReadonlyArray<string>>>;
}

export const DEFAULT_COMPANY_WRITE_EXCEPTIONS: ReadonlyArray<string> = ["~/Downloads"];

const boundaryConfigPath = (dataRoot: string) => NodePath.join(dataRoot, "write-boundaries.json");

function readBoundaryConfig(dataRoot: string): BoundaryConfig {
  const value = readJson(boundaryConfigPath(dataRoot));
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as BoundaryConfig)
    : {};
}

/** Update the app-owned global boundary setting without editing any other setting. */
export function setWriteBoundaryEnabled(dataRoot: string, enabled: boolean): void {
  if (!NodePath.isAbsolute(dataRoot)) throw Error("Turnless data root must be an absolute path.");
  const filename = boundaryConfigPath(dataRoot);
  let current: BoundaryConfig = {};
  if (NodeFS.existsSync(filename)) {
    const stat = NodeFS.lstatSync(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || NodeFS.realpathSync(filename) !== filename)
      throw Error("Write boundary settings are redirected.");
    let parsed: unknown;
    try {
      parsed = JSON.parse(NodeFS.readFileSync(filename, "utf8"));
    } catch {
      throw Error("Write boundary settings could not be read; no change was made.");
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
      throw Error("Write boundary settings are invalid; no change was made.");
    current = parsed as BoundaryConfig;
  }
  const temporary = `${filename}.${NodeCrypto.randomUUID()}.pending`;
  NodeFS.writeFileSync(temporary, `${JSON.stringify({ ...current, version: 1, enabled }, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  try {
    NodeFS.renameSync(temporary, filename);
  } catch (cause) {
    NodeFS.rmSync(temporary, { force: true });
    throw cause;
  }
}

/** Company-scoped additions, with Downloads allowed on a company's first run. */
export function companyWriteExceptions(dataRoot: string, companyId: string): ReadonlyArray<string> {
  const config = readBoundaryConfig(dataRoot);
  return (
    config.companyExceptions?.[companyId] ?? [
      ...DEFAULT_COMPANY_WRITE_EXCEPTIONS,
      ...(config.exceptions ?? []),
    ]
  );
}

/** Replace only this company's exception list; retain legacy/global boundary settings. */
export function setCompanyWriteExceptions(
  dataRoot: string,
  companyId: string,
  exceptions: ReadonlyArray<string>,
): void {
  const filename = boundaryConfigPath(dataRoot);
  if (
    NodeFS.existsSync(filename) &&
    (!NodeFS.lstatSync(filename).isFile() || NodeFS.realpathSync(filename) !== filename)
  )
    throw Error("Write boundary settings are redirected");
  const current = readBoundaryConfig(dataRoot);
  const next = {
    ...current,
    version: 1,
    companyExceptions: { ...(current.companyExceptions ?? {}), [companyId]: [...exceptions] },
  };
  const temporary = `${filename}.${NodeCrypto.randomUUID()}.pending`;
  NodeFS.writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  NodeFS.renameSync(temporary, filename);
}

/** Normalize an administrator-selected exception without allowing broad roots. */
export function normalizeCompanyWriteException(
  value: string,
  companyFolder: string,
  home = NodeOS.homedir(),
): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4000 || trimmed === "*") throw Error("Choose a specific folder");
  const expanded = expandHome(trimmed, home);
  if (!NodePath.isAbsolute(expanded)) throw Error("Choose an absolute folder path");
  const normalized = NodePath.resolve(expanded);
  const normalizedHome = NodePath.resolve(home);
  const normalizedCompany = NodePath.resolve(companyFolder);
  const filesystemRoot = NodePath.parse(normalized).root;
  if (
    normalized === filesystemRoot ||
    NodePath.dirname(normalized) === filesystemRoot ||
    normalized === normalizedHome ||
    inside(normalized, normalizedCompany) ||
    inside(normalizedCompany, normalized)
  )
    throw Error("The company folder and broad parent folders cannot be added as exceptions");
  return trimmed.startsWith("~/")
    ? `~/${NodePath.relative(normalizedHome, normalized)}`
    : normalized;
}

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(NodeFS.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};

const expandHome = (path: string, home: string) =>
  path === "~" ? home : path.startsWith("~/") ? NodePath.join(home, path.slice(2)) : path;

const inside = (path: string, root: string) =>
  path === root || path.startsWith(root.endsWith(NodePath.sep) ? root : root + NodePath.sep);

/** Board workspaces: each Board database sits at <workspace>/<workspace folder>/.../board.sqlite. */
export const boardWorkspaces = (dataRoot: string): ReadonlyArray<string> => {
  const view = readJson(NodePath.join(dataRoot, "board-view.json")) as
    | { database?: unknown; projects?: ReadonlyArray<{ database?: unknown }> }
    | undefined;
  const roots = new Set<string>();
  for (const project of view?.projects ?? (view?.database ? [view] : [])) {
    if (typeof project.database !== "string") continue;
    // Managed Boards live under app data. Its location may itself be inside
    // somebody's workspace scratch folder; that does not grant that whole company.
    if (
      inside(
        NodePath.resolve(project.database),
        NodePath.join(NodePath.resolve(dataRoot), "boards"),
      )
    )
      continue;
    const workspace = boardWorkspaceForDatabase(project.database, dataRoot);
    if (workspace) roots.add(workspace);
  }
  return [...roots];
};

/** The legacy Board-database guess, retained as a migration fallback. */
export const boardWorkspaceForDatabase = (
  database: string,
  dataRoot: string,
): string | undefined => {
  if (inside(NodePath.resolve(database), NodePath.join(NodePath.resolve(dataRoot), "boards")))
    return undefined;
  const at = database.indexOf(`${NodePath.sep}${workspaceDirName()}${NodePath.sep}`);
  return at > 0 ? database.slice(0, at) : undefined;
};

const companyForCwd = (
  dataRoot: string,
  cwd: string,
  threadId: string,
): { id: string; root: string } | undefined | null => {
  let companies: ReturnType<typeof storedCompanies>["companies"];
  try {
    ({ companies } = storedCompanies(dataRoot));
  } catch {
    // A damaged directory still permits a session with a cwd boundary.
    return null;
  }
  const candidates = companies.flatMap((company) => {
    if (typeof company.folder !== "string" || !NodePath.isAbsolute(company.folder)) return [];
    const root = NodePath.resolve(company.folder);
    return inside(cwd, root) ? [{ id: company.id, root, specificity: root.length }] : [];
  });
  const match = candidates.toSorted((left, right) => right.specificity - left.specificity)[0];
  if (match) return { id: match.id, root: match.root };
  const bySeat = companies.find(
    (company) =>
      typeof company.folder === "string" &&
      NodePath.isAbsolute(company.folder) &&
      company.teams.some((team) => team.threadIds.includes(threadId)),
  );
  return bySeat && typeof bySeat.folder === "string"
    ? { id: bySeat.id, root: NodePath.resolve(bySeat.folder) }
    : undefined;
};

/** Leave room for macOS's 104-byte Unix socket paths; preserve documented scratch. */
const realWorkspace = (workspace: string): string => {
  try {
    return NodeFS.realpathSync(workspace);
  } catch {
    return NodePath.resolve(workspace);
  }
};

export const agentScratch = (
  linkedWorkspace: string,
  threadId: string,
  platform = process.platform,
  temporaryRoot = NodeOS.tmpdir(),
  fallbackRoot = "/tmp",
): string => {
  // A project opened through a linked folder still gets a scratch path with no link
  // in it: ActAs refuses to copy a connection into a folder reached through a link.
  const workspace = realWorkspace(linkedWorkspace);
  const normal = workspacePath(workspace, "tmp", threadId);
  NodeFS.mkdirSync(normal, { recursive: true, mode: 0o700 });
  // Scratch never belongs in the project's repository.
  try {
    NodeFS.writeFileSync(workspacePath(workspace, ".gitignore"), "*\n", {
      flag: "wx",
      mode: 0o644,
    });
  } catch {}
  if (platform !== "darwin" || Buffer.byteLength(normal) <= 72) return normal;
  const name = NodeCrypto.createHash("sha256")
    .update(`${NodePath.resolve(workspace)}\0${threadId}`)
    .digest("base64url")
    .slice(0, 14);
  // Prefer the workspace. Long project paths use a separately granted private
  // directory under the temporary root's nearest short ancestor.
  let root = NodeFS.realpathSync(temporaryRoot);
  while (
    Buffer.byteLength(NodePath.join(root, `tl-${name}`)) > 72 &&
    NodePath.dirname(root) !== root
  )
    root = NodePath.dirname(root);
  const candidates = [
    workspacePath(workspace, "t", name),
    NodePath.join(root, `tl-${name}`),
    NodePath.join(NodeFS.realpathSync(fallbackRoot), `tl-${name}`),
  ];
  const scratch = candidates.find((path) => Buffer.byteLength(path) <= 72);
  if (!scratch)
    throw Error(
      "Turnless could not find a short temporary folder. Check folder access and try again.",
    );
  NodeFS.mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const stat = NodeFS.lstatSync(scratch);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.())
    throw Error("Turnless's temporary folder must be a private directory owned by this account.");
  NodeFS.chmodSync(scratch, 0o700);
  return scratch;
};

export const writeBoundaryFor = (input: {
  readonly threadId: string;
  readonly cwd: string | undefined;
  readonly dataRoot?: string | undefined;
  /** The agent's HOME, which "~" in exceptions means; defaults to the server's. */
  readonly home?: string | undefined;
  /** Folders the CLI itself must write, such as Claude's own config folder. */
  readonly own?: ReadonlyArray<string>;
}): WriteBoundary | null => {
  const dataRoot = input.dataRoot ?? process.env.TURNLESS_EXPERIMENT_ROOT;
  if (!dataRoot || !input.cwd || !NodePath.isAbsolute(input.cwd)) return null;
  const config = readBoundaryConfig(dataRoot);
  if (config.enabled === false) return null;
  // "*" for a seat means no boundary: only for the person who installs the app
  // themselves, until Turnless updates in-app.
  if (config.seats?.[input.threadId]?.includes("*")) return null;
  const cwd = NodePath.resolve(input.cwd);
  // Explicit company roots establish the whole-company boundary. Keep the old
  // database guess for migrated records and scratch placement until all stores
  // have an explicit folder.
  const company = companyForCwd(dataRoot, cwd, input.threadId);
  const companyRoot = company?.root;
  const legacyWorkspaces =
    company === null
      ? []
      : (config.workspaces?.filter((root) => NodePath.isAbsolute(root)) ??
        boardWorkspaces(dataRoot));
  const legacyWorkspace = legacyWorkspaces.find((root) => inside(cwd, NodePath.resolve(root)));
  const projectWorkspace =
    legacyWorkspace ?? (companyRoot && !inside(cwd, companyRoot) ? cwd : undefined);
  const workspace = companyRoot ?? legacyWorkspace ?? cwd;
  const scratchWorkspace = legacyWorkspace ?? companyRoot ?? cwd;
  const home = input.home ?? NodeOS.homedir();
  let scratch: string;
  try {
    scratch = agentScratch(scratchWorkspace, input.threadId);
  } catch (cause) {
    throw Error(
      `Could not create this agent's scratch folder. Check folder access and try again. ${cause instanceof Error ? cause.message : ""}`,
    );
  }
  const extra = [
    ...DEFAULT_WRITE_EXCEPTIONS,
    ...(company === undefined ? (config.exceptions ?? []) : []),
    ...(company ? companyWriteExceptions(dataRoot, company.id) : []),
    ...(config.seats?.[input.threadId] ?? []),
  ].map((path) => expandHome(path, home));
  // Codex keeps the .git at the top of each writable root (its working folder, the
  // workspace) read-only, so agents couldn't commit in their own repo. Name them.
  const gitDirs = [cwd, workspace, projectWorkspace]
    .filter((root): root is string => root !== undefined)
    .map((root) => NodePath.join(root, ".git"))
    .filter((dir) => {
      try {
        return NodeFS.statSync(dir).isDirectory();
      } catch {
        return false;
      }
    });
  const writable = [
    ...new Set([workspace, projectWorkspace, scratch, ...gitDirs, ...(input.own ?? []), ...extra]),
  ].filter((path): path is string => typeof path === "string" && NodePath.isAbsolute(path));
  const unsandboxed = [
    ...(config.unsandboxedCommands ?? DEFAULT_UNSANDBOXED_COMMANDS),
    ...(config.seatCommands?.[input.threadId] ?? []),
  ];
  return { workspace, scratch, writable, unsandboxed };
};

/** Claude's own folder (memory, plans, sessions) for its account, or the default. */
export const claudeOwnFolders = (configDir: string | undefined): ReadonlyArray<string> => [
  configDir ?? NodePath.join(NodeOS.homedir(), ".claude"),
];

/** Resolves symlinks through the deepest existing ancestor, so links can't escape. */
const realish = (path: string): string => {
  let current = NodePath.resolve(path);
  const rest: string[] = [];
  while (true) {
    try {
      return NodePath.join(NodeFS.realpathSync(current), ...rest.reverse());
    } catch {
      const parent = NodePath.dirname(current);
      if (parent === current) return NodePath.resolve(path);
      rest.push(NodePath.basename(current));
      current = parent;
    }
  }
};

/** Whether a file path (absolute, or relative to cwd) is inside the boundary. */
export const mayWrite = (boundary: WriteBoundary, path: string, cwd: string): boolean => {
  const target = realish(NodePath.isAbsolute(path) ? path : NodePath.join(cwd, path));
  return boundary.writable.some((root) => inside(target, realish(root)));
};

export const boundaryRefusal = (boundary: WriteBoundary, path: string) =>
  `Write refused: ${path} is outside your workspace. Turnless agents write only in ${boundary.workspace} ` +
  `(scratch: ${boundary.scratch}). If you need another folder, ask the user or a company administrator to add a narrow exception.`;
