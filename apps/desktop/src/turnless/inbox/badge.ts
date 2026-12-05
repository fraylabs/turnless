import { app, BrowserWindow, ipcMain, Notification } from "electron";
import { INBOX_COUNT_CHANNEL, INBOX_NOTIFY_CHANNEL } from "../../ipc/channels.ts";

let inboxCount = 0;
let incident = false;

/**
 * One Dock badge for two signals. A delivery incident keeps its "!" so it can't be
 * mistaken for a routine count; otherwise the badge is the Inbox count or empty.
 */
export function dockBadge(count: number, hasIncident: boolean): { count: number; text: string } {
  if (hasIncident) return { count: Math.max(1, count), text: "!" };
  return count > 0 ? { count, text: count > 999 ? "999+" : String(count) } : { count: 0, text: "" };
}

function apply() {
  const badge = dockBadge(inboxCount, incident);
  app.setBadgeCount(badge.count);
  app.dock?.setBadge(badge.text);
}

export function setCoordinationIncident(active: boolean) {
  incident = active;
  apply();
}

export function parseInboxCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 100_000
    ? value
    : null;
}

export function parseInboxNotice(
  value: unknown,
): { id: string; title: string; body: string } | null {
  if (typeof value !== "object" || value === null) return null;
  const { id, title, body } = value as Record<string, unknown>;
  return typeof id === "string" &&
    id.length > 0 &&
    id.length <= 2000 &&
    typeof title === "string" &&
    title.trim() &&
    typeof body === "string"
    ? { id, title: title.slice(0, 120), body: body.slice(0, 240) }
    : null;
}

const fromAppWindow = (event: Electron.IpcMainEvent) =>
  Boolean(BrowserWindow.fromWebContents(event.sender)) &&
  event.senderFrame === event.sender.mainFrame &&
  /^t3code(?:-dev)?:\/\/app\//.test(event.senderFrame?.url ?? "");

export function installInboxBadge(): () => void {
  // One notification per item for the app's lifetime, however many windows report it.
  const notified = new Set<string>();
  const notify = (event: Electron.IpcMainEvent, value: unknown) => {
    const notice = parseInboxNotice(value);
    if (!fromAppWindow(event) || !notice || notified.has(notice.id)) return;
    notified.add(notice.id);
    try {
      if (!Notification.isSupported()) return;
      const notification = new Notification({ title: notice.title, body: notice.body });
      notification.on("click", () => {
        const window = BrowserWindow.getAllWindows().find((entry) => !entry.isDestroyed());
        if (!window) return void app.emit("activate");
        if (window.isMinimized()) window.restore();
        window.show();
        window.focus();
      });
      // Focus mode or missing permission may suppress it; the Dock badge still counts it.
      notification.on("failed", () => {});
      notification.show();
    } catch {
      // A notification failure must never affect the badge or the app.
    }
  };
  ipcMain.on(INBOX_NOTIFY_CHANNEL, notify);
  const listener = (event: Electron.IpcMainEvent, value: unknown) => {
    if (!fromAppWindow(event)) return;
    const count = parseInboxCount(value);
    if (count === null || count === inboxCount) return;
    inboxCount = count;
    apply();
  };
  ipcMain.on(INBOX_COUNT_CHANNEL, listener);
  // Each window re-sends its count when it loads; with none left, nothing vouches for it.
  const watchWindow = (_event: unknown, window: BrowserWindow) =>
    window.once("closed", () => {
      if (BrowserWindow.getAllWindows().length > 0 || inboxCount === 0) return;
      inboxCount = 0;
      apply();
    });
  app.on("browser-window-created", watchWindow);
  return () => {
    ipcMain.removeListener(INBOX_COUNT_CHANNEL, listener);
    ipcMain.removeListener(INBOX_NOTIFY_CHANNEL, notify);
    app.removeListener("browser-window-created", watchWindow);
  };
}
