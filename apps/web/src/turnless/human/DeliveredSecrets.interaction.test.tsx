// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { DeliveredSecrets } from "./DeliveredSecrets";

const proof = vi.hoisted(() => {
  const secret = {
    id: "sec_184",
    label: "Fixture label",
    from: "Fixture seat",
    deliveredAt: "2026-01-01T00:00:00.000Z",
    length: 7,
    shape: ["lower"],
  };
  return {
    list: vi.fn(async () => ({ _tag: "Success", value: { secrets: [secret] } })),
    reveal: vi.fn(async ({ input }: { input: { show: (value: string) => void } }) => {
      input.show("fixture");
      return { _tag: "Success" };
    }),
    remove: vi.fn(),
    copy: vi.fn(async () => true),
  };
});

vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => "fixture-environment",
}));
vi.mock("../../state/turnlessMobile", () => ({
  showDeliveredSecret: proof.reveal,
  turnlessMobileEnvironment: { deliveredSecrets: proof.list, deleteSecret: proof.remove },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));

let renderer: ReactTestRenderer | undefined;
let events: EventTarget;
let onLock: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  events = new EventTarget();
  onLock = undefined;
  vi.stubGlobal(
    "window",
    Object.assign(events, {
      desktopBridge: {
        copyDeliveredSecret: proof.copy,
        onDeliveredSecretHide: (listener: () => void) => {
          onLock = listener;
          return () => {
            onLock = undefined;
          };
        },
      },
    }),
  );
  vi.stubGlobal("document", {
    visibilityState: "visible",
    hasFocus: () => true,
    addEventListener() {},
    removeEventListener() {},
  });
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const mount = () =>
  act(async () => {
    renderer = create(<DeliveredSecrets />);
  });
const button = (label: string) =>
  renderer!.root.findAllByType("button").find(({ props }) => props.children === label);
const shown = () => renderer!.root.findAllByProps({ "aria-label": "Secret value" }).length > 0;
const show = () => act(async () => button("Show")!.props.onClick());

it("drops the revealed value after 15 seconds, on blur, and on lock", async () => {
  await mount();
  expect(shown()).toBe(false);
  await show();
  expect(shown()).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(14_999));
  expect(shown()).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(shown()).toBe(false);
  await show();
  await act(async () => {
    events.dispatchEvent(new Event("blur"));
  });
  expect(shown()).toBe(false);
  await show();
  await act(async () => {
    onLock?.();
  });
  expect(shown()).toBe(false);
});

it("shows only masked metadata to a browser", async () => {
  vi.stubGlobal("window", events);
  Object.assign(events, { desktopBridge: undefined });
  await mount();
  expect(button("Show")).toBeUndefined();
  expect(shown()).toBe(false);
  expect(button("Delete")).toBeDefined();
});
