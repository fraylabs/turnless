import { useAtomValue } from "@effect/atom-react";
import { createTurnlessHumanEnvironmentAtoms } from "@t3tools/client-runtime/state/turnless-human";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  TurnlessHumanReceipt,
  TurnlessHumanSnapshot,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironmentServerConfig, useServerConfigs } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import type { HumanInboxItem } from "./model";
import { isFresh, refreshDelay, sameSnapshot } from "./refresh";

/** The desktop's own `turnless.human.*` RPCs over the paired connection; no second API. */
export const turnlessHumanEnvironment = createTurnlessHumanEnvironmentAtoms(connectionAtomRuntime);

/** A short, non-secret name for why a read failed: the error's tag, class or type. */
function failureKind(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const tag = (error as { _tag?: unknown })._tag;
    if (typeof tag === "string") return tag;
    if (error instanceof Error && error.name) return error.name;
  }
  return typeof error;
}

/**
 * The phone reads only projects, agents and the inbox. The summary view (Turnless 0.0.117)
 * leaves out work and outcomes, and its revision covers only the rest, so a task changing
 * elsewhere no longer triggers a read. One constant keeps the subscription key stable.
 */
const SUMMARY_VIEW = { view: "summary" } as const;

export interface TurnlessHumanState {
  readonly snapshot: TurnlessHumanSnapshot | null;
  readonly error: string | null;
  readonly loading: boolean;
}

const EMPTY: TurnlessHumanState = { snapshot: null, error: null, loading: false };
const states = new Map<string, TurnlessHumanState>();
const inFlight = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
const lastReadAt = new Map<string, number>();
const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();

function setState(environmentId: string, patch: Partial<TurnlessHumanState>) {
  states.set(environmentId, { ...(states.get(environmentId) ?? EMPTY), ...patch });
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** True when the paired server runs Turnless (it advertises the Board). */
export function useTurnlessSupported(environmentId: EnvironmentId | null): boolean {
  const config = useEnvironmentServerConfig(environmentId);
  return config?.environment.capabilities.turnlessBoard === 1;
}

export function useTurnlessEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  const configs = useServerConfigs();
  return useMemo(
    () =>
      [...configs.entries()]
        .filter(([, config]) => config.environment.capabilities.turnlessBoard === 1)
        .map(([environmentId]) => environmentId),
    [configs],
  );
}

/**
 * "summary" is the phone's default read: the agents, inbox and integrations. "full" adds
 * the work queues and outcomes for the To-do and Outcomes lists. Each view keeps its own
 * cache entry, so the two never overwrite one another.
 */
export type TurnlessHumanView = "summary" | "full";
const VIEW_INPUT = { summary: SUMMARY_VIEW, full: {} } as const;
const cacheKey = (environmentId: EnvironmentId, view: TurnlessHumanView) =>
  view === "summary" ? environmentId : `${environmentId}:${view}`;

/**
 * Team and To-do for one paired Turnless. Reads share one in-flight request; the
 * server's change stream, returning to the app and pull-to-refresh trigger a new read.
 */
export function useTurnlessHuman(
  environmentId: EnvironmentId,
  view: TurnlessHumanView = "summary",
) {
  const key = cacheKey(environmentId, view);
  const input = VIEW_INPUT[view];
  const readSnapshot = useAtomCommand(turnlessHumanEnvironment.snapshot, { reportFailure: true });
  const event = useAtomValue(turnlessHumanEnvironment.events({ environmentId, input }));
  const state = useSyncExternalStore(
    subscribe,
    () => states.get(key) ?? EMPTY,
    () => EMPTY,
  );

  const refresh = useCallback((): Promise<void> => {
    const pending = inFlight.get(key);
    if (pending) return pending;
    setState(key, { loading: true });
    const read = readSnapshot({ environmentId, input })
      .then((result) => {
        lastReadAt.set(key, Date.now());
        if (result._tag === "Success") {
          setState(key, {
            snapshot: sameSnapshot(states.get(key)?.snapshot ?? null, result.value)
              ? (states.get(key)?.snapshot ?? result.value)
              : result.value,
            error: null,
            loading: false,
          });
        } else {
          // The cause is logged by the command runner; the screen names its kind so a
          // failure reads differently from "the Mac is off".
          const reason = isAtomCommandInterrupted(result)
            ? null
            : failureKind(squashAtomCommandFailure(result));
          if (reason === null) {
            setState(key, { loading: false });
            return;
          }
          setState(key, {
            error: `Couldn't reach Turnless on your Mac (${reason}). Pull to try again.`,
            loading: false,
          });
        }
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, read);
    return read;
  }, [environmentId, input, key, readSnapshot]);

  // The server says "changed" whenever any task anywhere changes. Read at most once per
  // REFRESH_INTERVAL_MS (with one trailing read), and keep showing the current lists
  // meanwhile: blanking them would throw the screen back to the top.
  const scheduleRefresh = useCallback(() => {
    if (pendingTimers.has(key)) return;
    const delay = refreshDelay(lastReadAt.get(key) ?? null, Date.now());
    if (delay === 0) {
      void refresh();
      return;
    }
    pendingTimers.set(
      key,
      setTimeout(() => {
        pendingTimers.delete(key);
        void refresh();
      }, delay),
    );
  }, [key, refresh]);

  const latest = Option.getOrNull(AsyncResult.value(event));
  useEffect(() => {
    if (latest === null) return;
    const current = states.get(key)?.snapshot;
    if (
      latest.kind === "changed" &&
      current?.status === "ready" &&
      current.context.epoch === latest.epoch &&
      current.revision === latest.revision
    )
      return;
    scheduleRefresh();
  }, [key, latest, scheduleRefresh]);

  useEffect(() => {
    // Switching tabs mounts a screen; a read from moments ago is current enough.
    if (!isFresh(lastReadAt.get(key) ?? null, Date.now())) void refresh();
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") void refresh();
    });
    return () => subscription.remove();
  }, [key, refresh]);

  return { ...state, refresh };
}

