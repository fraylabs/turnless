// @effect-diagnostics nodeBuiltinImport:off - Read-only Electron health boundary.
import { app, BrowserWindow, Notification } from "electron";
import { COORDINATION_STATUS_FILE } from "@t3tools/contracts";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { createCoordinationMonitor, observeCoordinationBackend } from "./coordinationMonitor.ts";
import { setCoordinationIncident } from "../inbox/badge.ts";

export function installCoordinationAlerts(root: string) {
  let closing = false;
  let stop = () => {};
  app.once("before-quit", () => {
    closing = true;
    stop();
  });
  void app.whenReady().then(() => {
    if (closing) return;
    let notification: Notification | undefined;
    const windows = () => BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed());
    const clear = () => {
      notification?.close();
      notification = undefined;
      setCoordinationIncident(false);
      for (const window of windows()) window.flashFrame(false);
    };
    const monitor = createCoordinationMonitor({
      async readStatus(signal) {
        const file = await open(
          join(root, COORDINATION_STATUS_FILE),
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.size > 64_000) throw new Error("Invalid health status");
          // The monitor aborts this signal after five seconds, including open/stat
          // time. It also bounds its own wait if a filesystem ignores cancellation.
          return JSON.parse(await file.readFile({ encoding: "utf8", signal })) as unknown;
        } finally {
          await file.close();
        }
      },
      alert(incident) {
        setCoordinationIncident(true);
        for (const window of windows()) window.flashFrame(true);
        try {
          if (!Notification.isSupported()) return;
          notification?.close();
          notification = new Notification({
            title: incident.title,
            // Do not expose task text, owners, paths or failure details on the lock screen.
            body: "Open Turnless to check task delivery. Your saved work is preserved.",
            urgency: "critical",
            timeoutType: "never",
          });
          notification.on("click", () => {
            const window = windows()[0];
            if (window) {
              if (window.isMinimized()) window.restore();
              window.show();
              window.focus();
              window.flashFrame(false);
            } else {
              app.emit("activate");
            }
          });
          // OS permission/Focus mode may suppress notifications; keep the badge visible.
          notification.on("failed", () => {});
          notification.show();
        } catch {
          // A native notification failure must not stop health monitoring or the server.
          // The badge and window attention remain active until a healthy heartbeat.
        }
      },
      clear,
    });
    const unsubscribe = observeCoordinationBackend(monitor.backend);
    stop = () => {
      unsubscribe();
      monitor.stop();
    };
  });
}
