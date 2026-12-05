// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type {
  TurnlessIssueListResult,
  TurnlessIssueRow,
  TurnlessOutcome,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { issueGroupTitle, issueRowModel, issuesView } from "./issuesModel";

type Ready = Extract<TurnlessIssueListResult, { status: "ready" }>;

const issue = (number: number, over: Partial<TurnlessIssueRow> = {}): TurnlessIssueRow => ({
  number,
  id: `issue-${number}`,
  title: `Made-up issue ${number}`,
  state: "open",
  owner: "owner-1",
  ownerName: "Ana",
  opener: "opener-1",
  openerName: "Bo",
  rank: null,
  duplicateOf: null,
  openedAt: "2026-11-18T10:00:00Z",
  updatedAt: "2026-11-19T10:00:00Z",
  closedAt: null,
  comments: 0,
  ...over,
});

const outcome = (number: number, over: Partial<TurnlessOutcome> = {}): TurnlessOutcome => ({
  number,
  id: `outcome-${number}`,
  title: `Made-up outcome ${number}`,
  measure: "A made-up measure",
  state: "active",
  owner: null,
  ownerName: null,
  createdBy: "owner-1",
  createdByName: "Ana",
  createdAt: `2026-11-0${number}T10:00:00Z`,
  updatedAt: "2026-11-19T10:00:00Z",
  open: 0,
  closed: 0,
  ...over,
});

const board = (issues: TurnlessIssueRow[], outcomes: TurnlessOutcome[] = []): Ready => ({
  status: "ready",
  issues,
  open: issues.filter((row) => row.state === "open").length,
  closed: issues.filter((row) => row.state === "closed").length,
  outcomes,
});

describe("91-J Issues list", () => {
  it("lists a made-up company's open issues, newest update first, with counts", () => {
    const view = issuesView(
      [board([issue(1, { updatedAt: "2026-11-17T10:00:00Z" }), issue(2)])],
      "open",
      "",
    );
    expect(view.open).toBe(2);
    expect(view.closed).toBe(0);
    expect(view.groups).toHaveLength(1);
    expect(view.groups[0]?.issues.map((row) => row.number)).toEqual([2, 1]);
  });

  it("does not count one shared Board twice across projects", () => {
    const shared = board([issue(1), issue(2)]);
    const view = issuesView([shared, shared], "open", "");
    expect(view.open).toBe(2);
    expect(view.issueCount).toBe(2);
  });

  it("groups by outcome, as the desktop does, and keeps an active outcome with nothing open on Open", () => {
    const view = issuesView(
      [board([issue(1, { outcome: 1 }), issue(2)], [outcome(1), outcome(2)])],
      "open",
      "",
    );
    expect(view.groups.map((group) => issueGroupTitle(group))).toEqual([
      "Made-up outcome 1",
      "Made-up outcome 2",
      "No outcome",
    ]);
    // A search drops the empty outcome groups.
    const searched = issuesView(
      [board([issue(1, { outcome: 1 })], [outcome(1), outcome(2)])],
      "open",
      "issue",
    );
    expect(searched.groups.map((group) => group.key)).toEqual(["outcome-1"]);
  });

  it("builds a row: owner, who opened it, when it moved, stage and open work", () => {
    const now = Date.parse("2026-11-19T10:05:00Z");
    expect(
      issueRowModel(issue(7, { stage: "working", openWork: 2, comments: 3 }), "open", now),
    ).toEqual({
      key: "issue-7",
      number: 7,
      title: "Made-up issue 7",
      line: "Ana · opened by Bo · updated 5m ago",
      stage: "Working · 2",
      comments: 3,
    });
    const closed = issueRowModel(
      issue(8, {
        state: "closed",
        stage: "closed",
        closedAt: "2026-11-19T08:05:00Z",
        ownerName: null,
      }),
      "closed",
      now,
    );
    expect(closed.line).toBe("Unassigned · opened by Bo · closed 2h ago");
    expect(closed.stage).toBeNull();
  });
});
