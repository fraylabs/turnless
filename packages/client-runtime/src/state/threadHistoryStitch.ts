import type { OrchestrationThread } from "@t3tools/contracts";

/**
 * A resume that falls back to a fresh (windowed) snapshot used to drop every older page
 * the reader had loaded, so the row they were reading vanished and the feed jumped to
 * the newest message. Keep that older history when it is provably unchanged.
 *
 * The snapshot's oldest message is the boundary. If the loaded history already holds that
 * message, nothing at or before it was reverted while disconnected: a revert to an earlier
 * checkpoint would have removed it from the snapshot too. Rows strictly older than the
 * boundary are then the same rows, and the snapshot owns everything from it onwards.
 * Returns null when the boundary isn't loaded or nothing older was loaded; the caller then
 * replaces the history as before.
 */
export function stitchOlderHistory(
  loaded: OrchestrationThread,
  snapshot: OrchestrationThread,
): OrchestrationThread | null {
  const first = snapshot.messages[0];
  if (first === undefined) return null;
  const boundaryIndex = loaded.messages.findIndex((message) => message.id === first.id);
  if (boundaryIndex <= 0) return null;
  const boundary = loaded.messages[boundaryIndex]!.createdAt;

  const olderRows = <T extends { readonly id: string; readonly createdAt: string }>(
    loadedRows: ReadonlyArray<T>,
    snapshotRows: ReadonlyArray<T>,
  ): ReadonlyArray<T> => {
    const inSnapshot = new Set(snapshotRows.map((row) => row.id));
    return loadedRows.filter((row) => row.createdAt < boundary && !inSnapshot.has(row.id));
  };

  const olderMessages = loaded.messages.slice(0, boundaryIndex);
  const olderActivities = olderRows(loaded.activities, snapshot.activities);
  const olderPlans = olderRows(loaded.proposedPlans, snapshot.proposedPlans);
  const olderTurns = new Set(
    [...olderMessages, ...olderActivities, ...olderPlans].flatMap((row) =>
      row.turnId === null ? [] : [row.turnId],
    ),
  );
  const snapshotCheckpoints = new Set(snapshot.checkpoints.map((row) => row.turnId));
  const olderCheckpoints = loaded.checkpoints.filter(
    (row) => olderTurns.has(row.turnId) && !snapshotCheckpoints.has(row.turnId),
  );

  return {
    ...snapshot,
    messages: [...olderMessages, ...snapshot.messages],
    activities: [...olderActivities, ...snapshot.activities],
    proposedPlans: [...olderPlans, ...snapshot.proposedPlans],
    checkpoints: [...olderCheckpoints, ...snapshot.checkpoints],
  };
}
