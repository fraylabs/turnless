// @effect-diagnostics nodeBuiltinImport:off - filesystem fixtures
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_UNSANDBOXED_COMMANDS,
  DEFAULT_WRITE_EXCEPTIONS,
  agentScratch,
  companyWriteExceptions,
  mayWrite,
  normalizeCompanyWriteException,
  setCompanyWriteExceptions,
  setWriteBoundaryEnabled,
  writeBoundaryFor,
} from "./WriteBoundaries.ts";
import { workspaceDirName } from "./workspaceDir.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const fixture = (config?: unknown) => {
  const base = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bounds-")));
  dirs.push(base);
  const dataRoot = NodePath.join(base, "data");
  const workspace = NodePath.join(base, "example");
  const home = NodePath.join(base, "home");
  for (const dir of [dataRoot, NodePath.join(workspace, workspaceDirName(), "turnless"), home])
    NodeFS.mkdirSync(dir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(dataRoot, "board-view.json"),
    JSON.stringify({
      projects: [
        {
          projectId: "a",
          database: NodePath.join(workspace, workspaceDirName(), "turnless", "board.sqlite"),
        },
      ],
    }),
  );
  NodeFS.writeFileSync(
    NodePath.join(dataRoot, "write-boundaries.json"),
    JSON.stringify(config ?? { workspaces: [workspace] }),
  );
  return { base, dataRoot, workspace, home };
};

const previousWorkspaceDir = process.env.TURNLESS_WORKSPACE_DIR;
afterEach(() => {
  if (previousWorkspaceDir === undefined) delete process.env.TURNLESS_WORKSPACE_DIR;
  else process.env.TURNLESS_WORKSPACE_DIR = previousWorkspaceDir;
});

const storedCompany = (id: string, folder: string, threadIds: string[] = []) => ({
  id,
  name: id,
  folder,
  database: NodePath.join(folder, "fixture.sqlite"),
  basicsRoot: folder,
  projectIds: [],
  teams: [{ id: "team", name: "Team", folder, projectIds: [], threadIds }],
});

it("254 boundary: unreadable company mapping keeps a session in its working directory", () => {
  const f = fixture({ exceptions: ["~/legacy"] });
  const cwd = NodePath.join(f.workspace, "project");
  NodeFS.mkdirSync(cwd);
  NodeFS.writeFileSync(NodePath.join(f.dataRoot, "companies.json"), "{");
  const boundary = writeBoundaryFor({
    threadId: "fixture-seat",
    cwd,
    dataRoot: f.dataRoot,
    home: f.home,
  });
  expect(boundary?.workspace).toBe(cwd);
  expect(boundary?.writable).toContain(cwd);
  expect(boundary?.writable).not.toContain(f.workspace);
  expect(boundary?.writable).not.toContain(NodePath.join(f.home, "legacy"));
});

