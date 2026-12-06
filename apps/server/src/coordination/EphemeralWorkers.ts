// @effect-diagnostics nodeBuiltinImport:off
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  ProjectId,
  ThreadId,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { openExistingBoardStore, type BoardStore } from "@turnless/board-engine";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { archiveAgent } from "../mcp/toolkits/board/agentLifecycle.ts";
import { startAgentRun } from "../mcp/toolkits/board/agentRun.ts";
import {
  actingSeat,
  clearAgentRunSeat,
  folderHashes,
  runFolderManifest,
  SCRIPT_STEP,
  scriptRunning,
  setAgentRunHolds,
  setAgentRunSeat,
  setAgentRunWorkflow,
  runWorkflowOf,
} from "../mcp/agentRunSeats.ts";
import { revokeActiveMcpThread } from "../mcp/McpSessionRegistry.ts";
import {
  latestStartCapacity,
  providerStartIsHeld,
} from "../orchestration/InterruptedStartRecovery.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { quotaWaitText } from "../provider/accountPool.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  addAgentRunEvent,
  agentRunOwnerSeated,
  claimAgentRunFollowUp,
  doneText,
  dueAgentRunFollowUps,
  dueEphemeralArchives,
  endAgentRun,
  markAgentRunProgress,
  markEphemeralArchived,
  noteAgentRunHold,
  openAgentRuns,
  recordAgentRunTokens,
  resumeAgentRun,
  settleAgentRunFollowUp,
  type AgentRun,
} from "../../../../turnless/modules/coordination/ephemeral-workers.mjs";
import {
  tokenPartsOf,
  tokenPartsSum,
  type RunTokenParts,
} from "../../../../turnless/modules/coordination/run-tokens.mjs";

import {
  linkedWorkflowHold,
  reportWorkflowHold,
  workflowBrief,
} from "../../../../turnless/modules/coordination/workflow-steps.mjs";
import { skillNamed } from "../../../../turnless/modules/coordination/skills.mjs";

const withStore = <A>(database: string, use: (store: BoardStore) => A) =>
  Effect.sync(() => {
    const store = openExistingBoardStore({ path: database, readOnly: false });
    try {
      return use(store);
    } finally {
      store.close();
    }
  });

/**
 * Retires ephemeral workers on one Board whose brief task is done, through the
 * normal agent.archive path run as the agent that hired them. Archiving refuses
 * while the worker is busy or owns unfinished work; the next delivery tick
 * simply tries again with the same keyed request. Returns the archived IDs.
 */
export const retireEphemeralWorkers = Effect.fn("Turnless.retireEphemeralWorkers")(function* (
  database: string,
  threads: ReadonlyArray<OrchestrationThreadShell>,
) {
  const due = yield* withStore(database, dueEphemeralArchives);
  const archived: string[] = [];
  for (const worker of due) {
    const owner = threads.find(
      (thread) => thread.id === worker.owner && thread.archivedAt === null,
    );
    if (owner === undefined) continue;
    const exit = yield* archiveAgent(
      { projectId: owner.projectId, invokingThreadId: owner.id, threads },
      {
        key: worker.request.key,
        threadId: ThreadId.make(worker.request.threadId),
        expectedVersion: worker.request.expectedVersion,
      },
    ).pipe(Effect.exit);
    const active = threads.some(
      (thread) => thread.id === worker.threadId && thread.archivedAt === null,
    );
    // A worker already gone from the active list needs nothing more.
    if (Exit.isSuccess(exit) || !active)
      yield* withStore(database, (store) =>
        markEphemeralArchived(store, worker.projectId, worker.threadId),
      );
    if (Exit.isSuccess(exit)) archived.push(worker.threadId);
  }
  return archived;
});

/** The longest result text a run sends back to its character. */
export const AGENT_RUN_RESULT_MAX_CHARS = 16_000;

// Command arguments, shell scripts, arbitrary executable names and paths can all
// hold secrets. Only these literal command prefixes may appear in a run result.
const SAFE_APPROVAL_COMMAND_PREFIX =
  /^(?:\/(?:usr\/)?bin\/)?(git (?:add|commit|diff|fetch|log|push|status)|(?:bash|sh|zsh) -l?c|bash|cat|chmod|cp|curl|git|ls|mkdir|mv|node|npm|pnpm|python3?|rm|sh|zsh)(?=\s|$)/;

