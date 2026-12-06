// @effect-diagnostics nodeBuiltinImport:off
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeChildProcess from "node:child_process";
import * as Crypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { SkillInventory } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  issueLeadForBoard,
  ProjectBoardFailure,
  ProjectBoardService,
  type ProjectBoardScope,
} from "../../ProjectBoardService.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { ServerConfig } from "../../../config.ts";
import {
  modelNameFormat,
  parseModelName,
  skillFollowUps,
  skillMakers,
  skillModel,
} from "../../../skills/library.ts";
import { prepareSkillRun } from "../../../provider/skillRoleDelivery.ts";
import { effectivePoolPriority, isAccountRunnable } from "../../../provider/accountPool.ts";
import {
  AGENT_RUN_PREFIX,
  clearAgentRunSeat,
  folderHashes,
  markScriptRun,
  runFolderManifest,
  SCRIPT_STEP,
  setAgentRunHolds,
  setAgentRunSeat,
  setAgentRunWorkflow,
  runWorkflowOf,
  type RunHolds,
  WORKFLOW_BRIEF_FILE,
  WORKFLOW_RUN_ITEM,
  workflowRunBrief,
} from "../../agentRunSeats.ts";
import { projectAccounts } from "./agentLifecycle.ts";
import { chatMayStartAgent } from "../../../board/ConversationKind.ts";
import { catalogModel } from "./threadModel.ts";
import {
  answerAgentRun,
  doneAgentRun,
  endAgentRun,
  makeStagedRequest,
  restartStagedRun,
  stageLabel,
  recordAgentRun,
  setAgentRunBudget,
  waitAgentRun,
  type AgentRunChain,
  type AgentRunFollowUp,
  type StagedMaker,
  type StagedRun,
} from "../../../../../../turnless/modules/coordination/ephemeral-workers.mjs";
import {
  isConfiguredLead,
  linkWork,
  resolveWorkItem,
} from "../../../../../../turnless/modules/coordination/issues.mjs";
import {
  SKILL_FILE,
  skillForRun,
  skillNamed,
  skillWriteBack,
} from "../../../../../../turnless/modules/coordination/skills.mjs";
import { workflowBrief } from "../../../../../../turnless/modules/coordination/workflow-steps.mjs";
import { isRosterAdministrator } from "../../../../../../turnless/modules/coordination/roster.mjs";
import { skillRepo } from "./skills.ts";

/** A run that hasn't ended by then is stopped and its character told (unless it stays). */
export const AGENT_RUN_LIMIT_MS = 60 * 60_000;

/** A staying run has no deadline; this stands in the record's deadline column. */
export const AGENT_RUN_NO_DEADLINE = "never";

/** How a staying run works with its character and hands back, in place of its final message. */
export const STAYS_HAND_BACK = [
  "You stay with this work until it is done; your turns don't end the run.",
  "To wait on a Boat job or render you started with remote.run, call turnless agent.wait {job: \"<job id>\"} and end your turn; you come back when it ends.",
  "To ask the character who started you, call turnless agent.wait {question} and end your turn; you come back with the answer. You reach nobody else.",
  "Ending a turn without agent.wait or agent.done brings you back to carry on. A run that makes no progress, repeats itself or passes its token or turn budget (tokens include cached input) is stopped. Whoever started you, or the lead of your Board, can change or clear the budget while you run or wait.",
].join("\n");

type Request = {
  readonly command: "agent.run";
  readonly skill: string;
  readonly brief: string;
  readonly issue?: number | string;
  /** A versioned skill's version to hand; its current version when left out. */
  readonly version?: number;
  /** The stopped run whose recorded maker list should be resumed. */
  readonly resume?: string;
  /** "<provider>/<model id>"; else the skill header's model, else the character's own. */
  readonly model?: string;
  /** What the run may reach; each list only narrows its character's grant. */
  readonly holds?: RunHolds;
  /** Stays with its `issue` until it says it is done (agent.done), with no time limit. */
  readonly stay?: true;
  /** A staying run is stopped past these; tokens include cached input. Change it later with agent.budget. */
  readonly budget?: { readonly tokens?: number; readonly turns?: number };
};

type SkillCopy = SkillInventory["copies"][number];
type Model = {
  readonly provider: string;
  readonly model: string;
  readonly options: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
};

const sha256 = (bytes: Buffer | string) => Crypto.createHash("sha256").update(bytes).digest("hex");

/** The run's folder, made from copies of only the files it holds. */
const AGENT_RUN_FOLDERS = "agent-runs";

const inside = (root: string, file: string) => {
  const relative = NodePath.relative(root, file);
  return relative !== "" && !relative.startsWith("..") && !NodePath.isAbsolute(relative);
};

/**
 * Copies the held files into a fresh folder, keeping their paths relative to the
 * character's folder, and writes what each copy hashed to so the end of the run
 * can name the files it made or changed. No OS-level confinement.
 */
