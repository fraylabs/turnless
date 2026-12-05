import type { InboxDeliveryStatus } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { runPrimaryHttp } from "../../lib/runtime";
import { DeliveryHealth } from "./DeliveryHealth";

vi.mock("../../lib/runtime", () => ({ runPrimaryHttp: vi.fn() }));
vi.mock("../../components/ui/button", () => ({
  Button: (props: object) => <button {...props} />,
}));
let renderer: ReactTestRenderer | undefined;
const read = vi.mocked(runPrimaryHttp);
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", {
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  });
  read.mockReset();
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const mount = async (status: InboxDeliveryStatus) => {
  read.mockResolvedValue(status as never);
  await act(async () => {
    renderer = create(<DeliveryHealth />);
  });
};
const incident = (kind: string): InboxDeliveryStatus["problems"][number] => ({
  cause: "Team lead cannot continue.",
  incident: { id: `delivery:${kind}:lead`, threadId: "lead", since: "2026-10-08T03:00:00Z" },
  instruction: "Open its chat.",
  fix: { id: "session:lead", label: "Restart session" },
});

it.each(["held", "hung", "stuck", "session", "refused", "readiness"])(
  "leaves the %s incident to the agent row and recovery card",
  async (kind) => {
    await mount({ state: "problem", heartbeat: 1, problems: [incident(kind)] });
    expect(renderer!.toJSON()).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(renderer!.toJSON()).toBeNull();
  },
);
it("keeps global startup errors and same-window retry even alongside an agent incident", async () => {
  await mount({
    state: "problem",
    heartbeat: 1,
    problems: [
      incident("readiness"),
      {
        cause: "Couldn't read the project Boards.",
        instruction: "Repair the app data folder permissions.",
        fix: { id: "reload:all", label: "Try again" },
      },
    ],
  });
  const paragraphs = renderer!.root.findAllByType("p").map((node) => node.children.join(""));
  expect(paragraphs).toEqual([
    "Couldn't read the project Boards.",
    "Repair the app data folder permissions.",
  ]);
  expect(renderer!.root.findAllByType("button")).toHaveLength(1);
  read.mockResolvedValueOnce({ fixed: true, message: "Recovered" } as never);
  read.mockResolvedValue({ state: "off", heartbeat: 2, problems: [] } as never);
  await act(async () => {
    renderer!.root.findByType("button").props.onClick();
  });
  expect(renderer!.toJSON()).toBeNull();
});
it("counts only additional service failures, not hidden agent incidents", async () => {
  await mount({
    state: "problem",
    heartbeat: 1,
    problems: [
      incident("hung"),
      { cause: "Delivery couldn't run.", fix: null },
      { cause: "Couldn't save delivery health.", fix: { id: "reload:all", label: "Try again" } },
    ],
  });
  expect(renderer!.root.findByType("p").children.join("")).toBe("Delivery couldn't run. · 1 more");
});

it("shows one saved-setup sentence and keeps Try again when the catalog is still damaged", async () => {
  const cause = "Turnless couldn't read its saved setup. Try again.";
  const status: InboxDeliveryStatus = {
    state: "problem",
    heartbeat: 1,
    problems: [{ cause, fix: { id: "reload:all", label: "Try again" } }],
  };
  await mount(status);
  read.mockResolvedValueOnce({ fixed: false, message: cause } as never);
  read.mockResolvedValue(status as never);
  await act(async () => {
    renderer!.root.findByType("button").props.onClick();
  });
  expect(renderer!.root.findAllByType("p").map((node) => node.children.join(""))).toEqual([cause]);
  expect(renderer!.root.findByType("button").children).toEqual(["Try again"]);
});

it("keeps a blocked task's title, says its saved reason plainly and leaves Retry to the person", async () => {
  // A Board task an older build blocked on a readiness code. Nothing retries it
  // until the person does, so the sentence promises no automatic resend.
  const cause =
    '"Publish the launch thread" is blocked: Turnless tool unavailable: current-session-tool-unverified';
  await mount({
    state: "problem",
    heartbeat: 1,
    problems: [{ cause, fix: { id: "retry:board:task-1", label: "Retry" } }],
  });
  const [sentence] = renderer!.root.findAllByType("p").map((node) => node.children.join(""));
  expect(sentence).toBe(
    '"Publish the launch thread" is blocked: The agent restarted while Turnless was checking it, so the work wasn\'t sent.',
  );
  expect(renderer!.root.findByType("button").children).toEqual(["Retry"]);
  expect(renderer!.root.findByType("summary").children).toEqual(["Details"]);
  expect(renderer!.root.findByType("pre").children).toEqual([cause]);
});

it("says when the quota a held turn waits for resets, in local time", async () => {
  const resetAt = "2026-10-09T15:30:00.000Z";
  const local = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(Date.parse(resetAt));
  await mount({
    state: "problem",
    heartbeat: 1,
    problems: [
      { cause: "Builder: Waiting for subscription quota", resetAt, informational: true, fix: null },
    ],
  });
  expect(renderer!.root.findAllByType("p")[0]!.children.join("")).toBe(
    `Builder: Waiting for subscription quota — resets at ${local}.`,
  );
});
