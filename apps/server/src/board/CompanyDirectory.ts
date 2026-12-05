// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - Private local company metadata, beside the Board catalog.
import * as FS from "node:fs";
import * as Path from "node:path";
import * as Crypto from "node:crypto";
import * as OS from "node:os";
import * as Schema from "effect/Schema";
import { BoardStore, openExistingBoardStore } from "@turnless/board-engine";
import { installWorkSchema } from "../../../../turnless/modules/coordination/work-schema.mjs";
import { setTaskProjectEnabled } from "../../../../turnless/modules/coordination/tasks.mjs";
import { readRoster } from "../../../../turnless/modules/coordination/roster.mjs";
import { companyFolderSegment } from "../../../../turnless/modules/company-folders.mjs";
import { boardWorkspaceForDatabase } from "../coordination/WriteBoundaries.ts";
import {
  CompanyDirectorySchema,
  companyDirectoryFile,
  readCompanyStorage,
  storedCompanies,
  type CompanyRecord,
} from "./CompanyDirectoryFile.ts";

const Catalog = Schema.Struct({
  version: Schema.Literal("turnless.board-view.v2"),
  projects: Schema.Array(
    Schema.Struct({ projectId: Schema.String, title: Schema.String, database: Schema.String }),
  ),
});
type ResolvedCompany = Omit<CompanyRecord, "folder"> & { readonly folder: string };
export type CompanyDirectory = {
  readonly version: 1;
  readonly companies: ReadonlyArray<ResolvedCompany>;
};
type NativeProject = {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
};
type NativeThread = { readonly id: string; readonly title: string; readonly projectId: string };
const digest = (value: string) =>
  Crypto.createHash("sha256").update(value).digest("hex").slice(0, 24);
const commonParent = (paths: readonly string[]): string | undefined => {
  const absolute = paths.filter(Path.isAbsolute).map((path) => Path.resolve(path));
  if (!absolute.length) return undefined;
  const [first, ...rest] = absolute;
  let candidate = first!;
  while (!rest.every((path) => path === candidate || path.startsWith(`${candidate}${Path.sep}`))) {
    const parent = Path.dirname(candidate);
    if (parent === candidate) return candidate;
    candidate = parent;
  }
  // A missing legacy workspace must never widen a company's boundary to a
  // shared ancestor such as /Users or /. Existing workspace discovery is the
  // primary migration path; this is only a conservative same-home fallback.
  const home = Path.resolve(OS.homedir());
  return candidate !== home && candidate.startsWith(`${home}${Path.sep}`) ? candidate : undefined;
};
function write<A>(filename: string, schema: Schema.Codec<A>, value: A) {
  if (
    FS.existsSync(filename) &&
    (!FS.lstatSync(filename).isFile() || FS.realpathSync(filename) !== filename)
  )
    throw Error("Company storage is redirected");
  const pending = `${filename}.${Crypto.randomUUID()}.pending`;
  FS.writeFileSync(pending, Schema.encodeSync(Schema.fromJsonString(schema))(value), {
    flag: "wx",
    mode: 0o600,
  });
  FS.renameSync(pending, filename);
}
/** Legacy access for new chats is a company opt-in, read once at engine startup. */
export function legacyChatProjects(root: string | undefined): ReadonlySet<string> {
  if (root === undefined) return new Set();
  try {
    const companies = storedCompanies(root).companies;
    const strict = new Set(
      companies.filter((company) => company.newChats !== "legacy").flatMap((company) => company.projectIds),
    );
    return new Set(
      companies
        .filter((company) => company.newChats === "legacy")
        .flatMap((company) => company.projectIds)
        .filter((projectId) => !strict.has(projectId)),
    );
  } catch {
    return new Set();
  }
}

