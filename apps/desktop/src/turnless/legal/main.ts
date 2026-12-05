// @effect-diagnostics nodeBuiltinImport:off - Local licence receipt and bundled notice boundary.
import { app, BrowserWindow, ipcMain } from "electron";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { TurnlessNoticeId } from "@t3tools/contracts";
import { LEGAL_QUIT_CHANNEL, LEGAL_READ_NOTICE_CHANNEL } from "../../ipc/channels.ts";

declare const __TURNLESS_BOARD__: boolean;

const notices: Record<TurnlessNoticeId, string[]> = {
  NOTICE: ["NOTICE"],
  "T3-LICENSE": ["T3-LICENSE"],
  "THIRD_PARTY_NOTICES.md": ["THIRD_PARTY_NOTICES.md"],
  "npm-inventory.json": ["turnless", "notices", "npm-inventory.json"],
  "LICENSES.chromium.html": ["turnless", "notices", "LICENSES.chromium.html"],
};

export function bundledNoticePath(appPath: string, id: unknown): string {
  if (typeof id !== "string" || !Object.hasOwn(notices, id))
    throw new Error("That licence notice is not available.");
  return join(appPath, ...notices[id as TurnlessNoticeId]);
}

export function installTurnlessLegal() {
  if (!__TURNLESS_BOARD__) return;
  const authorize = (event: Electron.IpcMainInvokeEvent) => {
    if (
      !BrowserWindow.fromWebContents(event.sender) ||
      event.senderFrame !== event.sender.mainFrame ||
      !/^t3code(?:-dev)?:\/\/app\//.test(event.senderFrame?.url ?? "")
    ) {
      throw new Error("Licence actions are available only in the Turnless app window.");
    }
  };
  ipcMain.handle(LEGAL_READ_NOTICE_CHANNEL, async (event, id: unknown) => {
    authorize(event);
    const file = bundledNoticePath(app.getAppPath(), id);
    try {
      return await readFile(file, "utf8");
    } catch {
      throw new Error(
        "This bundled licence notice could not be read. Reinstall Turnless to restore it.",
      );
    }
  });
  ipcMain.handle(LEGAL_QUIT_CHANNEL, async (event) => {
    authorize(event);
    // Reply before normal Electron shutdown closes the renderer.
    setImmediate(() => app.quit());
  });
}
