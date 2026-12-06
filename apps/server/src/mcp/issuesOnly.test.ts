import { describe, expect, it } from "vite-plus/test";
import guide from "../skills/guide.ts";
import { helpGroup, helpIndex, HELP_GROUP_COMMANDS } from "../skills/turnlessHelp.ts";
import { guideForIssuesOnly, ISSUES_ONLY_POINTER, issuesOnlyRefuses } from "./issuesOnly.ts";

describe("guideForIssuesOnly", () => {
  const issuesGuide = guideForIssuesOnly(guide);
  const commandsFor = (group: keyof typeof HELP_GROUP_COMMANDS) =>
    HELP_GROUP_COMMANDS[group].filter((command) => command !== "message" && !issuesOnlyRefuses(command));

  it("says work runs as issues and drops the messages, tasks and meetings help", () => {
    const index = helpIndex(issuesGuide, commandsFor);
    expect(index).toContain(ISSUES_ONLY_POINTER);
    expect(index).toContain("- work (Your record and the Board): read, heartbeat.scan");
    expect(index).not.toContain("meetings");
    const work = helpGroup(issuesGuide, "work", []);
    expect(work).toContain("A delivered turn's work finishes when the turn ends");
    expect(issuesGuide).toContain("## todo: The user's To-do");
    expect(work).not.toMatch(/task\.dispose|task\.assign|digest|`message`/);
    expect(issuesGuide).toContain("## schedules: Schedules");
    expect(issuesGuide).not.toContain("## meetings:");
  });

  it("leaves the help of a Board that uses tasks unchanged", () => {
    expect(helpIndex(guide, (group) => HELP_GROUP_COMMANDS[group])).toContain("- work (Messages, tasks and results)");
    expect(helpGroup(guide, "work", [])).toContain("End each assigned turn with `task.dispose`");
  });
});