/** Catalog identity is the company boundary. Migration adds grouping only: no thread/project moves. */
export function reconcileCompanies(
  root: string,
  projects: readonly NativeProject[],
  threads: readonly NativeThread[],
  options: { readonly persist?: boolean } = {},
): CompanyDirectory {
  const catalog = readCompanyStorage(Path.join(root, "board-view.json"), Catalog);
  const current = storedCompanies(root);
  const databases = [...new Set(catalog.projects.map((p) => p.database))];
  const legacyDatabase = databases.toSorted(
    (a, b) =>
      catalog.projects.filter((p) => p.database === b).length -
      catalog.projects.filter((p) => p.database === a).length,
  )[0];
  const companies = databases.map((database): ResolvedCompany => {
    const old = current.companies.find((c) => c.database === database);
    const entries = catalog.projects.filter((p) => p.database === database);
    const ids = entries.map((p) => p.projectId);
    const native = projects.filter((p) => ids.includes(p.id));
    const id = old?.id ?? `company-${digest(database)}`;
    const members: {
      id: string;
      title: string;
      projectId: string;
      role: string | null;
      reportsTo: string | null;
    }[] = [];
    const store = openExistingBoardStore({ path: database, readOnly: true });
    try {
      for (const projectId of ids) {
        const roster = readRoster(
          store,
          projectId,
          threads.filter((t) => t.projectId === projectId) as never,
        ) as { members: typeof members };
        members.push(...roster.members);
      }
    } finally {
      store.close();
    }
    const previous = new Map(
      old?.teams.flatMap((team) => team.threadIds.map((tid) => [tid, team.id] as const)) ?? [],
    );
    const nativeIds = new Set(ids.map((projectId) => `${id}:${projectId}`));
    const teams = (old?.teams ?? []).map((team) => ({
      ...team,
      // Repair stored project lists for teams derived from a native project.
      projectIds: nativeIds.has(team.id)
        ? [team.id.slice(`${id}:`.length)]
        : team.projectIds.filter((projectId) => ids.includes(projectId)),
      threadIds: [] as string[],
    }));
    for (const project of old ? [] : native) {
      if (teams.some((team) => team.projectIds.includes(project.id))) continue;
      teams.push({
        id: `${id}:${project.id}`,
        name: project.title,
        folder: project.workspaceRoot,
        projectIds: [project.id],
        threadIds: [],
      });
    }
    const teamsById = new Map(teams.map((team) => [team.id, team]));
    const membersById = new Map(members.map((member) => [member.id, member]));
    const companyTeam = teams.find((team) => team.name === "Company" && !nativeIds.has(team.id));
    const assignedTeam = (
      member: (typeof members)[number],
      seen = new Set<string>(),
    ): (typeof teams)[number] | undefined => {
      if (seen.has(member.id)) return undefined;
      seen.add(member.id);
      const projectTeam = teamsById.get(`${id}:${member.projectId}`);
      if (projectTeam) return projectTeam;
      const savedTeam = teamsById.get(previous.get(member.id) ?? "");
      if (savedTeam && !nativeIds.has(savedTeam.id)) return savedTeam;
      if (member.role === "service" || member.role === "operator") {
        if (companyTeam) return companyTeam;
      }
      const ownerTeam = teams.find(
        (team) => !nativeIds.has(team.id) && member.title === `${team.name} Owner`,
      );
      if (ownerTeam) return ownerTeam;
      const manager = membersById.get(member.reportsTo ?? "");
      const managerTeam = manager ? assignedTeam(manager, seen) : undefined;
      if (managerTeam && !nativeIds.has(managerTeam.id)) return managerTeam;
      const projectGroups = teams.filter((team) => team.projectIds.includes(member.projectId));
      return projectGroups.length === 1 ? projectGroups[0] : (companyTeam ?? projectGroups[0]);
    };
    const previousFolder = old?.folder;
    const migratedFolder =
      previousFolder && Path.isAbsolute(previousFolder)
        ? previousFolder
        : (boardWorkspaceForDatabase(database, root) ??
          commonParent([
            ...teams.map((team) => team.folder),
            ...native.map((project) => project.workspaceRoot),
          ]) ??
          native[0]?.workspaceRoot ??
          Path.join(
            OS.homedir(),
            "Turnless",
            companyFolderSegment(old?.name ?? entries[0]?.title ?? "Company"),
          ));
    for (const member of members) {
      const team = assignedTeam(member);
      if (team) {
        team.threadIds.push(member.id);
        if (!nativeIds.has(team.id) && !team.projectIds.includes(member.projectId))
          team.projectIds.push(member.projectId);
      }
    }
    for (const team of teams)
      team.threadIds.sort((a, b) => {
        const rank = (tid: string) => {
          const role = members.find((m) => m.id === tid)?.role;
          return role === "operator" ? 0 : role === "owner" ? 1 : role === "service" ? 2 : 3;
        };
        return (
          rank(a) - rank(b) ||
          (members.find((m) => m.id === a)?.title ?? a).localeCompare(
            members.find((m) => m.id === b)?.title ?? b,
          )
        );
      });
    return {
      id,
      name: old?.name ?? native[0]?.title ?? entries[0]?.title ?? "My company",
      database,
      basicsRoot:
        old?.basicsRoot ?? (database === legacyDatabase ? root : Path.join(root, "companies", id)),
      folder: migratedFolder,
      projectIds: ids,
      ...(old?.newChats === undefined ? {} : { newChats: old.newChats }),
      teams,
    };
  });
  const next: CompanyDirectory = {
    version: 1,
    companies: [
      ...companies,
      ...current.companies
        .filter((c) => !databases.includes(c.database))
        .map((company) => ({
          ...company,
          folder:
            company.folder ??
            boardWorkspaceForDatabase(company.database, root) ??
            commonParent(company.teams.map((team) => team.folder)) ??
            Path.join(OS.homedir(), "Turnless", companyFolderSegment(company.name)),
        })),
    ],
  };
  if (
    options.persist !== false &&
    Schema.encodeSync(Schema.fromJsonString(CompanyDirectorySchema))(next) !==
      Schema.encodeSync(Schema.fromJsonString(CompanyDirectorySchema))(current)
  )
    write(companyDirectoryFile(root), CompanyDirectorySchema, next);
  return next;
}

