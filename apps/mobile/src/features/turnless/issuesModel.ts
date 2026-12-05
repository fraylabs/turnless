// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import {
  mergeIssueLists,
  ownerLabel,
  stageLabel,
  type IssueGroup,
} from "@t3tools/client-runtime/issue-groups";
import type { TurnlessIssueListResult, TurnlessIssueRow } from "@t3tools/contracts";

import { relativeAge } from "./model";

type Ready = Extract<TurnlessIssueListResult, { status: "ready" }>;

export type IssueState = "open" | "closed";

export interface IssuesView {
  readonly open: number;
  readonly closed: number;
  readonly groups: ReadonlyArray<IssueGroup>;
  readonly issueCount: number;
}

/**
 * The Issues list as the desktop's Issues page builds it today: the per-project reads merged
 * without counting a shared Board twice, then grouped by the outcome each issue serves. An empty
 * group is dropped unless it is an active outcome on the plain Open tab with no search, which
 * says nothing is moving it.
 */
export function issuesView(
  results: ReadonlyArray<Ready>,
  state: IssueState,
  search: string,
): IssuesView {
  const merged = mergeIssueLists(results);
  const keepEmpty = state === "open" && search.trim() === "";
  const hasOutcomes = merged.groups.some((group) => group.outcome !== null);
  const groups = hasOutcomes
    ? merged.groups.filter(
        (group) => group.issues.length > 0 || (keepEmpty && group.outcome?.state === "active"),
      )
    : [{ key: "none", outcome: null, issues: merged.issues }];
  return {
    open: merged.open,
    closed: merged.closed,
    groups,
    issueCount: merged.issues.length,
  };
}

export interface IssueRowModel {
  readonly key: string;
  readonly number: number;
  readonly title: string;
  /** "Owner · opened by Name · updated 5m ago" (closed: "closed …"). */
  readonly line: string;
  /** "Working · 2": the stage and its open work; absent for a closed issue. */
  readonly stage: string | null;
  readonly comments: number;
}

export function issueRowModel(
  issue: TurnlessIssueRow,
  state: IssueState,
  nowMs: number,
): IssueRowModel {
  const when = relativeAge(
    state === "closed" ? (issue.closedAt ?? issue.updatedAt) : issue.updatedAt,
    nowMs,
  );
  return {
    key: issue.id,
    number: issue.number,
    title: issue.title,
    line: `${ownerLabel(issue)} · opened by ${issue.openerName} · ${state === "closed" ? "closed" : "updated"} ${when}`.trim(),
    stage:
      issue.stage !== undefined && issue.stage !== "closed"
        ? `${stageLabel(issue.stage)}${issue.openWork ? ` · ${issue.openWork}` : ""}`
        : null,
    comments: issue.comments,
  };
}

export function issueGroupTitle(group: IssueGroup): string {
  return group.outcome ? group.outcome.title : "No outcome";
}

export const EMPTY_ISSUES_TITLE: Record<IssueState, string> = {
  open: "No open issues",
  closed: "No closed issues",
};
