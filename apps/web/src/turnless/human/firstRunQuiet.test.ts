import { describe, expect, it } from "vite-plus/test";
import { FIRST_OWNER_ID } from "./FirstRunCard";
import { isFirstRunQuiet } from "./firstRunQuiet";
import { agent, snapshot } from "./human.test-fixtures";
import type { HumanSnapshot } from "./ports";

const created = "2026-10-08T10:00:00Z";
const at = (minutes: number) => Date.parse(created) + minutes * 60_000;
type First = NonNullable<HumanSnapshot["firstRun"]>;
const team = (first: First = { welcome: "in-progress", createdAt: created, pick: null }) => ({
  ...snapshot,
  agents: [{ ...agent, id: FIRST_OWNER_ID }],
  firstRun: first,
});
const done = (completedAt: string): First => ({
  welcome: "done",
  createdAt: created,
  pick: { state: "done", title: "Plan my week", result: null, completedAt },
});

describe("first-run quiet", () => {
  it("holds the update pill from team creation until the first pick's Done is let go", () => {
    expect(isFirstRunQuiet(undefined, at(0))).toBe(true);
    expect(isFirstRunQuiet(team(), at(1))).toBe(true);
    const finished = team(done("2026-10-08T10:02:00Z"));
    expect(isFirstRunQuiet(finished, at(3))).toBe(true);
    expect(isFirstRunQuiet(finished, at(3), "2026-10-08T10:02:00Z")).toBe(false);
  });
  it("counts from the team, not from when the app was opened", () => {
    // However long the app sat open before Start my team, a new team is quiet.
    expect(isFirstRunQuiet(team(), at(1))).toBe(true);
    expect(isFirstRunQuiet(team(), at(10))).toBe(false);
  });
  it("leaves teams without a first-run lead alone", () => {
    expect(isFirstRunQuiet(snapshot, at(1))).toBe(false);
  });
});