const runApprovalActivities = Effect.fn("Turnless.agentRunApprovalActivities")(function* (
  threadId: ThreadId,
  kind: "approval.requested" | "approval.resolved",
) {
  const query = yield* ProjectionSnapshotQuery;
  const detail = Option.getOrUndefined(
    yield* query
      .getThreadDetailById(threadId, {
        activityKinds: [kind],
        messages: { assistantTurnId: null },
      })
      .pipe(Effect.orElseSucceed(() => Option.none())),
  );
  return (detail?.activities ?? [])
    .filter((activity) => activity.kind === kind)
    .map((activity) => activity.payload as {
      readonly requestKind?: unknown;
      readonly detail?: unknown;
      readonly decision?: unknown;
    } | null);
});

const approvalStop = Effect.fn("Turnless.agentRunApprovalStop")(function* (threadId: ThreadId) {
  // The projection already filters out requests that were resolved or whose turn ended.
  const approval = (yield* runApprovalActivities(threadId, "approval.requested")).at(-1);
  if (approval?.requestKind === "file-change")
    return "it stopped to ask for file change approval.";
  if (approval?.requestKind !== "command")
    return "it stopped to ask for another kind of approval.";
  const command = typeof approval.detail === "string" ? approval.detail.trim() : "";
  const match = SAFE_APPROVAL_COMMAND_PREFIX.exec(command);
  if (!match) return "it stopped to ask for command approval (command text withheld).";
  const preview = match[0].length < command.length ? `${match[1]} …` : match[1];
  return `it stopped to ask for command approval (${preview}).`;
});

/** A run's turn held before it started on provider capacity: what makes it new, and what it says. */
interface RunCapacityHold {
  readonly key: string;
  readonly text: string;
}

/** A capacity hold in words: the account, why, and when it comes back or is checked again. */
const capacityHoldText = (
  account: string,
  wait: {
    readonly summary: string;
    readonly nextCheckAt: number | null;
    readonly blockerKind: string | null;
  },
): string =>
  wait.blockerKind === "over-quota"
    ? `account ${account}: ${quotaWaitText(wait.nextCheckAt)}`
    : `account ${account}: ${wait.summary}${wait.blockerKind ? ` (${wait.blockerKind})` : ""}${
        wait.nextCheckAt === null ? "" : ` — checks again at ${iso(wait.nextCheckAt)}`
      }`;

/**
 * Where a run's latest turn start stands on provider capacity, read from the
 * orchestration events as the delivery loop reads it, so it survives a restart:
 * `hold` while it waits for an account; `claimed`, the claim's sequence, once an
 * account took it and nothing has been heard since. Neither once it started,
 * failed or was stopped.
 */
const runStartCapacity = Effect.fn("Turnless.agentRunStartCapacity")(function* (
  thread: OrchestrationThreadShell,
) {
  const none: { readonly hold?: RunCapacityHold; readonly claimed?: number } = {};
  // A turn that is running has started: its events needn't be read.
  if (thread.session?.activeTurnId && thread.session.status === "running") return none;
  const sql = yield* SqlClient.SqlClient;
  const [start] = yield* sql<{ readonly messageId: string }>`
    SELECT json_extract(payload_json,'$.messageId') AS "messageId" FROM orchestration_events
    WHERE aggregate_kind='thread' AND stream_id=${thread.id} AND event_type='thread.turn-start-requested'
    ORDER BY sequence DESC LIMIT 1`;
  if (!start || !(yield* providerStartIsHeld(thread.id, start.messageId))) return none;
  const latest = yield* latestStartCapacity(thread.id, start.messageId);
  if (latest?.kind === "provider.capacity.claimed") return { claimed: latest.sequence };
  if (latest?.kind !== "provider.capacity.waiting") return none;
  return {
    hold: {
      key: `${start.messageId}:${latest.sequence}`,
      text: capacityHoldText(latest.blockerAccount ?? thread.modelSelection.instanceId, latest),
    },
  };
});
type RunStartCapacity = Effect.Success<ReturnType<typeof runStartCapacity>>;

