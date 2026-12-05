import { workflowHeartbeat } from "./WorkflowHeartbeat.ts";
import { heldWorkflowTasks } from "../../../../turnless/modules/coordination/workflow-steps.mjs";
import { DeliveryProblemMap, type DeliveryProblem } from "./DeliveryProblems.ts";
import * as Crypto from "effect/Crypto";
import {
  APP_QUIT_BEFORE_START,
  latestStartCapacity,
  providerStartIsHeld,
  recoverInterruptedProviderStart,
  interruptedProviderStart,
} from "../orchestration/InterruptedStartRecovery.ts";
import { isTurnlessDelivery, TURNLESS_DELIVERY_PREFIX } from "./TaskDeliveryCommand.ts";
// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off - Board rows and turn commands carry wall-clock times.
// @effect-diagnostics globalDateInEffect:off - the delivery loop's wall-clock start time.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { openExistingBoardStore, type BoardStore } from "@turnless/board-engine";
import {
  createRemoteJobStartupReconciler,
  processRemoteRunner,
  remoteJobCanWake,
  readSavedJob,
} from "./RemoteRun.ts";
import { reviewPending } from "./ReviewRun.ts";
import { botPending } from "./ReviewBot.ts";
import {
  CommandId,
  DISK_CHECK_INTERVAL_MS,
  DISK_CLEAR_FREE_BYTES,
  DISK_LOW_FREE_BYTES,
  DISK_SEAT_SOFT_QUOTA_BYTES,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ThreadId,
  ThreadTurnStartCommand,
  TurnlessToolReadinessCode,
  type OrchestrationShellSnapshot,
  type OrchestrationThreadNotIdleError,
  type OrchestrationThreadShell,
  type ServerProvider,
} from "@t3tools/contracts";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import { sendHeldOutbox } from "./heldOutbox.ts";
import { heldSeat } from "./heldSeat.ts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ensureProjectBoards } from "../board/AutoProjectBoards.ts";
import { BoardViewService, layer as boardViewLayer } from "../board/BoardViewService.ts";
import {
  idleOnlyStartState,
  isSessionBusy,
  latestMessageAdopted,
} from "../orchestration/IdleOnlyStart.ts";
import { dismissMessageQuestions } from "../mcp/toolkits/board/dismissOrphanedRequests.ts";
import {
  isProjectProviderInstanceAllowed,
  resolveTurnProviderInstanceId,
} from "../orchestration/ProjectProviderPolicy.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { isTurnlessToolConnecting, ProviderService } from "../provider/Services/ProviderService.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import {
  beginMessageDelivery,
  bounceMessage,
  failMessageDelivery,
  nextMessageDeliveries,
  pendingMessageDeliveries,
  settleMessageDelivery,
  urgentMessageRecipients,
  WAKES_RECIPIENT,
  demoteUrgentDelivery,
  beginDelivery,
  bindDeliveryTurn,
  deliveryPrompt,
  endDelivery,
  nextDeliveries,
  recoverDeliveries,
  refuseDelivery,
  startedDeliveries,
} from "../../../../turnless/modules/coordination/delivery.mjs";
import {
  answerHumanTask,
  installTaskSchema,
  releaseReadyJobWaits,
  releaseStaleTaskWaits,
} from "../../../../turnless/modules/coordination/tasks.mjs";
import { DELIVERY_INPUT_ROOM, fitWakeText } from "../../../../turnless/modules/coordination/message-wake.mjs";
import { readNotes, withNotes } from "../../../../turnless/modules/coordination/notes.mjs";
import { relayMeetingOutbox } from "./MeetingLinkRelay.ts";
import {
  linkBounceCause,
  linkBounces,
  markLinkBounceRelayed,
  relayLinkBounce,
} from "../../../../turnless/modules/coordination/messages.mjs";
import { readRoster } from "../../../../turnless/modules/coordination/roster.mjs";
import {
  recoverOwnedProjectDuties,
  writeDeliveryStatus,
} from "../../../../turnless/modules/coordination/delivery-status.mjs";
import {
  make as makeProjectBoardService,
  ProjectBoardService,
  ROSTER_ADMINISTRATORS_FILE,
} from "../mcp/ProjectBoardService.ts";
import { settleAgentInterrupts } from "../../../../turnless/modules/coordination/agent-interrupt.mjs";
import {
  retireEphemeralWorkers,
  startAgentRunFollowUps,
  sweepAgentRuns,
  type AgentRunSweepOptions,
} from "./EphemeralWorkers.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ServerConfig } from "../config.ts";
import { isAgentRunThreadId } from "../mcp/agentRunSeats.ts";
import { makeActAsRosterKeepalive } from "./ActAsRosterKeepalive.ts";
import { makeActAsVaultNewWake, vaultNewWakeBody } from "./ActAsVaultNewWake.ts";
import {
  DiskGuard,
  formatGb,
  lowDiskCause,
  measureScratch,
  nodeScratchFs,
  seatForFolder,
  type DiskAction,
} from "./DiskGuard.ts";
import { boardWorkspaces } from "./WriteBoundaries.ts";
import { workspacePath } from "./workspaceDir.ts";
import {
  activeRosterSeats,
  queueDiskNotice,
} from "../../../../turnless/modules/coordination/disk-notices.mjs";
import {
  DAILY_SEAT_TURN_LIMIT,
  nextDailyUsageSnapshot,
  observedTokensForDay,
  type DailyUsageSnapshot,
  type TokenUsageSample,
} from "./DailySeatUsage.ts";
import { startEventLoopMonitor } from "./EventLoopMonitor.ts";
import { startLoopFreezeProfiler } from "./LoopFreezeProfiler.ts";
import { historyTreeResume, historyTreeSeats } from "../turnless/historyTree.ts";
import { getMcpCommandSetHash } from "../mcp/McpToolList.ts";
import {
  codexSeatInstructions,
  detectCodexChromeRuntime,
  withCodexChromeProfile,
} from "../provider/CodexChromeRuntime.ts";
import { createHash } from "node:crypto";
import {
  contextDue,
  conversationOf,
  notesDigest,
  readShown,
  readTreeShown,
  shownNote,
  treeShownNote,
  viewDue,
  whereYouAreEnabled,
} from "./ViewShown.ts";
import { whereYouAreView } from "../../../../turnless/modules/coordination/records.mjs";
import { TaskDelivery } from "./TaskDeliveryService.ts";
import type { TaskDeliveryShape } from "./TaskDeliveryService.ts";
export {
  TaskDelivery,
  type TaskDeliveryShape,
  type TaskDeliveryStatus,
} from "./TaskDeliveryService.ts";
export type { DeliveryProblem } from "./DeliveryProblems.ts";

// The turnless tool publishes only its frequent commands; the rest are in the help.
// Once per new command set (published tools or the full command schema), the next
// delivery to a thread says so and points at the help.
const TOOL_NOTE =
  'Turnless note: the turnless tool has new or changed commands since your session loaded it. Call {request:{command:"help"}} for the groups and {request:{command:"help",group:"<name>"}} for one group\'s current commands and fields. The server accepts every current command, whatever your loaded definition shows.\n\n';
/**
 * What a delivery gives a thread once: its text, and what the thread has then seen
 * (`hash`), kept under `key` once the provider takes the delivery in.
 */
export type DeliveryNote = { text: string; key: string; hash: string };
export const toolChangeNote = (store: BoardStore, threadId: string): DeliveryNote | null => {
  const hash = getMcpCommandSetHash();
  const key = `tool-hash:${threadId}`;
  const seen = (
    store.db.prepare("SELECT value FROM turnless_delivery_meta WHERE key=?").get(key) as
      | { value: string }
      | undefined
  )?.value;
  if (seen === hash) return null;
  return { text: TOOL_NOTE, key, hash };
};

// Codex keeps the developer instructions a thread started with: new ones on resume
// never reach the model. So a Codex seat gets Turnless's seat instructions (Board,
// the configured agent browser) once at the top of its next delivery, and again only if they change.
export const seatInstructionsNote = (
  store: BoardStore,
  thread: {
    readonly id: string;
    readonly modelSelection?: { readonly instanceId?: string } | null;
  },
  stateDir?: string,
): DeliveryNote | null => {
  if (!String(thread.modelSelection?.instanceId ?? "").startsWith("codex")) return null;
  const text = codexSeatInstructions({
    boardToolsAvailable: true,
    chrome: withCodexChromeProfile(detectCodexChromeRuntime(process.env.CODEX_HOME), stateDir),
  });
  if (!text) return null;
  const key = `seat-instructions:${thread.id}`;
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
  const seen = (
    store.db.prepare("SELECT value FROM turnless_delivery_meta WHERE key=?").get(key) as
      | { value: string }
      | undefined
  )?.value;
  if (seen === hash) return null;
  return {
    key,
    hash,
    text: `Turnless instructions for this seat (shown once; keep following them in later turns):\n\n${text}\n\n---\n\n`,
  };
};

export const DELIVERY_INPUT_CAP = PROVIDER_SEND_TURN_MAX_INPUT_CHARS;
const deliveryInputLength = (text: string) =>
  Math.max(text.length, expandAssistantCitationsForProvider(text).length);

type DeliveryTarget = {
  projectId: string;
  owner: string;
  before?: Array<DeliveryNote | null>;
} & (
  | { mode: "task"; task: { eventId: string; commandId: string; taskId: string; notes: string | null } }
  | { mode: "message" | "urgent"; task?: never }
);

/** Budget against the same text the provider receives, before binding any messages. */
export function prepareDeliveryInput(store: BoardStore, target: DeliveryTarget) {
  const { task, before = [], mode } = target;
  const prefix = before.map((note) => note?.text ?? "").join("");
  const notes = task?.notes ?? null;
  const render = (messages: string, taskText: string, history = "", notesUnchanged = false) =>
    task
      ? prefix + messages + withNotes(history + taskText, notes, { unchanged: notesUnchanged })
      : prefix + history + messages;
  const fixedSize = (messages: string, taskText: string) => Math.max(
    deliveryInputLength(render(messages, taskText)),
    deliveryInputLength(render(messages, taskText, "", true)),
  );
  const openingSize = fixedSize("", "");
  const taskRoom = DELIVERY_INPUT_ROOM - openingSize;
  const measureTask = (text: string) => fixedSize("", text) - openingSize;
  let taskText = task ? deliveryPrompt(store, task.eventId) : "";
  if (task && measureTask(taskText) > taskRoom) {
    const ref = JSON.stringify(task.taskId);
    const instructions = taskText.slice(taskText.lastIndexOf("\n\n"));
    taskText = fitWakeText(
      taskText,
      taskRoom,
      `\n\n[Task shortened. Use read {id: ${ref}} for the brief and task.get {id: ${ref}} for its current details.]` +
        instructions,
      measureTask,
    );
  }
  const fixed = fixedSize("", taskText);
  const message = beginMessageDelivery(store, target.projectId, target.owner, task?.commandId, {
    room: DELIVERY_INPUT_ROOM - fixed,
    measure: (text) => fixedSize(text, taskText) - fixed,
    messageOnly: mode === "message",
    midTurn: mode === "urgent",
  });
  const commandId = task?.commandId ?? message?.commandId;
  if (!commandId) return null;
  const messages = message?.text ?? "";
  return {
    commandId, messageId: commandId, fixed: fixedSize(messages, taskText), before,
    render: (history = "", notesUnchanged = false) =>
      render(messages, taskText, history, notesUnchanged),
  };
}

// History may contain provider-expanded citations. If it does not fit, leave
// its receipt pending so a later turn can still see it.
export function finishDeliveryInput(
  store: BoardStore,
  input: NonNullable<ReturnType<typeof prepareDeliveryInput>>,
  { longMemory = "", notesUnchanged = false, shown = null, treeShown = null }: {
    longMemory?: string;
    notesUnchanged?: boolean;
    shown?: DeliveryNote | null;
    treeShown?: DeliveryNote | null;
  } = {},
) {
  const withHistory = input.render(longMemory, notesUnchanged);
  if (deliveryInputLength(withHistory) <= DELIVERY_INPUT_CAP) {
    stageDeliveryNotes(store, input.commandId, [...input.before, shown, treeShown]);
    return withHistory;
  }
  const withoutHistory = input.render("", notesUnchanged);
  if (deliveryInputLength(withoutHistory) > DELIVERY_INPUT_CAP)
    throw new Error("Turnless delivery exceeded its planned input budget");
  stageDeliveryNotes(store, input.commandId, input.before);
  return withoutHistory;
}

/**
 * Size long memory after the wake and its notes have been composed. The history
 * view gives way first, keeping its newest lines, then Where you are, keeping
 * the open tasks.
 */
export const fitLongMemory = (
  fixed: number,
  view: ((room: number) => { text: string; seen: string[] }) | null,
  tree: (room: number) => string,
): { longMemory: string; seen: string[] | undefined } => {
  const room = Math.max(0, DELIVERY_INPUT_ROOM - fixed);
  const shown = view?.(room);
  const text = shown?.text ?? "";
  return { longMemory: text + tree(Math.max(0, room - text.length)), seen: shown?.seen };
};

