// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import {
  ProviderCapacityWaitingActivityPayload,
  type OrchestrationThreadNotIdleError,
  type ProviderCapacityBlocker,
  type ProviderCapacityBlockerKind,
  type ProviderCapacityWaitReason,
  type TurnlessToolReadinessCode,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * One plain sentence for every failure a person can see, shared by the web and
 * mobile clients. The server records machine codes, raw provider errors and
 * stack traces; those stay untouched (delivery compares them) and travel in
 * `raw`, for a Details disclosure only.
 *
 * Voice: outcome first, then why, then what happens next. Familiar words
 * (agent, account, conversation), the agent's name, no codes, IDs or times.
 */

/** error: needs a person. warning: Turnless is handling it. info: nothing went wrong. */
export type HumanProblemTone = "error" | "warning" | "info";

export interface HumanProblem {
  readonly sentence: string;
  readonly tone: HumanProblemTone;
  /** The fix is in account settings. */
  readonly action?: "open-accounts";
  /** The recorded text and code behind the sentence, or null when the sentence is all there is. */
  readonly raw: string | null;
}

/** Thread activities whose recorded detail is a failure. */
export type ProblemActivityKind =
  | "provider.turn.start.failed"
  | "provider.turn.interrupt.failed"
  | "provider.approval.respond.failed"
  | "provider.user-input.respond.failed"
  | "provider.session.stop.failed"
  | "checkpoint.capture.failed"
  | "checkpoint.revert.failed";

/** An activity kind, or a conversation's last error. */
export type ProblemSource = ProblemActivityKind | "session";

export interface ProblemInput {
  readonly source: ProblemSource;
  /** The recorded machine code (`payload.code`), when there is one. */
  readonly code?: string | null | undefined;
  /** The recorded text: a failure's detail or a session's last error. */
  readonly detail?: string | null | undefined;
  /** Who the problem is about; defaults to "the agent". */
  readonly agent?: string | null | undefined;
  /** Nothing reached the agent, so the work can be sent again: never worse than a warning. */
  readonly safeToRetry?: boolean | undefined;
}

interface Entry {
  /** `{agent}` is replaced by the agent's name. */
  readonly sentence: string;
  /**
   * What Turnless does next by itself, said after the sentence on a failure
   * row only: a delivery problem shows once Turnless has stopped handling it.
   */
  readonly automatic?: string;
  readonly tone: HumanProblemTone;
  readonly action?: "open-accounts";
}

const RESENDS = "Turnless resends it automatically.";
const RESTARTS_AND_RESENDS = "Turnless restarts {agent} and resends it.";

const READINESS: Record<TurnlessToolReadinessCode, Entry> = {
  "turnless-server-connecting": {
    sentence: "{agent} was still connecting to Turnless, so the work wasn't sent.",
    automatic: RESENDS,
    tone: "warning",
  },
  "turnless-server-disconnected": {
    sentence: "{agent} lost its link to Turnless, so the work wasn't sent.",
    automatic: RESTARTS_AND_RESENDS,
    tone: "warning",
  },
  "turnless-server-missing": {
    sentence: "{agent} started without its link to Turnless, so the work wasn't sent.",
    automatic: RESTARTS_AND_RESENDS,
    tone: "warning",
  },
  "turnless-tool-not-registered": {
    sentence: "{agent} started without its Turnless tool, so the work wasn't sent.",
    automatic: RESTARTS_AND_RESENDS,
    tone: "warning",
  },
  "session-tool-inventory-unavailable": {
    sentence: "Turnless couldn't check {agent}'s tools in time, so the work wasn't sent.",
    automatic: "It restarts {agent} and resends it.",
    tone: "warning",
  },
  "session-tool-inventory-unsupported": {
    sentence:
      "{agent}'s account type can't receive Turnless work. Choose a Claude or Codex account for {agent}.",
    tone: "error",
    action: "open-accounts",
  },
  "host-tool-attachment-missing": {
    sentence:
      "{agent} isn't linked to Turnless right now, so the work wasn't sent. Restart {agent} to link it again.",
    tone: "error",
  },
  "current-session-tool-unverified": {
    sentence: "{agent} restarted while Turnless was checking it, so the work wasn't sent.",
    automatic: RESENDS,
    tone: "warning",
  },
  "provider-instance-unavailable": {
    sentence: "{agent}'s account is no longer available. Choose another account that's signed in.",
    tone: "error",
    action: "open-accounts",
  },
  "provider-instance-disabled": {
    sentence: "{agent}'s account is turned off. Turn it on or choose another account.",
    tone: "error",
    action: "open-accounts",
  },
  "turnless-server-unavailable": {
    sentence: "{agent}'s link to Turnless wasn't ready, so the work wasn't sent.",
    automatic: RESTARTS_AND_RESENDS,
    tone: "warning",
  },
};

