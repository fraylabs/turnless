import { describe, expect, it } from "vite-plus/test";
import {
  characterGroups,
  conversationKindLabel,
  foldedLabel,
  isAsleep,
  isListedCharacter,
  isStopped,
  listedCharacters,
  runningAgentLines,
  type CharacterListAgent,
} from "./characterList.ts";

const NOW = Date.parse("2026-11-13T12:00:00.000Z");
const HOURS_AGO = (hours: number) => new Date(NOW - hours * 60 * 60 * 1000).toISOString();

type Agent = CharacterListAgent & { readonly name: string };
const agent = (name: string, overrides: Partial<Agent> = {}): Agent => ({
  name,
  lifecycle: "active",
  execution: "idle",
  current: null,
  humanWait: null,
  problem: null,
  lastActiveAt: HOURS_AGO(1),
  openTasks: 0,
  lastTurnAt: HOURS_AGO(1),
  ...overrides,
});
const names = (list: ReadonlyArray<Agent>) => list.map((entry) => entry.name);

describe("character list", () => {
  it("is asleep with no open task and no turn in the last 24 hours", () => {
    expect(isAsleep(agent("a", { lastTurnAt: HOURS_AGO(25) }), NOW)).toBe(true);
    expect(isAsleep(agent("never ran", { lastTurnAt: null }), NOW)).toBe(true);
    expect(isAsleep(agent("recent", { lastTurnAt: HOURS_AGO(23) }), NOW)).toBe(false);
    expect(isAsleep(agent("has work", { lastTurnAt: HOURS_AGO(48), openTasks: 1 }), NOW)).toBe(
      false,
    );
    // Running, running sub-agents, stuck or waiting on you never sleeps.
    for (const overrides of [
      { execution: "running" as const },
      { runningAgents: [{ id: "r", name: "Film cutter" }] },
      { problem: { reason: "Signed out" } },
      { humanWait: { reason: "Pick a name" } },
    ])
      expect(isAsleep(agent("busy", { lastTurnAt: HOURS_AGO(48), ...overrides }), NOW)).toBe(
        false,
      );
    // Older servers without openTasks/lastTurnAt fall back to the queue and last activity.
    const older = { ...agent("older"), openTasks: undefined, lastTurnAt: undefined };
    expect(isAsleep({ ...older, lastActiveAt: HOURS_AGO(30) }, NOW)).toBe(true);
    expect(isAsleep({ ...older, lastActiveAt: HOURS_AGO(30), queuedCount: 2 }, NOW)).toBe(false);
  });

  it("is stopped when its thread can't take turns, and drops ephemeral hires", () => {
    expect(isStopped(agent("off", { lifecycle: "off" }))).toBe(true);
    expect(isStopped(agent("on"))).toBe(false);
    expect(isListedCharacter(agent("hire", { ephemeral: true }))).toBe(false);
    expect(isListedCharacter(agent("seat"))).toBe(true);
  });

  it("lists the desktop sidebar flat, in the given order, without stopped or ephemeral", () => {
    const listed = listedCharacters([
      agent("Social", { group: "Audience" }),
      agent("Idle", { group: "machinery", lastTurnAt: HOURS_AGO(72) }),
      agent("Old", { lifecycle: "off", group: "Audience" }),
      agent("One-shot", { ephemeral: true }),
      agent("Lone"),
    ]);
    expect(names(listed)).toEqual(["Social", "Idle", "Lone"]);
  });

  it("groups by roster group, alphabetical, ungrouped last, and folds asleep and stopped", () => {
    const groups = characterGroups(
      [
        agent("Film", { group: "Audience", lastTurnAt: HOURS_AGO(30) }),
        agent("Social", { group: "Audience" }),
        agent("Operator", { group: "Direction", execution: "running" }),
        agent("Lone"),
        agent("Old", { lifecycle: "off", group: "Audience" }),
        agent("One-shot", { group: "Audience", ephemeral: true }),
        agent("Stuck", { group: "machinery", lastTurnAt: HOURS_AGO(72), problem: { x: 1 } }),
        agent("Idle", { group: "machinery", lastTurnAt: HOURS_AGO(72) }),
      ],
      NOW,
    );
    expect(groups.map((group) => group.label)).toEqual([
      "Audience",
      "Direction",
      "machinery",
      "Other",
    ]);
    const [audience, direction, machinery, other] = groups;
    expect(names(audience!.awake)).toEqual(["Social"]);
    expect(names(audience!.folded)).toEqual(["Film", "Old"]);
    expect(foldedLabel(audience!)).toBe("1 asleep · 1 stopped");
    expect(names(direction!.awake)).toEqual(["Operator"]);
    expect(foldedLabel(direction!)).toBe("");
    expect(names(machinery!.awake)).toEqual(["Stuck"]);
    expect(foldedLabel(machinery!)).toBe("1 asleep");
    expect(other).toMatchObject({ group: null, folded: [] });
    expect(names(other!.awake)).toEqual(["Lone"]);
    // Nobody is lost: every listed character is either a row or behind a fold.
    expect(groups.flatMap((group) => [...group.awake, ...group.folded])).toHaveLength(7);
  });

  it("shows one running line per live sub-agent and none once it ends", () => {
    expect(
      runningAgentLines(
        agent("Video", {
          runningAgents: [
            { id: "a", name: "Film cutter" },
            { id: "b", name: " " },
          ],
        }),
      ),
    ).toEqual([
      { id: "a", text: "Film cutter running" },
      { id: "b", text: "Agent running" },
    ]);
    expect(runningAgentLines(agent("Video"))).toEqual([]);
  });
});

describe("conversationKindLabel", () => {
  it("names each of the three kinds apart", () => {
    expect(conversationKindLabel("chat")).toBe("Chat");
    expect(conversationKindLabel("agent")).toBe("Agent");
    expect(conversationKindLabel("character")).toBe("Character");
  });

  it("labels nothing when an older server sent no kind", () => {
    expect(conversationKindLabel(undefined)).toBeNull();
  });
});