const makeRunFolder = (root: string, folder: string, files: ReadonlyArray<string>) => {
  const realRoot = files.length === 0 ? root : NodeFS.realpathSync(root);
  NodeFS.mkdirSync(folder, { recursive: true, mode: 0o700 });
  for (const entry of files) {
    const source = NodePath.resolve(root, entry);
    if (!inside(root, source)) throw new Error(`${entry} is outside ${root}.`);
    const target = NodePath.join(folder, NodePath.relative(root, source));
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.cpSync(source, target, {
      recursive: true,
      dereference: true,
      errorOnExist: false,
      filter: (candidate) => {
        if (!inside(realRoot, NodeFS.realpathSync(candidate)))
          throw new Error(`A link in ${entry} resolves outside the character's folder.`);
        return true;
      },
    });
  }
  return folderHashes(folder);
};

/**
 * Copies made here from the skills repo. A settings copy can carry the same source, version and commit
 * while its text was edited, so only these count as a saved version for a workflow's step check.
 */
const repoCopies = new WeakSet<SkillCopy>();

/** A versioned skill at one version, as the library copy a run is handed. */
const copyOf = (
  id: string,
  handed: { name: string; version: number; commit: string; files: ReadonlyArray<{ path: string; bytes: Buffer }> },
): SkillCopy | string => {
  const main = handed.files.find((file) => file.path === SKILL_FILE);
  if (!main) return `Skill ${handed.name} v${handed.version} has no ${SKILL_FILE}.`;
  const copy: SkillCopy = {
    id,
    name: handed.name,
    source: "skills repo",
    instructions: main.bytes.toString("utf8"),
    sha256: sha256(main.bytes),
    files: handed.files.map((file) => ({
      path: file.path,
      base64: file.bytes.toString("base64"),
      sha256: sha256(file.bytes),
    })),
    version: { skill: handed.name, number: handed.version, commit: handed.commit },
  };
  repoCopies.add(copy);
  return copy;
};

const parseModel = (named: string): Model | string => {
  const parsed = parseModelName(named);
  return parsed ? { ...parsed, options: [] } : `model must read ${modelNameFormat()}`;
};

const fail = (detail: string) => new ProjectBoardFailure({ code: "work_conflict", detail });

/**
 * agent.run {skill, brief, issue?, version?, model?, holds?}: one skill (a versioned
 * skill at one version, or a library copy), on the model named, else its SKILL.md
 * header's, else the character's own, on a hidden thread in the caller's project that acts as the caller. Its first
 * and only input is the skill and the brief. Returns the run ID at once; the
 * result reaches the caller as a message when the run ends (see EphemeralWorkers.ts).
 */
export const agentRun = Effect.fn("Turnless.agentRun")(function* (
  scope: ProjectBoardScope,
  input: Request,
) {
  // The one switch: a chat made after kinds landed can't start an agent.
  if (!chatMayStartAgent(scope.invokingThreadId)) return yield* fail("A chat can't start an agent.");
  return yield* startAgentRun(scope, input);
});

/** What only the server adds to a run it starts by itself in a making skill's chain. */
export interface ChainStart {
  /** The chain the run joins: a review, a making run sent back, or a release. */
  readonly chain?: AgentRunChain;
  /** "<provider>/<model id>" when neither `model` nor the skill's header names one. */
  readonly fallbackModel?: string;
  readonly hash?: string;
  readonly followUpFrom?: string;
}

const resolveRunSkill = Effect.fn("Turnless.resolveRunSkill")(function* (
  scope: ProjectBoardScope,
  input: { readonly skill: string; readonly version?: number },
  copies: readonly SkillCopy[],
) {
  const board = yield* ProjectBoardService;
  // The skill: a versioned skill at the version asked (else its current one), else
  // the library copy of that id or name.
  const repo = yield* skillRepo(scope).pipe(Effect.option);
  const versioned = Option.isSome(repo)
    ? yield* board.roster(
        scope,
        (store) => {
          const row = skillNamed(store, input.skill);
          if (!row) return undefined;
          return {
            id: row.copy_id ?? row.name,
            handed: skillForRun(
              store,
              { skill: row.name, ...(input.version === undefined ? {} : { version: input.version }) },
              repo.value,
            ),
          };
        },
        undefined,
        { readOnly: true },
      )
    : undefined;

  if (versioned) {
    const made = copyOf(versioned.id, versioned.handed);
    if (typeof made === "string") return yield* fail(made);
    return made;
  } else {
    const found = copies.find(
      (entry) => entry.id === input.skill || entry.name === input.skill,
    );
    if (!found) return yield* fail(`No skill "${input.skill}" in this environment; see skills.list.`);
    if (input.version !== undefined)
      return yield* fail(`Skill ${found.name} has no versions; leave out version.`);
    return found;
  }

});

const startFields = (request: Omit<AgentRunFollowUp, "from" | "owner" | "projectId">): ChainStart => ({
  ...(request.chain === undefined ? {} : { chain: request.chain }),
  ...(request.fallbackModel === undefined ? {} : { fallbackModel: request.fallbackModel }),
  ...(request.hash === undefined ? {} : { hash: request.hash }),
});

const stagedInput = (request: Omit<AgentRunFollowUp, "from" | "owner" | "projectId">): Request => ({
  command: "agent.run",
  skill: request.skill!,
  issue: request.issue!,
  brief: request.brief!,
  stay: true,
  ...(request.version === undefined ? {} : { version: request.version }),
  ...(request.model === undefined ? {} : { model: request.model }),
  ...(request.holds === undefined ? {} : { holds: request.holds }),
  ...(request.budget === undefined ? {} : { budget: request.budget }),
});