const PROJECT_DISALLOWS_ACCOUNT: Entry = {
  sentence: "This project doesn't allow {agent}'s account. Choose an account the project allows.",
  tone: "error",
  action: "open-accounts",
};

/** Why the app refused to start a turn without writing anything; only delivery causes carry it. */
const REFUSAL: Record<OrchestrationThreadNotIdleError["reason"], string> = {
  busy: "{agent} was still working, so the work wasn't sent.",
  unknown:
    "Turnless couldn't tell whether {agent} was free, so the work wasn't sent. Open the conversation to check.",
  archived:
    "{agent}'s conversation is archived, so it can't take work. Restore it or give the work to another agent.",
  "project-changed":
    "{agent} moved to another project, so the work wasn't sent. Give it to another agent.",
  "snapshot-changed":
    "Something changed while Turnless was sending to {agent}, so the work wasn't sent.",
  "inbox-source-changed":
    "Turnless couldn't confirm {agent}'s Turnless tool in time, so the work wasn't sent.",
  "inbox-executor-unavailable":
    "{agent}'s Turnless tool wasn't available, so the work wasn't sent.",
  "provider-not-allowed": PROJECT_DISALLOWS_ACCOUNT.sentence,
};

const PROCESS_FAILED: Entry = {
  sentence:
    "{agent}'s Claude or Codex program failed, so this turn didn't run. Restart {agent} and try again.",
  tone: "error",
};
const FOLDER_MISSING: Entry = {
  sentence: "This conversation's folder is missing. Restore the folder, then send again.",
  tone: "error",
};

/** Error `_tag`s seen live; any other tag gets its source's sentence. */
const ERROR_TAG: Readonly<Record<string, Entry>> = {
  ProviderAdapterProcessError: PROCESS_FAILED,
  ProviderWorkspaceMissingError: FOLDER_MISSING,
};

/** Text written before codes existed, matched exactly as older builds wrote it. */
const LEGACY_TEXT: ReadonlyArray<readonly [RegExp, Entry]> = [
  [/\btool list unavailable\b/, READINESS["session-tool-inventory-unavailable"]],
  [
    /^The app quit before this turn started/,
    { sentence: "Turnless quit before this message was sent.", tone: "error" },
  ],
  [
    /^User message '.*' was not found/,
    { sentence: "Turnless lost this message before sending it. Send it again.", tone: "error" },
  ],
  [
    /still has (?:active work|a writer) on its previous provider instance/,
    {
      sentence:
        "{agent} is still finishing on its previous account, so it didn't switch. Try again when {agent} is idle.",
      tone: "warning",
    },
  ],
  [
    /resume state is incompatible/,
    {
      sentence:
        "This conversation's history belongs to a different sign in, so it can't move to that account.",
      tone: "error",
      action: "open-accounts",
    },
  ],
  [/is disabled in (?:T3 Code|Turnless) settings/, READINESS["provider-instance-disabled"]],
  [/is not allowed for this project/, PROJECT_DISALLOWS_ACCOUNT],
  [
    /^No active provider session is bound to this thread/,
    { sentence: "Nothing was running to stop.", tone: "info" },
  ],
  [
    /^Claude runtime stream failed/,
    {
      sentence: "Claude stopped responding partway through. Send again to continue.",
      tone: "error",
    },
  ],
  [
    /^Failed to process Claude runtime event/,
    {
      sentence:
        "Turnless couldn't read Claude's last reply and stopped the turn. Send again to continue.",
      tone: "error",
    },
  ],
  [
    /^No conversation found with session ID/,
    {
      sentence:
        "Claude couldn't find this conversation's saved history. The next message starts it fresh.",
      tone: "warning",
    },
  ],
  [/workspace folder no longer exists/, FOLDER_MISSING],
  [/^Provider adapter process error\b/, PROCESS_FAILED],
  // Written once the agent stopped or restarted after asking. The request card
  // closes on this text (client-runtime pendingRequests): nothing is left to answer.
  [
    /\b(?:stale|unknown) pending (?:codex )?(?:approval|user-input|user input|permission) request\b/i,
    {
      sentence:
        "This request expired when {agent} stopped or restarted. Send a message to continue.",
      tone: "warning",
    },
  ],
  [
    /^Checkpoints are unavailable because this project is not a git repository/,
    {
      sentence: "Undo isn't available because this project isn't a git repository.",
      tone: "error",
    },
  ],
];

