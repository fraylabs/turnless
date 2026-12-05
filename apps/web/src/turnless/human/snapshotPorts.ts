import type {
  TurnlessHumanAnswerInput,
  TurnlessHumanFixInput,
  TurnlessHumanEvent,
  TurnlessHumanReceipt,
  TurnlessHumanSnapshot,
} from "@t3tools/contracts";
import type { OutcomePorts } from "./outcome-ports";
import type { HumanPorts } from "./ports";
import { toHumanScreens, type HumanScreens } from "./snapshotAdapter";
import type { WorkPorts } from "./work-ports";

/** Where snapshots and change notices come from; the app passes its authenticated RPC client. */
export interface HumanSnapshotSource {
  read(signal: AbortSignal): Promise<TurnlessHumanSnapshot>;
  subscribe(onEvent: (event: TurnlessHumanEvent) => void): () => void;
  /** The user's answer to one Board question. Absent: answering isn't offered. */
  answer?(input: TurnlessHumanAnswerInput): Promise<TurnlessHumanReceipt>;
  fix?(input: TurnlessHumanFixInput): Promise<TurnlessHumanReceipt>;
  receipt?(mutationId: string): Promise<TurnlessHumanReceipt>;
}

/** Board question IDs are `question:<task ID>:<version>`. */
export function questionTaskId(questionId: string): string | null {
  return /^question:(.+):\d+$/.exec(questionId)?.[1] ?? null;
}

export interface HumanScreenPorts {
  readonly human: HumanPorts;
  readonly work: WorkPorts;
  readonly outcomes: OutcomePorts;
}

export class HumanContextReset extends Error {
  constructor() {
    super("Your access changed. Reloading Team and Inbox.");
  }
}

/** Reads that land within this window share one server snapshot. */
const SHARE_WINDOW_MS = 1_000;

/**
 * Read-only ports for Team/Inbox, Work and Outcomes over one server snapshot.
 *
 * The first read pins the authorization epoch. A later snapshot or event from another
 * epoch, or an explicit context reset, calls `onContextReset` and fails the read, so
 * the caller can replace these ports and the feeds drop the old viewer's data.
 * Answers and incident fixes use the authenticated mutation source.
 */
export function createHumanScreenPorts(input: {
  readonly environmentId: string;
  readonly source: HumanSnapshotSource;
  readonly onContextReset: () => void;
  readonly now?: () => number;
}): HumanScreenPorts {
  const now = input.now ?? Date.now;
  let epoch: string | null = null;
  let reset = false;
  let shared: { at: number; screens: Promise<HumanScreens> } | null = null;

  const resetContext = () => {
    if (reset) return;
    reset = true;
    shared = null;
    input.onContextReset();
  };
  const screens = (signal: AbortSignal): Promise<HumanScreens> => {
    if (reset) return Promise.reject(new HumanContextReset());
    if (shared && now() - shared.at < SHARE_WINDOW_MS) return shared.screens;
    const pending = input.source.read(signal).then((snapshot) => {
      if (epoch === null) epoch = snapshot.context.epoch;
      if (snapshot.context.epoch !== epoch || reset) {
        resetContext();
        throw new HumanContextReset();
      }
      return toHumanScreens(snapshot, input.environmentId);
    });
    shared = { at: now(), screens: pending };
    pending.catch(() => {
      if (shared?.screens === pending) shared = null;
    });
    return pending;
  };
  const subscribe = (onChanged: () => void) =>
    input.source.subscribe((event) => {
      if (event.kind === "context-reset" || (epoch !== null && event.epoch !== epoch)) {
        resetContext();
        return;
      }
      shared = null;
      onChanged();
    });
  const notConnected = async (): Promise<never> => {
    throw new Error("Answering here isn't connected yet.");
  };

  const { answer, fix, receipt } = input.source;
  return {
    human: {
      read: async (signal) => (await screens(signal)).human,
      subscribe,
      // Mutations keep the exact server-issued target and fingerprint.
      mutate:
        answer || fix
          ? async (mutationId, mutation) => {
              if (reset) throw new HumanContextReset();
              if (mutation.kind === "fix" && fix) {
                const result = await fix({
                  mutationId,
                  projectId: mutation.target.projectId,
                  incidentId: mutation.target.id,
                  fingerprint: mutation.target.fingerprint,
                  actionId: mutation.actionId,
                });
                shared = null;
                return result;
              }
              const taskId =
                mutation.kind === "answer-question" ? questionTaskId(mutation.questionId) : null;
              if (mutation.kind !== "answer-question" || taskId === null || !answer)
                return {
                  mutationId,
                  status: "rejected",
                  explanation: "This action isn't available here yet.",
                };
              const result = await answer({
                mutationId,
                projectId: mutation.target.projectId,
                taskId,
                questionId: mutation.questionId,
                expectedVersion: Number(mutation.target.revision),
                answer: mutation.answer,
              });
              shared = null;
              return result;
            }
          : notConnected,
      receipt: receipt ? (mutationId) => receipt(mutationId) : notConnected,
    },
    work: {
      read: async (signal) => (await screens(signal)).work,
      subscribe,
      reorder: notConnected,
      receipt: notConnected,
    },
    outcomes: {
      read: async (signal) => (await screens(signal)).outcomes,
      subscribe,
    },
  };
}
