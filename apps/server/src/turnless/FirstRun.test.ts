// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - Isolated native Board fixture.
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { openExistingBoardStore } from "@turnless/board-engine";
import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  ThreadId,
  TurnlessFirstRunError,
  TurnlessFirstTeamInput,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ServerSettings from "../serverSettings.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { make as makeBoard } from "../mcp/ProjectBoardService.ts";
import { make, providerAuthorizationUrl, providerSetupEnvironment } from "./FirstRun.ts";
import { ownerDisplayName } from "../../../../turnless/modules/coordination/records.mjs";

it("recognizes the current Claude CLI sign-in host and retains older provider hosts", () => {
  for (const host of [
    "claude.com",
    "claude.ai",
    "platform.claude.com",
    "console.anthropic.com",
    "auth.openai.com",
  ]) {
    const url = `https://${host}/oauth/authorize?state=fixture`;
    expect(providerAuthorizationUrl(`Open your browser: ${url}\n`)).toBe(url);
  }
});

it("ignores foreign sign-in links, lookalike hosts and URL credentials", () => {
  for (const url of [
    "https://claude.com.attacker.invalid/oauth/authorize",
    "https://attacker.invalid/claude.com",
    "https://attacker@claude.com/oauth/authorize",
    "http://claude.com/oauth/authorize",
  ])
    expect(providerAuthorizationUrl(url)).toBeUndefined();
});

