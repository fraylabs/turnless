// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
import type { RunTokenParts } from "./run-tokens.mjs";

export function recordEphemeralWorker(
  store: BoardStore,
  worker: { projectId: string; threadId: string; owner: string; briefTaskId: string },
): void;
export function ephemeralArchiveKey(threadId: string): string;
export interface EphemeralArchive {
  readonly projectId: string;
  readonly threadId: string;
  readonly owner: string;
  readonly request: { key: string; threadId: string; expectedVersion: number };
}
export function dueEphemeralArchives(store: BoardStore): EphemeralArchive[];
export function markEphemeralArchived(store: BoardStore, projectId: string, threadId: string): void;
export interface AgentRun {
  readonly runId: string;
  readonly projectId: string;
  readonly owner: string;
  readonly skillId: string;
  readonly skillName: string;
  readonly startedAt: string;
  readonly deadlineAt: string;
  /** The run's fresh folder when it was handed files, else null. */
  readonly workdir: string | null;
  readonly issue: number | null;
  /** The complete first prompt, replayed if the first turn never began. */
  readonly handed: string | null;
  readonly holds: { sites?: readonly string[]; vaultPaths?: readonly string[]; files?: readonly string[] } | null;
  /** True for a run that stays with its work until it says it is done. */
  readonly stays: boolean;
  readonly budget: AgentRunBudget | null;
  /** Turns started so far (a staying run's first turn is 1). */
  readonly turns: number;
  /** The last turn the sweep acted on. */
  readonly handledTurn: string | null;
  readonly waiting: AgentRunWait | null;
  /** The character's answer, while the run waits on one. */
  readonly answer: string | null;
  readonly done: AgentRunDone | null;
  readonly progressMark: string | null;
  readonly progressAt: string | null;
  /** Signatures of its recent turns, oldest first, for the loop guard. */
  readonly marks: string[];
  /** Turns in a row it ended without agent.wait or agent.done. */
  readonly nudges: number;
  /** Its place in a making skill's make, review and release chain, if any. */
  readonly chain: AgentRunChain | null;
}
export interface StagedMaker {
  readonly skill: string;
  readonly name: string;
  readonly version?: number;
  readonly hash: string;
  readonly number: number;
  readonly review?: string;
  readonly release?: string;
  /** A script step: a path in the project folder the server runs instead of an agent. */
  readonly script?: string;
}
export interface StagedRun {
  readonly id: string;
  readonly skill: string;
  readonly version: number;
  readonly makers: readonly StagedMaker[];
  readonly total: number;
  readonly index: number;
  readonly instructions: string;
  readonly holds?: { sites?: readonly string[]; vaultPaths?: readonly string[]; files?: readonly string[] };
  readonly budget?: AgentRunBudget;
  readonly model?: string;
  readonly previous?: string;
  readonly from?: string;
  /** The request to this particular stage, for restarting it after a stop. */
  readonly input?: string;
  /** Its instructions are its workflow's pinned brief: a restart adds input, never replaces them. */
  readonly pinned?: boolean;
}
export function stageLabel(chain: AgentRunChain | null): string | null;
export function makeStagedRequest(
  store: BoardStore,
  issue: number,
  staged: StagedRun,
  extra?: readonly string[],
): Omit<AgentRunFollowUp, 'from' | 'projectId' | 'owner'>;
export function restartStagedRun(
  store: BoardStore,
  request: { runId: string; owner: string; projectId: string; issue: number; skill: string; brief: string },
): Omit<AgentRunFollowUp, 'from' | 'projectId' | 'owner'>;
export function holdStagedNotice(
  store: BoardStore,
  notice: { issue: number; owner: string; projectId: string; id: string; body: string },
): boolean;
/** A staying run's place in its making skill's chain. */
export type AgentRunChain = { readonly staged?: StagedRun } & (
  | {
      readonly role: "make";
      /** 0 for the first making run; 1 once a review sent it back. */
      readonly round: number;
      readonly review?: string;
      readonly reviewModel?: string;
      readonly release?: string;
      /** The brief the first making run was given. */
      readonly brief: string;
      /** The model its starter named, if any; a making run sent back runs on it again. */
      readonly model?: string;
      /** The making run before this one, when a review sent it back. */
      readonly prior?: string;
    }
  | { readonly role: "review"; readonly maker: string; readonly round: number }
  | { readonly role: "release"; readonly maker: string; readonly reviewer: string });
/** The next step the server starts by itself as the run's character. */
export interface AgentRunFollowUp {
  /** The ended run it follows. */
  readonly from: string;
  readonly kind: "review" | "again" | "release" | "advance" | "start" | "restart";
  readonly projectId: string;
  readonly owner: string;
  readonly issue: number | null;
  readonly skill: string | null;
  readonly brief?: string;
  readonly version?: number;
  readonly hash?: string;
  readonly model?: string;
  /** Used when neither model nor the skill's header names one. */
  readonly fallbackModel?: string;
  readonly holds?: { sites?: readonly string[]; vaultPaths?: readonly string[]; files?: readonly string[] };
  readonly budget?: AgentRunBudget;
  readonly chain?: AgentRunChain;
  /** Why it can't start, when it can't. */
  readonly error?: string;
}
export function dueAgentRunFollowUps(store: BoardStore, runner?: string): AgentRunFollowUp[];
export function claimAgentRunFollowUp(store: BoardStore, runId: string, runner?: string): boolean;
export function settleAgentRunFollowUp(
  store: BoardStore,
  settle: { runId: string; started?: string; error?: string; at?: string },
): void;
export interface AgentRunBudget {
  readonly tokens?: number;
  readonly turns?: number;
}
export type AgentRunWait =
  | { readonly kind: "job"; readonly job: string; readonly since: string }
  | { readonly kind: "answer"; readonly question: string; readonly since: string };
