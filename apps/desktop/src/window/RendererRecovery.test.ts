// @effect-diagnostics globalDate:off -- Vitest fake timers control the synchronous renderer callback clock in these tests.
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createRendererRecovery,
  probeRendererHealth,
  startRendererHealthMonitor,
} from "./RendererRecovery.ts";
afterEach(() => vi.useRealTimers());
describe("renderer recovery", () => {
  function setup() {
    vi.useFakeTimers();
    const reload = vi.fn();
    const report = vi.fn();
    const recovery = createRendererRecovery({ now: () => Date.now(), reload, report });
    return { recovery, reload, report };
  }
  it("recovers a disappeared renderer once despite overlapping triggers", () => {
    const { recovery, reload } = setup();
    recovery.request("clean-exit");
    recovery.request("crashed");
    vi.advanceTimersByTime(500);
    expect(reload).toHaveBeenCalledTimes(1);
  });
  it("allows slow initial loading and requires two blank checks", () => {
    const { recovery, reload } = setup();
    recovery.observe(false);
    vi.advanceTimersByTime(30_000);
    recovery.observe(false);
    expect(reload).not.toHaveBeenCalled();
    recovery.observe(true);
    recovery.observe(false);
    recovery.observe(false);
    vi.advanceTimersByTime(500);
    expect(reload).toHaveBeenCalledTimes(1);
  });
  it("does not loop after three attempts even after time passes", () => {
    const { recovery, reload, report } = setup();
    for (let i = 0; i < 5; i++) {
      recovery.request("crashed");
      vi.advanceTimersByTime(90_000);
    }
    expect(reload).toHaveBeenCalledTimes(3);
    expect(report).toHaveBeenLastCalledWith("crashed", false);
  });
  it("rearms only after sustained successful probes", () => {
    const { recovery, reload } = setup();
    for (let i = 0; i < 3; i++) {
      recovery.request("crashed");
      vi.advanceTimersByTime(500);
    }
    vi.advanceTimersByTime(30_000);
    recovery.observe(true);
    vi.advanceTimersByTime(60_000);
    recovery.observe(true);
    recovery.request("oom");
    vi.advanceTimersByTime(500);
    expect(reload).toHaveBeenCalledTimes(4);
  });
  it("never recovers a deliberately closed window", () => {
    const { recovery, reload } = setup();
    recovery.request("crashed");
    recovery.stop();
    vi.advanceTimersByTime(500);
    recovery.request("clean-exit");
    expect(reload).not.toHaveBeenCalled();
  });
  it("uses process absence, strict DOM result and bounded timeout", async () => {
    vi.useFakeTimers();
    const evaluate = vi.fn(async () => true);
    expect(await probeRendererHealth({ processId: () => 0, evaluate })).toBe(false);
    expect(evaluate).not.toHaveBeenCalled();
    expect(await probeRendererHealth({ processId: () => 1, evaluate })).toBe(true);
    expect(await probeRendererHealth({ processId: () => 1, evaluate: async () => undefined })).toBe(
      false,
    );
    const hung = probeRendererHealth({ processId: () => 1, evaluate: () => new Promise(() => {}) });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await hung).toBe(false);
  });
});

it("keeps the native probe cadence, skips hidden/busy windows and stops on close", async () => {
  vi.useFakeTimers();
  let visible = false;
  let finish: (value: boolean) => void = () => {};
  const probe = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const observe = vi.fn();
  const stop = startRendererHealthMonitor({ shouldProbe: () => visible, probe, observe });
  await vi.advanceTimersByTimeAsync(15_000);
  expect(probe).not.toHaveBeenCalled();
  visible = true;
  await vi.advanceTimersByTimeAsync(14_999);
  expect(probe).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(probe).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(probe).toHaveBeenCalledTimes(1);
  finish(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(observe).toHaveBeenCalledWith(true);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(probe).toHaveBeenCalledTimes(2);
  finish(false);
  await vi.advanceTimersByTimeAsync(0);
  stop();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(probe).toHaveBeenCalledTimes(2);
});
