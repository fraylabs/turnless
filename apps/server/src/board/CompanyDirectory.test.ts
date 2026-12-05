// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - Isolated company directory fixtures.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { expect, it } from "vite-plus/test";
import { installWorkSchema } from "../../../../turnless/modules/coordination/work-schema.mjs";
import { companyForProject } from "../mcp/toolkits/board/agentBrowser.ts";
import {
  companyBasicsRoot,
  companyNameFor,
  legacyChatProjects,
  reconcileCompanies,
} from "./CompanyDirectory.ts";

it("S1: a missing or unreadable company directory gives every new chat strict access", () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "chat-access-")),
  );
  try {
    expect(legacyChatProjects(root).size).toBe(0);
    NodeFS.writeFileSync(NodePath.join(root, "companies.json"), "{");
    expect(legacyChatProjects(root).size).toBe(0);
  } finally {
    NodeFS.rmSync(root, { recursive: true });
  }
});

function fixture(projects: ReadonlyArray<{ id: string; title: string; folder: string }>) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "companies-")),
  );
  const database = NodePath.join(root, "fixture.sqlite");
  const store = new BoardStore({ path: database });
  installWorkSchema(store);
  store.close();
  const native = projects.map(({ id, title, folder }) => ({
    id,
    title,
    workspaceRoot: NodePath.join(root, folder),
  }));
  NodeFS.writeFileSync(
    NodePath.join(root, "board-view.json"),
    JSON.stringify({
      version: "turnless.board-view.v2",
      projects: projects.map(({ id, title }) => ({ projectId: id, title, database })),
    }),
  );
  return {
    root,
    database,
    native,
    roster: (projectId: string, id: string, role: string) => {
      const board = new BoardStore({ path: database });
      try {
        board.db
          .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,?,NULL,'active',1)")
          .run(projectId, id, role);
      } finally {
        board.close();
      }
    },
    cleanup: () => NodeFS.rmSync(root, { recursive: true }),
  };
}

it("S1: company reconciliation retains the saved chat policy", () => {
  const f = fixture([{ id: "opted-in", title: "Example workspace", folder: "workspace" }]);
  try {
    const company = reconcileCompanies(f.root, f.native, []).companies[0]!;
    const companyFile = NodePath.join(f.root, "companies.json");
    const strictCompany = {
      id: "strict-company",
      name: "Strict company",
      database: NodePath.join(f.root, "strict.sqlite"),
      basicsRoot: f.root,
      projectIds: ["strict-project"],
      teams: [],
    };
    NodeFS.writeFileSync(
      companyFile,
      JSON.stringify({
        version: 1,
        companies: [{ ...company, projectIds: [], newChats: "legacy" }, strictCompany],
      }),
    );
    const reconciled = reconcileCompanies(f.root, f.native, []);
    expect(reconciled.companies).toContainEqual(expect.objectContaining(strictCompany));
    expect(legacyChatProjects(f.root)).toEqual(new Set(["opted-in"]));
  } finally {
    f.cleanup();
  }
});

it.each(["Legacy", "strict", true])(
  "S1: a chat policy of %s leaves both companies readable and only the explicit opt-in open",
  (newChats) => {
    const f = fixture([]);
    try {
      const companies = [
        {
          id: "company-a",
          name: "Company A",
          database: f.database,
          basicsRoot: NodePath.join(f.root, "basics-a"),
          projectIds: ["project-a"],
          newChats,
          teams: [],
        },
        {
          id: "company-b",
          name: "Company B",
          database: NodePath.join(f.root, "company-b.sqlite"),
          basicsRoot: NodePath.join(f.root, "basics-b"),
          projectIds: ["project-b"],
          newChats: "legacy",
          teams: [],
        },
      ];
      NodeFS.writeFileSync(
        NodePath.join(f.root, "companies.json"),
        JSON.stringify({ version: 1, companies }),
      );

      expect(legacyChatProjects(f.root)).toEqual(new Set(["project-b"]));
      for (const company of companies) {
        expect(companyForProject(f.root, company.projectIds[0]!)).toBe(company.id);
        expect(companyBasicsRoot(f.root, company.projectIds[0]!)).toBe(company.basicsRoot);
        expect(companyNameFor(f.root, company.projectIds)).toBe(company.name);
      }
    } finally {
      f.cleanup();
    }
  },
);

