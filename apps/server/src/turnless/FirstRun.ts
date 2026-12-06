// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - Native first-run processes and private install receipts.
import * as FS from "node:fs";
import * as Path from "node:path";
import * as NodeCrypto from "node:crypto";
import * as OS from "node:os";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  ClaudeSettings,
  CodexSettings,
  CommandId,
  ProjectId,
  ThreadId,
  TURNLESS_FIRST_CHARACTER_RUNTIME_MODE,
  TurnlessFirstRunError,
  TurnlessFirstTeamInput,
  TurnlessCompanyWriteFoldersUpdateInput,
  IsoDateTime,
  type TurnlessProviderSetupInput,
  type TurnlessProviderSetupState,
  type TurnlessClaudeApiKeyCheckInput,
} from "@t3tools/contracts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { make as makeBoard } from "../mcp/ProjectBoardService.ts";
import {
  ensureBoardCatalog,
  ensureProjectBoards,
  isTurnlessBoardRoot,
} from "../board/AutoProjectBoards.ts";
import { companyBasicsRoot, reconcileCompanies, registerCompany } from "../board/CompanyDirectory.ts";
import { expandHomePath } from "../pathExpansion.ts";
import {
  claudeSecureStorageNeedsInstanceScope,
  resolveClaudeSecureStorageConfigDir,
} from "../provider/Drivers/ClaudeHome.ts";
import { claudeSecureStorageInstances } from "../provider/Layers/ProviderInstanceRegistryHydration.ts";
import { mergeProviderInstanceEnvironment } from "../provider/ProviderInstanceEnvironment.ts";
import { pendingPackCompanies } from "./CompanyPacks.ts";
import { writeStarterFolder } from "./folder/starterFolder.ts";
import { FIRST_NEXT_TASK_ID, FIRST_NEXT_TITLE, FIRST_WELCOME_TASK_ID } from "./fixedAnswers.ts";
import {
  defaultCompanyFolder,
  teamFolderSegment,
} from "../../../../turnless/modules/company-folders.mjs";
import {
  companyWriteExceptions,
  normalizeCompanyWriteException,
  setCompanyWriteExceptions,
} from "../coordination/WriteBoundaries.ts";
import { seedCompanyIssueLead } from "../../../../turnless/modules/company-seat-settings.mjs";
import { checkAnthropicApiKey } from "./AnthropicApiKeyCheck.ts";

type SetupOperation = {
  owner: string;
  state: TurnlessProviderSetupState;
  child: ChildProcess;
  timer: ReturnType<typeof setTimeout>;
};
const operations = new Map<string, SetupOperation>();
const creating = new Set<string>();
const fail = (message: string) => new TurnlessFirstRunError({ message });
const isFirstRunError = Schema.is(TurnlessFirstRunError);
/** Apply the same account scope to Sign in and Fix account as to agent turns. */
export const providerSetupEnvironment = (
  driver: "codex" | "claudeAgent",
  config: Pick<ClaudeSettings, "homePath"> & Partial<Pick<ClaudeSettings, "shadowHomePath">>,
  base: NodeJS.ProcessEnv,
  instanceId = "claudeAgent",
  scopeToInstance = false,
): NodeJS.ProcessEnv => {
  const environment = { ...base };
  const home = config.shadowHomePath?.trim() || config.homePath.trim();
  if (home) {
    if (driver === "codex") environment.CODEX_HOME = expandHomePath(home);
    else environment.CLAUDE_CONFIG_DIR = expandHomePath(home);
  }
  if (driver !== "claudeAgent") return environment;
  // Same rules as makeClaudeEnvironment, so sign-in and agent turns share one Keychain namespace.
  const hasAccount = Boolean(config.homePath.trim() || config.shadowHomePath?.trim());
  if (!scopeToInstance && !hasAccount) return environment;
  const secureStorage = resolveClaudeSecureStorageConfigDir(
    config,
    instanceId,
    base,
    scopeToInstance,
  );
  const inheritedConfigDir = Path.resolve(
    expandHomePath(base.CLAUDE_CONFIG_DIR?.trim() || Path.join(OS.homedir(), ".claude")),
  ).normalize("NFC");
  if (scopeToInstance || config.shadowHomePath?.trim())
    environment.CLAUDE_SECURESTORAGE_CONFIG_DIR = secureStorage;
  else if (secureStorage !== inheritedConfigDir)
    delete environment.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  return environment;
};
const Receipt = Schema.Struct({
  input: TurnlessFirstTeamInput,
  createdAt: IsoDateTime,
  complete: Schema.optionalKey(Schema.Boolean),
});
const decodeReceipt = Schema.decodeUnknownSync(Schema.fromJsonString(Receipt));
const encodeReceipt = Schema.encodeSync(Schema.fromJsonString(Receipt));