/** How a run's thread ended, or undefined while it is still going. */
function runEnding(
  run: AgentRun,
  thread: OrchestrationThreadShell | undefined,
  nowMs: number,
  hold: RunCapacityHold | undefined,
): Ending | "completed" | "approval" | undefined {
  // agent.run records the run just before it creates the thread.
  if (!thread)
    return nowMs - Date.parse(run.startedAt) < 60_000
      ? undefined
      : { finished: false, text: "its thread is gone." };
  const turn = thread.latestTurn;
  const settled = !thread.session?.activeTurnId;
  if (turn?.state === "completed" && settled) return "completed";
  if ((turn?.state === "error" || turn?.state === "interrupted") && settled)
    return {
      finished: false,
      text: `its turn ${turn.state === "error" ? "failed" : "was interrupted"}${thread.session?.lastError ? `: ${thread.session.lastError}` : "."}`,
    };
  if (thread.hasPendingApprovals) return "approval";
  if (thread.hasPendingUserInput) return { finished: false, text: "it stopped to ask a question." };
  const held = hold ? ` while its turn was held on capacity: ${hold.text}` : undefined;
  if (actingSeat(run.runId) === undefined)
    return { finished: false, text: `Turnless restarted${held ?? " while it ran"}.` };
  if (nowMs >= Date.parse(run.deadlineAt))
    return { finished: false, text: `it reached its 60-minute limit${held ?? ""}.` };
  return undefined;
}

/** The "(N tokens ...)" line closing a run's message; a part its driver gave none of is said, not shown as 0. */
export function tokensLine(used: {
  readonly tokens: number | undefined;
  readonly parts: RunTokenParts | null;
}): string {
  if (used.tokens === undefined) return "";
  const parts = used.parts;
  if (!parts) return `\n\n(${used.tokens} tokens; its driver gave no split)`;
  const fresh =
    parts.freshInput === null
      ? "fresh input not reported"
      : `${parts.freshInput} fresh input${parts.cacheCreation === null ? "" : ` (${parts.cacheCreation} of it cache creation)`}`;
  const cached =
    parts.cachedInput === null ? "cached input not reported" : `${parts.cachedInput} cached input re-read`;
  const output = parts.output === null ? "output not reported" : `${parts.output} output`;
  return `\n\n(${used.tokens} tokens: ${fresh}, ${cached}, ${output})`;
}

/**
 * A run's tokens so far: the most its driver reported in any context-window update.
 * Codex reports the thread's total processed tokens (else the last turn's); Claude
 * its accumulated processed tokens. Undefined until the driver reports any.
 */
const runTokens = Effect.fn("Turnless.agentRunTokens")(function* (threadId: string) {
  const query = yield* ProjectionSnapshotQuery;
  const detail = Option.getOrUndefined(
    yield* query
      .getThreadDetailById(ThreadId.make(threadId), {
        activityKinds: ["context-window.updated"],
        messages: { assistantTurnId: null },
      })
      .pipe(Effect.orElseSucceed(() => Option.none())),
  );
  let tokens: number | undefined;
  let total = false;
  let parts: RunTokenParts | null = null;
  for (const activity of detail?.activities ?? []) {
    if (activity.kind !== "context-window.updated") continue;
    const usage = activity.payload as
      | { readonly totalProcessedTokens?: unknown; readonly usedTokens?: unknown }
      | undefined;
    const value =
      typeof usage?.totalProcessedTokens === "number"
        ? usage.totalProcessedTokens
        : typeof usage?.usedTokens === "number"
          ? usage.usedTokens
          : undefined;
    // The split only grows, so the sample with the larger sum is the later one.
    const sampleParts = tokenPartsOf(activity.payload);
    if (sampleParts && tokenPartsSum(sampleParts) >= tokenPartsSum(parts)) parts = sampleParts;
    if (value === undefined) continue;
    if (typeof usage?.totalProcessedTokens === "number") total = true;
    tokens = Math.max(tokens ?? 0, value);
  }
  return {
    tokens,
    parts,
    note:
      tokens === undefined
        ? "Its driver has reported no tokens for this run yet."
        : total
          ? "Total processed tokens, as its driver reported them."
          : "Tokens of its largest turn: its driver reported no running total.",
  };
});

