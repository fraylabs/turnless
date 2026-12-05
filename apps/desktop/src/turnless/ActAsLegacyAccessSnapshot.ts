import { createHash } from "node:crypto";

export type LegacyAccessState = {
  installationId: string;
  rosterRevision: number;
  rosterDigest: string;
  nativeRosterProofDigest: string;
  activeSeatIds: string[];
  actAsRosterDigest?: string;
  actAsRosterExpiresAt?: string;
  /** Set by the first accepted ActAs roster PUT and kept across roster changes, so the host keepalive continues. */
  actAsRosterEnrolled?: true;
};

export function digestActiveSeats(activeSeatIds: readonly string[]): { digest: string; activeSeatIds: string[] } {
  const normalized = [...new Set(activeSeatIds)].sort();
  return { digest: createHash("sha256").update(JSON.stringify(normalized)).digest("hex"), activeSeatIds: normalized };
}

export function nextRosterState(
  installationId: string,
  previous: LegacyAccessState | undefined,
  activeSeatIds: readonly string[],
  nativeRosterProofDigest = createHash("sha256").update("[]").digest("hex"),
): LegacyAccessState {
  const current = digestActiveSeats(activeSeatIds);
  return {
    installationId,
    rosterRevision: previous ? previous.rosterRevision +
      (previous.rosterDigest === current.digest && previous.nativeRosterProofDigest === nativeRosterProofDigest ? 0 : 1) : 1,
    rosterDigest: current.digest,
    nativeRosterProofDigest,
    activeSeatIds: current.activeSeatIds,
    ...(previous?.rosterDigest === current.digest && previous.nativeRosterProofDigest === nativeRosterProofDigest &&
      previous.actAsRosterDigest && previous.actAsRosterExpiresAt
      ? { actAsRosterDigest: previous.actAsRosterDigest, actAsRosterExpiresAt: previous.actAsRosterExpiresAt } : {}),
    ...(previous?.actAsRosterEnrolled || previous?.actAsRosterDigest ? { actAsRosterEnrolled: true as const } : {}),
  };
}
