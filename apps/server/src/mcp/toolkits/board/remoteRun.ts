// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDateInEffect:off - review records carry wall-clock times.
import * as NodePath from "node:path";
import * as NodeFS from "node:fs";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Fiber from "effect/Fiber";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Data from "effect/Data";

import {
  processRemoteRunner,
  logTail,
  readSavedJob,
  settleReviewingJob,
  type RemoteJob,
  type RemoteSize,
} from "../../../coordination/RemoteRun.ts";
import { boardWorkspaces } from "../../../coordination/WriteBoundaries.ts";
import { workspacePath } from "../../../coordination/workspaceDir.ts";
import { boatAvailability, type BoatAvailability } from "../../../coordination/BoatAvailability.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  ProjectBoardFailure,
  ProjectBoardService,
  type ProjectBoardScope,
} from "../../ProjectBoardService.ts";

import { resourceAccess } from "./resourceAccess.ts";
import { liveMacOnlySiteHosts } from "../../../coordination/BoatMacSiteBlock.ts";
import { uploadDirectoryAdmission } from "../../../coordination/remoteUploadDirectory.ts";
import { acquireRemoteAdmission } from "../../../coordination/RemoteAdmission.ts";
import {
  CALLED_DIR,
  REVIEW_CHECKS_FILE,
  REVIEW_MODULES_FILE,
  REVIEW_MODEL,
  addMistakes,
  baseCiConfig,
  ciConfig,
  mistakesPath,
  npmTokenPaths,
  packFailureLines,
  listedMistakes,
  findingProvenance,
  readMistakeEntries,
  readReview,
  reviewPending,
  reviewChecksScript,
  reviewChangeId,
  reviewDiff,
  reviewPrompt,
  reviewRepoName,
  reviewSummary,
  prepareReviewFolder,
  readCapped,
  runsTreeCheck,
  vendorPrivatePackages,
  VENDOR_DIR,
  withWorkflowChecks,
  writeBasePatch,
  writeCalledWorkflows,
  writeReview,
  type ReviewRecord,
} from "../../../coordination/ReviewRun.ts";
import { TextGeneration, accountRefusal } from "../../../textGeneration/TextGeneration.ts";
import { calledWorkflows, reviewServices } from "../../../coordination/ReviewServices.ts";
import { turnlessBug } from "../../../agentDesktop/agentDesktop.ts";
import {
  botMayWantModules,
  botPending,
  botSummary,
  prepareBotReview,
  readBot,
  unpackBotModules,
  writeBot,
  type BotRecord,
} from "../../../coordination/ReviewBot.ts";
import { readSeatVault } from "../../../agentBrowser/seatVault.ts";
import { runHolds, withRunHolds } from "../../agentRunSeats.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import {
  capacityProbeBackoffMs,
  outOfQuotaResetAt,
  projectPool,
  selectPooledModel,
} from "../../../provider/accountPool.ts";
import { isProjectProviderInstanceAllowed } from "../../../orchestration/ProjectProviderPolicy.ts";
import { ThreadId, type ModelSelection } from "@t3tools/contracts";
import { readRoster } from "../../../../../../turnless/modules/coordination/roster.mjs";

/** A bot set-up that threw: the thrown value, class and all, for botFailure to name. */
export class BotSetupError extends Data.TaggedError("BotSetupError")<{ readonly cause: unknown }> {}

/**
 * Why the bot's run failed, as its record says it. A defect or a JS error class (a TypeError in
 * the set-up) is a Turnless bug: logged, and named by its class and top frame.
 */
export const botFailure = (cause: Cause.Cause<unknown>): Effect.Effect<string> => {
  if (Cause.hasInterruptsOnly(cause)) return Effect.succeed("cancelled before it finished");
  const squashed = Cause.squash(cause);
  const error = squashed instanceof BotSetupError ? squashed.cause : squashed;
  if (
    Cause.hasDies(cause) ||
    error instanceof TypeError ||
    error instanceof ReferenceError ||
    error instanceof RangeError ||
    error instanceof SyntaxError
  ) {
    const bug = turnlessBug(error);
    return Effect.logError("review bot bug", { ...bug, cause: Cause.pretty(cause) }).pipe(
      Effect.as(`Turnless bug: ${bug.name} ${bug.frame}; report it to your administrator`),
    );
  }
  return Effect.succeed(error instanceof Error ? error.message : String(error));
};

type Request =
  | {
      readonly command: "remote.run";
      readonly product: string;
      readonly dir: string;
      readonly run: string;
      readonly get?: ReadonlyArray<string>;
      readonly include?: ReadonlyArray<string>;
      readonly size?: RemoteSize;
      readonly timeoutMinutes?: number;
    }
  | {
      readonly command: "review.run";
      readonly dir: string;
      readonly base?: string;
      readonly plan?: string;
      readonly product?: string;
      readonly pr?: { readonly title: string; readonly body: string };
    }
  | {
      readonly command: "remote.get";
      readonly jobId: string;
      readonly metadataOnly?: boolean;
      readonly waitSeconds?: number;
    }
  | { readonly command: "remote.cancel"; readonly jobId: string }
  | { readonly command: "remote.reconcile"; readonly jobId: string };

const fail = (code: ProjectBoardFailure["code"], detail: string, cause?: unknown) =>
  new ProjectBoardFailure({ code, detail, ...(cause === undefined ? {} : { cause }) });

const inside = (path: string, root: string) =>
  path === root || path.startsWith(root.endsWith(NodePath.sep) ? root : root + NodePath.sep);

const runnerFor = (dataRoot: string, boat: BoatAvailability) =>
  processRemoteRunner(dataRoot, boardWorkspaces(dataRoot), {
    ...(boat.binary ? { boat: boat.binary } : {}),
    ...(boat.home ? { environment: { ...process.env, HOME: boat.home } } : {}),
  });

export type RemoteWorkspaceAdmission =
  | { readonly allowed: true; readonly workspace: string; readonly folder: string }
  | { readonly allowed: false; readonly detail: string };

/** Canonical source policy followed by the project/company workspace grant. */
export const remoteWorkspaceAdmission = (
  dataRoot: string,
  projectRoot: string,
  dir: string,
  home?: string,
): RemoteWorkspaceAdmission => {
  const directory = uploadDirectoryAdmission(dir, dataRoot, home);
  if (!directory.allowed) return directory;
  if (!NodePath.isAbsolute(projectRoot))
    return { allowed: false, detail: "The project's workspace root must be an absolute path." };
  try {
    for (const root of [...boardWorkspaces(dataRoot), projectRoot]) {
      const canonical = NodeFS.realpathSync(root);
      if (inside(directory.folder, canonical))
        return { allowed: true, workspace: canonical, folder: directory.folder };
    }
  } catch {
    return {
      allowed: false,
      detail: "The project's company workspace roots could not be verified.",
    };
  }
  return {
    allowed: false,
    detail:
      "The upload directory is outside the project's and company workspace roots; symlinks cannot extend this grant.",
  };
};