/** The run's final text, cut to the longest a character is sent. */
const finalText = Effect.fn("Turnless.agentRunFinalText")(function* (
  thread: OrchestrationThreadShell,
) {
  const query = yield* ProjectionSnapshotQuery;
  const detail = Option.getOrUndefined(
    yield* query
      .getThreadDetailById(thread.id, {
        activityKinds: [],
        messages: { assistantTurnId: thread.latestTurn?.turnId ?? null },
      })
      .pipe(Effect.orElseSucceed(() => Option.none())),
  );
  const last = detail?.messages.findLast(
    (message) => message.role === "assistant" && message.text.trim() !== "",
  );
  const text = last?.text.trim() ?? "(no final text)";
  return text.length > AGENT_RUN_RESULT_MAX_CHARS
    ? `${text.slice(0, AGENT_RUN_RESULT_MAX_CHARS)}... (cut)`
    : text;
});

/** Files the run made or changed in its fresh folder, against what it started with. */
const madeFiles = (workdir: string | null): string[] => {
  if (workdir === null) return [];
  try {
    const before = JSON.parse(NodeFS.readFileSync(runFolderManifest(workdir), "utf8")) as Record<
      string,
      string
    >;
    return Object.entries(folderHashes(workdir))
      .filter(([path, hash]) => before[path] !== hash)
      .map(([path]) => path);
  } catch {
    return [];
  }
};

/** A staying run with no progress for this long is stuck and stopped. */
export const STAYS_STUCK_MS = 30 * 60_000;
/** A staying run whose last this-many turns ended the same way is looping. */
export const STAYS_LOOP_REPEATS = 3;
/** Turns in a row a staying run may end without agent.wait or agent.done before it is looping. */
export const STAYS_NUDGE_LIMIT = 5;
/** A run that said done but keeps its turn going is ended after this long. */
export const STAYS_DONE_GRACE_MS = 2 * 60_000;

/** What a staying run's sweep needs from the delivery loop. */
export interface AgentRunSweepOptions {
  /** A Boat job's end, "pending" while it runs, or "missing" when there is no such job. */
  readonly resolveJob?: (
    jobId: string,
  ) => { readonly state: string; readonly exitCode?: number } | "pending" | "missing";
  /** True while an install drain holds new turns: staying runs wait to carry on. */
  readonly paused?: boolean;
}

// Staying runs this process brought back after a restart and hasn't resumed yet.
const restarted = new Set<string>();

type Ending = { readonly finished: boolean; readonly text: string; readonly result?: string };

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const signatureOf = (text: string) =>
  NodeCrypto.createHash("sha256").update(text).digest("hex").slice(0, 16);

/**
 * One sweep of a run that stays with its work. It brings the run back after a
 * restart (from its record), carries it on when its turn ends (with the job's end,
 * its character's answer, or a nudge), finishes it on its own agent.done, and
 * stops it when the guard trips: stuck, looping, or past its budget. Returns how
 * it ended, or undefined while it goes on.
 */
