import { describe, expect, it } from "vite-plus/test";
import { commandHidden, HELP_GROUP_COMMANDS, HELP_GROUPS, helpGroupVisible, helpIndex } from "./turnlessHelp.ts";

const guide = "Intro\n\n## work: Work\nwork text\n## boat: Remote jobs on Boat\nboat text\n";
const all = (group: (typeof HELP_GROUPS)[number]) => HELP_GROUP_COMMANDS[group];

describe("builds without internal tools", () => {
  it("offer no ActAs, Boat or remote desktop group", () => {
    expect(HELP_GROUPS.filter((group) => !helpGroupVisible(group, false))).toEqual([
      "actas",
      "boat",
      "computer",
    ]);
    expect(HELP_GROUPS.every((group) => helpGroupVisible(group, true))).toBe(true);
  });

  it("refuse those groups' commands and keep the rest", () => {
    for (const command of ["remote.run", "review.run", "actas.connect", "computerUse.site.list"]) {
      expect(commandHidden(command, false)).toBe(true);
      expect(commandHidden(command, true)).toBe(false);
    }
    for (const command of ["message", "agent.run", "issue.read", "skills.read", "browser.open"])
      expect(commandHidden(command, false)).toBe(false);
  });

  it("leave those groups out of the help index", () => {
    const publicHelp = helpIndex(guide, all, {}, false);
    expect(publicHelp).toContain("- work (Work)");
    expect(publicHelp).not.toMatch(/- (boat|actas|computer) /);
    expect(helpIndex(guide, all, {}, true)).toContain("- boat (Remote jobs on Boat)");
  });
});