/** Compatibility for callers that only need the admitted root. */
export const remoteWorkspace = (
  dataRoot: string,
  projectRoot: string,
  dir: string,
  home?: string,
): string | undefined => {
  const result = remoteWorkspaceAdmission(dataRoot, projectRoot, dir, home);
  return result.allowed ? result.workspace : undefined;
};

export const remoteJobView = (saved: RemoteJob) => {
  // A review.run job is done only once its Claude review and its review bot are: until then it
  // reads as running, with no exit code or prSummary, so a caller waiting on the state alone
  // never takes a summary without the bot.
  const waitingFor = [
    ...(reviewPending(saved.outputDir) ? ["the Claude review"] : []),
    ...(botPending(saved.outputDir) ? ["the review bot"] : []),
  ];
  const ended = saved.state === "done" || saved.state === "failed";
  const { exitCode: _held, ...unended } = saved;
  const job: RemoteJob = ended && waitingFor.length > 0 ? { ...unended, state: "running" } : saved;
  const review = readReview(saved.outputDir);
  const bot = review ? readBot(saved.outputDir) : undefined;
  const start = Date.parse(saved.createdAt);
  const checksStarted = saved.startedAt ? Date.parse(saved.startedAt) : NaN;
  const ends = [review?.finishedAt, bot?.finishedAt].flatMap((value) => {
    const at = value ? Date.parse(value) : NaN;
    return Number.isFinite(at) ? [at] : [];
  });
  if (Number.isFinite(checksStarted) && saved.seconds !== undefined && Number.isFinite(saved.seconds))
    ends.push(checksStarted + saved.seconds * 1000);
  // @effect-diagnostics-next-line globalDate:off - the view reports elapsed wall time for a still-running job.
  if (review && (!ended || waitingFor.length > 0)) ends.push(Date.now());
  const seconds = review && Number.isFinite(start) && ends.length > 0
    ? Math.max(saved.seconds ?? 0, ...ends.map((end) => Math.max(0, Math.ceil((end - start) / 1000))))
    : job.seconds;
  // A review that went stale without ending would otherwise leave job.json "reviewing".
  if (ended && waitingFor.length === 0) settleReviewingJob(saved.outputDir);
  return {
    jobId: job.id,
    product: job.product,
    requestedBy: job.requestedBy,
    createdAt: job.createdAt,
    ...(job.startedAt ? { startedAt: job.startedAt } : {}),
    state: job.state,
    ...(job.cleanupPending ? { cleanupPending: true } : {}),
    ...(job.state === "starting" && job.step ? { step: job.step } : {}),
    ...(job !== saved
      ? {
          step: `The checks ${saved.state === "done" ? "finished" : "failed"}${saved.exitCode === undefined ? "" : ` (exit ${saved.exitCode})`}; waiting for ${waitingFor.join(" and ")}${review?.waiting ? `. ${review.waiting.line}` : ""}`,
        }
      : {}),
    ...(job.exitCode === undefined ? {} : { exitCode: job.exitCode }),
    ...(seconds === undefined ? {} : { seconds }),
    ...(job.error ? { error: job.error } : {}),
    ...(job.uncertainOperation ? { uncertainOperation: job.uncertainOperation } : {}),
    ...(job.resumeEvidence ? { resumeEvidence: job.resumeEvidence } : {}),
    ...(job.stopEvidence ? { stopEvidence: job.stopEvidence } : {}),
    ...(job.reconcileStopEvidence ? { reconcileStopEvidence: job.reconcileStopEvidence } : {}),
    ...(job.priorStopEvidence ? { priorStopEvidence: job.priorStopEvidence } : {}),
    outputDir: job.outputDir,
    ...(ended ? { logTail: logTail(saved) } : job.liveTail ? { logTail: job.liveTail } : {}),
    ...(job.launch ? { launch: job.launch } : {}),
    ...(job.cleanup ? { cleanup: job.cleanup } : {}),
    ...reviewView(job),
  };
};

/** Metadata-only review view. Never copy text, arbitrary IDs, paths or errors from a record. */
export const remoteReviewMetadata = (job: RemoteJob) => {
  const review = readReview(job.outputDir);
  const findingCount = Array.isArray(review?.findings) ? review.findings.length : null;
  const repeatedCount = Array.isArray(review?.repeatedMistakes) ? review.repeatedMistakes.length : null;
  const raw = Array.isArray(review?.findingProvenance) ? review.findingProvenance.slice(0, 1000) : [];
  const provenance = Array.from({length:Math.min(findingCount ?? 0, 1000)}, (_, finding) => {
    const matches = raw.filter(item => item && item.finding === finding);
    if (matches.length !== 1) return {finding, relation:"unknown"};
    const item = matches[0]!;
    if (!["cited_older", "cited_same_change", "unknown"].includes(item.relation)) return {finding, relation:"unknown"};
    const validOrigin = item.relation !== "unknown" && typeof item.lessonId === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(item.lessonId);
    return {finding, relation:validOrigin ? item.relation : "unknown", ...(validOrigin ? {lessonId:item.lessonId} : {})};
  });
  const reviewState = review?.state === "running" && !reviewPending(job.outputDir) ? "failed" : review?.state;
  const state = (job.state === "done" || job.state === "failed") && (reviewPending(job.outputDir) || botPending(job.outputDir)) ? "running" : job.state;
  return {jobId:/^[A-Za-z0-9-]{1,64}$/.test(job.id) ? job.id : null, state:["queued", "starting", "running", "done", "failed"].includes(state) ? state : null, ...(job.cleanupPending ? { cleanupPending: true } : {}), reviewState:reviewState && ["running", "done", "failed"].includes(reviewState) ? reviewState : null, findingCount, repeatedCount, provenance, ...((findingCount ?? 0) > 1000 ? {provenanceTruncated:true} : {})};
};

/** A review.run job also shows its review and a PR summary built from both halves. */
const reviewView = (job: RemoteJob) => {
  const saved = readReview(job.outputDir);
  if (!saved) return {};
  // A review whose server died mid-run never finishes; say so once its wake has been released.
  const internal: ReviewRecord =
    saved.state === "running" && !reviewPending(job.outputDir)
      ? {
          ...saved,
          state: "failed",
          error: "The review stopped without a result (Turnless restarted?).",
        }
      : saved;
  // Old records may contain an origin run belonging to a different seat. Expose
  // only bounded opaque citation IDs, even in the full review view.
  const review: ReviewRecord = {...internal, ...(internal.findingProvenance ? {findingProvenance:remoteReviewMetadata(job).provenance as NonNullable<ReviewRecord["findingProvenance"]>} : {})};
  let checks: string | undefined;
  try {
    checks = NodeFS.readFileSync(
      NodePath.join(job.outputDir, "outputs", REVIEW_CHECKS_FILE),
      "utf8",
    );
  } catch {
    checks = undefined;
  }
  const savedBot = readBot(job.outputDir);
  const bot: BotRecord | undefined =
    savedBot?.state === "running" && !botPending(job.outputDir)
      ? {
          ...savedBot,
          state: "failed",
          error: "The bot review stopped without a result (Turnless restarted?).",
        }
      : savedBot;
  return {
    review,
    ...(bot && bot.state !== "skipped" ? { bot } : {}),
    ...(job.state === "done" || job.state === "failed"
      ? { prSummary: reviewSummary({ jobId: job.id, review, checks, bot: botSummary(bot) }) }
      : {}),
  };
};