function isWithinPath(path: string, root: string) {
  const base = Path.resolve(root);
  const target = Path.resolve(path);
  return target === base || target.startsWith(`${base}${Path.sep}`);
}

/** Only links emitted for the providers' own sign-in sites may open from setup. */
export const providerAuthorizationUrl = (output: string): string | undefined =>
  output.match(/https:\/\/[^\s<>"']+/g)?.find((value) => {
    try {
      const url = new URL(value);
      return (
        !url.username &&
        !url.password &&
        [
          "auth.openai.com",
          "claude.ai",
          "claude.com",
          "console.anthropic.com",
          "platform.claude.com",
        ].includes(url.hostname)
      );
    } catch {
      return false;
    }
  });
const saveReceipt = (file: string, receipt: typeof Receipt.Type) => {
  const temporary = `${file}.pending`;
  if (FS.existsSync(temporary)) {
    if (!FS.lstatSync(temporary).isFile() || FS.realpathSync(temporary) !== temporary)
      throw Error("redirected pending receipt");
    FS.unlinkSync(temporary);
  }
  FS.writeFileSync(temporary, encodeReceipt(receipt), { flag: "wx", mode: 0o600 });
  FS.renameSync(temporary, file);
};
// This timer bounds a native process across RPC calls, rather than an Effect fiber.
// @effect-diagnostics-next-line globalTimers:off
const setupTimeout = (onTimeout: () => void) => setTimeout(onTimeout, 5 * 60_000);
const stop = (operation: SetupOperation) => {
  clearTimeout(operation.timer);
  if (operation.child.exitCode === null && operation.child.pid) {
    try {
      process.kill(-operation.child.pid, "SIGTERM");
    } catch {
      operation.child.kill();
    }
  }
};
process.once("exit", () => {
  for (const operation of operations.values()) stop(operation);
});