/** A script step's path: relative, inside the project folder, no spaces or commas. */
export const scriptPathOk = (path: string) =>
  path.length > 0 &&
  !NodePath.isAbsolute(path) &&
  !/[\s,]/.test(path) &&
  !path.split(/[\\/]/).includes("..");

/** The script the stage a start would run names, when it is a script step. */
const scriptStage = (start: ChainStart) => {
  const chain = start.chain;
  return chain?.role === "make" ? chain.staged?.makers[chain.staged.index]?.script : undefined;
};

type ScriptOutcome = { readonly code: number | null; readonly out: string; readonly err: string; readonly error?: string };

const runScript = (file: string, args: readonly string[], cwd: string) =>
  Effect.callback<ScriptOutcome>((resume) => {
    let out = "";
    let err = "";
    let settled = false;
    const settle = (outcome: ScriptOutcome) => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(outcome));
    };
    const child = NodeChildProcess.spawn(file, [...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
    child.on("error", (cause) => settle({ code: null, out, err, error: cause.message }));
    child.on("close", (code) => settle({ code, out, err }));
  });

/**
 * A script step: recorded as a staying run like any stage, but the server runs the
 * file in the project folder with the run folder and item number as arguments.
 * Exit 0 hands its output to the next step; any other exit stops the staged work.
 */
/**
 * A workflow's run carries the workflow's own ActAs access, and its script steps run its scripts, so only
 * the owner of its wf- skill (whoever applied the folder) or a roster administrator may start either.
 */
const workflowStartGate = Effect.fn("Turnless.workflowStartGate")(function* (
  scope: ProjectBoardScope,
  workflow: string | undefined,
  steps: ReadonlyArray<WorkflowStep> = [],
) {
  if (workflow === undefined) return undefined;
  const board = yield* ProjectBoardService;
  // When the workflow's skill was made: with its name, that is the workflow's ActAs seat.
  const gate = yield* board.roster(scope, (store, principal) => {
    const row = skillNamed(store, workflow) as { owner?: string; owner_seat?: string | null; created_at?: unknown } | null;
    if (
      row === null || typeof row.created_at !== "string" ||
      !(row.owner === principal.actor || row.owner_seat === scope.invokingThreadId || isRosterAdministrator(principal))
    )
      return { createdAt: undefined, refused: undefined };
    const refused = steps.find((step) => !stepMadeForWorkflow(store, principal, row, step));
    return { createdAt: row.created_at, refused: refused === undefined ? undefined : stepLabel(refused) };
  }, undefined, { readOnly: true }).pipe(Effect.mapError(runFailure));
  if (gate.createdAt === undefined)
    return yield* fail(`Only the owner of ${workflow} or an administrator can start its runs; they carry its access.`);
  if (gate.refused !== undefined)
    return yield* fail(
      `${workflow} can't run ${gate.refused}: a workflow's runs carry its access, so every skill it runs (the workflow itself, its steps, their reviews and releases) must be at a saved version made by the workflow's owner or an administrator. Have one of them make a new version of that skill.`,
    );
  return gate.createdAt;
});

/**
 * A skill a workflow's run is handed: the exact saved version (with its commit) a run resolved, or, when a
 * list starts, the current version of a review or release that will run later. No version means a library
 * copy whose maker is unknown, so it is refused.
 */
export type WorkflowStep =
  | { readonly name: string; readonly version: number | undefined; readonly commit?: string }
  | { readonly name: string; readonly current: true };

/** The version a run is handed; only a copy just read from the skills repo counts, never a settings copy. */
export const ranStep = (copy: SkillCopy): WorkflowStep => ({
  name: copy.name,
  version: repoCopies.has(copy) ? copy.version?.number : undefined,
  ...(copy.version?.commit === undefined ? {} : { commit: copy.version.commit }),
});

const stepLabel = (step: WorkflowStep) =>
  "current" in step || step.version === undefined ? `skill ${step.name}` : `skill ${step.name} version ${step.version}`;

/**
 * Whoever makes a skill version decides what a workflow's run is told, so the version run must be made by the
 * workflow's owner (as its actor or seat) or by a seat that is now a roster administrator.
 */
export const stepMadeForWorkflow = (
  store: Parameters<typeof skillNamed>[0],
  principal: { readonly rosterAdministrators?: ReadonlyArray<string> | ReadonlySet<string> | null },
  workflow: { readonly owner?: string; readonly owner_seat?: string | null },
  step: WorkflowStep,
): boolean => {
  let version: number | undefined;
  let commit: string | undefined;
  if ("current" in step) {
    const row = skillNamed(store, step.name) as { name?: unknown; version?: unknown } | null;
    if (row === null || typeof row.name !== "string" || typeof row.version !== "number") return false;
    version = row.version;
    step = { name: row.name, version };
  } else {
    version = step.version;
    commit = step.commit;
  }
  if (version === undefined) return false;
  const made = store.db
    .prepare("SELECT actor, commit_sha FROM turnless_skill_versions WHERE skill=? AND version=?")
    .get(step.name, version) as { actor?: unknown; commit_sha?: unknown } | undefined;
  // The content run must be that saved version, not a library copy that only carries its number.
  if (made === undefined || (commit !== undefined && made.commit_sha !== commit)) return false;
  const maker = made.actor;
  if (typeof maker !== "string" || !maker) return false;
  const admins = new Set(principal.rosterAdministrators ?? []);
  const owners = new Set([workflow.owner, workflow.owner_seat].filter((id): id is string => typeof id === "string" && id.length > 0));
  if (owners.has(maker) || admins.has(maker)) return true;
  const seats = store.db
    .prepare("SELECT native_thread_id FROM turnless_task_members WHERE actor=?")
    .all(maker) as ReadonlyArray<{ native_thread_id?: unknown }>;
  return seats.some((seat) => typeof seat.native_thread_id === "string" && (admins.has(seat.native_thread_id) || owners.has(seat.native_thread_id)));
};