/**
 * remote.run / remote.get: run a heavy job (build, test, render) on a boat.dev Linux
 * machine instead of the user's Mac. Turnless runs the boat CLI outside the seat's sandbox.
 */
const remoteRunInner = Effect.fn("Turnless.remoteRun.inner")(function* (
  scope: ProjectBoardScope,
  input: Request,
  startAdmission: <A>(work: () => A) => A,
) {
  const dataRoot = process.env.TURNLESS_EXPERIMENT_ROOT;
  if (!dataRoot) return yield* fail("board_unavailable", "No Turnless data root is configured.");
  const boat = yield* Effect.promise(boatAvailability);
  if ((input.command === "remote.run" || input.command === "review.run") && !boat.available)
    return yield* fail("board_unavailable", boat.reason);
  if (
    (input.command === "remote.get" || input.command === "remote.cancel" || input.command === "remote.reconcile") &&
    !/^[A-Za-z0-9-]{1,64}$/.test(input.jobId)
  )
    return yield* fail("source_unavailable", "Use the jobId returned by remote.run.");
  const remote = runnerFor(dataRoot, boat);
  if (input.command === "remote.get" || input.command === "remote.cancel" || input.command === "remote.reconcile") {
    const checkAccess = (requestedBy: string) =>
      scope.agentRunThreadId !== undefined && input.command !== "remote.get" &&
      requestedBy !== scope.invokingThreadId
        ? Effect.fail(fail("permission_denied", "An agent run can only manage its own character's Boat jobs."))
        : resourceAccess(scope, requestedBy, "remote-job");
    const job = remote.get(input.jobId);
    if (job) {
      yield* checkAccess(job.requestedBy);
      if (input.command === "remote.get" && input.metadataOnly) return remoteReviewMetadata(job);
      if (input.command === "remote.reconcile") return yield* Effect.tryPromise({
        try: () => remote.reconcileResume(job),
        catch: (cause) => fail("work_conflict", cause instanceof Error ? cause.message : String(cause), cause),
      });
      return remoteJobView(
        input.command === "remote.cancel"
          ? (remote.cancel(input.jobId, scope.invokingThreadId) ?? job)
          : job,
      );
    }
    // After a Turnless restart the record is still on disk; the job itself was lost.
    const query = yield* ProjectionSnapshotQuery;
    const snapshot = yield* query
      .getShellSnapshot()
      .pipe(
        Effect.mapError((cause) =>
          fail("query_failed", "Could not read your projects. Try again.", cause),
        ),
      );
    for (const root of new Set([
      ...boardWorkspaces(dataRoot),
      ...snapshot.projects.map((project) => project.workspaceRoot),
    ])) {
      const file = workspacePath(root, "work", "remote", input.jobId, "job.json");
      const saved = readSavedJob(file);
      if (!saved) continue;
      yield* checkAccess(saved.requestedBy);
      if (input.command === "remote.get" && input.metadataOnly) return remoteReviewMetadata(saved);
      if (input.command === "remote.reconcile") return yield* Effect.tryPromise({
        try: () => remote.reconcileResume(saved),
        catch: (cause) => fail("work_conflict", cause instanceof Error ? cause.message : String(cause), cause),
      });
      // Cancel stops a lost job's machine, which nothing else would stop after the restart.
      if (input.command === "remote.cancel") {
        const retry =
          saved.stopEvidence?.settlement === "uncertain" &&
          saved.error?.startsWith("Turnless restarted");
        if ((saved.state === "done" || saved.state === "failed") && !retry)
          return remoteJobView(saved);
        const runner = remote;
        return remoteJobView(
          yield* Effect.promise(() => runner.stopLost(saved, scope.invokingThreadId)),
        );
      }
      if (saved.state === "done" || saved.state === "failed") return remoteJobView(saved);
      remote.reattach(saved);
      return remoteJobView(remote.get(saved.id) ?? saved);
    }
    return yield* fail("source_unavailable", `No remote job ${input.jobId}.`);
  }
  const query = yield* ProjectionSnapshotQuery;
  const snapshot = yield* query
    .getShellSnapshot()
    .pipe(Effect.mapError((cause) => fail("query_failed", "Could not read your thread.", cause)));
  const thread = snapshot.threads.find((t) => t.id === scope.invokingThreadId);
  const project = snapshot.projects.find((p) => p.id === (thread?.projectId ?? scope.projectId));
  if (!project)
    return yield* fail(
      "source_unavailable",
      "The calling thread's project workspace is unavailable.",
    );
  const workspace = remoteWorkspaceAdmission(dataRoot, project.workspaceRoot, input.dir);
  if (!workspace.allowed) return yield* fail("source_unavailable", workspace.detail);
  const dir = workspace.folder;
  const macOnlyHosts = liveMacOnlySiteHosts();
  if (macOnlyHosts === "unreadable")
    return yield* fail(
      "board_unavailable",
      "Turnless can't read its site list, so it can't block Mac-only sites on Boat; no job was started.",
    );
  if (input.command === "review.run")
    return yield* reviewRun(scope, input, {
      dataRoot,
      dir,
      workspace: workspace.workspace,
      project,
      thread,
      start: (request) =>
        startAdmission(() => remote.start(
          { ...request, ...(macOnlyHosts ? { macOnlyHosts } : {}) },
          scope.invokingThreadId,
          workspace.workspace,
        )),
      unpackedIn: (folder) => remote.unpackedIn(folder),
      cancel: (jobId) => {
        try {
          remote.cancel(jobId, scope.invokingThreadId);
        } catch {
          // The failure below already names the job.
        }
      },
    });
  return yield* Effect.try({
    try: () =>
      startAdmission(() =>
        remoteJobView(
          remote.start(
            {
              product: input.product,
              dir,
              command: input.run,
              ...(input.get ? { get: input.get } : {}),
              ...(input.include ? { include: input.include } : {}),
              ...(input.size ? { size: input.size } : {}),
              ...(input.timeoutMinutes ? { timeoutMinutes: input.timeoutMinutes } : {}),
              ...(macOnlyHosts ? { macOnlyHosts } : {}),
            },
            scope.invokingThreadId,
            workspace.workspace,
          ),
        ),
      ),
    catch: (cause) =>
      fail("work_conflict", cause instanceof Error ? cause.message : String(cause), cause),
  });
});

