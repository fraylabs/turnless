import type { OrchestrationThreadShell } from "@t3tools/contracts";

/** A provider session with a turn running or starting. */
export const isSessionBusy = (
  session: { readonly activeTurnId: string | null; readonly status: string } | null | undefined,
): boolean =>
  Boolean(session?.activeTurnId) || session?.status === "running" || session?.status === "starting";

/** Conservative admission, not the UI's time-based settled heuristic. */
export function idleOnlyStartState(
  thread: OrchestrationThreadShell | undefined,
): "idle" | "busy" | "unknown" | "archived" {
  if (!thread) return "unknown";
  if (thread.archivedAt !== null) return "archived";
  const session = thread.session;
  const turn = thread.latestTurn;
  if (
    isSessionBusy(session) ||
    turn?.state === "running" ||
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.backgroundLiveness === "working"
  )
    return "busy";
  // A first normal message may create the provider session. Require explicit
  // empty shell evidence; missing fields or any prior work remain unknown.
  if (
    session === null &&
    turn === null &&
    thread.latestUserMessageAt === null &&
    thread.hasPendingApprovals === false &&
    thread.hasPendingUserInput === false &&
    thread.backgroundLiveness === null
  )
    return "idle";
  if (!session || !["ready", "idle", "stopped", "interrupted", "error"].includes(session.status)) {
    return "unknown";
  }
  if (
    turn &&
    (turn.completedAt === null ||
      turn.completedAt < turn.requestedAt ||
      session.updatedAt < turn.requestedAt)
  )
    return "unknown";
  // Never age out an unadopted user message to manufacture an idle state.
  if (
    thread.latestUserMessageAt &&
    (!turn || thread.latestUserMessageAt > (turn.completedAt ?? ""))
  ) {
    return "busy";
  }
  return "idle";
}

/**
 * The provider took the thread's latest user message in (steered into a live turn, say)
 * and the session settled after that with no active turn: the message was adopted even
 * when no turn row ends after it. `receipt` is that message's time and its
 * provider.turn.input.accepted time. A message the provider never took in still holds
 * the seat busy.
 */
export function latestMessageAdopted(
  thread: OrchestrationThreadShell | undefined,
  receipt: { readonly messageAt: string; readonly acceptedAt: string } | null | undefined,
): boolean {
  const session = thread?.session;
  return (
    !!thread &&
    !!receipt &&
    !!session &&
    !session.activeTurnId &&
    ["ready", "idle", "stopped"].includes(session.status) &&
    !!thread.latestUserMessageAt &&
    idleOnlyStartState({ ...thread, latestUserMessageAt: null }) === "idle" &&
    receipt.messageAt === thread.latestUserMessageAt &&
    session.updatedAt > receipt.acceptedAt
  );
}

/** A session process is starting without any provider or orchestration turn to interrupt. */
export function isStartingWithoutActiveTurn(thread: OrchestrationThreadShell | undefined): boolean {
  return (
    !!thread &&
    thread.archivedAt === null &&
    thread.session?.status === "starting" &&
    thread.session.activeTurnId === null &&
    thread.latestTurn?.state !== "running" &&
    !thread.hasPendingApprovals &&
    !thread.hasPendingUserInput &&
    thread.backgroundLiveness !== "working"
  );
}

/**
 * A Board/native thread can outlive its provider turn in the `waiting` state.
 * It is safe to stop that session only when the projection also proves there
 * is no running turn, approval, user-input request, or active background work.
 * `waiting` is intentionally checked as an unknown wire value: it is not a
 * provider-session state emitted by the orchestration session schema.
 */
export function isStaleWaitingSession(thread: OrchestrationThreadShell | undefined): boolean {
  if (!thread || thread.archivedAt !== null) return false;
  const session = thread.session;
  if (!session || (session.status as string) !== "waiting") return false;
  return (
    session.activeTurnId === null &&
    thread.latestTurn?.state !== "running" &&
    thread.hasPendingApprovals === false &&
    thread.hasPendingUserInput === false &&
    thread.backgroundLiveness !== "working"
  );
}

/**
 * Whether a thread can be archived: a newly hired thread with no work, or one whose
 * message never became a turn because its start failed or never ran. Callers have
 * already found no pending or running turn row, so that message holds nothing; before
 * this, such a seat stayed "busy" for good and couldn't be archived.
 */
export function idleOnlyArchiveState(thread: OrchestrationThreadShell | undefined) {
  if (
    !thread ||
    thread.archivedAt !== null ||
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.backgroundLiveness === "working"
  )
    return idleOnlyStartState(thread);
  const session = thread.session;
  const turn = thread.latestTurn;
  const neverStarted = !session && !turn;
  const startFailed =
    !!session &&
    !session.activeTurnId &&
    ["error", "stopped", "interrupted"].includes(session.status) &&
    (!turn ||
      (turn.state !== "running" &&
        turn.completedAt !== null &&
        turn.completedAt >= turn.requestedAt));
  if (neverStarted || startFailed) return "idle";
  return idleOnlyStartState(thread);
}
