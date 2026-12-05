// @effect-diagnostics globalDate:off - Fake-clock fixtures for the Electron callback boundary.
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { createCoordinationMonitor } from "./coordinationMonitor.ts";

let monitor: ReturnType<typeof createCoordinationMonitor>;
const epoch = Date.parse("2026-09-30T00:00:00Z");
let status: unknown;
const alert = vi.fn();
const clear = vi.fn();
const healthy = () => ({
  state: "idle",
  code: null,
  reason: null,
  updatedAt: new Date().toISOString(),
});
const start = (readStatus = async () => status) => {
  monitor = createCoordinationMonitor({ readStatus, alert, clear });
};
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(epoch);
  vi.clearAllMocks();
  status = healthy();
});
afterEach(() => {
  monitor?.stop();
  vi.useRealTimers();
});

it("keeps fresh idle silent and reports a late stall once without any renderer", async () => {
  start(async () =>
    status === null ? { ...healthy(), state: "stalled", code: "delivery-attention" } : healthy(),
  );
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(alert).not.toHaveBeenCalled();
  status = null;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(alert).toHaveBeenCalledTimes(1);
  status = healthy();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(clear).toHaveBeenCalledTimes(1);
  status = null;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(alert).toHaveBeenCalledTimes(2);
});

it.each([
  null,
  { state: "idle", updatedAt: "invalid" },
  { state: "idle", updatedAt: new Date(epoch - 80_000).toISOString() },
])("gives a missing, malformed or stale heartbeat a startup grace: %j", async (value) => {
  status = value;
  start();
  await vi.advanceTimersByTimeAsync(59_999);
  expect(alert).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(30_001);
  expect(alert).toHaveBeenCalledTimes(1);
  expect(alert.mock.calls[0]?.[0].code).toBe("status-unavailable");
});

it("detects a heartbeat which stops after initially healthy startup", async () => {
  start();
  await vi.advanceTimersByTimeAsync(65_000);
  expect(alert).toHaveBeenCalledTimes(1);
  status = healthy();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(clear).toHaveBeenCalledTimes(1);
});

it("alerts immediately on server exit and does not clear on the previous run's heartbeat", async () => {
  start();
  await vi.advanceTimersByTimeAsync(5_000);
  monitor.backend("unexpected-exit");
  monitor.backend("unexpected-exit");
  expect(alert).toHaveBeenCalledTimes(1);
  monitor.backend("ready");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(clear).not.toHaveBeenCalled();
  status = healthy();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(clear).toHaveBeenCalledTimes(1);
});

it("suppresses expected maintenance stop and app quit, and resumes after maintenance", async () => {
  start();
  monitor.backend("stopping");
  monitor.backend("unexpected-exit");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(alert).not.toHaveBeenCalled();
  monitor.backend("starting");
  status = { ...healthy(), state: "stopped", code: "auth-failed" };
  await vi.advanceTimersByTimeAsync(5_000);
  expect(alert).toHaveBeenCalledTimes(1);
  monitor.stop();
  monitor.backend("unexpected-exit");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(alert).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("never overlaps reads and ignores a late result after shutdown", async () => {
  let finish!: (value: unknown) => void;
  const read = vi.fn(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  start(read);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(read).toHaveBeenCalledTimes(1);
  monitor.stop();
  finish({ ...healthy(), state: "stalled", code: "late" });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(alert).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("ignores a read begun before maintenance, including after a new start", async () => {
  let finish!: (value: unknown) => void;
  const read = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockImplementation(async () => healthy());
  start(read);
  monitor.backend("stopping");
  monitor.backend("starting");
  finish({ ...healthy(), state: "stalled", code: "old" });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(alert).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(3);
});

it("alerts for a read that never resolves, aborts it at five seconds, and never overlaps it", async () => {
  let signal!: AbortSignal;
  const read = vi.fn((input: AbortSignal) => {
    signal = input;
    return new Promise(() => {});
  });
  monitor = createCoordinationMonitor({ readStatus: read, alert, clear });
  await vi.advanceTimersByTimeAsync(4_999);
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(55_000);
  expect(alert).toHaveBeenCalledTimes(1);
  expect(alert.mock.calls[0]?.[0].code).toBe("status-unavailable");
  await vi.advanceTimersByTimeAsync(600_000);
  expect(read).toHaveBeenCalledTimes(1);
  expect(alert).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(1);
  monitor.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("retries after a timed-out read settles but never accepts its late healthy result", async () => {
  let finish!: (value: unknown) => void;
  const read = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockImplementation(async () => healthy());
  start(read);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(alert).toHaveBeenCalledTimes(1);
  finish(healthy());
  await Promise.resolve();
  expect(clear).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(clear).toHaveBeenCalledTimes(1);
});

it("bounds notifications while an unhealthy writer changes its status code repeatedly", async () => {
  let code = 0;
  start(async () => ({ ...healthy(), state: "stalled", code: `changed-${code++}` }));
  await vi.advanceTimersByTimeAsync(600_000);
  expect(alert).toHaveBeenCalledTimes(1);
});

it("review N1: alternating stalled and running samples do not clear or notify again", async () => {
  let running = false;
  let recovered = false;
  start(async () => ({
    ...healthy(),
    state: recovered ? "idle" : running ? "running" : "stalled",
    code: running ? null : "delivery-attention",
  }));
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 12; i++) {
    running = !running;
    await vi.advanceTimersByTimeAsync(5_000);
  }
  expect(alert).toHaveBeenCalledTimes(1);
  expect(clear).not.toHaveBeenCalled();
  recovered = true;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(clear).toHaveBeenCalledTimes(1);
  recovered = false;
  running = false;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(alert).toHaveBeenCalledTimes(2);
  monitor.stop();
});