export function registerCompany(
  root: string,
  input: {
    companyId: string;
    companyName: string;
    teamName: string;
    companyFolder: string;
    teamFolder: string;
    projectId: string;
    threadId: string;
  },
): void {
  if (
    !Path.isAbsolute(input.companyFolder) ||
    !Path.isAbsolute(input.teamFolder) ||
    !insidePath(input.teamFolder, input.companyFolder)
  )
    throw Error("A company's team folder must be inside its company folder");
  const current = storedCompanies(root);
  const previous = current.companies.find((c) => c.id === input.companyId);
  if (previous) {
    if (
      previous.name !== input.companyName ||
      (previous.folder !== undefined && previous.folder !== input.companyFolder) ||
      !previous.projectIds.includes(input.projectId)
    )
      throw Error("Company setup has a different selection");
    const catalog = readCompanyStorage(Path.join(root, "board-view.json"), Catalog);
    if (!catalog.projects.some((p) => p.projectId === input.projectId))
      write(Path.join(root, "board-view.json"), Catalog, {
        ...catalog,
        projects: [
          ...catalog.projects,
          { projectId: input.projectId, title: input.teamName, database: previous.database },
        ],
      });
    return;
  }
  const parent = Path.join(root, "companies");
  const companyRoot = Path.join(parent, input.companyId);
  FS.mkdirSync(companyRoot, { recursive: true, mode: 0o700 });
  if (FS.realpathSync(companyRoot) !== companyRoot) throw Error("Company storage is redirected");
  const database = Path.join(companyRoot, "board.sqlite");
  const store = new BoardStore({ path: database });
  try {
    installWorkSchema(store);
    setTaskProjectEnabled(store, input.projectId, true);
  } finally {
    store.close();
  }
  FS.chmodSync(database, 0o600);
  const entry: CompanyRecord = {
    id: input.companyId,
    name: input.companyName,
    database,
    basicsRoot: companyRoot,
    folder: input.companyFolder,
    projectIds: [input.projectId],
    teams: [
      {
        id: `${input.companyId}:${input.projectId}`,
        name: input.teamName,
        folder: input.teamFolder,
        projectIds: [input.projectId],
        threadIds: [input.threadId],
      },
    ],
  };
  // Register the empty company before exposing its project to the auto-catalog reconciler.
  write(companyDirectoryFile(root), CompanyDirectorySchema, {
    version: 1,
    companies: [...current.companies, entry],
  });
  const catalog = readCompanyStorage(Path.join(root, "board-view.json"), Catalog);
  write(Path.join(root, "board-view.json"), Catalog, {
    ...catalog,
    projects: [
      ...catalog.projects,
      { projectId: input.projectId, title: input.teamName, database },
    ],
  });
}

