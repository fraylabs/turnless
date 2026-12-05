// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { TurnlessMemoryDecision, TurnlessMemorySearchResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { decisionByline, searchResultLines, visibleDecisions } from "./rulesModel";

const decision = (
  id: string,
  over: Partial<TurnlessMemoryDecision> = {},
): TurnlessMemoryDecision => ({
  id,
  text: `Made-up rule ${id}`,
  decidedBy: "Ana",
  decidedAt: "2026-11-18T10:00:00Z",
  scope: "company",
  source: null,
  ...over,
});

describe("91-K Rules the company follows", () => {
  it("keeps the 'You decided' wording of today's decisions", () => {
    expect(decisionByline(decision("a", { byHuman: true }))).toBe("You decided");
    expect(decisionByline(decision("b", { byHuman: true, viaName: "Ana" }))).toBe("Ana, for you");
    expect(decisionByline(decision("c"))).toBe("Ana decided");
  });

  it("lists the newest first, hides replaced rules until asked, and filters by text", () => {
    const all = [
      decision("old", { decidedAt: "2026-11-01T10:00:00Z", supersededBy: "new" }),
      decision("new", { decidedAt: "2026-11-10T10:00:00Z", replaces: "old" }),
      decision("mid", { decidedAt: "2026-11-05T10:00:00Z", text: "Post twice a week" }),
    ];
    expect(visibleDecisions(all, false, "").map((row) => row.id)).toEqual(["new", "mid"]);
    expect(visibleDecisions(all, true, "").map((row) => row.id)).toEqual(["new", "mid", "old"]);
    expect(visibleDecisions(all, false, "twice").map((row) => row.id)).toEqual(["mid"]);
  });
});

describe("91-L company search", () => {
  const result = (over: Partial<TurnlessMemorySearchResult>): TurnlessMemorySearchResult => ({
    kind: "task",
    id: "r-1",
    date: "2026-11-18T10:00:00Z",
    text: "Plain text of the result",
    threadId: null,
    ...over,
  });

  it("shows a result's title with its snippet under it", () => {
    expect(
      searchResultLines(result({ title: "Launch page", snippet: "…links to check…" })),
    ).toEqual({
      title: "Launch page",
      detail: "…links to check…",
    });
    expect(searchResultLines(result({}))).toEqual({
      title: "Plain text of the result",
      detail: "",
    });
    expect(searchResultLines(result({ text: "x".repeat(200) })).title).toHaveLength(118);
  });
});
