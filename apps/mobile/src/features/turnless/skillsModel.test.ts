// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { harnessGroups, libraryRows, roleRows } from "./skillsModel";

describe("91-M Skills on the phone", () => {
  it("shows each role with its skills and who has it", () => {
    const rows = roleRows(
      {
        roles: [
          { id: "role-1", name: "Growth", skillIds: ["a", "b"] },
          { id: "role-2", name: "Video", skillIds: ["c"] },
        ],
        threads: { "thread-ana": "role-1", "thread-plain": "role-1" },
      },
      new Map([["thread-ana", "Ana"]]),
    );
    expect(rows).toEqual([
      { id: "role-1", name: "Growth", skillCount: 2, holders: "Ana, 1 chat" },
      { id: "role-2", name: "Video", skillCount: 1, holders: "Nobody yet" },
    ]);
  });

  it("lists the instruction library", () => {
    expect(
      libraryRows({
        copies: [
          { id: "one", name: "Write posts", source: "", instructions: "x", sha256: "0".repeat(64) },
          {
            id: "two",
            name: "Cut reels",
            source: "",
            instructions: "x",
            sha256: "0".repeat(64),
            version: { skill: "cut", number: 3, commit: "a".repeat(40) },
          },
        ],
      }),
    ).toEqual([
      { id: "one", name: "Write posts", detail: "Instruction copy" },
      { id: "two", name: "Cut reels", detail: "Version 3" },
    ]);
  });

  it("lists what Codex and Claude report, once each, marked on or off there", () => {
    const skill = (name: string, enabled: boolean) => ({ name, path: `/made/up/${name}`, enabled });
    const groups = harnessGroups([
      {
        instanceId: "codex",
        displayName: "Codex",
        enabled: true,
        skills: [skill("alpha", true), skill("beta", false)],
        workspaceSnapshots: [
          { cwd: "/made/up", checkedAt: "x", slashCommands: [], skills: [skill("alpha", true)] },
        ],
      },
      { instanceId: "off", enabled: false, skills: [] },
    ] as unknown as ServerProvider[]);
    expect(groups).toEqual([
      {
        instanceId: "codex",
        title: "Codex",
        skills: [
          { key: expect.any(String), name: "alpha", state: "Enabled in harness" },
          { key: expect.any(String), name: "beta", state: "Disabled in harness" },
        ],
      },
    ]);
  });
});