/** How often remote.get re-reads a job while it waits; jobs have no completion event to await. */
export const REMOTE_GET_WAIT_POLL = "1 second";
export const REMOTE_GET_WAIT_MAX_SECONDS = 600;

const jobEnded = (view: unknown) =>
  typeof view === "object" && view !== null && "state" in view &&
  (view.state === "done" || view.state === "failed");

export const remoteRun = Effect.fn("Turnless.remoteRun")(function* (
  scope: ProjectBoardScope,
  input: Request,
) {
  if (input.command === "remote.get" && input.waitSeconds !== undefined && input.waitSeconds > 0) {
    // Wait inside the server: return at the first terminal state, or the current view when time runs out.
    const deadline =
      (yield* Clock.currentTimeMillis) + Math.min(input.waitSeconds, REMOTE_GET_WAIT_MAX_SECONDS) * 1000;
    while (true) {
      const view = yield* remoteRunInner(scope, input, (work) => work());
      if (jobEnded(view) || (yield* Clock.currentTimeMillis) >= deadline) return view;
      yield* Effect.sleep(REMOTE_GET_WAIT_POLL);
    }
  }
  if (input.command === "remote.get" || input.command === "remote.cancel")
    return yield* remoteRunInner(scope, input, (work) => work());
  const dataRoot = process.env.TURNLESS_EXPERIMENT_ROOT;
  if (!dataRoot) return yield* fail("board_unavailable", "No Turnless data root is configured.");
  const lease = yield* Effect.try({
    try: () => acquireRemoteAdmission(dataRoot),
    catch: (cause) => fail("work_conflict", cause instanceof Error ? cause.message : String(cause), cause),
  });
  return yield* remoteRunInner(scope, input, lease.start).pipe(
    Effect.ensuring(Effect.sync(lease.release)),
  );
});

type Snapshot = Effect.Success<ReturnType<ProjectionSnapshotQuery["Service"]["getShellSnapshot"]>>;

/**
 * The accounts a review found out of usage (a 429), held until their reset or a short backoff.
 * Shared by every review on this server, so a second review doesn't start on an account the first
 * was just refused by.
 */
const reviewHolds = new Map<string, number>();
/** Forgets every held account. For tests: the holds are module state and would leak between them. */
export const resetReviewHolds = () => {
  reviewHolds.clear();
};
/** How long one review waits for a rate-limited pool before it gives up with the last refusal. */
const REVIEW_WAIT_MAX_MS = 24 * 60 * 60_000;
/** While waiting, a review looks again at least this often (and keeps its record fresh). */
const REVIEW_WAIT_TICK_MS = 60_000;

type ReviewChoice =
  | { readonly kind: "selected"; readonly selection: ModelSelection }
  | {
      readonly kind: "waiting";
      readonly reason: string;
      readonly nextCheckAt: number | null;
      /** True when the pool is out of usage (it will come back), not broken. */
      readonly limited: boolean;
      /** The account a review would start on, to name it in the record while it waits. */
      readonly nominal: ModelSelection;
    };

/**
 * The calling seat's own Claude account when the project allows it, else the project's pool,
 * leaving out the accounts in `held` (until their time). Waiting is a result here, not a failure.
 */
const reviewChoice = Effect.fn("Turnless.reviewChoice")(function* (
  project: Snapshot["projects"][number],
  thread: Snapshot["threads"][number] | undefined,
  held: ReadonlyMap<string, number> | undefined,
  probe: boolean,
) {
  // Looked up only here, so the other remote commands need neither service.
  const registry = Option.getOrUndefined(yield* Effect.serviceOption(ProviderRegistry));
  const settings = Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService));
  if (!registry || !settings)
    return yield* fail("board_unavailable", "This Turnless build cannot run Claude reviews.");
  let providers = yield* registry.getProviders;
  const claude = providers.filter(
    (p) => p.driver === "claudeAgent" && isProjectProviderInstanceAllowed(project, p.instanceId),
  );
  const own = thread?.session?.providerInstanceId ?? thread?.modelSelection.instanceId;
  const source = claude.find((p) => p.instanceId === own) ?? claude[0];
  if (!source)
    return yield* fail("board_unavailable", "This project has no Claude account to review with.");
  const pool = projectPool(
    project,
    yield* settings.getSettings.pipe(
      Effect.mapError((cause) => fail("query_failed", "Could not read the server settings.", cause)),
    ),
  );
  const choose = (now: number) =>
    selectPooledModel({
      providers,
      selection: { instanceId: source.instanceId, model: REVIEW_MODEL } as ModelSelection,
      ...pool,
      now,
      hasHistory: false,
      cwd: project.workspaceRoot,
      ...(own ? { preferredInstanceId: own } : {}),
      ...(held && held.size > 0 ? { blockedUntil: held } : {}),
    });
  let choice = choose(yield* Clock.currentTimeMillis);
  if (probe && choice.kind === "waiting" && choice.accounts.length > 0) {
    // These are the accounts a probe can bring back (errored ones, or ones whose usage
    // admission still can't read): probe each once, then make the same admission decision
    // again. Plain unknown usage doesn't hold an account (6948506b); a known exhausted one
    // waits for its reset.
    const probe = yield* Effect.forEach(choice.accounts, (id) => registry.refreshInstance(id), {
      concurrency: 4,
      discard: true,
    }).pipe(Effect.timeoutOption("120 seconds"), Effect.forkDetach);
    // A request can stop waiting without cancelling the account probe, whose
    // result may still make capacity known for a later review.
    yield* Fiber.await(probe).pipe(Effect.timeoutOption("60 seconds"));
    providers = yield* registry.getProviders;
    choice = choose(yield* Clock.currentTimeMillis);
  }
  if (choice.kind === "waiting") {
    const at = yield* Clock.currentTimeMillis;
    return {
      kind: "waiting",
      reason: choice.reason,
      nextCheckAt: choice.nextCheckAt,
      // Out of usage: known exhausted, or held after a 429 this server saw (which the pool
      // reports as "no compatible account" while every account is held).
      limited:
        choice.reason === "capacity-exhausted" ||
        choice.reason === "waiting-for-subscription-quota" ||
        [...(held?.values() ?? [])].some((until) => until > at),
      nominal: { instanceId: source.instanceId, model: REVIEW_MODEL } as ModelSelection,
    } as ReviewChoice;
  }
  return { kind: "selected", selection: choice.selection } as ReviewChoice;
});

/**
 * Where a review starts: the calling seat's own Claude account when the project allows it, else
 * the project's pool. When every account is out of usage the review still starts (`wait` is
 * set) and waits in withPoolFailover for the first reset; any other wait refuses the call.
 */
