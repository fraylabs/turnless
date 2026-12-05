// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off - job records carry wall-clock times.
// @effect-diagnostics globalTimers:off - a plain async poll loop, outside any Effect.
import { REMOTE_SECRET_FILE as UPLOAD_SECRET_FILE } from "./uploadPolicy.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";

import { escapeRegExp, workspaceDirName, workspacePath } from "./workspaceDir.ts";
import { uploadDirectoryAdmission } from "./remoteUploadDirectory.ts";
import { readReview, reviewPending, writeReview } from "./ReviewRun.ts";
import { botPending, readBot, writeBot } from "./ReviewBot.ts";
import { cleanupStaleRemoteAdmissions } from "./RemoteAdmission.ts";
import { boatMacSiteBlockScript, boatMacSiteLogNote, type macOnlySiteHosts } from "./BoatMacSiteBlock.ts";
import {
  remoteJobCleanupScript,
  remoteControlKeyProbeScript,
  type RemoteControlKeyPin,
  type RemoteCleanupRoots,
} from "./RemoteJobCleanup.ts";

/**
 * Remote jobs on boat.dev Linux machines, so heavy builds and tests leave the user's Mac.
 * Turnless runs the `boat` CLI itself, outside every agent sandbox: seats never hold
 * the boat login. Each product keeps one machine, stopped between jobs (so toolchains
 * and build caches survive) and created with none of the account's stored secrets.
 * Files that look like secrets are never uploaded.
 */

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

export type RemoteSize = "default" | "large";

/** Only provider metadata and recognized diagnostics; never arbitrary command output. */
export interface RemoteLaunchReceipt {
  attemptedAt: string;
  outcome: "accepted" | "rejected" | "uncertain";
  cliExitCode?: number;
  pid?: number;
  processId?: string;
  status?: number;
  code?: string;
  stdout: { bytes: number; omitted: boolean; reason?: string; machineState?: string };
  stderr: { bytes: number; omitted: boolean; reason?: string; machineState?: string };
}

export interface RemoteUncertainOperation {
  readonly outcome: "uncertain";
  readonly operation: "resume";
  readonly machineId: string;
  readonly evidence?: RemoteResumeEvidence;
}

export interface RemoteResumeEvidence {
  readonly event?: string;
  readonly status?: string | number;
  readonly code?: string;
}

export interface CachedSnapshotBase {
  readonly chainId: string;
  readonly generation: number;
  readonly sizeBytes?: number;
  readonly contentSizeBytes?: number;
  readonly fileCount?: number;
}

// Restoring this much cached state has repeatedly outlived the Boat startup window.
// The current failure's base was 2.35 GB compressed / 10.0 GB expanded / 688k files.
const MAX_CACHED_BASE_SIZE_BYTES = 2_000_000_000;
const MAX_CACHED_BASE_CONTENT_BYTES = 8 * 1024 ** 3;
const MAX_CACHED_BASE_FILES = 500_000;

/** Return the latest completed snapshot chain's base only when it exceeds safe reuse bounds. */
export function oversizedCachedSnapshotBase(payload: unknown): CachedSnapshotBase | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
  const root = payload as Record<string, unknown>;
  const pageInfo =
    typeof root.pageInfo === "object" && root.pageInfo !== null && !Array.isArray(root.pageInfo)
      ? (root.pageInfo as Record<string, unknown>)
      : undefined;
  if (pageInfo?.hasMore !== false) return undefined;
  const snapshots = root.snapshots;
  if (!Array.isArray(snapshots)) return undefined;
  const completed = snapshots.filter((value): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value) &&
    value.status === "completed" && typeof value.chainId === "string" &&
    typeof value.createdAt === "string",
  );
  const latest = completed.reduce<Record<string, unknown> | undefined>(
    (current, value) =>
      !current || String(value.createdAt) > String(current.createdAt) ? value : current,
    undefined,
  );
  if (!latest || typeof latest.chainId !== "string") return undefined;
  const base = completed
    .filter((value) => value.chainId === latest.chainId && value.kind === "base")
    .reduce<Record<string, unknown> | undefined>(
      (current, value) =>
        !current || Number(value.generation) < Number(current.generation) ? value : current,
      undefined,
    );
  if (!base || typeof base.generation !== "number") return undefined;
  const sizeBytes = typeof base.sizeBytes === "number" && Number.isFinite(base.sizeBytes)
    ? base.sizeBytes
    : undefined;
  const contentSizeBytes = typeof base.contentSizeBytes === "number" && Number.isFinite(base.contentSizeBytes)
    ? base.contentSizeBytes
    : undefined;
  const fileCount = typeof base.fileCount === "number" && Number.isFinite(base.fileCount)
    ? base.fileCount
    : undefined;
  if (
    (sizeBytes ?? 0) < MAX_CACHED_BASE_SIZE_BYTES &&
    (contentSizeBytes ?? 0) < MAX_CACHED_BASE_CONTENT_BYTES &&
    (fileCount ?? 0) < MAX_CACHED_BASE_FILES
  ) return undefined;
  return {
    chainId: latest.chainId,
    generation: base.generation,
    ...(sizeBytes === undefined ? {} : { sizeBytes }),
    ...(contentSizeBytes === undefined ? {} : { contentSizeBytes }),
    ...(fileCount === undefined ? {} : { fileCount }),
  };
}

/** Bounded evidence for the exact Boat stop request and status receipt. */
export interface RemoteStopEvidence {
  readonly requestOutcome: "accepted" | "uncertain" | "failed";
  /** Whether Boat confirmed this stop operation reached its terminal state. */
  readonly settlement?: "confirmed_stopped" | "uncertain";
  readonly settlementReason?: "machine-info-not-found";
  readonly operationId?: string;
  readonly requestStatus?: string;
  readonly terminalStatus?: string;
  readonly completedAt?: string;
  readonly cliExitCode?: number;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly diagnostic?: "unsupported-argument" | "missing-operation-id" | "cli-error";
  /** Boat's read-only machine state after an uncertain stop of a job lost in a restart. */
  readonly observedState?: EphemeralComputerMachineObservation["state"];
}

export interface RemoteJobRequest {
  readonly product: string;
  /** Absolute folder inside the seat's workspace; uploaded as the job's working copy. */
  readonly dir: string;
  readonly command: string;
  /** Paths relative to `dir` to upload even if git ignores them (large fixtures). */
  readonly include?: ReadonlyArray<string>;
  /** Paths relative to `dir` to copy back when the job ends. */
  readonly get?: ReadonlyArray<string>;
  /** Paths relative to `dir` deleted once the upload is packed, or the job ends before that. */
  readonly removeAfterPacking?: ReadonlyArray<string>;
  readonly size?: RemoteSize;
  readonly timeoutMinutes?: number;
  /** Mac-only site hosts read live from computer-use.json; the machine refuses them for this job. remote.run sets it whenever the server registered computer-use.json. */
  readonly macOnlyHosts?: ReturnType<typeof macOnlySiteHosts>;
}

export interface RemoteCleanupReceipt {
  readonly outcome: "complete" | "deferred";
  readonly reason?: "machine-unavailable";
  /** Why the wipe could not run, when it failed. */
  readonly error?: string;
  /** Whether all requested transfers succeeded; failed jobs may still have partial output. */
  readonly collectionComplete?: boolean;
  readonly removed?: number;
  readonly cacheSaved?: number;
  readonly cacheRestored?: number;
  readonly cacheEvicted?: number;
  /** Foreign system entries retained in home/temp scratch; fixed labels only, never paths. */
  readonly foreignSkipped?: Readonly<Record<string, number>>;
  readonly staleProcessRecord?: boolean;
  readonly controlKeysRestored?: boolean;
  readonly controlKeysSha256?: string;
}

export interface RemoteJob {
  readonly id: string;
  readonly product: string;
  readonly dir: string;
  readonly command: string;
  readonly size: RemoteSize;
  /** Requested artifacts, retained so a replacement process can finish collection. */
  readonly requestedOutputs?: ReadonlyArray<string>;
  /** Original deadline, retained for recovery after a host restart. */
  readonly timeoutMinutes?: number;
  readonly requestedBy: string;
  /** PID of the Turnless process that owns this runner job. */
  ownerPid?: number;
  readonly createdAt: string;
  state: "queued" | "starting" | "running" | "done" | "failed";
  /** Live view only: the terminal job still holds its product slot for cleanup. */
  cleanupPending?: boolean;
  /** What a starting job is doing now, so a long start doesn't look stuck. */
  step?: string;
  sandboxId?: string;
  startedAt?: string;
  endedAt?: string;
  exitCode?: number;
  seconds?: number;
  error?: string;
  /** The log's last lines while the job runs (polled with the done marker). */
  liveTail?: string;
  /** What readying the machine's work folder did, e.g. how many old source folders it removed. */
  prepared?: string;
  /** Safe launch diagnostics, also retained in launch.json before polling starts. */
  launch?: RemoteLaunchReceipt;
  /** Provider accepted-or-rejected status could not be established for this operation. */
  uncertainOperation?: RemoteUncertainOperation;
  /** Bounded, structured fields from Boat's last resume reply; no raw CLI output is retained. */
  resumeEvidence?: RemoteResumeEvidence;
  /** Sanitized snapshot metadata explaining why a stopped cache was bypassed. */
  restoreCacheBypass?: { readonly reason: "oversized-snapshot-base" } & CachedSnapshotBase;
  /** Bounded receipt/failure evidence from the prior machine stop gate. */
  stopEvidence?: RemoteStopEvidence;
  /** Sanitized evidence from the latest explicit reconciliation attempt. */
  reconcileStopEvidence?: {
    requestOutcome: RemoteStopEvidence["requestOutcome"];
    requestStatus?: string;
    terminalStatus?: string;
    diagnostic?: RemoteStopEvidence["diagnostic"];
    cliExitCode?: number;
    stdoutBytes: number;
    stderrBytes: number;
    observedState: "stopped" | "archived" | "ready" | "running" | "starting" | "resuming" | "stopping" | "other" | "unknown";
  };
  /** A previous job's stop, kept separate from this job's own stop timestamp. */
  priorStopEvidence?: RemoteStopEvidence;
  outputDir: string;
  cleanup?: { start?: RemoteCleanupReceipt; end?: RemoteCleanupReceipt };
}

/** A saved terminal job must not wake a waiter until its live cleanup releases the slot. */
export function remoteJobCanWake(saved: RemoteJob, live: RemoteJob | undefined): boolean {
  return (saved.state === "done" || saved.state === "failed") && !live?.cleanupPending;
}

/** Why `boat new` failed: boat's JSON reason when it gave one, else the timeout or exit. */
export function boatNewFailure(cause: unknown, reply: Record<string, unknown> | undefined): string {
  const said = [reply?.code, reply?.error ?? reply?.message]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(": ");
  if (said) return said.slice(0, 500);
  const failure = (typeof cause === "object" && cause !== null ? cause : {}) as {
    killed?: unknown;
    signal?: unknown;
    code?: unknown;
    stderr?: unknown;
  };
  if (failure.killed === true) return "it didn't answer within 10 minutes";
  const stderr = typeof failure.stderr === "string" ? failure.stderr.trim() : "";
  if (stderr) return stderr.slice(-500);
  return typeof failure.code === "number" ? `it exited ${failure.code} with no reason` : String(cause).slice(0, 500);
}

/** Keep a job error's start and its end, where boat puts the actual failure. */
export function jobErrorText(text: string): string {
  return text.length <= 2000 ? text : `${text.slice(0, 500)} … ${text.slice(-1500)}`;
}

/** Persist the bounded live tail locally so a restart or lost machine keeps useful evidence. */
export function checkpointRemoteLog(job: RemoteJob, tail: string): void {
  job.liveTail = tail.slice(-4000);
  if (!job.liveTail) return;
  NodeFS.mkdirSync(job.outputDir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(job.outputDir, "log.txt"), job.liveTail);
}

export function missingRemoteResultMessage(
  timeoutMinutes: number,
  machine: EphemeralComputerMachineObservation["state"] | undefined,
  logSaved: boolean,
): string {
  const partial = logSaved ? " The last available log tail was saved." : " No log output was captured.";
  if (machine === "absent" || machine === "stopped" || machine === "archived")
    return `Boat machine was lost before publishing a completion result after ${timeoutMinutes} minutes (state: ${machine}); exit code unavailable.${partial}`;
  if (machine === undefined)
    return `Boat returned no completion result after ${timeoutMinutes} minutes, and its machine state could not be verified.${partial} Reconcile the machine before retrying.`;
  return `Boat published no completion result after ${timeoutMinutes} minutes (machine state: present); exit code unavailable.${partial}`;
}

// The paid boat plan allows up to 100 machines; keep the Mac's own load modest.
// boat runs commands from its own folder; every remote path is absolute.
const REMOTE_HOME = "/home/user";
// Uploads go to the root disk, never the home: right after a resume the home is still
// being restored and writes into it fail (see `restored`). /var/tmp is ext4 and not lazy.
const REMOTE_UPLOADS = "/var/tmp";
const POLL_MS = 15_000;
// Allow the command to publish its durable result marker after its requested runtime.
export const REMOTE_RESULT_GRACE_MS = 5 * 60_000;
export const remoteResultDeadline = (startedAtMs: number, timeoutMinutes: number): number =>
  startedAtMs + timeoutMinutes * 60_000 + REMOTE_RESULT_GRACE_MS;
// Measured: a small machine restored in about 34 s, one with 50 GB of work in about 3 minutes.
const HYDRATION_POLL_MS = 5_000;
const HYDRATION_LIMIT_MS = 20 * 60_000;
const RETRY_PAUSE_MS = 5_000;
// `boat info` states of a machine that is up.
const UP = new Set(["ready", "idle", "running"]);
/** States a known machine can be used from; anything else is passing (stopping, resuming). */
const SETTLED = new Set([...UP, "stopped", "archived"]);
const SETTLE_LIMIT_MS = 10 * 60_000;
// boat counts every resume as a start (200 a day), so a finished job's machine stays
// up briefly for the next job. Measured: the median gap between a product's jobs
// was 2.8 minutes; 3 minutes halves the starts for about 9 idle machine-hours a day.
const IDLE_STOP_MS = 3 * 60_000;
// A cached machine stop can remain pending at the provider. Do not let that
// global cleanup gate keep every new job in `starting` indefinitely.
const LEFTOVERS_WAIT_MS = 60_000;
// Exclude sensitive names and local configs from remote job packing.
const SECRET_FILE = new RegExp(`${UPLOAD_SECRET_FILE.source}|(^|/)gh/hosts\\.yml$`, "i");
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

const inside = (path: string, root: string) => {
  const relative = NodePath.relative(root, NodePath.resolve(path));
  return relative !== "" && !relative.startsWith("..") && !NodePath.isAbsolute(relative);
};

/**
 * Deletes the request's upload-only paths (a vendor folder) from the Mac copy. Names directly in
 * `dir` only: a nested path could run through a linked folder to somewhere outside it.
 */
const removePacked = (request: RemoteJobRequest) => {
  for (const path of request.removeAfterPacking ?? []) {
    if (path.includes("/") || path.includes("\\")) continue;
    const at = NodePath.join(request.dir, path);
    if (inside(at, request.dir)) NodeFS.rmSync(at, { recursive: true, force: true });
  }
};

class UncertainMachineResume extends Error {
  constructor(machineId: string) {
    super(
      `resume of machine ${machineId} is unconfirmed; no replacement machine was created. Use remote.reconcile with this job's ID before retrying.`,
    );
    this.name = "UncertainMachineResume";
  }
}

class MachineRestoreTimeout extends Error {
  readonly machineId: string;

  constructor(machineId: string, minutes: number) {
    super(
      `the machine was still restoring its saved files after ${minutes} minutes, so nothing ran; run the job again`,
    );
    this.name = "MachineRestoreTimeout";
    this.machineId = machineId;
  }
}