it("Sign in and Fix account never inherit the default keychain scope for another Claude account", () => {
  const originalConfig = process.env.CLAUDE_CONFIG_DIR;
  try {
    process.env.CLAUDE_CONFIG_DIR = "/u/.claude";
    const base = { CLAUDE_CONFIG_DIR: "/u/.claude", CLAUDE_SECURESTORAGE_CONFIG_DIR: "" };
    const account = providerSetupEnvironment("claudeAgent", { homePath: "/acct/one" }, base);
    expect(account.CLAUDE_CONFIG_DIR).toBe("/acct/one");
    expect(account).not.toHaveProperty("CLAUDE_SECURESTORAGE_CONFIG_DIR");
    expect(providerSetupEnvironment("claudeAgent", { homePath: "/u/.claude" }, base)).toEqual(base);
    expect(
      providerSetupEnvironment(
        "claudeAgent",
        { homePath: "/history", shadowHomePath: "/acct/shadow" },
        base,
      ),
    ).toEqual({
      CLAUDE_CONFIG_DIR: "/acct/shadow",
      CLAUDE_SECURESTORAGE_CONFIG_DIR: "/acct/shadow",
    });
    expect(base.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe("");
  } finally {
    if (originalConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfig;
  }
});

const input = {
  displayName: "Alex",
  title: "Fixture team",
  instanceId: ProviderInstanceId.make("fixture"),
  model: "fixture-model",
};
function fixture(failAfterCreate = false) {
  // Flip to false to model a stranger with no account signed in yet.
  const accounts = { ready: true };
  const root = FS.realpathSync(FS.mkdtempSync(Path.join(OS.tmpdir(), "first-team-")));
  FS.writeFileSync(Path.join(root, ".turnless-experiment"), "fixture");
  const oldRoot = process.env.TURNLESS_EXPERIMENT_ROOT;
  process.env.TURNLESS_EXPERIMENT_ROOT = root;
  const projects: OrchestrationProjectShell[] = [];
  const threads: OrchestrationThreadShell[] = [];
  const receipts = new Set<string>();
  const query = {
    getShellSnapshot: () =>
      Effect.succeed({ snapshotSequence: 1, projects, threads, updatedAt: "2026-10-07T00:00:00Z" }),
  } as unknown as ProjectionSnapshotQuery["Service"];
  const engine = {
    dispatch: (command: OrchestrationCommand) =>
      Effect.suspend(() => {
        if (receipts.has(command.commandId)) return Effect.succeed({ sequence: 1 });
        receipts.add(command.commandId);
        if (command.type === "project.create")
          projects.push({
            id: command.projectId,
            title: command.title,
            workspaceRoot: command.workspaceRoot,
          } as OrchestrationProjectShell);
        if (command.type === "thread.create") {
          threads.push({
            id: command.threadId,
            projectId: command.projectId,
            title: command.title,
            modelSelection: command.modelSelection,
            runtimeMode: command.runtimeMode,
            archivedAt: null,
            session: null,
          } as OrchestrationThreadShell);
          if (failAfterCreate) {
            failAfterCreate = false;
            return Effect.fail(
              new TurnlessFirstRunError({ message: "fixture lost acknowledgement" }),
            );
          }
        }
        return Effect.succeed({ sequence: 1 });
      }),
  } as unknown as OrchestrationEngineService["Service"];
  const registry = {
    getProviders: Effect.sync(() =>
      accounts.ready
        ? ([
            {
              instanceId: input.instanceId,
              status: "ready",
              enabled: true,
              models: [{ slug: input.model }],
            },
          ] as unknown as ServerProvider[])
        : ([] as unknown as ServerProvider[]),
    ),
  } as unknown as ProviderRegistry["Service"];
  const service = make.pipe(
    Effect.provideService(ProviderRegistry, registry),
    Effect.provideService(ProjectionSnapshotQuery, query),
    Effect.provideService(OrchestrationEngineService, engine),
  );
  const cleanup = () => {
    if (oldRoot === undefined) delete process.env.TURNLESS_EXPERIMENT_ROOT;
    else process.env.TURNLESS_EXPERIMENT_ROOT = oldRoot;
    FS.rmSync(root, { recursive: true, force: true });
  };
  return { root, projects, threads, accounts, service, cleanup, query };
}

it.layer(Layer.mergeAll(NodeServices.layer, ServerSettings.layerTest()))("first team", (it) => {
  it.effect("creates one real roster owner and task across an identical retry", () =>
    Effect.gen(function* () {
      const f = fixture();
      yield* Effect.addFinalizer(() => Effect.sync(f.cleanup));
      const service = yield* f.service;
      const first = yield* service.createTeam(input);
      expect(yield* service.createTeam(input)).toEqual(first);
      expect(f.projects).toHaveLength(1);
      expect(f.threads).toHaveLength(1);
      expect(f.threads[0]?.runtimeMode).toBe("approval-required");
      const starter = Path.join(f.projects[0]!.workspaceRoot, ".turnless");
      expect(FS.readFileSync(Path.join(starter, "models"), "utf8")).toMatch(
        /^main +fixture\/fixture-model$/m,
      );
      expect(FS.existsSync(Path.join(starter, "skills", "goal-to-delivery", "SKILL.md"))).toBe(true);
      const store = openExistingBoardStore({
        path: Path.join(f.root, "boards", "turnless-first-project.sqlite"),
        readOnly: true,
      });
      try {
        expect(ownerDisplayName(store)).toBe("Alex");
        expect(store.db.prepare("SELECT role FROM turnless_agent_roster").all()).toEqual([
          { role: "owner" },
        ]);
        expect(store.db.prepare("SELECT id,state FROM turnless_tasks").all()).toEqual([
          { id: first.taskId, state: "queued" },
        ]);
      } finally {
        store.close();
      }
    }).pipe(Effect.scoped),
  );

  it.effect("keeps an explicit full-access choice when the account is connected later", () =>
    Effect.gen(function* () {
      const f = fixture();
      yield* Effect.addFinalizer(() => Effect.sync(f.cleanup));
      f.accounts.ready = false;
      const setup = yield* Schema.decodeUnknownEffect(TurnlessFirstTeamInput)({
        title: "Work",
        companyName: "Fixture Company",
        operationId: "op-full-access",
        companyFolder: Path.join(f.root, "company"),
        agentName: "Helper",
        purpose: "Help with local work.",
        runtimeMode: "full-access",
      });
      const service = yield* f.service;
      const result = yield* service.createTeam(setup);
      expect(f.threads).toHaveLength(0);
      const receiptPath = Path.join(f.root, "company-setup-op-full-access.json");
      const receipt = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            input: Schema.Struct({ runtimeMode: Schema.optionalKey(Schema.String) }),
          }),
        ),
      )(FS.readFileSync(receiptPath, "utf8"));
      expect(receipt.input.runtimeMode).toBe("full-access");
      f.accounts.ready = true;
      const ready = { ...setup, instanceId: input.instanceId, model: input.model };
      const changed = yield* service
        .createTeam({ ...ready, runtimeMode: "auto" })
        .pipe(Effect.flip);
      expect(changed.message).toContain("Restore that selection");
      expect(f.threads).toHaveLength(0);
      expect(yield* service.createTeam(ready)).toEqual(result);
      expect(f.threads[0]?.runtimeMode).toBe("full-access");
    }).pipe(Effect.scoped),
  );

  it.effect("preserves the modes of existing characters across setup and retries", () =>
    Effect.gen(function* () {
      const f = fixture();
      yield* Effect.addFinalizer(() => Effect.sync(f.cleanup));
      const service = yield* f.service;
      const original = yield* service.createTeam(input);
      // Model the stored runtime mode of a character created before this change.
      f.threads[0] = { ...f.threads[0]!, runtimeMode: "full-access" };
      expect(yield* service.createTeam(input)).toEqual(original);
      yield* service.createTeam({
        ...input,
        operationId: "op-another-company",
        companyName: "Another Fixture Company",
        companyFolder: Path.join(f.root, "another"),
        agentName: "Helper",
        purpose: "Help with local work.",
      });
      expect(f.threads[0]?.runtimeMode).toBe("full-access");
      expect(f.threads[1]?.runtimeMode).toBe("approval-required");
    }).pipe(Effect.scoped),
  );

  it.effect("does not add every later company setup owner to global administrator settings", () =>
    Effect.gen(function* () {
      const f = fixture();
      yield* Effect.addFinalizer(() => Effect.sync(f.cleanup));
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ rosterAdministrators: ["existing-admin"] });
      const service = yield* f.service;
      yield* service.createTeam({ ...input, title: "Second company" });
      expect((yield* settings.getSettings).rosterAdministrators).toEqual(["existing-admin"]);
    }).pipe(Effect.scoped),
  );

  it.effect("reconciles a native owner created before its acknowledgement was lost", () =>
    Effect.gen(function* () {
      const f = fixture(true);
      yield* Effect.addFinalizer(() => Effect.sync(f.cleanup));
      const service = yield* f.service;
      const failed = yield* service.createTeam(input).pipe(Effect.result);
      expect(failed._tag).toBe("Failure");
      yield* service.createTeam(input);
      expect(f.projects).toHaveLength(1);
      expect(f.threads).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("reports an unusable project folder and resumes setup after it is repaired", () =>
    Effect.gen(function* () {
      const f = fixture();
      yield* Effect.addFinalizer(() => Effect.sync(f.cleanup));
      const companyFolder = Path.join(f.root, "projects");
      // A file in place of the company folder fails even on a privileged test runner.
      FS.writeFileSync(companyFolder, "isolated folder failure fixture");
      const teamInput = { ...input, folder: Path.join(companyFolder, "team") };
      const service = yield* f.service;
      const error = yield* service.createTeam(teamInput).pipe(Effect.flip);
      expect(error.message).toBe(
        "Turnless can't work in that folder. Choose a writable working folder, then retry.",
      );
      expect(f.projects).toHaveLength(0);
      expect(f.threads).toHaveLength(0);
      expect(FS.existsSync(Path.join(f.root, "first-team.json"))).toBe(true);
      FS.unlinkSync(companyFolder);
      const first = yield* service.createTeam(teamInput);
      expect(yield* service.createTeam(teamInput)).toEqual(first);
      expect(f.projects).toHaveLength(1);
      expect(f.threads).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("creates the company and team with no agent, then the lead once an account is ready", () =>
    Effect.gen(function* () {
      const f = fixture();
      yield* Effect.addFinalizer(() => Effect.sync(f.cleanup));
      f.accounts.ready = false;
      // The settings layer is shared; a fresh install has no administrators yet.
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ rosterAdministrators: [] });
      const operationId = "op-no-agent";
      const teamInput = {
        title: "Fixture team",
        companyName: "Stranger Co",
        operationId,
        folder: Path.join(f.root, "Stranger Co", "Team"),
        agentName: "Lead",
        purpose: "Help me",
      };
      const service = yield* f.service;
      const first = yield* service.createTeam(teamInput);
      expect(first.companyId).toBe(`company-${operationId}`);
      expect(f.projects).toHaveLength(1);
      expect(f.threads).toHaveLength(0);
      const receiptPath = Path.join(f.root, `company-setup-${operationId}.json`);
      expect(JSON.parse(FS.readFileSync(receiptPath, "utf8")).complete).toBeFalsy();
      // A retry with no account changes nothing.
      expect(yield* service.createTeam(teamInput)).toEqual(first);
      expect(f.projects).toHaveLength(1);
      // An agent needs both its account and model.
      const partial = yield* service
        .createTeam({ ...teamInput, instanceId: input.instanceId })
        .pipe(Effect.flip);
      expect(partial.message).toBe(
        "Choose both an account and a model for your character, or neither.",
      );
      // Once an account is ready, the same setup adds the lead to the existing team.
      f.accounts.ready = true;
      expect(
        yield* service.createTeam({
          ...teamInput,
          instanceId: input.instanceId,
          model: input.model,
        }),
      ).toEqual(first);
      expect(f.projects).toHaveLength(1);
      expect(f.threads).toHaveLength(1);
      expect(f.threads[0]?.runtimeMode).toBe("approval-required");
      expect(JSON.parse(FS.readFileSync(receiptPath, "utf8")).complete).toBe(true);
      const opener = ThreadId.make("fixture-opener");
      f.threads.push({ ...f.threads[0]!, id: opener, title: "Issue reporter" });
      const board = yield* makeBoard(f.root, f.query);
      expect(
        yield* board.execute(
          { projectId: first.projectId, invokingThreadId: opener, threads: f.threads },
          { command: "issue.open", key: "fixture-open", title: "Test issue", body: "Synthetic report" },
        ),
      ).toMatchObject({ result: { owner: null, state: "open" } });
      const directory = yield* service.companies;
      expect(directory.companies.map((company) => ({
        name: company.name,
        teams: company.teams.map((team) => team.name),
      }))).toEqual([{ name: "Stranger Co", teams: ["Fixture team"] }]);
    }).pipe(Effect.scoped),
  );

  it.effect("creates the team from the welcome form, which sends a company folder and no team folder", () =>
    Effect.gen(function* () {
      const f = fixture();
      yield* Effect.addFinalizer(() => Effect.sync(f.cleanup));
      f.accounts.ready = false;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ rosterAdministrators: [] });
      // The welcome form (TurnlessWelcome.startTeam) never sends `folder`; the team folder is derived.
      const created = yield* (yield* f.service).createTeam({
        title: "Fixture team",
        companyName: "Stranger Co",
        operationId: "op-form",
        companyFolder: Path.join(f.root, "Stranger Co"),
        agentName: "Lead",
        purpose: "Help me",
      });
      expect(created.companyId).toBe("company-op-form");
      expect(f.projects).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});
