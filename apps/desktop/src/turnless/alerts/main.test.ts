// @effect-diagnostics globalDate:off - Fake-clock fixtures for the Electron callback boundary.
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => {
  const listeners = new Map<string, () => void>();
  const notificationListeners = new Map<string, () => void>();
  const window = {
    isDestroyed: () => false,
    isMinimized: () => true,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    flashFrame: vi.fn(),
  };
  const show = vi.fn();
  const close = vi.fn();
  const Notification = vi.fn(function () {
    return {
      show,
      close,
      on: (name: string, listener: () => void) => notificationListeners.set(name, listener),
    };
  });
  Object.assign(Notification, { isSupported: () => true });
  return {
    listeners,
    notificationListeners,
    window,
    show,
    close,
    Notification,
    badge: vi.fn(),
    dockBadge: vi.fn(),
    emit: vi.fn(),
    read: vi.fn(),
    open: vi.fn(),
    fileClose: vi.fn(),
  };
});
vi.mock("electron", () => ({
  app: {
    once: (name: string, listener: () => void) => mocks.listeners.set(name, listener),
    whenReady: async () => {},
    setBadgeCount: mocks.badge,
    dock: { setBadge: mocks.dockBadge },
    emit: mocks.emit,
  },
  BrowserWindow: { getAllWindows: () => [mocks.window] },
  Notification: mocks.Notification,
}));
vi.mock("node:fs/promises", () => ({
  open: mocks.open,
}));
const file = () => ({
  stat: async () => ({ isFile: () => true, size: 100 }),
  readFile: mocks.read,
  close: mocks.fileClose,
});
import { installCoordinationAlerts } from "./main.ts";
import { reportCoordinationBackend } from "./coordinationMonitor.ts";

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.listeners.clear();
  mocks.open.mockImplementation(async () => file());
  mocks.read.mockImplementation(async () =>
    JSON.stringify({ state: "idle", code: null, updatedAt: new Date().toISOString() }),
  );
});
afterEach(() => {
  mocks.listeners.get("before-quit")?.();
  vi.useRealTimers();
});

it.each(["/isolated/private-candidate", "/isolated/standalone"])(
  "alerts on %s without a mounted Work tab, activates the window and clears on recovery",
  async (root) => {
    installCoordinationAlerts(root);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.open.mock.calls[0]?.[0]).toBe(`${root}/coordination-status.json`);
    reportCoordinationBackend("unexpected-exit");
    expect(mocks.show).toHaveBeenCalledTimes(1);
    expect(mocks.badge).toHaveBeenLastCalledWith(1);
    expect(mocks.window.flashFrame).toHaveBeenLastCalledWith(true);
    mocks.notificationListeners.get("click")?.();
    expect(mocks.window.restore).toHaveBeenCalled();
    expect(mocks.window.focus).toHaveBeenCalled();
    reportCoordinationBackend("ready");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.badge).toHaveBeenLastCalledWith(0);
    expect(mocks.close).toHaveBeenCalled();
    expect(mocks.fileClose).toHaveBeenCalled();
    mocks.listeners.get("before-quit")?.();
    reportCoordinationBackend("unexpected-exit");
    expect(mocks.show).toHaveBeenCalledTimes(1);
  },
);

it("does not install after an early quit", async () => {
  installCoordinationAlerts("/isolated/standalone");
  mocks.listeners.get("before-quit")?.();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(mocks.read).not.toHaveBeenCalled();
  expect(mocks.show).not.toHaveBeenCalled();
});

it("keeps the badge and monitor when native notifications fail", async () => {
  installCoordinationAlerts("/isolated/standalone");
  await vi.advanceTimersByTimeAsync(1);
  mocks.Notification.mockImplementationOnce(function () {
    throw new Error("Notification unavailable");
  });
  expect(() => reportCoordinationBackend("unexpected-exit")).not.toThrow();
  expect(mocks.badge).toHaveBeenLastCalledWith(1);
  reportCoordinationBackend("ready");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(mocks.badge).toHaveBeenLastCalledWith(0);
});

it("passes the five-second cancellation signal to file reading and remains alert-capable if it hangs", async () => {
  let signal!: AbortSignal;
  mocks.read.mockImplementation(({ signal: input }: { signal: AbortSignal }) => {
    signal = input;
    return new Promise(() => {});
  });
  installCoordinationAlerts("/isolated/standalone");
  await vi.advanceTimersByTimeAsync(4_999);
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(55_000);
  expect(mocks.show).toHaveBeenCalledTimes(1);
  expect(mocks.open).toHaveBeenCalledTimes(1);
  expect(mocks.read).toHaveBeenCalledTimes(1);
});
