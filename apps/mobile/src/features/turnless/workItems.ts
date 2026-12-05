import {
  mergeIssueLists,
  ownerLabel,
  stageLabel,
  type IssueGroup,
} from "@t3tools/client-runtime/issue-groups";
import { workflowStepLabel } from "@t3tools/contracts";
import type {
  TurnlessIssueListResult,
  TurnlessIssueReadResult,
  TurnlessIssueRow,
  TurnlessOutcome,
} from "@t3tools/contracts";

import { relativeAge } from "./model";

type ReadyList = Extract<TurnlessIssueListResult, { status: "ready" }>;
export type WorkItemDetail = Extract<TurnlessIssueReadResult, { status: "ready" }>["issue"];

/**
 * The phone's Work list: open items grouped by outcome, the same grouping as the
 * desktop. Active outcomes with nothing open still show, so the user sees that
 * nothing moves them. Without any outcome it is one plain group.
 */
export function workSections(reads: ReadonlyArray<{ projectId: string; result: ReadyList }>) {
  const { groups } = mergeIssueLists(reads.map(({ result }) => result));
  const projectByIssue = new Map<string, string>();
  for (const { projectId, result } of reads)
    for (const issue of result.issues)
      if (!projectByIssue.has(issue.id)) projectByIssue.set(issue.id, projectId);
  return {
    sections: groups.filter(
      (group) => group.issues.length > 0 || group.outcome?.state === "active",
    ),
    projectByIssue,
  };
}

export const sectionTitle = (group: IssueGroup) => group.outcome?.title ?? "No outcome";

export const outcomeLine = (outcome: TurnlessOutcome) =>
  `${outcome.measure} · ${outcome.ownerName ?? "No owner"} · ${outcome.open} open · ${outcome.closed} closed`;

/** "Coder 3 · Working · 2 open" */
export function itemLine(issue: TurnlessIssueRow): string {
  const parts = [ownerLabel(issue)];
  if (issue.step) parts.push(workflowStepLabel(issue.step));
  else if (issue.stage !== undefined) parts.push(stageLabel(issue.stage));
  if (issue.openWork) parts.push(`${issue.openWork} open`);
  return parts.join(" · ");
}

/** The item's fields worth reading on a phone, in order. */
export function itemFacts(issue: WorkItemDetail): Array<[string, string]> {
  const facts: Array<[string, string]> = [];
  if (issue.outcomeTitle) facts.push(["Outcome:", issue.outcomeTitle]);
  if (issue.wanted) facts.push(["Wanted:", issue.wanted]);
  if (issue.doneMeans) facts.push(["Done means:", issue.doneMeans]);
  if (issue.method) facts.push(["Method:", `${issue.method.name} ${issue.method.version}`]);
  if (issue.proof) facts.push(["Proof:", issue.proof]);
  return facts;
}

const WORK_KIND: Record<string, string> = { task: "Task", todo: "To-do", run: "Agent run", job: "Job" };

/** "Task · Fix the retry · Coder 3 · done" */
export function workLines(issue: WorkItemDetail): string[] {
  return (issue.work ?? []).map((work) => {
    const summary = [
      WORK_KIND[work.kind] ?? work.kind,
      work.title,
      work.ownerName,
      work.hold ?? work.state,
    ]
      .filter((part): part is string => Boolean(part))
      .join(" · ");
    return [summary, work.output, ...(work.evidence ?? [])].filter(Boolean).join("\n");
  });
}

/**
 * The self-writing story, oldest first, one line each. Older desktops send no
 * timeline, so their events stand in.
 */
export function storyLines(issue: WorkItemDetail, nowMs: number): string[] {
  const line = (actorName: string | null, text: string, at: string) =>
    `${actorName ? `${actorName} ` : ""}${text} · ${relativeAge(at, nowMs)}`;
  if (issue.timeline === undefined)
    return issue.events.map((event) =>
      line(
        event.actorName,
        event.kind === "comment"
          ? `commented: ${event.body}`
          : event.kind === "close"
            ? `closed: ${event.body}`
            : event.kind === "reopen"
              ? "reopened this"
              : event.body,
        event.createdAt,
      ),
    );
  return issue.timeline
    .filter((entry) => entry.kind !== "opened")
    .map((entry) => line(entry.actorName, entry.text, entry.at));
}
