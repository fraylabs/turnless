// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { describe, expect, it } from "vite-plus/test";
import type { BoardStore } from "@turnless/board-engine";
import { maskSecrets } from "./maskSecrets.ts";
import {
  numberedChoice,
  chosenTitle,
  expandFixedAnswer,
  firstPickTitle,
  FIXED_ANSWERS,
} from "./fixedAnswers.ts";

describe("fixed one-tap answers", () => {
  const recommendation = "Publish docs/example.md and rotate the token regularly";
  it("expand from the unmasked recommendation, character for character", () => {
    expect(expandFixedAnswer(FIXED_ANSWERS.approve, recommendation)).toBe(
      `Approved as recommended: ${recommendation}`,
    );
    expect(expandFixedAnswer(FIXED_ANSWERS.startThis, recommendation)).toBe(
      `Start this: ${recommendation}`,
    );
  });
  it("restore the real recommendation when a client sent the masked text it showed", () => {
    const masked = maskSecrets(recommendation);
    expect(masked).not.toBe(recommendation);
    expect(expandFixedAnswer(`Approved as recommended: ${masked}`, recommendation)).toBe(
      `Approved as recommended: ${recommendation}`,
    );
    expect(expandFixedAnswer(`Start this: ${masked}`, recommendation)).toBe(
      `Start this: ${recommendation}`,
    );
    expect(expandFixedAnswer("Approved as recommended: something else", recommendation)).toBe(
      "Approved as recommended: something else",
    );
  });
  it("leave free text and recommendation-less questions alone", () => {
    expect(expandFixedAnswer("Use the blue one", recommendation)).toBe("Use the blue one");
    expect(expandFixedAnswer(FIXED_ANSWERS.approve, null)).toBe(FIXED_ANSWERS.approve);
  });
  it("title the welcome's first pick with the work chosen", () => {
    expect(chosenTitle("Start this: Write a project brief")).toBe("Write a project brief");
    expect(chosenTitle("2. Tidy the README\nand the licence")).toBe("Tidy the README");
    expect(chosenTitle(FIXED_ANSWERS.startThis)).toBeNull();
    expect(chosenTitle(null)).toBeNull();
    expect(chosenTitle("Start this: Create README.md with a short guide.")).toBe(
      "Create README.md with a short guide",
    );
    expect(chosenTitle("x".repeat(100))).toHaveLength(80);
  });
  it("reads the first pick's title from its last answer on the Board", () => {
    const store = (payload: string | null) =>
      ({
        db: { prepare: () => ({ get: () => (payload === null ? undefined : { payload }) }) },
      }) as unknown as BoardStore;
    expect(firstPickTitle(store(JSON.stringify({ answer: "Start this: Write a README" })))).toBe(
      "Write a README",
    );
    expect(firstPickTitle(store(null))).toBeNull();
  });
  it("maps a typed choice number to that line of the ask, never to the digit", () => {
    const ask =
      "1. Make a simple plan for your week\n2. Draft a friendly thank-you note\n3. Tell me what you're working on";
    expect(numberedChoice("3", ask)).toBe("Tell me what you're working on");
    expect(numberedChoice("#2", ask)).toBe("Draft a friendly thank-you note");
    expect(numberedChoice("option 1", ask)).toBe("Make a simple plan for your week");
    expect(chosenTitle("3", ask)).toBe("Tell me what you're working on");
    expect(chosenTitle("7", ask)).toBeNull();
    expect(chosenTitle("Draft a note to my landlord", ask)).toBe("Draft a note to my landlord");
  });
  it("reads the ask from the Board's task-todo history", () => {
    const rows: Record<string, string> = {
      "task-answer": JSON.stringify({ answer: "2" }),
      "task-todo": JSON.stringify({
        question: {
          text: "1. Plan my week\n2. Draft a thank-you note\n3. Tell me what you're working on",
        },
      }),
    };
    const store = {
      db: {
        prepare: (sql: string) => ({
          get: () =>
            sql.includes("turnless_tasks")
              ? { 1: 1 }
              : { payload: rows[sql.includes("task-todo") ? "task-todo" : "task-answer"] },
        }),
      },
    } as unknown as BoardStore;
    expect(firstPickTitle(store)).toBe("Draft a thank-you note");
  });
});