export const reviewStart = Effect.fn("Turnless.reviewStart")(function* (
  project: Snapshot["projects"][number],
  thread: Snapshot["threads"][number] | undefined,
) {
  const choice = yield* reviewChoice(project, thread, reviewHolds, true);
  if (choice.kind === "selected") return { selection: choice.selection, wait: false as const };
  if (choice.limited) return { selection: choice.nominal, wait: true as const };
  return yield* fail(
    "board_unavailable",
    `No Claude account on this project can run ${REVIEW_MODEL} now (${choice.reason}${choice.nextCheckAt ? `, next check ${new Date(choice.nextCheckAt).toISOString()}` : ""}); no job was started.`,
  );
});

/** The one line a requester reads when every account is rate limited. */
export const reviewWaitLine = (retryAt: number | null) =>
  `Every Claude account on this project is rate limited; the review retries by itself${
    retryAt === null ? " in a few minutes" : ` at ${DateTime.formatIso(DateTime.makeUnsafe(retryAt))}`
  }.`;

/**
 * Runs `attempt` on `first`; when the account answers with a usage limit (429) it holds that
 * account until its reset (read from a fresh usage probe) or a short backoff, then runs the same
 * attempt on another pool account with capacity. With none, it waits for the earliest reset and
 * tries again by itself. `waiting` is called when the wait starts and on every tick of it
 * (undefined once it is over); `moved` when the work goes to another account. Any other failure,
 * or a wait past REVIEW_WAIT_MAX_MS, ends with the failure it had.
 */
export const withPoolFailover = <A, E>(input: {
  readonly project: Snapshot["projects"][number];
  readonly thread: Snapshot["threads"][number] | undefined;
  readonly first: ModelSelection;
  /** Every account is already limited: start in the wait, not with an attempt on `first`. */
  readonly startWaiting?: boolean;
  readonly attempt: (selection: ModelSelection) => Effect.Effect<A, E>;
  readonly moved: (from: string, to: ModelSelection) => Effect.Effect<void>;
  readonly waiting: (
    wait: { readonly line: string; readonly retryAt: number | null } | undefined,
  ) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const registry = Option.getOrUndefined(yield* Effect.serviceOption(ProviderRegistry));
    const settings = Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService));
    let selection = input.first;
    const probes = new Map<string, number>();
    let waitingSince: number | undefined;
    let startWaiting = input.startWaiting === true;
    while (true) {
      let failure: unknown;
      let refused = selection.instanceId;
      let probe = true;
      if (startWaiting) {
        // Nothing has been refused yet; the wait below ends with this if it outlasts its cap.
        startWaiting = false;
        probe = false;
        failure = new Error(
          "Every Claude account on this project stayed rate limited until the review gave up waiting.",
        );
      } else {
        const result = yield* Effect.result(input.attempt(selection));
        if (result._tag === "Success") return result.success;
        failure = result.failure;
        const refusal = accountRefusal(failure);
        if (refusal?.reason !== "usage-limit" || !registry) return yield* Effect.fail(failure as E);
        refused = selection.instanceId;
        // The account's own reset when its usage says one; else a growing short backoff.
        const policy = (settings ? yield* settings.getSettings.pipe(Effect.option) : Option.none())
          .pipe(Option.map((s) => s.codexSubscriptionPolicy), Option.getOrUndefined);
        yield* registry.refreshInstance(refused).pipe(
          Effect.timeoutOption("60 seconds"),
          Effect.ignoreCause({ log: true }),
        );
        const failedAt = yield* Clock.currentTimeMillis;
        const provider = (yield* registry.getProviders).find((p) => p.instanceId === refused);
        const reset = provider ? outOfQuotaResetAt(provider, failedAt, policy) : undefined;
        const count = (probes.get(refused) ?? 0) + 1;
        probes.set(refused, count);
        const until =
          reset !== undefined && reset > failedAt ? reset : failedAt + capacityProbeBackoffMs(count);
        reviewHolds.set(refused, Math.max(reviewHolds.get(refused) ?? 0, until));
        yield* Effect.logWarning("A review's account hit its usage limit", {
          instanceId: refused,
          holdUntil: DateTime.formatIso(DateTime.makeUnsafe(until)),
        });
      }
      while (true) {
        const now = yield* Clock.currentTimeMillis;
        const choice = yield* reviewChoice(input.project, input.thread, reviewHolds, probe).pipe(
          // The pool itself can't be read (no account, no registry): that is the review's failure.
          Effect.catch(() => Effect.fail(failure as E)),
        );
        probe = false;
        if (choice.kind === "selected") {
          if (waitingSince !== undefined) yield* input.waiting(undefined);
          waitingSince = undefined;
          if (choice.selection.instanceId !== refused)
            yield* input.moved(refused, choice.selection);
          selection = choice.selection;
          break;
        }
        waitingSince ??= now;
        if (now - waitingSince >= REVIEW_WAIT_MAX_MS) return yield* Effect.fail(failure as E);
        const retryAt = choice.nextCheckAt;
        yield* input.waiting({ line: reviewWaitLine(retryAt), retryAt });
        yield* Effect.sleep(
          `${Math.max(1_000, Math.min(REVIEW_WAIT_TICK_MS, retryAt === null ? REVIEW_WAIT_TICK_MS : retryAt - now))} millis`,
        );
      }
    }
  });

/**
 * The one Board message a requester gets when a review starts waiting on a rate-limited pool:
 * stable id per job, so it is sent once however many ticks follow. It comes from the requester's
 * lead or the operator, since a message to its own author is stored but never delivered.
 */
export const tellReviewWaiting = (input: {
  readonly scope: ProjectBoardScope;
  readonly jobId: string;
  readonly requestedBy: string;
  readonly line: string;
}) =>
  Effect.gen(function* () {
    const board = Option.getOrUndefined(yield* Effect.serviceOption(ProjectBoardService));
    if (!board) return;
    const { agentRunThreadId: _run, ...base } = input.scope;
    const sender = yield* board.roster(input.scope, (store, principal) => {
      const roster = readRoster(
        store,
        input.scope.projectId,
        principal.rosterThreads,
        principal.attachedProjectIds ?? [input.scope.projectId],
      );
      const requester = roster.members.find((member) => member.id === input.requestedBy);
      return [requester?.reportsTo, roster.members.find((member) => member.role === "operator")?.id]
        .find((id): id is string => typeof id === "string" && id !== input.requestedBy);
    });
    yield* board.execute(
      sender ? { ...base, invokingThreadId: ThreadId.make(sender) } : base,
      {
        command: "message",
        id: `${input.jobId}:review-waiting`,
        to: ThreadId.make(input.requestedBy),
        title: `Review of job ${input.jobId} is waiting on a rate limit`,
        body: `${input.line} You get the review's result with the job's wake; nothing to do until then.`,
        urgency: "normal",
      },
    );
  }).pipe(
    // Telling the requester is best effort: it never fails the review.
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not tell a review's requester it is waiting", {
        jobId: input.jobId,
        cause: Cause.pretty(cause),
      }),
    ),
  );

