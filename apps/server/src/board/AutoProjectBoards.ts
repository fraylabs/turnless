// @effect-diagnostics nodeBuiltinImport:off - Synchronous local catalog writes beside the Board files.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { setTaskProjectEnabled } from "../../../../turnless/modules/coordination/tasks.mjs";
import { installWorkSchema } from "../../../../turnless/modules/coordination/work-schema.mjs";

const PROFILE_NAME = "board-view.json";
const MARKER_NAME = ".turnless-experiment";
const V2 = "turnless.board-view.v2";

type Entry = { projectId: string; title: string; database: string };
export interface AutoProjectBoardsResult {
  /** Projects that got a new Board in this call. */
  readonly created: ReadonlyArray<string>;
  /** The catalog is the single-Board v1 format; it is left alone. */
  readonly legacyProfile: boolean;
}

const regularFile = (file: string) => {
  const info = NodeFS.lstatSync(file);
  if (!info.isFile() || NodeFS.realpathSync(file) !== NodePath.resolve(file))
    throw Error(`Turnless storage must be a local file: ${file}`);
};
const localDirectory = (directory: string) => {
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (
    !NodeFS.lstatSync(directory).isDirectory() ||
    NodeFS.realpathSync(directory) !== NodePath.resolve(directory)
  )
    throw Error(`Turnless storage must be a local directory: ${directory}`);
};
const writePrivate = (file: string, value: unknown) => {
  const temporary = `${file}.${process.pid}.tmp`;
  NodeFS.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  NodeFS.chmodSync(temporary, 0o600);
  NodeFS.renameSync(temporary, file);
};
const readProfile = (file: string): { version?: unknown; projects?: unknown } => {
  regularFile(file);
  return JSON.parse(NodeFS.readFileSync(file, "utf8"));
};
const databaseName = (projectId: string) =>
  /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(projectId)
    ? `${projectId}.sqlite`
    : `${NodeCrypto.createHash("sha256").update(projectId).digest("hex")}.sqlite`;

/** True when `root` is a Turnless root whose Boards this server may create. */
export const isTurnlessBoardRoot = (root: string | undefined): root is string =>
  typeof root === "string" &&
  NodePath.isAbsolute(root) &&
  NodeFS.existsSync(NodePath.join(root, MARKER_NAME));

/** Create an empty v2 Board catalog when a Turnless root has none yet. */
export function ensureBoardCatalog(root: string | undefined): void {
  if (!isTurnlessBoardRoot(root)) return;
  const file = NodePath.join(root, PROFILE_NAME);
  if (NodeFS.existsSync(file)) return;
  writePrivate(file, { version: V2, projects: [] });
}

/**
 * Join unregistered folders to the legacy default company (the most-used database,
 * or the first folder on a fresh install). Explicit companies register before this
 * runs. Existing catalog databases always stay put, including empty companies.
 * No existing company database is moved or merged.
 */
export function ensureProjectBoards(
  root: string | undefined,
  projects: ReadonlyArray<{ readonly id: string; readonly title: string }>,
): AutoProjectBoardsResult {
  const none = { created: [], legacyProfile: false };
  if (!isTurnlessBoardRoot(root)) return none;
  const file = NodePath.join(root, PROFILE_NAME);
  const listed = (profile: { projects?: unknown }) =>
    new Set(
      (Array.isArray(profile.projects) ? (profile.projects as Array<Partial<Entry>>) : []).map(
        (entry) => entry.projectId,
      ),
    );
  const live = projects.filter((project) => project.id.trim() && project.id.length <= 1000);

  ensureBoardCatalog(root);
  const before = readProfile(file);
  if (before.version !== V2) return { created: [], legacyProfile: true };
  if (!Array.isArray(before.projects)) throw Error("Invalid Turnless Board catalog");
  const entries = before.projects as Entry[];
  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(entry.database, (counts.get(entry.database) ?? 0) + 1);
  // Ties keep catalog order, so the first project establishes a fresh company's Board.
  let companyDatabase: string | undefined;
  for (const [database, count] of counts)
    if (companyDatabase === undefined || count > counts.get(companyDatabase)!)
      companyDatabase = database;
  const missing = live.filter((project) => !listed(before).has(project.id));
  if (companyDatabase === undefined) {
    if (missing.length === 0) return none;
    const boards = NodePath.join(root, "boards");
    localDirectory(boards);
    companyDatabase = NodePath.join(boards, databaseName(missing[0]!.id));
  }
  const company = companyDatabase;
  // A catalog database is a company identity, even if it has no tasks yet.
  // Never merge an existing company's empty Board into another company.
  if (missing.length === 0) return none;

  if (NodeFS.existsSync(company)) regularFile(company);
  const store = new BoardStore({ path: company });
  try {
    installWorkSchema(store);
    for (const project of missing.map((p) => p.id)) setTaskProjectEnabled(store, project, true);
  } finally {
    store.close();
  }
  NodeFS.chmodSync(company, 0o600);
  const additions: Entry[] = missing.map((project) => ({
    projectId: project.id,
    title: project.title.trim() || project.id,
    database: company,
  }));

  // Refuse to overwrite a catalog changed while the databases were inspected.
  const latest = readProfile(file);
  if (JSON.stringify(latest) !== JSON.stringify(before)) return none;
  writePrivate(file, { ...before, projects: [...entries, ...additions] });
  return { created: additions.map((entry) => entry.projectId), legacyProfile: false };
}
