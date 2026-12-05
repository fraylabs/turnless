import { assert, describe, it } from "@effect/vitest";
import { nextRosterState } from "./ActAsLegacyAccessSnapshot.ts";

describe("ActAs roster state", () => {
  it("keeps a protected installation identity and advances the roster revision only when the roster changes", () => {
    const proofDigest = "c".repeat(64);
    const first = nextRosterState("a".repeat(64), undefined, ["seat-b", "seat-a", "seat-b"], proofDigest);
    const same = nextRosterState(first.installationId, first, ["seat-a", "seat-b"], proofDigest);
    const changedVersion = nextRosterState(first.installationId, same, ["seat-a", "seat-b"], "d".repeat(64));
    const changed = nextRosterState(first.installationId, changedVersion, ["seat-c", "seat-a", "seat-b"], proofDigest);
    assert.deepEqual(first.activeSeatIds, ["seat-a", "seat-b"]);
    assert.equal(first.rosterRevision, 1);
    assert.equal(same.rosterRevision, 1);
    assert.equal(same.rosterDigest, first.rosterDigest);
    assert.equal(changedVersion.rosterRevision, 2);
    assert.notEqual(changedVersion.nativeRosterProofDigest, first.nativeRosterProofDigest);
    assert.equal(changed.rosterRevision, 3);
    assert.notEqual(changed.rosterDigest, first.rosterDigest);
  });

});
