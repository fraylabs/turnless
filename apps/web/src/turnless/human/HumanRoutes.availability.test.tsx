// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { ADD_SECRET_KEEP } from "@t3tools/client-runtime/state/turnless-mobile";
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, type TurnlessServiceAvailability } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/unstable/reactivity";
import { act, type PropsWithChildren, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { HumanRouteView } from "./HumanRoutes";

const { read, add, list, reveal } = vi.hoisted(() => ({
  read: vi.fn(),
  add: vi.fn(),
  list: vi.fn(),
  reveal: vi.fn(),
}));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => "availability-test",
}));
vi.mock("../../state/turnlessMobile", () => ({
  showDeliveredSecret: reveal,
  turnlessMobileEnvironment: {
    serviceAvailability: read,
    addSecret: add,
    deliveredSecrets: list,
    deleteSecret: {},
  },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("@tanstack/react-router", () => ({ useSearch: () => ({ secret: true }) }));
vi.mock("./Work", () => ({ Work: () => null }));
vi.mock("./Outcomes", () => ({ Outcomes: () => null, needYou: () => "" }));
vi.mock("./ActivityFeed", () => ({ useActivityFeed: () => ({}) }));
vi.mock("./InboxCount", () => ({ useInboxCount: () => ({}) }));
vi.mock("./HumanFeed", () => ({
  useHumanFeed: () => ({ read: { status: "unavailable" }, connected: false }),
}));
vi.mock("./NeedsYouCard", () => ({ NeedsYouCard: () => null }));
vi.mock("./PendingTeamNudge", () => ({ PendingTeamNudge: () => null }));
vi.mock("../../components/ui/skeleton", () => ({ Skeleton: () => null }));
vi.mock("./TurnlessPage", () => ({
  TurnlessPage: ({ children, header }: PropsWithChildren<{ header: ReactNode }>) => (
    <main>
      <header>{header}</header>
      {children}
    </main>
  ),
  PageEmpty: () => null,
  PageNotice: () => null,
  StaleLine: () => null,
}));
vi.mock("../../components/ui/button", () => ({ Button: "button" }));
vi.mock("../../components/ui/input", () => ({ Input: "input" }));
vi.mock("../../components/ui/dialog", () => ({
  Dialog: ({ open, children }: PropsWithChildren<{ open: boolean }>) =>
    open ? <div role="dialog">{children}</div> : null,
  DialogHeader: "header",
  DialogPopup: "div",
  DialogTitle: "h2",
}));

const environmentId = EnvironmentId.make("availability-test");
const connected = AsyncResult.success({ vaultAvailable: true, remoteAvailable: true });
const absent = AsyncResult.success({ vaultAvailable: false, remoteAvailable: false });
const result = Atom.make<AsyncResult.AsyncResult<TurnlessServiceAvailability, Error>>(
  AsyncResult.initial(),
);
let registry: ReturnType<typeof AtomRegistry.make>;
let renderer: ReactTestRenderer;
beforeEach(() => {
  registry = AtomRegistry.make();
  read.mockReturnValue(result);
  add.mockReset();
  list.mockReset().mockResolvedValue({ _tag: "Success", value: { secrets: [] } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      location: { hash: "" },
      desktopBridge: {},
    }),
  );
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hasFocus: () => true }));
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  registry.dispose();
  vi.unstubAllGlobals();
});

async function mount(value: AsyncResult.AsyncResult<TurnlessServiceAvailability, Error>) {
  registry.set(result, value);
  await act(async () => {
    renderer = create(
      <RegistryContext.Provider value={registry}>
        <HumanRouteView view="inbox" />
      </RegistryContext.Provider>,
    );
  });
}

it("#187 Inbox header uses both account results and leaves disconnected secret controls hidden", async () => {
  await mount(absent);
  const contents = JSON.stringify(renderer.toJSON());
  expect(contents.includes("needs a connected vault account")).toBe(true);
  expect(contents.includes("needs a connected remote account")).toBe(true);
  expect(renderer.root.findAllByType("form")).toHaveLength(0);
  expect(read).toHaveBeenCalledWith({ environmentId, input: {} });
  expect(add).not.toHaveBeenCalled();
});

it("#187 a failed availability read keeps the open form, draft and retry message", async () => {
  await mount(connected);
  expect(list).toHaveBeenCalled();
  add.mockResolvedValue({ _tag: "Success", value: { reason: "Fixture write refused." } });
  const input = (label: string) =>
    renderer.root.findAllByType("input").find(({ props }) => props["aria-label"] === label);
  await act(async () => {
    input("Secret value")!.props.onChange({ target: { value: "fixture-draft" } });
    input("Note")!.props.onChange({ target: { value: "fixture-note" } });
  });
  await act(async () => renderer.root.findByType("form").props.onSubmit({ preventDefault() {} }));
  await act(async () =>
    registry.set(
      result,
      AsyncResult.failure(Cause.fail(new Error("Fixture connection interrupted")), {
        previousSuccess: Option.some(connected),
      }),
    ),
  );
  expect(input("Secret value")?.props.value === "fixture-draft").toBe(true);
  expect(input("Note")?.props.value === "fixture-note").toBe(true);
  expect(JSON.stringify(renderer.toJSON()).includes(ADD_SECRET_KEEP)).toBe(true);
  await act(async () => registry.set(result, connected));
  expect(input("Secret value")?.props.value === "fixture-draft").toBe(true);
});

it.each([
  { account: "connected", availability: connected },
  { account: "absent", availability: absent },
  { account: "still loading", availability: AsyncResult.initial() },
])(
  "#187 a delivered Inbox item opens and closes with vault status $account",
  async ({ availability }) => {
    list.mockResolvedValue({
      _tag: "Success",
      value: {
        secrets: [
          {
            id: "fixture-receipt",
            label: "Fixture delivery",
            from: "Fixture seat",
            deliveredAt: "2026-01-01T00:00:00Z",
            length: 8,
            shape: ["lower"],
          },
        ],
      },
    });
    reveal.mockImplementation(async ({ input }) => {
      input.show("fixture");
      return { _tag: "Success" };
    });
    await mount(availability);
    const button = (label: string) =>
      renderer.root.findAllByType("button").find(({ props }) => props.children === label);
    const shown = () => renderer.root.findAllByType("pre").length > 0;
    expect(button("Show"), "local delivery is available independently of the vault").toBeDefined();
    await act(async () => button("Show")!.props.onClick());
    expect(shown()).toBe(true);
    expect(renderer.root.findByType("pre").props.children === "fixture").toBe(true);
    await act(async () => button("Hide")!.props.onClick());
    expect(shown()).toBe(false);
  },
);
