import { describe, expect, it } from "vite-plus/test";
import { deliverySentence, parseTurnlessDelivery, tildeHome } from "./TaskMessage.logic";

const DELIVERY_ID = "turnless-delivery:event-1:1";

it("labels a delivery by its header, under the tool note, seat instructions and notes", () => {
  const text = [
    "Turnless note: the turnless tool has new or changed commands since your session loaded it.",
    "Turnless instructions for this seat (shown once):",
    "Your notes (what you chose to remember):\n\nsomething",
    "---",
    "Turnless assignment · turnless-first-welcome v1 · Create our welcome plan",
    "You are the user's first team owner.",
  ].join("\n\n");
  expect(parseTurnlessDelivery(DELIVERY_ID, text)).toEqual({
    kind: "assignment",
    title: "Create our welcome plan",
  });
  expect(deliverySentence({ kind: "assignment", title: null }, "Team owner")).toBe(
    "Turnless gave Team owner a task",
  );
  expect(
    parseTurnlessDelivery("turnless-delivery:messages:m1:1", "Turnless messages\n\nFrom X · hi")
      ?.kind,
  ).toBe("messages");
});

it("never hides a person's own words, whatever they start with", () => {
  for (const text of [
    "Turnless messages aren't arriving for the Writer, can you check?",
    "Turnless note: please keep the brief short",
    "Turnless assignment · t1 v1 · Something I pasted from a log",
  ])
    expect(parseTurnlessDelivery("01JBQ8ZC0Y3V2K1M4N5P6Q7R8S", text)).toBeNull();
});

it("says what the person chose when a resume carries a one-tap pick", () => {
  const text =
    "Turnless resume · turnless-first-next v2 · What should we do first?\n\nAnswer: Start this: Write a project brief.";
  const delivery = parseTurnlessDelivery(DELIVERY_ID, text)!;
  expect(delivery.chose).toBe("Write a project brief.");
  expect(deliverySentence(delivery, "Team owner")).toBe("You chose");
});

it("reads deliveries saved before Oct 3 by their task-event ID", () => {
  const text =
    "Turnless assignment · infra-installed-simple-board-review-20260918 v1 · Review the board";
  expect(
    parseTurnlessDelivery("task:infra-installed-simple-board-review-20260918:1", text),
  ).toEqual({ kind: "assignment", title: "Review the board" });
  // Task IDs with colons: scheduled runs and project boards.
  expect(
    parseTurnlessDelivery(
      "task:schedule:operator-current-work-outcome-review-20260928:3:2026-09-26T20:00:00.000Z:1",
      text,
    ),
  ).toEqual({ kind: "assignment", title: "Review the board" });
  expect(parseTurnlessDelivery("task:turnless-project-board:9f2c:4", text)?.kind).toBe(
    "assignment",
  );
  expect(parseTurnlessDelivery("task:x:latest", text)).toBeNull();
  expect(parseTurnlessDelivery("9b2d6c1e-7c1a-4b51-9f7e-1f6d8c2a7e10", text)).toBeNull();
});

it("reads the older assignment and blocking-question headers", () => {
  expect(
    parseTurnlessDelivery(
      "task:infra-review:2",
      "Turnless assignment infra-review, version 2.\n\nReview the board.",
    ),
  ).toEqual({ kind: "assignment", title: null });
  expect(
    parseTurnlessDelivery(
      "task:infra-review:3",
      "Turnless blocking question for existing task infra-review\n\nWhich region?",
    ),
  ).toEqual({ kind: "question", title: null });
});

describe("tildeHome", () => {
  it("shows home folders as ~", () => {
    expect(
      tildeHome(
        "Client: /Users/fixture/.codex/plugins/cache/x.mjs\nSkill at (/home/ana/s.md) and /Users/fixture",
      ),
    ).toBe("Client: ~/.codex/plugins/cache/x.mjs\nSkill at (~/s.md) and ~");
    expect(tildeHome("/Applications/ChatGPT.app/x and a/Users/b/c")).toBe(
      "/Applications/ChatGPT.app/x and a/Users/b/c",
    );
  });
});