const workflowScriptRefusal = (workflow: string) =>
  `${workflow} can't run script steps: a script is a file anyone who can change the project folder can edit, and a workflow's runs carry its access. Make the step a skill.`;

const startScriptStep = Effect.fn("Turnless.startScriptStep")(function* (
  scope: ProjectBoardScope,
  input: Request,
  start: ChainStart,
  restartFrom?: string,
) {
  const workflow = runWorkflowOf("", start.chain);
  if (workflow !== undefined) return yield* fail(workflowScriptRefusal(workflow));
  const base = start.chain!;
  const staged = base.staged!;
  const script = staged.makers[staged.index]!.script!;
  const query = yield* ProjectionSnapshotQuery;
  const project = Option.getOrUndefined(
    yield* query.getProjectShellById(scope.projectId).pipe(Effect.orElseSucceed(() => Option.none())),
  );
  const root = project?.workspaceRoot;
  if (!root) return yield* fail("This project has no folder, so its script steps can't run.");
  const file = NodePath.join(root, script);
  if (!NodeFS.existsSync(file)) return yield* fail(`Script ${script} is missing from the project folder.`);
  const runFolder = /^Run folder: (\S+)/m.exec(input.brief)?.[1] ?? "";
  if (runFolder)
    yield* Effect.try({
      try: () => NodeFS.mkdirSync(NodePath.resolve(root, runFolder), { recursive: true }),
      catch: () => fail(`The run folder ${runFolder} could not be made.`),
    });
  const chain: AgentRunChain = { ...base, staged: { ...staged, input: input.brief } };
  const runId = ThreadId.make(`${AGENT_RUN_PREFIX}${Crypto.randomUUID()}`);
  const now = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  const board = yield* ProjectBoardService;
  // Marked before it is recorded, so no sweep in between takes it for one a restart cut off.
  markScriptRun(runId, true);
  const item = yield* board
    .roster(scope, (store, principal) => {
      const item = resolveWorkItem(
        store,
        principal,
        { issue: input.issue },
        start.followUpFrom === undefined && restartFrom === undefined,
        start.followUpFrom,
      );
      recordAgentRun(store, {
        runId,
        projectId: scope.projectId,
        owner: scope.invokingThreadId,
        skillId: `${SCRIPT_STEP}${script}`,
        skillName: `script ${script}`,
        startedAt: now,
        deadlineAt: AGENT_RUN_NO_DEADLINE,
        issue: item?.issue ?? null,
        handed: input.brief,
        stays: true,
        chain,
        ...(restartFrom === undefined ? {} : { restartFrom }),
      });
      linkWork(store, principal, item, "run", runId);
      return item;
    })
    .pipe(
      Effect.mapError(runFailure),
      Effect.tapError(() => Effect.sync(() => markScriptRun(runId, false))),
    );
  const issue = item?.issue ?? input.issue ?? null;
  yield* runScript(file, [runFolder, issue === null ? "" : String(issue)], root).pipe(
    Effect.flatMap((outcome) =>
      board.roster(scope, (store) => {
        if (outcome.code === 0) {
          const output = outcome.out.trim() || "(no output)";
          doneAgentRun(store, runId, { output, guessed: [] });
          return endAgentRun(store, { runId, finished: true, text: output, result: output });
        }
        const tail = [outcome.out.trim(), outcome.err.trim()]
          .filter(Boolean)
          .join("\n")
          .split("\n")
          .slice(-20)
          .join("\n");
        const why = outcome.error
          ? `its script ${script} could not start: ${outcome.error}`
          : `its script ${script} exited with code ${String(outcome.code)}`;
        return endAgentRun(store, {
          runId,
          finished: false,
          text: tail ? `${why}. Its last lines:\n${tail}` : `${why}.`,
        });
      }),
    ),
    Effect.ensuring(Effect.sync(() => markScriptRun(runId, false))),
    Effect.ignoreCause({ log: true }),
    Effect.forkDetach,
  );
  // The same shape as an agent run's start; a script has no model, version or folder of its own.
  const none: { readonly version?: number; readonly commit?: string; readonly workdir?: string } = {};
  return {
    ...none,
    runId,
    skill: `script ${script}`,
    model: "script",
    stays: true,
    issue,
    role: chain.role,
    list: { skill: staged.skill, version: staged.version },
    stage: stageLabel(chain),
  };
});