export type AnswerOutcome =
  | { readonly ok: true; readonly message: string }
  | { readonly ok: false; readonly message: string };

const RECEIPT_TRIES = 5;
const RECEIPT_INTERVAL_MS = 2_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Follow a sent mutation to its receipt, so an accepted or unknown result is not resent. */
async function settleReceipt(
  sent: TurnlessHumanReceipt,
  receipt: (input: { readonly mutationId: string }) => Promise<TurnlessHumanReceipt | null>,
): Promise<TurnlessHumanReceipt> {
  let latest = sent;
  for (
    let attempt = 0;
    attempt < RECEIPT_TRIES && (latest.status === "accepted" || latest.status === "unknown");
    attempt++
  ) {
    await sleep(RECEIPT_INTERVAL_MS);
    // A failed read keeps the last receipt; the next try asks again.
    const checked = await receipt({ mutationId: latest.mutationId });
    if (checked) latest = checked;
  }
  return latest;
}

function outcomeFor(latest: TurnlessHumanReceipt): AnswerOutcome {
  switch (latest.status) {
    case "resolved":
      return { ok: true, message: "Sent" };
    case "accepted":
    case "unknown":
      return { ok: true, message: "Sent. Turnless is still delivering it." };
    case "rejected":
      return { ok: false, message: latest.explanation || "This item already changed." };
  }
}

/** Answer one To-do item exactly as the desktop does (turnless.human.answer + receipt). */
export function useTurnlessAnswer(environmentId: EnvironmentId, onSettled: () => void) {
  const answer = useAtomCommand(turnlessHumanEnvironment.answer, { reportFailure: false });
  const receipt = useAtomCommand(turnlessHumanEnvironment.receipt, { reportFailure: false });

  return useCallback(
    async (item: HumanInboxItem, text: string): Promise<AnswerOutcome> => {
      const mutationId = uuidv4();
      const sent = await answer({
        environmentId,
        input: {
          mutationId,
          projectId: item.projectId,
          taskId: item.taskId,
          questionId: item.id,
          expectedVersion: Number(item.revision),
          answer: text,
        },
      });
      if (sent._tag !== "Success") {
        return { ok: false, message: "The answer couldn't be sent. Check the connection." };
      }
      // An accepted or unknown answer may still land; ask about it rather than resend.
      const latest = await settleReceipt(sent.value, (input) =>
        receipt({ environmentId, input }).then((result) =>
          result._tag === "Success" ? result.value : null,
        ),
      );
      onSettled();
      return outcomeFor(latest);
    },
    [answer, environmentId, onSettled, receipt],
  );
}

/** Reply to one Board message as the human (turnless.human.reply + receipt). */
export function useTurnlessReply(environmentId: EnvironmentId, onSettled: () => void) {
  const reply = useAtomCommand(turnlessHumanEnvironment.reply, { reportFailure: false });
  const receipt = useAtomCommand(turnlessHumanEnvironment.receipt, { reportFailure: false });

  return useCallback(
    async (projectId: string, parentId: string, body: string): Promise<AnswerOutcome> => {
      const mutationId = uuidv4();
      const sent = await reply({
        environmentId,
        input: { mutationId, projectId, parentId, body },
      });
      if (sent._tag !== "Success") {
        return { ok: false, message: "The reply couldn't be sent. Check the connection." };
      }
      // An accepted or unknown reply may still land; ask about it rather than resend.
      const latest = await settleReceipt(sent.value, (input) =>
        receipt({ environmentId, input }).then((result) =>
          result._tag === "Success" ? result.value : null,
        ),
      );
      onSettled();
      return outcomeFor(latest);
    },
    [environmentId, reply, onSettled, receipt],
  );
}

/**
 * Run a problem's one-tap recovery exactly as the desktop does (turnless.human.fix + receipt).
 * The target is the server's own incident id, project and fingerprint.
 */
export function useTurnlessFix(environmentId: EnvironmentId, onSettled: () => void) {
  const fix = useAtomCommand(turnlessHumanEnvironment.fix, { reportFailure: false });
  const receipt = useAtomCommand(turnlessHumanEnvironment.receipt, { reportFailure: false });

  return useCallback(
    async (item: HumanInboxItem, actionId: string): Promise<AnswerOutcome> => {
      const mutationId = uuidv4();
      const sent = await fix({
        environmentId,
        input: {
          mutationId,
          projectId: item.projectId,
          incidentId: item.id,
          fingerprint: item.fingerprint,
          actionId,
        },
      });
      if (sent._tag !== "Success") {
        return { ok: false, message: "The fix couldn't be sent. Check the connection." };
      }
      const latest = await settleReceipt(sent.value, (input) =>
        receipt({ environmentId, input }).then((result) =>
          result._tag === "Success" ? result.value : null,
        ),
      );
      onSettled();
      return outcomeFor(latest);
    },
    [environmentId, fix, onSettled, receipt],
  );
}
