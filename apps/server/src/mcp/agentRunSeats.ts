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

const seats = new Map<string, string>();

export const setAgentRunSeat = (runThreadId: string, seatThreadId: string): void => {
  seats.set(runThreadId, seatThreadId);
};

export const clearAgentRunSeat = (runThreadId: string): void => {
  seats.delete(runThreadId);
  holdsByRun.delete(runThreadId);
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

// Promise-based routes (the agent browser, remote.run's registry reads) carry the
// calling run's holds down to the one vault chokepoint.
const holdsScope = new AsyncLocalStorage<RunHolds | undefined>();

export const withRunHolds = <A>(holds: RunHolds | undefined, work: () => A): A =>
  holds === undefined ? work() : holdsScope.run(holds, work);

export const currentRunHolds = (): RunHolds | undefined => holdsScope.getStore();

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