export const boatBinary = (home = NodeOS.homedir()) => NodePath.join(home, ".ascii", "bin", "boat");

export interface EphemeralComputerMachine {
  readonly id: string;
  /** Execute a single fixed-purpose desktop command; callers must not pass model-authored shell. */
  execute(command: string, timeoutSeconds?: number): Promise<string>;
  /** Prove the Boat SSH command accepts non-TTY stdin before any private input. */
  verifyPrivateInputTransport(): Promise<void>;
  /** Send secret bytes over the SSH child's stdin to xdotool; never put them in command text. */
  typeTextFromStdin(value: Uint8Array, display: string): Promise<void>;
  /** Click a visually verified Copy control and return bounded clipboard bytes over private SSH stdout. */
  /** field is the armed key field's centre: if Copy leaves the clipboard empty, it is selected and copied instead. */
  /** Copy a validated local artifact onto this machine with the documented Boat SCP route. */
  uploadFile(from: string, to: string): Promise<void>;
  /** Stop a disposable machine and verify its terminal stop operation when Boat exposes one. */
  stop(options?: { readonly allowAbsentInventory?: AbsentInventorySettlement }): Promise<void>;
}

export type AbsentInventorySettlement =
  | "complete_inventory_absent_no_secret"
  | "complete_inventory_absent_secret_handles_revoked"
  | "complete_inventory_absent_secret_handles_revoked_provider_copies_absent";

export type EphemeralComputerMachineEvent =
  | {
      readonly type: "created";
      readonly machineId: string;
      readonly deadlineAt: string;
      readonly snapshotsDisabledRequested: true;
      readonly noEnvRequested: true;
      readonly providerCreateResponseFields: ReadonlyArray<string>;
      readonly providerSnapshotsDisabled?: boolean;
      readonly providerEnvironmentExcluded?: boolean;
    }
  | { readonly type: "stop-requested"; readonly machineId: string }
  | { readonly type: "stop-operation"; readonly machineId: string; readonly operationId: string }
  | {
      readonly type: "removal-confirmed";
      readonly machineId: string;
      readonly inventoryEvidenceSha256: string;
    }
  | {
      readonly type: "settled-absent";
      readonly machineId: string;
      readonly settlement: AbsentInventorySettlement;
      readonly inventoryEvidenceSha256: string;
    }
  | {
      readonly type: "stopped";
      readonly machineId: string;
      readonly terminalStopCompletion: "completed";
    };

/** `boat list --all` must explicitly say there is no next page before absence is evidence. */
export function completeInventoryHasMachine(
  payload: unknown,
  machineId: string,
): boolean | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
  const root = payload as Record<string, unknown>;
  const data =
    typeof root.data === "object" && root.data !== null
      ? (root.data as Record<string, unknown>)
      : root;
  const page =
    typeof data.pageInfo === "object" && data.pageInfo !== null
      ? (data.pageInfo as Record<string, unknown>)
      : undefined;
  const hasMore = page?.hasMore ?? data.hasMore ?? root.hasMore;
  const entries = Array.isArray(data.sandboxes)
    ? data.sandboxes
    : Array.isArray(data.items)
      ? data.items
      : undefined;
  if (
    hasMore !== false ||
    !entries ||
    !entries.every(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as Record<string, unknown>).id === "string",
    )
  )
    return undefined;
  return entries.some((entry) => (entry as Record<string, unknown>).id === machineId);
}

export function completeInventoryObservation(
  stdout: string,
  machineId: string,
): { readonly machinePresent: boolean; readonly inventoryEvidenceSha256: string } | undefined {
  try {
    const machinePresent = completeInventoryHasMachine(JSON.parse(stdout), machineId);
    if (machinePresent === undefined) return undefined;
    return {
      machinePresent,
      inventoryEvidenceSha256: NodeCrypto.createHash("sha256").update(stdout).digest("hex"),
    };
  } catch {
    return undefined;
  }
}

export type EphemeralComputerMachineObservation = {
  readonly machineId: string;
  readonly state: "absent" | "stopped" | "archived" | "present";
  readonly evidenceSha256: string;
};

/** Read-only stop reconciliation through the same Boat CLI/account as machine creation. */
export async function observeEphemeralComputerMachineById(
  id: string,
  options: { readonly boat?: string; readonly environment?: NodeJS.ProcessEnv } = {},
): Promise<EphemeralComputerMachineObservation> {
  if (!/^bx_[a-zA-Z0-9_-]{4,64}$/.test(id)) throw new Error("invalid disposable computer machine ID");
  const boat = options.boat ?? boatBinary();
  const env = options.environment ?? process.env;
  const invoke = async (args: ReadonlyArray<string>) => exec(boat, ["--no-update", "--json", ...args], {
    env,
    timeout: 15_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const inventory = await invoke(["list", "--all"]);
  const observation = completeInventoryObservation(inventory.stdout, id);
  if (!observation) throw new Error("Boat returned an incomplete or unreadable machine inventory.");
  if (!observation.machinePresent)
    return { machineId: id, state: "absent", evidenceSha256: observation.inventoryEvidenceSha256 };
  const info = await invoke(["info", id]);
  let parsed: Record<string, unknown> | undefined;
  try {
    const value: unknown = JSON.parse(info.stdout);
    if (typeof value === "object" && value !== null && !Array.isArray(value))
      parsed = value as Record<string, unknown>;
  } catch {
    // The provider response is malformed; conservatively classify as present.
  }
  const nested = parsed?.sandbox ?? parsed;
  const state = typeof nested === "object" && nested !== null ? String((nested as Record<string, unknown>).state) : "";
  const evidenceSha256 = NodeCrypto.createHash("sha256").update(info.stdout).digest("hex");
  if (state === "stopped" || state === "archived")
    return { machineId: id, state, evidenceSha256 };
  return { machineId: id, state: "present", evidenceSha256 };
}

function operationIdFrom(value: Record<string, unknown> | undefined): string | undefined {
  const nested = value?.operation ?? value?.stop;
  const nestedId = typeof nested === "object" && nested !== null ? (nested as Record<string, unknown>).id : undefined;
  return typeof value?.stopId === "string" ? value.stopId
    : typeof value?.operationId === "string" ? value.operationId
      : typeof nestedId === "string" ? nestedId
        : undefined;
}

function stopStatusFrom(value: Record<string, unknown> | undefined): unknown {
  const nested = value?.stop ?? value?.operation;
  return typeof nested === "object" && nested !== null ? (nested as Record<string, unknown>).status : value?.status;
}

/** One shell word whatever a folder name holds (spaces, quotes, $). */
const shellWord = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** Build one SSH command argument that supplies the desktop X display to xdotool. */
export function privateInputSshCommand(display: string): string {
  if (!/^:[0-9]+(?:\.[0-9]+)?$/.test(display)) throw new Error("invalid X display for private input");
  return `env DISPLAY=${display} xdotool type --clearmodifiers --delay 25 --file -`;
}

/** Boat exec passes each command argument through unchanged, so a bash script goes as one raw argument. */
export function quoteBoatBashScript(script: string) {
  return script;
}

export function desktopCommandFailureDetails(cause: unknown): {
  message: string;
  exitCode?: number;
  stderrTail?: string;
  stdoutTail?: string;
} {
  const cliError =
    typeof cause === "object" && cause !== null
      ? (cause as { code?: unknown; stderr?: unknown; stdout?: unknown })
      : {};
  const cliStdout = String(cliError.stdout ?? "");
  const remote = cliStdout.trim().split("\n").map((line) => {
    try { return JSON.parse(line) as Record<string, unknown>; } catch { return undefined; }
  }).findLast((entry) => entry !== undefined);
  const remoteExitCode = typeof remote?.exitCode === "number" ? remote.exitCode : undefined;
  const remoteStderr = typeof remote?.stderr === "string" ? remote.stderr : "";
  const remoteStdout = typeof remote?.stdout === "string" ? remote.stdout : "";
  const result: { message: string; exitCode?: number; stderrTail?: string; stdoutTail?: string } = {
    message: remoteExitCode === undefined ? "Boat desktop command request failed" : `desktop command exited ${remoteExitCode}`,
    ...(remoteExitCode === undefined && typeof cliError.code === "number" ? { exitCode: cliError.code } : remoteExitCode === undefined ? {} : { exitCode: remoteExitCode }),
  };
  const stderr = remoteStderr || String(cliError.stderr ?? "");
  if (stderr) result.stderrTail = stderr.slice(-1024);
  const stdout = remoteStdout || (remote ? "" : cliStdout);
  if (stdout) result.stdoutTail = stdout.slice(-2048);
  return result;
}

/** Thrown only before `boat new` is invoked, so Boat cannot have created a machine. */
export class ComputerMachineNotCreatedError extends Error {
  override readonly name = "ComputerMachineNotCreatedError";
}

/**
 * A private, one-job desktop, distinct from the warm per-product build machines below.
 * It requests no account environment and snapshots off; receipts keep provider readback
 * and terminal stop completion separate from inventory disappearance and erase assurance.
 */
export async function startEphemeralComputerMachine(options: {
  readonly boat?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly ttlSeconds?: number;
  readonly onLifecycle?: (event: EphemeralComputerMachineEvent) => void;
}): Promise<EphemeralComputerMachine> {
  const boat = options.boat ?? boatBinary();
  const env = options.environment ?? process.env;
  const invoke = async (args: ReadonlyArray<string>, timeout = 120_000) =>
    exec(boat, ["--no-update", "--json", ...args], {
      env,
      timeout,
      maxBuffer: 8 * 1024 * 1024,
    });
  const uploadComputerFile = async (machineId: string, from: string, to: string) => {
    const send = () => invoke(["scp", from, `${machineId}:${to}`], 600_000);
    try { await send(); }
    catch {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      try { await send(); }
      catch { throw new Error("Boat could not copy the validated file to this desktop after one retry."); }
    }
  };
  const json = (value: string) =>
    value
      .trim()
      .split("\n")
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return undefined;
        }
      })
      .findLast((entry) => entry !== undefined);
  const limits = json(
    (
      await invoke(["limits"]).catch((cause: unknown) => {
        throw new ComputerMachineNotCreatedError(
          `boat limits failed (${cause instanceof Error ? cause.message.slice(0, 200) : "unknown"}); no computer-use machine was created`,
        );
      })
    ).stdout,
  ) as { canStart?: unknown; startBlockedReason?: unknown } | undefined;
  // Boat bills starts past the included daily count to the wallet, so only Boat's own
  // canStart verdict decides; zero included starts left is not a refusal.
  if (limits?.canStart !== true)
    throw new ComputerMachineNotCreatedError(
      typeof limits?.startBlockedReason === "string" && limits.startBlockedReason
        ? `boat refused a new machine: ${limits.startBlockedReason.slice(0, 200)}; no computer-use machine was created`
        : "boat start limits could not be verified; no computer-use machine was created",
    );
  const created = json(
    (
      await invoke(
        [
          "new",
          "--no-env",
          "--no-snapshots",
          "--type",
          "small",
          "--ttl",
          String(Math.min(Math.max(options.ttlSeconds ?? 900, 300), 1800)),
        ],
        600_000,
      )
    ).stdout,
  );
  const id = typeof created?.id === "string" ? created.id : undefined;
  if (!id || !/^bx_[a-zA-Z0-9_-]{4,64}$/.test(id))
    throw new Error("boat did not return a valid ephemeral machine ID");

  const ttlSeconds = Math.min(Math.max(options.ttlSeconds ?? 900, 300), 1800);
  const providerSnapshotsDisabled = typeof created?.snapshotsDisabled === "boolean"
    ? created.snapshotsDisabled
    : undefined;
  const providerEnvironmentExcluded = typeof created?.noEnv === "boolean"
    ? created.noEnv
    : typeof created?.envInjected === "boolean"
      ? !created.envInjected
      : undefined;
  options.onLifecycle?.({
    type: "created",
    machineId: id,
    deadlineAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
    snapshotsDisabledRequested: true,
    noEnvRequested: true,
    providerCreateResponseFields: Object.keys(created ?? {}).sort(),
    ...(typeof providerSnapshotsDisabled === "boolean" ? { providerSnapshotsDisabled } : {}),
    ...(typeof providerEnvironmentExcluded === "boolean" ? { providerEnvironmentExcluded } : {}),
  });
  let stopped = false;
  let privateInputTransportVerified = false;
  let stopRequested = false;
  let stopId: string | undefined;
  const stopMachine = async (
    stopOptions: { readonly allowAbsentInventory?: AbsentInventorySettlement } = {},
  ) => {
    if (stopped) return;
    if (!stopRequested) {
      stopRequested = true;
      options.onLifecycle?.({ type: "stop-requested", machineId: id });
      const response = json((await invoke(["stop", id], 300_000)).stdout);
      stopId = operationIdFrom(response);
      if (stopId) options.onLifecycle?.({ type: "stop-operation", machineId: id, operationId: stopId });
    }
    if (stopId) {
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        let status: Record<string, unknown> | undefined;
        try {
          status = json((await invoke(["stop", id, "--status", stopId], 15_000)).stdout);
        } catch {
          const listed = (await invoke(["list", "--all"], 15_000)).stdout;
          const observation = completeInventoryObservation(listed, id);
          if (!observation)
            throw new Error(
              "boat stop status is unavailable and complete machine inventory could not be verified",
            );
          if (!observation.machinePresent) {
            options.onLifecycle?.({
              type: "removal-confirmed",
              machineId: id,
              inventoryEvidenceSha256: observation.inventoryEvidenceSha256,
            });
            if (stopOptions.allowAbsentInventory) {
              stopped = true;
              options.onLifecycle?.({
                type: "settled-absent",
                machineId: id,
                settlement: stopOptions.allowAbsentInventory,
                inventoryEvidenceSha256: observation.inventoryEvidenceSha256,
              });
              return;
            }
            throw new Error(
              "boat inventory confirms removal, but terminal stop completion is unverified",
            );
          }
          throw new Error("boat stop status is unavailable while the machine remains in inventory");
        }
        const stopStatus = stopStatusFrom(status);
        if (stopStatus === "completed") {
          stopped = true;
          options.onLifecycle?.({
            type: "stopped",
            machineId: id,
            terminalStopCompletion: "completed",
          });
          return;
        }
        if (stopStatus === "failing" || stopStatus === "superseded")
          throw new Error("boat reported that disposable-machine removal failed");
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      throw new Error("boat stop remained pending past the cleanup deadline");
    }
    // Some CLI releases omit the operation ID. Require an explicit complete
    // list read that no longer contains this machine; network errors are not proof.
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const listed = (await invoke(["list", "--all"], 15_000)).stdout;
      const observation = completeInventoryObservation(listed, id);
      if (!observation) throw new Error("boat returned an incomplete or unreadable machine list during cleanup");
      if (!observation.machinePresent) {
        options.onLifecycle?.({
          type: "removal-confirmed",
          machineId: id,
          inventoryEvidenceSha256: observation.inventoryEvidenceSha256,
        });
        if (stopOptions.allowAbsentInventory) {
          stopped = true;
          options.onLifecycle?.({
            type: "settled-absent",
            machineId: id,
            settlement: stopOptions.allowAbsentInventory,
            inventoryEvidenceSha256: observation.inventoryEvidenceSha256,
          });
          return;
        }
        throw new Error(
          "boat inventory confirms removal, but terminal stop completion is unverified",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    throw new Error("boat stop was accepted but machine removal was not confirmed");
  };

  const readyBy = Date.now() + 10 * 60_000;
  let ready = false;
  while (Date.now() < readyBy) {
    const info = json((await invoke(["info", id], 30_000)).stdout);
    const machine = (info?.sandbox ?? info) as Record<string, unknown> | undefined;
    if (machine?.state === "ready" || machine?.state === "idle" || machine?.state === "running") {
      ready = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  if (!ready) {
    await stopMachine();
    throw new Error("ephemeral boat machine did not become ready within ten minutes");
  }

  return {
    id,
    execute: async (command, timeoutSeconds = 30) => {
      if (stopped) throw new Error("computer-use machine has stopped");
      if (command.length > 20_000) throw new Error("desktop command exceeds its safety limit");
      let result: { stdout: string; stderr: string };
      try {
        result = await invoke(
          [
            "exec",
            id,
            "--timeout",
            String(Math.min(Math.max(timeoutSeconds, 1), 60)),
            "--",
            "bash",
            "-lc",
            quoteBoatBashScript(command),
          ],
          (timeoutSeconds + 15) * 1000,
        );
      } catch (cause) {
        throw normalizeBoatDesktopCommandFailure(cause);
      }
      const reply = json(result.stdout);
      if (typeof reply?.stdout !== "string") {
        const error = new Error("Boat returned no desktop command output") as Error & {
          stderrTail?: string;
          stdoutTail?: string;
        };
        error.stderrTail = result.stderr.slice(-1024);
        throw error;
      }
      if (typeof reply.exitCode === "number" && reply.exitCode !== 0) {
        const error = new Error(`desktop command exited ${reply.exitCode}`) as Error & {
          exitCode: number;
          stderrTail?: string;
          stdoutTail?: string;
        };
        error.exitCode = reply.exitCode;
        error.stderrTail = typeof reply.stderr === "string" ? reply.stderr.slice(-1024) : "";
        if (reply.stdout) error.stdoutTail = reply.stdout.slice(-2048);
        throw error;
      }
      return reply.stdout;
    },
    verifyPrivateInputTransport: async () => {
      if (stopped) throw new Error("computer-use machine has stopped");
      if (privateInputTransportVerified) return;
      const probe = Buffer.from("turnless-private-stdin-probe");
      await new Promise<void>((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          boat,
          [
            "--no-update",
            "ssh",
            id,
            "python3 -c 'import os,sys; b=sys.stdin.buffer.read(); print(str(len(b))+\":\"+str(int(os.isatty(0))))'",
          ],
          {
            env,
            stdio: ["pipe", "pipe", "ignore"],
            windowsHide: true,
          },
        );
        let output = "";
        let settled = false;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          probe.fill(0);
          if (error) reject(error);
          else resolve();
        };
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          finish(new Error("Boat SSH did not complete its non-TTY stdin probe"));
        }, 20_000);
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => { if (output.length < 200) output += chunk; });
        child.once("error", () => finish(new Error("Boat SSH stdin probe could not start")));
        child.once("close", (code) => {
          if (code !== 0 || output.trim() !== `${probe.length}:0`)
            finish(new Error("Boat SSH did not prove non-TTY stdin delivery"));
          else {
            privateInputTransportVerified = true;
            finish();
          }
        });
        child.stdin.once("error", () => finish(new Error("Boat SSH stdin probe pipe failed")));
        child.stdin.end(probe);
      });
    },
    typeTextFromStdin: async (value, display) => {
      if (stopped) throw new Error("computer-use machine has stopped");
      if (!privateInputTransportVerified) throw new Error("private input is disabled until the non-TTY SSH stdin probe succeeds");
      if (value.byteLength < 1 || value.byteLength > 4096)
        throw new Error("secret input exceeds the bounded private-input limit");
      const remoteCommand = privateInputSshCommand(display);
      // `boat exec` is an HTTP command transport with no documented stdin contract.
      // Use the documented SSH route in non-interactive mode and send the value only
      // through its pipe. Stdout is discarded; only a bounded, redacted stderr tail
      // is retained so a failed xdotool invocation can be diagnosed without retrying.
      await new Promise<void>((resolve, reject) => {
        const bytes = Buffer.from(value);
        let stderr = "";
        const child = NodeChildProcess.spawn(boat, ["--no-update", "ssh", id, remoteCommand], {
          env,
          stdio: ["pipe", "ignore", "pipe"],
          windowsHide: true,
        });
        let settled = false;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error) reject(error);
          else resolve();
        };
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => {
          stderr = (stderr + chunk).slice(-1024);
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          const error = new Error("private SSH input timed out") as Error & {
            step: string;
            stderrTail?: string;
          };
          error.step = "ssh_timeout";
          const tail = safePrivateInputStderr(stderr);
          if (tail) error.stderrTail = tail;
          finish(error);
        }, 30_000);
        child.once("error", () => {
          const error = new Error("private SSH input could not start") as Error & {
            step: string;
            stderrTail?: string;
          };
          error.step = "ssh_start";
          const tail = safePrivateInputStderr(stderr);
          if (tail) error.stderrTail = tail;
          finish(error);
        });
        child.once("close", (code) => {
          if (code === 0) finish();
          else {
            const error = new Error("private SSH input failed") as Error & {
              step: string;
              exitCode?: number;
              stderrTail?: string;
            };
            error.step = "xdotool_type";
            if (typeof code === "number") error.exitCode = code;
            const tail = safePrivateInputStderr(stderr);
            if (tail) error.stderrTail = tail;
            finish(error);
          }
        });
        child.stdin.once("error", () => {
          const error = new Error("private SSH input pipe failed") as Error & {
            step: string;
            stderrTail?: string;
          };
          error.step = "stdin_pipe";
          const tail = safePrivateInputStderr(stderr);
          if (tail) error.stderrTail = tail;
          finish(error);
        });
        child.stdin.end(bytes, () => bytes.fill(0));
      });
    },
    uploadFile: async (from, to) => {
      if (stopped) throw new Error("computer-use machine has stopped");
      if (!NodePath.isAbsolute(from) || !NodePath.isAbsolute(to) || to.includes("\n"))
        throw new Error("computer upload paths must be absolute");
      await uploadComputerFile(id, from, to);
    },
    stop: stopMachine,
  };
}

