import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";
import ChatMarkdown from "../../components/ChatMarkdown";
import { Button } from "../../components/ui/button";
import { ActionButton } from "./ActionButton";
import { HumanActions, browserHumanActionStore } from "./actions";
import { NeedsYouCard, needsYouSentence, type UserOnlyQuestion } from "./NeedsYouCard";
import { question, snapshot } from "./human.test-fixtures";
import { unavailableHumanPorts } from "./ports";
import { todoChoices } from "./snapshotAdapter";

vi.mock("../../components/ChatMarkdown", () => ({ default: () => null }));
vi.mock("../../components/ui/textarea", () => ({
  Textarea: (props: object) => <textarea {...props} />,
}));

const userOnlyAction: UserOnlyQuestion = {
  ...question,
  title: "Verify the Stripe account",
  context: "This is a longer internal explanation that stays off the simple screen.",
  todo: {
    kind: "action",
    recommendation: null,
    why: "Internal reason",
    where: "Internal location",
    userOnly: true,
    blocked: true,
    unblocks: 4,
    fromDelegates: false,
  },
  choices: [
    { label: "Done", answer: "Done: I did this.", recommended: true },
    { label: "Can’t do this", answer: "Find another way." },
  ],
};

let renderer: ReactTestRenderer | undefined;
const emptyStorage = { getItem: () => null, setItem: () => {} };
const textOf = (node: { children: ReadonlyArray<unknown> }): string =>
  node.children
    .map((child) =>
      typeof child === "string"
        ? child
        : child && typeof child === "object" && "children" in child
          ? textOf(child as { children: ReadonlyArray<unknown> })
          : "",
    )
    .join("");
afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("keeps a user-only action to one sentence and one Done button", async () => {
  expect(needsYouSentence(userOnlyAction)).toBe("Verify the Stripe account.");
  await act(() => {
    renderer = create(
      <NeedsYouCard
        item={userOnlyAction}
        current
        offeredAt={snapshot.capturedAt}
        actions={
          new HumanActions(
            unavailableHumanPorts,
            browserHumanActionStore(emptyStorage, "person"),
            () => "one",
          )
        }
        onRefresh={() => {}}
      />,
    );
  });
  expect(renderer!.root.findAllByType(Button).map(textOf)).toEqual(["Done"]);
  expect(renderer!.root.findAllByType(ActionButton)).toHaveLength(1);
  expect(textOf(renderer!.root.findByType("p"))).toBe("Verify the Stripe account.");
  expect(renderer!.root.findAllByType("p").map(textOf)).not.toContain(
    "This is a longer internal explanation that stays off the simple screen.",
  );
});

it("shows a question with no to-do as a reply, without assuming a to-do", async () => {
  expect(question.todo).toBeUndefined();
  expect(needsYouSentence(question)).toBe("Choose the report format.");
  await act(() => {
    renderer = create(
      <NeedsYouCard
        item={question}
        current
        offeredAt={snapshot.capturedAt}
        actions={
          new HumanActions(
            unavailableHumanPorts,
            browserHumanActionStore(emptyStorage, "person"),
            () => "one",
          )
        }
        onRefresh={() => {}}
      />,
    );
  });
  expect(renderer!.root.findAllByType("textarea")).toHaveLength(1);
  expect(renderer!.root.findAllByType(ActionButton)).toHaveLength(1);
  expect(renderer!.root.findAllByType("a")).toHaveLength(0);
});

