import { beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  badge: vi.fn(),
  dockBadge: vi.fn(),
  listeners: new Map<string, (event: unknown, value: unknown) => void>(),
  window: {} as object | null,
  appListeners: new Map<string, (...args: unknown[]) => void>(),
  windows: [] as object[],
  shown: [] as Array<{ title: string; body: string }>,
}));
vi.mock("electron", () => ({
  app: {
    setBadgeCount: mocks.badge,
    dock: { setBadge: mocks.dockBadge },
    on: (name: string, listener: (...args: unknown[]) => void) =>
      mocks.appListeners.set(name, listener),
    removeListener: (name: string) => mocks.appListeners.delete(name),
  },
  BrowserWindow: { fromWebContents: () => mocks.window, getAllWindows: () => mocks.windows },
  Notification: class {
    static isSupported = () => true;
    private readonly options: { title: string; body: string };
    constructor(options: { title: string; body: string }) {
      this.options = options;
    }
    on() {}
    show() {
      mocks.shown.push(this.options);
    }
  },
  ipcMain: {
    on: (channel: string, listener: (event: unknown, value: unknown) => void) =>
      mocks.listeners.set(channel, listener),
    removeListener: (channel: string) => mocks.listeners.delete(channel),
  },
}));

import { INBOX_COUNT_CHANNEL, INBOX_NOTIFY_CHANNEL } from "../../ipc/channels.ts";
import {
  dockBadge,
  installInboxBadge,
  parseInboxCount,
  setCoordinationIncident,
} from "./badge.ts";

const mainFrame = { url: "t3code://app/index.html" };
const event = (frame = mainFrame) => ({ sender: { mainFrame }, senderFrame: frame });

beforeEach(() => {
  mocks.badge.mockClear();
  mocks.dockBadge.mockClear();
  mocks.window = {};
});

it("renders the Inbox count, and a delivery incident as !", () => {
  expect(dockBadge(0, false)).toEqual({ count: 0, text: "" });
  expect(dockBadge(3, false)).toEqual({ count: 3, text: "3" });
  expect(dockBadge(1500, false)).toEqual({ count: 1500, text: "999+" });
  expect(dockBadge(0, true)).toEqual({ count: 1, text: "!" });
  expect(dockBadge(4, true)).toEqual({ count: 4, text: "!" });
});

it("accepts only whole, non-negative counts", () => {
  expect(parseInboxCount(2)).toBe(2);
  for (const bad of [-1, 1.5, "2", null, Number.NaN, 1e9]) expect(parseInboxCount(bad)).toBeNull();
});

it("updates the Dock from the app's main frame only, and lets an incident take priority", () => {
  const uninstall = installInboxBadge();
  const send = mocks.listeners.get(INBOX_COUNT_CHANNEL)!;
  send(event(), 2);
  expect(mocks.dockBadge).toHaveBeenLastCalledWith("2");
  send(event({ url: "https://example.com/" }), 7);
  mocks.window = null;
  send(event(), 9);
  expect(mocks.dockBadge).toHaveBeenLastCalledWith("2");
  setCoordinationIncident(true);
  expect(mocks.dockBadge).toHaveBeenLastCalledWith("!");
  setCoordinationIncident(false);
  expect(mocks.dockBadge).toHaveBeenLastCalledWith("2");
  uninstall();
  expect(mocks.listeners.has(INBOX_COUNT_CHANNEL)).toBe(false);
});

it("clears the count when the last window closes", () => {
  const uninstall = installInboxBadge();
  mocks.listeners.get(INBOX_COUNT_CHANNEL)!(event(), 4);
  expect(mocks.dockBadge).toHaveBeenLastCalledWith("4");
  let closed = () => {};
  mocks.appListeners.get("browser-window-created")!(
    {},
    { once: (_name: string, listener: () => void) => (closed = listener) },
  );
  mocks.windows = [];
  closed();
  expect(mocks.dockBadge).toHaveBeenLastCalledWith("");
  uninstall();
});

it("shows one notification per new To-do item, from the app window only", () => {
  const dispose = installInboxBadge();
  const send = mocks.listeners.get(INBOX_NOTIFY_CHANNEL)!;
  const item = { id: "item-1", title: "Lead: Approve the price", body: "Charge $12?" };
  send(event(), item);
  send(event(), item);
  send(event({ url: "https://example.com/" }), { ...item, id: "item-2" });
  send(event(), { id: "", title: "x", body: "" });
  expect(mocks.shown).toEqual([{ title: item.title, body: item.body }]);
  dispose();
});