const makeStagedPlan = Effect.fn("Turnless.makeStagedPlan")(function* (
  scope: ProjectBoardScope,
  input: Request,
  copy: SkillCopy,
  makers: readonly string[],
  copies: readonly SkillCopy[],
) {
  if (!copy.version) return yield* fail("A skill that lists makers needs a saved version.");
  const stages: StagedMaker[] = [];
  let number = 1;
  for (const name of makers) {
    if (name.startsWith(SCRIPT_STEP)) {
      const script = name.slice(SCRIPT_STEP.length);
      if (!scriptPathOk(script))
        return yield* fail(`Script step ${script} must be a path inside the project folder, like scripts/post.sh.`);
      stages.push({ skill: name, name: `script ${script}`, script, hash: "", number });
      number += 1;
      continue;
    }
    const maker = yield* resolveRunSkill(scope, { skill: name }, copies);
    if (skillMakers(maker.instructions) !== null)
      return yield* fail(`Maker ${maker.name} lists its own makers. List making skills directly.`);
    const follow = skillFollowUps(maker.instructions);
    if (typeof follow === "string") return yield* fail(follow);
    stages.push({
      skill: maker.version?.skill ?? maker.id,
      name: maker.name,
      ...(maker.version ? { version: maker.version.number } : {}),
      hash: maker.sha256,
      number,
      ...(follow.review === null ? {} : { review: follow.review }),
      ...(follow.release === null ? {} : { release: follow.release }),
    });
    number += follow.review === null ? 1 : 2;
  }
  return {
    id: Crypto.randomUUID(),
    skill: copy.version.skill,
    version: copy.version.number,
    makers: stages,
    total: number - 1,
    index: 0,
    instructions: input.brief,
    ...(input.holds === undefined ? {} : { holds: input.holds }),
    ...(input.budget === undefined ? {} : { budget: input.budget }),
    ...(input.model === undefined ? {} : { model: input.model }),
  } satisfies StagedRun;
});

/**
 * Starts a run as scope's character. agent.run comes here from a seat; the server
 * comes here directly to start a review, a making run sent back, or a release
 * (see startAgentRunFollowUps), so the run itself never starts another.
 */