describe.each([".turnless", ".turnless"])("write boundaries in a %s folder", (name) => {
  beforeEach(() => {
    process.env.TURNLESS_WORKSPACE_DIR = name;
  });
  it("allows and administers a company-scoped Downloads exception", () => {
    const f = fixture({ workspaces: ["/unused"], exceptions: ["~/legacy"] });
    NodeFS.mkdirSync(NodePath.join(f.home, "Downloads"));
    NodeFS.mkdirSync(NodePath.join(f.home, "legacy"));
    const otherWorkspace = NodePath.join(f.base, "other-company");
    NodeFS.mkdirSync(otherWorkspace);
    NodeFS.writeFileSync(
      NodePath.join(f.dataRoot, "companies.json"),
      JSON.stringify({
        version: 1,
        companies: [storedCompany("company-a", f.workspace), storedCompany("company-b", otherWorkspace)],
      }),
    );
    const cwd = NodePath.join(f.workspace, "repos", "project");
    const initial = writeBoundaryFor({
      threadId: "agent",
      cwd,
      dataRoot: f.dataRoot,
      home: f.home,
    });
    expect(initial?.writable).toContain(NodePath.join(f.home, "Downloads"));
    expect(mayWrite(initial!, NodePath.join(f.home, "Downloads", "file.zip"), cwd)).toBe(true);
    expect(companyWriteExceptions(f.dataRoot, "company-a")).toEqual(["~/Downloads", "~/legacy"]);

    setCompanyWriteExceptions(f.dataRoot, "company-a", []);
    const removed = writeBoundaryFor({
      threadId: "agent",
      cwd,
      dataRoot: f.dataRoot,
      home: f.home,
    });
    expect(mayWrite(removed!, NodePath.join(f.home, "Downloads", "file.zip"), cwd)).toBe(false);
    expect(companyWriteExceptions(f.dataRoot, "company-a")).toEqual([]);
    const otherCompany = writeBoundaryFor({
      threadId: "agent-b",
      cwd: otherWorkspace,
      dataRoot: f.dataRoot,
      home: f.home,
    });
    expect(
      mayWrite(otherCompany!, NodePath.join(f.home, "Downloads", "file.zip"), otherWorkspace),
    ).toBe(true);
    expect(mayWrite(otherCompany!, NodePath.join(f.home, "legacy", "data"), otherWorkspace)).toBe(
      true,
    );

    setCompanyWriteExceptions(f.dataRoot, "company-a", ["~/Downloads", "/mnt/shared"]);
    expect(companyWriteExceptions(f.dataRoot, "company-a")).toEqual(["~/Downloads", "/mnt/shared"]);
    expect(NodeFS.statSync(NodePath.join(f.dataRoot, "write-boundaries.json")).mode & 0o777).toBe(
      0o600,
    );
  });

  it("updates the global enabled setting while preserving other app settings", () => {
    const f = fixture({
      enabled: true,
      workspaces: ["/unused"],
      companyExceptions: { "company-a": ["~/Downloads", "/mnt/shared"] },
    });
    const before = writeBoundaryFor({
      threadId: "agent",
      cwd: NodePath.join(f.workspace, "repo"),
      dataRoot: f.dataRoot,
      home: f.home,
    });
    expect(before).not.toBeNull();

    setWriteBoundaryEnabled(f.dataRoot, false);

    const stored = JSON.parse(
      NodeFS.readFileSync(NodePath.join(f.dataRoot, "write-boundaries.json"), "utf8"),
    );
    expect(stored.enabled).toBe(false);
    expect(stored.workspaces).toEqual(["/unused"]);
    expect(stored.companyExceptions).toEqual({ "company-a": ["~/Downloads", "/mnt/shared"] });
    expect(
      writeBoundaryFor({
        threadId: "agent",
        cwd: NodePath.join(f.workspace, "repo"),
        dataRoot: f.dataRoot,
        home: f.home,
      }),
    ).toBeNull();
    expect(NodeFS.statSync(NodePath.join(f.dataRoot, "write-boundaries.json")).mode & 0o777).toBe(
      0o600,
    );
  });

  it("applies company exceptions to rostered agents working from an external project root", () => {
    const f = fixture({ workspaces: [] });
    const companyRoot = NodePath.join(f.base, "company");
    const projectRoot = NodePath.join(f.base, "project-worktree");
    const downloads = NodePath.join(f.home, "Downloads");
    for (const path of [companyRoot, projectRoot, downloads])
      NodeFS.mkdirSync(path, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(f.dataRoot, "companies.json"),
      JSON.stringify({
        version: 1,
        companies: [storedCompany("company-a", companyRoot, ["rostered-agent"])],
      }),
    );

    const boundary = writeBoundaryFor({
      threadId: "rostered-agent",
      cwd: projectRoot,
      dataRoot: f.dataRoot,
      home: f.home,
    });
    expect(boundary?.workspace).toBe(companyRoot);
    expect(
      mayWrite(boundary!, NodePath.join(companyRoot, "sibling-team", "work.txt"), projectRoot),
    ).toBe(true);
    expect(mayWrite(boundary!, NodePath.join(projectRoot, "work.txt"), projectRoot)).toBe(true);
    expect(mayWrite(boundary!, NodePath.join(downloads, "file.zip"), projectRoot)).toBe(true);
    expect(mayWrite(boundary!, NodePath.join(f.base, "outside.txt"), projectRoot)).toBe(false);
  });

  it("normalizes exception paths and refuses roots that would widen the boundary", () => {
    const f = fixture();
    expect(normalizeCompanyWriteException("~/Downloads", f.workspace, f.home)).toBe("~/Downloads");
    expect(normalizeCompanyWriteException(" /mnt/shared ", f.workspace, f.home)).toBe(
      "/mnt/shared",
    );
    expect(() => normalizeCompanyWriteException("relative", f.workspace, f.home)).toThrow();
    expect(() => normalizeCompanyWriteException("/", f.workspace, f.home)).toThrow();
    expect(() => normalizeCompanyWriteException(f.home, f.workspace, f.home)).toThrow();
    expect(() => normalizeCompanyWriteException(f.workspace, f.workspace, f.home)).toThrow();
    expect(() => normalizeCompanyWriteException("*", f.workspace, f.home)).toThrow();
  });

  it("does not mistake managed app data under workspace scratch for a company Board", () => {
    const f = fixture({ workspaces: [] });
    const dataRoot = NodePath.join(f.workspace, workspaceDirName(), "tmp/test-run/data");
    const cwd = NodePath.join(dataRoot, "projects/first-team");
    NodeFS.mkdirSync(cwd, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(dataRoot, "board-view.json"),
      JSON.stringify({
        projects: [{ database: NodePath.join(dataRoot, "boards/first-team.sqlite") }],
      }),
    );
    const boundary = writeBoundaryFor({ threadId: "first-owner", cwd, dataRoot, home: f.home });
    expect(boundary?.workspace).toBe(cwd);
    expect(mayWrite(boundary!, "inside.txt", cwd)).toBe(true);
    expect(mayWrite(boundary!, "../outside.txt", cwd)).toBe(false);
    expect(mayWrite(boundary!, NodePath.join(f.workspace, "unrelated.txt"), cwd)).toBe(false);
  });
  it("bounds ordinary installs whose Boards live in app data, including symlink escapes", () => {
    const f = fixture({ workspaces: [] });
    const project = NodePath.join(f.base, "ordinary-project");
    NodeFS.mkdirSync(project);
    NodeFS.writeFileSync(
      NodePath.join(f.dataRoot, "board-view.json"),
      JSON.stringify({
        projects: [{ projectId: "a", database: NodePath.join(f.dataRoot, "boards/a.sqlite") }],
      }),
    );
    const boundary = writeBoundaryFor({
      threadId: "ordinary",
      cwd: project,
      dataRoot: f.dataRoot,
      home: f.home,
    });
    expect(boundary?.workspace).toBe(project);
    expect(mayWrite(boundary!, "WELCOME.md", project)).toBe(true);
    expect(mayWrite(boundary!, NodePath.join(f.home, "stray"), project)).toBe(false);
    NodeFS.symlinkSync(f.home, NodePath.join(project, "escape"));
    expect(mayWrite(boundary!, "escape/auth.json", project)).toBe(false);
  });

  it("gives a project opened through a linked folder a scratch path with no link in it", () => {
    const f = fixture();
    const real = NodePath.join(f.base, "real-project");
    NodeFS.mkdirSync(real, { recursive: true });
    const linked = NodePath.join(f.base, "linked-project");
    NodeFS.symlinkSync(real, linked);
    const scratch = agentScratch(linked, "seat", "linux", f.base);
    dirs.push(scratch);
    expect(NodeFS.realpathSync(scratch)).toBe(scratch);
    expect(scratch.startsWith(NodeFS.realpathSync(real))).toBe(true);
  });

  it("gives long Mac project paths short private scratch without widening other writes", () => {
    const f = fixture();
    const workspace = NodePath.join(f.base, "long".repeat(30));
    const one = agentScratch(workspace, "one", "darwin", f.base);
    const two = agentScratch(workspace, "two", "darwin", f.base);
    dirs.push(one, two);
    expect(Buffer.byteLength(one)).toBeLessThanOrEqual(72);
    expect(one).not.toBe(two);
    expect(agentScratch(workspace, "one", "darwin", f.base)).toBe(one);
    expect(NodeFS.statSync(one).mode & 0o777).toBe(0o700);
    expect(
      mayWrite(
        { workspace, scratch: one, writable: [workspace, one], unsandboxed: [] },
        NodePath.join(two, "stray"),
        workspace,
      ),
    ).toBe(false);
  });
  it("keeps the workspace's scratch folder out of git without replacing an existing ignore file", () => {
    const f = fixture();
    const workspace = NodePath.join(f.base, "repo");
    agentScratch(workspace, "one", "linux", f.base);
    const ignore = NodePath.join(workspace, workspaceDirName(), ".gitignore");
    expect(NodeFS.readFileSync(ignore, "utf8")).toBe("*\n");
    NodeFS.writeFileSync(ignore, "custom\n");
    agentScratch(workspace, "two", "linux", f.base);
    expect(NodeFS.readFileSync(ignore, "utf8")).toBe("custom\n");
  });
  it("tolerates a long Mac TMPDIR without allowing other temporary files", () => {
    const f = fixture();
    const workspace = NodePath.join(f.base, "project".repeat(20));
    const temporaryRoot = NodePath.join(f.base, "temporary".repeat(20));
    NodeFS.mkdirSync(temporaryRoot);
    const fallback =
      Buffer.byteLength(NodePath.join(f.base, "tl-")) + 6 <= 72
        ? f.base
        : NodeFS.realpathSync("/tmp");
    const scratch = agentScratch(workspace, "long-tmp-owner", "darwin", temporaryRoot, fallback);
    dirs.push(scratch);
    expect(Buffer.byteLength(scratch)).toBeLessThanOrEqual(72);
    expect(NodeFS.statSync(scratch).mode & 0o777).toBe(0o700);
    expect(agentScratch(workspace, "long-tmp-owner", "darwin", temporaryRoot, fallback)).toBe(
      scratch,
    );
    const boundary = { workspace, scratch, writable: [workspace, scratch], unsandboxed: [] };
    expect(mayWrite(boundary, NodePath.join(scratch, "socket"), workspace)).toBe(true);
    expect(mayWrite(boundary, NodePath.join(f.base, "other-agent.txt"), workspace)).toBe(false);
  });
  it("recreates the same short path after cleanup and preserves documented scratch", () => {
    const f = fixture();
    const seat = "00000000-0000-4000-8000-000000000002";
    const scratch = agentScratch(f.workspace, seat, "darwin", f.base);
    dirs.push(scratch);
    expect(Buffer.byteLength(scratch)).toBeLessThanOrEqual(72);
    expect(NodeFS.existsSync(NodePath.join(f.workspace, workspaceDirName(), "tmp", seat))).toBe(
      true,
    );
    NodeFS.rmSync(scratch, { recursive: true });
    expect(agentScratch(f.workspace, seat, "darwin", f.base)).toBe(scratch);
  });
  it("ships only git and gh unsandboxed, and no secrets-tool folder", () => {
    expect(DEFAULT_UNSANDBOXED_COMMANDS).toEqual(["git", "gh"]);
    expect(DEFAULT_WRITE_EXCEPTIONS).not.toContain("~/.example-vault");
  });
  it("adds a seat's own unsandboxed programs to the shared list", () => {
    const blender = "/Applications/Blender.app/Contents/MacOS/Blender";
    const f = fixture({ seatCommands: { art: [blender] } });
    const cwd = NodePath.join(f.workspace, "repos", "wanted");
    const art = writeBoundaryFor({ threadId: "art", cwd, dataRoot: f.dataRoot, home: f.home });
    const other = writeBoundaryFor({ threadId: "x", cwd, dataRoot: f.dataRoot, home: f.home });
    expect(art!.unsandboxed).toEqual(["git", "gh", blender]);
    expect(other!.unsandboxed).toEqual(["git", "gh"]);
  });

  it("names the working folder's and workspace's own .git, which Codex keeps read-only", () => {
    const f = fixture();
    const repo = NodePath.join(f.workspace, "repos", "alongside");
    for (const dir of [NodePath.join(repo, ".git"), NodePath.join(f.workspace, ".git")])
      NodeFS.mkdirSync(dir, { recursive: true });
    const inRepo = writeBoundaryFor({
      threadId: "t1",
      cwd: repo,
      dataRoot: f.dataRoot,
      home: f.home,
    });
    expect(inRepo!.writable).toContain(NodePath.join(repo, ".git"));
    expect(inRepo!.writable).toContain(NodePath.join(f.workspace, ".git"));
    // A worktree's .git is a file; its real git folder is elsewhere and not named here.
    const worktree = NodePath.join(f.workspace, "repos", "wt");
    NodeFS.mkdirSync(worktree, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(worktree, ".git"), "gitdir: elsewhere\n");
    const inWorktree = writeBoundaryFor({
      threadId: "t2",
      cwd: worktree,
      dataRoot: f.dataRoot,
      home: f.home,
    });
    expect(inWorktree!.writable).not.toContain(NodePath.join(worktree, ".git"));
  });

  it("bounds agents working in a Board workspace to it, their scratch folder and tool caches", () => {
    const f = fixture();
    const boundary = writeBoundaryFor({
      threadId: "t1",
      cwd: NodePath.join(f.workspace, "repos", "x"),
      dataRoot: f.dataRoot,
      home: f.home,
      own: [NodePath.join(f.home, ".claude-account")],
    });
    expect(boundary).not.toBeNull();
    expect(boundary!.workspace).toBe(f.workspace);
    expect(NodeFS.existsSync(NodePath.join(f.workspace, workspaceDirName(), "tmp", "t1"))).toBe(
      true,
    );
    expect(NodeFS.existsSync(boundary!.scratch)).toBe(true);
    expect(boundary!.writable).toContain(NodePath.join(f.home, ".npm"));
    expect(boundary!.writable).toContain(NodePath.join(f.home, ".claude-account"));
    expect(boundary!.unsandboxed).toEqual(["git", "gh"]);
    const cwd = NodePath.join(f.workspace, "repos", "x");
    expect(mayWrite(boundary!, "notes.md", cwd)).toBe(true);
    expect(
      mayWrite(boundary!, NodePath.join(f.workspace, workspaceDirName(), "work", "a.md"), cwd),
    ).toBe(true);
    expect(mayWrite(boundary!, NodePath.join(f.home, "stray", "copy"), cwd)).toBe(false);
    expect(mayWrite(boundary!, "/tmp/leftover", cwd)).toBe(false);
    expect(mayWrite(boundary!, "../../../outside", cwd)).toBe(false);
    // A symlink inside the workspace can't carry writes outside it.
    NodeFS.symlinkSync(f.home, NodePath.join(f.workspace, "escape"));
    expect(mayWrite(boundary!, NodePath.join(f.workspace, "escape", "x"), cwd)).toBe(false);
  });

  it("bounds ordinary project folders and leaves only switched-off installs unbounded", () => {
    const f = fixture();
    const ordinary = writeBoundaryFor({
      threadId: "t1",
      cwd: f.home,
      dataRoot: f.dataRoot,
      home: f.home,
    });
    expect(ordinary?.workspace).toBe(f.home);
    expect(mayWrite(ordinary!, NodePath.join(f.base, "outside.txt"), f.home)).toBe(false);
    const off = fixture({ version: 1, enabled: false });
    expect(
      writeBoundaryFor({ threadId: "t1", cwd: off.workspace, dataRoot: off.dataRoot }),
    ).toBeNull();
  });

  it("adds company-wide and per-seat exceptions from one config file", () => {
    const f = fixture({
      version: 1,
      exceptions: ["~/.example-vault"],
      seats: { t1: ["/Applications/Turnless Candidate.app"] },
    });
    const one = writeBoundaryFor({
      threadId: "t1",
      cwd: f.workspace,
      dataRoot: f.dataRoot,
      home: f.home,
    });
    const two = writeBoundaryFor({
      threadId: "t2",
      cwd: f.workspace,
      dataRoot: f.dataRoot,
      home: f.home,
    });
    expect(one!.writable).toContain(NodePath.join(f.home, ".example-vault"));
    expect(one!.writable).toContain("/Applications/Turnless Candidate.app");
    expect(two!.writable).toContain(NodePath.join(f.home, ".example-vault"));
    expect(two!.writable).not.toContain("/Applications/Turnless Candidate.app");
  });

  it("bounds configured workspaces instead of those found from Board databases", () => {
    const base = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ws-")));
    dirs.push(base);
    const f = fixture({ version: 1, workspaces: [base] });
    expect(
      writeBoundaryFor({ threadId: "t1", cwd: NodePath.join(base, "p"), dataRoot: f.dataRoot })
        ?.workspace,
    ).toBe(base);
    expect(
      writeBoundaryFor({ threadId: "t1", cwd: f.workspace, dataRoot: f.dataRoot })?.workspace,
    ).toBe(f.workspace);
  });

  it("leaves a seat listed with * unbounded", () => {
    const f = fixture({ version: 1, seats: { owner: ["*"] } });
    expect(
      writeBoundaryFor({ threadId: "owner", cwd: f.workspace, dataRoot: f.dataRoot }),
    ).toBeNull();
    expect(
      writeBoundaryFor({ threadId: "other", cwd: f.workspace, dataRoot: f.dataRoot }),
    ).not.toBeNull();
  });
});