export type BoatDesktopCommandFailure = Error & {
  readonly exitCode?: number;
  readonly stderrTail?: string;
  readonly stdoutTail?: string;
};

/**
 * boat may reject its CLI invocation while still returning the JSON desktop reply
 * on stdout. Unwrap only the command result; never treat the CLI's exit status as
 * the desktop command's exit status. Keep diagnostics bounded and sanitized.
 */
export function normalizeBoatDesktopCommandFailure(cause: unknown): BoatDesktopCommandFailure {
  const failure =
    typeof cause === "object" && cause !== null ? (cause as Record<string, unknown>) : {};
  const rawStdout = typeof failure.stdout === "string" ? failure.stdout : "";
  const reply = rawStdout.trim().split("\n").map((line) => {
    try { return JSON.parse(line) as Record<string, unknown>; } catch { return undefined; }
  }).findLast((entry) => entry !== undefined);
  const commandStdout = typeof reply?.stdout === "string" ? reply.stdout : undefined;
  const commandExitCode = typeof reply?.exitCode === "number" && Number.isInteger(reply.exitCode)
    ? reply.exitCode
    : undefined;
  const commandLines = commandStdout?.split(/\r?\n/).map((line) => line.trim()) ?? [];
  if (commandExitCode === 31 && commandLines.includes("upload_chooser_not_open")) {
    return Object.assign(new Error("desktop command exited 31"), {
      exitCode: 31,
      stdoutTail: "upload_chooser_not_open",
    });
  }

  const error = new Error("Boat desktop command request failed") as BoatDesktopCommandFailure;
  const code = failure.code;
  if (typeof code === "number" && Number.isInteger(code)) Object.assign(error, { exitCode: code });
  // With no desktop reply, keep Boat's own error code and text so the receipt names the cause.
  const boatReply = reply && commandStdout === undefined && commandExitCode === undefined
    ? ["code", "error", "message"].map((key) => reply[key]).filter((value) => typeof value === "string" && value).join(": ")
    : "";
  const boatText = boatReply || (reply ? "" : rawStdout);
  const signal = typeof failure.signal === "string" && /^SIG[A-Z0-9]{1,12}$/.test(failure.signal) ? `boat ${failure.signal}` : "";
  const stderr = safePrivateInputStderr(
    [String(failure.stderr ?? ""), boatText ? `boat: ${boatText}` : "", signal].filter((part) => part.trim()).join(" | "),
  );
  if (stderr) Object.assign(error, { stderrTail: stderr });
  const markerSource = commandStdout ?? rawStdout;
  const marker = markerSource.match(
    /(?:^|\n)(upload_[a-z_]+|managed_chrome_not_active)(?:\r?\n|$)/,
  )?.[1];
  if (marker) Object.assign(error, { stdoutTail: marker });
  return error;
}

/** Keep only a bounded diagnostic; never echo bytes supplied on the private stdin path. */
function safePrivateInputStderr(value: string, limit = 240): string | undefined {
  const safe = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\b(?:bearer\s+)?[A-Za-z0-9_-]{32,}\b/gi, "[redacted]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted-email]")
    .replace(/\s+/g, " ").trim();
  return safe.slice(-limit) || undefined;
}

