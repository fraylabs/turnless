// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { TurnlessBrowserFeed } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { Button } from "../../components/ui/button";
import { BrowserFeedProvider } from "./BrowserFeed";
import { OwnerBrowserStrip } from "./BrowserOwnerControls";

const fixture = vi.hoisted(() => ({ read: vi.fn(), run: vi.fn(), owner: {} }));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => "fixture-env" }));
vi.mock("../../state/turnlessHuman", () => ({
  turnlessHumanEnvironment: { browserTabs: {}, browserOwner: fixture.owner },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => (command === fixture.owner ? fixture.run : fixture.read),
}));
vi.mock("./CompanyScope", () => ({ useCompanyScope: () => undefined }));

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  fixture.read.mockReset();
  fixture.run.mockReset();
});

afterEach(async () => {
  if (renderer) await act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const feed = (held: boolean, handBackFailed = false) =>
  ({
    _tag: "Success",
    value: {
      available: true,
      owner: { available: true, held, handBackFailed, handoffPages: [] },
      tabs: [],
      closedToday: { tabs: 0, keysSaved: 0, passwordsShown: 0 },
    } satisfies TurnlessBrowserFeed,
  }) as const;

it("280 polls the sidebar at ten seconds outside a hold and three seconds during a hold", async () => {
  fixture.read.mockResolvedValueOnce(feed(false)).mockResolvedValueOnce(feed(true));
  fixture.read.mockResolvedValue(feed(false));
  await act(async () => {
    renderer = create(<BrowserFeedProvider>{null}</BrowserFeedProvider>);
  });

  await act(() => vi.advanceTimersByTimeAsync(9_999));
  expect(fixture.read, "the sidebar waits ten seconds when the browser is free").toHaveBeenCalledTimes(
    1,
  );
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(fixture.read).toHaveBeenCalledTimes(2);

  await act(() => vi.advanceTimersByTimeAsync(2_999));
  expect(fixture.read).toHaveBeenCalledTimes(2);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(fixture.read).toHaveBeenCalledTimes(3);

  await act(() => vi.advanceTimersByTimeAsync(9_999));
  expect(fixture.read).toHaveBeenCalledTimes(3);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(fixture.read).toHaveBeenCalledTimes(4);
});

it("280 shows failed hand-back and refreshes the strip when the owner retries", async () => {
  fixture.read.mockResolvedValueOnce(feed(true, true)).mockResolvedValue(feed(false));
  fixture.run.mockResolvedValue({ _tag: "Success", value: {} });
  await act(async () => {
    renderer = create(
      <BrowserFeedProvider>
        <OwnerBrowserStrip />
      </BrowserFeedProvider>,
    );
  });
  const status = () => renderer!.root.findAllByProps({ role: "status" });
  expect(status().map((item) => item.props.children)).toContain(
    "The browser closed, but hand-back failed. Agents are paused.",
  );
  const retry = renderer!.root.findByType(Button);
  expect(retry.props.children).toBe("Retry hand-back");
  await act(async () => retry.props.onClick());
  expect(fixture.run).toHaveBeenCalledWith({
    environmentId: "fixture-env",
    input: { action: "hand-back" },
  });
  expect(status()).toHaveLength(0);
});