it("315 walk: draws the workflow context and sends an exact choice only once", async () => {
  const choices = ["Ok", "Send back"];
  const context = "Sample draft for sample-org/sample-repo.";
  const todo = { ...userOnlyAction.todo!, kind: "decision" as const, choices };
  const item: UserOnlyQuestion = {
    ...question,
    title: "Ok this issue?",
    context,
    allowReply: false,
    todo,
    choices: todoChoices(todo),
  };
  const mutate = vi.fn(async (mutationId: string) => ({
    mutationId,
    status: "resolved" as const,
    explanation: "Saved",
  }));
  const actions = new HumanActions(
    { ...unavailableHumanPorts, mutate },
    browserHumanActionStore(emptyStorage, "person"),
    () => "one",
  );
  await act(() => {
    renderer = create(
      <NeedsYouCard
        item={item}
        current
        offeredAt={snapshot.capturedAt}
        actions={actions}
        onRefresh={() => {}}
      />,
    );
  });
  expect(renderer!.root.findAllByType(ActionButton).map((node) => node.props.label)).toEqual(
    choices,
  );
  expect(textOf(renderer!.root)).toContain(context);
  expect(renderer!.root.findAllByType("textarea")).toHaveLength(0);
  expect(textOf(renderer!.root)).toContain("Internal reason");
  const ok = renderer!.root.findAllByType(ActionButton)[0]!.findByType(Button);
  await act(async () => {
    ok.props.onClick();
    ok.props.onClick();
  });
  expect(mutate).toHaveBeenCalledExactlyOnceWith("one", {
    kind: "answer-question",
    target: item.target,
    questionId: item.questionId,
    answer: "Ok",
  });
});