/** An agent-created team inherits its caller's company before native creation is visible. */
export function registerTeam(
  root: string,
  sourceProjectId: string,
  input: {
    projectId: string;
    name: string;
    folder: string;
  },
): void {
  const current = storedCompanies(root);
  const company = current.companies.find((c) => c.projectIds.includes(sourceProjectId));
  if (!company) throw Error("The caller's company is unavailable");
  if (!Path.isAbsolute(input.folder) || !insidePath(input.folder, company.folder ?? ""))
    throw Error("A team's default folder must be inside its company folder");
  const catalog = readCompanyStorage(Path.join(root, "board-view.json"), Catalog);
  const existing = catalog.projects.find((p) => p.projectId === input.projectId);
  if (existing && existing.database !== company.database)
    throw Error("That team belongs to another company");
  const team = company.teams.find((t) => t.projectIds.includes(input.projectId));
  if (team && (team.name !== input.name || team.folder !== input.folder))
    throw Error("Team setup has a different selection");
  const store = openExistingBoardStore({ path: company.database, readOnly: false });
  try {
    installWorkSchema(store);
    setTaskProjectEnabled(store, input.projectId, true);
  } finally {
    store.close();
  }
  if (!team)
    write(companyDirectoryFile(root), CompanyDirectorySchema, {
      ...current,
      companies: current.companies.map((c) =>
        c.id === company.id
          ? {
              ...c,
              projectIds: [...new Set([...c.projectIds, input.projectId])],
              teams: [
                ...c.teams,
                {
                  id: `${c.id}:${input.projectId}`,
                  name: input.name,
                  folder: input.folder,
                  projectIds: [input.projectId],
                  threadIds: [],
                },
              ],
            }
          : c,
      ),
    });
  if (!existing)
    write(Path.join(root, "board-view.json"), Catalog, {
      ...catalog,
      projects: [
        ...catalog.projects,
        {
          projectId: input.projectId,
          title: input.name,
          database: company.database,
        },
      ],
    });
}

function insidePath(path: string, root: string): boolean {
  const base = Path.resolve(root);
  const target = Path.resolve(path);
  return target === base || target.startsWith(`${base}${Path.sep}`);
}

export function companyProjectIds(
  root: string | undefined,
  companyId?: string,
): ReadonlySet<string> | undefined {
  if (!root || !companyId) return undefined;
  const company = storedCompanies(root).companies.find((c) => c.id === companyId);
  if (!company) throw Error("That company is no longer available");
  return new Set(company.projectIds);
}
export function companyBasicsRoot(root: string, projectId: string): string {
  return (
    storedCompanies(root).companies.find((c) => c.projectIds.includes(projectId))?.basicsRoot ??
    root
  );
}
/** The company a Board's projects belong to, by name: a side's label where Boards meet. */
export function companyNameFor(
  root: string,
  projectIds: ReadonlyArray<string>,
): string | undefined {
  try {
    return storedCompanies(root).companies.find((company) =>
      company.projectIds.some((id) => projectIds.includes(id)),
    )?.name;
  } catch {
    return undefined;
  }
}

/**
 * Each project's side (its company's name, else its Board's first project title), keyed by
 * project id. Empty while every project is on one Board: one side needs no label.
 */
export function boardSides(
  root: string | undefined,
  boards: ReadonlyArray<{ readonly projectId: string; readonly title: string; readonly database: string }>,
): ReadonlyMap<string, string> {
  const byDatabase = new Map<string, Array<(typeof boards)[number]>>();
  for (const board of boards)
    byDatabase.set(board.database, [...(byDatabase.get(board.database) ?? []), board]);
  const sides = new Map<string, string>();
  if (byDatabase.size < 2) return sides;
  for (const projects of byDatabase.values()) {
    const ids = projects.map((project) => project.projectId);
    const side = (root ? companyNameFor(root, ids) : undefined) ?? projects[0]!.title;
    for (const id of ids) sides.set(id, side);
  }
  return sides;
}