it("S1: a project listed by both companies has strict access", () => {
  const f = fixture([]);
  try {
    const optedIn = {
      id: "company-a",
      name: "Company A",
      database: f.database,
      basicsRoot: f.root,
      projectIds: ["opted-in-project", "shared-project"],
      newChats: "legacy",
      teams: [],
    };
    const strict = {
      id: "company-b",
      name: "Company B",
      database: NodePath.join(f.root, "company-b.sqlite"),
      basicsRoot: f.root,
      projectIds: ["shared-project"],
      teams: [],
    };
    NodeFS.writeFileSync(
      NodePath.join(f.root, "companies.json"),
      JSON.stringify({ version: 1, companies: [optedIn, strict] }),
    );

    expect(legacyChatProjects(f.root)).toEqual(new Set(["opted-in-project"]));
  } finally {
    f.cleanup();
  }
});

it("lists only the native project when its title matches its folder", () => {
  const f = fixture([{ id: "project-one", title: "acme", folder: "acme" }]);
  try {
    f.roster("p1", "worker", "worker");
    f.roster("p2", "worker", "worker");
    const company = reconcileCompanies(f.root, f.native, []).companies[0]!;
    expect(company.teams.map((team) => team.name)).toEqual([f.native[0]!.title]);
  } finally {
    f.cleanup();
  }
});

it("preserves saved teams when an unassigned catalog project is present in the app", () => {
  const f = fixture([
    { id: "workspace", title: "Workspace", folder: "workspace" },
    { id: "scratch", title: "Scratch", folder: "scratch" },
  ]);
  try {
    const saved = reconcileCompanies(f.root, f.native.slice(0, 1), []);
    const directory = NodePath.join(f.root, "companies.json");
    const stored = NodeFS.readFileSync(directory, "utf8");

    const actual = reconcileCompanies(f.root, f.native, []);

    expect(actual.companies[0]!.teams.map((team) => team.name)).toEqual(["Workspace"]);
    expect(actual).toEqual(saved);
    expect(NodeFS.readFileSync(directory, "utf8")).toBe(stored);
  } finally {
    f.cleanup();
  }
});

it.each(["moved seat", "stale project grouping"])("repairs native teams for a %s", (scenario) => {
  const f = fixture([
    { id: "p1", title: "Alpha", folder: "alpha" },
    { id: "p2", title: "Beta", folder: "beta" },
  ]);
  try {
    f.roster("p1", "worker", "worker");
    f.roster("p2", "worker", "worker");
    const company = reconcileCompanies(f.root, f.native, [
      { id: "worker", title: "Fixture worker", projectId: "p1" },
    ]).companies[0]!;
    if (scenario === "stale project grouping") {
      NodeFS.writeFileSync(
        NodePath.join(f.root, "companies.json"),
        JSON.stringify({
          version: 1,
          companies: [
            {
              ...company,
              teams: company.teams.map((team) =>
                team.name === "Alpha"
                  ? { ...team, projectIds: ["p1", "p2"], threadIds: ["worker"] }
                  : team,
              ),
            },
          ],
        }),
      );
    }
    const actual = reconcileCompanies(f.root, f.native, [
      { id: "worker", title: "Fixture worker", projectId: "p2" },
    ]).companies[0]!;
    expect(
      actual.teams.map(({ name, projectIds, threadIds }) => ({ name, projectIds, threadIds })),
    ).toEqual([
      { name: "Alpha", projectIds: ["p1"], threadIds: [] },
      { name: "Beta", projectIds: ["p2"], threadIds: ["worker"] },
    ]);
  } finally {
    f.cleanup();
  }
});

it("keeps saved groups and routes new service and owner seats in a shared project", () => {
  const f = fixture([{ id: "shared", title: "Fixture", folder: "fixture" }]);
  try {
    f.roster("shared", "existing", "service");
    f.roster("shared", "new-owner", "owner");
    f.roster("shared", "new-service", "service");
    const company = reconcileCompanies(f.root, f.native, []).companies[0]!;
    const customTeams = [
      { id: "group-studio", name: "Studio", projectIds: ["shared"], threadIds: ["existing"] },
      { id: "group-tools", name: "Tools", projectIds: ["shared"], threadIds: [] },
      { id: "group-company", name: "Company", projectIds: ["shared"], threadIds: [] },
    ].map((team) => ({ ...team, folder: NodePath.join(f.root, team.name) }));
    NodeFS.writeFileSync(
      NodePath.join(f.root, "companies.json"),
      JSON.stringify({
        version: 1,
        companies: [{ ...company, teams: customTeams }],
      }),
    );
    const actual = reconcileCompanies(f.root, f.native, [
      { id: "existing", title: "Existing seat", projectId: "shared" },
      { id: "new-owner", title: "Tools Owner", projectId: "shared" },
      { id: "new-service", title: "New service", projectId: "shared" },
    ]).companies[0]!;
    expect(actual.teams).toEqual([
      customTeams[0],
      { ...customTeams[1], threadIds: ["new-owner"] },
      { ...customTeams[2], threadIds: ["new-service"] },
    ]);
  } finally {
    f.cleanup();
  }
});