/** Reconcile and stop a recorded disposable machine after the server process restarted. */
export async function stopEphemeralComputerMachineById(
  id: string,
  options: {
    readonly boat?: string;
    readonly environment?: NodeJS.ProcessEnv;
    readonly stopOperationId?: string;
    readonly stopAlreadyRequested?: boolean;
    readonly allowAbsentInventory?: AbsentInventorySettlement;
    readonly onLifecycle?: (event: EphemeralComputerMachineEvent) => void;
  } = {},
): Promise<void> {
  if (!/^bx_[a-zA-Z0-9_-]{4,64}$/.test(id)) throw new Error("invalid disposable computer machine ID");
  const boat = options.boat ?? boatBinary();
  const env = options.environment ?? process.env;
  const invoke = async (args: ReadonlyArray<string>, timeout = 120_000) =>
    exec(boat, ["--no-update", "--json", ...args], { env, timeout, maxBuffer: 8 * 1024 * 1024 });
  const json = (value: string) => value.trim().split("\n").map((line) => {
    try { return JSON.parse(line) as Record<string, unknown>; } catch { return undefined; }
  }).findLast((entry) => entry !== undefined);
  let stopId = options.stopOperationId;
  if (!options.stopAlreadyRequested) {
    options.onLifecycle?.({ type: "stop-requested", machineId: id });
    let requested: Record<string, unknown> | undefined;
    try {
      requested = json((await invoke(["stop", id], 300_000)).stdout);
    } catch (cause) {
      const listed = (await invoke(["list", "--all"], 15_000)).stdout;
      const observation = completeInventoryObservation(listed, id);
      if (!observation) throw cause;
      if (!observation.machinePresent) {
        options.onLifecycle?.({
          type: "removal-confirmed",
          machineId: id,
          inventoryEvidenceSha256: observation.inventoryEvidenceSha256,
        });
        if (options.allowAbsentInventory) {
          options.onLifecycle?.({
            type: "settled-absent",
            machineId: id,
            settlement: options.allowAbsentInventory,
            inventoryEvidenceSha256: observation.inventoryEvidenceSha256,
          });
          return;
        }
        throw new Error(
          "boat inventory confirms removal, but terminal stop completion is unverified",
        );
      }
      throw cause;
    }
    stopId = stopId ?? operationIdFrom(requested);
    if (stopId) options.onLifecycle?.({ type: "stop-operation", machineId: id, operationId: stopId });
  }
  const deadline = Date.now() + 120_000;
  if (stopId) {
    while (Date.now() < deadline) {
      let status: Record<string, unknown> | undefined;
      try {
        status = json((await invoke(["stop", id, "--status", stopId], 15_000)).stdout);
      } catch {
        const listed = (await invoke(["list", "--all"], 15_000)).stdout;
        const observation = completeInventoryObservation(listed, id);
        if (!observation)
          throw new Error(
            "boat stop status is unavailable and complete machine inventory could not be verified",
          );
        if (!observation.machinePresent) {
          options.onLifecycle?.({
            type: "removal-confirmed",
            machineId: id,
            inventoryEvidenceSha256: observation.inventoryEvidenceSha256,
          });
          if (options.allowAbsentInventory) {
            options.onLifecycle?.({
              type: "settled-absent",
              machineId: id,
              settlement: options.allowAbsentInventory,
              inventoryEvidenceSha256: observation.inventoryEvidenceSha256,
            });
            return;
          }
          throw new Error(
            "boat inventory confirms removal, but terminal stop completion is unverified",
          );
        }
        throw new Error("boat stop status is unavailable while the machine remains in inventory");
      }
      const stopStatus = stopStatusFrom(status);
      if (stopStatus === "completed") {
        options.onLifecycle?.({
          type: "stopped",
          machineId: id,
          terminalStopCompletion: "completed",
        });
        return;
      }
      if (stopStatus === "failing" || stopStatus === "superseded")
        throw new Error("boat reported that disposable-machine removal failed");
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    throw new Error("boat stop remained pending past the cleanup deadline");
  }
  if (options.stopAlreadyRequested) {
    const listed = (await invoke(["list", "--all"], 15_000)).stdout;
    const observation = completeInventoryObservation(listed, id);
    if (!observation)
      throw new Error(
        "boat returned an incomplete or unreadable machine list during stop reconciliation",
      );
    if (!observation.machinePresent) {
      options.onLifecycle?.({
        type: "removal-confirmed",
        machineId: id,
        inventoryEvidenceSha256: observation.inventoryEvidenceSha256,
      });
      if (options.allowAbsentInventory) {
        options.onLifecycle?.({
          type: "settled-absent",
          machineId: id,
          settlement: options.allowAbsentInventory,
          inventoryEvidenceSha256: observation.inventoryEvidenceSha256,
        });
        return;
      }
      throw new Error(
        "boat inventory confirms removal, but terminal stop completion is unverified",
      );
    }
    throw new Error(
      "a prior stop was accepted without a recorded operation ID; refusing to replay it",
    );
  }
  while (Date.now() < deadline) {
    const listed = (await invoke(["list", "--all"], 15_000)).stdout;
    const observation = completeInventoryObservation(listed, id);
    if (!observation) throw new Error("boat returned an incomplete or unreadable machine list during cleanup");
    if (!observation.machinePresent) {
      options.onLifecycle?.({
        type: "removal-confirmed",
        machineId: id,
        inventoryEvidenceSha256: observation.inventoryEvidenceSha256,
      });
      if (options.allowAbsentInventory) {
        options.onLifecycle?.({
          type: "settled-absent",
          machineId: id,
          settlement: options.allowAbsentInventory,
          inventoryEvidenceSha256: observation.inventoryEvidenceSha256,
        });
        return;
      }
      throw new Error(
        "boat inventory confirms removal, but terminal stop completion is unverified",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error("boat stop was accepted but machine removal was not confirmed");
}

/** The useful part of a failed boat call: its last stderr line. */
const failure = (cause: unknown) => {
  const stderr = String((cause as { stderr?: unknown } | undefined)?.stderr ?? "").trim();
  return (stderr.split("\n").at(-1) || (cause instanceof Error ? cause.message : String(cause)))
    .trim()
    .slice(0, 300);
};

/** The files a job uploads: tracked and new files, minus build output and secret-looking files. */
export const uploadList = (files: ReadonlyArray<string>): ReadonlyArray<string> => {
  // The workspace folder is built from its escaped name, so a brand's own folder is skipped.
  const skipDir = new RegExp(
    `(^|/)(\\.git|node_modules|target|${escapeRegExp(workspaceDirName())}|dist|build)(/|$)`,
  );
  return files.filter((file) => file && !skipDir.test(file) && !SECRET_FILE.test(file));
};

/** Refuse credential/config roots even when a project or workspace includes them. */
export const safeUploadDirectory = (
  dir: string,
  dataRoot: string,
  home = NodeOS.homedir(),
): boolean => uploadDirectoryAdmission(dir, dataRoot, home).allowed;

export const remoteRunScript = (jobId: string, workdir: string, command: string, etc = "/etc") => {
  if (!/^[A-Za-z0-9-]{1,80}$/.test(jobId)) throw new Error("Invalid remote job identity");
  return [
    "#!/bin/bash",
    `job=${shellWord(jobId)}`,
    `cd "$HOME/work/"${shellWord(workdir)} 2> "$HOME/work/.log-${jobId}" || { echo '2 0' > "$HOME/work/.done-${jobId}"; exit 2; }`,
    "start=$(date +%s)",
    // Separate process group: a successful, failed or timed-out main command must not leave writers behind.
    `setsid bash -c ${shellWord(command)} > "$HOME/work/.log-${jobId}" 2>&1 &`,
    "child=$!",
    `printf '{"version":1,"jobId":"%s","pid":%s,"group":%s}\n' "$job" "$$" "$child" > "$HOME/.turnless-remote-process.json"`,
    'finish_children() { kill -TERM -- -"$child" 2>/dev/null || true; kill -KILL -- -"$child" 2>/dev/null || true; }',
    "trap finish_children EXIT",
    "trap 'exit 143' TERM HUP INT",
    'wait "$child"',
    "code=$?",
    "finish_children",
    // A failed job that named a Mac-only host learns the Boat block refused it.
    `if [ "$code" -ne 0 ]; then log="$HOME/work/.log-${jobId}"`,
    boatMacSiteLogNote(etc),
    "fi",
    `echo "$code $(( $(date +%s) - start ))" > "$HOME/work/.done-${jobId}"`,
    "",
  ].join("\n");
};

/**
 * Readies the job's folder on the machine, run once the home is restored. One script, not
 * several `boat exec` calls: boat joins its arguments into one shell line, so quoting is
 * lost. Wipes job files before unpacking, then restores only declared build caches.
 * The last line, `prepared: ...`, is emitted only after both steps have completed.
 */
export const remotePrepScript = (
  jobId: string,
  workdir: string,
  uploads = REMOTE_UPLOADS,
  cleanup?: {
    readonly cacheKey: string;
    readonly controlKeys: RemoteControlKeyPin;
    readonly roots?: RemoteCleanupRoots;
  },
  /** Bash from boatMacSiteBlockScript; production always passes it. */
  macSiteBlock?: string,
) => {
  if (!cleanup) throw new Error("Remote preparation requires the host's cleanup contract.");
  const input = { jobId, workdir, ...cleanup };
  return [
    "#!/bin/bash",
    "set -eu",
    `job=${shellWord(jobId)}`,
    `dir=${shellWord(workdir)}`,
    `uploads=${shellWord(uploads)}`,
    'archive="$uploads/turnless-src-$job.tgz"',
    `trap 'rm -f -- "$archive"' EXIT`,
    `case $dir in ''|.|..|*/*) echo "invalid job folder" >&2; exit 2 ;; esac`,
    "for try in {1..60}; do",
    '  case $(stat -f -c %T "$HOME" 2>/dev/null) in fuse*) ;; *) break ;; esac',
    `  if [[ $try == 60 ]]; then echo "the machine's home was still being restored after 2 minutes; run the job again" >&2; exit 3; fi`,
    "  sleep 2",
    "done",
    remoteJobCleanupScript({ ...input, phase: "start" }),
    'mkdir -p -- "$HOME/work/$dir"',
    'tar -xzf "$archive" -C "$HOME/work/$dir"',
    remoteJobCleanupScript({ ...input, phase: "restore" }),
    ...(macSiteBlock === undefined ? [] : [macSiteBlock]),
    'echo "prepared: job files wiped; allowed caches restored"',
    "",
  ].join("\n");
};

export function createRemoteRunner(options: {
  readonly dataRoot: string;
  readonly boat?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly log?: (message: string, detail?: unknown) => void;
  readonly pollMs?: number;
  readonly idleStopMs?: number;
  readonly hydrationPollMs?: number;
  readonly hydrationLimitMs?: number;
  readonly retryPauseMs?: number;
  readonly settleLimitMs?: number;
  readonly leftoversWaitMs?: number;
  readonly workspaces?: ReadonlyArray<string>;
}) {
  const boat = options.boat ?? boatBinary();
  const pollMs = options.pollMs ?? POLL_MS;
  const idleStopMs = options.idleStopMs ?? IDLE_STOP_MS;
  const hydrationPollMs = options.hydrationPollMs ?? HYDRATION_POLL_MS;
  const hydrationLimitMs = options.hydrationLimitMs ?? HYDRATION_LIMIT_MS;
  const retryPauseMs = options.retryPauseMs ?? RETRY_PAUSE_MS;
  const settleLimitMs = options.settleLimitMs ?? SETTLE_LIMIT_MS;
  const leftoversWaitMs = options.leftoversWaitMs ?? LEFTOVERS_WAIT_MS;
  /** Machines kept up after a job, with the timer that stops them. */
  const warm = new Map<string, ReturnType<typeof setTimeout>>();
  // Clearing a timer cannot cancel a stop that has already reached the provider.
  const stopping = new Map<string, Promise<{
    readonly operationId?: string;
    readonly completedAt?: number;
    readonly evidence: RemoteStopEvidence;
  }>>();
  const registryPath = NodePath.join(options.dataRoot, "remote", "sandboxes.json");
  const jobs = new Map<string, RemoteJob>();
  const reconcilingProducts = new Set<string>();
  const cancelled = new Map<string, string>();
  const completeLogs = new Set<string>();
  /** Cancellation aborts upload/prep/downloads before bounded final collection and wipe. */
  const aborts = new Map<string, AbortController>();
  /** Jobs whose upload-only paths (a vendor folder) are in their dir and not packed yet. */
  const unpacked = new Map<string, string>();
  const packedNow = (request: RemoteJobRequest, id: string) => {
    unpacked.delete(id);
    removePacked(request);
  };
  const queue: Array<{ job: RemoteJob; request: RemoteJobRequest }> = [];
  const protectedMachines = new Set<string>();
  for (const workspace of options.workspaces ?? []) {
    const remoteDir = workspacePath(workspace, "work", "remote");
    let entries: NodeFS.Dirent[];
    try { entries = NodeFS.readdirSync(remoteDir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries.filter((item) => item.isDirectory())) {
      const saved = readSavedJob(NodePath.join(remoteDir, entry.name, "job.json"));
      if (saved?.sandboxId && ["queued", "starting", "running"].includes(saved.state))
        protectedMachines.add(saved.sandboxId);
    }
  }
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const runCaptured = async (
    args: ReadonlyArray<string>,
    timeoutMs = 120_000,
    signal?: AbortSignal,
  ) => {
    // Flags go right after the subcommand: anything after `--` is the remote command.
    const [subcommand, ...rest] = args;
    return exec(boat, [subcommand ?? "", "--no-update", ...rest], {
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      env: options.environment ?? process.env,
      ...(signal ? { signal } : {}),
    });
  };
  const run = async (args: ReadonlyArray<string>, timeoutMs = 120_000, signal?: AbortSignal) =>
    (await runCaptured(args, timeoutMs, signal)).stdout;
  const lastJson = (stdout: string) =>
    stdout
      .trim()
      .split("\n")
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return undefined;
        }
      })
      .findLast((value) => value !== undefined);

  const resumeReply = (value: unknown) => {
    if (typeof value !== "object" || value === null) return undefined;
    const failure = value as { stdout?: unknown; stderr?: unknown };
    return (
      lastJson(typeof failure.stdout === "string" ? failure.stdout : "") ??
      lastJson(typeof failure.stderr === "string" ? failure.stderr : "")
    );
  };

  const safeResumeEvidence = (
    reply: Record<string, unknown> | undefined,
  ): RemoteResumeEvidence | undefined => {
    if (!reply) return undefined;
    const event =
      typeof reply.event === "string" && reply.event.length <= 40 ? reply.event : undefined;
    const status =
      typeof reply.status === "string" && reply.status.length <= 40
        ? reply.status
        : typeof reply.status === "number" &&
            Number.isInteger(reply.status) &&
            reply.status >= 100 &&
            reply.status <= 599
          ? reply.status
          : undefined;
    const code =
      typeof reply.code === "string" && /^[a-z0-9_-]{1,64}$/i.test(reply.code)
        ? reply.code
        : undefined;
    if (event === undefined && status === undefined && code === undefined) return undefined;
    return {
      ...(event ? { event } : {}),
      ...(status === undefined ? {} : { status }),
      ...(code ? { code } : {}),
    };
  };

  const resumeWasDefinitelyRejected = (reply: Record<string, unknown> | undefined) => {
    if (!reply) return false;
    const status = reply?.status;
    const code = reply?.code;
    return (
      typeof status === "number" &&
      Number.isInteger(status) &&
      status >= 400 &&
      status < 500 &&
      typeof code === "string" &&
      new Set([
        "sandbox_not_found",
        "sandbox_not_ready",
        "unauthorized",
        "forbidden",
        "rate_limit_exceeded",
      ]).has(code)
    );
  };

  const waitForResumedMachine = async (machineId: string, before: Record<string, unknown>) => {
    const settleBy = Date.now() + settleLimitMs;
    let last = before;
    while (Date.now() < settleBy) {
      last = await machineInfo(machineId);
      if (typeof last.hydrated === "boolean") reportsHydration = true;
      if (UP.has(String(last.state))) return last;
      await pause(hydrationPollMs);
    }
    return last;
  };

  const launchReceipt = (
    attemptedAt: string,
    stdout: string,
    stderr: string,
    cliExitCode?: number,
  ): RemoteLaunchReceipt => {
    const stream = (value: string) => {
      const sample = value.slice(0, 4096);
      const machineState =
        /Sandbox is not ready \(state: (updating|stopping|stopped|resuming|archived)\)/i
          .exec(sample)?.[1]
          ?.toLowerCase();
      const reason = machineState
        ? "sandbox-not-ready"
        : sample.includes("command stream was cut off")
          ? "command-stream-cut-off"
          : sample.includes("socket connection was closed unexpectedly")
            ? "socket-connection-closed"
            : undefined;
      return {
        bytes: Buffer.byteLength(value),
        omitted: value.length > 0,
        ...(reason ? { reason } : {}),
        ...(machineState ? { machineState } : {}),
      };
    };
    // Read a bounded JSON reply; do not persist its message, command, env or arbitrary keys.
    const reply = lastJson(stdout.slice(0, 8192));
    const number = (value: unknown) =>
      typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    const parsedPid = number(reply?.pid);
    const pid = parsedPid !== undefined && parsedPid > 0 ? parsedPid : undefined;
    const processId =
      typeof reply?.id === "string" && /^p_[a-zA-Z0-9_-]{1,64}$/.test(reply.id)
        ? reply.id
        : undefined;
    const parsedStatus = number(reply?.status);
    const status =
      parsedStatus !== undefined && parsedStatus >= 100 && parsedStatus <= 599
        ? parsedStatus
        : undefined;
    const code =
      typeof reply?.code === "string" &&
      new Set([
        "invalid_timeout",
        "sandbox_not_ready",
        "sandbox_not_found",
        "sandbox_direct_failed",
        "unauthorized",
        "forbidden",
        "rate_limit_exceeded",
      ]).has(reply.code)
        ? reply.code
        : undefined;
    // Only an explicit request rejection without a process receipt establishes non-launch.
    const rejected =
      pid === undefined &&
      processId === undefined &&
      status !== undefined &&
      status >= 400 &&
      status < 500 &&
      code !== undefined &&
      code !== "sandbox_direct_failed";
    return {
      attemptedAt,
      outcome: rejected ? "rejected" : cliExitCode === 0 ? "accepted" : "uncertain",
      ...(cliExitCode !== undefined ? { cliExitCode } : {}),
      ...(pid !== undefined ? { pid } : {}),
      ...(processId ? { processId } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(code ? { code } : {}),
      stdout: stream(stdout),
      stderr: stream(stderr),
    };
  };

  /** `boat exec` prints JSON; the command's own output is its `stdout` field. */
  const remoteStdout = async (sandbox: string, command: ReadonlyArray<string>) => {
    const reply = lastJson(await run(["exec", sandbox, "--json", "--", ...command]));
    return typeof reply?.stdout === "string" ? reply.stdout : "";
  };
  // For our own setup scripts: a failure names its exit status and stderr tail, never the script.
  const setupStdout = async (sandbox: string, step: string, script: string) => {
    let stdout: string;
    try {
      stdout = await run(["exec", sandbox, "--json", "--", "bash", "-c", quoteBoatBashScript(script)]);
    } catch (cause) {
      const failure = cause as { code?: unknown; stdout?: unknown; stderr?: unknown };
      const reply = lastJson(typeof failure.stdout === "string" ? failure.stdout : "");
      const exit = typeof reply?.exitCode === "number" ? reply.exitCode : failure.code;
      const stderr = typeof reply?.stderr === "string" ? reply.stderr : String(failure.stderr ?? "");
      throw new Error(
        `${step} failed on ${sandbox} (exit ${String(exit ?? "unknown")}): ${safePrivateInputStderr(stderr, 1000) ?? "no stderr"}`,
      );
    }
    const reply = lastJson(stdout);
    if (typeof reply?.exitCode === "number" && reply.exitCode !== 0) {
      const stderr = typeof reply.stderr === "string" ? reply.stderr : "";
      throw new Error(
        `${step} failed on ${sandbox} (exit ${reply.exitCode}): ${safePrivateInputStderr(stderr, 1000) ?? "no stderr"}`,
      );
    }
    return typeof reply?.stdout === "string" ? reply.stdout : "";
  };

  const cacheKeyFor = (dir: string) => NodeCrypto.createHash("sha256").update(dir).digest("hex");
  const controlPinFor = async (sandbox: string): Promise<RemoteControlKeyPin> => {
    const directory = NodePath.join(options.dataRoot, "remote", "control-keys");
    NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!/^bx_[A-Za-z0-9]+$/.test(sandbox)) throw new Error("Invalid control key machine identity");
    const file = NodePath.join(directory, `${sandbox}.json`);
    const validate = (raw: unknown): RemoteControlKeyPin => {
      const value = raw as Partial<RemoteControlKeyPin> | undefined;
      if (
        !value ||
        typeof value.exists !== "boolean" ||
        typeof value.contentBase64 !== "string" ||
        value.contentBase64.length > 90_000 ||
        typeof value.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(value.sha256)
      )
        throw new Error("Invalid host control key pin");
      const decoded = Buffer.from(value.contentBase64, "base64");
      if (
        decoded.length > 65_536 ||
        decoded.toString("base64") !== value.contentBase64 ||
        NodeCrypto.createHash("sha256").update(decoded).digest("hex") !== value.sha256 ||
        decoded.includes(Buffer.from("PRIVATE KEY"))
      )
        throw new Error("Invalid host control key pin");
      return { exists: value.exists, contentBase64: value.contentBase64, sha256: value.sha256 };
    };
    if (NodeFS.existsSync(file)) {
      if (NodeFS.lstatSync(file).isSymbolicLink())
        throw new Error("Redirected host control key pin");
      return validate(JSON.parse(NodeFS.readFileSync(file, "utf8")));
    }
    const stdout = await setupStdout(sandbox, "Control-key probe", remoteControlKeyProbeScript());
    const pin = validate(lastJson(stdout));
    try {
      NodeFS.writeFileSync(file, JSON.stringify(pin), { flag: "wx", mode: 0o600 });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
      return validate(JSON.parse(NodeFS.readFileSync(file, "utf8")));
    }
    return pin;
  };
  const cleanupReceipt = (stdout: string): RemoteCleanupReceipt => {
    const line = stdout.split("\n").find((value) => value.startsWith("wiped: "));
    const data = line ? lastJson(line.slice(7)) : undefined;
    if (data?.complete !== true) return { outcome: "deferred" };
    return {
      outcome: "complete",
      removed: Number(data.removed),
      cacheSaved: Number(data.cacheSaved),
      cacheRestored: Number(data.cacheRestored),
      ...(typeof data.cacheEvicted === "number" ? { cacheEvicted: data.cacheEvicted } : {}),
      ...(data.foreignSkipped && typeof data.foreignSkipped === "object"
        ? {
            foreignSkipped: Object.fromEntries(
              Object.entries(data.foreignSkipped).filter(
                ([label, count]) =>
                  /^(?:home|temporary-[01])$/.test(label) &&
                  typeof count === "number" &&
                  Number.isSafeInteger(count) &&
                  count > 0,
              ),
            ) as Readonly<Record<string, number>>,
          }
        : {}),
      ...(data.staleProcessRecord === true ? { staleProcessRecord: true } : {}),
      controlKeysRestored: data.controlKeysRestored === true,
      ...(typeof data.controlKeysSha256 === "string"
        ? { controlKeysSha256: data.controlKeysSha256 }
        : {}),
    };
  };
  const cleanupJob = async (job: RemoteJob, sandbox: string, collectionComplete: boolean) => {
    job.cleanup ??= {};
    // Failed/cancelled/timed-out jobs get a bounded best-effort fetch too.
    // The end wipe is required even if only partial output can be recovered.
    if (!collectionComplete) {
      const attempts = await Promise.allSettled([
        collectLog(job, sandbox, 30_000),
        collectOutputs(job, sandbox, 30_000),
      ]);
      const artifacts = attempts[1];
      collectionComplete =
        completeLogs.has(job.id) && artifacts.status === "fulfilled" && artifacts.value;
    }
    try {
      const pin = await controlPinFor(sandbox);
      const command = remoteJobCleanupScript({
        phase: "end",
        jobId: job.id,
        workdir: NodePath.basename(job.dir),
        cacheKey: cacheKeyFor(job.dir),
        controlKeys: pin,
      });
      job.cleanup.end = {
        ...cleanupReceipt(await setupStdout(sandbox, "End wipe", command)),
        collectionComplete,
      };
    } catch (cause) {
      job.cleanup.end = {
        outcome: "deferred",
        reason: "machine-unavailable",
        error: jobErrorText(cause instanceof Error ? cause.message : String(cause)),
      };
    }
    options.log?.("turnless.remote.cleanup", { id: job.id, ...job.cleanup.end });
  };

  /** `boat scp` a file to the machine, once more after a short pause if it fails. */
  const upload = async (from: string, to: string, signal: AbortSignal, timeoutMs = 120_000) => {
    const send = () => run(["scp", from, to], timeoutMs, signal);
    await send().catch(async () => {
      // A cancelled job's upload isn't tried again.
      signal.throwIfAborted();
      await pause(retryPauseMs);
      await send().catch((cause) => {
        throw new Error(
          `uploading ${NodePath.basename(from)} to the machine failed twice, so nothing ran: ${failure(cause)}`,
          { cause },
        );
      });
    });
  };

  /** What `boat info` says about a machine, asked once more if the first answer has no state. */
  const machineInfo = async (sandbox: string) => {
    const ask = async () => {
      const info = lastJson(await run(["info", sandbox, "--json"]));
      const machine = (info?.sandbox ?? info) as Record<string, unknown> | undefined;
      if (typeof machine?.state !== "string") throw new Error("boat info named no machine state");
      return machine;
    };
    return ask().catch(() => pause(retryPauseMs).then(ask));
  };

  // Whether this boat reports restores (`hydrated`); learned from the first reply that does.
  let reportsHydration = false;
  /** Restore checks of machines this runner resumed or created and hasn't yet seen restored. */
  const unrestored = new Map<string, () => Promise<boolean>>();

  /**
   * A check of whether the machine's home is fully restored. Right after a resume,
   * /home/user is a lazy filesystem that restores the saved disk in the background and then
   * switches to the real disk; writes can fail across that switch. `boat info` shows
   * the previous restore as done until the next one starts. Wait for a new
   * `hydratedAt` or a not-restored reply. A reply without the machine is unreadable: ask again. Only a
   * boat that has never reported `hydrated` has nothing to wait for. The check outlives a
   * job that ends before seeing the restore, so the next job on the warm machine still waits.
   */
  const restoreCheck = (sandbox: string, before?: Record<string, unknown>) => {
    let restoring = false;
    const check = async () => {
      const info = lastJson(await run(["info", sandbox, "--json"]).catch(() => ""));
      const machine = (info?.sandbox ?? info) as Record<string, unknown> | undefined;
      if (typeof machine?.state !== "string") return false;
      if (machine.state === "stopped" || machine.state === "archived") {
        throw new Error(`machine ${sandbox} stopped while its saved files were restoring`);
      }
      let done: boolean;
      if (typeof machine.hydrated !== "boolean")
        done = !reportsHydration && typeof before?.hydrated !== "boolean";
      else {
        reportsHydration = true;
        restoring ||= !machine.hydrated;
        done =
          machine.hydrated && (!before || restoring || machine.hydratedAt !== before.hydratedAt);
      }
      if (done) unrestored.delete(sandbox);
      return done;
    };
    unrestored.set(sandbox, check);
    return check;
  };

  const registry = (): Record<string, { id: string; size: RemoteSize }> => {
    try {
      return JSON.parse(NodeFS.readFileSync(registryPath, "utf8"));
    } catch {
      return {};
    }
  };
  const remember = (product: string, id: string, size: RemoteSize) => {
    NodeFS.mkdirSync(NodePath.dirname(registryPath), { recursive: true });
    NodeFS.writeFileSync(
      registryPath,
      JSON.stringify({ ...registry(), [product]: { id, size } }, null, 2),
    );
  };
  const save = (job: RemoteJob) => {
    NodeFS.mkdirSync(job.outputDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(job.outputDir, "job.json"), jobFileText(job));
  };

  const collectLog = async (
    job: RemoteJob,
    sandbox: string,
    timeoutMs = 120_000,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    const file = NodePath.join(job.outputDir, "log.txt");
    const transferred = await run(
      ["scp", `${sandbox}:${REMOTE_HOME}/work/.log-${job.id}`, file],
      timeoutMs,
      signal,
    ).then(
      () => true,
      () => false,
    );
    if (transferred) completeLogs.add(job.id);
    try {
      if (NodeFS.statSync(file).size > 0) return true;
    } catch {
      // A missing remote log is expected when its machine vanished; keep the last checkpoint.
    }
    if (job.liveTail) {
      NodeFS.mkdirSync(job.outputDir, { recursive: true });
      NodeFS.writeFileSync(file, job.liveTail);
      return true;
    }
    return false;
  };

  const collectOutputs = async (
    job: RemoteJob,
    sandbox: string,
    timeoutMs = 600_000,
    signal?: AbortSignal,
  ) => {
    let complete = true;
    const workdir = NodePath.basename(job.dir);
    for (const path of job.requestedOutputs ?? []) {
      try {
        const target = NodePath.join(job.outputDir, "outputs", path);
        NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
        await run(
          ["scp", "-r", `${sandbox}:${REMOTE_HOME}/work/${workdir}/${path}`, target],
          timeoutMs,
          signal,
        );
      } catch {
        complete = false;
      }
    }
    return complete;
  };

  const stopMachine = (sandbox: string) => {
    const pending = stopping.get(sandbox);
    if (pending) return pending;
    // Keep the stop operation identity. A provider may later report the machine as
    // ready again because another actor resumed it after this specific stop completed.
    // A bare successful CLI exit is not enough to distinguish that from a stale UP read.
    const stopped = (async () => {
      let requestStdout = "";
      let requestStderr = "";
      let request: Record<string, unknown> | undefined;
      let cliExitCode: number | undefined;
      let requestFailed = false;
      let diagnostic: RemoteStopEvidence["diagnostic"];
      try {
        // Boat 1.0.42 accepts normal asynchronous stops with --json; --no-wait is
        // unsupported here. Poll the exact operation returned by this command.
        const requested = await runCaptured(["stop", sandbox, "--json"], 300_000);
        requestStdout = requested.stdout;
        requestStderr = requested.stderr;
        request = lastJson(requestStdout);
      } catch (cause) {
        const failure = cause as {
          readonly stdout?: unknown;
          readonly stderr?: unknown;
          readonly code?: unknown;
          readonly exitCode?: unknown;
        };
        requestFailed = true;
        requestStdout = typeof failure.stdout === "string" ? failure.stdout : "";
        requestStderr = typeof failure.stderr === "string" ? failure.stderr : "";
        request = lastJson(requestStdout) ?? lastJson(requestStderr);
        cliExitCode = typeof failure.exitCode === "number" ? failure.exitCode
          : typeof failure.code === "number" ? failure.code : undefined;
        diagnostic = /unexpected argument\s+--[a-z0-9-]+/i.test(requestStderr)
          ? "unsupported-argument"
          : "cli-error";
      }
      const stopId = operationIdFrom(request);
      const requestStatus = stopStatusFrom(request);
      const requestEvidence = {
        ...(typeof requestStatus === "string" ? { requestStatus } : {}),
        ...(cliExitCode === undefined ? {} : { cliExitCode }),
        stdoutBytes: Buffer.byteLength(requestStdout),
        stderrBytes: Buffer.byteLength(requestStderr),
      };
      if (!stopId) {
        return {
          evidence: {
            requestOutcome: requestFailed ? ("uncertain" as const) : ("failed" as const),
            ...requestEvidence,
            diagnostic: diagnostic ?? "missing-operation-id",
          },
        };
      }
      const deadline = Date.now() + settleLimitMs;
      let statusStdout = "";
      let statusStderr = "";
      let statusCliExitCode: number | undefined;
      let lastStatus: Record<string, unknown> | undefined;
      let statusDiagnostic: RemoteStopEvidence["diagnostic"];
      do {
        try {
          const result = await runCaptured(["stop", sandbox, "--status", stopId, "--json"], 15_000);
          statusStdout = result.stdout;
          statusStderr = result.stderr;
          lastStatus = lastJson(statusStdout);
          statusDiagnostic = undefined;
          const currentStatus = stopStatusFrom(lastStatus);
          if (currentStatus === "completed") {
            const nested = lastStatus?.stop ?? lastStatus?.operation;
            const operation =
              nested && typeof nested === "object"
                ? (nested as Record<string, unknown>)
                : lastStatus;
            const completionTime =
              typeof operation?.completedAt === "string"
                ? operation.completedAt
                : operation?.endedAt;
            const completedAt =
              typeof completionTime === "string" ? Date.parse(completionTime) : NaN;
            return {
              operationId: stopId,
              ...(Number.isFinite(completedAt) ? { completedAt } : {}),
              evidence: {
                requestOutcome: "accepted" as const,
                operationId: stopId,
                ...requestEvidence,
                terminalStatus: "completed",
                ...(typeof completionTime === "string" ? { completedAt: completionTime } : {}),
                stdoutBytes: requestEvidence.stdoutBytes + Buffer.byteLength(statusStdout),
                stderrBytes: requestEvidence.stderrBytes + Buffer.byteLength(statusStderr),
                ...(requestFailed && diagnostic ? { diagnostic } : {}),
              },
            };
          }
          if (currentStatus === "failing" || currentStatus === "superseded") {
            return {
              operationId: stopId,
              evidence: {
                requestOutcome: "uncertain" as const,
                operationId: stopId,
                ...requestEvidence,
                terminalStatus: currentStatus,
                stdoutBytes: requestEvidence.stdoutBytes + Buffer.byteLength(statusStdout),
                stderrBytes: requestEvidence.stderrBytes + Buffer.byteLength(statusStderr),
                diagnostic: "cli-error" as const,
              },
            };
          }
        } catch (cause) {
          const failure = cause as {
            readonly stdout?: unknown;
            readonly stderr?: unknown;
            readonly code?: unknown;
            readonly exitCode?: unknown;
          };
          statusStdout = typeof failure.stdout === "string" ? failure.stdout : "";
          statusStderr = typeof failure.stderr === "string" ? failure.stderr : "";
          lastStatus = lastJson(statusStdout) ?? lastJson(statusStderr);
          statusCliExitCode = typeof failure.exitCode === "number" ? failure.exitCode
            : typeof failure.code === "number" ? failure.code : undefined;
          statusDiagnostic = /unexpected argument\s+--[a-z0-9-]+/i.test(statusStderr)
            ? "unsupported-argument"
            : "cli-error";
        }
        await pause(hydrationPollMs);
      } while (Date.now() < deadline);
      const terminalStatus = stopStatusFrom(lastStatus);
      const finalDiagnostic = statusDiagnostic ?? diagnostic;
      return {
        operationId: stopId,
        evidence: {
          requestOutcome: "uncertain" as const,
          operationId: stopId,
          ...requestEvidence,
          ...(typeof terminalStatus === "string" ? { terminalStatus } : {}),
          ...(statusCliExitCode === undefined ? {} : { cliExitCode: statusCliExitCode }),
          stdoutBytes: requestEvidence.stdoutBytes + Buffer.byteLength(statusStdout),
          stderrBytes: requestEvidence.stderrBytes + Buffer.byteLength(statusStderr),
          ...(finalDiagnostic === undefined ? {} : { diagnostic: finalDiagnostic }),
        },
      };
    })();
    stopping.set(sandbox, stopped);
    return stopped;
  };

  const reconcileStop = async (sandbox: string, job?: RemoteJob) => {
    const pending = stopping.get(sandbox);
    if (!pending) return;
    let stop = await pending;
    let retriedUnidentifiedStop = false;
    // This pending stop belongs to the previous job. Keep it distinct so its
    // timestamp is not presented as this job's own stop time.
    if (job) job.priorStopEvidence = {
      ...stop.evidence,
      settlement: stop.evidence.terminalStatus === "completed" ? "confirmed_stopped" : "uncertain",
    };
    let deadline = Date.now() + settleLimitMs;
    do {
      let notFound = false;
      const machine = await machineInfo(sandbox).catch((cause: unknown) => {
        const reply = resumeReply(cause);
        notFound = reply?.event === "error" && reply.status === 404 && reply.code === "not_found";
        return undefined;
      });
      if (notFound) {
        stopping.delete(sandbox);
        if (job) job.priorStopEvidence = {
          ...stop.evidence,
          settlement: "confirmed_stopped",
          observedState: "absent",
          settlementReason: "machine-info-not-found",
        };
        return;
      }
      if (machine?.state === "stopped" || machine?.state === "archived") {
        stopping.delete(sandbox);
        return;
      }
      if (stop.evidence.requestOutcome === "failed" || !stop.operationId) {
        // A failed CLI call without an operation id used to poison the cached
        // promise forever. For our still-up machine, retry the idempotent stop
        // once, then require its normal operation/status confirmation.
        if (!stop.operationId && !retriedUnidentifiedStop && machine && UP.has(String(machine.state))) {
          retriedUnidentifiedStop = true;
          stopping.delete(sandbox);
          stop = await stopMachine(sandbox);
          if (job) job.priorStopEvidence = {
            ...stop.evidence,
            settlement: stop.evidence.terminalStatus === "completed" ? "confirmed_stopped" : "uncertain",
          };
          // The retry may consume the original window. Give its returned stop
          // evidence a full verification window before failing the job closed.
          deadline = Date.now() + settleLimitMs;
          continue;
        }
        throw new Error(
          `The previous machine stop is unconfirmed; its request could not be confirmed (${stop.evidence.diagnostic ?? "unknown stop error"}; stderr ${stop.evidence.stderrBytes} bytes). No new machine was created.`,
        );
      }
      // Only accept a currently usable machine when Boat proves this exact stop
      // operation completed and the hydrated disk belongs to a later resume. This
      // avoids both the stale-`stopping` deadlock and accepting an UP read while a
      // stop is still in flight.
      const hydratedAt = typeof machine?.hydratedAt === "string" ? Date.parse(machine.hydratedAt) : NaN;
      const lastStopCompletedAt = typeof machine?.lastStopCompletedAt === "string"
        ? Date.parse(machine.lastStopCompletedAt)
        : NaN;
      const completedAt = stop.completedAt ?? (
        stop.operationId !== undefined && machine?.lastStop === stop.operationId && Number.isFinite(lastStopCompletedAt)
          ? lastStopCompletedAt
          : undefined
      );
      if (
        completedAt !== undefined &&
        machine && UP.has(String(machine.state)) &&
        machine.hydrated === true && Number.isFinite(hydratedAt) && hydratedAt > completedAt
      ) {
        stopping.delete(sandbox);
        return;
      }
      await pause(hydrationPollMs);
    } while (Date.now() < deadline);
    throw new Error(
      "The previous machine stop is unconfirmed; this job has not launched. Reconcile its stop before starting another job.",
    );
  };

  const recordJobStop = (job: RemoteJob, evidence: RemoteStopEvidence) => {
    job.stopEvidence = {
      ...evidence,
      settlement: evidence.terminalStatus === "completed" ? "confirmed_stopped" : "uncertain",
    };
    save(job);
  };

  /** Drops a machine from the cache, so no job resumes it again. */
  const forgetMachine = (sandbox: string) => {
    const all = registry();
    let changed = false;
    for (const [product, cached] of Object.entries(all)) {
      if (cached.id === sandbox) {
        delete all[product];
        changed = true;
      }
    }
    if (changed) {
      NodeFS.mkdirSync(NodePath.dirname(registryPath), { recursive: true });
      NodeFS.writeFileSync(registryPath, JSON.stringify(all, null, 2));
    }
  };

  /** A machine whose restore did not finish must not be handed to the next job as a warm cache. */
  const retireRestoringMachine = async (job: RemoteJob, sandbox: string) => {
    const stop = await stopMachine(sandbox);
    recordJobStop(job, stop.evidence);
    const deadline = Date.now() + settleLimitMs;
    do {
      const machine = await machineInfo(sandbox).catch(() => undefined);
      if (machine?.state === "stopped" || machine?.state === "archived") {
        stopping.delete(sandbox);
        return;
      }
      await pause(hydrationPollMs);
    } while (Date.now() < deadline);
    throw new Error(
      "the incomplete-restore machine's stop is not confirmed; it is no longer cached, so no job resumes it",
    );
  };

  const stopLater = (sandbox: string, job: RemoteJob) => {
    clearTimeout(warm.get(sandbox));
    const timer = setTimeout(() => {
      warm.delete(sandbox);
      void stopMachine(sandbox)
        .then((stop) => recordJobStop(job, stop.evidence))
        .catch(() =>
          recordJobStop(job, {
            requestOutcome: "uncertain",
            settlement: "uncertain",
            diagnostic: "cli-error",
            stdoutBytes: 0,
            stderrBytes: 0,
          }),
        );
    }, idleStopMs);
    timer.unref?.();
    warm.set(sandbox, timer);
  };

  // A previous app session may have left machines up; stop them so they don't idle.
  // Jobs wait for this, so it never stops a machine a new job just took.
  const leftoversStopped = Promise.all(
    Object.values(registry()).map(async ({ id }) => {
      if (protectedMachines.has(id)) return;
      const info = lastJson(await run(["info", id, "--json"]).catch(() => ""));
      const state = String(((info?.sandbox ?? info) as Record<string, unknown> | undefined)?.state);
      if (UP.has(state)) await stopMachine(id);
    }),
  ).catch(() => undefined);

  /**
   * Resume the product's stopped machine, or create one with no stored secrets. The machine
   * comes with its restore check (see `restoreCheck`); a resumed one's compares with what
   * `boat info` said before the resume.
   */
  const machineFor = async (
    job: RemoteJob,
    timeoutMinutes: number,
    forceFresh = false,
  ): Promise<{ id: string; restored: () => Promise<boolean> }> => {
    const throwIfCancelled = () => {
      const by = cancelled.get(job.id);
      if (by) throw new Error(`cancelled by ${by}; the machine was stopped`);
    };
    throwIfCancelled();
    // One machine per product and size, so switching sizes keeps both caches.
    const all = registry();
    const legacy = all[job.product];
    const known = !forceFresh && (
      all[`${job.product}:${job.size}`] ?? (legacy?.size === job.size ? legacy : undefined)
    );
    if (known) {
      // Keep the machine attached to the job even if restoring it fails before machineFor returns.
      job.sandboxId = known.id;
      // Still warm from the last job: take it before its stop timer fires.
      clearTimeout(warm.get(known.id));
      warm.delete(known.id);
      // Outside the fallback-to-new-machine catch: an unresolved stop is not a missing machine.
      await reconcileStop(known.id, job);
      throwIfCancelled();
      let stuck: string | undefined;
      try {
        let sandbox = await machineInfo(known.id);
        // Still stopping (the idle stop) or coming up: it's ours, so wait for it to settle
        // rather than make a second machine and strand this one with its caches.
        for (
          const settleBy = Date.now() + settleLimitMs;
          !SETTLED.has(String(sandbox.state)) && Date.now() < settleBy;
          sandbox = await machineInfo(known.id)
        )
          await pause(hydrationPollMs);
        if (typeof sandbox.hydrated === "boolean") reportsHydration = true;
        const state = String(sandbox.state);
        if (!SETTLED.has(state)) stuck = state;
        if (state === "stopped" || state === "archived") {
          const snapshotPayload = await run(
            ["snapshots", known.id, "--json", "--all"],
            120_000,
          ).then(lastJson, () => undefined);
          const oversizedBase = oversizedCachedSnapshotBase(snapshotPayload);
          if (oversizedBase) {
            job.restoreCacheBypass = { reason: "oversized-snapshot-base", ...oversizedBase };
            job.step = "Cached saved files exceed reuse limits; using a fresh machine";
            save(job);
          } else {
            throwIfCancelled();
            let reply: Record<string, unknown> | undefined;
            try {
              const result = await runCaptured(
                ["resume", known.id, "--json", "--no-wait"],
                120_000,
              );
              reply = lastJson(result.stdout);
            } catch (cause) {
              reply = resumeReply(cause);
            }
            const resumeEvidence = safeResumeEvidence(reply);
            if (resumeEvidence) job.resumeEvidence = resumeEvidence;
            else delete job.resumeEvidence;
            const accepted = reply?.event === "accepted" && reply?.status === "resuming";
            if (!accepted && !resumeWasDefinitelyRejected(reply)) {
              // A CLI error may still mean the provider accepted the operation. Inspect only the
              // same machine; never infer rejection or create a replacement from missing evidence.
              const observed = await machineInfo(known.id).catch(() => undefined);
              if (observed && UP.has(String(observed.state))) {
                // Already up on reply ("running"): boat may start no new restore, so a later
                // `hydratedAt` never comes (jobs have sat 5+ minutes). Trust `hydrated`;
                // the prep script still waits for the home to leave its lazy mount.
                const restored = reply?.event === "accepted" && reply?.status === "running"
                  ? restoreCheck(known.id)
                  : restoreCheck(known.id, observed);
                throwIfCancelled();
                return { id: known.id, restored };
              }
              job.uncertainOperation = {
                outcome: "uncertain",
                operation: "resume",
                machineId: known.id,
                ...(job.resumeEvidence ? { evidence: job.resumeEvidence } : {}),
              };
              throw new UncertainMachineResume(known.id);
            }
            if (resumeWasDefinitelyRejected(reply)) throw new Error(`boat rejected resume of machine ${known.id}`);
            const resumed = await waitForResumedMachine(known.id, sandbox);
            throwIfCancelled();
            if (!UP.has(String(resumed.state))) {
              job.uncertainOperation = {
                outcome: "uncertain",
                operation: "resume",
                machineId: known.id,
                ...(job.resumeEvidence ? { evidence: job.resumeEvidence } : {}),
              };
              throw new UncertainMachineResume(known.id);
            }
            return { id: known.id, restored: restoreCheck(known.id, resumed) };
          }
        }
        if (UP.has(state))
          return { id: known.id, restored: unrestored.get(known.id) ?? restoreCheck(known.id) };
      } catch {
        throwIfCancelled();
        // A timed-out resume is not evidence that the old machine is gone.
        if (job.uncertainOperation?.operation === "resume") throw new UncertainMachineResume(job.uncertainOperation.machineId);
        // Gone, or unreadable twice before a resume: make a new one.
      }
      if (stuck)
        throw new Error(
          `the ${job.product} machine has been ${stuck} for ${Math.round(settleLimitMs / 60_000)} minutes, so nothing ran; run the job again`,
        );
    }
    let created: Record<string, unknown> | undefined;
    try {
      created = lastJson(
        await run(
          [
            "new",
            "--no-env",
            "--json",
            "--type",
            job.size,
            "--ttl",
            String((timeoutMinutes + 20) * 60),
          ],
          600_000,
        ),
      );
    } catch (cause) {
      // With --json, boat writes its refusal to stdout and nothing to stderr, so the exec
      // error alone says only "Command failed"; name boat's own reason.
      throw new Error(`boat couldn't create a ${job.size} machine: ${boatNewFailure(cause, resumeReply(cause))}`);
    }
    const id = typeof created?.id === "string" ? created.id : undefined;
    if (!id) throw new Error("boat didn't return a machine id");
    remember(`${job.product}:${job.size}`, id, job.size);
    return { id, restored: restoreCheck(id) };
  };

  const execute = async (job: RemoteJob, request: RemoteJobRequest) => {
    const timeoutMinutes = Math.min(Math.max(request.timeoutMinutes ?? 60, 1), 180);
    const workdir = NodePath.basename(job.dir);
    const scratch = NodePath.join(job.outputDir, "upload");
    let sandbox: string | undefined;
    let restoreCleanupAttempted = false;
    let restoreCompleted = false;
    let finalState: "done" | "failed" = "failed";
    let outputsCollected = (request.get?.length ?? 0) === 0;
    let packed = false;
    const abort = new AbortController();
    aborts.set(job.id, abort);
    const cancelledError = () =>
      new Error(`cancelled by ${cancelled.get(job.id)}; the machine was stopped`);
    // A cancel is checked between steps; an upload or folder prep it lands in ends at once.
    const live = () => {
      if (cancelled.has(job.id)) throw cancelledError();
    };
    try {
      // Inside the try: a folder that can't be made fails this job, not the queue.
      NodeFS.mkdirSync(scratch, { recursive: true });
      const step = (text: string) => {
        job.step = text;
        save(job);
      };
      job.state = "starting";
      step("Packing the folder");
      // What to upload: git's view when the folder is a repository's root (tracked and
      // new files, minus ignored ones); otherwise every file in it, e.g. a packet folder
      // inside an outer repo that ignores it.
      const listAll = async (cwd: string) =>
        (await exec("find", [".", "-type", "f"], { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout
          .split("\n")
          .map((file) => file.replace(/^\.\//, ""));
      const top = await exec("git", ["-C", job.dir, "rev-parse", "--show-toplevel"])
        .then(({ stdout }) => NodeFS.realpathSync(stdout.trim()))
        .catch(() => undefined);
      let files: ReadonlyArray<string> =
        top === NodeFS.realpathSync(job.dir)
          ? (
              await exec("git", ["-C", job.dir, "ls-files", "-co", "--exclude-standard"], {
                maxBuffer: 64 * 1024 * 1024,
              })
            ).stdout.split("\n")
          : await listAll(job.dir);
      // Paths asked for by name are uploaded even if git ignores them (large fixtures).
      for (const extra of request.include ?? []) {
        const at = NodePath.join(job.dir, extra);
        if (!inside(at, job.dir) || !NodeFS.existsSync(at)) continue;
        files = [
          ...files,
          ...(NodeFS.statSync(at).isDirectory()
            ? (await listAll(at)).map((file) => NodePath.join(extra, file))
            : [extra]),
        ];
      }
      const list = uploadList(files);
      const listPath = NodePath.join(scratch, "files.txt");
      NodeFS.writeFileSync(listPath, list.join("\n"));
      const archive = NodePath.join(scratch, "source.tgz");
      try {
        await exec("tar", ["--no-xattrs", "-czf", archive, "-C", job.dir, "-T", listPath], {
          env: { ...process.env, COPYFILE_DISABLE: "1" },
          maxBuffer: 16 * 1024 * 1024,
        });
      } finally {
        packed = true;
        packedNow(request, job.id);
      }
      const script = NodePath.join(scratch, `run-${job.id}.sh`);
      NodeFS.writeFileSync(script, remoteRunScript(job.id, workdir, request.command));
      const prep = NodePath.join(scratch, `prep-${job.id}.sh`);
      const remoteArchive = `${REMOTE_UPLOADS}/turnless-src-${job.id}.tgz`;
      const remoteScript = `${REMOTE_UPLOADS}/turnless-run-${job.id}.sh`;
      const remotePrep = `${REMOTE_UPLOADS}/turnless-prep-${job.id}.sh`;

      const megabytes = Math.max(1, Math.round(NodeFS.statSync(archive).size / 1_048_576));
      live();
      step(`Getting the ${job.size} machine ready (a new one takes a few minutes)`);
      // A stop requested while this runner initialized may still be pending at
      // Boat. Bound that wait, and if it expires use an isolated fresh machine
      // without resuming or otherwise touching the cached machine.
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const leftovers = await Promise.race([
        leftoversStopped.then(() => true),
        new Promise<boolean>((resolve) => {
          waitTimer = setTimeout(() => resolve(false), leftoversWaitMs);
        }),
        new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(cancelledError());
          if (abort.signal.aborted) onAbort();
          else abort.signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]).finally(() => {
        if (waitTimer) clearTimeout(waitTimer);
        if (onAbort) abort.signal.removeEventListener("abort", onAbort);
      });
      live();
      const forceFresh = !leftovers;
      if (forceFresh) step("Cached machine stop is still pending; using a fresh isolated machine");
      const machine = await machineFor(job, timeoutMinutes, forceFresh);
      sandbox = machine.id;
      job.sandboxId = sandbox;
      live();
      // The root disk takes uploads at once, while a resumed machine's home still restores.
      step(`Uploading ${list.length} files (${megabytes} MB)`);
      await upload(archive, `${sandbox}:${remoteArchive}`, abort.signal, 600_000);
      await upload(script, `${sandbox}:${remoteScript}`, abort.signal);
      const giveUp = Date.now() + hydrationLimitMs;
      for (;;) {
        live();
        if (await machine.restored()) {
          restoreCompleted = true;
          break;
        }
        if (Date.now() >= giveUp)
          throw new MachineRestoreTimeout(sandbox, Math.round(hydrationLimitMs / 60_000));
        step("Restoring the machine's saved files");
        await pause(hydrationPollMs);
      }
      live();
      const pin = await controlPinFor(sandbox);
      NodeFS.writeFileSync(
        prep,
        remotePrepScript(
          job.id,
          workdir,
          REMOTE_UPLOADS,
          { cacheKey: cacheKeyFor(job.dir), controlKeys: pin },
          request.macOnlyHosts && boatMacSiteBlockScript(request.macOnlyHosts),
        ),
      );
      await upload(prep, `${sandbox}:${remotePrep}`, abort.signal);
      live();
      step("Unpacking on the machine");
      // Pruning old folders can take minutes. 600 s is the longest `boat exec` accepts.
      const prepReply = await run(
        ["exec", sandbox, "--json", "--timeout", "600", "--", "bash", remotePrep],
        620_000,
        abort.signal,
      ).then(
        lastJson,
        (cause) => lastJson(String(cause?.stdout ?? "")) ?? { stderr: failure(cause) },
      );
      const prepared = /^prepared: (.*)$/m.exec(String(prepReply?.stdout ?? ""))?.[1];
      if (prepared === undefined) {
        const said = String(
          prepReply?.stderr || prepReply?.stdout || prepReply?.error || "no output",
        )
          .trim()
          .split("\n");
        throw new Error(
          `readying the folder on the machine failed, so nothing ran: ${said.slice(-2).join(" ").slice(0, 300)}`,
        );
      }
      job.prepared = prepared;
      job.cleanup = { start: cleanupReceipt(String(prepReply?.stdout ?? "")) };
      live();
      step("Starting the command on the machine");
      const attemptedAt = new Date().toISOString();
      job.launch = launchReceipt(attemptedAt, "", "");
      const saveLaunch = () => {
        NodeFS.writeFileSync(
          NodePath.join(job.outputDir, "launch.json"),
          JSON.stringify(job.launch, null, 2),
          { mode: 0o600 },
        );
        save(job);
      };
      saveLaunch();
      try {
        const { stdout, stderr } = await runCaptured([
          "exec",
          sandbox,
          "--json",
          "--detach",
          "--",
          "bash",
          remoteScript,
        ]);
        job.launch = launchReceipt(attemptedAt, stdout, stderr, 0);
      } catch (cause) {
        const failure = cause as { stdout?: unknown; stderr?: unknown; code?: unknown };
        job.launch = launchReceipt(
          attemptedAt,
          typeof failure.stdout === "string" ? failure.stdout : "",
          typeof failure.stderr === "string" ? failure.stderr : "",
          typeof failure.code === "number" ? failure.code : undefined,
        );
      }
      saveLaunch();
      if (job.launch.outcome !== "accepted") {
        // A transport failure can follow a successful native launch. Collect evidence, never retry it.
        await run([
          "scp",
          `${sandbox}:${REMOTE_HOME}/work/.log-${job.id}`,
          NodePath.join(job.outputDir, "log.txt"),
        ]).catch(() => undefined);
        throw new Error(
          job.launch.outcome === "rejected"
            ? "The provider rejected the launch before starting the command; see launch.json."
            : "The command launch is unconfirmed; see launch.json and reconcile the remote job before retrying.",
        );
      }
      job.state = "running";
      delete job.step;
      job.startedAt = new Date().toISOString();
      save(job);

      const deadline = remoteResultDeadline(Date.now(), timeoutMinutes);
      let done: string | undefined;
      while (Date.now() < deadline && !cancelled.has(job.id)) {
        await pause(pollMs);
        // One call reads the done marker and the log's tail, so remote.get can show progress.
        const reply = await remoteStdout(sandbox, [
          `cat ${REMOTE_HOME}/work/.done-${job.id} 2>/dev/null; echo @@TAIL@@; tail -n 30 ${REMOTE_HOME}/work/.log-${job.id} 2>/dev/null`,
        ]).catch(() => undefined);
        if (reply === undefined) continue;
        const [head = "", tail = ""] = reply.split("@@TAIL@@\n");
        checkpointRemoteLog(job, tail);
        save(job);
        done = head.trim();
        if (/^\d+ \d+$/.test(done)) break;
        done = undefined;
      }
      if (cancelled.has(job.id)) {
        await run([
          "scp",
          `${sandbox}:${REMOTE_HOME}/work/.log-${job.id}`,
          NodePath.join(job.outputDir, "log.txt"),
        ]).catch(() => undefined);
        throw cancelledError();
      }
      const logCollected = await collectLog(job, sandbox, 120_000, abort.signal);
      if (!done) {
        const machine = await observeEphemeralComputerMachineById(sandbox, {
          boat,
          environment: options.environment ?? process.env,
        }).then(
          (observation) => observation.state,
          () => undefined,
        );
        throw new Error(missingRemoteResultMessage(timeoutMinutes, machine, logCollected));
      }
      const [code, seconds] = done.split(" ").map(Number);
      outputsCollected = await collectOutputs(job, sandbox, 600_000, abort.signal);
      job.exitCode = code ?? -1;
      job.seconds = seconds ?? 0;
      if (!outputsCollected || !completeLogs.has(job.id))
        throw new Error(
          "Output collection was incomplete; recovered partial output is kept locally and end cleanup will still be attempted.",
        );
      finalState = "done";
    } catch (cause) {
      // Packing never finished: the upload-only paths go now, as they would have after it.
      if (!packed) packedNow(request, job.id);
      // A cancel that cut an upload or the folder prep short says so, not what it broke.
      const reason = cancelled.has(job.id) ? cancelledError() : cause;
      // remote.cancel already wrote "cancelled by <seat>" when it ended the job.
      if (!cancelled.has(job.id) || !job.error || job.error === `cancelled by ${cancelled.get(job.id)}`)
        job.error = jobErrorText(reason instanceof Error ? reason.message : String(reason));
      if (sandbox && !restoreCompleted) {
        // The job ends failed now and frees its slot; the machine is stopped in the
        // background and never handed to the next job (see machineFor).
        // It leaves the cache at once, so the next job makes a fresh machine instead
        // of waiting on this one's stop.
        restoreCleanupAttempted = true;
        forgetMachine(sandbox);
        unrestored.delete(sandbox);
        void retireRestoringMachine(job, sandbox).catch((cleanupCause: unknown) => {
          const cleanup = cleanupCause instanceof Error ? cleanupCause.message : String(cleanupCause);
          job.error = jobErrorText(
            `${(job.error ?? "").replace("the machine was stopped", "the machine stop is unconfirmed")}; ${cleanup}`,
          );
          save(job);
        });
      }
    } finally {
      try {
      job.endedAt ??= new Date().toISOString();
      // A cancelled job stops its machine now; otherwise it stays warm for the next job.
      const machineToCleanUp = sandbox ?? job.sandboxId;
      if (machineToCleanUp && restoreCompleted && !restoreCleanupAttempted)
        await cleanupJob(
          job,
          machineToCleanUp,
          !job.launch ||
            job.launch.outcome === "rejected" ||
            (outputsCollected && completeLogs.has(job.id)),
        );
      if (
        machineToCleanUp &&
        (cancelled.has(job.id) ||
          finalState === "failed" ||
          job.cleanup?.end?.outcome === "deferred") &&
        !restoreCleanupAttempted
      ) {
        try {
          const stop = await stopMachine(machineToCleanUp);
          recordJobStop(job, stop.evidence);
        } catch {
          recordJobStop(job, {
            requestOutcome: "uncertain",
            settlement: "uncertain",
            diagnostic: "cli-error",
            stdoutBytes: 0,
            stderrBytes: 0,
          });
        }
      } else if (machineToCleanUp && !restoreCleanupAttempted) stopLater(machineToCleanUp, job);
      if (cancelled.has(job.id) && job.stopEvidence?.settlement === "uncertain")
        job.error = jobErrorText((job.error ?? `cancelled by ${cancelled.get(job.id)}`).replace("the machine was stopped", "the machine stop is unconfirmed"));
      job.state = cancelled.has(job.id) ? "failed" : finalState;
      NodeFS.rmSync(scratch, { recursive: true, force: true });
      save(job);
      options.log?.("turnless.remote.job", {
        id: job.id,
        product: job.product,
        state: job.state,
        exitCode: job.exitCode,
        seconds: job.seconds,
        prepared: job.prepared,
      });
      } finally { aborts.delete(job.id); }
    }
  };

  const pump = () => {
    while (queue.length > 0) {
      const next = queue.shift()!;
      void execute(next.job, next.request).finally(() => {
        pump();
      });
    }
  };

  return {
    start(request: RemoteJobRequest, requestedBy: string, workspace: string): RemoteJob {
      if (reconcilingProducts.has(request.product))
        throw new Error("This remote slot is being reconciled; try again when it finishes.");
      const directory = uploadDirectoryAdmission(
        request.dir,
        options.dataRoot,
        options.environment?.HOME,
      );
      if (!directory.allowed) throw new Error(directory.detail);
      if (!NAME.test(request.product))
        throw new Error("product must be a short lowercase name like 'my-app'");
      if (!NodeFS.existsSync(boat)) throw new Error("The boat CLI isn't installed on this Mac.");
      if (!NodeFS.statSync(request.dir, { throwIfNoEntry: false })?.isDirectory())
        throw new Error("dir must be an existing folder");
      const busy = [...jobs.values()].find(
        (job) =>
          job.product === request.product && (["queued", "starting", "running"].includes(job.state) || aborts.has(job.id)),
      );
      if (busy) {
        if (aborts.has(busy.id) && (busy.state === "failed" || busy.state === "done"))
          throw new Error(`${request.product} remote slot is held by job ${busy.id}; its cleanup is still running. Wait for cleanup to finish.`);
        const when = busy.startedAt ?? busy.createdAt;
        const whenLabel = busy.startedAt ? "started" : "created";
        throw new Error(
          `${request.product} remote slot is held by job ${busy.id} (requesting seat ${busy.requestedBy}, state ${busy.state}, ${whenLabel} ${when}); your request from seat ${requestedBy} cannot start until it ends.`,
        );
      }
      const id = `rj-${new Date()
        .toISOString()
        .replace(/[-:T.Z]/g, "")
        .slice(0, 14)}-${NodeCrypto.randomBytes(3).toString("hex")}`;
      const job: RemoteJob = {
        id,
        product: request.product,
        dir: request.dir,
        command: request.command,
        size: request.size ?? "default",
        ...(request.get ? { requestedOutputs: [...request.get] } : {}),
        timeoutMinutes: Math.min(Math.max(request.timeoutMinutes ?? 60, 1), 180),
        requestedBy,
        ownerPid: process.pid,
        createdAt: new Date().toISOString(),
        state: "queued",
        outputDir: workspacePath(workspace, "work", "remote", id),
      };
      jobs.set(id, job);
      save(job);
      if ((request.removeAfterPacking?.length ?? 0) > 0) unpacked.set(id, NodePath.resolve(request.dir));
      queue.push({ job, request });
      pump();
      return job;
    },
    get(id: string): RemoteJob | undefined {
      const job = jobs.get(id);
      return job && (job.state === "failed" || job.state === "done") && aborts.has(id)
        ? { ...job, cleanupPending: true }
        : job;
    },
    /** Retire only the cache mapping of an uncertain resume after a confirmed stop. */
    async reconcileResume(saved: RemoteJob): Promise<{ machineId: string; retired: boolean }> {
      const id = saved.sandboxId;
      if (saved.state !== "failed" || !id || saved.uncertainOperation?.operation !== "resume" || saved.uncertainOperation.machineId !== id)
        throw new Error("This job has no failed, uncertain machine resume to reconcile.");
      if (protectedMachines.has(id)) throw new Error("The machine may belong to a recovered job; no slot was retired.");
      const busy = [...jobs.values()].find((job) =>
        (job.product === saved.product || job.sandboxId === id) && (["queued", "starting", "running"].includes(job.state) || aborts.has(job.id)));
      if (busy && aborts.has(busy.id) && (busy.state === "failed" || busy.state === "done"))
        throw new Error("The remote slot is busy; its cleanup is still running.");
      if (reconcilingProducts.has(saved.product) || busy)
        throw new Error("The remote slot is busy; wait for its job to finish.");
      reconcilingProducts.add(saved.product);
      try {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const leftoversDone = await Promise.race([
          leftoversStopped.then(() => true),
          new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), leftoversWaitMs); }),
        ]).finally(() => { if (timer) clearTimeout(timer); });
        if (!leftoversDone) throw new Error("Startup machine cleanup is still pending; no slot was retired.");
        const key = `${saved.product}:${saved.size}`;
        const all = registry();
        const entry = all[key] ?? (all[saved.product]?.size === saved.size ? all[saved.product] : undefined);
        if (!entry || entry.id !== id) throw new Error("The cached machine changed; no slot was retired.");
        if (Object.entries(all).some(([slot, cached]) => cached.id === id && slot !== key && slot !== saved.product))
          throw new Error("The cached machine is shared by another slot; no slot was retired.");
        clearTimeout(warm.get(id));
        warm.delete(id);
        await reconcileStop(id);
        const stop: { readonly evidence: RemoteStopEvidence } = await stopMachine(id);
        stopping.delete(id);
        const e = stop.evidence;
        const safeStatus = (value: string | undefined) => value && new Set(["pending", "in_progress", "completed", "failing", "superseded", "accepted", "rejected"]).has(value) ? value : undefined;
        const readState = async (): Promise<NonNullable<RemoteJob["reconcileStopEvidence"]>["observedState"]> => {
          const value = await machineInfo(id).then((m) => m.state, () => undefined);
          return value === "stopped" || value === "archived" || value === "ready" || value === "running" || value === "starting" || value === "resuming" || value === "stopping" ? value : value === undefined ? "unknown" : "other";
        };
        let observed = await readState();
        const first = observed;
        if (!e.operationId && (first === "stopped" || first === "archived")) {
          await pause(hydrationPollMs);
          observed = await readState();
        }
        const status = safeStatus(e.requestStatus), terminal = safeStatus(e.terminalStatus);
        saved.reconcileStopEvidence = {
          requestOutcome: e.requestOutcome, ...(status ? { requestStatus: status } : {}),
          ...(terminal ? { terminalStatus: terminal } : {}), ...(e.diagnostic ? { diagnostic: e.diagnostic } : {}),
          ...(e.cliExitCode === undefined ? {} : { cliExitCode: e.cliExitCode }),
          stdoutBytes: e.stdoutBytes, stderrBytes: e.stderrBytes, observedState: observed,
        };
        save(saved);
        const stopped = observed === "stopped" || observed === "archived";
        const proven = e.terminalStatus === "completed" ? stopped : !e.operationId && stopped && (first === "stopped" || first === "archived");
        if (!proven) {
          throw new Error(`The machine stop is unconfirmed; no slot was retired (request=${e.requestOutcome}, requestStatus=${status ?? "unknown"}, terminalStatus=${terminal ?? "unknown"}, diagnostic=${e.diagnostic ?? "none"}, exit=${e.cliExitCode ?? "unknown"}, stdoutBytes=${e.stdoutBytes}, stderrBytes=${e.stderrBytes}, observedState=${observed}).`);
        }
        const current = registry();
        const currentEntry = current[key] ?? (current[saved.product]?.size === saved.size ? current[saved.product] : undefined);
        if (!currentEntry || currentEntry.id !== id) throw new Error("The cached machine changed; no slot was retired.");
        if (current[key]?.id === id) delete current[key];
        if (current[saved.product]?.id === id && current[saved.product]?.size === saved.size) delete current[saved.product];
        NodeFS.writeFileSync(registryPath, JSON.stringify(current, null, 2));
        stopping.delete(id);
        unrestored.delete(id);
        return { machineId: id, retired: true };
      } finally {
        reconcilingProducts.delete(saved.product);
      }
    },
    /** A job whose upload-only paths in `dir` aren't packed yet: nothing may touch them. */
    unpackedIn(dir: string): string | undefined {
      const resolved = NodePath.resolve(dir);
      for (const [id, at] of unpacked) if (at === resolved) return id;
      return undefined;
    },
    /** Stops a queued or running job; stopping the machine ends every process on it. */
    cancel(id: string, by: string): RemoteJob | undefined {
      const job = jobs.get(id);
      if (!job || job.state === "done" || job.state === "failed")
        return job && aborts.has(id) ? { ...job, cleanupPending: true } : job;
      cancelled.set(id, by);
      aborts.get(id)?.abort();
      // Nothing has launched: the job ends now; its machine stops in the background.
      if (job.state === "starting" && !job.launch) {
        job.state = "failed";
        job.endedAt ??= new Date().toISOString();
        job.error ??= `cancelled by ${by}`;
        save(job);
      }
      // A launched command is settled and wiped by the collector before stopping.
      // During startup no command owns the machine yet; stop hydration/upload immediately.
      if (job.sandboxId && job.state !== "running" && !job.launch) {
        const settleStartupCancel = (evidence: RemoteStopEvidence) => {
          if (evidence.terminalStatus === "completed") {
            job.state = "failed";
            job.endedAt ??= new Date().toISOString();
          }
          const cancellation = evidence.terminalStatus === "completed"
            ? `cancelled by ${by}; the machine was stopped`
            : `cancelled by ${by}; the machine stop is unconfirmed`;
          if (job.error === `cancelled by ${by}`) job.error = cancellation;
          else if (evidence.terminalStatus !== "completed" && job.error?.includes("the machine was stopped"))
            job.error = job.error.replace("the machine was stopped", "the machine stop is unconfirmed");
          else if (!job.error?.includes("cancelled by"))
            job.error = job.error ? jobErrorText(`${job.error}; ${cancellation}`) : cancellation;
          try { recordJobStop(job, evidence); }
          catch { options.log?.("turnless.remote.cancel.persist_failed", { id: job.id }); }
        };
        void stopMachine(job.sandboxId)
          .then((stop) => settleStartupCancel(stop.evidence), () =>
            settleStartupCancel({
              requestOutcome: "uncertain",
              settlement: "uncertain",
              diagnostic: "cli-error",
              stdoutBytes: 0,
              stderrBytes: 0,
            }),
          );
      }
      const waiting = queue.findIndex((entry) => entry.job.id === id);
      if (waiting >= 0) {
        packedNow(queue[waiting]!.request, id);
        queue.splice(waiting, 1);
        job.state = "failed";
        job.error = `cancelled by ${by} before it started`;
        job.endedAt = new Date().toISOString();
        save(job);
      }
      return job;
    },
    /** Adopt an already detached Boat process after a host restart; never relaunch its command. */
    reattach(saved: RemoteJob): boolean {
      const launchStartedAt = saved.startedAt ?? saved.launch?.attemptedAt;
      if (
        !saved.sandboxId || !launchStartedAt || !Number.isFinite(Date.parse(launchStartedAt)) ||
        saved.launch?.outcome === "rejected" || !["queued", "starting", "running"].includes(saved.state)
      ) return false;
      if (saved.ownerPid !== undefined && saved.ownerPid !== process.pid && ownerProcessIsAlive(saved.ownerPid))
        return false;
      const existing = jobs.get(saved.id);
      if (existing) return true;
      const job: RemoteJob = {
        ...saved,
        state: "running",
        startedAt: launchStartedAt,
        ownerPid: process.pid,
      };
      delete job.step;
      jobs.set(job.id, job);
      const abort = new AbortController();
      aborts.set(job.id, abort);
      protectedMachines.add(job.sandboxId!);
      save(job);
      const timeoutMinutes = job.timeoutMinutes ?? 60;
      let recoveredState: "done" | "failed" = "failed";
      let outputsCollected = (job.requestedOutputs?.length ?? 0) === 0;
      void (async () => {
        const deadline = remoteResultDeadline(Date.parse(job.startedAt!), timeoutMinutes);
        let done: string | undefined;
        // The command can finish while Turnless is down. Read its durable result
        // once even after the deadline; expiry must not discard an existing result.
        let observed = false;
        while ((!observed || Date.now() < deadline) && !cancelled.has(job.id)) {
          if (observed) await pause(pollMs);
          observed = true;
          const reply = await remoteStdout(job.sandboxId!, [
            `cat ${REMOTE_HOME}/work/.done-${job.id} 2>/dev/null; echo @@TAIL@@; tail -n 30 ${REMOTE_HOME}/work/.log-${job.id} 2>/dev/null`,
          ]).catch(() => undefined);
          if (reply === undefined) continue;
          const [head = "", tail = ""] = reply.split("@@TAIL@@\n");
          checkpointRemoteLog(job, tail);
          done = head.trim();
          if (/^\d+ \d+$/.test(done)) break;
          done = undefined;
          save(job);
        }
        if (cancelled.has(job.id))
          throw new Error(`cancelled by ${cancelled.get(job.id)}; the machine was stopped`);
        const logCollected = await collectLog(job, job.sandboxId!, 120_000, abort.signal);
        if (!done) {
          const machine = await observeEphemeralComputerMachineById(job.sandboxId!, {
            boat,
            environment: options.environment ?? process.env,
          }).then(
            (observation) => observation.state,
            () => undefined,
          );
          throw new Error(missingRemoteResultMessage(timeoutMinutes, machine, logCollected));
        }
        const [code, seconds] = done.split(" ").map(Number);
        outputsCollected = await collectOutputs(job, job.sandboxId!, 600_000, abort.signal);
        job.exitCode = code ?? -1;
        job.seconds = seconds ?? 0;
        if (!outputsCollected || !completeLogs.has(job.id))
          throw new Error(
            "Output collection was incomplete; recovered partial output is kept locally and end cleanup will still be attempted.",
          );
        recoveredState = "done";
        delete job.error;
      })()
        .catch(async (cause) => {
          job.error = jobErrorText(cause instanceof Error ? cause.message : String(cause));
        })
        .finally(async () => {
          aborts.delete(job.id);
          await cleanupJob(job, job.sandboxId!, outputsCollected && completeLogs.has(job.id));
          if (
            cancelled.has(job.id) ||
            recoveredState === "failed" ||
            job.cleanup?.end?.outcome === "deferred"
          ) {
            try {
              recordJobStop(job, (await stopMachine(job.sandboxId!)).evidence);
            } catch {
              /* Next start still requires a successful wipe. */
            }
          } else if (!cancelled.has(job.id)) stopLater(job.sandboxId!, job);
          job.state = cancelled.has(job.id) ? "failed" : recoveredState;
          job.endedAt = new Date().toISOString();
          save(job);
          pump();
        });
      return true;
    },
    /** Stops the machine of a job Turnless lost in a restart, and records the stop on its saved record. */
    async stopLost(saved: RemoteJob, by: string): Promise<RemoteJob> {
      const job: RemoteJob = {
        ...saved,
        state: "failed",
        error: `lost on restart; no live collector resumed the job; machine stop requested by ${by}.`,
      };
      job.endedAt ??= new Date().toISOString();
      if (job.sandboxId) {
        try {
          recordJobStop(job, (await stopMachine(job.sandboxId)).evidence);
        } catch {
          recordJobStop(job, {
            requestOutcome: "uncertain",
            settlement: "uncertain",
            diagnostic: "cli-error",
            stdoutBytes: 0,
            stderrBytes: 0,
          });
        }
        const observed = await observeEphemeralComputerMachineById(job.sandboxId, {
          boat,
          environment: options.environment ?? process.env,
        }).then(
          (observation) => observation.state,
          () => undefined,
        );
        if (observed) {
          const evidence = job.stopEvidence ?? {
            requestOutcome: "uncertain" as const,
            stdoutBytes: 0,
            stderrBytes: 0,
            diagnostic: "cli-error" as const,
          };
          job.stopEvidence = {
            ...evidence,
            observedState: observed,
            ...(observed === "present" ? {} : { settlement: "confirmed_stopped" as const }),
          };
          job.error = `lost on restart; no live collector resumed the job; machine state ${observed}.`;
        } else {
          job.error = "lost on restart; no live collector resumed the job; machine state unverified.";
        }
      } else {
        job.error = "lost on restart; no live collector resumed the job; machine state unavailable (no machine ID).";
      }
      save(job);
      return job;
    },
  };
}

export type RemoteRunner = ReturnType<typeof createRemoteRunner>;

const processRunners = new Map<string, RemoteRunner>();
export const processRemoteRunner = (
  dataRoot: string,
  workspaces: ReadonlyArray<string> = [],
  options: { readonly boat?: string; readonly environment?: NodeJS.ProcessEnv } = {},
): RemoteRunner => {
  const existing = processRunners.get(dataRoot);
  if (existing) return existing;
  const runner = createRemoteRunner({ dataRoot, workspaces, ...options });
  processRunners.set(dataRoot, runner);
  return runner;
};

/** The end of a job's log for a status reply. */
export const logTail = (job: RemoteJob, lines = 40): string => {
  try {
    return NodeFS.readFileSync(NodePath.join(job.outputDir, "log.txt"), "utf8")
      .split("\n")
      .slice(-lines)
      .join("\n");
  } catch {
    return "";
  }
};

/**
 * job.json's state while a review.run job's checks have ended but its Claude review or review bot
 * still runs. It is not terminal, so a caller polling the file waits as remote.get's "running"
 * does; the checks' own state and exit code wait under `checks` until both halves end.
 */
export const REVIEWING_STATE = "reviewing";

const jobFileText = (job: RemoteJob) => {
  if (
    (job.state === "done" || job.state === "failed") &&
    (reviewPending(job.outputDir) || botPending(job.outputDir))
  ) {
    const { exitCode, ...held } = job;
    const checks = { state: job.state, ...(exitCode === undefined ? {} : { exitCode }) };
    return JSON.stringify({ ...held, state: REVIEWING_STATE, checks }, null, 2);
  }
  return JSON.stringify(job, null, 2);
};

/** Rewrites a "reviewing" job.json with the checks' state once its review and bot have ended. */
export const settleReviewingJob = (outputDir: string) => {
  const file = NodePath.join(outputDir, "job.json");
  try {
    if (JSON.parse(NodeFS.readFileSync(file, "utf8")).state !== REVIEWING_STATE) return;
    const job = readSavedJob(file);
    if (!job) return;
    NodeFS.writeFileSync(`${file}.tmp`, jobFileText(job));
    NodeFS.renameSync(`${file}.tmp`, file);
  } catch {}
};

/** A job record from disk, for status after a Turnless restart. */
export const readSavedJob = (file: string): RemoteJob | undefined => {
  try {
    const raw = JSON.parse(NodeFS.readFileSync(file, "utf8"));
    const { checks, ...rest } = raw;
    // Callers see the checks' own state; remoteJobView reads the review and bot for the rest.
    const job = (
      raw.state === REVIEWING_STATE && checks ? { ...rest, ...checks } : raw
    ) as RemoteJob;
    const startedAt = job.startedAt ? Date.parse(job.startedAt) : NaN;
    const stopEvidence = job.stopEvidence;
    const stoppedAt = stopEvidence?.completedAt ? Date.parse(stopEvidence.completedAt) : NaN;
    if (stopEvidence && Number.isFinite(startedAt) && Number.isFinite(stoppedAt) && stoppedAt < startedAt) {
      job.priorStopEvidence ??= stopEvidence;
      delete job.stopEvidence;
    }
    return job;
  } catch {
    return undefined;
  }
};

const ownerProcessIsAlive = (pid: number): boolean => {
  if (!Number.isSafeInteger(pid) || pid < 1) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    // Permission denial still proves that a process with this PID exists. Only ESRCH
    // establishes that the owner is gone; other errors leave ownership uncertain.
    return (cause as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

const reportStartupSettlementError = (jobId: string, cause: unknown): void => {
  const errorName = cause instanceof Error ? cause.name : "UnknownError";
  void Effect.runPromise(
    Effect.logError("Remote startup settlement failed", { jobId, errorName }),
  ).catch(() => undefined);
};

/** A build can change this hidden folder between launches. Scan the configured
 * path and both known product roots so restart recovery sees every job file. */
const remoteJobDirectories = (workspace: string): ReadonlyArray<string> =>
  [...new Set([
    workspacePath(workspace, "work", "remote"),
    NodePath.join(workspace, ".turnless", "work", "remote"),
    NodePath.join(workspace, ".fray", "work", "remote"),
  ]),
];

/** Reattaches live collectors immediately and settles abandoned records off the delivery tick. */
export const reconcileAbandonedRemoteJobs = (
  workspaces: ReadonlyArray<string>,
  runner?: RemoteRunner,
  onSettlementError = reportStartupSettlementError,
): number => {
  let recovered = 0;
  const lostJobs: RemoteJob[] = [];
  const records = new Map<string, Array<{ job: RemoteJob; file: string }>>();
  const scannedDirectories = new Set<string>();
  for (const workspace of workspaces) {
    for (const remoteDir of remoteJobDirectories(workspace)) {
      if (scannedDirectories.has(remoteDir)) continue;
      scannedDirectories.add(remoteDir);
      let entries: NodeFS.Dirent[];
      try {
        entries = NodeFS.readdirSync(remoteDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || !NAME.test(entry.name)) continue;
        const file = NodePath.join(remoteDir, entry.name, "job.json");
        const job = readSavedJob(file);
        if (!job || job.id !== entry.name) continue;
        const copies = records.get(job.id) ?? [];
        copies.push({ job, file });
        records.set(job.id, copies);
      }
    }
  }

  for (const [jobId, copies] of records) {
    // Same ID in multiple roots is ambiguous: do not stop or overwrite either
    // record until an operator reconciles which copy owns the collector.
    if (copies.length !== 1) {
      try {
        onSettlementError(jobId, new Error("duplicate remote job records across workspace roots"));
      } catch {
        // Error reporting must not affect startup delivery.
      }
      continue;
    }
    const { job, file } = copies[0]!;
    // Review fibers live in the owning server even after Boat finishes. A
    // dead owner cannot finish them; keep a live or uncertain owner intact.
    if (typeof job.ownerPid === "number" && !ownerProcessIsAlive(job.ownerPid)) {
      try {
        const outputDir = NodePath.dirname(file);
        const finishedAt = new Date().toISOString();
        const review = readReview(outputDir);
        if (review?.state === "running")
          writeReview(outputDir, { ...review, state: "failed", finishedAt, error: "Turnless restarted before the review finished." });
        const bot = readBot(outputDir);
        if (bot?.state === "running")
          writeBot(outputDir, { ...bot, state: "failed", finishedAt, error: "Turnless restarted before the bot review finished." });
        settleReviewingJob(outputDir);
      } catch (cause) {
        try { onSettlementError(job.id, cause); } catch {}
      }
    }
    if (!["queued", "starting", "running"].includes(job.state)) continue;
    if (typeof job.ownerPid === "number" && ownerProcessIsAlive(job.ownerPid)) continue;
    if (runner?.reattach(job)) {
      recovered += 1;
      continue;
    }
    if (runner) {
      lostJobs.push(job);
    } else {
      job.state = "failed";
      job.error = "lost on restart; no live collector could resume this job; machine state unverified";
      job.endedAt = new Date().toISOString();
      NodeFS.writeFileSync(file, JSON.stringify(job, null, 2));
    }
    recovered += 1;
  }

  if (runner && lostJobs.length > 0) {
    // Stop sequentially to avoid concurrent operations against the same product
    // machine, but never hold up the serialized delivery tick while Boat settles.
    void (async () => {
      for (const job of lostJobs) {
        try {
          await runner.stopLost(job, "startup settlement");
        } catch (cause) {
          try {
            onSettlementError(job.id, cause);
          } catch {
            // Error reporting must not prevent later orphan settlements.
          }
        }
      }
    })();
  }
  return recovered;
};

/** Creates a one-shot startup scan shared by the delivery service for this process. */
export const createRemoteJobStartupReconciler = (
  onSettlementError = reportStartupSettlementError,
) => {
  let reconciled = false;
  return (workspaces: ReadonlyArray<string>, runner?: RemoteRunner, dataRoot?: string): number => {
    if (reconciled) return 0;
    if (dataRoot) cleanupStaleRemoteAdmissions(dataRoot);
    reconciled = true;
    return reconcileAbandonedRemoteJobs(workspaces, runner, onSettlementError);
  };
};