/** Bound to authenticated operate RPCs; accepts no actor, path or administrator override. */
export const make = Effect.gen(function* () {
  const root = process.env.TURNLESS_EXPERIMENT_ROOT;
  const registry = yield* ProviderRegistry;
  const settingsService = yield* ServerSettingsService;
  const query = yield* ProjectionSnapshotQuery;
  const engine = yield* OrchestrationEngineService;
  const board = yield* makeBoard(root, query);
  let companyFolderMigrationAttempted = false;
  let dryRunAnnounced = false;
  const requireRoot = () => {
    if (!isTurnlessBoardRoot(root))
      throw fail("Open the Turnless desktop app to set up your company.");
    if (FS.realpathSync(root) !== Path.resolve(root))
      throw fail(
        "Turnless's data folder is redirected. Choose a local data folder and reopen the app.",
      );
    return root;
  };
  /** Re-home legacy project roots through the normal project metadata command. */
  const migrateProjectFoldersIntoCompanies = Effect.fn(
    "TurnlessFirstRun.migrateProjectFoldersIntoCompanies",
  )(function* (
    directory: ReturnType<typeof reconcileCompanies>,
    projects: ReadonlyArray<{ readonly id: string; readonly workspaceRoot: string }>,
    dryRun: boolean,
  ) {
    const projectById = new Map(projects.map((project) => [project.id, project]));
    const skip = (projectId: string, reason: string) =>
      Effect.logWarning("skipping company-folder project migration", { projectId, reason });
    for (const company of directory.companies) {
      if (!Path.isAbsolute(company.folder)) {
        yield* Effect.logWarning("skipping company-folder project migration", {
          companyId: company.id,
          reason: "company_folder_not_absolute",
        });
        continue;
      }
      for (const team of company.teams) {
        if (!Path.isAbsolute(team.folder) || !isWithinPath(team.folder, company.folder)) {
          for (const projectId of team.projectIds)
            yield* skip(projectId, "team_folder_outside_company");
          continue;
        }
        for (const projectId of team.projectIds) {
          const project = projectById.get(projectId);
          if (!project) {
            yield* skip(projectId, "project_not_in_snapshot");
            continue;
          }
          if (isWithinPath(project.workspaceRoot, company.folder)) {
            yield* Effect.logDebug("company-folder project already inside company folder", {
              projectId,
              reason: "already_inside_company_folder",
            });
            continue;
          }
          const target = Path.resolve(team.folder);
          const validTarget = (() => {
            try {
              const stat = FS.lstatSync(target);
              return (
                stat.isDirectory() &&
                !stat.isSymbolicLink() &&
                isWithinPath(FS.realpathSync(target), FS.realpathSync(company.folder))
              );
            } catch {
              return false;
            }
          })();
          if (!validTarget) {
            yield* skip(projectId, "target_missing_or_not_a_real_company_directory");
            continue;
          }
          const collision = projects.find(
            (other) => other.id !== project.id && Path.resolve(other.workspaceRoot) === target,
          );
          if (collision) {
            yield* Effect.logWarning("skipping company-folder project migration", {
              projectId,
              reason: "needs owner: target folder already belongs to another project",
              conflictingProjectId: collision.id,
            });
            continue;
          }
          const sourceStatus = spawnSync(
            "git",
            ["-C", project.workspaceRoot, "status", "--porcelain", "--untracked-files=all"],
            { encoding: "utf8", timeout: 5000, windowsHide: true },
          );
          if (sourceStatus.error || sourceStatus.status !== 0) {
            yield* skip(projectId, "source_git_status_unavailable_needs_owner");
            continue;
          }
          if (sourceStatus.stdout.trim()) {
            yield* skip(projectId, "source_worktree_dirty_needs_owner");
            continue;
          }
          const sourceGitRoot = spawnSync(
            "git",
            ["-C", project.workspaceRoot, "rev-parse", "--show-toplevel"],
            { encoding: "utf8", timeout: 5000, windowsHide: true },
          );
          if (sourceGitRoot.error || sourceGitRoot.status !== 0) {
            yield* skip(projectId, "source_git_root_unavailable_needs_owner");
            continue;
          }
          const sourceHead = spawnSync(
            "git",
            ["-C", sourceGitRoot.stdout.trim(), "rev-parse", "HEAD"],
            { encoding: "utf8", timeout: 5000, windowsHide: true },
          );
          if (sourceHead.error || sourceHead.status !== 0) {
            yield* skip(projectId, "source_commit_unavailable_needs_owner");
            continue;
          }
          // Git worktrees share refs with their parent repository. A
          // source HEAD on any local or remote branch is retained there; the
          // metadata update does not move or delete the source worktree.
          const containingBranches = spawnSync(
            "git",
            [
              "-C",
              sourceGitRoot.stdout.trim(),
              "branch",
              "--all",
              "--contains",
              sourceHead.stdout.trim(),
              "--format=%(refname)",
            ],
            { encoding: "utf8", timeout: 5000, windowsHide: true },
          );
          if (containingBranches.error || containingBranches.status !== 0) {
            yield* skip(projectId, "source_branch_containment_check_unavailable_needs_owner");
            continue;
          }
          if (!containingBranches.stdout.trim()) {
            yield* skip(projectId, "source_commit_not_contained_in_parent_branch_needs_owner");
            continue;
          }
          if (dryRun) {
            yield* Effect.logInfo("company-folder project migration dry run: would re-point", {
              projectId,
              reason: "source_clean_and_head_contained_in_parent_branch",
              target,
            });
            continue;
          }
          yield* engine
            .dispatch({
              type: "project.meta.update",
              commandId: CommandId.make(`company-folder-move:${NodeCrypto.randomUUID()}`),
              projectId: ProjectId.make(project.id),
              workspaceRoot: target,
            })
            .pipe(Effect.catch(() => skip(projectId, "project_metadata_update_failed")));
        }
      }
    }
  });

  const providerSetup = Effect.fn("Turnless.firstRun.providerSetup")(function* (
    input: TurnlessProviderSetupInput,
    owner: string,
  ) {
    const dataRoot = yield* Effect.try({
      try: requireRoot,
      catch: () => fail("Turnless setup is unavailable. Reopen the desktop app and try again."),
    });

    const target = `${dataRoot}:${input.instanceId}`;
    const previous = operations.get(target);
    if (
      previous &&
      previous.owner !== owner &&
      ["working", "waiting"].includes(previous.state.phase)
    )
      return yield* fail("Sign-in is already open in another window. Finish or cancel it there.");
    if (input.action === "cancel") {
      if (previous && previous.owner === owner) {
        previous.state = {
          phase: "cancelled",
          message: "Setup cancelled. You can try again.",
          authorizationUrl: null,
        };
        stop(previous);
      }
      return (
        previous?.state ?? {
          phase: "idle" as const,
          message: "Choose Install or Sign in to begin.",
          authorizationUrl: null,
        }
      );
    }
    if (input.action === "poll") {
      if (previous?.owner !== owner)
        return {
          phase: "idle" as const,
          message: "Choose Install or Sign in to begin.",
          authorizationUrl: null,
        };
      if (previous.state.phase === "succeeded") {
        const providers = yield* registry.refreshInstance(input.instanceId);
        const checked = providers.find((p) => p.instanceId === input.instanceId);
        if (checked?.status !== "ready" && previous.state.message.startsWith("Sign-in finished"))
          previous.state = {
            phase: "failed",
            message:
              "Sign-in finished, but your account could not be verified. Check accounts again or choose Sign in to retry.",
            authorizationUrl: null,
          };
      }
      return previous.state;
    }
    if (previous && ["working", "waiting"].includes(previous.state.phase)) return previous.state;
    const provider = (yield* registry.getProviders).find((p) => p.instanceId === input.instanceId);
    if (!provider || !provider.enabled || !["codex", "claudeAgent"].includes(provider.driver))
      return yield* fail("This account is unavailable. Choose Claude or Codex and try again.");
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(() =>
        fail("Could not read this account's settings. Reopen Turnless and retry."),
      ),
    );
    const config =
      settings.providerInstances[input.instanceId]?.config ??
      (provider.driver === "codex" ? settings.providers.codex : settings.providers.claudeAgent);
    const decoded = yield* (
      provider.driver === "codex"
        ? Schema.decodeUnknownEffect(CodexSettings)(config)
        : Schema.decodeUnknownEffect(ClaudeSettings)(config)
    ).pipe(
      Effect.mapError(() =>
        fail("This account's settings could not be read. Review its settings and retry."),
      ),
    );
    const baseEnv = mergeProviderInstanceEnvironment(
      settings.providerInstances[input.instanceId]?.environment,
    );
    const environment = providerSetupEnvironment(
      provider.driver as "codex" | "claudeAgent",
      decoded,
      baseEnv,
      input.instanceId,
      provider.driver === "claudeAgent" &&
        claudeSecureStorageNeedsInstanceScope(
          input.instanceId,
          decoded,
          baseEnv,
          claudeSecureStorageInstances(settings),
        ),
    );
    // CLI login must return its URL to the app, rather than launching a browser itself.
    environment.BROWSER = "/usr/bin/true";
    const name = provider.driver === "codex" ? "Codex" : "Claude Code";
    const install = input.action === "install";
    const resolved = install
      ? {
          command: "/bin/bash",
          args: [
            "-o",
            "pipefail",
            "-c",
            provider.driver === "codex"
              ? "curl -fsSL https://chatgpt.com/codex/install.sh | sh"
              : "curl -fsSL https://claude.ai/install.sh | bash",
          ],
          shell: false,
        }
      : yield* resolveSpawnCommand(
          decoded.binaryPath,
          provider.driver === "codex" ? ["login"] : ["auth", "login"],
          { env: environment },
        );
    const child = yield* Effect.try({
      try: () =>
        spawn(resolved.command, resolved.args, {
          env: environment,
          cwd: process.env.HOME,
          shell: resolved.shell,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        }),
      catch: () => fail(`Could not start ${name}. Install it here, then try again.`),
    });
    const operation: SetupOperation = {
      owner,
      child,
      state: {
        phase: "working",
        message: install ? `Installing ${name}…` : `Starting ${name} sign-in…`,
        authorizationUrl: null,
      },
      timer: setupTimeout(() => {
        operation.state = {
          phase: "failed",
          message: "Setup timed out. Check your internet connection, then try again.",
          authorizationUrl: null,
        };
        stop(operation);
      }),
    };
    operations.set(target, operation);
    let output = "";
    const receive = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-16_384).replace(/\u001b\[[0-9;]*m/g, "");
      if (install) return;
      const url = providerAuthorizationUrl(output);
      if (url)
        operation.state = {
          phase: "waiting",
          message: `Finish signing in to ${name} in your browser, then return here.`,
          authorizationUrl: url,
        };
    };
    child.stdout?.on("data", receive);
    child.stderr?.on("data", receive);
    child.on("error", () => {
      clearTimeout(operation.timer);
      operation.state = {
        phase: "failed",
        message: `Could not start ${name}. Install it here, then try signing in again.`,
        authorizationUrl: null,
      };
    });
    child.on("close", (code) => {
      clearTimeout(operation.timer);
      if (["cancelled", "failed"].includes(operation.state.phase)) return;
      operation.state =
        code === 0
          ? {
              phase: "succeeded",
              message: install
                ? `${name} installed. Sign in to continue.`
                : "Sign-in finished. Checking your account…",
              authorizationUrl: null,
            }
          : code === 130
            ? {
                phase: "cancelled",
                message: "Setup cancelled. You can try again.",
                authorizationUrl: null,
              }
            : {
                phase: "failed",
                message: /ENOSPC|no space left/i.test(output)
                  ? "There is not enough disk space. Free some space on this Mac, then retry."
                  : /permission denied|EACCES|EPERM/i.test(output)
                    ? "Turnless could not write to its account folder. Check folder permissions, then retry."
                    : `${install ? "Installation" : "Sign-in"} did not finish. Check your internet connection and try again.`,
                authorizationUrl: null,
              };
    });
    return operation.state;
  });

  const checkClaudeApiKey = Effect.fn("Turnless.firstRun.checkClaudeApiKey")(function* (
    input: TurnlessClaudeApiKeyCheckInput,
  ) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(() => fail("Could not read Claude's saved settings. Save the key again.")),
    );
    const instance = settings.providerInstances[input.instanceId];
    if (!instance || instance.driver !== "claudeAgent")
      return yield* fail("Claude's saved API key is unavailable. Save the key again.");

    // getSettings materializes protected values only inside the server. The key
    // is used solely as an outbound header and is never returned or logged.
    const apiKey = mergeProviderInstanceEnvironment(instance.environment, {}).ANTHROPIC_API_KEY;
    if (!apiKey?.trim()) return { status: "not-configured" as const };

    return {
      status: yield* Effect.promise(() => checkAnthropicApiKey(apiKey)),
    };
  });

  const createTeam = (input: TurnlessFirstTeamInput) =>
    Effect.gen(function* () {
      if (!input.title.trim()) return yield* fail("Name your working folder, then try again.");
      if (
        (input.companyName !== undefined || input.operationId !== undefined) &&
        (!input.companyName?.trim() ||
          !input.operationId ||
          !input.agentName?.trim() ||
          !input.purpose?.trim())
      )
        return yield* fail("Choose a company, working folder and character before continuing.");
      if ((input.instanceId === undefined) !== (input.model === undefined))
        return yield* fail("Choose both an account and a model for your character, or neither.");
      if (input.folder && !Path.isAbsolute(expandHomePath(input.folder)))
        return yield* fail(
          "Choose a working folder with the folder picker, or enter its full path.",
        );
      const dataRoot = yield* Effect.try({
        try: requireRoot,
        catch: () => fail("Turnless setup is unavailable. Reopen the desktop app and try again."),
      });
      if (creating.has(dataRoot))
        return yield* fail("Your company is already being set up. Wait a moment, then try again.");
      creating.add(dataRoot);
      return yield* Effect.gen(function* () {
        const operation = input.operationId;
        const companyId = operation ? `company-${operation}` : undefined;
        const file = Path.join(
          dataRoot,
          operation ? `company-setup-${operation}.json` : "first-team.json",
        );
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        const receipt = yield* Effect.try({
          try: () => {
            if (FS.existsSync(file)) {
              if (!FS.lstatSync(file).isFile() || FS.realpathSync(file) !== file)
                throw Error("redirected receipt");
              const existing = decodeReceipt(FS.readFileSync(file, "utf8"));
              // The agent choice may arrive on a later call than the company and team.
              const withoutAgent = ({ instanceId: _i, model: _m, ...rest }: TurnlessFirstTeamInput) =>
                rest;
              if (
                encodeReceipt({
                  input: withoutAgent(existing.input),
                  createdAt: existing.createdAt,
                }) !== encodeReceipt({ input: withoutAgent(input), createdAt: existing.createdAt })
              )
                throw fail(
                  "Setup has already started with another selection. Restore that selection and retry.",
                );
              return existing;
            }
            const created: typeof Receipt.Type = { input, createdAt };
            saveReceipt(file, created);
            return created;
          },
          catch: (cause) =>
            isFirstRunError(cause)
              ? cause
              : fail(
                  "Could not save setup. Check that Turnless's data folder is writable, then retry.",
                ),
        });
        const projectId = ProjectId.make(
          operation ? `team-${operation}` : "turnless-first-project",
        );
        const threadId = ThreadId.make(operation ? `agent-${operation}` : "turnless-first-owner");
        const taskId = FIRST_WELCOME_TASK_ID;
        const result = { projectId, threadId, taskId, ...(companyId ? { companyId } : {}) };
        if (receipt.complete) return result;
        const agent =
          input.instanceId !== undefined && input.model !== undefined
            ? { instanceId: input.instanceId, model: input.model }
            : undefined;
        // Without an operation there is no company to finish later, so the agent is required.
        if (!agent && !operation)
          return yield* fail("Choose an account and model for your character, then retry.");
        if (agent) {
          const provider = (yield* registry.getProviders).find(
            (p) => p.instanceId === agent.instanceId,
          );
          if (!provider?.enabled || provider.status !== "ready")
            return yield* fail(
              "Sign in to a ready account before starting your character, then retry.",
            );
          if (!provider.models.some((m) => m.slug === agent.model))
            return yield* fail(
              "That model is unavailable. Refresh your accounts and select an available model.",
            );
        }
        const companyFolderInput = input.companyFolder
          ? expandHomePath(input.companyFolder)
          : input.folder
            ? Path.dirname(Path.resolve(expandHomePath(input.folder)))
            : defaultCompanyFolder(OS.homedir(), input.companyName?.trim() || "Company");
        if (!Path.isAbsolute(companyFolderInput))
          return yield* fail("Choose a company folder with its full path.");
        const companyFolder = Path.resolve(companyFolderInput);
        const workspaceRoot = input.folder
          ? Path.resolve(expandHomePath(input.folder))
          : Path.join(companyFolder, teamFolderSegment(input.title));
        // Native dispatch records a project; the client transport normally creates
        // its folder. First-run uses internal dispatch, so create it explicitly.
        yield* Effect.try({
          try: () => {
            const parent = Path.dirname(companyFolder);
            if (!FS.existsSync(parent)) FS.mkdirSync(parent, { recursive: true, mode: 0o700 });
            if (FS.realpathSync(parent) !== parent) throw Error("redirected company parent folder");
            const directories = [companyFolder, workspaceRoot];
            for (const directory of directories) {
              if (!FS.existsSync(directory)) FS.mkdirSync(directory, { mode: 0o700 });
              if (
                !FS.lstatSync(directory).isDirectory() ||
                FS.realpathSync(directory) !== directory
              )
                throw Error("redirected project folder");
              FS.accessSync(directory, FS.constants.W_OK);
            }
            if (
              workspaceRoot !== companyFolder &&
              !workspaceRoot.startsWith(`${companyFolder}${Path.sep}`)
            )
              throw Error("working folder must be inside the company folder");
          },
          catch: () =>
            fail(
              "Turnless can't work in that folder. Choose a writable working folder, then retry.",
            ),
        });
        const before = yield* query.getShellSnapshot();
        if (companyId) {
          if (before.projects.some((p) => p.workspaceRoot === workspaceRoot && p.id !== projectId))
            return yield* fail("That folder is already in use. Choose another folder.");
          yield* Effect.try({
            try: () => {
              ensureBoardCatalog(dataRoot);
              reconcileCompanies(dataRoot, before.projects, before.threads);
              registerCompany(dataRoot, {
                companyId,
                companyName: input.companyName!.trim(),
                teamName: input.title.trim(),
                companyFolder,
                teamFolder: workspaceRoot,
                projectId,
                threadId,
              });
            },
            catch: () =>
              fail("Your company couldn't be saved. Check folder permissions, then retry."),
          });
        }
        // A team created without an agent is already in the projection; retries skip it.
        if (!before.projects.some((p) => p.id === projectId))
          yield* engine.dispatch({
            type: "project.create",
            commandId: CommandId.make(`first-run-project-${operation ?? "v1"}`),
            projectId,
            title: input.title.trim(),
            workspaceRoot,
            createWorkspaceRootIfMissing: true,
            createdAt: receipt.createdAt,
          });
        // The team is in place; its lead waits for an account. Not complete until the lead exists.
        if (!agent) return result;
        yield* engine.dispatch({
          type: "thread.create",
          kind: "character",
          commandId: CommandId.make(`first-run-owner-${operation ?? "v1"}`),
          threadId,
          projectId,
          title: input.agentName?.trim() || "Helper",
          modelSelection: agent,
          runtimeMode: receipt.input.runtimeMode ?? TURNLESS_FIRST_CHARACTER_RUNTIME_MODE,
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: receipt.createdAt,
        });
        // The company's setup as files, for the person and the character to grow.
        yield* Effect.try({
          try: () =>
            writeStarterFolder(workspaceRoot, {
              companyName: input.companyName?.trim() || input.title.trim(),
              purpose: input.purpose?.trim() ?? "",
              agentName: input.agentName?.trim() || "Helper",
              instanceId: agent.instanceId,
              model: agent.model,
            }),
          catch: () =>
            fail(
              "Could not write your company's .turnless folder. Check folder permissions, then retry.",
            ),
        });
        const settings = yield* settingsService.getSettings;
        // First Run seeds the installation's initial administrator. Later
        // company setups must not append their new owner to this global list.
        if (settings.rosterAdministrators.length === 0)
          yield* settingsService.updateSettings({ rosterAdministrators: [threadId] });
        const snapshot = yield* query.getShellSnapshot();
        yield* Effect.try({
          try: () =>
            ensureProjectBoards(
              dataRoot,
              snapshot.projects.map((p) => ({ id: p.id, title: p.title })),
            ),
          catch: () =>
            fail("Could not set up your company's Inbox. Check available disk space, then retry."),
        });
        const scope = { projectId, invokingThreadId: threadId, threads: snapshot.threads };
        const ownerScope = { ...scope, setupMember: threadId };
        yield* board.execute(ownerScope, {
          command: "roster.put",
          key: "first-run-owner-roster-v1",
          id: threadId,
          expectedVersion: 0,
          role: "owner",
          reportsTo: "owner",
          lifecycle: "active",
          aliases: [],
          seat: {
            outcome: input.purpose?.trim() || "Help the user turn their ideas into completed work.",
          },
        });
        yield* Effect.try({
          try: () => seedCompanyIssueLead(companyBasicsRoot(dataRoot, projectId), threadId),
          catch: () =>
            fail("Could not save your company's issue lead. Check folder permissions, then retry."),
        });
        yield* board.execute(scope, {
          command: "task.assign",
          key: "first-run-welcome-task-v1",
          id: taskId,
          owner: threadId,
          title: "Create our welcome plan",
          summary: "Create the welcome plan.",
          body: [
            ...(input.purpose
              ? [
                  `Your name is ${input.agentName}. Your company is ${input.companyName}. Your role: ${input.purpose}.`,
                ]
              : []),
            "You are the user's first character. Do one small real task now: create WELCOME.md in your working folder with the heading \"Welcome!\", a short friendly welcome and three practical examples of tasks you can do for them. Do not assume the user's name; use it only if the first-run profile provides it. Read the file back to verify it. Do not contact anyone, install software, spend money, or write outside your working folder.",
            `Next, ask the user what to do first with todo.create: id "${FIRST_NEXT_TASK_ID}", key "first-next", title "${FIRST_NEXT_TITLE}", kind "decision"; ask: three suggestions as a numbered list, one line each, in plain words with no placeholders or brackets. The first two are useful things for the person themselves, not files about this empty folder, that you can finish in about a minute (for example a short plan for their week, or a draft of a note they need to write); the third is exactly "Tell me what you're working on". recommendation: the exact words of the first or second suggestion; why: one short line.`,
            "Only after the To-do exists, finish this task with task.dispose done and a one-line result written for a person, under 140 characters, with no IDs, saying what you made and not that you checked it, for example: Wrote a short welcome plan in WELCOME.md.",
            'When the user answers that To-do, do what they chose now, in one short pass, and read back anything you wrote. Then finish the To-do with task.dispose done and a one-line result saying what you made, not that you checked or read it back, for example: Wrote a plan for your week in WEEK.md. Ask nothing more unless you are blocked. If they chose "Tell me what you\'re working on", ask that with a new todo.create titled "What are you working on?" and an empty recommendation, then finish the first To-do with a one-line result. If only the user can tell you something, ask with a new todo.create whose title is the question itself, for example "Who is this work for?", and leave recommendation empty. Never put a template or brackets in a recommendation.',
            "Keep each chat reply to one sentence.",
          ].join("\n\n"),
        });
        yield* Effect.try({
          try: () => saveReceipt(file, { ...receipt, complete: true }),
          catch: () =>
            fail(
              "Your character was created, but setup could not be saved. Try again to confirm the same company and character.",
            ),
        });
        return result;
      }).pipe(Effect.ensuring(Effect.sync(() => creating.delete(dataRoot))));
    }).pipe(
      Effect.catch((error) =>
        isFirstRunError(error)
          ? Effect.fail(error)
          : fail("Could not finish setup. Try again to resume the same company and character."),
      ),
    );

  const companies = Effect.gen(function* () {
    const dataRoot = yield* Effect.try({
      try: requireRoot,
      catch: () => fail("Company setup is unavailable."),
    });
    const snapshot = yield* query.getShellSnapshot();
    const dryRun = process.env.TURNLESS_COMPANY_FOLDER_MIGRATION_DRY_RUN === "1";
    const directory = yield* Effect.try({
      try: () => {
        if (!dryRun) ensureBoardCatalog(dataRoot);
        return reconcileCompanies(dataRoot, snapshot.projects, snapshot.threads, {
          persist: !dryRun,
        });
      },
      catch: () => fail("Turnless couldn't read its companies. Try again."),
    });
    if (dryRun && !dryRunAnnounced) {
      dryRunAnnounced = true;
      yield* Effect.logInfo("company-folder project migration dry run enabled", {
        reason: "environment_flag",
      });
    }
    if (!companyFolderMigrationAttempted) {
      // This endpoint is refreshed by the UI every few seconds. Mark before
      // yielding so concurrent requests cannot start duplicate migrations.
      companyFolderMigrationAttempted = true;
      yield* migrateProjectFoldersIntoCompanies(directory, snapshot.projects, dryRun);
    }
    const pending = dryRun
      ? new Set<string>()
      : yield* Effect.try({
          try: () => pendingPackCompanies(dataRoot),
          catch: () => fail("Turnless couldn't read its companies. Try again."),
        });
    return {
      companies: directory.companies
        .filter((company) => !pending.has(company.id))
        .map(({ database: _database, basicsRoot: _basicsRoot, ...company }) => ({
          ...company,
          projectFolders: snapshot.projects
            .filter((project) => company.projectIds.includes(project.id))
            .map((project) => ({
              projectId: project.id,
              title: project.title,
              folder: project.workspaceRoot,
            })),
          writeExceptions: companyWriteExceptions(dataRoot, company.id),
        })),
    };
  }).pipe(Effect.catch(() => fail("Turnless couldn't read its companies. Try again.")));
  const updateCompanyWriteFolders = Effect.fn("TurnlessFirstRun.updateCompanyWriteFolders")(
    function* (input: TurnlessCompanyWriteFoldersUpdateInput) {
      const dataRoot = yield* Effect.try({
        try: requireRoot,
        catch: () => fail("Company folder settings are unavailable."),
      });
      const snapshot = yield* query
        .getShellSnapshot()
        .pipe(Effect.mapError(() => fail("Turnless couldn't read its companies. Try again.")));
      const directory = yield* Effect.try({
        try: () => reconcileCompanies(dataRoot, snapshot.projects, snapshot.threads),
        catch: () => fail("Turnless couldn't read its companies. Try again."),
      });
      const company = directory.companies.find((entry) => entry.id === input.companyId);
      if (!company) return yield* fail("That company is no longer available.");
      const exceptions = yield* Effect.try({
        try: () => {
          const normalized = input.exceptions.map((path) =>
            normalizeCompanyWriteException(path, company.folder),
          );
          if (new Set(normalized).size !== normalized.length)
            throw Error("Each allowed folder must be listed only once");
          return normalized;
        },
        catch: (cause) =>
          fail(cause instanceof Error ? cause.message : "Allowed folders couldn't be saved."),
      });
      yield* Effect.try({
        try: () => setCompanyWriteExceptions(dataRoot, company.id, exceptions),
        catch: () =>
          fail("Allowed folders couldn't be saved. Check the app data folder and retry."),
      });
      return { companyId: company.id, exceptions };
    },
  );
  return { providerSetup, checkClaudeApiKey, createTeam, companies, updateCompanyWriteFolders };
});
