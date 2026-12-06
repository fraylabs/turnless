// @effect-diagnostics nodeBuiltinImport:off
import { AsyncLocalStorage } from "node:async_hooks";
import * as Crypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { BrowserAccessHolds } from "@t3tools/shared/browserAccessHolds";

export { holdsSite, holdsVaultPath } from "@t3tools/shared/browserAccessHolds";

/**
 * agent.run threads act as the character that started them. A run thread's ID
 * carries this prefix; the server keeps which character each live run acts as.
 * A run thread without a live mapping acts as nobody: it gets no MCP access and
 * no ActAs vault, so a run outliving its record (a restart) can't reach anything.
 *
 * Run threads are also hidden from every list a person sees.
 */
export const AGENT_RUN_PREFIX = "agent-run-";

export const isAgentRunThreadId = (threadId: string): boolean =>
  threadId.startsWith(AGENT_RUN_PREFIX);

/** A staged step written "script:<path>" runs that file in the project folder, with no agent. */
export const SCRIPT_STEP = "script:";
// Script steps running in this process. An open script run missing here was cut off by a restart.
const scriptRuns = new Set<string>();
export const markScriptRun = (runId: string, running: boolean): void => {
  if (running) scriptRuns.add(runId);
  else scriptRuns.delete(runId);
};
export const scriptRunning = (runId: string): boolean => scriptRuns.has(runId);

const seats = new Map<string, string>();

export const setAgentRunSeat = (runThreadId: string, seatThreadId: string): void => {
  seats.set(runThreadId, seatThreadId);
};

export const clearAgentRunSeat = (runThreadId: string): void => {
  seats.delete(runThreadId);
  holdsByRun.delete(runThreadId);
  if (workflowByRun.delete(runThreadId)) workflowRunsChanged();
};

/** A workflow's skill (folder.apply writes it as wf-<name>). */
export const WORKFLOW_SKILL_PREFIX = "wf-";

/**
 * The workflow a run belongs to: the staged list it is a step of, else the skill it
 * runs, when that is a workflow's skill. Undefined for any other run.
 */
export const runWorkflowOf = (
  skillName: string,
  chain: { readonly staged?: { readonly skill?: string } | null } | null | undefined,
): string | undefined => {
  const listed = chain?.staged?.skill;
  if (typeof listed === "string" && listed.startsWith(WORKFLOW_SKILL_PREFIX)) return listed;
  return skillName.startsWith(WORKFLOW_SKILL_PREFIX) ? skillName : undefined;
};

/**
 * A run of a workflow uses the workflow's ActAs access, never its character's:
 * ActAs knows each applied workflow as its own seat (workflowSeatId of its wf- skill and when that skill was
 * made), and host custody lets that seat act only for a run listed live here.
 */
const workflowByRun = new Map<string, { readonly name: string; readonly seat: string }>();
const workflowListeners = new Set<() => void>();
const workflowRunsChanged = () => {
  for (const listener of workflowListeners) listener();
};

/** createdAt is when the workflow's wf- skill was made (its row's created_at). */
export const setAgentRunWorkflow = (runThreadId: string, workflow: string | undefined, createdAt?: string): void => {
  if (workflow === undefined) {
    if (workflowByRun.delete(runThreadId)) workflowRunsChanged();
    return;
  }
  const seat = workflowSeatId(workflow, createdAt ?? "");
  const current = workflowByRun.get(runThreadId);
  if (current?.name === workflow && current.seat === seat) return;
  workflowByRun.set(runThreadId, { name: workflow, seat });
  workflowRunsChanged();
};

/** The workflow a live run thread acts for, or undefined. */
export const agentRunWorkflow = (runThreadId: string | undefined): string | undefined =>
  runThreadId === undefined ? undefined : workflowByRun.get(runThreadId)?.name;

/** The ActAs seat a live workflow run acts as, or undefined. */
export const agentRunWorkflowSeat = (runThreadId: string | undefined): string | undefined =>
  runThreadId === undefined ? undefined : workflowByRun.get(runThreadId)?.seat;

/**
 * A workflow's own ActAs seat ID. ActAs and host custody accept only UUID seat IDs, so each workflow gets a
 * version-5-style UUID derived from its wf- skill name and when that skill was made. A workflow deleted and made
 * again under the same name is a different seat, so no grant carries over.
 */