interface SourceRule {
  readonly fallback: Entry;
  /** Recorded text that already reads as a sentence is shown as written. */
  readonly showsReadableText: boolean;
}

const SOURCE: Record<ProblemSource, SourceRule> = {
  "provider.turn.start.failed": {
    fallback: {
      sentence:
        "{agent} couldn't start this turn. Send it again, or restart {agent} if it keeps failing.",
      tone: "error",
    },
    showsReadableText: true,
  },
  "provider.turn.interrupt.failed": {
    fallback: {
      sentence: "Turnless couldn't stop {agent}'s turn. Try stopping it again.",
      tone: "error",
    },
    showsReadableText: false,
  },
  "provider.approval.respond.failed": {
    fallback: {
      sentence: "Turnless couldn't send your approval to {agent}. Try again.",
      tone: "error",
    },
    showsReadableText: false,
  },
  "provider.user-input.respond.failed": {
    fallback: {
      sentence: "Turnless couldn't send your answer to {agent}. Try again.",
      tone: "error",
    },
    showsReadableText: false,
  },
  "provider.session.stop.failed": {
    fallback: {
      sentence: "Turnless couldn't stop {agent} cleanly. Restart {agent} if it misbehaves.",
      tone: "warning",
    },
    showsReadableText: false,
  },
  "checkpoint.capture.failed": {
    fallback: {
      sentence:
        "Turnless couldn't save a restore point for this turn, so you can't undo it. The work itself is fine.",
      tone: "warning",
    },
    showsReadableText: false,
  },
  "checkpoint.revert.failed": {
    fallback: {
      sentence: "Turnless couldn't undo to that point. Check the files before trying again.",
      tone: "error",
    },
    showsReadableText: false,
  },
  session: {
    fallback: { sentence: "{agent} hit an error. Send again to continue.", tone: "error" },
    showsReadableText: true,
  },
};

export function isProblemActivityKind(kind: string): kind is ProblemActivityKind {
  return kind !== "session" && Object.hasOwn(SOURCE, kind);
}

const codeEntry = (code: string): Entry | undefined =>
  Object.hasOwn(READINESS, code)
    ? READINESS[code as TurnlessToolReadinessCode]
    : Object.hasOwn(ERROR_TAG, code)
      ? ERROR_TAG[code]
      : undefined;

const READINESS_CODE_IN_TEXT = new RegExp(`\\b(${Object.keys(READINESS).join("|")})\\b`);
/** Cause.pretty output, which older builds stored: `<Tag>: <message>\n    at …`. */
const LEADING_ERROR_TAG = /^(\w+Error): /;

function textEntry(text: string): Entry | undefined {
  const exact = codeEntry(text);
  if (exact) return exact;
  const readiness = READINESS_CODE_IN_TEXT.exec(text)?.[1];
  if (readiness) return codeEntry(readiness);
  const legacy = LEGACY_TEXT.find(([pattern]) => pattern.test(text))?.[1];
  if (legacy) return legacy;
  const tag = LEADING_ERROR_TAG.exec(text)?.[1];
  return tag && Object.hasOwn(ERROR_TAG, tag) ? ERROR_TAG[tag] : undefined;
}

