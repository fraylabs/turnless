import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { HumanFeedProvider, useHumanFeed } from "./HumanFeed";
import { HumanActions, browserHumanActionStore } from "./actions";
import { snapshot, target } from "./human.test-fixtures";
import { unavailableHumanPorts, type HumanPorts, type HumanSnapshot } from "./ports";
let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function Consumer() {
  const feed = useHumanFeed();
  return <button onClick={feed.refresh}>{JSON.stringify(feed.read)}</button>;
}
const contents = () => JSON.parse(renderer!.root.findByType("button").props.children);
it("discards old reads after Refresh and retains last known coverage on failure", async () => {
  const pending: Array<{
    resolve: (snapshot: HumanSnapshot) => void;
    reject: (error: Error) => void;
  }> = [];
  const read = vi.fn(
    () => new Promise<HumanSnapshot>((resolve, reject) => pending.push({ resolve, reject })),
  );
  const ports: HumanPorts = { ...unavailableHumanPorts, read };
  await act(() => {
    renderer = create(
      <HumanFeedProvider ports={ports}>
        <Consumer />
      </HumanFeedProvider>,
    );
  });
  await act(() => renderer!.root.findByType("button").props.onClick());
  await act(async () => pending[1]!.resolve({ ...snapshot, capturedAt: "2026-10-01T02:00:00Z" }));
  await act(async () => pending[0]!.resolve(snapshot));
  expect(contents().snapshot.capturedAt).toBe("2026-10-01T02:00:00Z");
  await act(() => renderer!.root.findByType("button").props.onClick());
  await act(async () => pending[2]!.reject(new Error("raw protocol failure")));
  expect(contents().status).toBe("unavailable");
  expect(contents().previous.capturedAt).toBe("2026-10-01T02:00:00Z");
  expect(contents().reason).not.toContain("protocol");
});
it("clears prior scope when ports change and aborts its late read", async () => {
  const ports: HumanPorts = { ...unavailableHumanPorts, read: async () => snapshot };
  await act(() => {
    renderer = create(
      <HumanFeedProvider ports={ports}>
        <Consumer />
      </HumanFeedProvider>,
    );
  });
  expect(contents().status).toBe("ready");
  await act(() =>
    renderer!.update(
      <HumanFeedProvider ports={unavailableHumanPorts}>
        <Consumer />
      </HumanFeedProvider>,
    ),
  );
  expect(contents().status).toBe("unavailable");
  expect(contents().previous).toBeUndefined();
});
it("reconciles persisted uncertain work after reload without an Inbox card or another send", async () => {
  const values = new Map<string, string>();
  const store = browserHumanActionStore(
    {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value);
      },
    },
    "person",
  );
  const mutate = vi.fn(async () => {
    throw new Error("Lost response");
  });
  const receipt = vi.fn(async (mutationId: string) => ({
    mutationId,
    status: "resolved" as const,
    explanation: "Finished",
  }));
  const ports = { ...unavailableHumanPorts, read: async () => snapshot, mutate, receipt };
  const initial = new HumanActions(ports, store, () => "persisted-id");
  await initial.submit({
    kind: "answer-question",
    target,
    questionId: "question",
    answer: "Short",
  });
  const restored = new HumanActions(ports, store, () => "must-not-send");
  await act(() => {
    renderer = create(
      <HumanFeedProvider ports={ports} actions={restored}>
        <Consumer />
      </HumanFeedProvider>,
    );
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(receipt).toHaveBeenCalledWith("persisted-id", expect.any(AbortSignal));
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(restored.getSavedInputs()[0]!.receipt.status).toBe("resolved");
});