/** The dirs a review.run is preparing, so a second one never rewrites their vendor folder. */
const preparing = new Set<string>();

/** review.run: Boat checks as one remote job, and a Claude review in this server gating its wake. */
export const reviewRun = Effect.fn("Turnless.reviewRun")(function* (
  scope: ProjectBoardScope,
  input: Extract<Request, { command: "review.run" }>,
  context: {
    readonly dataRoot: string;
    readonly dir: string;
    readonly workspace: string;
    readonly project: Snapshot["projects"][number];
    readonly thread: Snapshot["threads"][number] | undefined;
    readonly start: (request: Parameters<ReturnType<typeof runnerFor>["start"]>[0]) => RemoteJob;
    readonly cancel: (jobId: string) => void;
    /** A job that hasn't packed this dir's vendor folder yet; tests may leave it out. */
    readonly unpackedIn?: (dir: string) => string | undefined;
    /** The seat's vault read; tests give their own. */
    readonly readVault?: typeof readSeatVault;
  },
) {
  const textGeneration = Option.getOrUndefined(yield* Effect.serviceOption(TextGeneration));
  const generateReview = textGeneration?.generateReview;
  const generateBotReview = textGeneration?.generateBotReview;
  if (!generateReview)
    return yield* fail("board_unavailable", "This Turnless build cannot run Claude reviews.");
  // With every account out of usage the review still starts, and waits for the reset below.
  const start = yield* reviewStart(context.project, context.thread);
  const modelSelection = start.selection;
  const { dir } = context;
  // The vendor folder is shared by every job of this dir until it is packed: never rewrite or
  // delete it under a job still waiting to pack it.
  const waiting = context.unpackedIn?.(dir);
  if (waiting)
    return yield* fail(
      "work_conflict",
      `Job ${waiting} hasn't packed ${dir} yet; run review.run again once it has started.`,
    );
  // Until its job has started, a review.run preparing this dir owns its vendor folder too.
  const key = NodePath.resolve(dir);
  if (preparing.has(key))
    return yield* fail(
      "work_conflict",
      `Another review.run is preparing ${dir}; run review.run again once its job has started.`,
    );
  preparing.add(key);
  // Released once both the call and any preparing body it began are over, whichever ends last.
  let bodyStarted = false;
  let bodySettled = false;
  let callDone = false;
  let jobStarted = false;
  const unlock = () => {
    if (callDone && (!bodyStarted || bodySettled)) preparing.delete(key);
  };
  const { diff, repo, vendored, plan, job, packModules, called, changeId } = yield* Effect.gen(function* () {
    const tokens = npmTokenPaths(context.dataRoot);
    const prepared = yield* Effect.tryPromise({
      try: async (signal) => {
        // Interrupting the call aborts `signal` without waiting for this body; until it has
        // settled it may still touch the vendor folder, so it holds the lock too.
        bodyStarted = true;
        try {
          const diff = await reviewDiff(dir, input.base);
          if (diff.diff.trim().length === 0)
            throw new Error(`Nothing to review: ${diff.base}..${diff.head} has no changes.`);
          const repo = await reviewRepoName(dir);
          const changeId = await reviewChangeId(dir, diff.base, diff.head);
          signal.throwIfAborted();
          await prepareReviewFolder(dir);
          // The vendor folder is the job's upload alone: gone whenever no job takes it.
          try {
            // Each refusal names its registry, so another registry's failure isn't blamed on it.
            const vaultRefusals: string[] = [];
            const vendored = await vendorPrivatePackages(
              dir,
              async (registry) => {
                const host = registry.replace(/^\/\/([^/]+).*$/, "$1");
                // Own entries only: a registry named `__proto__` or `constructor` names no token.
                const own = (key: string) =>
                  Object.hasOwn(tokens, key) && typeof tokens[key] === "string"
                    ? tokens[key]
                    : undefined;
                const path = own(registry) ?? own(host);
                if (!path) return undefined;
                try {
                  // An agent run holding a vault list reads only what it holds.
                  return await withRunHolds(runHolds(scope.agentRunThreadId), () =>
                    (context.readVault ?? readSeatVault)(scope.invokingThreadId, {
                      path,
                      action: "read",
                    }),
                    scope.agentRunThreadId,
                  );
                } catch (cause) {
                  // npm falls back to its own config (~/.npmrc); the code explains a 401 there.
                  vaultRefusals.push(
                    `${cause instanceof Error ? cause.message : "vault_refused"} for ${host}`,
                  );
                  return undefined;
                }
              },
              signal,
            );
            const vaultRefusal = vaultRefusals.length > 0 ? vaultRefusals.join(", ") : undefined;
            writeBasePatch(dir, diff.patch);
            let plan = input.plan;
            if (plan && !plan.includes("\n") && plan.length < 500) {
              // Resolve symlinks first, so a link in the repo cannot point the read outside it.
              let file: string | undefined;
              try {
                file = NodeFS.realpathSync(NodePath.resolve(dir, plan));
              } catch {
                file = undefined;
              }
              // Read through one no-follow descriptor, capped: a file swapped for a link or grown
              // after the check above is not read.
              if (file && inside(file, NodeFS.realpathSync(dir))) plan = readCapped(file) ?? plan;
            }
            const [scriptCi, scriptBaseCi] = await Promise.all([
              ciConfig(dir),
              baseCiConfig(dir, diff.base),
            ]);
            const services = await reviewServices(
              dir,
              [
                ...(scriptCi.install ? [scriptCi.install] : []),
                ...scriptCi.checks.map((check) => check.run),
              ],
              signal,
              runsTreeCheck(scriptCi.checks),
            );
            // Copied for the reviewer once the job has taken the vendor folder.
            const called = await calledWorkflows(dir, diff.changed, signal);
            const ci = withWorkflowChecks(scriptCi, services);
            const baseCi = withWorkflowChecks(scriptBaseCi, services);
            const failed = vendored?.failed ?? [];
            const notRun = [
              ...(vendored?.note ? [vendored.note] : []),
              ...packFailureLines(failed, vaultRefusal),
              ...services.notRun,
            ];
            const blocked = failed.length
              ? `${failed.length} private package${failed.length === 1 ? "" : "s"} did not pack on the Mac`
              : undefined;
            // A bot whose repo has no node_modules reads the ones the checks install.
            const packModules =
              generateBotReview !== undefined &&
              (await botMayWantModules(dir, signal).catch(() => false));
            // A cancelled call starts no job, so its vendor folder goes.
            signal.throwIfAborted();
            return {
              diff,
              repo,
              vendored,
              plan,
              ci,
              baseCi,
              services,
              notRun,
              blocked,
              packModules,
              called,
              changeId,
            };
          } catch (cause) {
            NodeFS.rmSync(NodePath.join(dir, VENDOR_DIR), { recursive: true, force: true });
            throw cause;
          }
        } finally {
          bodySettled = true;
          unlock();
        }
      },
      catch: (cause) =>
        fail("source_unavailable", cause instanceof Error ? cause.message : String(cause), cause),
    });
    const {
      diff,
      repo,
      vendored,
      plan,
      ci,
      baseCi,
      services,
      notRun,
      blocked,
      packModules,
      called,
      changeId,
    } = prepared;
    const job = yield* Effect.try({
      try: () => {
        const started = context.start({
          product: input.product ?? "review",
          dir,
          command: reviewChecksScript({
            ci,
            baseCi,
            ranges: diff.ranges,
            changed: diff.changed,
            ...(vendored ? { vendored: vendored.files } : {}),
            services,
            notRun,
            ...(blocked ? { blocked } : {}),
            ...(packModules ? { packModules } : {}),
          }),
          get: [REVIEW_CHECKS_FILE, ...(packModules ? [REVIEW_MODULES_FILE] : [])],
          // Private packages and the patch that rebuilds the base for failing checks.
          include: [VENDOR_DIR],
          removeAfterPacking: [VENDOR_DIR],
          size: "large",
          timeoutMinutes: 120,
        });
        jobStarted = true;
        return started;
      },
      catch: (cause) => {
        NodeFS.rmSync(NodePath.join(dir, VENDOR_DIR), { recursive: true, force: true });
        return fail("work_conflict", cause instanceof Error ? cause.message : String(cause), cause);
      },
    });
    return { diff, repo, vendored, plan, job, packModules, called, changeId };
  }).pipe(
    // Interrupted after the body returned but before a job took the vendor folder: it goes too.
    // Still under the lock, so it is never another call's folder.
    Effect.onInterrupt(() =>
      Effect.sync(() => {
        if (!jobStarted)
          NodeFS.rmSync(NodePath.join(dir, VENDOR_DIR), { recursive: true, force: true });
      }),
    ),
    Effect.ensuring(
      Effect.sync(() => {
        callDone = true;
        unlock();
      }),
    ),
  );
  const mistakes = mistakesPath(context.dataRoot, context.project.id, repo);
  // Inside dir, the only place the reviewer may read; gone when the review ends.
  const calledFolder = NodePath.join(dir, CALLED_DIR, job.id);
  const calledKey = (call: (typeof called.given)[number]) =>
    `${call.owner}/${call.repo}/${call.path}@${call.ref}`;
  const calledCopies = yield* Effect.sync(() => {
    try {
      const files = writeCalledWorkflows(dir, job.id, called.given);
      return {
        given: called.given.map((call, at) => ({ call: calledKey(call), file: files[at]! })),
        notGiven: called.notGiven,
      };
    } catch (cause) {
      NodeFS.rmSync(calledFolder, { recursive: true, force: true });
      const why = cause instanceof Error ? cause.message : String(cause);
      return {
        given: [],
        notGiven: [
          ...called.given.map((call) => `${calledKey(call)} (could not write the copy: ${why})`),
          ...called.notGiven,
        ],
      };
    }
  });
  const running: ReviewRecord = {
    state: "running",
    startedAt: new Date().toISOString(),
    repo,
    base: diff.base,
    head: diff.head,
    model: modelSelection.model,
    instanceId: modelSelection.instanceId,
    ...(plan ? { plan: true } : {}),
    ...(calledCopies.given.length > 0 || calledCopies.notGiven.length > 0
      ? {
          calledWorkflows: {
            given: calledCopies.given.map(({ call }) => call),
            notGiven: calledCopies.notGiven,
          },
        }
      : {}),
  };
  yield* Effect.try({
    try: () => writeReview(job.outputDir, running),
    catch: (cause) => {
      // Without the record nothing would hold the job's wake for the review; stop the job.
      context.cancel(job.id);
      NodeFS.rmSync(calledFolder, { recursive: true, force: true });
      return fail(
        "work_conflict",
        `Could not record the review, so job ${job.id} was cancelled: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      );
    },
  });
  // The review outlives this call; its record is what the job's wake and remote.get read.
  const mistakeSnapshot = readMistakeEntries(mistakes);
  const mistakeList = mistakeSnapshot.map(entry => entry.text);
  const priorMistakes = mistakeSnapshot.filter(entry => entry.change && entry.change !== changeId).map(entry => entry.text);
  // The record as it stands: it follows the account the review is on, and its wait.
  let current: ReviewRecord = running;
  // The account the repo's bot starts on: the review's own, wherever a rate limit moved it.
  let accountNow = modelSelection;
  // The requester hears once that the review is waiting, however many ticks follow.
  let toldRequester = false;
  const tellRequester = (line: string) =>
    Effect.suspend(() => {
      if (toldRequester) return Effect.void;
      toldRequester = true;
      return tellReviewWaiting({
        scope,
        jobId: job.id,
        requestedBy: job.requestedBy,
        line,
      });
    });
  const reviewPromptText = reviewPrompt({
    diff,
    mistakes: mistakeList,
    ...(plan ? { plan } : {}),
    called: calledCopies,
  });
  yield* withPoolFailover({
    project: context.project,
    thread: context.thread,
    first: modelSelection,
    startWaiting: start.wait,
    attempt: (selection) => generateReview({ cwd: dir, prompt: reviewPromptText, modelSelection: selection }),
    moved: (from, to) =>
      Effect.sync(() => {
        accountNow = to;
        current = {
          ...current,
          instanceId: to.instanceId,
          moved: [...(current.moved ?? []), { from, to: to.instanceId }],
        };
        try {
          writeReview(job.outputDir, current);
        } catch {}
      }),
    waiting: (wait) =>
      Effect.gen(function* () {
        if (wait) yield* tellRequester(wait.line);
        const { waiting: _w, heartbeatAt: _h, ...rest } = current;
        current = wait
          ? {
              ...rest,
              waiting: {
                line: wait.line,
                ...(wait.retryAt === null ? {} : { retryAt: new Date(wait.retryAt).toISOString() }),
              },
              heartbeatAt: new Date().toISOString(),
            }
          : rest;
        try {
          writeReview(job.outputDir, current);
        } catch {}
      }),
  }).pipe(
    Effect.tap((output) =>
      Effect.sync(() => {
        writeReview(job.outputDir, {
          ...current,
          state: "done",
          finishedAt: new Date().toISOString(),
          summary: output.summary,
          findings: output.findings,
          repeatedMistakes: listedMistakes(output.repeatedMistakes, priorMistakes),
          findingProvenance: findingProvenance(output.findings.length, output.findingCitations ?? [], mistakeSnapshot, changeId),
          ...(output.turns !== undefined ? { turns: output.turns } : {}),
          ...(output.deniedTools?.length ? { deniedTools: output.deniedTools } : {}),
        });
        // Bookkeeping only: a failed mistakes write must not discard the finished review.
        try {
          addMistakes(mistakes, repo, output.lessons, changeId, output.lessonCitations, job.id);
        } catch {}
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        const { waiting: _w, heartbeatAt: _h, ...rest } = current;
        writeReview(job.outputDir, {
          ...rest,
          state: "failed",
          finishedAt: new Date().toISOString(),
          error: String(Cause.squash(cause)),
        });
      }),
    ),
    Effect.ensuring(
      Effect.sync(() => {
        NodeFS.rmSync(calledFolder, { recursive: true, force: true });
        // The parent too once no other review's copies are in it.
        try {
          NodeFS.rmdirSync(NodePath.dirname(calledFolder));
        } catch {}
        settleReviewingJob(job.outputDir);
      }),
    ),
    Effect.forkDetach,
  );
  // The repo's own review bot, when it has one, runs beside it in a throwaway clone.
  if (generateBotReview) {
    const startedAt = yield* Effect.sync(() => new Date().toISOString());
    // Without its record nothing would hold the wake for it, so no record means no bot review.
    const botWritten = yield* Effect.sync(() => {
      try {
        writeBot(job.outputDir, { state: "running", startedAt });
        return true;
      } catch {
        return false;
      }
    });
    if (botWritten)
      yield* Effect.tryPromise({
        try: (signal) =>
          prepareBotReview({ dir, base: diff.base, head: diff.head, pr: input.pr, signal }),
        // The class stays, so botFailure can tell a Turnless bug from a set-up failure.
        catch: (cause) => new BotSetupError({ cause }),
      }).pipe(
        Effect.flatMap((prepared) => {
          if (prepared.kind === "skipped")
            return Effect.sync(() => writeBot(job.outputDir, { state: "skipped", startedAt }));
          if (prepared.kind === "not run")
            return Effect.sync(() =>
              writeBot(job.outputDir, {
                state: "not run",
                startedAt,
                finishedAt: new Date().toISOString(),
                ...(prepared.workflow ? { workflow: prepared.workflow } : {}),
                error: prepared.reason,
              }),
            );
          // The repo has no node_modules: the bot reads the checks' install once the job is back.
          const modules = !prepared.wantsModules
            ? Effect.succeed(undefined)
            : !packModules
              ? Effect.succeed(
                  "npm ci for the review bot (the repo has no node_modules, so it can't read the dependencies its bot reads)",
                )
              : Effect.gen(function* () {
                  while (job.state !== "done" && job.state !== "failed") {
                    // Kept fresh, so the job's wake still waits for the bot.
                    yield* Effect.sync(() => {
                      try {
                        writeBot(job.outputDir, {
                          state: "running",
                          startedAt: new Date().toISOString(),
                        });
                      } catch {}
                    });
                    yield* Effect.sleep("1 second");
                  }
                  return yield* Effect.promise((signal) =>
                    unpackBotModules(
                      prepared.cwd,
                      NodePath.join(job.outputDir, "outputs", REVIEW_MODULES_FILE),
                      signal,
                    ),
                  );
                });
          // The bot's own run starts now; the set-up's clone and fetches came before it.
          return modules.pipe(
            Effect.flatMap((missing) =>
              Effect.sync(() => ({
                startedAt: new Date().toISOString(),
                workflow: prepared.workflow,
                model: prepared.model,
                skills: prepared.skills,
                notRun: [...prepared.notRun, ...(missing ? [missing] : [])],
              })),
            ),
            Effect.flatMap((facts) =>
              Effect.sync(() => writeBot(job.outputDir, { state: "running", ...facts })).pipe(
                Effect.andThen(
                  // The same pool rule as the review: a usage limit moves it, or waits for the reset.
                  withPoolFailover({
                    project: context.project,
                    thread: context.thread,
                    first: accountNow,
                    startWaiting: start.wait,
                    attempt: (selection) =>
                      generateBotReview({
                        cwd: prepared.cwd,
                        prompt: prepared.prompt,
                        // The workflow's model on the review's account, with none of its options.
                        modelSelection: {
                          instanceId: selection.instanceId,
                          model: prepared.model,
                        } as ModelSelection,
                        disallowed: prepared.disallowed,
                        reads: prepared.reads,
                      }),
                    moved: () => Effect.void,
                    // A fresh start time is how a waiting bot stays alive to the job's wake.
                    waiting: (wait) =>
                      Effect.gen(function* () {
                        if (wait) yield* tellRequester(wait.line);
                        try {
                          writeBot(job.outputDir, {
                            state: "running",
                            ...facts,
                            startedAt: new Date().toISOString(),
                          });
                        } catch {}
                      }),
                  }),
                ),
                Effect.tap((output) =>
                  Effect.sync(() =>
                    writeBot(job.outputDir, {
                      state: "done",
                      ...facts,
                      finishedAt: new Date().toISOString(),
                      comments: output.comments,
                      summary: output.summary,
                      summaryFindings: output.summaryFindings,
                      ...(output.turns !== undefined ? { turns: output.turns } : {}),
                      ...(output.deniedTools?.length ? { deniedTools: output.deniedTools } : {}),
                    }),
                  ),
                ),
                Effect.catchCause((cause) =>
                  botFailure(cause).pipe(
                    Effect.flatMap((error) =>
                      Effect.sync(() =>
                        writeBot(job.outputDir, {
                          state: "failed",
                          ...facts,
                          finishedAt: new Date().toISOString(),
                          error,
                        }),
                      ),
                    ),
                  ),
                ),
              ),
            ),
            // A clone that won't delete must not turn the written result into a failure.
            Effect.ensuring(
              Effect.sync(() => {
                try {
                  prepared.cleanup();
                } catch {}
              }),
            ),
          );
        }),
        Effect.catchCause((cause) =>
          botFailure(cause).pipe(
            Effect.flatMap((error) =>
              Effect.sync(() =>
                writeBot(job.outputDir, {
                  state: "failed",
                  startedAt,
                  finishedAt: new Date().toISOString(),
                  error: `Could not set up the bot review: ${error}`,
                }),
              ),
            ),
          ),
        ),
        Effect.ignore,
        Effect.ensuring(Effect.sync(() => settleReviewingJob(job.outputDir))),
        Effect.forkDetach,
      );
  }
  return {
    ...remoteJobView(job),
    ...(vendored?.note ? { vendorNote: vendored.note } : {}),
    next: "Wait on this jobId (waitingOn {job}); remote.get shows the checks, the review, the repo's review bot when it has one, and prSummary once all are done.",
  };
});