export const startAgentRun = Effect.fn("Turnless.startAgentRun")(function* (
  scope: ProjectBoardScope,
  input: Request,
  start: ChainStart = {},
) {
  if (input.stay && input.issue === undefined)
    return yield* fail("A run that stays works on one item: pass issue.");
  const settings = yield* (yield* ServerSettingsService).getSettings.pipe(
    Effect.mapError(
      (cause) =>
        new ProjectBoardFailure({ code: "query_failed", detail: "Could not read the skills.", cause }),
    ),
  );
  const board = yield* ProjectBoardService;
  const copies = settings.skillInventory.copies;
  const restartFrom = input.resume;
  let copy: SkillCopy;
  if (restartFrom !== undefined) {
    if (input.issue === undefined || input.version !== undefined || input.model !== undefined ||
        input.holds !== undefined || input.budget !== undefined)
      return yield* fail("Resume with skill, issue, brief and resume only; the stopped run keeps its version and limits.");
    const resumed = yield* board.roster(scope, (store, principal) => {
      const item = resolveWorkItem(store, principal, { issue: input.issue });
      return restartStagedRun(store, {
        runId: restartFrom,
        owner: scope.invokingThreadId,
        projectId: scope.projectId,
        issue: item!.issue,
        skill: input.skill,
        brief: input.brief,
      });
    }).pipe(Effect.mapError(runFailure));
    input = stagedInput(resumed);
    start = startFields(resumed);
    if (scriptStage(start)) return yield* startScriptStep(scope, input, start, restartFrom);
    copy = yield* resolveRunSkill(scope, input, copies);
  } else {
    if (scriptStage(start)) return yield* startScriptStep(scope, input, start);
    copy = yield* resolveRunSkill(scope, input, copies);
    if (!start.chain) {
      const list = skillMakers(copy.instructions);
      if (typeof list === "string") return yield* fail(list);
      // Checked before its list is recorded on the item, so a refused start leaves nothing behind.
      const workflow = runWorkflowOf(copy.name, null);
      if (workflow !== undefined && !list)
        return yield* fail(`${workflow} lists no steps (makers), so it can't run. Apply the workflow with its steps.`);
      yield* workflowStartGate(scope, workflow, workflow === undefined ? [] : [ranStep(copy)]);
      // A workflow's run is handed its pinned brief; the starter's words only as marked input.
      const pinned = workflow === undefined || copy.version === undefined
        ? undefined
        : copy.files?.find((file) => file.path === WORKFLOW_BRIEF_FILE);
      if (pinned !== undefined && copy.version !== undefined)
        input = {
          ...input,
          brief: workflowRunBrief(Buffer.from(pinned.base64, "base64").toString("utf8"), input.brief, {
            day: DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)).slice(0, 10),
            skill: copy.version.skill,
            version: copy.version.number,
          }),
        };
      if (list) {
        if (input.issue === undefined)
          return yield* fail("A skill that lists makers needs an issue: pass issue.");
        const plan = yield* makeStagedPlan(scope, input, copy, list.makers, copies);
        // Every step's maker is checked before the list is recorded; reviews and releases as they start.
        if (workflow !== undefined && plan.makers.some((stage) => stage.script !== undefined))
          return yield* fail(workflowScriptRefusal(workflow));
        if (workflow !== undefined)
          yield* workflowStartGate(scope, workflow, plan.makers.flatMap((stage): WorkflowStep[] => stage.script !== undefined ? [] : [
            { name: stage.name, version: stage.version },
            ...(stage.review === undefined ? [] : [{ name: stage.review, current: true as const }]),
            ...(stage.release === undefined ? [] : [{ name: stage.release, current: true as const }]),
          ]));
        const staged = pinned === undefined ? plan : { ...plan, pinned: true };
        const first = yield* board.roster(scope, (store, principal) => {
          const item = resolveWorkItem(store, principal, { issue: input.issue });
          return makeStagedRequest(store, item!.issue, pinned !== undefined
            ? { ...staged, instructions: staged.instructions.replaceAll(WORKFLOW_RUN_ITEM, String(item!.issue)) }
            : staged);
        }).pipe(Effect.mapError(runFailure));
        input = stagedInput(first);
        start = startFields(first);
        if (scriptStage(start)) return yield* startScriptStep(scope, input, start);
        copy = yield* resolveRunSkill(scope, input, copies);
      }
    }
  }
  if (start.hash !== undefined && start.hash !== copy.sha256)
    return yield* fail(`Maker ${copy.name} changed since this staged work started. Start the list afresh.`);
  const staged = start.chain?.staged;
  const stays = input.stay === true;
  if (!stays && input.budget !== undefined)
    return yield* fail("budget is for a run that stays with its work: pass stay: true.");

  // A making skill names its review (and release): its staying run joins that chain.
  // A review or release run joins the chain it is started in.
  let chain: AgentRunChain | null = start.chain ?? null;
  if (stays && (chain === null || chain.role === "make")) {
    const follow = skillFollowUps(copy.instructions);
    if (typeof follow === "string") return yield* fail(follow);
    chain =
      follow.review === null && !staged
        ? null
        : {
            role: "make",
            round: chain?.role === "make" ? chain.round : 0,
            ...(follow.review === null ? {} : { review: follow.review }),
            ...(follow.reviewModel === null ? {} : { reviewModel: follow.reviewModel }),
            ...(follow.release === null ? {} : { release: follow.release }),
            brief: chain?.role === "make" ? chain.brief : input.brief,
            ...(input.model === undefined ? {} : { model: input.model }),
            ...(chain?.role === "make" && chain.prior !== undefined ? { prior: chain.prior } : {}),
          };
  }

  if (chain && staged) chain = { ...chain, staged: { ...staged, input: input.brief } };

  // The model: the one named, else the skill header's, else the chain's fallback
  // (a review's maker's model), else the character's own.
  const character = scope.threads.find((thread) => thread.id === scope.invokingThreadId);
  const allAccounts = yield* projectAccounts(scope.projectId);
  let model: Model;
  if (input.model !== undefined) {
    const named = parseModel(input.model);
    if (typeof named === "string") return yield* fail(named);
    model = named;
  } else {
    const header = skillModel(copy.instructions);
    if (typeof header === "string") return yield* fail(header);
    if (header !== null) model = header;
    else if (start.fallbackModel !== undefined) {
      const fallback = parseModel(start.fallbackModel);
      if (typeof fallback === "string") return yield* fail(fallback);
      model = fallback;
    } else {
      const own = character?.modelSelection;
      const driver = own
        ? allAccounts.find((provider) => provider.instanceId === own.instanceId)?.driver
        : undefined;
      if (!own || !driver)
        return yield* fail(
          `Skill ${copy.name} names no model and your own model's account isn't in this project; pass model: ${modelNameFormat()}`,
        );
      model = { provider: driver, model: own.model, options: own.options ?? [] };
    }
  }

  // The account: the project's runnable, signed-in accounts for that provider (the
  // same runnable rule admission uses), in pool order, the first whose catalog has
  // the model and options. No character's own model or account changes.
  const query = yield* ProjectionSnapshotQuery;
  const project = Option.getOrUndefined(
    yield* query.getProjectShellById(scope.projectId).pipe(Effect.orElseSucceed(() => Option.none())),
  );
  const accounts = allAccounts
    .map((provider, order) => ({ provider, order }))
    .filter(
      ({ provider }) =>
        provider.driver === model.provider &&
        isAccountRunnable(provider) &&
        provider.auth.status === "authenticated",
    )
    .toSorted(
      (a, b) =>
        (effectivePoolPriority(b.provider, project?.workspaceRoot) ?? 0) -
          (effectivePoolPriority(a.provider, project?.workspaceRoot) ?? 0) || a.order - b.order,
    );
  const chosen = accounts.find(
    ({ provider }) =>
      typeof catalogModel(provider, model.model, model.options, "agent.catalog") !== "string",
  )?.provider;
  if (!chosen)
    return yield* fail(
      `No enabled, signed-in ${model.provider} account in this project serves ${model.model}${model.options.length ? " with those options" : ""}.`,
    );

  const workflow = runWorkflowOf(copy.name, chain);
  // A workflow runs as its steps. Run on its own, a wf- skill with no makers would be a run of the
  // workflow that names no work, still carrying the workflow's access.
  if (workflow !== undefined && copy.name === workflow)
    return yield* fail(`${workflow} lists no steps (makers), so it can't run. Apply the workflow with its steps.`);
  const workflowCreatedAt = yield* workflowStartGate(scope, workflow, workflow === undefined ? [] : [ranStep(copy)]);

  const runId = ThreadId.make(`${AGENT_RUN_PREFIX}${Crypto.randomUUID()}`);
  const config = yield* ServerConfig;
  // With files, the run starts in a fresh folder holding copies of only those.
  const holds = staged && chain?.role === "review" && input.holds?.files !== undefined
    ? { ...input.holds, files: [] }
    : input.holds;
  let workdir: string | null = null;
  if (holds?.files !== undefined) {
    const root = character?.worktreePath ?? project?.workspaceRoot;
    if (!root) return yield* fail("Your folder is unknown, so the held files can't be copied.");
    const folder = NodePath.join(config.stateDir, AGENT_RUN_FOLDERS, runId);
    const files = holds.files;
    const hashes = yield* Effect.try({
      try: () => makeRunFolder(root, folder, files),
      catch: (cause) => fail(`The held files could not be copied: ${cause instanceof Error ? cause.message : String(cause)}`),
    });
    yield* Effect.try({
      // @effect-diagnostics-next-line preferSchemaOverJson:off - a plain path-to-hash map for the sweep.
      try: () => NodeFS.writeFileSync(runFolderManifest(folder), JSON.stringify(hashes)),
      catch: () => fail("The run folder could not be recorded."),
    });
    workdir = folder;
  }
  const brief =
    workdir === null || (staged && chain?.role === "review")
      ? input.brief
      : `${input.brief}\n\nYou start in ${workdir}, holding copies of only: ${holds!.files!.join(", ")}.`;
  const renderBrief = yield* prepareSkillRun({
    copy,
    attachmentsDir: config.attachmentsDir,
    writeBack: skillWriteBack(copy.name, copy.version !== undefined, stays, chain?.role === "review"),
    ...(stays ? { handBack: staged
      ? `${STAYS_HAND_BACK}\nIf a required step is refused, call turnless agent.done {refused: "<the refusal in its own words>"} and end the turn.`
      : STAYS_HAND_BACK } : {}),
  }).pipe(Effect.mapError((cause) => fail(cause.message)));

  const nowMs = yield* Clock.currentTimeMillis;
  const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
  const now = iso(nowMs);
  // The run joins an item: the `issue` named, else the item of the task the
  // character is working this turn.
  const nativeTurnId =
    character?.session?.activeTurnId ??
    (character?.latestTurn?.state === "running" ? character.latestTurn.turnId : null);
  const { item, text } = yield* board.roster(scope, (store, principal) => {
    const item = resolveWorkItem(
      store,
      { ...principal, nativeTurnId },
      { issue: input.issue },
      start.followUpFrom === undefined && restartFrom === undefined,
      start.followUpFrom,
    );
    const step = item ? workflowBrief(store.db, item.issue) : "";
    const text = renderBrief(step ? `${step}\n\n${brief}` : brief);
    recordAgentRun(store, {
      runId,
      projectId: scope.projectId,
      owner: scope.invokingThreadId,
      skillId: copy.id,
      skillName: copy.name,
      startedAt: now,
      deadlineAt: stays ? AGENT_RUN_NO_DEADLINE : iso(nowMs + AGENT_RUN_LIMIT_MS),
      skillVersion: copy.version?.number ?? null,
      skillCommit: copy.version?.commit ?? null,
      model: `${model.provider}/${model.model}`,
      issue: item?.issue ?? null,
      handed: text,
      holds: holds ?? null,
      workdir,
      stays,
      budget: input.budget ?? null,
      chain,
      ...(restartFrom === undefined ? {} : { restartFrom }),
    });
    linkWork(store, principal, item, "run", runId);
    return { item, text };
  });
  setAgentRunWorkflow(runId, workflow, workflowCreatedAt);
  setAgentRunSeat(runId, scope.invokingThreadId);
  setAgentRunHolds(runId, holds);

  const engine = yield* OrchestrationEngineService;
  const started = yield* Effect.exit(
    Effect.gen(function* () {
      yield* engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`agent-run:create:${runId}`),
        threadId: runId,
        projectId: scope.projectId,
        title: `Agent run: ${copy.name}`,
        kind: "agent",
        modelSelection: {
          instanceId: ProviderInstanceId.make(chosen.instanceId),
          model: model.model,
          ...(model.options.length ? { options: model.options } : {}),
        },
        runtimeMode: character?.runtimeMode ?? "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        branch: null,
        worktreePath: workdir,
        createdAt: now,
      });
      yield* engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(`agent-run:start:${runId}`),
        threadId: runId,
        expectedProjectId: scope.projectId,
        message: {
          messageId: MessageId.make(`agent-run:brief:${runId}`),
          role: "user",
          text,
          attachments: [],
        },
        runtimeMode: character?.runtimeMode ?? "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: now,
      });
    }),
  );
  if (Exit.isFailure(started)) {
    // The caller hears it here, not again as a message.
    clearAgentRunSeat(runId);
    yield* board.roster(scope, (store) =>
      endAgentRun(store, { runId, finished: false, text: "it could not start.", silent: true }),
    );
    yield* engine
      .dispatch({ type: "thread.archive", commandId: CommandId.make(`agent-run:archive:${runId}`), threadId: runId })
      .pipe(Effect.ignore);
    return yield* fail(`Agent run ${copy.name} could not start; nothing is running.`);
  }
  return {
    runId,
    skill: copy.name,
    model: `${model.provider}/${model.model}`,
    ...(copy.version ? { version: copy.version.number, commit: copy.version.commit } : {}),
    ...(workdir === null ? {} : { workdir }),
    ...(stays ? { stays: true, issue: item?.issue ?? null } : {}),
    ...(chain ? { role: chain.role } : {}),
    ...(staged ? { list: { skill: staged.skill, version: staged.version }, stage: stageLabel(chain) } : {}),
  };
});