const sweepStayingRun = Effect.fn("Turnless.sweepStayingRun")(function* (
  database: string,
  run: AgentRun,
  thread: OrchestrationThreadShell | undefined,
  { hold, claimed }: RunStartCapacity,
  nowMs: number,
  options: AgentRunSweepOptions,
) {
  const engine = yield* OrchestrationEngineService;
  const runThread = ThreadId.make(run.runId);
  // agent.run records the run just before it binds and creates the thread.
  if (!thread && nowMs - Date.parse(run.startedAt) < 60_000) return undefined;
  if (!thread) return { finished: false, text: "its thread is gone." } satisfies Ending;

  // A relaunch drops the in-memory binding; the record brings it back.
  if (actingSeat(run.runId) === undefined) {
    const seated = yield* withStore(database, (store) =>
      agentRunOwnerSeated(store, run.projectId, run.owner),
    );
    if (!seated)
      return { finished: false, text: "its character is no longer an active seat." } satisfies Ending;
    // The workflow is bound before the seat, so the run is never seen as a plain run of its character.
    const workflow = runWorkflowOf(run.skillName, run.chain);
    const workflowCreatedAt = workflow === undefined
      ? undefined
      : yield* withStore(database, (store) => {
          const createdAt = (skillNamed(store, workflow) as { created_at?: unknown } | null)?.created_at;
          return typeof createdAt === "string" ? createdAt : undefined;
        });
    setAgentRunWorkflow(run.runId, workflow, workflowCreatedAt);
    setAgentRunSeat(run.runId, run.owner);
    setAgentRunHolds(run.runId, run.holds ?? undefined);
    restarted.add(run.runId);
    yield* withStore(database, (store) =>
      addAgentRunEvent(store, run.runId, "restarted", "Turnless restarted; it carries on", iso(nowMs)),
    );
    // A turn the restart cut off is stopped, so the run carries on in a fresh one.
    if (thread.session?.activeTurnId && thread.session.status !== "stopped")
      yield* engine
        .dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make(`agent-run:restart-stop:${run.runId}:${nowMs}`),
          threadId: runThread,
          createdAt: iso(nowMs),
        })
        .pipe(Effect.ignore);
    return undefined;
  }
  // A start held across the restart, or claimed since it, carries the run on by
  // itself: nothing is sent over it. A claim from before the restart is never
  // replayed, so that run is carried on.
  if (hold || (claimed !== undefined && claimed > (engine.bootSequence ?? Infinity)))
    restarted.delete(run.runId);
  const fromRestart = restarted.has(run.runId);

  // Progress: anything about its thread, tokens or turn that moved.
  const used = yield* runTokens(run.runId);
  const turn = thread.latestTurn;
  const session = thread.session;
  const workflowHold = yield* withStore(database, (store) => {
    const hold = linkedWorkflowHold(store.db, "run", run.runId, run.owner);
    if (hold) reportWorkflowHold(store, hold, run.owner, run.runId);
    return hold;
  });
  const mark = [
    thread.updatedAt,
    used.tokens ?? "",
    turn?.turnId ?? "",
    turn?.state ?? "",
    session?.activeTurnId ?? "",
    workflowHold?.status ?? "",
    hold?.key ?? "",
  ].join("|");
  yield* withStore(database, (store) => {
    recordAgentRunTokens(store, run.runId, used.tokens ?? null, used.note, used.parts);
    markAgentRunProgress(store, run.runId, mark, iso(nowMs));
  });
  const progressAt =
    mark !== run.progressMark ? nowMs : Date.parse(run.progressAt ?? run.startedAt);
  const reached = () => finalText(thread);
  const guard = (why: string) =>
    Effect.map(reached(), (text): Ending => ({
      finished: false,
      text: `${why}${hold ? ` Its turn was held on capacity: ${hold.text}.` : ""} It had reached: ${text}`,
    }));

  if (run.budget?.tokens !== undefined && (used.tokens ?? 0) > run.budget.tokens)
    return yield* guard(
      `it passed its budget of ${run.budget.tokens} tokens (${used.tokens} used).`,
    );
  if (thread.hasPendingApprovals)
    return { finished: false, text: yield* approvalStop(thread.id) } satisfies Ending;
  // Any decline stops staged work. Cancel does not.
  if (
    run.chain?.staged &&
    (yield* runApprovalActivities(thread.id, "approval.resolved")).some(
      (approval) => approval?.decision === "decline",
    )
  )
    return yield* guard("Approval was declined.");
  if (thread.hasPendingUserInput)
    return { finished: false, text: "it stopped to ask a question." } satisfies Ending;

  const settled =
    !session?.activeTurnId ||
    session.status === "stopped" ||
    session.status === "error" ||
    session.status === "interrupted";
  const turnEnded = settled && turn?.state !== "running";

  // Its own done: it ends when that turn does (or soon after, if the turn goes on).
  if (run.done && (turnEnded || nowMs - Date.parse(run.done.at) >= STAYS_DONE_GRACE_MS)) {
    if (run.done.refused !== undefined) return yield* guard(run.done.refused);
    const text = doneText(run.done);
    return {
      finished: true,
      text: text + tokensLine(used),
      result: text,
    } satisfies Ending;
  }

  // Held on capacity (an account out of quota, say), it waits for its turn to start.
  // That is not a hang: the 30 minutes start when the hold ends, as the mark changes.
  if (workflowHold || hold) return undefined;

  const fresh =
    turnEnded && (fromRestart || (turn !== null && turn.turnId !== run.handledTurn));
  if (!fresh) {
    if (nowMs - progressAt < STAYS_STUCK_MS) return undefined;
    const minutes = STAYS_STUCK_MS / 60_000;
    // No turn began at all: its first turn, or the one it was carried on in.
    if (turn === null)
      return yield* guard(`it never started: its first turn did not begin in ${minutes} minutes.`);
    if (turnEnded)
      return yield* guard(`its next turn never started: it did not begin in ${minutes} minutes.`);
    return yield* guard(`it was stuck: no progress for ${minutes} minutes.`);
  }

  // The turn ended: carry on once what it waits on is in.
  let resume: string;
  let event: { kind: string; text: string };
  let nudged = false;
  const waiting = run.waiting;
  if (waiting?.kind === "job") {
    const job = (options.resolveJob ?? (() => "pending" as const))(waiting.job);
    if (job === "missing" && nowMs - Date.parse(waiting.since) >= STAYS_STUCK_MS)
      return yield* guard(`it was stuck: job ${waiting.job}, which it waits on, doesn't exist.`);
    if (job === "pending" || job === "missing") return undefined;
    const ended = `Job ${waiting.job} ended: ${job.state}${job.exitCode === undefined ? "" : ` (exit code ${job.exitCode})`}.`;
    if (run.chain?.staged && (job.state !== "done" || (job.exitCode ?? 0) !== 0))
      return yield* guard(ended);
    resume = `${ended} Read it with turnless remote.get {jobId: "${waiting.job}"} and carry on.`;
    event = { kind: "resumed", text: `carried on: ${ended}` };
  } else if (waiting?.kind === "answer") {
    if (run.answer === null) return undefined;
    resume = `Your character answered: ${run.answer}\n\nCarry on.`;
    event = { kind: "resumed", text: "carried on with the answer" };
  } else if (fromRestart && turn === null && run.handed !== null) {
    // Its first turn never began before the restart: hand it the same input again.
    resume = run.handed;
    event = { kind: "resumed", text: "started again after the restart" };
  } else if (fromRestart) {
    resume =
      "Turnless restarted while you worked. Carry on from where you were; your files and the item are as you left them.";
    event = { kind: "resumed", text: "carried on after the restart" };
  } else {
    nudged = true;
    if (run.nudges >= STAYS_NUDGE_LIMIT)
      return yield* guard(
        `it was looping: it ended ${run.nudges} turns in a row without agent.wait or agent.done.`,
      );
    const failed =
      turn?.state === "error"
        ? `Your last turn failed${session?.lastError ? `: ${session.lastError}` : "."} `
        : "";
    const doneForm =
      run.chain?.role === "review"
        ? 'agent.done {verdict: "passed" | "back", reasons, evidence}'
        : "agent.done {output, evidence, guessed, made}";
    resume = `${failed}You ended your turn without agent.done or agent.wait. Carry on with the work; when it is done call turnless ${doneForm}; to wait, call agent.wait {job} or {question} and end your turn.`;
    event = { kind: "resumed", text: "ended a turn without agent.wait or agent.done; told to carry on" };
  }

  // Loop guard: the same final text (and wait) turn after turn.
  let marks = run.marks;
  if (!fromRestart) {
    const last = yield* reached();
    marks = [
      ...run.marks,
      signatureOf(
        `${last}\u0000${waiting === null ? "none" : waiting.kind === "job" ? `job:${waiting.job}` : `answer:${waiting.question}`}`,
      ),
    ].slice(-10);
    const tail = marks.slice(-STAYS_LOOP_REPEATS);
    if (tail.length === STAYS_LOOP_REPEATS && tail.every((entry) => entry === tail[0]))
      return yield* guard(`it was looping: its last ${STAYS_LOOP_REPEATS} turns ended the same way.`);
  }
  if (run.budget?.turns !== undefined && run.turns >= run.budget.turns)
    return yield* guard(`it used its budget of ${run.budget.turns} turns.`);
  // An install drain holds new turns; it carries on after.
  if (options.paused) return undefined;

  const next = run.turns + 1;
  const text = yield* withStore(database, (store) =>
    store.tx(() => {
      const hold = linkedWorkflowHold(store.db, "run", run.runId, run.owner);
      if (hold) {
        reportWorkflowHold(store, hold, run.owner, run.runId);
        return null;
      }
      resumeAgentRun(store, {
        runId: run.runId,
        handledTurn: turn?.turnId ?? null,
        marks,
        nudged,
        event,
        at: iso(nowMs),
      });
      // If the first start was interrupted, replay its stored prompt verbatim.
      const step =
        run.issue !== null && resume !== run.handed ? workflowBrief(store.db, run.issue) : "";
      return step ? `${step}\n\n${resume}` : resume;
    }),
  );
  if (text === null) return undefined;
  restarted.delete(run.runId);
  yield* engine
    .dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make(`agent-run:turn:${run.runId}:${next}`),
      threadId: runThread,
      expectedProjectId: thread.projectId,
      message: {
        messageId: MessageId.make(`agent-run:turn:${run.runId}:${next}`),
        role: "user",
        text,
        attachments: [],
      },
      runtimeMode: thread.runtimeMode,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt: iso(nowMs),
    })
    .pipe(Effect.ignore);
  return undefined;
});

