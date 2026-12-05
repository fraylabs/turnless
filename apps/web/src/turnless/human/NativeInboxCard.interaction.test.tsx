import type { ApprovalRequestId } from "@t3tools/contracts";
import type { PendingApproval, PendingUserInput } from "@t3tools/client-runtime/pending-requests";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { NativeInboxCardView } from "./NativeInboxCard";

vi.mock("../../components/ui/textarea", () => ({
  Textarea: (props: object) => <textarea {...props} />,
}));

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // T3's question panel binds number-key shortcuts and its auto-advance timer on window/document.
  vi.stubGlobal("document", { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("window", globalThis);
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const id = (value: string) => value as ApprovalRequestId;
const approval: PendingApproval = {
  requestId: id("approval-1"),
  requestKind: "command",
  createdAt: "2026-10-01T01:00:00Z",
  detail: "pnpm --filter web test",
};
const question = (questions: PendingUserInput["questions"]): PendingUserInput => ({
  requestId: id("question-1"),
  createdAt: "2026-10-01T01:00:00Z",
  dismissible: false,
  questions,
});
const choice = (questionId: string, header: string, allowCustomAnswer = false) => ({
  id: questionId,
  header,
  question: `${header}?`,
  multiSelect: false,
  allowCustomAnswer,
  options: [
    { label: "Yes", description: "Do it" },
    { label: "No", description: "Don’t" },
  ],
});

const mount = (
  props: Partial<Parameters<typeof NativeInboxCardView>[0]>,
  handlers: {
    approve?: (...args: any[]) => Promise<unknown>;
    answer?: (...args: any[]) => Promise<unknown>;
  } = {},
) =>
  act(() => {
    renderer = create(
      <NativeInboxCardView
        anchorId="card"
        title="Builder"
        projectName="Turnless"
        updatedAt="2026-10-01T01:00:00Z"
        now={Date.parse("2026-10-01T01:10:00Z")}
        loaded
        waitingOnApproval={false}
        approvals={[]}
        userInputs={[]}
        questionOpen
        onOpenQuestion={() => {}}
        chatLink={<a href="#chat">Open chat</a>}
        onRespondToApproval={handlers.approve ?? vi.fn(async () => ({ _tag: "Success" }))}
        onRespondToUserInput={handlers.answer ?? vi.fn(async () => ({ _tag: "Success" }))}
        onDismissUserInput={vi.fn(async () => ({ _tag: "Success" }))}
        {...props}
      />,
    );
  });
type Node = ReactTestRenderer["root"];
const textOf = (node: Node | string): string =>
  typeof node === "string" ? node : node.children.map((child) => textOf(child as Node)).join("");
const button = (text: string) =>
  renderer!.root.find(
    (node) =>
      node.type === "button" &&
      !node.props["data-pending-user-input-toggle"] &&
      textOf(node).trim().startsWith(text),
  );
const press = async (text: string, match: "start" | "anywhere" = "start") => {
  const target =
    match === "start"
      ? button(text)
      : renderer!.root.find((node) => node.type === "button" && textOf(node).includes(text));
  await act(async () => {
    target.props.onClick?.({ preventDefault() {}, stopPropagation() {} });
  });
  // T3's panel auto-advances 200 ms after a choice, once React has rendered it.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
};

it("sends the exact approval request and decision, like the chat composer", async () => {
  const approve = vi.fn(async () => ({ _tag: "Success" }));
  await mount({ approvals: [approval], waitingOnApproval: true }, { approve });
  await press("Approve");
  expect(approve).toHaveBeenCalledWith(approval.requestId, "accept");
});

it("answers a single-choice question in one click", async () => {
  const answer = vi.fn(async () => ({ _tag: "Success" }));
  await mount({ userInputs: [question([choice("go", "Ship it")])] }, { answer });
  await press("Yes");
  expect(answer).toHaveBeenCalledTimes(1);
  expect(answer).toHaveBeenCalledWith(id("question-1"), { go: "Yes" });
});

it("walks a multi-question prompt and sends all answers once at the end", async () => {
  const answer = vi.fn(async () => ({ _tag: "Success" }));
  await mount(
    { userInputs: [question([choice("first", "First"), choice("second", "Second")])] },
    { answer },
  );
  await press("Yes");
  expect(answer).not.toHaveBeenCalled();
  await press("No");
  expect(answer).toHaveBeenCalledWith(id("question-1"), { first: "Yes", second: "No" });
});

it("shows only a one-line Answer row until the question is opened", async () => {
  const onOpenQuestion = vi.fn();
  await mount({
    userInputs: [question([choice("go", "Ship it")])],
    questionOpen: false,
    onOpenQuestion,
  });
  expect(renderer!.root.findAll((node) => node.props.children === "Yes")).toHaveLength(0);
  await press("Answer", "anywhere");
  expect(onOpenQuestion).toHaveBeenCalled();
});

it("accepts a written answer when the question allows one", async () => {
  const answer = vi.fn(async () => ({ _tag: "Success" }));
  await mount({ userInputs: [question([choice("why", "Why", true)])] }, { answer });
  await act(() =>
    renderer!.root.findByType("textarea").props.onChange({ target: { value: "Because" } }),
  );
  await press("Send");
  expect(answer).toHaveBeenCalledWith(id("question-1"), { why: "Because" });
});

it("explains a failed send in plain words and keeps the card", async () => {
  const approve = vi.fn(async () => {
    throw new Error("socket closed");
  });
  await mount({ approvals: [approval], waitingOnApproval: true }, { approve });
  await press("Approve");
  const alert = renderer!.root.find((node) => node.props.role === "alert");
  expect(alert.props.children).toBe("Couldn’t send your decision. Try again.");
});

it("falls back to the chat when the request isn't in the loaded history", async () => {
  await mount({ waitingOnApproval: true });
  expect(
    renderer!.root.findAll(
      (node) => node.props.children === "This chat is waiting for your approval.",
    ),
  ).toHaveLength(1);
});

it("answers each request once, even if it is still listed after a fast success", async () => {
  const approve = vi.fn(async () => ({ _tag: "Success" }));
  await mount({ approvals: [approval], waitingOnApproval: true }, { approve });
  await press("Approve");
  await press("Approve");
  expect(approve).toHaveBeenCalledTimes(1);
});

it("sends one answer when Send races the option's auto-advance", async () => {
  const answer = vi.fn(async () => ({ _tag: "Success" }));
  await mount({ userInputs: [question([choice("go", "Ship it", true)])] }, { answer });
  await act(async () => {
    button("Yes").props.onClick?.({ preventDefault() {}, stopPropagation() {} });
  });
  await act(async () => {
    button("Send").props.onClick?.({ preventDefault() {}, stopPropagation() {} });
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(answer).toHaveBeenCalledTimes(1);
  expect(answer).toHaveBeenCalledWith(id("question-1"), { go: "Yes" });
});

it("lets you try again after a failed send", async () => {
  const approve = vi
    .fn<() => Promise<unknown>>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ _tag: "Success" });
  await mount({ approvals: [approval], waitingOnApproval: true }, { approve });
  await press("Approve");
  await press("Approve");
  expect(approve).toHaveBeenCalledTimes(2);
});