const isBoardFailure = Schema.is(ProjectBoardFailure);
const runFailure = (cause: unknown) =>
  isBoardFailure(cause)
    ? cause
    : fail(cause instanceof Error ? cause.message : String(cause));

/** The staying run a call comes from; a seat's own call is refused. */
const callingRun = (scope: ProjectBoardScope, command: string) =>
  scope.agentRunThreadId === undefined
    ? Effect.fail(
        new ProjectBoardFailure({
          code: "permission_denied",
          detail: `${command} is for an agent run that stays with its work.`,
        }),
      )
    : Effect.succeed(scope.agentRunThreadId);

/** agent.wait {job} | {question}: a staying run waits on a Boat job or its character's answer. */
export const agentWait = Effect.fn("Turnless.agentWait")(function* (
  scope: ProjectBoardScope,
  input: { readonly job?: string; readonly question?: string },
) {
  const runId = yield* callingRun(scope, "agent.wait");
  const board = yield* ProjectBoardService;
  const at = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  return yield* board
    .roster(scope, (store) =>
      waitAgentRun(
        store,
        runId,
        input.job !== undefined ? { job: input.job } : { question: input.question ?? "" },
        at,
      ),
    )
    .pipe(Effect.mapError(runFailure));
});

/**
 * agent.done {output, evidence?, guessed, made?}: a staying run's hand-back; it ends
 * with its turn. A review run ends with agent.done {verdict, reasons?, evidence, output?}.
 */