/**
 * Ends agent.run runs on one Board that finished, failed, stopped to wait on
 * someone, outlived a restart or hit their time limit: the result or reason
 * goes to the character as a message that wakes it, then the run thread loses
 * its access, stops and is archived. A run that stays with its work is carried
 * on instead (see sweepStayingRun) until it says done or its guard stops it.
 * Returns the ended run IDs.
 */
export const sweepAgentRuns = Effect.fn("Turnless.sweepAgentRuns")(function* (
  database: string,
  threads: ReadonlyArray<OrchestrationThreadShell>,
  nowMs: number,
  options: AgentRunSweepOptions = {},
) {
  const open = yield* withStore(database, openAgentRuns);
  const ended: string[] = [];
  for (const run of open) {
    // A script step has no thread: it ends when its script exits, or here when a restart cut it off.
    if (run.skillId.startsWith(SCRIPT_STEP)) {
      if (scriptRunning(run.runId)) continue;
      const cut = yield* withStore(database, (store) =>
        endAgentRun(store, { runId: run.runId, finished: false, text: "Turnless restarted while its script ran." }),
      );
      if (cut) ended.push(run.runId);
      continue;
    }
    const thread = threads.find((entry) => entry.id === run.runId && entry.archivedAt === null);
    // Unread, the run may be held: it is left alone until the next sweep reads it.
    const start: RunStartCapacity | undefined = thread
      ? yield* runStartCapacity(thread).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("agent run capacity hold could not be read; skipped this sweep", {
              runId: run.runId,
              cause,
            }).pipe(Effect.as(undefined)),
          ),
        )
      : {};
    if (start === undefined) continue;
    yield* withStore(database, (store) =>
      noteAgentRunHold(store, run.runId, start.hold?.text ?? null, iso(nowMs)),
    );
    let end: Ending;
    let used:
      | {
          readonly tokens: number | undefined;
          readonly parts: RunTokenParts | null;
          readonly note: string;
        }
      | undefined;
    if (run.stays) {
      const ending = yield* sweepStayingRun(database, run, thread, start, nowMs, options);
      if (ending === undefined) continue;
      end = ending;
    } else {
      const ending = runEnding(run, thread, nowMs, start.hold);
      // Tokens are kept on the run as they come in, so they outlast its character's session.
      used = thread ? yield* runTokens(run.runId) : undefined;
      if (ending === undefined) {
        if (used)
          yield* withStore(database, (store) =>
            recordAgentRunTokens(store, run.runId, used!.tokens ?? null, used!.note, used!.parts),
          );
        continue;
      }
      const result = ending === "completed" ? yield* finalText(thread!) : undefined;
      end =
        ending === "completed"
          ? {
              finished: true,
              text: result! + (used ? tokensLine(used) : ""),
              result: result!,
            }
          : ending === "approval"
            ? { finished: false, text: yield* approvalStop(ThreadId.make(run.runId)) }
            : ending;
    }
    // The Codex runtime queues the decline before it lets the turn carry on.
    // Keep that decision visible to the owner after this hidden thread is archived.
    if (
      thread &&
      (yield* runApprovalActivities(thread.id, "approval.resolved")).some(
        (approval) => approval?.requestKind === "command" && approval.decision === "decline",
      )
    )
      end = { ...end, text: `${end.text}\n\nA command approval was declined during this run.` };
    yield* withStore(database, (store) =>
      endAgentRun(store, {
        runId: run.runId,
        ...end,
        ...(used
          ? { tokens: used.tokens ?? null, tokensNote: used.note, tokenParts: used.parts }
          : {}),
        made: madeFiles(run.workdir),
      }),
    );
    clearAgentRunSeat(run.runId);
    restarted.delete(run.runId);
    const runId = ThreadId.make(run.runId);
    yield* revokeActiveMcpThread(runId);
    if (thread) {
      const engine = yield* OrchestrationEngineService;
      const createdAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
      if (thread.session && thread.session.status !== "stopped")
        yield* engine
          .dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make(`agent-run:stop:${run.runId}`),
            threadId: runId,
            createdAt,
          })
          .pipe(Effect.ignore);
      yield* engine
        .dispatch({
          type: "thread.archive",
          commandId: CommandId.make(`agent-run:archive:${run.runId}`),
          threadId: runId,
        })
        .pipe(Effect.ignore);
    }
    ended.push(run.runId);
  }
  return ended;
});

