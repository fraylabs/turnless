import type { TurnlessIssueRow, TurnlessOutcome } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  itemFacts,
  itemLine,
  outcomeLine,
  sectionTitle,
  storyLines,
  workLines,
  workSections,
  type WorkItemDetail,
} from "./workItems";

const row = (number: number, extra: Partial<TurnlessIssueRow> = {}): TurnlessIssueRow => ({
  number,
  id: `issue-${number}`,
  title: `Item ${number}`,
  state: "open",
  owner: null,
  ownerName: null,
  opener: "opener",
  openerName: "Opener",
  rank: null,
  duplicateOf: null,
  openedAt: "2026-11-18T00:00:00.000Z",
  updatedAt: `2026-11-18T00:00:0${number}.000Z`,
  closedAt: null,
  comments: 0,
  ...extra,
});

const outcome = (number: number, extra: Partial<TurnlessOutcome> = {}): TurnlessOutcome => ({
  number,
  id: `outcome-${number}`,
  title: `Outcome ${number}`,
  measure: "1 paid seat",
  state: "active",
  owner: "native-lead",
  ownerName: "Lead",
  createdBy: "native-lead",
  createdByName: "Lead",
  createdAt: `2026-11-1${number}T00:00:00.000Z`,
  updatedAt: `2026-11-1${number}T00:00:00.000Z`,
  open: 1,
  closed: 0,
  ...extra,
});

const nowMs = Date.parse("2026-11-18T12:00:00.000Z");

describe("phone Work list", () => {
  it("groups open items by outcome, keeps an idle active outcome, drops empty finished ones", () => {
    const { sections } = workSections([
      {
        projectId: "project-a",
        result: {
          status: "ready",
          issues: [
            row(1, { outcome: 1, stage: "working", openWork: 2, ownerName: "Coder 3" }),
            row(2),
          ],
          open: 2,
          closed: 0,
          outcomes: [
            outcome(1),
            outcome(2, { open: 0 }),
            outcome(3, { state: "achieved", open: 0 }),
          ],
        },
      },
    ]);
    expect(sections.map((s) => [sectionTitle(s), s.issues.map((i) => i.number)])).toEqual([
      ["Outcome 1", [1]],
      ["Outcome 2", []],
      ["No outcome", [2]],
    ]);
    expect(outcomeLine(sections[0]!.outcome!)).toBe("1 paid seat · Lead · 1 open · 0 closed");
    expect(itemLine(sections[0]!.issues[0]!)).toBe("Coder 3 · Working · 2 open");
    expect(itemLine(row(2, { stage: "waiting" }))).toBe("Unassigned · Waiting on you");
  });

  it("shows a Board without outcomes as one plain group", () => {
    const { sections } = workSections([
      { projectId: "project-a", result: { status: "ready", issues: [row(1)], open: 1, closed: 0 } },
    ]);
    expect(sections.map(sectionTitle)).toEqual(["No outcome"]);
  });
});

describe("phone item detail", () => {
  const base: WorkItemDetail = {
    ...row(7),
    body: "b",
    closedBy: null,
    duplicates: [],
    events: [
      {
        id: "e1",
        kind: "comment",
        actor: "coder",
        actorName: "Coder 3",
        body: "On it",
        createdAt: "2026-11-18T11:00:00.000Z",
      },
    ],
  };

  it("lists the item fields, its work and the timeline without the opening line", () => {
    const detail: WorkItemDetail = {
      ...base,
      wanted: "Cards charge once",
      doneMeans: "A live charge clears",
      outcomeTitle: "First paying team",
      method: { name: "ship-check", version: "2" },
      proof: null,
      work: [
        {
          kind: "task",
          ref: "task-1",
          via: "explicit",
          linkedBy: "lead",
          linkedByName: "Lead",
          linkedAt: "2026-11-18T10:00:00.000Z",
          title: "Fix the retry",
          state: "done",
          owner: "coder",
          ownerName: "Coder 3",
        },
      ],
      timeline: [
        { at: "2026-11-18T09:00:00.000Z", kind: "opened", actor: "o", actorName: "Opener", text: "opened #7" },
        { at: "2026-11-18T10:00:00.000Z", kind: "task", actor: "lead", actorName: "Lead", ref: "task-1", text: "created a task for Coder 3: Fix the retry" },
        { at: "2026-11-18T11:00:00.000Z", kind: "todo-answered", actor: "human:desktop", actorName: "Alex", text: "answered: yes" },
      ],
    };
    expect(itemFacts(detail)).toEqual([
      ["Outcome:", "First paying team"],
      ["Wanted:", "Cards charge once"],
      ["Done means:", "A live charge clears"],
      ["Method:", "ship-check 2"],
    ]);
    expect(workLines(detail)).toEqual(["Task · Fix the retry · Coder 3 · done"]);
    expect(storyLines(detail, nowMs)).toEqual([
      "Lead created a task for Coder 3: Fix the retry · 2h ago",
      "Alex answered: yes · 1h ago",
    ]);
  });

  it("shows the finished run's hand-back in the linked work", () => {
    const detail: WorkItemDetail = {
      ...base,
      work: [
        {
          kind: "run",
          ref: "run-1",
          via: "explicit",
          linkedBy: "lead",
          linkedByName: "Lead",
          linkedAt: "2026-11-18T10:00:00.000Z",
          title: "Agent run fixture",
          state: "finished",
          output: "Prepared three samples.\nSaved the result.",
          evidence: ["Checked output."],
        },
      ],
    };
    expect(workLines(detail)).toEqual([
      "Agent run · Agent run fixture · finished\nPrepared three samples.\nSaved the result.\nChecked output.",
    ]);
  });

  it("falls back to the events from an older desktop", () => {
    expect(itemFacts(base)).toEqual([]);
    expect(workLines(base)).toEqual([]);
    expect(storyLines(base, nowMs)).toEqual(["Coder 3 commented: On it · 1h ago"]);
  });
});