export const agentDone = Effect.fn("Turnless.agentDone")(function* (
  scope: ProjectBoardScope,
  input: {
    readonly output?: string;
    readonly refused?: string;
    readonly evidence?: ReadonlyArray<string>;
    readonly guessed?: ReadonlyArray<string>;
    readonly made?: ReadonlyArray<string>;
    readonly verdict?: "passed" | "back";
    readonly reasons?: ReadonlyArray<string>;
  },
) {
  const runId = yield* callingRun(scope, "agent.done");
  const board = yield* ProjectBoardService;
  const at = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  return yield* board
    .roster(scope, (store) =>
      doneAgentRun(
        store,
        runId,
        {
          ...(input.output === undefined ? {} : { output: input.output }),
          ...(input.refused === undefined ? {} : { refused: input.refused }),
          ...(input.guessed === undefined ? {} : { guessed: input.guessed }),
          ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
          ...(input.made === undefined ? {} : { made: input.made }),
          ...(input.verdict === undefined ? {} : { verdict: input.verdict }),
          ...(input.reasons === undefined ? {} : { reasons: input.reasons }),
        },
        at,
      ),
    )
    .pipe(Effect.mapError(runFailure));
});

/** agent.answer {run, answer}: the character answers its staying run's question. */
export const agentAnswer = Effect.fn("Turnless.agentAnswer")(function* (
  scope: ProjectBoardScope,
  input: { readonly run: string; readonly answer: string },
) {
  const board = yield* ProjectBoardService;
  const at = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  return yield* board
    .roster(scope, (store) =>
      answerAgentRun(store, {
        runId: input.run,
        owner: scope.invokingThreadId,
        answer: input.answer,
        at,
      }),
    )
    .pipe(Effect.mapError(runFailure));
});

/**
 * agent.budget {run, tokens?, turns?, clear?}: the seat that started a staying run, or
 * the issue lead of the run's own Board, sets or clears its token and turn limits while
 * it runs or waits. The lead comes from issueLeadForBoard keyed by the run's project
 * (a boards entry for that project, then the company's default lead), never from the caller's own project. Attached projects on the same database
 * are not consulted, so another project's lead never becomes this run's lead. An
 * unreadable issues config means no lead, so only the starter can change it. Returns the run, its new budget and
 * what it has used.
 */
export const agentBudget = Effect.fn("Turnless.agentBudget")(function* (
  scope: ProjectBoardScope,
  input: {
    readonly run: string;
    readonly tokens?: number;
    readonly turns?: number;
    readonly clear?: boolean;
  },
) {
  const board = yield* ProjectBoardService;
  const at = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  return yield* board
    .roster(
      scope,
      (store, principal) =>
        setAgentRunBudget(store, {
          runId: input.run,
          caller: scope.invokingThreadId,
          actor: principal.actor,
          isLeadOfRunProject: (projectId) => {
            const config = principal.issuesConfig;
            if (config === "unreadable") return false;
            const { lead } = issueLeadForBoard(config, projectId, []);
            return isConfiguredLead(principal, lead);
          },
          ...(input.tokens === undefined ? {} : { tokens: input.tokens }),
          ...(input.turns === undefined ? {} : { turns: input.turns }),
          ...(input.clear === undefined ? {} : { clear: input.clear }),
          at,
        }),
      undefined,
      { issuesConfig: true },
    )
    .pipe(Effect.mapError(runFailure));
});
