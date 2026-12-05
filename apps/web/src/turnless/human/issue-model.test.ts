import type { TurnlessIssueRow, TurnlessOutcome } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { compareIssues, mergeIssueLists, ownerLabel, stageLabel } from "./issue-model";

const row = (number: number, extra: Partial<TurnlessIssueRow> = {}): TurnlessIssueRow => ({
  number,
  id: `issue-${number}`,
  title: `Issue ${number}`,
  state: "open",
  owner: null,
  ownerName: null,
  opener: "opener",
  openerName: "Opener",
  rank: null,
  duplicateOf: null,
  openedAt: "2026-11-05T00:00:00.000Z",
  updatedAt: `2026-11-05T00:00:0${number}.000Z`,
  closedAt: null,
  comments: 0,
  ...extra,
});

it("sorts open issues by rank, unranked last, then newest update; closed by newest close", () => {
  const open = [row(1), row(2, { rank: 2 }), row(3), row(4, { rank: 1 })].sort(compareIssues);
  expect(open.map((issue) => issue.number)).toEqual([4, 2, 3, 1]);
  const closed = [
    row(1, { state: "closed", closedAt: "2026-11-05T01:00:00.000Z" }),
    row(2, { state: "closed", closedAt: "2026-11-05T02:00:00.000Z" }),
  ].sort(compareIssues);
  expect(closed.map((issue) => issue.number)).toEqual([2, 1]);
});

it("merges projects that share one Board without double counting", () => {
  const shared = { status: "ready" as const, issues: [row(1), row(2)], open: 2, closed: 5 };
  const other = {
    status: "ready" as const,
    issues: [row(9, { id: "other-9" })],
    open: 1,
    closed: 0,
  };
  const merged = mergeIssueLists([shared, { ...shared }, other]);
  expect(merged.open).toBe(3);
  expect(merged.closed).toBe(5);
  expect(merged.issues.map((issue) => issue.id)).toEqual(["other-9", "issue-2", "issue-1"]);
});

it("labels an issue with no owner as unassigned", () => {
  expect(ownerLabel(row(1))).toBe("Unassigned");
  expect(ownerLabel(row(1, { ownerName: "Coder 3" }))).toBe("Coder 3");
});

const outcome = (number: number, extra: Partial<TurnlessOutcome> = {}): TurnlessOutcome => ({
  number,
  id: `outcome-${number}`,
  title: `Outcome ${number}`,
  measure: "paying users",
  state: "active",
  owner: "native-lead",
  ownerName: "Lead",
  createdBy: "native-lead",
  createdByName: "Lead",
  createdAt: `2026-11-0${number}T00:00:00.000Z`,
  updatedAt: `2026-11-0${number}T00:00:00.000Z`,
  open: 0,
  closed: 0,
  ...extra,
});

it("groups items by outcome, active outcomes first, with No outcome last", () => {
  const merged = mergeIssueLists([
    {
      status: "ready",
      issues: [row(1, { outcome: 2, rank: 1 }), row(2), row(3, { outcome: 1 }), row(4, { outcome: 2 })],
      open: 4,
      closed: 0,
      outcomes: [outcome(1, { state: "achieved" }), outcome(2), outcome(3)],
    },
  ]);
  expect(merged.groups.map((group) => [group.key, group.issues.map((issue) => issue.number)])).toEqual([
    ["outcome-2", [1, 4]],
    ["outcome-3", []],
    ["outcome-1", [3]],
    ["none", [2]],
  ]);
});

it("matches each item to the outcome on its own Board", () => {
  const merged = mergeIssueLists([
    { status: "ready", issues: [row(1, { outcome: 1 })], open: 1, closed: 0, outcomes: [outcome(1)] },
    {
      status: "ready",
      issues: [row(5, { id: "other-5", outcome: 1 }), row(6, { id: "other-6", outcome: 9 })],
      open: 2,
      closed: 0,
      outcomes: [outcome(1, { id: "other-outcome-1", title: "Other" })],
    },
  ]);
  const byKey = Object.fromEntries(
    merged.groups.map((group) => [group.key, group.issues.map((issue) => issue.id)]),
  );
  expect(byKey).toEqual({
    "outcome-1": ["issue-1"],
    "other-outcome-1": ["other-5"],
    none: ["other-6"],
  });
});

it("keeps one No outcome group for Boards without outcomes", () => {
  const merged = mergeIssueLists([{ status: "ready", issues: [row(1)], open: 1, closed: 0 }]);
  expect(merged.groups).toEqual([{ key: "none", outcome: null, issues: [row(1)] }]);
});

it("labels item stages for Alex", () => {
  expect(stageLabel("waiting")).toBe("Waiting on you");
  expect(stageLabel("working")).toBe("Working");
  expect(stageLabel("new")).toBe("New");
});
