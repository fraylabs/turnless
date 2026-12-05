import type {
  TurnlessIssueListResult,
  TurnlessIssueRow,
  TurnlessItemStage,
  TurnlessOutcome,
} from "@t3tools/contracts";

type Ready = Extract<TurnlessIssueListResult, { status: "ready" }>;

/** Items under one outcome; `outcome` null is the "No outcome" group. */
export type IssueGroup = {
  key: string;
  outcome: TurnlessOutcome | null;
  issues: TurnlessIssueRow[];
};

/**
 * Issues are company-wide, so projects that share one Board return the same list.
 * Merge per-project reads without double counting a shared Board, and group the
 * items by the outcome they serve (outcome numbers are per Board, so each item
 * is matched against its own Board's outcomes).
 */
export function mergeIssueLists(results: readonly Ready[]): {
  issues: TurnlessIssueRow[];
  open: number;
  closed: number;
  groups: IssueGroup[];
} {
  const boards = new Map<string, Ready>();
  for (const result of results)
    boards.set(
      JSON.stringify([
        result.open,
        result.closed,
        result.issues.map((issue) => issue.id),
        (result.outcomes ?? []).map((outcome) => outcome.id),
      ]),
      result,
    );
  const seen = new Set<string>();
  const issues: TurnlessIssueRow[] = [];
  const outcomes = new Map<string, TurnlessOutcome>();
  const outcomeOf = new Map<string, string>();
  let open = 0;
  let closed = 0;
  for (const board of boards.values()) {
    open += board.open;
    closed += board.closed;
    const byNumber = new Map((board.outcomes ?? []).map((outcome) => [outcome.number, outcome]));
    for (const outcome of board.outcomes ?? []) outcomes.set(outcome.id, outcome);
    for (const issue of board.issues)
      if (!seen.has(issue.id)) {
        seen.add(issue.id);
        issues.push(issue);
        const outcome =
          issue.outcome === undefined || issue.outcome === null
            ? undefined
            : byNumber.get(issue.outcome);
        if (outcome) outcomeOf.set(issue.id, outcome.id);
      }
  }
  issues.sort(compareIssues);
  return { issues, open, closed, groups: groupIssues(issues, [...outcomes.values()], outcomeOf) };
}

/**
 * One group per outcome, active ones first (oldest first), each with its items
 * in list order, then "No outcome". Empty groups are kept; the view decides.
 */
export function groupIssues(
  issues: readonly TurnlessIssueRow[],
  outcomes: readonly TurnlessOutcome[],
  outcomeOf: ReadonlyMap<string, string>,
): IssueGroup[] {
  const groups = [...outcomes]
    .sort(
      (a, b) =>
        Number(a.state !== "active") - Number(b.state !== "active") ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.number - b.number,
    )
    .map((outcome): IssueGroup => ({ key: outcome.id, outcome, issues: [] }));
  const byId = new Map(groups.map((group) => [group.key, group]));
  const none: IssueGroup = { key: "none", outcome: null, issues: [] };
  for (const issue of issues) (byId.get(outcomeOf.get(issue.id) ?? "") ?? none).issues.push(issue);
  return [...groups, none];
}

const STAGES: Record<TurnlessItemStage, string> = {
  new: "New",
  assigned: "Assigned",
  working: "Working",
  waiting: "Waiting on you",
  closed: "Closed",
};
export const stageLabel = (stage: TurnlessItemStage) => STAGES[stage];

/** Open: rank first (unranked last), then newest update. Closed: newest close. */
export function compareIssues(a: TurnlessIssueRow, b: TurnlessIssueRow): number {
  if (a.state !== b.state) return a.state === "open" ? -1 : 1;
  if (a.state === "open") {
    if (a.rank !== b.rank) {
      if (a.rank === null) return 1;
      if (b.rank === null) return -1;
      return a.rank - b.rank;
    }
    return b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number;
  }
  return (b.closedAt ?? "").localeCompare(a.closedAt ?? "") || b.number - a.number;
}

export const ownerLabel = (issue: Pick<TurnlessIssueRow, "ownerName">) =>
  issue.ownerName ?? "Unassigned";