// Persist the notes included in this attempt across restarts until provider adoption.
export const stageDeliveryNotes = (
  store: BoardStore,
  commandId: string,
  notes: Array<DeliveryNote | null>,
): string => {
  const pending = notes.filter((note): note is DeliveryNote => note !== null);
  if (pending.length === 0) return "";
  store.db
    .prepare(
      "INSERT INTO turnless_delivery_meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
    .run(`delivery-notes:${commandId}`, JSON.stringify(pending));
  return pending.map((note) => note.text).join("");
};
export const finishDeliveryNotes = (store: BoardStore, commandId: string, accepted: boolean) => {
  const key = `delivery-notes:${commandId}`;
  const row = store.db.prepare("SELECT value FROM turnless_delivery_meta WHERE key=?").get(key) as
    | { value: string }
    | undefined;
  if (accepted && row) {
    for (const note of JSON.parse(row.value) as DeliveryNote[]) {
      store.db
        .prepare(
          "INSERT INTO turnless_delivery_meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .run(note.key, note.hash);
    }
  }
  store.db.prepare("DELETE FROM turnless_delivery_meta WHERE key=?").run(key);
};

/** Resolve crashed attempts before task recovery removes their delivery receipts. */
export const reconcileRestartedDeliveryNotes = async (
  store: BoardStore,
  accepted: (commandId: string) => Promise<boolean>,
  isHeld: (commandId: string) => boolean = () => false,
) => {
  const rows = store.db
    .prepare("SELECT key FROM turnless_delivery_meta WHERE key LIKE 'delivery-notes:%'")
    .all() as Array<{ key: string }>;
  for (const row of rows) {
    const commandId = row.key.slice("delivery-notes:".length);
    const adopted = await accepted(commandId);
    if (!adopted && isHeld(commandId)) continue;
    finishDeliveryNotes(store, commandId, adopted);
  }
};

/** Transcript writes are not receipts: only provider adoption acknowledges input. */
export const reconcileMessageDelivery = (input: {
  store: BoardStore;
  commandId: string;
  accepted: boolean;
  failure: string | null;
  timedOut: boolean;
  bundled: boolean;
  counts?: boolean;
}) => {
  if (input.accepted) {
    settleMessageDelivery(input.store, input.commandId);
    finishDeliveryNotes(input.store, input.commandId, true);
  } else if (input.failure || input.timedOut) {
    failMessageDelivery(input.store, input.commandId, {
      cause: input.failure ?? "the turn never started",
      counts: !input.bundled && (input.counts ?? true),
    });
    finishDeliveryNotes(input.store, input.commandId, false);
  }
};

const TICK = "2 seconds";
class VaultWakeError extends Schema.TaggedErrorClass<VaultWakeError>()("VaultWakeError", {
  cause: Schema.Defect(),
}) {}
/** Seat depth: 0 for the top of the roster, 1 for those reporting to it, then workers. */
const SEAT_RANKS = [0, 1, 2, 3] as const;
export const seatRanks = (store: BoardStore): Map<string, number> => {
  const installed = store.db
    .prepare("SELECT 1 FROM sqlite_schema WHERE name='turnless_agent_roster'")
    .get();
  if (!installed) return new Map();
  const rows = store.db
    .prepare(
      "SELECT native_thread_id AS id, reports_to AS up FROM turnless_agent_roster WHERE lifecycle='active'",
    )
    .all() as Array<{ id: string; up: string | null }>;
  const up = new Map(rows.map((row) => [row.id, row.up]));
  const ranks = new Map<string, number>();
  for (const row of rows) {
    let depth = 0;
    for (let at = row.up; at && up.has(at) && depth < 2; at = up.get(at) ?? null) depth++;
    ranks.set(row.id, depth);
  }
  return ranks;
};
const rankOf = (ranks: Map<string, number>, threadId: string | null | undefined) =>
  (threadId ? ranks.get(threadId) : undefined) ?? 3;

const DAILY_USAGE_META_PREFIX = "daily-seat-usage:";
const dailyUsageDay = (now: number) => new Date(now).toISOString().slice(0, 10);

function readDailyUsage(
  store: BoardStore,
  threadId: string,
  day: string,
): DailyUsageSnapshot | null {
  const row = store.db
    .prepare("SELECT value FROM turnless_delivery_meta WHERE key=?")
    .get(`${DAILY_USAGE_META_PREFIX}${threadId}`) as { value: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as DailyUsageSnapshot;
    if (
      parsed.day !== day ||
      !Number.isSafeInteger(parsed.turns) ||
      !Number.isSafeInteger(parsed.tokens) ||
      typeof parsed.alerted !== "boolean"
    )
      return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeDailyUsage(store: BoardStore, threadId: string, usage: DailyUsageSnapshot): void {
  store.db
    .prepare(
      "INSERT INTO turnless_delivery_meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
    .run(`${DAILY_USAGE_META_PREFIX}${threadId}`, JSON.stringify(usage));
}
const NEVER_STARTED_MS = 2 * 60_000;
const STUCK_MS = 15 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
export const pendingStartProblem = (
  threadId: string,
  title: string,
  elapsedMs: number,
  capacity: {
    reason: string | null;
    summary: string;
    /** What keeps the wait from clearing; absent on waits written before 0.0.132. */
    blocker?: { readonly kind: string; readonly detail?: string | null } | null;
    /** Epoch milliseconds of the next known reset. */
    nextCheckAt?: number | null;
  } | null,
): DeliveryProblem | null => {
  // Quota is an explicit provider wait, not a possibly slow start. Show it on
  // the seat as soon as the wait receipt exists instead of hiding it for two
  // minutes behind the ordinary never-started grace period.
  if (elapsedMs < NEVER_STARTED_MS && capacity?.reason !== "waiting-for-subscription-quota")
    return null;
  if (capacity?.reason === "start-uncertain")
    return {
      causeKey: "start-uncertain",
      cause: `${title}'s turn may have started before the app quit, but its receipt was not saved.`,
      fix: { id: `session:${threadId}`, label: "Check chat, then restart agent" },
    };
  const raw = {
    ...(capacity?.reason ? { code: capacity.reason } : {}),
    ...(capacity?.blocker?.detail ? { detail: capacity.blocker.detail } : {}),
  };
  if (capacity?.blocker?.kind === "signed-out")
    return {
      causeKey: "signed-out",
      instruction:
        "Sign in to Claude or Codex in Settings > Accounts, then select that account for this agent.",
      cause: `${title} can't start: its account is signed out.`,
      fix: null,
      ...raw,
    };
  if (capacity?.blocker?.kind === "probe-failed")
    return {
      causeKey: "probe-failed",
      instruction:
        "Turnless checks provider usage again automatically. If this persists, check this Mac’s internet connection; changing accounts will not resolve a network failure.",
      cause: `${title} can't start: Turnless couldn't verify provider usage.`,
      fix: null,
      ...raw,
    };
  if (capacity?.blocker?.kind === "model-not-offered")
    return {
      causeKey: "model-not-offered",
      instruction:
        "Choose a model this agent’s accounts offer, or select an account that offers its model in Settings > Accounts.",
      cause: `${title} can't start: no signed-in account offers its model.`,
      fix: null,
      ...raw,
    };
  if (capacity?.reason === "no-compatible-account")
    return {
      causeKey: "no-compatible-account",
      instruction:
        "Check this agent’s account in Settings > Accounts: it must be signed in, allowed in this project and offer the agent’s model.",
      cause: `${title} can't start: no compatible signed-in account.`,
      fix: null,
      ...raw,
    };
  if (capacity?.reason === "capacity-unknown")
    return {
      causeKey: "capacity-unknown",
      instruction:
        "Turnless retries automatically. If this persists, check this Mac’s internet connection; changing accounts will not resolve an unavailable usage check.",
      cause: `${title} can't start: Turnless couldn't verify provider usage.`,
      fix: null,
      ...raw,
    };
  if (capacity)
    return {
      causeKey: "quota",
      informational: true,
      cause: `${title}: ${capacity.summary}`,
      // The summary leaves the reset out so each client can say it in local time.
      ...(typeof capacity.nextCheckAt === "number" && Number.isFinite(capacity.nextCheckAt)
        ? { resetAt: new Date(capacity.nextCheckAt).toISOString() }
        : {}),
      fix: null,
      instruction:
        "Wait for the account’s quota to reset, or select another signed-in account in Settings > Accounts.",
      ...raw,
    };
  return {
    cause: `${title}'s turn has not started after ${Math.floor(elapsedMs / 60_000)} minutes`,
    fix: null,
    instruction: "Open this agent’s chat to check its pending start.",
    informational: true,
  };
};
/** What a seat stopped by its own account says: on the seat, and once to its lead
 * and the operator. Deterministic per stop, so its stable message ID never conflicts. */
export const accountStopNotice = (
  threadId: string,
  title: string,
  wait: {
    readonly cause: string | null;
    readonly reason: string | null;
    readonly summary: string;
    readonly nextCheckAt?: number | null;
  },
): {
  readonly title: string;
  readonly body: string;
  readonly problem: DeliveryProblem;
} | null => {
  if (wait.cause !== "usage-limit" && wait.cause !== "signed-out") return null;
  const signedOut = wait.cause === "signed-out";
  const capacity = {
    reason: wait.reason,
    summary: wait.summary,
    blocker: { kind: signedOut ? "signed-out" : "over-quota" },
    nextCheckAt: wait.nextCheckAt ?? null,
  };
  const problem = pendingStartProblem(threadId, title, NEVER_STARTED_MS, capacity);
  if (!problem) return null;
  return {
    problem,
    ...(signedOut
      ? {
          title: `${title} stopped: its account is signed out`,
          body: `${title} stopped mid-task because its provider account is signed out or its sign-in was refused, and no other ready account in its pool could take the work. The seat is marked as waiting on the Board. To clear it, sign that account in again in Settings > Accounts, or give the seat another signed-in account; its queued work is then retried.`,
        }
      : {
          title: `${title} stopped: its account is out of usage`,
          body: `${title} stopped mid-task because its provider account hit its usage limit, and no other ready account in its pool could take the work. The seat is marked as waiting on the Board, and Turnless retries automatically. It clears when the usage limit resets or another account in the pool has capacity; adding or signing in another account in Settings > Accounts clears it sooner.`,
        }),
  };
};
type AccountAuthView = Pick<
  ServerProvider,
  "instanceId" | "driver" | "displayName" | "enabled" | "checkedAt" | "auth"
>;
/** Accounts the registry saw signed in last time and signed out now. The first
 * look at an account only records it, so a restart never reports old sign-outs. */
export const accountSignOuts = <P extends AccountAuthView>(
  seen: Map<string, string>,
  providers: ReadonlyArray<P>,
): P[] => {
  const changed: P[] = [];
  for (const provider of providers) {
    const before = seen.get(provider.instanceId);
    seen.set(provider.instanceId, provider.auth.status);
    if (
      provider.enabled &&
      before === "authenticated" &&
      provider.auth.status === "unauthenticated"
    )
      changed.push(provider);
  }
  return changed;
};
/** The operator's note for one sign-out. Names the account only by a label with
 * no address in it; deterministic per transition, so its stable ID never conflicts. */
export const accountSignedOutNotice = (
  provider: AccountAuthView,
  projectId: string,
): { readonly id: string; readonly title: string; readonly body: string } => {
  const label = [provider.displayName, provider.instanceId].find(
    (name): name is string => !!name && !name.includes("@"),
  );
  const account = label ? `The account "${label}"` : "An account";
  return {
    id: `turnless-account-signed-out:${createHash("sha256")
      .update(`${provider.instanceId}\0${provider.checkedAt}\0${projectId}`)
      .digest("hex")}`,
    title: label ? `Account signed out: ${label}` : "An account signed out",
    body: `${account} is now signed out. Seats that use it can't start turns on it; pooled seats move to another ready account, and a seat with none left waits. To clear it, sign the account in again in Settings > Accounts.`,
  };
};
export const busyRecipientProblem = (
  thread: OrchestrationThreadShell,
  elapsedMs: number,
  provenDead = false,
): DeliveryProblem | null => {
  if (thread.backgroundLiveness != null || isSessionBusy(thread.session) || elapsedMs < STUCK_MS)
    return null;
  if (thread.hasPendingApprovals || thread.hasPendingUserInput)
    return {
      cause: `${thread.title} has work or messages waiting on your answer`,
      instruction: "Answer this agent’s question in its chat.",
      informational: true,
      fix: null,
    };
  return {
    cause: `${thread.title} has work or messages waiting but has been busy for 15 minutes`,
    fix: provenDead ? { id: `session:${thread.id}`, label: "Restart agent" } : null,
    instruction: "Open this agent’s chat to check its pending work before restarting it.",
  };
};
const REFUSED_MS = 10 * 60_000;
/** A delivered turn with no activity for this long is hung (env TURNLESS_HUNG_TURN_MINUTES). */
export const HUNG_TURN_MINUTES = 10;
/** A tool call still running is hung only after this long (env TURNLESS_HUNG_TOOL_MINUTES). */
export const HUNG_TOOL_MINUTES = 60;
const minutesMs = (minutes: string | undefined, fallback: number) => {
  const value = Number(minutes);
  return (minutes && Number.isFinite(value) && value > 0 ? value : fallback) * 60_000;
};
export const hungTurnMs = (minutes: string | undefined) => minutesMs(minutes, HUNG_TURN_MINUTES);
export const hungToolMs = (minutes: string | undefined) => minutesMs(minutes, HUNG_TOOL_MINUTES);
/** An error recorded as the previous app quit: idle, and in the two minutes before this start. */
export const isShutdownError = (
  session: {
    readonly status: string;
    readonly activeTurnId: string | null;
    readonly updatedAt: string;
  },
  startedAtMs: number,
): boolean => {
  if (session.status !== "error" || session.activeTurnId !== null) return false;
  const at = Date.parse(session.updatedAt);
  return at <= startedAtMs && startedAtMs - at < 120_000;
};
/** A stretch in which the delivery loop didn't run: the Mac slept or the app froze (epoch ms). */
export type TickGap = { readonly from: number; readonly to: number };
/** The running loop reads the clock every few seconds; a longer silence is a sleep or freeze. */
const TICK_GAP_MS = 30_000;
const AWAKE_CHECK = "10 seconds";
const pausedSince = (gaps: ReadonlyArray<TickGap>, since: number) =>
  gaps.reduce((paused, gap) => paused + Math.max(0, gap.to - Math.max(gap.from, since)), 0);
/**
 * How long a running delivered turn has gone without progress, or null when it
 * isn't hung. Progress is the latest of the turn's start and any activity or
 * message since. A turn waiting on a human (approval, user input) or with
 * background work still running is never hung. While a tool call is in progress
 * (started, not completed) only the longer tool limit applies, measured from
 * the oldest open call's start, so long-running commands aren't interrupted.
 * Time the Mac slept or the app froze (`gaps`) isn't counted against the turn.
 */
export const hungTurnFor = (input: {
  readonly now: number;
  readonly startedAt: string | null;
  readonly activityAt: ReadonlyArray<string | null | undefined>;
  readonly waitingOnHuman: boolean;
  readonly thresholdMs: number;
  readonly openToolSince?: string | null;
  readonly toolThresholdMs?: number;
  readonly gaps?: ReadonlyArray<TickGap>;
}): number | null => {
  if (input.waitingOnHuman) return null;
  const gaps = input.gaps ?? [];
  if (input.openToolSince) {
    const since = Date.parse(input.openToolSince);
    const running = input.now - since - pausedSince(gaps, since);
    const limit = input.toolThresholdMs ?? HUNG_TOOL_MINUTES * 60_000;
    return Number.isFinite(running) && running >= limit ? running : null;
  }
  const times = [input.startedAt, ...input.activityAt]
    .map((value) => (value ? Date.parse(value) : Number.NaN))
    .filter(Number.isFinite);
  if (times.length === 0) return null;
  const last = Math.max(...times);
  const quiet = input.now - last - pausedSince(gaps, last);
  return quiet >= input.thresholdMs ? quiet : null;
};
const hungCause = (agent: string, quietMs: number) => {
  const minutes = Math.max(1, Math.floor(quietMs / 60_000));
  return `${agent} made no progress for ${minutes} minute${minutes === 1 ? "" : "s"}`;
};
export const reportUnownedRunningTurn = (input: {
  thread: OrchestrationThreadShell;
  since: string;
  now: number;
  activity: { activity: string | null; message: string | null; openToolSince?: string | null };
  thresholdMs: number;
  toolThresholdMs: number;
  gaps?: ReadonlyArray<TickGap>;
  problems: Map<string, DeliveryProblem>;
}) => {
  const { thread, activity, problems } = input;
  const since =
    thread.session?.activeTurnId && thread.latestTurn?.turnId !== thread.session.activeTurnId
      ? thread.session.updatedAt
      : input.since;
  const quiet = hungTurnFor({
    now: input.now,
    startedAt: since,
    activityAt: [activity.activity, activity.message],
    waitingOnHuman: Boolean(
      thread.hasPendingApprovals || thread.hasPendingUserInput || thread.backgroundLiveness != null,
    ),
    thresholdMs: input.thresholdMs,
    toolThresholdMs: input.toolThresholdMs,
    ...(input.gaps ? { gaps: input.gaps } : {}),
    ...(activity.openToolSince === undefined
      ? {}
      : {
          openToolSince:
            activity.openToolSince && Date.parse(activity.openToolSince) >= Date.parse(since)
              ? activity.openToolSince
              : null,
        }),
  });
  if (quiet === null) problems.delete(`hung:${thread.id}`);
  else
    problems.set(`hung:${thread.id}`, {
      ...((thread.session?.activeTurnId ?? thread.latestTurn?.turnId)
        ? { targetTurnId: (thread.session?.activeTurnId ?? thread.latestTurn?.turnId)! }
        : {}),
      cause: hungCause(thread.title, quiet),
      fix: { id: `session:${thread.id}`, label: "Restart agent" },
    });
};
const decodeTurnStart = Schema.decodeUnknownEffect(ThreadTurnStartCommand);
export const deliveryErrorMessage = (error: unknown) => {
  if (error instanceof Error) {
    const detail = typeof error.message === "string" ? error.message.trim() : "";
    return detail || `${error.name || "Error"} without a message`;
  }
  if (typeof error === "string") return error.trim() || "empty error string";
  if (error === undefined) return "undefined failure";
  if (error === null) return "null failure";
  return `non-Error failure (${Object.prototype.toString.call(error)})`;
};
const message = deliveryErrorMessage;
const endCause: Record<string, string> = {
  completed: "The turn ended without done or blocked",
  error: "The turn failed",
  interrupted: "The turn was interrupted",
};
// The provider's failure detail, reduced to its first line without the error class
// and thread prefix, e.g. "Claude account directory requires an expected account email."
export const startFailureReason = (failed: {
  readonly toolReadiness?: number | null;
  readonly detail?: string | null;
}) => {
  if (failed.toolReadiness === 1) return "tool list unavailable";
  const line = (failed.detail ?? "").split("\n")[0]!.trim();
  const reason = line
    .replace(/^\w*Error: /, "")
    .replace(/^.*? for thread [^:]+: /, "")
    .trim();
  if (!reason) return "the provider refused to start";
  return reason.length > 200 ? `${reason.slice(0, 197)}...` : reason;
};
/** A failed start's machine code and raw detail, kept beside the plain cause. */
const startFailureRaw = (failed: {
  readonly code?: string | null;
  readonly toolReadiness?: number | null;
  readonly detail?: string | null;
}): Pick<DeliveryProblem, "code" | "detail"> => {
  // Readiness failures written before codes existed carry the code as their detail.
  const code = failed.code ?? (failed.toolReadiness === 1 ? failed.detail : null);
  return { ...(code ? { code } : {}), ...(failed.detail ? { detail: failed.detail } : {}) };
};
export const sessionFailureProblem = (
  threadId: string,
  title: string,
  cause: string,
  interruptedMessage = false,
  raw: Pick<DeliveryProblem, "code" | "detail"> = {},
): DeliveryProblem => ({
  cause: interruptedMessage ? `${title}'s message was interrupted before it finished.` : cause,
  ...raw,
  informational: interruptedMessage,
  fix: interruptedMessage ? null : { id: `session:${threadId}`, label: "Restart agent" },
  ...(interruptedMessage
    ? { instruction: "Resend the interrupted message in this agent’s chat." }
    : {}),
});
/**
 * What the next delivery does about an agent whose last start failed. The engine lets
 * a new start supersede a pre-send (safe) failure of a tool-readiness check or of an
 * earlier delivery attempt, which the next attempt re-sends. Any other failure uses
 * up a retry, so the task ends Blocked with its cause rather than waiting forever.
 */
export const failedStartAction = (
  failed: {
    readonly commandId: string;
    readonly safe: number | null;
    readonly toolReadiness: number | null;
    readonly detail?: string | null;
  },
  sessionStatus?: string,
): "supersede" | "count" =>
  (sessionStatus === "stopped" &&
    (failed.safe === 1 ||
      failed.detail === APP_QUIT_BEFORE_START ||
      isTurnlessDelivery(failed.commandId))) ||
  (failed.safe === 1 &&
    (failed.toolReadiness === 1 || isTurnlessDelivery(failed.commandId)))
    ? "supersede"
    : "count";
/**
 * Stop the session behind a failed start before a new start supersedes it, once per
 * failure. The engine supersedes only on a stopped or errored session, and a live
 * session would fail the same way again (a lost Turnless tool, a wedged process).
 * True while the stop is pending: supersede on a later tick.
 */
export const restartFailedStartSession = async (input: {
  threadId: string;
  title: string;
  status: string | undefined;
  activityId: string;
  attempts: Map<string, number>;
  now: number;
  live: () => Promise<boolean>;
  stop: () => Promise<void>;
  problem: (cause: string, detail?: string) => void;
}): Promise<boolean> => {
  if (
    input.status === "stopped" ||
    ((input.status === undefined || input.status === "error") && !(await input.live()))
  )
    return false;
  const attemptedAt = input.attempts.get(input.activityId);
  if (attemptedAt !== undefined) {
    if (input.now - attemptedAt > NEVER_STARTED_MS)
      input.problem(`${input.title} is still restarting after its turn couldn't start.`);
    return true;
  }
  try {
    await input.stop();
    input.attempts.set(input.activityId, input.now);
  } catch (cause) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "reason" in cause &&
      cause.reason === "snapshot-changed"
    )
      return true;
    input.problem(
      `${input.title} couldn't be restarted after its turn couldn't start.`,
      message(cause),
    );
  }
  return true;
};

/** Waits after consecutive failed starts: 15 s, 1 min, 5 min, then every 15 min. */
const FAILED_START_BACKOFF_MS = [15_000, 60_000, 5 * 60_000, 15 * 60_000] as const;
/** Consecutive failed starts on a thread since its provider last took input in. */
export type FailedStartStreak = {
  readonly attempts: number;
  /** When the first and latest failed attempts were sent. */
  readonly firstAt: string;
  readonly lastAt: string;
};
export const failedStartRetryAt = (streak: FailedStartStreak) =>
  Date.parse(streak.lastAt) +
  FAILED_START_BACKOFF_MS[
    Math.min(Math.max(streak.attempts, 1), FAILED_START_BACKOFF_MS.length) - 1
  ]!;

const clockTime = (at: string, now: number) => {
  const date = new Date(at);
  const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return date.toDateString() === new Date(now).toDateString()
    ? time
    : `${date.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}, ${time}`;
};
const UNDELIVERED_INCIDENT_MS = 5 * 60_000;
const UNDELIVERED_SWEEP_MS = 60_000;
/** No turn has taken in the thread's latest message, and no newer turn has run. */
export const latestMessageUnread = (thread: OrchestrationThreadShell) =>
  thread.archivedAt === null &&
  thread.latestUserMessageAt !== null &&
  !thread.session?.activeTurnId &&
  !(thread.latestTurn && thread.latestTurn.requestedAt >= thread.latestUserMessageAt);
/**
 * A roster agent whose latest message never started. Board work still waiting for it is
 * retried on the failed-start backoff, so a first failure is only noted; a second attempt,
 * five minutes, or a failure it can't safely retry make it an incident, which Restart
 * agent retries at once. Anything else is never resent (a person's or another chat's
 * message, or Board work that bounced, blocked or was cancelled): an incident after 2
 * minutes, with nothing to restart.
 */
export const undeliveredProblem = (
  thread: { readonly id: string; readonly title: string },
  failed: {
    readonly commandId: string;
    readonly createdAt: string;
    readonly safe: number | null;
    readonly toolReadiness: number | null;
    readonly code?: string | null;
    readonly detail: string | null;
  },
  streak: FailedStartStreak | null,
  now: number,
  /** The agent has Board work waiting, which its next session receives. */
  workWaiting: boolean,
): DeliveryProblem => {
  const delivery = isTurnlessDelivery(failed.commandId);
  const retried = delivery && workWaiting;
  const attempts = Math.max(streak?.attempts ?? 1, 1);
  const since = streak?.firstAt ?? failed.createdAt;
  const waited = now - Date.parse(since);
  const work = failed.commandId.startsWith(`${TURNLESS_DELIVERY_PREFIX}task:`)
    ? "a task"
    : "a message";
  const informational = retried
    ? failed.safe === 1 && attempts < 2 && waited < UNDELIVERED_INCIDENT_MS
    : waited < NEVER_STARTED_MS;
  return {
    causeKey: "undelivered",
    cause: `${thread.title} hasn't received ${work} since ${clockTime(since, now)} (${attempts} attempt${attempts === 1 ? "" : "s"}).`,
    ...startFailureRaw(failed),
    informational,
    ...(retried && !informational
      ? { fix: { id: `session:${thread.id}`, label: "Restart agent" } }
      : {
          fix: null,
          instruction: retried
            ? "Turnless retries it automatically."
            : delivery
              ? "Turnless has stopped retrying it. Open this agent’s chat to check what it missed."
              : "Open this agent’s chat and send the message again.",
        }),
  };
};

export const inspectDeliveryReadiness = (
  provider: ProviderService["Service"],
  thread: OrchestrationThreadShell,
  current: OrchestrationShellSnapshot,
) =>
  Effect.gen(function* () {
    const instanceId = resolveTurnProviderInstanceId(thread, undefined);
    const project = current.projects.find((candidate) => candidate.id === thread.projectId);
    if (!project || !isProjectProviderInstanceAllowed(project, instanceId))
      return {
        state: "unavailable" as const,
        reason: "its account isn't allowed in this project",
        recovery: "account" as const,
      };
    if (!provider.getTurnlessToolReadiness) return { state: "verified" as const };
    const info = yield* provider.getInstanceInfo(instanceId).pipe(
      Effect.timeout("5 seconds"),
      Effect.match({
        onFailure: (failure) => ({
          state: "unavailable" as const,
          recovery: "account" as const,
          reason:
            failure._tag === "ProviderUnsupportedError"
              ? "its provider account no longer exists"
              : "its provider account check failed or timed out",
        }),
        onSuccess: (value) => value,
      }),
    );
    if ("state" in info) return info;
    if (!info.enabled)
      return {
        state: "unavailable" as const,
        reason: "its provider account is off",
        recovery: "account" as const,
      };
    return yield* provider.getTurnlessToolReadiness(thread.id, instanceId).pipe(
      Effect.timeout("65 seconds"),
      Effect.match({
        onFailure: () => ({
          state: "unavailable" as const,
          reason: "its Turnless tool check failed or timed out",
        }),
        // The send waits for a connecting `t3-code`; refusing here would back
        // off a session that is only starting.
        onSuccess: (value) =>
          isTurnlessToolConnecting(value) ? { state: "connecting" as const } : value,
      }),
    );
  });

export const readinessProblemFix = (
  readiness: { state: string; recovery?: string },
  threadId: string,
): Pick<DeliveryProblem, "fix" | "instruction" | "causeKey"> =>
  readiness.recovery === "account"
    ? {
        fix: null,
        causeKey: "account",
        instruction:
          "Sign in or enable this agent’s account in Settings > Accounts, and select an allowed account for this project.",
      }
    : { fix: { id: `session:${threadId}`, label: "Restart agent" }, causeKey: "board-tool" };
/** Restart a live session once for a persistent Turnless-tool check failure. */
export const readinessRestartEligible = (
  readiness: { state: string; reason: string; recovery?: string },
  priorReason: string | undefined,
  sessionStatus: string | undefined,
) =>
  readiness.state === "unavailable" &&
  readiness.recovery !== "account" &&
  sessionStatus !== undefined &&
  sessionStatus !== "stopped" &&
  priorReason !== readiness.reason;
export const restartForReadinessOnce = async (input: {
  threadId: string;
  readiness: { state: string; reason: string; recovery?: string };
  sessionStatus: string | undefined;
  restarted: Map<string, string>;
  restart: () => Promise<void>;
}) => {
  if (
    !readinessRestartEligible(
      input.readiness,
      input.restarted.get(input.threadId),
      input.sessionStatus,
    )
  )
    return false;
  // Mark before dispatch so an ambiguous result can never trigger a second restart.
  input.restarted.set(input.threadId, input.readiness.reason);
  try {
    await input.restart();
    return true;
  } catch {
    return false;
  }
};
const SCHEDULE_QUEUE_ALERT_MS = 5 * 60_000;
export const overdueScheduledRuns = <
  A extends { threadId: string; title: string; queuedAt: string },
>(
  rows: readonly A[],
  now: number,
  thresholdMs = SCHEDULE_QUEUE_ALERT_MS,
) =>
  rows.filter((row) => {
    const queuedAt = Date.parse(row.queuedAt);
    return Number.isFinite(queuedAt) && now - queuedAt >= thresholdMs;
  });
export const reconcileScheduledRunProblems = (
  problems: Map<string, DeliveryProblem>,
  projectThreadIds: ReadonlySet<string>,
  overdue: readonly { threadId: string; title: string }[],
) => {
  const titlesByThread = new Map<string, string[]>();
  for (const run of overdue) {
    const titles = titlesByThread.get(run.threadId) ?? [];
    titles.push(run.title);
    titlesByThread.set(run.threadId, titles);
  }
  for (const threadId of projectThreadIds) {
    const titles = titlesByThread.get(threadId);
    if (!titles?.length) continue;
    problems.set(`schedule:${threadId}`, {
      cause:
        titles.length === 1
          ? `Scheduled run “${titles[0]}” has been queued for over ${SCHEDULE_QUEUE_ALERT_MS / 60_000} minutes.`
          : `${titles.length} scheduled runs have been queued for over ${SCHEDULE_QUEUE_ALERT_MS / 60_000} minutes.`,
      code: "scheduled-run-queued",
      causeKey: "scheduled-run",
      fix: null,
      instruction:
        "Open Scheduled runs and inspect the queued occurrence; it will resume when its owner can accept work.",
    });
  }
  for (const key of problems.keys()) {
    if (!key.startsWith("schedule:")) continue;
    const threadId = key.slice("schedule:".length);
    if (projectThreadIds.has(threadId) && !titlesByThread.has(threadId)) problems.delete(key);
  }
};
/** Plain words for a readiness refusal; account reasons are already plain. */
export const readinessCause = (agent: string, readiness: { reason: string; recovery?: string }) =>
  readiness.recovery === "account"
    ? `${agent} can't receive work: ${readiness.reason}`
    : `${agent}'s Turnless tool isn't ready`;
const readinessRaw = (readiness: { reason: string; recovery?: string }) =>
  readiness.recovery === "account"
    ? {}
    : {
        ...(Schema.is(TurnlessToolReadinessCode)(readiness.reason)
          ? { code: readiness.reason }
          : {}),
        detail: readiness.reason,
      };

// Refusals that mean "not now" rather than a failure of this task. The engine's own
// tool check (5 s) refuses as inbox-source-changed when it can't confirm the tool in time.
const transientRefusals = new Set(["busy", "unknown", "snapshot-changed", "inbox-source-changed"]);
const refusalWords: Record<OrchestrationThreadNotIdleError["reason"], string> = {
  busy: "the agent was busy",
  unknown: "Turnless couldn't confirm the agent was free",
  archived: "the agent's chat is archived",
  "project-changed": "the agent moved to another project",
  "snapshot-changed": "the agent changed while its turn was starting",
  "inbox-source-changed": "Turnless couldn't confirm the agent's Turnless tool in time",
  "inbox-executor-unavailable": "the agent's Turnless tool wasn't available",
  "provider-not-allowed": "the agent's account isn't allowed in this project",
};
const refusalReason = (error: { _tag?: string; reason?: string }) =>
  error._tag === "OrchestrationAdmissionsPausedError"
    ? "Turnless is paused for maintenance"
    : ((refusalWords as Partial<Record<string, string>>)[error.reason ?? ""] ??
      "the agent wasn't ready");
/** Why the engine refused a turn without writing anything, in plain words. */
export const refusalCause = (error: { _tag?: string; reason?: string }) =>
  `The app didn't start the turn: ${refusalReason(error)}`;
const DRAIN_INTERRUPT_MS = 10 * 60_000;
const DRAIN_MAX_MS = 30 * 60_000;

type Board = { readonly projectId: string; readonly title: string; readonly database: string };
/**
 * A Board member (`m`) with work still to deliver: a queued or working task, or an
 * unsettled message. An announcement copy waiting for the member's next work isn't.
 */
const MEMBER_HAS_WORK = `(
  EXISTS (SELECT 1 FROM turnless_tasks t WHERE t.project_id=m.project_id AND t.owner=m.actor AND t.state IN ('queued','working'))
  OR EXISTS (SELECT 1 FROM turnless_message_deliveries d WHERE d.project_id=m.project_id AND d.recipient=m.actor
    AND ((d.state='queued' AND ${WAKES_RECIPIENT}) OR (d.state='delivered' AND d.settled_at IS NULL))))`;
const threadsWithWork = (store: BoardStore, projectId: string) =>
  (
    store.db
      .prepare(
        `SELECT DISTINCT m.native_thread_id AS id FROM turnless_task_members m WHERE m.project_id=? AND ${MEMBER_HAS_WORK}`,
      )
      .all(projectId) as Array<{ id: string }>
  ).map((row) => row.id);

/**
 * The running turns an install drain may interrupt: only turns Board delivery started.
 * A person's chat (another company's thread, a plain chat) is never interrupted; the
 * installer waits for it instead.
 */
export const drainInterruptTargets = (
  threads: ReadonlyArray<Pick<OrchestrationThreadShell, "id" | "session">>,
  deliveredTurnIds: ReadonlySet<string>,
) =>
  threads.flatMap((thread) => {
    const turnId = thread.session?.activeTurnId;
    return turnId && deliveredTurnIds.has(turnId) ? [{ threadId: thread.id, turnId }] : [];
  });

/** Turns delivery interrupted as hung, by thread, with the task whose problem they own. */
export type HungTurns = Map<
  string,
  { turnId: string; at: number; stopped: boolean; projectId: string; taskId: string }
>;

/** Escalate only the same unresponsive turn, retaining retry eligibility after a refused stop. */
export const stopHungTurns = async (input: {
  current: OrchestrationShellSnapshot;
  hungTurns: HungTurns;
  now: number;
  stop: (threadId: string, snapshotSequence: number) => Promise<boolean>;
}) => {
  for (const [threadId, hung] of input.hungTurns) {
    const thread = input.current.threads.find((candidate) => candidate.id === threadId);
    if (thread?.session?.activeTurnId && thread.session.activeTurnId !== hung.turnId) continue;
    const stillRunning =
      thread?.session?.activeTurnId === hung.turnId ||
      (thread?.latestTurn?.turnId === hung.turnId && thread.latestTurn.state === "running");
    if (!stillRunning || hung.stopped || input.now - hung.at < NEVER_STARTED_MS) continue;
    hung.stopped = await input.stop(threadId, input.current.snapshotSequence);
  }
};

/**
 * One running delivered turn, checked each tick. A hung turn is requeued with the
 * continue note (a failed attempt toward Blocked), then exactly that turn is
 * interrupted; the health line says so while it is retried. Only turns started
 * by delivery come here, so human chats are never touched.
 */
export const watchRunningTurn = async (input: {
  readonly store: BoardStore;
  readonly projectId: string;
  readonly delivery: {
    readonly eventId: string;
    readonly taskId: string;
    readonly owner: string;
    readonly threadId: string;
  };
  readonly turn: { readonly turnId: string; readonly since: string };
  readonly thread: OrchestrationThreadShell | undefined;
  readonly activity: {
    readonly activity: string | null;
    readonly message: string | null;
    readonly openToolSince?: string | null;
  };
  readonly now: number;
  readonly thresholdMs: number;
  readonly toolThresholdMs?: number;
  readonly gaps?: ReadonlyArray<TickGap>;
  readonly problems: Map<string, DeliveryProblem>;
  readonly hungTurns: HungTurns;
  readonly interrupt: (threadId: string, turnId: string) => Promise<void>;
}): Promise<"progress" | "hung"> => {
  const { delivery, thread, activity, problems, hungTurns } = input;
  const key = `hung:${delivery.threadId}`;
  if (thread?.session?.activeTurnId && thread.session.activeTurnId !== input.turn.turnId) {
    if (hungTurns.get(delivery.threadId)?.turnId === input.turn.turnId)
      hungTurns.delete(delivery.threadId);
    if (!problems.get(key)?.targetTurnId || problems.get(key)?.targetTurnId === input.turn.turnId)
      problems.delete(key);
    return "progress";
  }
  const quiet = hungTurnFor({
    now: input.now,
    startedAt: input.turn.since,
    activityAt: [activity.activity, activity.message],
    waitingOnHuman: Boolean(
      thread?.hasPendingApprovals ||
      thread?.hasPendingUserInput ||
      thread?.backgroundLiveness === "working",
    ),
    thresholdMs: input.thresholdMs,
    openToolSince: activity.openToolSince ?? null,
    ...(input.toolThresholdMs !== undefined ? { toolThresholdMs: input.toolThresholdMs } : {}),
    ...(input.gaps ? { gaps: input.gaps } : {}),
  });
  if (quiet === null) {
    // A retried hung task that is making progress again clears its problem.
    if (
      hungTurns.get(delivery.threadId)?.taskId === delivery.taskId &&
      [activity.activity, activity.message].some((at) => at && at > input.turn.since)
    ) {
      hungTurns.delete(delivery.threadId);
      problems.delete(key);
    }
    return "progress";
  }
  const cause = hungCause(thread?.title ?? delivery.owner, quiet);
  const outcome = endDelivery(input.store, delivery.eventId, { cause, revivable: true });
  hungTurns.set(delivery.threadId, {
    turnId: input.turn.turnId,
    at: input.now,
    stopped: false,
    projectId: input.projectId,
    taskId: delivery.taskId,
  });
  // Blocked after the retry limit: the Blocked problem names this cause instead.
  if (outcome?.state === "queued")
    problems.set(key, {
      targetTurnId: input.turn.turnId,
      cause,
      fix: { id: `session:${delivery.threadId}`, label: "Restart agent" },
    });
  else problems.delete(key);
  await input.interrupt(delivery.threadId, input.turn.turnId);
  return "hung";
};

export function bounceUnavailableMessages(
  store: BoardStore,
  projectId: string,
  threads: ReadonlyArray<OrchestrationThreadShell>,
) {
  const queued = store.db
    .prepare(`SELECT d.message_id,m.native_thread_id AS thread_id
      FROM turnless_message_deliveries d LEFT JOIN turnless_task_members m
        ON m.project_id=d.project_id AND m.actor=d.recipient
      WHERE d.project_id=? AND (d.state='queued' OR (d.state='delivered' AND d.settled_at IS NULL))`)
    .all(projectId) as Array<{ message_id: string; thread_id: string | null }>;
  for (const row of queued) {
    const thread = threads.find((t) => t.id === row.thread_id && t.projectId === projectId);
    const archived =
      row.thread_id &&
      store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='turnless_agent_roster'").get()
        ? (store.db
            .prepare(`SELECT lifecycle FROM turnless_agent_roster
        WHERE project_id=? AND native_thread_id=?`)
            .get(projectId, row.thread_id) as { lifecycle: string } | undefined)
        : undefined;
    if (!thread || thread.archivedAt !== null || archived?.lifecycle === "archived")
      bounceMessage(store, row.message_id, "the recipient's thread is gone or archived", {
        recipientGone: true,
      });
  }
}

const reconcileRemoteJobsAtStartup = createRemoteJobStartupReconciler();

export function reportWorkflowHolds(
  store: BoardStore,
  projectId: string,
  threads: ReadonlyArray<OrchestrationThreadShell>,
  problems: Map<string, DeliveryProblem>,
) {
  for (const thread of threads)
    if (thread.projectId === projectId) problems.delete(`workflow:${thread.id}`);
  for (const hold of heldWorkflowTasks(store, projectId))
    problems.set(`workflow:${hold.threadId}`, {
      cause: hold.status,
      informational: true,
      fix: null,
    });
}

const makeTaskDelivery = Effect.gen(function* () {
  const environment = yield* HostProcessEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const query = yield* ProjectionSnapshotQuery;
  const boardView = yield* BoardViewService;
  const engine = yield* OrchestrationEngineService;
  const provider = yield* ProviderService;
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* Crypto.Crypto;
  // Optional so delivery runs in hosts without a provider registry.
  const registry = yield* Effect.serviceOption(ProviderRegistry);
  // Optional too: with them, a making skill's review, second round and release start here.
  const serverSettings = yield* Effect.serviceOption(ServerSettingsService);
  const serverConfig = yield* Effect.serviceOption(ServerConfig);
  const stateDir = Option.getOrUndefined(serverConfig)?.stateDir;
  const context = yield* Effect.context<never>();
  const root = environment.TURNLESS_EXPERIMENT_ROOT;
  const projectBoard = yield* makeProjectBoardService(root, query);
  const actAsRosterKeepalive = yield* makeActAsRosterKeepalive({ projectBoard, query, engine });
  const run = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.runPromiseWith(context)(Effect.exit(effect)).then((exit) => {
      if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      return exit.value;
    });

  /**
   * What a task delivery opens with, for the seat's current CLI conversation. "Where
   * you are", built from its Board record by a query (no model), opens every
   * delivery: in full for a new conversation or after the CLI compacted its history,
   * otherwise only the lines new since that conversation last saw it (or one line
   * saying nothing changed). Its notes go in full only when that conversation hasn't
   * seen them as they are now; otherwise one line points to notes.read. `shown`
   * records what it was given, kept once the provider takes the delivery in.
   */
  const deliveryContextUntimed = async (
    store: BoardStore,
    who: { actor: string; threadId: string; projectId: string },
    fixed: number,
    treeOnly = false,
    notes = ownerNotes(who.threadId),
  ): Promise<{
    longMemory: string;
    notes: string | null;
    notesUnchanged: boolean;
    shown: DeliveryNote | null;
    treeShown: DeliveryNote | null;
  }> => {
    if (!root) return { longMemory: "", notes, notesUnchanged: false, shown: null, treeShown: null };
    try {
      const [state] = await run(sql<{ compacted: string | null; cursor: string | null }>`
        SELECT
          (SELECT max(created_at) FROM projection_thread_activities
            WHERE thread_id=${who.threadId} AND kind='context-compaction') AS compacted,
          (SELECT resume_cursor_json FROM provider_session_runtime
            WHERE thread_id=${who.threadId}) AS cursor`);
      const previous = readShown(store, who.threadId);
      const current = {
        conversation: conversationOf(state?.cursor),
        compacted: state?.compacted ?? "",
        notes: notesDigest(notes),
      };
      const due = contextDue(previous, current);
      // A history-tree seat's new conversation also opens with its tree's view.
      const treeReceipt = readTreeShown(store, who.threadId);
      const treeDue = historyTreeSeats(root).has(who.threadId) && (due.view || previous?.treePending === true) && (!treeReceipt || viewDue(treeReceipt, current).show);
      let treeText = "";
      const tree = (room: number) => (treeText = treeDue ? historyTreeResume(root, who.threadId, room) : "");
      if (treeOnly) {
        const longMemory = fitLongMemory(fixed, null, tree).longMemory;
        return { longMemory, notes, notesUnchanged: false, shown: null, treeShown: treeText ? treeShownNote(who.threadId, current) : null };
      }
      if (!whereYouAreEnabled(root)) {
        const longMemory = fitLongMemory(fixed, null, tree).longMemory;
        const pending = treeDue && treeText === "";
        return {
          longMemory,
          notes,
          notesUnchanged: !due.notes,
          shown: due.record || pending || previous?.treePending
            ? shownNote(who.threadId, { ...(due.record ?? current), ...(pending ? { treePending: true } : {}) })
            : null,
          treeShown: treeText ? treeShownNote(who.threadId, current) : null,
        };
      }
      // A record from before line hashes were kept gets the full view once.
      const view = fitLongMemory(
        fixed,
        (room) =>
          whereYouAreView(
            store,
            { actor: who.actor, nativeThreadId: who.threadId, projectId: who.projectId },
            due.view ? undefined : previous?.view,
            room,
          ),
        tree,
      );
      const seen = view.seen ?? [];
      const viewChanged = seen.join(",") !== (previous?.view ?? []).join(",");
      const pending = treeDue && treeText === "";
      return {
        longMemory: view.longMemory,
        notes,
        notesUnchanged: !due.notes,
        shown:
          due.record || viewChanged || pending || previous?.treePending
            ? shownNote(who.threadId, { ...(due.record ?? current), view: seen, ...(pending ? { treePending: true } : {}) })
            : null,
        treeShown: treeText ? treeShownNote(who.threadId, current) : null,
      };
    } catch (cause) {
      // A convenience: delivery never fails because of it, and gives the notes in full.
      void run(
        Effect.logWarning("Delivery context failed; delivering without the view", cause),
      ).catch(() => {});
      return { longMemory: "", notes, notesUnchanged: false, shown: null, treeShown: null };
    }
  };
  // A slow turn-start context step is a record of its own, so a freeze names it (issue #14).
  const deliveryContext = async (
    ...args: Parameters<typeof deliveryContextUntimed>
  ): ReturnType<typeof deliveryContextUntimed> => {
    const started = performance.now();
    try {
      return await deliveryContextUntimed(...args);
    } finally {
      const durationMs = Math.round(performance.now() - started);
      if (durationMs >= 250) {
        void run(
          Effect.withSpan(Effect.void, "turnless.slow-turn-start", {
            attributes: { step: "deliveryContext", durationMs, treeOnly: args[3] === true },
          }),
        ).catch(() => {});
      }
    }
  };

  const stopLoopMonitor = startEventLoopMonitor((delay) => {
    // A span (not a log line), so it lands in server.trace.ndjson with the rest.
    void run(
      Effect.withSpan(Effect.void, "turnless.event-loop-delay", { attributes: { ...delay } }),
    ).catch(() => {});
  });
  yield* Effect.addFinalizer(() => Effect.sync(stopLoopMonitor));
  // What held the loop during each freeze of 2 s or more, by stack (issue #14).
  const stopFreezeProfiler = startLoopFreezeProfiler((freeze) => {
    void run(
      Effect.withSpan(Effect.void, "turnless.loop-freeze", {
        attributes: {
          durationMs: freeze.durationMs,
          samples: freeze.samples,
          stacks: freeze.stacks.join(" | "),
        },
      }),
    ).catch(() => {});
  });
  yield* Effect.addFinalizer(() => Effect.sync(stopFreezeProfiler));

  const problems = new DeliveryProblemMap(() => new Date().toISOString());
  const loopProblemKeysByProject = new Map<string, Set<string>>();
  const spendProblemKeysByProject = new Map<string, Set<string>>();
  const dailyUsageCheckedAt = new Map<string, number>();
  // Scratch use per seat and the low-disk episode; checked off the tick (see runDiskCheck).
  const diskGuard = new DiskGuard();
  const notIdleSince = new Map<string, number>();
  // Failed starts whose session was stopped so a new start can supersede them.
  const failedStartStops = new Map<string, number>();
  // Threads whose next failed-start retry skips the backoff once (Restart agent).
  const retryNow = new Set<string>();
  // Threads whose turns the app keeps refusing as "not now", since when.
  const refusedSince = new Map<string, number>();
  // An update asks delivery to drain before it quits Turnless (scripts/turnless-restore.sh
  // touches <root>/draining): no new turns start, so the quit cuts none off. Turns delivery
  // started that are still running after DRAIN_INTERRUPT_MS are interrupted cleanly and
  // continue after the restart. Turns a person started are never interrupted; the
  // installer waits for them. A request older than DRAIN_MAX_MS is stale and ignored.
  const drainingSince = (): number | null => {
    if (root === undefined) return null;
    try {
      const at = NodeFS.statSync(NodePath.join(root, "draining")).mtimeMs;
      return Date.now() - at < DRAIN_MAX_MS ? at : null;
    } catch {
      return null;
    }
  };
  let admissionsPaused = false;
  const startSlot = () => !admissionsPaused && drainingSince() === null;
  const drainInterrupted = new Set<string>();
  const interruptForDrain = async (
    current: OrchestrationShellSnapshot,
    all: ReadonlyArray<Board>,
  ) => {
    const since = drainingSince();
    if (since === null || Date.now() - since < DRAIN_INTERRUPT_MS) return;
    const delivered = new Set<string>();
    for (const board of all)
      await withStore(board, (store) => {
        for (const delivery of startedDeliveries(store, board.projectId))
          if (delivery.turnId) delivered.add(delivery.turnId);
      });
    for (const { threadId, turnId } of drainInterruptTargets(current.threads, delivered)) {
      if (drainInterrupted.has(turnId)) continue;
      drainInterrupted.add(turnId);
      await dispatchThread("thread.turn.interrupt", threadId, { turnId });
    }
  };
  const hungMs = hungTurnMs(environment.TURNLESS_HUNG_TURN_MINUTES);
  const hungToolLimitMs = hungToolMs(environment.TURNLESS_HUNG_TOOL_MINUTES);
  // Turns delivery interrupted as hung: escalated to a session stop if the
  // interrupt doesn't take, and the task whose health-line problem they own.
  const hungTurns: HungTurns = new Map();
  // Stretches the loop didn't run: the Mac slept or the app froze. Kept for a day.
  const tickGaps: TickGap[] = [];
  let awakeAt: number | null = null;
  /**
   * The time now, noting a pause since the loop last read it. A timer reads it every 10 s
   * while the loop runs, so a slow tick is no pause; every hung check reads it too, as a
   * sleep can end partway through a tick, before the timer runs again.
   */
  const awakeNow = () => {
    const now = Date.now();
    if (awakeAt !== null && now - awakeAt > TICK_GAP_MS) tickGaps.push({ from: awakeAt, to: now });
    while (tickGaps.length > 0 && now - tickGaps[0]!.to > DAY_MS) tickGaps.shift();
    awakeAt = now;
    return now;
  };
  yield* Effect.sync(awakeNow).pipe(Effect.delay(AWAKE_CHECK), Effect.forever, Effect.forkScoped);
  let heartbeat = 0;
  let enabled = false;

  class SavedSetupFailure extends Error {}
  const savedSetupFailed = async (error: unknown) => {
    problems.set("boards", {
      cause: "Turnless couldn't read its saved setup. Try again.",
      fix: { id: "reload:all", label: "Try again" },
    });
    await run(
      Effect.logWarning("turnless.delivery.saved-setup-unreadable", {
        detail: message(error),
        error,
      }),
    );
    return new SavedSetupFailure("Turnless couldn't read its saved setup. Try again.");
  };
  const boards = async (): Promise<ReadonlyArray<Board>> => {
    if (root === undefined) return [];
    try {
      return await run(
        boardView
          .listProjects("heartbeat_internal")
          .pipe(
            Effect.catchTag("BoardViewFailure", (failure) =>
              failure.reason === "not_configured" ? Effect.succeed([]) : Effect.fail(failure),
            ),
          ),
      );
    } catch (error) {
      // Every caller must fail, rather than treating a damaged catalog as empty.
      throw await savedSetupFailed(error);
    }
  };
  const withStore = async <A>(board: Board, use: (store: BoardStore) => Promise<A> | A) => {
    const store = openExistingBoardStore({ path: board.database, readOnly: false });
    try {
      return await use(store);
    } finally {
      store.close();
    }
  };
  // A message that crossed Boards and bounced on its recipient's Board is news on its sender's Board.
  const relayLinkBounces = async (all: ReadonlyArray<Board>) => {
    const relay = async (board: Board, id: string, cause: string | null | undefined) => {
      for (const other of all) {
        if (other.database === board.database) continue;
        try {
          if (await withStore(other, (store) => relayLinkBounce(store, id, cause))) return true;
        } catch (error) {
          await run(
            Effect.logWarning("turnless.message-link.bounce-relay-failed", {
              projectId: other.projectId,
              error: message(error),
            }),
          );
        }
      }
      return false;
    };
    for (const board of all) {
      try {
        const bounces = await withStore(board, (store) =>
          linkBounces(store).map((id) => ({ id, cause: linkBounceCause(store, id) })),
        );
        for (const { id, cause } of bounces)
          if (await relay(board, id, cause))
            await withStore(board, (store) => markLinkBounceRelayed(store, id));
      } catch (error) {
        await run(
          Effect.logWarning("turnless.message-link.bounce-relay-failed", {
            projectId: board.projectId,
            error: message(error),
          }),
        );
      }
    }
  };
  // A key the user saved into ActAs /new/ wakes the custody seat (the seat custody names) once, on the Board its roster seat is on.
  const actAsVaultNewWake = yield* makeActAsVaultNewWake({
    wake: (event, seatId) =>
      Effect.tryPromise({
        try: async () => {
          const infrastructureThreadId = seatId;
          if (infrastructureThreadId === undefined)
            throw new VaultWakeError({ cause: "Custody did not name a seat." });
          for (const board of await boards()) {
            const queued = await withStore(board, (store) => {
              const seat = activeRosterSeats(store).find(
                (row) => row.threadId === infrastructureThreadId,
              );
              if (!seat) return false;
              queueDiskNotice(store, {
                id: `turnless-vault-new:${event.occurredAt}:${event.path}`,
                title: "New key to file",
                body: vaultNewWakeBody(event),
                projectId: seat.projectId,
                nativeThreadId: infrastructureThreadId,
              });
              return true;
            });
            if (queued) return;
          }
          throw new VaultWakeError({ cause: "The custody seat is missing from the roster." });
        },
        catch: (cause) =>
          Schema.is(VaultWakeError)(cause) ? cause : new VaultWakeError({ cause }),
      }),
  });
  const shell = () => run(query.getShellSnapshot().pipe(Effect.timeout("5 seconds")));
  // An unreadable notes file never holds up delivery; the task goes without them.
  const ownerNotes = (threadId: string): string | null => {
    if (root === undefined) return null;
    try {
      return readNotes(root, threadId);
    } catch {
      return null;
    }
  };
  const toolReadiness = (thread: OrchestrationThreadShell, current: OrchestrationShellSnapshot) =>
    run(inspectDeliveryReadiness(provider, thread, current));
  const readinessSince = new Map<string, { reason: string; since: number }>();
  const readinessRestarted = new Map<string, string>();
  const restartForReadiness = async (
    thread: OrchestrationThreadShell,
    current: OrchestrationShellSnapshot,
    readiness: { state: string; reason: string; recovery?: string },
  ) => {
    return restartForReadinessOnce({
      threadId: thread.id,
      readiness,
      sessionStatus: thread.session?.status,
      restarted: readinessRestarted,
      restart: async () => {
        await run(
          engine.dispatch({
            type: "thread.session.stop",
            commandId: `turnless-readiness-restart:${thread.id}:${Date.now()}`,
            threadId: ThreadId.make(thread.id),
            expectedSnapshotSequence: current.snapshotSequence,
            createdAt: new Date().toISOString(),
          } as never),
        );
      },
    });
  };
  const recordReadiness = (
    thread: OrchestrationThreadShell,
    readiness: { state: string; reason: string; recovery?: string },
  ) => {
    const prior = readinessSince.get(thread.id);
    const since = prior?.reason === readiness.reason ? prior.since : Date.now();
    readinessSince.set(thread.id, { reason: readiness.reason, since });
    const transient = readiness.recovery !== "account" && Date.now() - since < NEVER_STARTED_MS;
    problems.set(`readiness:${thread.id}`, {
      cause: `${readinessCause(thread.title, readiness)}.`,
      ...readinessRaw(readiness),
      ...readinessProblemFix(readiness, thread.id),
      ...(transient ? { informational: true, fix: null } : {}),
    });
    return !transient;
  };
  const client = { shell };
  const receiptCache = new Map<
    string,
    Promise<{ turnId: string | null; acceptedAt?: string } | null>
  >();
  const providerAcceptedInput = (threadId: string, messageId: string) => {
    const key = JSON.stringify([threadId, messageId]);
    const cached = receiptCache.get(key);
    if (cached) return cached;
    const result = run(sql<{ turnId: string | null; acceptedAt?: string }>`
      SELECT turn_id AS "turnId", created_at AS "acceptedAt" FROM projection_thread_activities
      WHERE thread_id=${threadId} AND kind='provider.turn.input.accepted'
        AND created_at>=(SELECT created_at FROM projection_thread_messages WHERE thread_id=${threadId} AND message_id=${messageId})
        AND json_extract(payload_json,'$.requestId')=${messageId}
      ORDER BY sequence DESC LIMIT 1
    `).then((rows) => rows[0] ?? null);
    receiptCache.set(key, result);
    return result;
  };
  /**
   * Without this a seat whose turn ran but wasn't recorded stayed busy for good; see
   * latestMessageAdopted.
   */
  const adoptedLatestMessage = async (thread: OrchestrationThreadShell) => {
    if (
      !latestMessageAdopted(thread, { messageAt: thread.latestUserMessageAt ?? "", acceptedAt: "" })
    )
      return false;
    const [latest] = await run(sql<{ latestMessageId: string; messageAt: string }>`
      SELECT message_id AS "latestMessageId", created_at AS "messageAt"
      FROM projection_thread_messages WHERE thread_id=${thread.id} AND role='user'
      ORDER BY created_at DESC, message_id DESC LIMIT 1`);
    if (!latest || latest.messageAt !== thread.latestUserMessageAt) return false;
    const accepted = await providerAcceptedInput(thread.id, latest.latestMessageId);
    return latestMessageAdopted(
      thread,
      accepted?.acceptedAt
        ? { messageAt: latest.messageAt, acceptedAt: accepted.acceptedAt }
        : null,
    );
  };
  /** Idle-only admission, counting a latest message the provider adopted as settled. */
  const startState = async (thread: OrchestrationThreadShell) => {
    const state = idleOnlyStartState(thread);
    return state === "busy" && (await adoptedLatestMessage(thread)) ? "idle" : state;
  };
  const turnForMessage = (threadId: string, messageId: string) =>
    run(
      sql<{ turnId: string | null; state: string; startedAt: string | null; requestedAt: string }>`
        SELECT turn_id AS "turnId", state, started_at AS "startedAt", requested_at AS "requestedAt"
        FROM projection_turns
        WHERE thread_id=${threadId} AND pending_message_id=${messageId}`,
    ).then((rows) => rows[0] ?? null);
  const turnById = (threadId: string, turnId: string) =>
    run(sql<{ turnId: string; state: string; startedAt: string | null; requestedAt: string }>`
      SELECT turn_id AS "turnId", state, started_at AS "startedAt", requested_at AS "requestedAt"
      FROM projection_turns WHERE thread_id=${threadId} AND turn_id=${turnId}
    `).then((rows) => rows[0] ?? null);
  // The latest activity row and message change on the thread since the turn
  // started; delivery runs one turn per thread, so these belong to that turn.
  const activitySince = (threadId: string, since: string) =>
    run(
      sql<{ activity: string | null; message: string | null; openToolSince: string | null }>`
        SELECT
          (SELECT MAX(created_at) FROM projection_thread_activities
            WHERE thread_id=${threadId} AND created_at>=${since}) AS activity,
          (SELECT MAX(updated_at) FROM projection_thread_messages
            WHERE thread_id=${threadId} AND updated_at>=${since}) AS message,
          (SELECT MIN(s.created_at) FROM projection_thread_activities s
            WHERE s.thread_id=${threadId} AND s.created_at>=${since} AND s.kind='tool.started'
              AND json_extract(s.payload_json,'$.toolCallId') IS NOT NULL
              -- A completion comes after its start: bounding it keeps this to the turn's
              -- own rows. Unbounded, it compared every start with every completion in
              -- the thread's whole history (seconds per tick on long threads, blocking
              -- the server for everyone).
              AND NOT EXISTS (SELECT 1 FROM projection_thread_activities c
                WHERE c.thread_id=s.thread_id AND c.created_at>=s.created_at
                  AND c.kind IN ('tool.completed','tool.denied')
                  AND json_extract(c.payload_json,'$.toolCallId')=json_extract(s.payload_json,'$.toolCallId'))
          ) AS openToolSince`,
    ).then((rows) => rows[0] ?? { activity: null, message: null, openToolSince: null });
  // A turn held for account capacity is projected as started when it was requested, so
  // the watchdog measures from when its session first ran it (the event's real time).
  const runningSince = new Map<string, { turnId: string; at: string | null }>();
  const turnRunningSince = async (threadId: string, turnId: string, projected: string) => {
    let known = runningSince.get(threadId);
    if (known?.turnId !== turnId || known.at === null) {
      const rows = await run(sql<{ at: string | null }>`
        SELECT MIN(occurred_at) AS at FROM orchestration_events
        WHERE aggregate_kind='thread' AND stream_id=${threadId} AND event_type='thread.session-set'
          AND json_extract(payload_json,'$.session.activeTurnId')=${turnId}`);
      known = { turnId, at: rows[0]?.at ?? null };
      runningSince.set(threadId, known);
    }
    return known.at !== null && Date.parse(known.at) > Date.parse(projected) ? known.at : projected;
  };
  // The seat's lead and the roster operator, told once: a stable ID per key and recipient.
  const notifySeatLeads = async (
    thread: OrchestrationThreadShell,
    current: OrchestrationShellSnapshot,
    key: string,
    note: { readonly title: string; readonly body: string },
  ) => {
    const scope = {
      projectId: thread.projectId,
      invokingThreadId: thread.id,
      threads: current.threads,
      workspaceRoot: root ?? null,
    };
    const targets: string[] = await run(
      projectBoard.roster<string[]>(scope, (store, principal) => {
        const roster = readRoster(
          store,
          thread.projectId,
          principal.rosterThreads,
          principal.attachedProjectIds ?? [thread.projectId],
        );
        const self = roster.members.find((member) => member.id === thread.id);
        const operator = roster.members.find((member) => member.role === "operator");
        return [...new Set([self?.reportsTo, operator?.id].filter((id): id is string => !!id))];
      }),
    );
    for (const recipient of targets) {
      const id = `turnless-message:${createHash("sha256")
        .update(`${key}\\0${recipient}`)
        .digest("hex")}`;
      await run(
        projectBoard.execute(scope, {
          command: "message",
          id,
          to: ThreadId.make(recipient),
          ...note,
        }),
      );
    }
  };

  // A seat whose last turn its account stopped (usage limit or sign-out) and that
  // pooled recovery could not move to another ready account. Its wait row is the
  // recovery's; mark the seat waiting and tell its lead and the operator once.
  const accountStopsNotified = new Set<string>();
  const noteAccountStops = async (
    current: OrchestrationShellSnapshot,
    seatIds: Iterable<string>,
  ) => {
    const stopped: OrchestrationThreadShell[] = [];
    for (const id of seatIds) {
      const thread = current.threads.find((candidate) => candidate.id === id);
      if (
        thread?.latestTurn?.state === "error" &&
        !isSessionBusy(thread.session)
      )
        stopped.push(thread);
      else problems.delete(`account:${id}`);
    }
    if (stopped.length === 0) return;
    const pairs = JSON.stringify(stopped.map((thread) => [thread.id, thread.latestTurn!.turnId]));
    const rows = await run(sql<{
      threadId: string;
      summary: string;
      reason: string | null;
      cause: string | null;
      nextCheckAt: number | null;
    }>`
      SELECT a.thread_id AS "threadId", a.summary,
        json_extract(a.payload_json,'$.reason') AS reason,
        json_extract(a.payload_json,'$.cause') AS cause,
        json_extract(a.payload_json,'$.nextCheckAt') AS "nextCheckAt"
      FROM json_each(${pairs}) AS p
      JOIN projection_thread_activities a
        ON a.thread_id = json_extract(p.value,'$[0]') AND a.turn_id = json_extract(p.value,'$[1]')
      WHERE a.kind = 'provider.capacity.waiting'
        AND json_extract(a.payload_json,'$.cause') IN ('usage-limit','signed-out')
      ORDER BY a.sequence DESC, a.created_at DESC`);
    for (const thread of stopped) {
      const wait = rows.find((row) => row.threadId === thread.id);
      // Still choosing among accounts it could not read is not a stop yet.
      const notice =
        wait && wait.reason !== "capacity-unknown"
          ? accountStopNotice(thread.id, thread.title, wait)
          : null;
      if (!wait || !notice) {
        problems.delete(`account:${thread.id}`);
        continue;
      }
      problems.set(`account:${thread.id}`, notice.problem);
      const key = `account-stop\\0${thread.id}\\0${thread.latestTurn!.turnId}\\0${wait.cause}`;
      if (accountStopsNotified.has(key)) continue;
      try {
        await notifySeatLeads(thread, current, key, { title: notice.title, body: notice.body });
        accountStopsNotified.add(key);
      } catch (cause) {
        // Stable message IDs make this safe to retry on the next monitor tick.
        await run(
          Effect.logWarning("account stop Board notification failed", {
            threadId: thread.id,
            cause,
          }),
        );
      }
    }
  };

  // An account the registry flips from signed in to signed out tells each Board's
  // operator once. Accounts are only compared with this process's earlier looks.
  const accountAuthSeen = new Map<string, string>();
  const noteSignedOutAccounts = async (all: ReadonlyArray<Board>) => {
    if (Option.isNone(registry)) return;
    const changed = accountSignOuts(accountAuthSeen, await run(registry.value.getProviders));
    for (const provider of changed)
      for (const board of all)
        await withStore(board, (store) => {
          const installed = store.db
            .prepare("SELECT 1 FROM sqlite_schema WHERE name='turnless_agent_roster'")
            .get();
          if (!installed) return;
          const operator = store.db
            .prepare(
              `SELECT native_thread_id AS threadId FROM turnless_agent_roster
               WHERE project_id=? AND role='operator' AND lifecycle='active' LIMIT 1`,
            )
            .get(board.projectId) as { threadId: string } | undefined;
          if (!operator) return;
          const notice = accountSignedOutNotice(provider, board.projectId);
          queueDiskNotice(store, {
            ...notice,
            projectId: board.projectId,
            nativeThreadId: operator.threadId,
          });
        }).catch((cause) =>
          run(
            Effect.logWarning("account sign-out Board notification failed", {
              instanceId: provider.instanceId,
              cause: message(cause),
            }),
          ),
        );
  };

  const pendingStartHealth = async (
    threadId: string,
    messageId: string,
    startedAt: string,
    thread: OrchestrationThreadShell | undefined,
    current: OrchestrationShellSnapshot,
  ) => {
    const live = await run(
      providerStartIsHeld(ThreadId.make(threadId), messageId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      ),
    );
    if (!live) {
      problems.delete(`held:${threadId}`);
      return false;
    }
    const elapsed = Date.now() - Date.parse(startedAt);
    const latest = await run(
      latestStartCapacity(ThreadId.make(threadId), messageId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      ),
    );
    if (
      thread &&
      latest?.kind === "provider.capacity.waiting" &&
      latest.reason === "waiting-for-subscription-quota" &&
      latest.eventId
    ) {
      try {
        await notifySeatLeads(thread, current, `capacity-wait\\0${latest.eventId}`, {
          title: `${thread.title} is waiting for provider quota`,
          body: `${thread.title} cannot start because its provider account is waiting for subscription quota. The seat is marked as waiting on the Board, and Turnless will check provider capacity again automatically. The quota reset time is not available.`,
        });
      } catch (cause) {
        // Stable message IDs make this safe to retry on the next monitor tick.
        await run(Effect.logWarning("quota wait Board notification failed", { threadId, cause }));
      }
    }
    if (elapsed < NEVER_STARTED_MS && latest?.reason !== "waiting-for-subscription-quota")
      return true;
    // A claim made by this process may still be queued or crossing the provider boundary.
    // A live turn is adoption even if its projection/receipt has not caught up yet.
    if (
      latest?.kind === "provider.capacity.claimed" &&
      (latest.sequence > (engine.bootSequence ?? 0) ||
        thread?.session?.activeTurnId ||
        thread?.session?.status === "running" ||
        thread?.backgroundLiveness)
    ) {
      problems.delete(`held:${threadId}`);
      return true;
    }
    if (
      latest?.kind === "provider.capacity.claimed" &&
      (await run(provider.listSessions())).some((session) => session.threadId === threadId)
    ) {
      problems.delete(`held:${threadId}`);
      return true;
    }
    const capacity =
      latest?.kind === "provider.capacity.claimed"
        ? { reason: "start-uncertain", summary: latest.summary }
        : latest?.kind === "provider.capacity.waiting"
          ? {
              ...latest,
              blocker: latest.blockerKind
                ? { kind: latest.blockerKind, detail: latest.blockerDetail }
                : null,
            }
          : null;
    // Selected is an in-flight admission, not evidence of an abandoned start.
    const problem = capacity
      ? pendingStartProblem(threadId, thread?.title ?? "This agent", elapsed, capacity)
      : null;
    if (problem) problems.set(`held:${threadId}`, problem);
    else problems.delete(`held:${threadId}`);
    return true;
  };
  // A seat's own message-mode question is answered by its next message, and nobody
  // watches a seat's chat. When only such questions hold an otherwise idle seat, a
  // Board delivery dismisses them and goes ahead. Approvals and native questions stay.
  const clearMessageQuestions = async (
    thread: OrchestrationThreadShell,
  ): Promise<OrchestrationThreadShell> => {
    if (
      !thread.hasPendingUserInput ||
      idleOnlyStartState({ ...thread, hasPendingUserInput: false }) !== "idle"
    )
      return thread;
    const dismissed = await run(
      dismissMessageQuestions(
        ThreadId.make(thread.id),
        `${TURNLESS_DELIVERY_PREFIX}question:${thread.id}`,
      ).pipe(
        Effect.provideService(ProjectionSnapshotQuery, query),
        Effect.provideService(OrchestrationEngineService, engine),
        Effect.orElseSucceed(() => 0),
      ),
    );
    return dismissed > 0 ? { ...thread, hasPendingUserInput: false } : thread;
  };
  const noteBusyRecipient = async (thread: OrchestrationThreadShell) => {
    const since = notIdleSince.get(thread.id) ?? Date.now();
    notIdleSince.set(thread.id, since);
    const elapsed = Date.now() - since;
    const alive =
      isSessionBusy(thread.session) ||
      thread.backgroundLiveness != null ||
      thread.hasPendingApprovals ||
      thread.hasPendingUserInput;
    const dead =
      !alive &&
      elapsed >= STUCK_MS &&
      Boolean(
        await run(
          interruptedProviderStart(thread.id, engine.bootSequence ?? 0).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          ),
        ),
      ) &&
      !(await run(provider.listSessions())).some((session) => session.threadId === thread.id);
    const problem = busyRecipientProblem(thread, elapsed, dead);
    if (problem) problems.set(`stuck:${thread.id}`, problem);
    else problems.delete(`stuck:${thread.id}`);
    if (alive && !thread.hasPendingApprovals && !thread.hasPendingUserInput)
      notIdleSince.delete(thread.id);
  };
  // Continuations and human turns have no delivery event. Report hangs without
  // automatically interrupting work whose ownership is outside this loop.
  const watchOtherRunningTurns = async (
    store: BoardStore,
    board: Board,
    current: OrchestrationShellSnapshot,
  ) => {
    const nativeTurns = new Map<string, string | null | undefined>(
      current.threads.map((thread) => [thread.id, thread.session?.activeTurnId]),
    );
    const owned = new Set(
      startedDeliveries(store, board.projectId)
        .filter((delivery) => {
          const nativeTurn = nativeTurns.get(delivery.threadId ?? "");
          return !nativeTurn || delivery.turnId === nativeTurn;
        })
        .map((delivery) => delivery.threadId),
    );
    for (const thread of current.threads) {
      if (thread.projectId !== board.projectId || owned.has(thread.id)) continue;
      // An agent.run's turn ends by its own limit (sweepAgentRuns), never as a hang.
      if (isAgentRunThreadId(thread.id)) continue;
      if (!thread.session?.activeTurnId) {
        if (!hungTurns.has(thread.id)) problems.delete(`hung:${thread.id}`);
        continue;
      }
      const projected =
        thread.latestTurn?.turnId === thread.session.activeTurnId
          ? (thread.latestTurn.startedAt ??
            thread.latestTurn.requestedAt ??
            thread.session.updatedAt)
          : thread.session.updatedAt;
      // The real start is never earlier, so a recent projected start needs no lookup.
      if (Date.now() - Date.parse(projected) < hungMs) {
        if (!hungTurns.has(thread.id)) problems.delete(`hung:${thread.id}`);
        continue;
      }
      const since = await turnRunningSince(thread.id, thread.session.activeTurnId, projected);
      const activity = await activitySince(thread.id, since);
      reportUnownedRunningTurn({
        thread,
        since,
        now: awakeNow(),
        activity,
        thresholdMs: hungMs,
        toolThresholdMs: hungToolLimitMs,
        gaps: tickGaps,
        problems,
      });
    }
  };

  const dispatchThread = (
    type: "thread.turn.interrupt" | "thread.session.stop",
    threadId: string,
    extra: { turnId?: string; expectedSnapshotSequence?: number } = {},
  ) => {
    const createdAt = new Date().toISOString();
    return Effect.runPromiseWith(context)(
      Effect.exit(
        engine.dispatch({
          type,
          commandId: `turnless-hung:${type}:${threadId}:${createdAt}`,
          threadId: ThreadId.make(threadId),
          ...extra,
          createdAt,
        } as never),
      ),
    );
  };

  // A turn start the provider refused (session couldn't start, tool list not ready,
  // ...). Its message stays unadopted, so the thread looks busy until a new start
  // supersedes it. `safe` means the failure is known to precede sending.
  type FailedStart = {
    commandId: string;
    messageId: string;
    activityId: string;
    createdAt: string;
    safe: number | null;
    toolReadiness: number | null;
    code: string | null;
    detail: string | null;
  };
  const failedStart = (threadId: string, messageId?: string) =>
    run(
      sql<FailedStart>`
        SELECT m.command_id AS "commandId",
          json_extract(m.payload_json,'$.messageId') AS "messageId",
          json_extract(f.payload_json,'$.activity.id') AS "activityId",
          json_extract(m.payload_json,'$.createdAt') AS "createdAt",
          json_extract(f.payload_json,'$.activity.payload.safeToRetry') AS "safe",
          json_extract(f.payload_json,'$.activity.payload.toolReadinessBlocked') AS "toolReadiness",
          json_extract(f.payload_json,'$.activity.payload.code') AS "code",
          json_extract(f.payload_json,'$.activity.payload.detail') AS "detail"
        FROM (SELECT * FROM orchestration_events
          WHERE aggregate_kind='thread' AND stream_id=${threadId} AND event_type='thread.message-sent'
            AND json_extract(payload_json,'$.role')='user'
            AND (${messageId ?? null} IS NULL OR json_extract(payload_json,'$.messageId')=${messageId ?? null})
          ORDER BY sequence DESC LIMIT 1) m
        JOIN orchestration_events f ON f.aggregate_kind='thread' AND f.stream_id=m.stream_id
          AND f.sequence>m.sequence
          AND json_extract(m.payload_json,'$.messageId')=json_extract(f.payload_json,'$.activity.payload.requestId')
        WHERE f.aggregate_kind='thread' AND f.stream_id=${threadId}
          AND f.event_type='thread.activity-appended'
          AND json_extract(f.payload_json,'$.activity.kind')='provider.turn.start.failed'
          AND f.sequence>m.sequence
          AND (${messageId ?? null} IS NULL OR json_extract(f.payload_json,'$.activity.payload.requestId')=${messageId ?? null})
        ORDER BY f.sequence DESC LIMIT 1`,
    ).then((rows) => rows[0] ?? null);
  /**
   * Consecutive failed starts on a thread since its provider last took input in, from
   * the event log, so the retry backoff survives restarts and holds for older builds
   * sharing the Board. A failure carries its attempt's request time.
   */
  const failedStartStreak = (threadId: string) =>
    run(sql<{ attempts: number; firstAt: string | null; lastAt: string | null }>`
      SELECT COUNT(*) AS attempts, MIN(occurred_at) AS "firstAt", MAX(occurred_at) AS "lastAt"
      FROM orchestration_events
      WHERE aggregate_kind='thread' AND stream_id=${threadId} AND event_type='thread.activity-appended'
        AND sequence>coalesce((SELECT sequence FROM orchestration_events
          WHERE aggregate_kind='thread' AND stream_id=${threadId} AND event_type='thread.activity-appended'
            AND json_extract(payload_json,'$.activity.kind')='provider.turn.input.accepted'
          ORDER BY sequence DESC LIMIT 1),0)
        AND json_extract(payload_json,'$.activity.kind')='provider.turn.start.failed'`).then(
      ([row]): FailedStartStreak | null =>
        row && row.attempts > 0 && row.firstAt && row.lastAt
          ? { attempts: row.attempts, firstAt: row.firstAt, lastAt: row.lastAt }
          : null,
    );
  // A manual Restart agent retries at once; otherwise a failed start waits out its backoff.
  const failedStartRetryDue = async (
    threadId: string,
    failed?: FailedStart | null,
    sessionStatus?: string,
  ) => {
    if (retryNow.has(threadId)) return true;
    if (sessionStatus === "stopped" && failed?.detail === APP_QUIT_BEFORE_START)
      return true;
    const streak = await failedStartStreak(threadId);
    return streak === null || Date.now() >= failedStartRetryAt(streak);
  };
  // The Board's cause for a failed attempt; agents read it in their continue note.
  const failedStartCause = (thread: OrchestrationThreadShell, failed: FailedStart) =>
    `${thread.title}'s session couldn't start: ${startFailureReason(failed)}`;
  const sessionProblem = (thread: OrchestrationThreadShell, failed: FailedStart) =>
    problems.set(
      `session:${thread.id}`,
      sessionFailureProblem(
        thread.id,
        thread.title,
        `${thread.title}'s turn couldn't start.`,
        !isTurnlessDelivery(failed.commandId) &&
          failed.detail === APP_QUIT_BEFORE_START,
        startFailureRaw(failed),
      ),
    );

  const restartHolds = new Map<string, Set<string>>();
  const prepareBoard = (board: Board) =>
    withStore(board, async (store) => {
      installTaskSchema(store);
      // Cached incident reconciliation must remain an indexed owner lookup, even
      // after years of completed tasks have accumulated on a company Board.
      store.db.exec(
        "CREATE INDEX IF NOT EXISTS turnless_tasks_owner_state ON turnless_tasks(project_id,owner,state)",
      );
      const first = !restartHolds.has(board.database);
      const heldCommands = restartHolds.get(board.database) ?? new Set<string>();
      const preserved: string[] = [];
      if (first) {
        for (const sibling of (await boards()).filter(
          (candidate) => candidate.database === board.database,
        )) {
          for (const delivery of startedDeliveries(store, sibling.projectId))
            if (
              delivery.threadId &&
              delivery.messageId &&
              (await run(
                providerStartIsHeld(ThreadId.make(delivery.threadId), delivery.messageId).pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                ),
              ))
            ) {
              heldCommands.add(delivery.messageId);
            }
          for (const delivery of pendingMessageDeliveries(store, sibling.projectId))
            if (
              delivery.threadId &&
              (await run(
                providerStartIsHeld(ThreadId.make(delivery.threadId), delivery.commandId).pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                ),
              ))
            )
              heldCommands.add(delivery.commandId);
        }
        await reconcileRestartedDeliveryNotes(
          store,
          (commandId) =>
            run(sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM orchestration_events m
          WHERE m.event_type='thread.message-sent' AND m.command_id=${commandId}
            AND (EXISTS (SELECT 1 FROM projection_turns t
              WHERE t.thread_id=m.stream_id AND t.turn_id IS NOT NULL
                AND t.pending_message_id=json_extract(m.payload_json,'$.messageId'))
              OR EXISTS (SELECT 1 FROM orchestration_events a
                WHERE a.aggregate_kind='thread' AND a.stream_id=m.stream_id
                  AND a.event_type='thread.activity-appended'
                  AND json_extract(a.payload_json,'$.activity.kind')='provider.turn.input.accepted'
                  AND json_extract(a.payload_json,'$.activity.payload.requestId')=
                    json_extract(m.payload_json,'$.messageId')))
        `).then((rows) => (rows[0]?.n ?? 0) > 0),
          (commandId) => heldCommands.has(commandId),
        );
        restartHolds.set(board.database, heldCommands);
      }
      for (const delivery of startedDeliveries(store, board.projectId))
        if (delivery.messageId && heldCommands.has(delivery.messageId))
          preserved.push(delivery.eventId);
      recoverDeliveries(store, board.projectId, { preserveEventIds: preserved });
    });

  const watchStarted = async (
    store: BoardStore,
    board: Board,
    current: OrchestrationShellSnapshot,
  ) => {
    for (const delivery of startedDeliveries(store, board.projectId)) {
      let turn =
        delivery.threadId && delivery.messageId
          ? await turnForMessage(delivery.threadId, delivery.messageId)
          : null;
      const receipt =
        !turn?.turnId && delivery.threadId && delivery.messageId
          ? await providerAcceptedInput(delivery.threadId, delivery.messageId)
          : null;
      const adoptedTurnId = turn?.turnId ?? receipt?.turnId;
      const accepted = Boolean(turn?.turnId || receipt);
      if (accepted && delivery.messageId) {
        problems.delete(`held:${delivery.threadId}`);
        finishDeliveryNotes(store, delivery.messageId, true);
      }
      if (receipt?.turnId && delivery.threadId)
        turn = await turnById(delivery.threadId, receipt.turnId);
      const thread = current.threads.find((candidate) => candidate.id === delivery.threadId);
      const held =
        !accepted && delivery.threadId && delivery.messageId && delivery.startedAt
          ? await pendingStartHealth(
              delivery.threadId,
              delivery.messageId,
              delivery.startedAt,
              thread,
              current,
            )
          : false;
      if (adoptedTurnId && adoptedTurnId !== delivery.turnId)
        bindDeliveryTurn(store, delivery.eventId, adoptedTurnId);
      if (accepted && delivery.threadId) problems.delete(`session:${delivery.threadId}`);
      if (!accepted && !turn?.turnId && !held && delivery.threadId && delivery.messageId) {
        if (
          thread?.session?.status === "stopped" &&
          !(await run(provider.listSessions())).some((session) => session.threadId === thread.id)
        )
          await run(
            recoverInterruptedProviderStart(thread.id, engine.bootSequence ?? 0).pipe(
              Effect.provideService(OrchestrationEngineService, engine),
              Effect.provideService(Crypto.Crypto, crypto),
            ),
          );
        const failed = await failedStart(delivery.threadId, delivery.messageId);
        if (failed && thread) {
          const cause = failedStartCause(thread, failed);
          problems.delete(`held:${thread.id}`);
          const safe = failed.safe === 1 && isTurnlessDelivery(failed.commandId);
          if (!safe) sessionProblem(thread, failed);
          else problems.delete(`session:${thread.id}`);
          failMessageDelivery(store, delivery.messageId, { cause, counts: !safe });
          finishDeliveryNotes(store, delivery.messageId, false);
          endDelivery(store, delivery.eventId, { cause, counts: !safe });
          continue;
        }
      }
      if (turn && endCause[turn.state]) {
        const thread = current.threads.find((candidate) => candidate.id === delivery.threadId);
        const detail = turn.state === "error" && thread?.session?.lastError;
        endDelivery(store, delivery.eventId, {
          cause: detail ? `${endCause[turn.state]}: ${detail}` : endCause[turn.state]!,
          completed: turn.state === "completed",
        });
        continue;
      }
      if (turn?.turnId && turn.state === "running" && delivery.threadId) {
        const since = await turnRunningSince(
          delivery.threadId,
          turn.turnId,
          turn.startedAt ?? turn.requestedAt,
        );
        await watchRunningTurn({
          store,
          projectId: board.projectId,
          delivery: { ...delivery, threadId: delivery.threadId },
          turn: { turnId: turn.turnId, since },
          thread: current.threads.find((candidate) => candidate.id === delivery.threadId),
          activity: await activitySince(delivery.threadId, since),
          now: awakeNow(),
          thresholdMs: hungMs,
          toolThresholdMs: hungToolLimitMs,
          gaps: tickGaps,
          problems,
          hungTurns,
          interrupt: async (threadId, turnId) => {
            await dispatchThread("thread.turn.interrupt", threadId, { turnId });
            await run(Effect.logWarning("turnless.delivery.hung-turn", { threadId, turnId }));
          },
        });
        continue;
      }
      const startedAt = delivery.startedAt ? Date.parse(delivery.startedAt) : 0;
      const threadHasNoActiveWork = Boolean(
        thread &&
        (!thread.latestUserMessageAt || Date.parse(thread.latestUserMessageAt) <= startedAt) &&
        !isSessionBusy(thread.session) &&
        thread.backgroundLiveness == null &&
        !thread.hasPendingApprovals &&
        !thread.hasPendingUserInput,
      );
      const timedOutNeverStarted =
        !accepted && !held && !turn?.turnId && Date.now() - startedAt > NEVER_STARTED_MS;
      let neverStartedAndIdle = idleOnlyStartState(thread) === "idle";
      if (
        timedOutNeverStarted &&
        !neverStartedAndIdle &&
        turn !== null &&
        !turn.turnId &&
        threadHasNoActiveWork &&
        delivery.threadId
      ) {
        neverStartedAndIdle = !(await run(provider.listSessions())).some(
          (session) => session.threadId === delivery.threadId,
        );
      }
      if (
        timedOutNeverStarted &&
        // A requested projection row is created before the provider adopts the
        // input. If session startup fails before a turn ID is assigned, `turn`
        // is still present with turnId=null; treating that row as a live turn
        // leaves the task in working forever. Only an adopted turn is evidence
        // that delivery is still in progress.
        neverStartedAndIdle
      ) {
        if (thread) {
          problems.set(
            `session:${thread.id}`,
            sessionFailureProblem(
              thread.id,
              thread.title,
              `${thread.title}'s provider session did not start; Turnless is retrying its work.`,
              false,
              { code: "provider-start-never-adopted", detail: "The turn never started" },
            ),
          );
        }
        if (delivery.messageId) {
          failMessageDelivery(store, delivery.messageId, {
            cause: "The turn never started",
            counts: false,
          });
          finishDeliveryNotes(store, delivery.messageId, false);
        }
        endDelivery(store, delivery.eventId, { cause: "The turn never started" });
      }
    }
  };

  // A person's queued messages start before any delivery; the engine refuses
  // automatic starts while they wait, so don't try.
  const personQueuedThreads = async () =>
    new Set(
      (
        await run(
          sql<{ threadId: string }>`
            SELECT DISTINCT thread_id AS "threadId" FROM projection_queued_messages
          `,
        )
      ).map((row) => row.threadId),
    );

  /**
   * A failed start supersedes only onto a stopped (or dead, errored) session: a live
   * one would fail the same way again, and on a session back at ready the engine
   * refuses. Stop that session once; a later tick supersedes the failed start onto a
   * fresh session, which reconnects the agent's tools.
   */
  const restartAfterFailedStart = (
    thread: OrchestrationThreadShell,
    failed: FailedStart,
  ): Promise<boolean> =>
    restartFailedStartSession({
      threadId: thread.id,
      title: thread.title,
      status: thread.session?.status,
      activityId: failed.activityId,
      attempts: failedStartStops,
      now: Date.now(),
      live: async () =>
        (await run(provider.listSessions())).some((session) => session.threadId === thread.id),
      stop: async () => {
        const fresh = await shell();
        const target = fresh.threads.find((candidate) => candidate.id === thread.id);
        if (
          !target ||
          target.latestUserMessageAt !== failed.createdAt ||
          isSessionBusy(target.session) ||
          target.backgroundLiveness != null
        )
          throw { reason: "snapshot-changed" };
        const exit = await dispatchThread("thread.session.stop", thread.id, {
          expectedSnapshotSequence: fresh.snapshotSequence,
        });
        if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      },
      problem: (cause, detail) =>
        problems.set(
          `session:${thread.id}`,
          sessionFailureProblem(thread.id, thread.title, cause, false, detail ? { detail } : {}),
        ),
    });

  // "Not now" refusals are retried quietly, but never for long without saying so.
  const noteRefusal = (thread: OrchestrationThreadShell, reason: string) => {
    const since = refusedSince.get(thread.id) ?? Date.now();
    refusedSince.set(thread.id, since);
    if (Date.now() - since > REFUSED_MS)
      problems.set(`refused:${thread.id}`, {
        cause: `${thread.title} has work waiting, but the app keeps refusing its turn: ${refusalReason({ reason })}.`,
        code: reason,
        fix: null,
        informational: true,
        instruction: "Open this agent’s chat to check the pending work.",
      });
  };
  const noteStarted = (threadId: string) => {
    retryNow.delete(threadId);
    notIdleSince.delete(threadId);
    problems.delete(`stuck:${threadId}`);
    problems.delete(`readiness:${threadId}`);
    refusedSince.delete(threadId);
    problems.delete(`refused:${threadId}`);
  };

  const deliverNext = async (
    store: BoardStore,
    board: Board,
    current: OrchestrationShellSnapshot,
    ranks: Map<string, number>,
    rank: number,
    onlyThreadId?: string,
  ): Promise<boolean> => {
    const candidates = nextDeliveries(store, board.projectId).filter(
      (next) =>
        rankOf(ranks, next.threadId) === rank &&
        (onlyThreadId === undefined || next.threadId === onlyThreadId),
    );
    if (candidates.length === 0) return false;
    let startedAny = false;
    const queued = await personQueuedThreads();
    for (const next of candidates) {
      if (queued.has(next.threadId) || heldSeat(root, next.threadId)) continue;
      let thread = current.threads.find((candidate) => candidate.id === next.threadId);
      const refuse = (cause: string, counts = true) => {
        if (beginDelivery(store, next.eventId))
          refuseDelivery(store, next.eventId, { cause, counts });
      };
      if (!thread || thread.archivedAt !== null) {
        refuse("The agent's thread is missing or archived");
        continue;
      }
      // Disk low and this seat's scratch is over quota: its new task waits. Messages still
      // deliver, so the seat can clean up; turns already running are never touched.
      if (diskGuard.holds(thread.id)) continue;
      thread = await clearMessageQuestions(thread);
      const idle = await startState(thread);
      // Busy only because an earlier start failed: supersede it when that is safe, once
      // its session has stopped and the failed-start backoff has passed. Otherwise the
      // failure uses up a retry, so the task ends Blocked, never stuck. The session may
      // already be back to ready after the failure, so this keys on the failed start
      // of the exact latest message, not on the session status.
      let supersede: FailedStart | null = null;
      if (
        idle !== "idle" &&
        idleOnlyStartState({ ...thread, latestUserMessageAt: null }) === "idle"
      ) {
        const failed = await failedStart(thread.id);
        if (
          failed?.createdAt !== thread.latestUserMessageAt &&
          thread.session?.status === "stopped" &&
          (await run(
            recoverInterruptedProviderStart(thread.id, engine.bootSequence ?? 0).pipe(
              Effect.provideService(OrchestrationEngineService, engine),
              Effect.provideService(Crypto.Crypto, crypto),
            ),
          ))
        )
          continue;
        if (failed && failed.createdAt === thread.latestUserMessageAt) {
          if (failedStartAction(failed, thread.session?.status) === "supersede") {
            if (await restartAfterFailedStart(thread, failed)) continue;
            if (!(await failedStartRetryDue(thread.id, failed, thread.session?.status))) continue;
            supersede = failed;
          } else {
            const cause = failedStartCause(thread, failed);
            sessionProblem(thread, failed);
            if (thread.session?.status !== "stopped")
              await dispatchThread("thread.session.stop", thread.id, {
                expectedSnapshotSequence: current.snapshotSequence,
              });
            refuse(cause, !isTurnlessDelivery(failed.commandId));
            continue;
          }
        }
      }
      if (idle !== "idle" && !supersede) {
        await noteBusyRecipient(thread);
        continue;
      }
      notIdleSince.delete(thread.id);
      problems.delete(`stuck:${thread.id}`);
      const readiness = await toolReadiness(thread, current);
      if (readiness.state === "unavailable") {
        if (await restartForReadiness(thread, current, readiness)) continue;
        const persistent = recordReadiness(thread, readiness);
        refuse(readinessCause("The agent", readiness), persistent);
        continue;
      }
      readinessSince.delete(thread.id);
      readinessRestarted.delete(thread.id);
      problems.delete(`readiness:${thread.id}`);
      if (!startSlot()) return startedAny;
      const before = [toolChangeNote(store, thread.id), seatInstructionsNote(store, thread, stateDir)];
      const notes = ownerNotes(next.threadId);
      const begun = store.tx(() => {
        const task = beginDelivery(store, next.eventId);
        return task && prepareDeliveryInput(store, {
          projectId: board.projectId,
          owner: next.owner,
          mode: "task",
          before,
          task: { ...task, notes },
        });
      });
      if (!begun) continue;
      if (supersede) retryNow.delete(thread.id);
      const opening = await deliveryContext(
        store,
        { actor: next.owner, threadId: next.threadId, projectId: thread.projectId },
        begun.fixed,
        false,
        notes,
      );
      const command = await run(
        decodeTurnStart({
          type: "thread.turn.start",
          commandId: begun.commandId,
          threadId: thread.id,
          expectedProjectId: thread.projectId,
          requireIdle: true,
          ...(supersede
            ? {
                expectedSnapshotSequence: current.snapshotSequence,
                failedStartSupersession: {
                  commandId: supersede.commandId,
                  messageId: supersede.messageId,
                  activityId: supersede.activityId,
                },
              }
            : {}),
          message: {
            messageId: begun.messageId,
            role: "user",
            text: finishDeliveryInput(store, begun, opening),
            attachments: [],
          },
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: new Date().toISOString(),
        }),
      );
      const exit = await Effect.runPromiseWith(context)(Effect.exit(engine.dispatch(command)));
      if (Exit.isSuccess(exit)) {
        startedAny = true;
        noteStarted(thread.id);
        continue;
      }
      const error = Cause.squash(exit.cause) as {
        _tag?: string;
        noWrite?: boolean;
        reason?: string;
        message?: string;
      };
      // Nothing was written: put it back. Anything else stays started; the
      // watcher finds the turn or requeues it with the continue note.
      if (error?.noWrite === true) {
        finishDeliveryNotes(store, begun.commandId, false);
        refuseDelivery(store, next.eventId, {
          cause: refusalCause(error),
          counts:
            error._tag !== "OrchestrationAdmissionsPausedError" &&
            !transientRefusals.has(error.reason ?? ""),
        });
        if (transientRefusals.has(error.reason ?? ""))
          noteRefusal(thread, error.reason ?? "unknown");
      }
    }
    return startedAny;
  };

  const watchMessages = async (
    store: BoardStore,
    board: Board,
    current: OrchestrationShellSnapshot,
  ) => {
    for (const delivery of pendingMessageDeliveries(store, board.projectId)) {
      if (!delivery.threadId) continue;
      const turn = await turnForMessage(delivery.threadId, delivery.commandId);
      const accepted =
        Boolean(turn?.turnId) ||
        Boolean(await providerAcceptedInput(delivery.threadId, delivery.commandId));
      if (accepted) problems.delete(`held:${delivery.threadId}`);
      const held =
        !accepted &&
        (await pendingStartHealth(
          delivery.threadId,
          delivery.commandId,
          delivery.startedAt,
          current.threads.find((t) => t.id === delivery.threadId),
          current,
        ));
      const failed =
        accepted || turn || held ? null : await failedStart(delivery.threadId, delivery.commandId);
      if (failed) problems.delete(`held:${delivery.threadId}`);
      const bundled = startedDeliveries(store, board.projectId).some(
        (task) => task.messageId === delivery.commandId,
      );
      reconcileMessageDelivery({
        store,
        commandId: delivery.commandId,
        accepted,
        failure: failed ? startFailureReason(failed) : null,
        timedOut: !turn && !held && Date.now() - Date.parse(delivery.startedAt) > NEVER_STARTED_MS,
        bundled,
        counts:
          !failed ||
          (failedStartAction(failed, "ready") === "count" &&
            failed.detail !== APP_QUIT_BEFORE_START),
      });
    }
    bounceUnavailableMessages(store, board.projectId, current.threads);
  };

  const deliverMessages = async (
    store: BoardStore,
    board: Board,
    current: OrchestrationShellSnapshot,
    ranks: Map<string, number>,
    rank: number,
    onlyThreadId?: string,
  ): Promise<boolean> => {
    const candidates = nextMessageDeliveries(store, board.projectId).filter(
      (next) =>
        rankOf(ranks, next.threadId) === rank &&
        (onlyThreadId === undefined || next.threadId === onlyThreadId),
    );
    if (candidates.length === 0) return false;
    let startedAny = false;
    const queued = await personQueuedThreads();
    for (const next of candidates) {
      if (next.threadId && (queued.has(next.threadId) || heldSeat(root, next.threadId))) continue;
      let thread = current.threads.find((t) => t.id === next.threadId);
      if (!thread || thread.archivedAt !== null) continue; // The watcher bounces missing threads.
      thread = await clearMessageQuestions(thread);
      let supersede: FailedStart | null = null;
      const idle = await startState(thread);
      if (idle !== "idle") {
        if (idleOnlyStartState({ ...thread, latestUserMessageAt: null }) === "idle") {
          const failed = await failedStart(thread.id);
          if (
            failed?.createdAt !== thread.latestUserMessageAt &&
            thread.session?.status === "stopped" &&
            (await run(
              recoverInterruptedProviderStart(thread.id, engine.bootSequence ?? 0).pipe(
                Effect.provideService(OrchestrationEngineService, engine),
                Effect.provideService(Crypto.Crypto, crypto),
              ),
            ))
          )
            continue;
          if (failed?.createdAt === thread.latestUserMessageAt) {
            if (failedStartAction(failed, thread.session?.status) === "supersede") {
              if (await restartAfterFailedStart(thread, failed)) continue;
              if (!(await failedStartRetryDue(thread.id, failed, thread.session?.status))) continue;
              supersede = failed;
            } else {
              sessionProblem(thread, failed);
              if (thread.session?.status !== "stopped")
                await dispatchThread("thread.session.stop", thread.id, {
                  expectedSnapshotSequence: current.snapshotSequence,
                });
              const begun = beginMessageDelivery(store, board.projectId, next.owner);
              if (begun)
                failMessageDelivery(store, begun.commandId, {
                  cause: startFailureReason(failed),
                  counts: !isTurnlessDelivery(failed.commandId),
                });
              continue;
            }
          }
        }
        if (!supersede) {
          await noteBusyRecipient(thread);
          continue;
        }
      }
      if (idle === "idle") {
        notIdleSince.delete(thread.id);
        problems.delete(`stuck:${thread.id}`);
      }
      const readiness = await toolReadiness(thread, current);
      if (readiness.state !== "unavailable") {
        readinessSince.delete(thread.id);
        readinessRestarted.delete(thread.id);
        problems.delete(`readiness:${thread.id}`);
      }
      if (
        readiness.state === "unavailable" &&
        (await restartForReadiness(thread, current, readiness))
      )
        continue;
      if (readiness.state !== "unavailable" && !startSlot()) return startedAny;
      const before = [toolChangeNote(store, thread.id), seatInstructionsNote(store, thread, stateDir)];
      const begun = prepareDeliveryInput(store, {
        projectId: board.projectId, owner: next.owner, mode: "message", before,
      });
      if (!begun) continue;
      if (readiness.state === "unavailable") {
        const persistent = recordReadiness(thread, readiness);
        failMessageDelivery(store, begun.commandId, {
          cause: readinessCause("The agent", readiness),
          counts: persistent,
        });
        continue;
      }
      if (supersede) retryNow.delete(thread.id);
      const memory = await deliveryContext(
        store, { actor: next.owner, threadId: thread.id, projectId: thread.projectId }, begun.fixed, true,
      );
      const command = await run(
        decodeTurnStart({
          type: "thread.turn.start",
          commandId: begun.commandId,
          threadId: thread.id,
          expectedProjectId: thread.projectId,
          requireIdle: true,
          ...(supersede
            ? {
                expectedSnapshotSequence: current.snapshotSequence,
                failedStartSupersession: {
                  commandId: supersede.commandId,
                  messageId: supersede.messageId,
                  activityId: supersede.activityId,
                },
              }
            : {}),
          message: {
            messageId: begun.messageId,
            role: "user",
            text: finishDeliveryInput(store, begun, memory),
            attachments: [],
          },
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: new Date().toISOString(),
        }),
      );
      const exit = await Effect.runPromiseWith(context)(Effect.exit(engine.dispatch(command)));
      if (Exit.isSuccess(exit)) {
        startedAny = true;
        noteStarted(thread.id);
        continue;
      }
      const error = Cause.squash(exit.cause) as {
        _tag?: string;
        noWrite?: boolean;
        reason?: string;
        message?: string;
      };
      if (error?.noWrite === true) {
        finishDeliveryNotes(store, begun.commandId, false);
        failMessageDelivery(store, begun.commandId, {
          cause: refusalCause(error),
          counts:
            error._tag !== "OrchestrationAdmissionsPausedError" &&
            !transientRefusals.has(error.reason ?? ""),
        });
        if (transientRefusals.has(error.reason ?? ""))
          noteRefusal(thread, error.reason ?? "unknown");
      }
    }
    return startedAny;
  };

  // Urgent messages (announce urgent:true) go into a busy recipient's running turn
  // as a steer, so a stop-doing-that rule lands now, not when the turn ends. Idle
  // recipients get them through deliverMessages as usual.
  const steerUrgent = async (
    store: BoardStore,
    board: Board,
    current: OrchestrationShellSnapshot,
  ) => {
    if (drainingSince() !== null) return;
    for (const next of urgentMessageRecipients(store, board.projectId)) {
      const thread = current.threads.find((t) => t.id === next.threadId);
      if (
        !thread ||
        heldSeat(root, thread.id) ||
        thread.archivedAt !== null ||
        thread.session?.status !== "running" ||
        !thread.session.activeTurnId
      )
        continue;
      const begun = prepareDeliveryInput(store, {
        projectId: board.projectId, owner: next.owner, mode: "urgent",
      });
      if (!begun) continue;
      const command = await run(
        decodeTurnStart({
          type: "thread.turn.start",
          commandId: begun.commandId,
          threadId: thread.id,
          expectedProjectId: thread.projectId,
          message: {
            messageId: begun.messageId,
            role: "user",
            text: finishDeliveryInput(store, begun),
            attachments: [],
          },
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: new Date().toISOString(),
        }),
      );
      const exit = await Effect.runPromiseWith(context)(Effect.exit(engine.dispatch(command)));
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause) as { reason?: string; message?: string };
        demoteUrgentDelivery(
          store,
          begun.commandId,
          `The app refused the urgent message mid-turn: ${error?.reason ?? error?.message ?? "unknown reason"}`,
        );
      }
    }
  };

  // An interrupt the provider ignored is followed by a session stop (as the
  // Restart agent fix does), so the agent can't stay busy behind a dead turn.
  const settleHungTurns = (current: OrchestrationShellSnapshot) =>
    stopHungTurns({
      current,
      hungTurns,
      now: Date.now(),
      stop: async (threadId, expectedSnapshotSequence) =>
        Exit.isSuccess(
          await dispatchThread("thread.session.stop", threadId, { expectedSnapshotSequence }),
        ),
    });

  const reportBoard = (store: BoardStore, board: Board, current: OrchestrationShellSnapshot) => {
    reportWorkflowHolds(store, board.projectId, current.threads, problems);
    // Only cached delivery problems need a point lookup for cancelled/completed work.
    // Healthy ticks and human snapshots do no additional Board reads.
    for (const [key, problem] of problems) {
      const threadId = problem.incident?.threadId;
      const native = current.threads.find((thread) => thread.id === threadId);
      const nativeTurn = native?.session?.activeTurnId ?? native?.latestTurn?.turnId;
      if (problem.targetTurnId && nativeTurn && problem.targetTurnId !== nativeTurn) {
        problems.delete(key);
        continue;
      }
      // Undelivered work often has no Board item left; its own sweep clears it.
      if (
        !threadId ||
        key.startsWith("hung:") ||
        key.startsWith("undelivered:") ||
        current.threads.find((thread) => thread.id === threadId)?.projectId !== board.projectId
      )
        continue;
      if (
        problem.fix &&
        native &&
        (isSessionBusy(native.session) || native.backgroundLiveness === "working")
      ) {
        problems.delete(key);
        continue;
      }
      const pending = store.db
        .prepare(
          `SELECT 1 FROM turnless_task_members m WHERE m.project_id=? AND m.native_thread_id=? AND ${MEMBER_HAS_WORK}`,
        )
        .get(board.projectId, threadId);
      if (!pending) problems.delete(key);
    }
    // A hung task that has since finished or is Blocked (shown below) no longer
    // owns a health-line problem.
    for (const [threadId, hung] of hungTurns) {
      if (hung.projectId !== board.projectId) continue;
      const task = store.db
        .prepare("SELECT state FROM turnless_tasks WHERE id=?")
        .get(hung.taskId) as { state: string } | undefined;
      if (!task || task.state === "done" || task.state === "waiting") {
        problems.delete(`hung:${threadId}`);
        if (hung.stopped || Date.now() - hung.at > NEVER_STARTED_MS) hungTurns.delete(threadId);
      }
    }
    if (store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='turnless_schedules'").get()) {
      const projectThreads = new Set(
        (
          store.db
            .prepare(
              "SELECT native_thread_id AS threadId FROM turnless_task_members WHERE project_id=?",
            )
            .all(board.projectId) as Array<{ threadId: string }>
        ).map((row) => row.threadId),
      );
      const queuedSchedules = store.db
        .prepare(`SELECT member.native_thread_id AS threadId, schedule.title,
            message.created_at AS queuedAt
          FROM turnless_schedules schedule
          JOIN turnless_tasks task ON task.id=schedule.last_task AND task.project_id=schedule.project_id
          JOIN messages message ON message.id=task.id
          JOIN turnless_task_members member
            ON member.project_id=task.project_id AND member.actor=task.owner
          WHERE schedule.project_id=? AND task.state='queued'
            AND task.id LIKE 'schedule:%'`)
        .all(board.projectId) as Array<{ threadId: string; title: string; queuedAt: string }>;
      const overdue = overdueScheduledRuns(queuedSchedules, Date.now());
      reconcileScheduledRunProblems(problems, projectThreads, overdue);
    }
    for (const key of [...problems.keys()])
      if (key.startsWith(`blocked:${board.projectId}:`)) problems.delete(key);
    const blocked = store.db
      .prepare(`SELECT t.id,t.question,m.title FROM turnless_tasks t JOIN messages m ON m.id=t.id
      WHERE t.project_id=? AND t.state='waiting'
        AND json_extract(t.question,'$.blocked') IS NOT NULL
        AND json_extract(t.question,'$.answerer')='human'`)
      .all(board.projectId) as Array<{ id: string; question: string; title: string }>;
    for (const task of blocked)
      problems.set(`blocked:${board.projectId}:${task.id}`, {
        cause: `"${task.title}" is blocked: ${JSON.parse(task.question).blocked.cause}`,
        fix: { id: `retry:${board.projectId}:${task.id}`, label: "Retry" },
      });
    for (const key of loopProblemKeysByProject.get(board.projectId) ?? []) problems.delete(key);
    const loopTasks = store.db
      .prepare(`SELECT t.id,t.question,m.title,tm.native_thread_id AS thread_id
        FROM turnless_tasks t JOIN messages m ON m.id=t.id
        JOIN turnless_task_members tm ON tm.project_id=t.project_id AND tm.actor=t.owner
        WHERE t.project_id=? AND t.state='waiting'
          AND json_extract(t.question,'$.blocked.category')='loop'`)
      .all(board.projectId) as Array<{
      id: string;
      question: string;
      title: string;
      thread_id: string;
    }>;
    const loopKeys = new Set<string>();
    for (const task of loopTasks) {
      const key = `loop:${task.thread_id}`;
      loopKeys.add(key);
      problems.set(key, {
        cause: `"${task.title}" was blocked after repeated continuing parks to stop a loop.`,
        code: "task-loop",
        fix: { id: `retry:${board.projectId}:${task.id}`, label: "Retry" },
      });
    }
    loopProblemKeysByProject.set(board.projectId, loopKeys);
    const spendKeys = new Set<string>();
    const usageDay = dailyUsageDay(Date.now());
    for (const seat of activeRosterSeats(store).filter(
      (row) => row.projectId === board.projectId,
    )) {
      const key = `spend:${seat.threadId}`;
      const usage = readDailyUsage(store, seat.threadId, usageDay);
      if (!usage?.alerted) continue;
      spendKeys.add(key);
      problems.set(key, {
        cause: `This seat ran ${usage.turns} turns today (UTC), at or above the ${DAILY_SEAT_TURN_LIMIT}-turn alert. It keeps working; check it isn't looping.`,
        code: "daily-seat-limit",
        // Alert only: shown as a warning, never as a delivery fault that fails install health.
        informational: true,
        fix: null,
        instruction:
          "Review this seat's dailyUsage in roster.list and its recent turns. The alert clears at midnight UTC.",
      });
    }
    for (const key of spendProblemKeysByProject.get(board.projectId) ?? [])
      if (!spendKeys.has(key)) problems.delete(key);
    spendProblemKeysByProject.set(board.projectId, spendKeys);
  };

  // Every live project gets a Board without hand-written configuration. Runs at
  // startup and on each tick, so a newly created project is covered within one tick.
  let legacyProfileLogged = false;
  const reconcileBoards = async (current: OrchestrationShellSnapshot) => {
    if (root === undefined) return;
    try {
      const result = ensureProjectBoards(
        root,
        current.projects.map(({ id, title }) => ({ id, title })),
      );
      problems.delete("boards");
      if (result.created.length > 0)
        await run(Effect.logInfo("turnless.boards.created", { projects: result.created }));
      if (result.legacyProfile && !legacyProfileLogged) {
        legacyProfileLogged = true;
        await run(
          Effect.logWarning(
            "turnless.boards.legacy-profile: board-view.json is v1; new projects don't get Boards automatically",
          ),
        );
      }
    } catch (error) {
      throw await savedSetupFailed(error);
    }
  };

  // Ephemeral workers retire once their brief task is done (see EphemeralWorkers.ts).
  // Retiring can wait half a minute; checking every 2 s tick, once per project sharing
  // the company Board, cost about a third of a CPU core.
  const retireCheckedAt = new Map<string, number>();
  const retireWorkers = async (board: Board, current: OrchestrationShellSnapshot) => {
    const now = Date.now();
    if (now - (retireCheckedAt.get(board.database) ?? 0) < 30_000) return;
    retireCheckedAt.set(board.database, now);
    const archived = await run(
      retireEphemeralWorkers(board.database, current.threads).pipe(
        Effect.provideService(ProjectBoardService, projectBoard),
        Effect.provideService(ProjectionSnapshotQuery, query),
        Effect.provideService(OrchestrationEngineService, engine),
      ),
    );
    if (archived.length > 0) await run(Effect.logInfo("turnless.workers.archived", { archived }));
  };
  // A held seat's words to a character on another Board, sent for the new app (see heldOutbox.ts).
  const outboxesCheckedAt = new Map<string, number>();
  const sendHeldOutboxes = async (
    board: Board,
    boards: ReadonlyArray<Board>,
    current: OrchestrationShellSnapshot,
  ) => {
    const now = Date.now();
    if (now - (outboxesCheckedAt.get(board.projectId) ?? 0) < 5_000) return;
    outboxesCheckedAt.set(board.projectId, now);
    const databaseOf = (id: string) => {
      const seat = current.threads.find((thread) => thread.id === id && thread.archivedAt === null);
      return seat && boards.find((other) => other.projectId === seat.projectId)?.database;
    };
    for (const thread of current.threads) {
      if (thread.projectId !== board.projectId || thread.archivedAt !== null) continue;
      const { sent, refused } = await sendHeldOutbox(
        root,
        thread.id,
        (to) => {
          const database = databaseOf(to);
          return database !== undefined && database !== board.database;
        },
        async ({ to, ...message }) => {
          const { result } = await run(
            projectBoard.execute(
              {
                projectId: thread.projectId,
                invokingThreadId: thread.id,
                threads: current.threads,
                workspaceRoot: root ?? null,
              },
              { command: "message", to: ThreadId.make(to), ...message },
            ),
          );
          return (result as { readonly id: string }).id;
        },
      );
      if (sent + refused > 0)
        await run(Effect.logInfo("turnless.held-outbox", { threadId: thread.id, sent, refused }));
    }
  };
  // agent.run results go back to their character within seconds of the run's end.
  const runsCheckedAt = new Map<string, number>();
  // A run that stays with its work is carried on here too: when the Boat job it
  // waits on ends, when its character answers, and after a restart.
  const endAgentRuns = async (
    board: Board,
    current: OrchestrationShellSnapshot,
    options: AgentRunSweepOptions = {},
  ) => {
    const now = Date.now();
    if (now - (runsCheckedAt.get(board.database) ?? 0) < 5_000) return;
    runsCheckedAt.set(board.database, now);
    const ended = await run(
      sweepAgentRuns(board.database, current.threads, now, options).pipe(
        Effect.provideService(ProjectionSnapshotQuery, query),
        Effect.provideService(OrchestrationEngineService, engine),
        // A run reads its turn's capacity hold from the orchestration events.
        Effect.provideService(SqlClient.SqlClient, sql),
      ),
    );
    if (ended.length > 0) await run(Effect.logInfo("turnless.agent-runs.ended", { ended }));
    // A finished run in a making skill's chain queues its next step (a review, the
    // maker once more, or the release); the server starts it as the same character.
    if (Option.isNone(registry) || Option.isNone(serverSettings) || Option.isNone(serverConfig)) return;
    const followed = await run(
      startAgentRunFollowUps(board.database, current.threads).pipe(
        Effect.provideService(ProjectBoardService, projectBoard),
        Effect.provideService(ProjectionSnapshotQuery, query),
        Effect.provideService(OrchestrationEngineService, engine),
        Effect.provideService(ProviderRegistry, registry.value),
        Effect.provideService(ServerSettingsService, serverSettings.value),
        Effect.provideService(ServerConfig, serverConfig.value),
      ),
    );
    if (followed.length > 0) await run(Effect.logInfo("turnless.agent-runs.followed", { started: followed }));
  };

  // Quitting the app ends every live session, and an idle Claude session records
  // 'stream failed' as it goes, so the thread shows an error after the restart though
  // nothing failed. The session is gone either way: once, at the first tick, an error
  // recorded in the two minutes before this start, with no turn in flight, is
  // cleared to stopped. Its next delivery starts a fresh session as usual.
  const deliveryStartedAt = Date.now();
  let shutdownErrorsCleared = false;
  const clearShutdownErrors = async (current: OrchestrationShellSnapshot) => {
    if (shutdownErrorsCleared) return;
    shutdownErrorsCleared = true;
    for (const thread of current.threads) {
      const session = thread.session;
      if (!session || !isShutdownError(session, deliveryStartedAt)) continue;
      const now = new Date().toISOString();
      await Effect.runPromiseWith(context)(
        Effect.exit(
          engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make(`turnless-shutdown-clear:${thread.id}:${session.updatedAt}`),
            threadId: thread.id,
            session: { ...session, status: "stopped", lastError: null, updatedAt: now },
            createdAt: now,
          }),
        ),
      );
    }
  };

  // A roster agent busy only because its latest message never started may have no Board
  // item left to retry it: a person's or another chat's message, or a delivery that bounced.
  // Once a minute each one is reported from the event log; one over a day old is logged
  // instead, so long-abandoned chats stay out of the Inbox. Other chats show their own
  // failure. A report clears once a turn takes the input in (or a newer turn runs), the
  // thread is archived, or a newer attempt is pending: held: and stuck: report a start
  // that doesn't come.
  let undeliveredSweptAt = 0;
  const staleFailures = new Set<string>();
  const clearUndelivered = (current: OrchestrationShellSnapshot) => {
    for (const key of [...problems.keys()]) {
      if (!key.startsWith("undelivered:")) continue;
      const thread = current.threads.find((candidate) => key === `undelivered:${candidate.id}`);
      if (!thread || !latestMessageUnread(thread)) problems.delete(key);
    }
  };
  const sweepUndelivered = async (
    current: OrchestrationShellSnapshot,
    seats: ReadonlySet<string>,
    withWork: ReadonlySet<string>,
  ) => {
    undeliveredSweptAt = Date.now();
    for (const thread of current.threads) {
      if (
        !seats.has(thread.id) ||
        idleOnlyStartState(thread) !== "busy" ||
        idleOnlyStartState({ ...thread, latestUserMessageAt: null }) !== "idle"
      )
        continue;
      const failed = await failedStart(thread.id);
      if (!failed || failed.createdAt !== thread.latestUserMessageAt) {
        problems.delete(`undelivered:${thread.id}`);
        continue;
      }
      if (Date.now() - Date.parse(failed.createdAt) > DAY_MS) {
        problems.delete(`undelivered:${thread.id}`);
        if (!staleFailures.has(failed.activityId)) {
          staleFailures.add(failed.activityId);
          await run(
            Effect.logInfo("turnless.delivery.stale-failed-start", {
              threadId: thread.id,
              commandId: failed.commandId,
              createdAt: failed.createdAt,
            }),
          );
        }
        continue;
      }
      problems.set(
        `undelivered:${thread.id}`,
        undeliveredProblem(
          thread,
          failed,
          await failedStartStreak(thread.id),
          Date.now(),
          withWork.has(thread.id),
        ),
      );
    }
  };

  // Disk guard: every DISK_CHECK_INTERVAL_MS, and on the first tick. Measures scratch and free
  // space, then applies the guard's actions. Runs unawaited so the tick never waits on it.
  let diskCheckAt = 0;
  let diskChecking = false;
  const DISK_WALK_BUDGET_MS = 30_000;
  const measureDiskUsage = async (
    workspaces: ReadonlyArray<string>,
    threadIds: ReadonlyArray<string>,
    onlyThreadId?: string,
  ) => {
    const usage = new Map<string, number>();
    for (const workspace of workspaces) {
      const scratch = workspacePath(workspace, "tmp");
      const names = await NodeFS.promises.readdir(scratch).catch(() => []);
      for (const name of names) {
        const threadId = seatForFolder(name, threadIds);
        if (threadId === null || (onlyThreadId !== undefined && threadId !== onlyThreadId))
          continue;
        const measured = await measureScratch(NodePath.join(scratch, name), {
          fs: nodeScratchFs,
          budgetMs: DISK_WALK_BUDGET_MS,
          now: Date.now,
        });
        usage.set(threadId, (usage.get(threadId) ?? 0) + measured.bytes);
      }
    }
    return usage;
  };
  const runDiskCheck = async () => {
    if (root === undefined || diskChecking) return;
    diskChecking = true;
    try {
      const workspaces = boardWorkspaces(root);
      if (workspaces.length === 0) return;
      const seats = new Map<
        string,
        { board: Board; projectId: string; reportsTo: string | null }
      >();
      for (const board of await boards()) {
        await withStore(board, (store) => {
          for (const row of activeRosterSeats(store))
            seats.set(row.threadId, { board, projectId: row.projectId, reportsTo: row.reportsTo });
        });
      }
      let freeBytes = Number.POSITIVE_INFINITY;
      for (const workspace of workspaces) {
        const stat = await NodeFS.promises.statfs(workspace);
        freeBytes = Math.min(freeBytes, Number(stat.bavail) * Number(stat.bsize));
      }
      const usage = await measureDiskUsage(workspaces, [...seats.keys()]);
      const administrators = await NodeFS.promises
        .readFile(NodePath.join(root, ROSTER_ADMINISTRATORS_FILE), "utf8")
        .then((text) => {
          const parsed = JSON.parse(text) as { administrators?: unknown };
          return Array.isArray(parsed.administrators)
            ? parsed.administrators.filter((id): id is string => typeof id === "string")
            : [];
        })
        .catch(() => [] as string[]);
      const actions = diskGuard.evaluate({
        now: Date.now(),
        freeBytes,
        usage,
        reportsTo: new Map([...seats].map(([threadId, seat]) => [threadId, seat.reportsTo])),
        administrators,
      });
      const state = diskGuard.state();
      if (state.low)
        problems.set("disk:low", {
          cause: lowDiskCause(freeBytes),
          fix: null,
          informational: true,
        });
      else problems.delete("disk:low");
      for (const action of actions) await applyDiskAction(action, seats);
    } finally {
      diskChecking = false;
    }
  };
  const applyDiskAction = async (
    action: DiskAction,
    seats: Map<string, { board: Board; projectId: string; reportsTo: string | null }>,
  ) => {
    const stamp = Date.now();
    const notify = async (threadId: string, title: string, body: string, kind: string) => {
      const seat = seats.get(threadId);
      if (!seat) return;
      try {
        await withStore(seat.board, (store) => {
          queueDiskNotice(store, {
            id: `turnless-disk:${kind}:${threadId}:${stamp}`,
            title,
            body,
            projectId: seat.projectId,
            nativeThreadId: threadId,
          });
        });
      } catch (error) {
        await run(
          Effect.logWarning("turnless.disk-guard.notice-failed", {
            threadId,
            kind,
            error: message(error),
          }),
        );
      }
    };
    const size = (bytes: number) => `${formatGb(bytes)} GB`;
    const soft = size(DISK_SEAT_SOFT_QUOTA_BYTES);
    const low = size(DISK_LOW_FREE_BYTES);
    const clear = size(DISK_CLEAR_FREE_BYTES);
    if (action.kind === "seat-over-quota") {
      // The full sweep can take minutes across many seats. A person may prune
      // a folder during that walk; verify this alert's seat again before queueing.
      const bytes =
        (await measureDiskUsage(boardWorkspaces(root!), [...seats.keys()], action.threadId)).get(
          action.threadId,
        ) ?? 0;
      if (!diskGuard.confirmOverQuota(action.threadId, bytes)) return;
      const checkedAt = new Date().toISOString();
      const [self, manager] = action.recipients;
      await notify(
        self!,
        "Scratch over 10 GB",
        `At the disk check (${checkedAt}), your scratch folder was ${size(bytes)}, over the ${soft} limit. Delete scratch files no open task needs, and keep builds and big artifacts on boat (remote.run). While the disk is low, Turnless holds your new tasks.`,
        "seat",
      );
      if (manager)
        await notify(
          manager,
          "A seat you manage is over 10 GB of scratch",
          `At the disk check (${checkedAt}), ${self} was using ${size(bytes)} of scratch, over the ${soft} limit. Ask it to delete what no open task needs and to keep big artifacts on boat.`,
          "manager",
        );
    } else if (action.kind === "low-disk") {
      const heaviest = action.heaviest
        .map((seat) => `${seat.threadId} ${size(seat.bytes)}`)
        .join(", ");
      for (const admin of action.administrators)
        await notify(
          admin,
          "Disk low",
          `${size(action.freeBytes)} free, below ${low}. New tasks for agents over ${soft} of scratch wait until free space is above ${clear}. Heaviest scratch: ${heaviest || "none"}.`,
          "admin",
        );
      for (const seat of action.heaviest)
        await notify(
          seat.threadId,
          "Disk low",
          `The disk is low and your scratch folder is ${size(seat.bytes)}. Delete scratch files no open task needs, and keep builds and big artifacts on boat (remote.run).`,
          "heaviest",
        );
    }
  };

  const refreshDailySeatUsage = async (
    store: BoardStore,
    board: Board,
    current: OrchestrationShellSnapshot,
  ) => {
    const seats = activeRosterSeats(store).filter((seat) => seat.projectId === board.projectId);
    if (seats.length === 0) return;
    const now = Date.now();
    const day = dailyUsageDay(now);
    const dayStart = `${day}T00:00:00.000Z`;
    const tomorrow = new Date(Date.parse(dayStart) + DAY_MS).toISOString();
    try {
      const tables = await run(sql<{ name: string }>`
        SELECT name FROM sqlite_master
        WHERE type='table' AND name IN ('projection_turns','projection_thread_activities')
      `);
      if (tables.length < 2) return;
      for (const seat of seats) {
        const checkedAt = dailyUsageCheckedAt.get(seat.threadId) ?? 0;
        if (now - checkedAt < 60_000) continue;
        dailyUsageCheckedAt.set(seat.threadId, now);
        const [turnRows, priorRows, dailyRows] = await Promise.all([
          run(sql<{ turns: number }>`
            SELECT COUNT(*) AS turns FROM projection_turns
            WHERE thread_id=${seat.threadId} AND turn_id IS NOT NULL
              AND checkpoint_turn_count IS NULL
              AND requested_at >= ${dayStart} AND requested_at < ${tomorrow}
          `),
          run(sql<{ payload: string }>`
            SELECT payload_json AS payload FROM projection_thread_activities
            WHERE thread_id=${seat.threadId} AND kind='context-window.updated'
              AND created_at < ${dayStart}
            ORDER BY created_at DESC, activity_id DESC LIMIT 1
          `),
          run(sql<{ payload: string }>`
            SELECT payload_json AS payload FROM projection_thread_activities
            WHERE thread_id=${seat.threadId} AND kind='context-window.updated'
              AND created_at >= ${dayStart} AND created_at < ${tomorrow}
            ORDER BY created_at ASC, activity_id ASC
          `),
        ]);
        const sample = (encoded: string): TokenUsageSample => {
          try {
            const payload = JSON.parse(encoded) as Record<string, unknown>;
            return {
              totalProcessedTokens:
                typeof payload.totalProcessedTokens === "number"
                  ? payload.totalProcessedTokens
                  : null,
              lastUsedTokens:
                typeof payload.lastUsedTokens === "number" ? payload.lastUsedTokens : null,
              usedTokens: typeof payload.usedTokens === "number" ? payload.usedTokens : null,
            };
          } catch {
            return {};
          }
        };
        const tokens = observedTokensForDay(
          priorRows[0] ? sample(priorRows[0].payload) : null,
          dailyRows.map((row) => sample(row.payload)),
        );
        const turns = Number(turnRows[0]?.turns ?? 0);
        const previous = readDailyUsage(store, seat.threadId, day);
        const usage = nextDailyUsageSnapshot(previous, day, turns, tokens);
        writeDailyUsage(store, seat.threadId, usage);
        if (!usage.alerted || previous?.alerted) continue;
        const title = "Daily turn alert";
        const body = `Turnless counted ${turns} turns today (UTC), at or above the ${DAILY_SEAT_TURN_LIMIT}-turn alert. Nothing was paused; check this seat isn't looping.`;
        queueDiskNotice(store, {
          id: `turnless-daily-usage:${seat.threadId}:${day}`,
          title,
          body,
          projectId: board.projectId,
          nativeThreadId: seat.threadId,
        });
        if (seat.reportsTo && seat.reportsTo !== "owner") {
          queueDiskNotice(store, {
            id: `turnless-daily-usage-manager:${seat.threadId}:${day}`,
            title: "A seat hit its daily turn alert",
            body: `${current.threads.find((thread) => thread.id === seat.threadId)?.title ?? seat.threadId} ran ${turns} turns today (UTC), at or above the ${DAILY_SEAT_TURN_LIMIT}-turn alert. Nothing was paused; check it isn't looping.`,
            projectId: board.projectId,
            nativeThreadId: seat.reportsTo,
          });
        }
      }
    } catch (error) {
      await run(
        Effect.logWarning("turnless.daily-seat-usage.check-failed", {
          projectId: board.projectId,
          error: message(error),
        }),
      );
    }
  };

  const readWorkflowPulls = workflowHeartbeat();
  const tickBody = async () => {
    receiptCache.clear();
    if (Date.now() - diskCheckAt >= DISK_CHECK_INTERVAL_MS) {
      diskCheckAt = Date.now();
      void runDiskCheck().catch((error) =>
        run(Effect.logWarning("turnless.disk-guard.check-failed", { error: message(error) })),
      );
    }
    // One snapshot per tick. This barrier never uses the installer's interrupting drain marker.
    admissionsPaused = engine.readAdmissions ? (await run(engine.readAdmissions)).paused : false;
    const current = await shell();
    await clearShutdownErrors(current);
    await reconcileBoards(current).catch(() => undefined);
    if (!admissionsPaused) await settleHungTurns(current);
    const all = await boards();
    await interruptForDrain(current, all).catch(() => undefined);
    await noteSignedOutAccounts(all).catch((error) =>
      run(Effect.logWarning("account sign-out check failed", { error: message(error) })),
    );
    const remoteRoots =
      root === undefined
        ? []
        : [
            ...new Set([
              ...boardWorkspaces(root),
              ...current.projects
                .map((project) => project.workspaceRoot)
                .filter((path): path is string => Boolean(path)),
            ]),
          ];
    const remoteRunner = root === undefined ? undefined : processRemoteRunner(root, remoteRoots);
    if (root !== undefined && remoteRunner)
      reconcileRemoteJobsAtStartup(remoteRoots, remoteRunner, root);
    const finalRemoteJob = (jobId: string) => {
      for (const workspace of remoteRoots) {
        const job = readSavedJob(workspacePath(workspace, "work", "remote", jobId, "job.json"));
        // A review.run job is final once its Claude review and its review bot's are written too.
        if (job?.id === jobId && (job.state === "done" || job.state === "failed") && remoteJobCanWake(job, remoteRunner?.get(jobId)))
          return reviewPending(workspacePath(workspace, "work", "remote", jobId)) ||
            botPending(workspacePath(workspace, "work", "remote", jobId))
            ? null
            : {
                state: job.state,
                ...(job.exitCode === undefined ? {} : { exitCode: job.exitCode }),
              };
      }
      return null;
    };
    enabled = all.length > 0;
    if (!enabled) {
      // A new install has no Boards yet, but the delivery service is alive.
      heartbeat++;
      return false;
    }
    // Roster agents on every Board and, when the undelivered-work sweep is due, the threads
    // with Board work waiting.
    const sweep = Date.now() - undeliveredSweptAt >= UNDELIVERED_SWEEP_MS;
    const seats = new Set<string>();
    const withWork = new Set<string>();
    for (const board of all) {
      if (!current.projects.some((project) => project.id === board.projectId)) continue;
      readWorkflowPulls(board.database, Date.now());
      try {
        await withStore(board, async (store) => {
          const ranks = seatRanks(store);
          for (const threadId of ranks.keys()) seats.add(threadId);
          await refreshDailySeatUsage(store, board, current);
          releaseReadyJobWaits(store, board.projectId, finalRemoteJob);
          releaseStaleTaskWaits(store, board.projectId);
          try {
            await recoverOwnedProjectDuties({ store, projectId: board.projectId, client });
            problems.delete(`duties:${board.projectId}`);
          } catch (error) {
            problems.set(`duties:${board.projectId}`, {
              cause: `Schedules for ${board.title} failed: ${message(error)}`,
              fix: { id: `reload:${board.projectId}`, label: "Try again" },
            });
          }
          await settleAgentInterrupts(
            store,
            board.projectId,
            current.threads,
            Date.now(),
            (type, operation) =>
              run(
                engine.dispatch({
                  type,
                  commandId: `${operation.commandId}${type === "thread.session.stop" ? ":stop" : ""}`,
                  threadId: ThreadId.make(operation.threadId),
                  createdAt: operation.createdAt,
                  ...(type === "thread.turn.interrupt" ? { turnId: operation.turnId! } : {}),
                } as never),
              ),
          );
          await watchStarted(store, board, current);
          await noteAccountStops(current, ranks.keys());
          await watchMessages(store, board, current);
          await watchOtherRunningTurns(store, board, current);
          if (!admissionsPaused) {
            await steerUrgent(store, board, current);
            for (const rank of SEAT_RANKS) {
              await deliverNext(store, board, current, ranks, rank);
              await deliverMessages(store, board, current, ranks, rank);
            }
          }
          reportBoard(store, board, current);
          if (sweep)
            for (const threadId of threadsWithWork(store, board.projectId)) withWork.add(threadId);
        });
        problems.delete(`board:${board.projectId}`);
      } catch (error) {
        problems.set(`board:${board.projectId}`, {
          cause: `Can't deliver work for ${board.title}: ${message(error)}`,
          fix: { id: `reload:${board.projectId}`, label: "Try again" },
        });
        continue;
      }
      try {
        await sendHeldOutboxes(board, all, current);
      } catch (error) {
        await run(
          Effect.logWarning("turnless.held-outbox.failed", {
            projectId: board.projectId,
            error: message(error),
          }),
        );
      }
      try {
        await retireWorkers(board, current);
      } catch (error) {
        await run(
          Effect.logWarning("turnless.workers.archive-failed", {
            projectId: board.projectId,
            error: message(error),
          }),
        );
      }
      try {
        await endAgentRuns(board, current, {
          resolveJob: (jobId) => {
            const final = finalRemoteJob(jobId);
            if (final) return final;
            const known =
              remoteRunner?.get(jobId) !== undefined ||
              remoteRoots.some((workspace) =>
                NodeFS.existsSync(workspacePath(workspace, "work", "remote", jobId, "job.json")),
              );
            return known ? "pending" : "missing";
          },
          paused: admissionsPaused || drainingSince() !== null,
        });
      } catch (error) {
        await run(
          Effect.logWarning("turnless.agent-runs.end-failed", {
            projectId: board.projectId,
            error: message(error),
          }),
        );
      }
    }
    await relayLinkBounces(
      all.filter((board) => current.projects.some((project) => project.id === board.projectId)),
    );
    if (root !== undefined) {
      try {
        relayMeetingOutbox(root, all, current.threads);
      } catch (error) {
        await run(
          Effect.logWarning("turnless.meeting-link.relay-failed", { error: message(error) }),
        );
      }
    }
    clearUndelivered(current);
    if (sweep) await sweepUndelivered(current, seats, withWork);
    heartbeat++;
  };

  let tickTail = Promise.resolve();
  const tick = () => {
    const next = tickTail.then(tickBody);
    tickTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const wakeThread = (threadId: ThreadId) => {
    const wake = async () => {
      if (root === undefined) return false;
      const current = await shell();
      admissionsPaused = engine.readAdmissions ? (await run(engine.readAdmissions)).paused : false;
      if (admissionsPaused || drainingSince() !== null) return false;
      let started = false;
      for (const board of await boards()) {
        if (!current.projects.some((project) => project.id === board.projectId)) continue;
        await withStore(board, async (store) => {
          const ranks = seatRanks(store);
          for (const rank of SEAT_RANKS) {
            started = (await deliverNext(store, board, current, ranks, rank, threadId)) || started;
            started =
              (await deliverMessages(store, board, current, ranks, rank, threadId)) || started;
          }
        });
      }
      return started;
    };
    const next = tickTail.then(wake);
    tickTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const stopSessionForFix = async (threadId: string) => {
    // A cached incident can be overtaken by adoption or new work before the click arrives.
    await tick();
    const current = await shell();
    const thread = current.threads.find((candidate) => candidate.id === threadId);
    const active = [...problems.entries()].find(
      ([key, problem]) =>
        (problem.fix?.id === `session:${threadId}` || problem.fix?.id === `stop:${threadId}`) &&
        !problem.informational &&
        key.endsWith(`:${threadId}`),
    );
    if (!thread || !active)
      throw new Error("This problem has cleared. Refresh the agent before retrying.");
    const target = active[1].targetTurnId;
    const nativeTurn = thread.session?.activeTurnId ?? thread.latestTurn?.turnId;
    if (target && nativeTurn && target !== nativeTurn)
      throw new Error("This agent has a newer turn. Refresh its problem before retrying.");
    const inputs = await run(sql<{
      messageId: string;
    }>`SELECT json_extract(payload_json,'$.messageId') AS "messageId"
      FROM orchestration_events WHERE aggregate_kind='thread' AND stream_id=${threadId} AND event_type='thread.message-sent'
        AND json_extract(payload_json,'$.role')='user' ORDER BY sequence DESC LIMIT 1`);
    const heldInput =
      inputs[0] &&
      (await run(
        providerStartIsHeld(ThreadId.make(threadId), inputs[0].messageId).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        ),
      ));
    if (
      !(
        active[0].startsWith("hung:") &&
        target &&
        (thread.session?.activeTurnId === target ||
          (thread.latestTurn?.turnId === target &&
            thread.latestTurn.state === "running" &&
            !(
              thread.latestUserMessageAt &&
              thread.latestUserMessageAt > thread.latestTurn.requestedAt
            )))
      ) &&
      (isSessionBusy(thread.session) ||
        thread.backgroundLiveness != null ||
        (!active[0].startsWith("held:") &&
          (heldInput ||
            (thread.latestUserMessageAt &&
              thread.latestUserMessageAt > (thread.latestTurn?.requestedAt ?? "") &&
              (await failedStart(threadId))?.createdAt !== thread.latestUserMessageAt))))
    )
      throw new Error("This agent has live work. Open its chat to check progress.");
    if (
      active[0].startsWith("held:") &&
      (await run(provider.listSessions())).some((session) => session.threadId === threadId)
    )
      throw new Error(
        "This agent has a live provider session. Open its chat to check the pending start.",
      );
    const exit = await dispatchThread("thread.session.stop", threadId, {
      expectedSnapshotSequence: current.snapshotSequence,
    });
    if (Exit.isFailure(exit))
      throw new Error(`Could not stop the session: ${message(Cause.squash(exit.cause))}`);
    for (let attempt = 0; attempt < 75; attempt++) {
      const thread = (await shell()).threads.find((candidate) => candidate.id === threadId);
      if (thread?.session?.status === "stopped") {
        await run(
          recoverInterruptedProviderStart(ThreadId.make(threadId), engine.bootSequence ?? 0).pipe(
            Effect.provideService(OrchestrationEngineService, engine),
            Effect.provideService(Crypto.Crypto, crypto),
          ),
        );
        const latest =
          (await shell()).threads.find((candidate) => candidate.id === threadId) ?? thread;
        if (latest.hasPendingApprovals || latest.hasPendingUserInput)
          throw new Error(
            "Session stopped. Answer the old approval or question card to clear it, then retry.",
          );
        const failed = await failedStart(threadId);
        if (
          idleOnlyStartState(latest) === "idle" ||
          (failed &&
            failed.createdAt === latest.latestUserMessageAt &&
            failedStartAction(failed, "stopped") === "supersede")
        )
          return;
        throw new Error(
          "Session stopped, but this agent is still busy. Open its chat to resolve the pending work.",
        );
      }
      await run(Effect.sleep("200 millis"));
    }
    throw new Error("The session is still stopping. Try again once it stops.");
  };

  const boardFor = async (projectId: string) =>
    (await boards()).find((board) => board.projectId === projectId);
  const publishHealth = () => {
    if (root === undefined) return;
    try {
      writeDeliveryStatus(
        root,
        [...problems.entries()].find(
          ([key, problem]) => key !== "health" && !problem.informational,
        )?.[1].cause ?? null,
      );
      problems.delete("health");
    } catch (error) {
      problems.set("health", {
        cause: `Couldn't save delivery health: ${message(error)}`,
        instruction: "Check the app data folder permissions, then try again.",
        fix: { id: "reload:all", label: "Try again" },
      });
    }
  };
  const deliveryFailed = (error: unknown, context: "start" | "run") => {
    if (error instanceof SavedSetupFailure) {
      // The boards problem already describes this failure and its recovery.
      problems.delete("loop");
      return;
    }
    problems.set("loop", {
      cause: `Delivery couldn't ${context}: ${message(error)}`,
      fix: { id: "reload:all", label: "Try again" },
    });
  };

  const fixes: Record<string, (rest: string[]) => Promise<string>> = {
    reload: async ([projectId]) => {
      problems.delete(`board:${projectId}`);
      problems.delete(`duties:${projectId}`);
      problems.delete("loop");
      try {
        await tick();
      } catch (error) {
        deliveryFailed(error, "run");
        throw error;
      } finally {
        publishHealth();
      }
      const startupProblem = problems.get("boards") ?? problems.get("health");
      if (startupProblem) throw new Error(startupProblem.cause);
      return problems.has(`board:${projectId}`) ? "Still failing" : "Delivery resumed";
    },
    stop: async ([threadId]) => {
      await stopSessionForFix(threadId!);
      notIdleSince.delete(threadId!);
      problems.delete(`stuck:${threadId}`);
      return "Stopped; its next task starts when it's idle";
    },
    session: async ([threadId]) => {
      await stopSessionForFix(threadId!);
      retryNow.add(threadId!);
      for (const board of await boards())
        await withStore(board, (store) =>
          store.db
            .prepare(`UPDATE turnless_tasks SET retry_at=NULL WHERE state='queued' AND owner IN (
              SELECT actor FROM turnless_task_members WHERE project_id=? AND native_thread_id=?)`)
            .run(board.projectId, threadId),
        );
      problems.delete(`session:${threadId}`);
      problems.delete(`held:${threadId}`);
      problems.delete(`stuck:${threadId}`);
      problems.delete(`hung:${threadId}`);
      problems.delete(`refused:${threadId}`);
      problems.delete(`readiness:${threadId}`);
      refusedSince.delete(threadId!);
      const hung = hungTurns.get(threadId!);
      if (hung) hung.stopped = true;
      return "Session stopped; queued work will retry on a fresh session";
    },
    retry: async ([projectId, taskId]) => {
      const board = await boardFor(projectId!);
      if (!board) return "Board not found";
      await withStore(board, (store) => {
        const task = store.db
          .prepare("SELECT version,question FROM turnless_tasks WHERE id=?")
          .get(taskId) as { version: number; question: string };
        answerHumanTask(store, projectId!, {
          id: taskId!,
          key: `fix-retry:${taskId}:${task.version}`,
          expectedVersion: task.version,
          questionId: JSON.parse(task.question).id,
          answer: "Retry",
        });
      });
      problems.delete(`blocked:${projectId}:${taskId}`);
      return "Retrying";
    },
  };

  return {
    prepare: Effect.promise(async () => {
      restartHolds.clear();
      try {
        // A slow or failed reconcile must not skip every Board's restart recovery below.
        if (root !== undefined)
          await shell()
            .then(reconcileBoards)
            .catch((error) => deliveryFailed(error, "start"));
        const configured = await boards();
        for (const board of configured) {
          try {
            await prepareBoard(board);
          } catch (error) {
            problems.set(`board:${board.projectId}`, {
              cause: `Can't prepare the ${board.title} Board: ${message(error)}`,
              fix: { id: `reload:${board.projectId}`, label: "Try again" },
            });
          }
        }
      } catch (error) {
        deliveryFailed(error, "start");
      } finally {
        publishHealth();
      }
    }),
    // The ActAs roster keepalive and new-key wake live and stop with the delivery loop.
    start: Effect.forkChild(actAsRosterKeepalive).pipe(
      Effect.andThen(Effect.forkChild(actAsVaultNewWake)),
      Effect.andThen(
        Effect.promise(async () => {
          try {
            await tick();
            problems.delete("loop");
          } catch (error) {
            deliveryFailed(error, "run");
          }
          publishHealth();
        }).pipe(Effect.repeat(Schedule.spaced(TICK))),
      ),
      Effect.asVoid,
    ),
    getStatus: Effect.sync(() => ({
      state: [...problems.values()].some((problem) => !problem.informational)
        ? ("problem" as const)
        : !enabled
          ? ("off" as const)
          : ("delivering" as const),
      problems: [...problems.values()].sort(
        (a, b) => Number(Boolean(a.informational)) - Number(Boolean(b.informational)),
      ),
      heartbeat,
    })),
    fix: (id: string) =>
      Effect.promise(async () => {
        const [kind, ...rest] = id.split(":");
        const action = kind ? fixes[kind] : undefined;
        if (!action) return { fixed: false, message: "Unknown fix" };
        try {
          return { fixed: true, message: await action(rest) };
        } catch (error) {
          return { fixed: false, message: message(error) };
        }
      }),
    wakeThread: (threadId) => Effect.promise(async () => ({ started: await wakeThread(threadId) })),
  } satisfies TaskDeliveryShape;
});

export const make = makeTaskDelivery.pipe(Effect.provide(boardViewLayer));

export const layer = Layer.effect(TaskDelivery, makeTaskDelivery).pipe(
  Layer.provide(boardViewLayer),
);