// Distinguishes this server's in-flight follow-ups from ones it inherited.
const followUpRunner = NodeCrypto.randomUUID();

/**
 * Starts, as the run's character, the step a finished run in a making skill's chain
 * queued: a review once the maker says done, the maker once more when its review
 * sends the work back (once), the release once the review passes. The server does
 * this, never the agent. A step that can't start is told to the character only.
 * Returns the started run IDs.
 */
export const startAgentRunFollowUps = Effect.fn("Turnless.startAgentRunFollowUps")(function* (
  database: string,
  threads: ReadonlyArray<OrchestrationThreadShell>,
) {
  const due = yield* withStore(database, (store) => dueAgentRunFollowUps(store, followUpRunner));
  const started: string[] = [];
  for (const next of due) {
    if (
      !(yield* withStore(database, (store) =>
        store.tx(() => {
          const hold = linkedWorkflowHold(store.db, "run", next.from, next.owner);
          if (hold) {
            reportWorkflowHold(store, hold, next.owner, next.from);
            return false;
          }
          return claimAgentRunFollowUp(store, next.from, followUpRunner);
        }),
      ))
    )
      continue;
    const exit =
      next.skill === null || next.brief === undefined || next.issue === null
        ? Exit.fail(next.error ?? "it has no skill or item to start on.")
        : yield* startAgentRun(
            { projectId: ProjectId.make(next.projectId), invokingThreadId: ThreadId.make(next.owner), threads },
            {
              command: "agent.run",
              skill: next.skill,
              brief: next.brief,
              issue: next.issue,
              stay: true,
              ...(next.version === undefined ? {} : { version: next.version }),
              ...(next.model === undefined ? {} : { model: next.model }),
              ...(next.holds === undefined ? {} : { holds: next.holds }),
              ...(next.budget === undefined ? {} : { budget: next.budget }),
            },
            {
              followUpFrom: next.from,
              ...(next.chain === undefined ? {} : {
                chain: next.chain.staged
                  ? { ...next.chain, staged: { ...next.chain.staged, from: next.from } }
                  : next.chain,
              }),
              ...(next.fallbackModel === undefined ? {} : { fallbackModel: next.fallbackModel }),
              ...(next.hash === undefined ? {} : { hash: next.hash }),
            },
          ).pipe(
            Effect.mapError((failure: unknown) =>
              typeof failure === "object" && failure !== null && "detail" in failure
                ? String(failure.detail)
                : String(failure),
            ),
            Effect.exit,
          );
    const why = (cause: Cause.Cause<string>) => {
      const error = Cause.squash(cause);
      return typeof error === "string" ? error : error instanceof Error ? error.message : String(error);
    };
    yield* withStore(database, (store) =>
      settleAgentRunFollowUp(
        store,
        Exit.isSuccess(exit) ? { runId: next.from, started: exit.value.runId } : { runId: next.from, error: why(exit.cause) },
      ),
    );
    if (Exit.isSuccess(exit)) started.push(exit.value.runId);
  }
  return started;
});
