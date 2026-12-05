import type { HumanAgent, HumanInboxItem, HumanSnapshot } from "./ports";
import { FIRST_NEXT_TASK_ID, FIRST_OWNER_ID } from "./snapshotAdapter";

export { FIRST_OWNER_ID };

/**
 * The team lead not running for this long, with nothing asked of the person, has
 * hit a snag: its turn failed, is queued for quota, or never started.
 */
const IDLE_SNAG_MS = 30_000;
/** Setting up never lasts longer than this after the team was created. */
const SETUP_LIMIT_MS = 10 * 60_000;
/** A finished first pick is news for this long; after that Outcomes has it. */
const DONE_FRESH_MS = 60 * 60_000;
/** The welcome task's title (FirstRun.ts). */
const WELCOME_TITLE = "Create our welcome plan";

/** The welcome's "What should we do first?" To-do, by its Board task. */
const isFirstNext = (item: HumanInboxItem) =>
  item.kind === "question" && item.taskId === FIRST_NEXT_TASK_ID;

export type FirstRun =
  | { readonly phase: "hidden" }
  | { readonly phase: "setting-up"; readonly owner: HumanAgent }
  | {
      readonly phase: "snag";
      readonly owner: HumanAgent;
      /** Which snag this is, for dismissal: a new incident comes back. */
      readonly key: string;
    }
  | {
      readonly phase: "working";
      readonly owner: HumanAgent;
      readonly title: string;
      /** Shown from the answer itself, before the Board has caught up. */
      readonly bridge?: boolean;
    }
  | {
      readonly phase: "done";
      readonly owner: HumanAgent;
      readonly title: string;
      readonly result: string | null;
    };

export interface FirstRunMemory {
  /** The first To-do has been on screen here before. */
  readonly seen: boolean;
  /** The completedAt of the finished first pick that was let go, if any. */
  readonly doneDismissedAt: string | null;
  /** The key of the snag the person dismissed, if any. */
  readonly snagDismissedKey: string | null;
  /** Since when the team lead has not been running, or null. */
  readonly idleSince: number | null;
}

/**
 * The Inbox's first-run slot, from the Board's own task states. Every phase has a
 * way out:
 * - nothing while the team lead is asking the person something (the To-do says it);
 * - setting up until the first To-do exists; a snag if the lead isn't running for
 *   30s or ten minutes pass after the team was created; hidden once the lead has
 *   finished other work, or the snag is dismissed;
 * - "on it · <chosen work>" while the lead does the pick, a snag if it stops;
 * - "Done · <result>" when it finishes, until dismissed or Outcomes is opened.
 */
export function firstRun(
  snapshot: HumanSnapshot | undefined,
  now: number,
  memory: FirstRunMemory,
): FirstRun {
  const owner = snapshot?.agents.find((agent) => agent.id === FIRST_OWNER_ID);
  if (!snapshot || !owner) return { phase: "hidden" };
  if (owner.humanWait || snapshot.inbox.some(isFirstNext)) return { phase: "hidden" };
  const stopped = memory.idleSince !== null && now - memory.idleSince > IDLE_SNAG_MS;
  // A confirmed incident is its own snag (with its cause and Fix); a new one comes back.
  const key = owner.problem
    ? `incident:${owner.problem.incidentId ?? owner.problem.reason}`
    : "stopped";
  const snag = (): FirstRun =>
    memory.snagDismissedKey === key ? { phase: "hidden" } : { phase: "snag", owner, key };
  const pick = snapshot.firstRun?.pick ?? null;
  if (pick) {
    if (pick.state === "done") {
      const fresh = pick.completedAt !== null && now - Date.parse(pick.completedAt) < DONE_FRESH_MS;
      return fresh && memory.doneDismissedAt !== pick.completedAt
        ? { phase: "done", owner, title: pick.title, result: pick.result }
        : { phase: "hidden" };
    }
    return owner.problem || stopped ? snag() : { phase: "working", owner, title: pick.title };
  }
  if (memory.seen) return { phase: "hidden" };
  // The lead finished something besides its welcome, without the first To-do.
  if (owner.lastResult && owner.lastResult.title !== WELCOME_TITLE) return { phase: "hidden" };
  const created = Date.parse(snapshot.firstRun?.createdAt ?? "");
  const tooLong = Number.isFinite(created) && now - created > SETUP_LIMIT_MS;
  return owner.problem || snapshot.firstRun?.welcome === "waiting" || stopped || tooLong
    ? snag()
    : { phase: "setting-up", owner };
}