/**
 * Short words for people, without codes, internal names, IDs, times, JSON or
 * stack lines. Anything else is raw text and goes behind Details.
 */
function readsAsSentence(text: string): boolean {
  return (
    text.length <= 160 &&
    /\s/.test(text) &&
    !/^\s*at\s/m.test(text) &&
    !/^\s*[{[]/.test(text) &&
    !/\b[a-z0-9]+(?:-[a-z0-9]+){2,}\b/.test(text) &&
    !/\b[0-9a-f]{8}-[0-9a-f]{4}-/i.test(text) &&
    !/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text) &&
    !/\b[A-Z][A-Za-z]+\.[a-z][A-Za-z]+/.test(text) &&
    !/^\w*Error:/.test(text) &&
    !/[{[]"/.test(text)
  );
}

function say(sentence: string, agent: string | null | undefined): string {
  const named = sentence.replaceAll("{agent}", agent?.trim() || "the agent");
  return named.charAt(0).toUpperCase() + named.slice(1);
}

/** The code and recorded texts behind a sentence, each once. */
function rawText(
  code: string | null | undefined,
  texts: ReadonlyArray<string>,
  sentence: string,
): string | null {
  const recorded = [...new Set(texts.filter((text) => text && text !== sentence))];
  const parts = code && !texts.some((text) => text.includes(code)) ? [code, ...recorded] : recorded;
  return parts.length > 0 ? parts.join("\n") : null;
}

export function describeProblem(input: ProblemInput): HumanProblem {
  const text = input.detail?.trim() ?? "";
  const rule = SOURCE[input.source];
  const entry = (input.code ? codeEntry(input.code) : undefined) ?? textEntry(text);
  const shown: Entry =
    entry ??
    (rule.showsReadableText && readsAsSentence(text)
      ? { sentence: text, tone: rule.fallback.tone }
      : rule.fallback);
  const sentence = say(
    shown.automatic ? `${shown.sentence} ${shown.automatic}` : shown.sentence,
    input.agent,
  );
  return {
    sentence,
    tone: input.safeToRetry && shown.tone === "error" ? "warning" : shown.tone,
    ...(shown.action ? { action: shown.action } : {}),
    raw: rawText(input.code, [text], sentence),
  };
}

/** A raw reason an older build put in a delivery cause, without the retry its failure row promises. */
function reasonSentence(reason: string): string | undefined {
  if (reason === "tool list unavailable")
    return READINESS["session-tool-inventory-unavailable"].sentence;
  if (Object.hasOwn(READINESS, reason))
    return READINESS[reason as TurnlessToolReadinessCode].sentence;
  if (Object.hasOwn(REFUSAL, reason))
    return REFUSAL[reason as OrchestrationThreadNotIdleError["reason"]];
  return undefined;
}

/**
 * Delivery causes 0.0.131 and older wrote around a raw reason, matched whole.
 * `agent` is who the cause names; `kept` is said without the reason.
 */
const LEGACY_CAUSE: ReadonlyArray<RegExp> = [
  /^(?<reason>[a-z-]+)$/,
  /^(?:Turnless tool unavailable|The agent's Turnless tool is unavailable|The app refused the turn): (?<reason>[a-z-]+)$/,
  /^(?<agent>.+) cannot receive work: (?<reason>[a-z-]+)$/,
  /^(?<agent>.+)'s session couldn't start: (?<reason>tool list unavailable)$/,
  /^(?<kept>.+ has work waiting but the app keeps refusing its turn) \([a-z-]+\)$/,
];
/** A blocked Board task's cause: its title, then the failure the Board saved. */
const BLOCKED_TASK = /^(".+?" is blocked: )([\s\S]+)$/;

function sayCause(cause: string, agent: string | null | undefined): string {
  const blocked = BLOCKED_TASK.exec(cause);
  if (blocked) return `${blocked[1]}${sayCause(blocked[2]!, agent)}`;
  for (const shape of LEGACY_CAUSE) {
    const groups = shape.exec(cause)?.groups;
    if (!groups) continue;
    if (groups.kept) return `${groups.kept}.`;
    const sentence = reasonSentence(groups.reason!);
    return sentence ? say(sentence, groups.agent ?? agent) : cause;
  }
  return cause;
}

/**
 * A delivery problem's cause is written for people and names who or what it is
 * about, so it is shown as written. Older builds wrote some causes around a raw
 * reason; only that reason becomes words, and never with the retry a failure
 * row promises: a delivery problem shows once Turnless has stopped handling it.
 * The problem's code and detail go behind Details.
 */
export function describeDeliveryProblem(
  problem: {
    readonly cause: string;
    readonly code?: string | undefined;
    readonly detail?: string | undefined;
    /** When the quota a held turn waits for resets (ISO); said in the reader's local time. */
    readonly resetAt?: string | undefined;
  },
  agent?: string | null,
): Pick<HumanProblem, "sentence" | "raw"> {
  const cause = problem.cause.trim();
  const said = sayCause(cause, agent);
  const reset = problem.resetAt ? localTime(problem.resetAt) : null;
  return {
    sentence: reset ? `${said.replace(/\.$/, "")} — resets at ${reset}.` : said,
    raw: rawText(problem.code, [cause, problem.detail?.trim() ?? ""], said),
  };
}

/** A moment in the reader's local time, or null when it isn't a valid time. */
function localTime(at: number | string): string | null {
  return Option.match(DateTime.make(at), {
    onNone: () => null,
    onSome: (time) =>
      DateTime.formatLocal(time, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }),
  });
}

const QUOTA_WAIT = "Waiting for subscription quota{reset}. Work is queued.";
const CAPACITY_WAIT: Record<ProviderCapacityWaitReason, string> = {
  "capacity-unknown": "Waiting for usage details. Work is queued.",
  "no-compatible-account": "Waiting for a compatible account.",
  "capacity-exhausted": QUOTA_WAIT,
  "waiting-for-subscription-quota": QUOTA_WAIT,
};

const CAPACITY_BLOCKER: Record<ProviderCapacityBlockerKind, Omit<Entry, "tone">> = {
  "probe-failed": {
    sentence: "Usage check failed. Retries continue; check this Mac's internet.",
  },
  "signed-out": {
    sentence: "An account that could run it is signed out.",
    action: "open-accounts",
  },
  "model-not-offered": {
    sentence: "No account offers this model. Choose a compatible model or account.",
    action: "open-accounts",
  },
  "over-quota": { sentence: "Every account that could run it is at its usage limit." },
};

/** A held turn: why it waits, what keeps the wait from clearing, and when quota resets. */
export function describeCapacityWait(input: {
  readonly reason: ProviderCapacityWaitReason;
  readonly blocker?: ProviderCapacityBlocker | undefined;
  /** The next known reset, already formatted in the reader's local time. */
  readonly resetsAt?: string | null | undefined;
}): HumanProblem {
  const wait = CAPACITY_WAIT[input.reason].replace(
    "{reset}",
    input.resetsAt ? ` — resets at ${input.resetsAt}` : "",
  );
  const blocker = input.blocker ? CAPACITY_BLOCKER[input.blocker.kind] : undefined;
  return {
    sentence: blocker ? `${wait} ${blocker.sentence}` : wait,
    tone: blocker?.action ? "warning" : "info",
    ...(blocker?.action ? { action: blocker.action } : {}),
    raw: input.blocker?.detail?.trim() || null,
  };
}

const decodeCapacityWait = Schema.decodeUnknownOption(ProviderCapacityWaitingActivityPayload);

/**
 * A `provider.capacity.waiting` payload said plainly, its reset in the
 * reader's local time; null when the payload isn't a wait.
 */
export function describeCapacityWaitPayload(payload: unknown): HumanProblem | null {
  return Option.match(decodeCapacityWait(payload), {
    onNone: () => null,
    onSome: ({ reason, blocker, nextCheckAt }) =>
      describeCapacityWait({
        reason,
        blocker,
        resetsAt: nextCheckAt === null ? null : localTime(nextCheckAt),
      }),
  });
}
