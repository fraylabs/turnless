import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
// The real formatter that wakes agents, so a format change breaks this test, not the chat.
// @ts-expect-error -- the legacy coordination module ships without type declarations.
import { formatTaskWake } from "../../../../../turnless/modules/coordination/task-wake.mjs";
import { TurnlessMessageBody } from "./TaskMessage";
import { parseTurnlessTaskMessage } from "./TaskMessage.logic";

const wake = (reason: string, extra: object = {}) =>
  formatTaskWake({
    event: { task_id: "brief-123", version: 4, reason },
    message: {
      title: "Build the Inbox",
      body: "Make one Inbox for everything waiting on the user.",
    },
    task: { next_action: "Step 2: wire the Dock badge." },
    ...extra,
  } as never) as string;

describe("parseTurnlessTaskMessage", () => {
  it("reads an assignment's title and brief and sets the protocol aside", () => {
    const parsed = parseTurnlessTaskMessage(wake("assigned"))!;
    expect(parsed).toMatchObject({ kind: "assignment", taskId: "brief-123", version: 4 });
    expect(parsed.title).toBe("Build the Inbox");
    expect(parsed.body).toContain("Make one Inbox");
    expect(parsed.body).toContain("Step 2: wire the Dock badge.");
    expect(parsed.body).not.toMatch(/task\.dispose|expectedVersion/);
    expect(parsed.details.join("\n")).toContain("End with task.dispose(id=brief-123)");
  });
  it("sets the issues-only ending aside too", () => {
    const parsed = parseTurnlessTaskMessage(wake("assigned", { finishes: true }))!;
    expect(parsed.body).toContain("Step 2: wire the Dock badge.");
    expect(parsed.body).not.toMatch(/this work is finished/);
    expect(parsed.details.join("\n")).toContain("When your turn ends, this work is finished.");
  });
  it("keeps answers and child results visible on a resume", () => {
    const parsed = parseTurnlessTaskMessage(
      wake("answered", { answer: "Use Stripe Tax", children: [{ id: "child", result: "Done" }] }),
    )!;
    expect(parsed.kind).toBe("resume");
    expect(parsed.body).toContain("Answer: Use Stripe Tax");
    expect(parsed.body).toContain("Result from child: Done");
  });
  it("keeps the access summary visible and folds only the answer instructions", () => {
    const parsed = parseTurnlessTaskMessage(
      formatTaskWake({
        event: { task_id: "q-1", version: 2, reason: "question" },
        message: { title: "Pick a name" },
        question: { id: "q", text: "Which name should ship?" },
        task: {},
        access: {
          projectId: "p",
          actor: "a",
          technicalContact: "Infrastructure",
          resources: [{ reference: "vault:/example", operations: "read" }],
        },
      } as never) as string,
    )!;
    expect(parsed.kind).toBe("question");
    expect(parsed.body.startsWith("Which name should ship?")).toBe(true);
    // Access and scope limits stay in view; only tool instructions fold away.
    expect(parsed.body).toContain("Assigned access (existing scope):");
    expect(parsed.details.some((line) => line.startsWith("Assigned access"))).toBe(false);
    expect(parsed.details.some((line) => line.startsWith("Reply with task.answer("))).toBe(true);
  });
  it("leaves every other message alone", () => {
    expect(parseTurnlessTaskMessage("Turnless is great · v1")).toBeNull();
    expect(parseTurnlessTaskMessage("Please fix the build")).toBeNull();
  });
});

describe("TurnlessMessageBody", () => {
  const render = (text: string) =>
    renderToStaticMarkup(
      <TurnlessMessageBody text={text} renderText={(body) => <p data-body>{body}</p>} />,
    );
  it("shows a plain label, title and brief, with no protocol text in view", () => {
    const html = render(wake("assigned"));
    expect(html).toContain("New task");
    expect(html).toContain("Build the Inbox");
    expect(html).toContain("Make one Inbox");
    expect(html).toContain("Details");
    expect(html).not.toContain("expectedVersion");
  });
  it("renders ordinary messages exactly through T3's renderer", () => {
    expect(render("Please fix the build")).toBe('<p data-body="true">Please fix the build</p>');
  });
});
