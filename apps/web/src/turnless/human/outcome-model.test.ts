import { expect, it } from "vite-plus/test";
import {
  groupedOutcomes,
  outcomeDay,
  outcomeDayBounds,
  outcomeDigest,
  readOutcomeState,
  safeEvidenceUrl,
  validateOutcomeSnapshot,
} from "./outcome-model";
import { unavailableOutcomePorts } from "./outcome-ports";
import { outcomeSnapshot } from "./outcome.test-fixtures";

it("rejects unauthorized, duplicate, nonterminal and unsafe evidence records", () => {
  expect(validateOutcomeSnapshot(outcomeSnapshot)).toBe(true);
  const change = (value: object) => ({
    ...outcomeSnapshot,
    outcomes: [{ ...outcomeSnapshot.outcomes[0]!, ...value }],
  });
  expect(validateOutcomeSnapshot(change({ projectId: "other" }))).toBe(false);
  expect(validateOutcomeSnapshot(change({ state: "waiting" }))).toBe(false);
  expect(validateOutcomeSnapshot(change({ completedAt: "2026-10-02T11:00:00Z" }))).toBe(false);
  expect(
    validateOutcomeSnapshot(
      change({ evidence: [{ label: "Script", url: "javascript:alert(1)" }] }),
    ),
  ).toBe(false);
  expect(
    validateOutcomeSnapshot({
      ...outcomeSnapshot,
      outcomes: [...outcomeSnapshot.outcomes, ...outcomeSnapshot.outcomes],
    }),
  ).toBe(false);
  expect(
    validateOutcomeSnapshot(change({ verification: { by: "", at: "bad", summary: "" } })),
  ).toBe(false);
});
it("allows web evidence only and rejects credentials and local files", () => {
  for (const url of [
    "javascript:alert(1)",
    "file:///tmp/result",
    "/result",
    "https://user:password@example.test",
  ])
    expect(safeEvidenceUrl(url)).toBe(false);
  expect(safeEvidenceUrl("https://example.test/result")).toBe(true);
});
it("derives the digest in the viewer timezone, including DST boundaries", () => {
  const now = Date.parse("2026-10-01T12:00:00Z");
  expect(outcomeDigest(outcomeSnapshot, now, "Asia/Singapore")).toMatchObject({
    day: "2026-10-01",
    complete: true,
    finished: 1,
    verified: 1,
  });
  expect(outcomeDay(Date.parse("2026-10-01T01:00:00Z"), "America/Los_Angeles")).toBe("2026-09-30");
  const short = outcomeDayBounds(Date.parse("2026-03-08T16:00:00Z"), "America/New_York");
  const long = outcomeDayBounds(Date.parse("2026-11-01T16:00:00Z"), "America/New_York");
  expect(short.to - short.from).toBe(23 * 3600000);
  expect(long.to - long.from).toBe(25 * 3600000);
});
it("distinguishes partial coverage and separates unsuccessful terminal work", () => {
  const snapshot = {
    ...outcomeSnapshot,
    coverage: { ...outcomeSnapshot.coverage, complete: false },
    outcomes: [{ ...outcomeSnapshot.outcomes[0]!, state: "failed" as const }],
  };
  expect(outcomeDigest(snapshot, Date.parse(snapshot.capturedAt), "UTC")).toMatchObject({
    complete: false,
    finished: 0,
    failed: 1,
  });
});
it("keeps last known coverage on missing or invalid endpoint reads", async () => {
  expect(
    await readOutcomeState(unavailableOutcomePorts, new AbortController().signal, outcomeSnapshot),
  ).toMatchObject({ status: "unavailable", previous: outcomeSnapshot });
  expect(
    await readOutcomeState(
      {
        read: async () => ({ ...outcomeSnapshot, freshness: "invented" as "current" }),
        subscribe: () => () => {},
      },
      new AbortController().signal,
    ),
  ).toMatchObject({ status: "unavailable" });
});

it("does not invent complete empty days outside the capture coverage", () => {
  expect(outcomeDigest(outcomeSnapshot, Date.parse("2026-10-02T12:00:00Z"), "UTC")).toMatchObject({
    complete: false,
    finished: 0,
  });
  expect(outcomeDigest(outcomeSnapshot, Date.parse("2026-10-01T12:30:00Z"), "UTC")).toMatchObject({
    complete: true,
    finished: 1,
  });
  expect(validateOutcomeSnapshot({ ...outcomeSnapshot, capturedAt: "2026-02-30T12:00:00Z" })).toBe(
    false,
  );
});

it("groups local days newest first and keeps each scoped project's rows together", () => {
  const base = outcomeSnapshot.outcomes[0]!;
  const rows = [
    { ...base, id: "older", completedAt: "2026-09-30T15:00:00Z" },
    { ...base, id: "second", completedAt: "2026-10-01T01:00:00Z" },
    { ...base, id: "other", projectId: "site", completedAt: "2026-10-01T02:00:00Z" },
    { ...base, id: "latest", completedAt: "2026-10-01T03:00:00Z" },
  ];
  const groups = groupedOutcomes(rows, "Asia/Singapore");
  expect(groups.map((entry) => entry.day)).toEqual(["2026-10-01", "2026-09-30"]);
  expect(groups[0]!.projects[0]!.outcomes.map((entry) => entry.id)).toEqual(["latest", "second"]);
  expect(groups[0]!.projects[1]!.scope.projectId).toBe("site");
});

it("counts only finished, checked work as verified", async () => {
  const { outcomeDigest } = await import("./outcome-model");
  const { outcomeSnapshot } = await import("./outcome.test-fixtures");
  const checked = outcomeSnapshot.outcomes[0]!;
  const digest = outcomeDigest(
    { ...outcomeSnapshot, outcomes: [checked, { ...checked, id: "failed", state: "failed" }] },
    Date.parse(outcomeSnapshot.capturedAt),
    "Asia/Singapore",
  );
  expect(digest).toMatchObject({ finished: 1, failed: 1, verified: 1 });
});