it("315 walk: copies the exact line for the tech lead", async () => {
  const context = "Sample issue is ready.\nCould you say yes or no?";
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("window", {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const todo = {
    ...userOnlyAction.todo!,
    kind: "decision" as const,
    choices: ["Sent", "Send back"],
  };
  await act(() => {
    renderer = create(
      <NeedsYouCard
        item={{
          ...question,
          title: "Send this to the tech lead",
          todo,
          context,
          choices: todoChoices(todo),
          allowReply: false,
        }}
        current
        offeredAt={snapshot.capturedAt}
        actions={undefined}
        onRefresh={() => {}}
      />,
    );
  });
  const copy = renderer!.root.findAllByType(Button).find((node) => textOf(node) === "Copy");
  expect(copy).toBeDefined();
  await act(async () => copy!.props.onClick());
  expect(writeText).toHaveBeenCalledExactlyOnceWith(context);
});

const workflowTodo = { ...userOnlyAction.todo!, choices: ["Ok", "Send back"] };
it("400 shows the short preview and copies the full recorded revision", async () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("window", {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const copyText = "a".repeat(40);
  const link = { href: "https://github.com/sample/refunds/pull/7/files", label: "View changes" };
  await act(() => {
    renderer = create(
      <NeedsYouCard
        item={{
          ...question,
          title: "Refund button — Merge?",
          context: "Revision aaaaaaa",
          todo: { ...workflowTodo, step: 7 },
          approvalPreview: { copyText, link },
          choices: todoChoices(workflowTodo),
          allowReply: false,
        }}
        current
        offeredAt={snapshot.capturedAt}
        actions={
          new HumanActions(
            unavailableHumanPorts,
            browserHumanActionStore(emptyStorage, "person"),
            () => "one",
          )
        }
        onRefresh={() => {}}
      />,
    );
  });
  const card = renderer!.root;
  expect(card.findAllByType("a").map((anchor) => anchor.props.href)).toEqual([link.href]);
  expect(card.findAllByType("p")[0]!.props.className).toContain("wrap-anywhere");
  expect(card.findAllByType("p")[0]!.props.className).not.toContain("truncate");
  expect(textOf(card)).toContain("Revision aaaaaaa");
  expect(textOf(card)).not.toContain(copyText);
  const idle = card.findAllByType(ActionButton)[0]!.findByType(Button).findByType("span");
  expect(idle.props.className).not.toContain("tl-label-swap");
  const copy = card.findAllByType(Button).find((node) => textOf(node) === "Copy");
  await act(async () => copy!.props.onClick());
  expect(writeText).toHaveBeenCalledExactlyOnceWith(copyText);
});

const workflowQuestion: UserOnlyQuestion = {
  ...question,
  title: "Ok this issue?",
  todo: workflowTodo,
  choices: todoChoices(workflowTodo),
  allowReply: false,
};

async function renderWorkflowQuestion(actions: HumanActions) {
  await act(() => {
    renderer = create(
      <NeedsYouCard
        item={workflowQuestion}
        current
        offeredAt={snapshot.capturedAt}
        actions={actions}
        onRefresh={() => {}}
      />,
    );
  });
  return renderer!.root;
}

it("315 card progress: hides the other choice after a tap and restores both after refusal", async () => {
  vi.useFakeTimers();
  const receipt = vi.fn(async (mutationId: string) => ({
    mutationId,
    status: "rejected" as const,
    explanation: "The offer expired.",
  }));
  const actions = new HumanActions(
    {
      ...unavailableHumanPorts,
      mutate: async (mutationId) => ({ mutationId, status: "accepted", explanation: "Queued." }),
      receipt,
    },
    browserHumanActionStore(emptyStorage, "person"),
    () => "one",
  );
  const card = await renderWorkflowQuestion(actions);
  const labels = () => card.findAllByType(ActionButton).map((node) => node.props.label);
  expect(labels()).toEqual(["Ok", "Send back"]);

  await act(async () => card.findAllByType(ActionButton)[0]!.findByType(Button).props.onClick());
  expect(labels(), "while the answer is pending").toEqual(["Ok"]);

  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(receipt).toHaveBeenCalledExactlyOnceWith("one", expect.any(AbortSignal));
  expect(labels(), "after the receipt refuses the answer").toEqual(["Ok", "Send back"]);
});

it("315 card progress: reconciles a saved reply outside the current choices", async () => {
  vi.useFakeTimers();
  let saved: string | null = null;
  const store = browserHumanActionStore(
    {
      getItem: () => saved,
      setItem: (_, value) => {
        saved = value;
      },
    },
    "person",
  );
  const answer = "Sample typed reply";
  const input = {
    kind: "answer-question" as const,
    target: workflowQuestion.target,
    questionId: workflowQuestion.questionId,
    answer,
  };
  const oldActions = new HumanActions(
    {
      ...unavailableHumanPorts,
      mutate: async (mutationId) => ({
        mutationId,
        status: "unknown",
        explanation: "Unconfirmed.",
      }),
    },
    store,
    () => "saved-reply",
  );
  await oldActions.submit(input, snapshot.capturedAt);

  const receipt = vi.fn(async (mutationId: string) => ({
    mutationId,
    status: "resolved" as const,
    explanation: "Saved.",
  }));
  const mutate = vi.fn(unavailableHumanPorts.mutate);
  const actions = new HumanActions(
    { ...unavailableHumanPorts, receipt, mutate },
    store,
    () => "new",
  );
  const card = await renderWorkflowQuestion(actions);
  expect(card.findAllByType(ActionButton).map((node) => node.props.label)).toEqual([answer]);
  expect(card.findByType(ActionButton).props.input).toEqual(input);

  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(receipt).toHaveBeenCalledExactlyOnceWith("saved-reply", expect.any(AbortSignal));
  expect(actions.get(input)?.receipt.status).toBe("resolved");
  expect(mutate).not.toHaveBeenCalled();
});

it.each(["markdown", "response"] as const)(
  "400 shows only the rich %s preview on web",
  async (kind) => {
    const href = "https://example.test/response";
    const context = kind === "markdown" ? "Plain fallback for older clients" : href;
    const approvalPreview =
      kind === "markdown"
        ? { markdown: "## Wanted", copyText: context }
        : { copyText: context, link: { href, label: "View response" } };
    await act(() => {
      renderer = create(
        <NeedsYouCard
          item={{
            ...question,
            context,
            approvalPreview,
            todo: workflowTodo,
            choices: todoChoices(workflowTodo),
          }}
          current
          offeredAt={snapshot.capturedAt}
          actions={undefined}
          onRefresh={() => {}}
        />,
      );
    });
    const card = renderer!.root;
    if (kind === "response") {
      expect(card.findByType("a").props.href).toBe(href);
    }
    if (kind === "markdown") {
      // GitHub shows single line breaks in issues.
      expect(card.findByType(ChatMarkdown).props.lineBreaks).toBe(true);
    }
    expect(textOf(card)).not.toContain(context);
  },
);