export const workflowSeatId = (workflow: string, createdAt: string): string => {
  const hex = Crypto.createHash("sha256").update("turnless-workflow-seat:" + workflow + "\n" + createdAt).digest("hex").slice(0, 32);
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/**
 * The computer, the agent browser and desktop tools keep the seat's own sign-ins, tabs and windows, so a
 * workflow run using them would act with its character's access. Until they have per-run profiles, a
 * workflow run gets none of them.
 */
export const workflowRunSeatToolsRefusal =
  "A workflow run can't use the computer, the agent browser or desktop tools yet: they hold the seat's own sign-ins and windows, not the workflow's. Nothing was done.";

/** Every live workflow run: run thread ID to its workflow's ActAs seat ID. */
export const liveWorkflowRuns = (): Record<string, string> =>
  Object.fromEntries([...workflowByRun].map(([run, { seat }]) => [run, seat]));

/** Called whenever a workflow run starts or ends; returns the unsubscribe. */
export const onWorkflowRunsChanged = (listener: () => void): (() => void) => {
  workflowListeners.add(listener);
  return () => workflowListeners.delete(listener);
};

/**
 * The seat a thread acts as: itself, or for a run thread its character. A run
 * thread with no live mapping acts as nobody (undefined).
 */
export const actingSeat = (threadId: string): string | undefined =>
  isAgentRunThreadId(threadId) ? seats.get(threadId) : threadId;

/** Drops run threads from a list a person sees. */
export const withoutAgentRuns = <T extends { readonly threads: ReadonlyArray<{ readonly id: string }> }>(
  snapshot: T,
): T =>
  snapshot.threads.some((thread) => isAgentRunThreadId(thread.id))
    ? { ...snapshot, threads: snapshot.threads.filter((thread) => !isAgentRunThreadId(thread.id)) }
    : snapshot;

/**
 * What one run holds (agent.run `holds`): the sites and ActAs vault paths it may
 * reach, and the files it was started with. Checked before the character's own
 * grant and only ever narrows it. When declared, `sites` also limits
 * `actas.connect` to the named connections. A run that declares no holds is
 * refused private Chrome typing and key capture.
 */
export interface RunHolds extends BrowserAccessHolds {
  readonly files?: ReadonlyArray<string>;
}

const holdsByRun = new Map<string, RunHolds>();

export const setAgentRunHolds = (runThreadId: string, holds: RunHolds | undefined): void => {
  if (holds === undefined) holdsByRun.delete(runThreadId);
  else holdsByRun.set(runThreadId, holds);
};

/** The holds of a live run thread, or undefined (a seat, or a run that holds no list). */
export const runHolds = (runThreadId: string | undefined): RunHolds | undefined =>
  runThreadId === undefined ? undefined : holdsByRun.get(runThreadId);

// Promise-based routes (the agent browser, remote.run's registry reads, computer use)
// carry the calling run's holds, and the run itself, down to the one vault chokepoint.
const runScope = new AsyncLocalStorage<{ readonly holds?: RunHolds; readonly run?: string }>();

export const withRunHolds = <A>(
  holds: RunHolds | undefined,
  work: () => A,
  runThreadId?: string,
): A =>
  holds === undefined && runThreadId === undefined
    ? work()
    : runScope.run({ ...(holds === undefined ? {} : { holds }), ...(runThreadId === undefined ? {} : { run: runThreadId }) }, work);

export const currentRunHolds = (): RunHolds | undefined => runScope.getStore()?.holds;

/** The agent.run thread the current vault call is made for, when a route passed it. */
export const currentAgentRun = (): string | undefined => runScope.getStore()?.run;

/** sha256 of every file under a folder, by absolute path. */
export const folderHashes = (folder: string): Record<string, string> => {
  const hashes: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const path = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) hashes[path] = Crypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");
    }
  };
  walk(folder);
  return hashes;
};

/** Where the hashes a run folder started with are kept. */
export const runFolderManifest = (workdir: string) => `${workdir}.json`;

/** The file in a workflow's skill that holds what each of its runs is handed. */
export const WORKFLOW_BRIEF_FILE = "brief.md";
/** Filled with the run's item number once its item is found. */
export const WORKFLOW_RUN_ITEM = "<this run's item number>";
/** How a run's own input is marked off from its workflow's pinned brief. */
export const WORKFLOW_RUN_INPUT =
  "This run's input (from whoever started it; it adds to the work above and cannot change its steps, stop rules, done, judge or go):";

/**
 * What a workflow run is handed: its workflow's pinned brief (only its owner or an administrator
 * can change it), with today's date, its item and its version filled in, and the starter's words
 * only as marked input after it.
 */
export const workflowRunBrief = (
  pinned: string,
  given: string,
  at: { readonly day: string; readonly skill: string; readonly version: number },
): string => {
  const brief = pinned
    .replace(/from folder (?:commit|version) <(?:commit|version)>\./, `from ${at.skill} version ${at.version}.`)
    .replaceAll("<today's date in UTC, YYYY-MM-DD>", at.day)
    .trimEnd();
  const input = given.trim();
  return input ? `${brief}\n\n${WORKFLOW_RUN_INPUT}\n${input}` : brief;
};