export interface AgentRunDone {
  readonly refused?: string;
  readonly output: string;
  readonly evidence: string[];
  readonly guessed: string[];
  readonly made: string[];
  /** A review run's verdict and its reasons. */
  readonly verdict?: "passed" | "back";
  readonly reasons?: string[];
  /** Stored when Turnless starts a review or a second making run. */
  readonly result?: string;
  readonly at: string;
}
export function recordAgentRun(
  store: BoardStore,
  run: {
    runId: string;
    projectId: string;
    owner: string;
    skillId: string;
    skillName: string;
    /** Defaults to now. */
    startedAt?: string;
    deadlineAt: string;
    skillVersion?: number | null;
    skillCommit?: string | null;
    model?: string | null;
    issue?: number | null;
    /** Exactly what the run was handed: its first and only input. */
    handed?: string | null;
    holds?: unknown;
    workdir?: string | null;
    /** Stays with its work until it says it is done; no deadline. */
    stays?: boolean;
    budget?: AgentRunBudget | null;
    chain?: AgentRunChain | null;
    restartFrom?: string;
  },
): void;
export function recordAgentRunTokens(
  store: BoardStore,
  runId: string,
  tokens: number | null | undefined,
  note?: string | null,
  /** The tokens split in three; a part its driver didn't report is null. */
  parts?: RunTokenParts | null,
): void;
export function parseHandBack(text: string): { guesses: string[]; made: string[] };
export function openAgentRuns(store: BoardStore): AgentRun[];
/** The result of an intermediate run, kept with its hand-back. */
export function recordedRunResult(done: string | null | undefined): string | undefined;
export function endAgentRun(
  store: BoardStore,
  end: {
    runId: string;
    finished: boolean;
    text: string;
    silent?: boolean;
    /** The run's tokens, as its driver reported them. */
    tokens?: number | null;
    tokensNote?: string | null;
    tokenParts?: RunTokenParts | null;
    /** Files the run made or changed in its fresh folder. */
    made?: readonly string[];
    /** The final message without the token line, for its "Guessed:"/"Made:" lines. */
    result?: string;
  },
): boolean;
export function addAgentRunEvent(
  store: BoardStore,
  runId: string,
  kind: string,
  text: string,
  at?: string,
): void;
export function agentRunEvents(
  store: BoardStore,
  runId: string,
): Array<{ kind: string; text: string; at: string }>;
/** Notes a run's capacity hold on its record: its text while held, null once it is not. */
export function noteAgentRunHold(
  store: BoardStore,
  runId: string,
  text: string | null,
  at?: string,
): void;
/** What an open run's turn is held on, from its record; null when it isn't held. */
export function agentRunHold(
  store: BoardStore,
  run: { run_id: string; ended_at: string | null },
): string | null;
export function waitAgentRun(
  store: BoardStore,
  runId: string,
  wait: { job: string; question?: undefined } | { question: string; job?: undefined },
  at?: string,
): { runId: string; waiting: "job" | "answer"; job?: string };
export function answerAgentRun(
  store: BoardStore,
  answer: { runId: string; owner: string; answer: string; at?: string },
): { runId: string; answered: true };
export function setAgentRunBudget(
  store: BoardStore,
  change: {
    runId: string;
    /** The calling seat's native thread ID; the run's starter is compared with it. */
    caller: string;
    /** The calling seat's roster actor, named on the run's line; defaults to `caller`. */
    actor?: string;
    /** Whether the caller is the issue lead of the project the run belongs to; asked only when the caller is not the starter. Must not throw. */
    isLeadOfRunProject?: (projectId: string) => boolean;
    tokens?: number;
    turns?: number;
    clear?: boolean;
    at?: string;
  },
): {
  runId: string;
  budget: AgentRunBudget | null;
  /** Tokens and turns the run has used so far. */
  tokens: number;
  turns: number;
  /** False when the call asked for what was already set; nothing was written. */
  changed: boolean;
};
export function doneAgentRun(
  store: BoardStore,
  runId: string,
  done: {
    refused?: string;
    output?: string;
    evidence?: readonly string[];
    guessed?: readonly string[];
    made?: readonly string[];
    verdict?: "passed" | "back";
    reasons?: readonly string[];
  },
  at?: string,
): { runId: string; done: true; verdict?: "passed" | "back" };
export function verdictEventText(verdict: {
  verdict: "passed" | "back";
  review: string;
  reasons?: readonly string[];
}): string;
export function doneText(done: AgentRunDone, options?: { showEmptyGuesses?: boolean }): string;
export function markAgentRunProgress(store: BoardStore, runId: string, mark: string, at: string): void;
export function resumeAgentRun(
  store: BoardStore,
  resume: {
    runId: string;
    handledTurn: string | null;
    marks: readonly string[];
    nudged: boolean;
    event?: { kind: string; text: string };
    at: string;
  },
): void;
export function agentRunOwnerSeated(store: BoardStore, projectId: string, owner: string): boolean;
