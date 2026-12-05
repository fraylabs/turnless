// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off - Electron main and its native helper.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { app, BrowserWindow, ipcMain, powerMonitor } from "electron";

import {
  COPY_DELIVERED_SECRET_CHANNEL,
  DELIVERED_SECRET_HIDE_CHANNEL,
} from "../../ipc/channels.ts";

export function writeConcealedClipboard(helper: string, value: string): Promise<boolean> {
  const size = Buffer.byteLength(value);
  if (size === 0 || size > 4 * 64 * 1024) return Promise.resolve(false);
  const frame = Buffer.alloc(4 + size);
  frame.writeUInt32BE(size);
  frame.write(value, 4);
  return new Promise((resolve) => {
    const timeoutMs = 4_000;
    const child = NodeChildProcess.spawn(
      helper,
      ["--copy-delivered-secret", String(Date.now() + timeoutMs)],
      {
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    const timer = setTimeout(() => {
      child.stdin.destroy();
      finish(false);
    }, timeoutMs);
    const finish = (copied: boolean) => {
      clearTimeout(timer);
      frame.fill(0);
      resolve(copied);
    };
    child.once("error", () => finish(false));
    child.once("exit", () => finish(false));
    child.stdout.once("data", (chunk: Buffer) => finish(chunk.length === 1 && chunk[0] === 49));
    child.stdin.on("error", () => finish(false));
    child.stdin.end(frame, () => frame.fill(0));
  });
}

export function installDeliveredSecretClipboard(platform: NodeJS.Platform) {
  const helper = app.isPackaged
    ? NodePath.join(process.resourcesPath, "chrome-private-input", "turnless-chrome-private-input")
    : NodePath.resolve(
        process.cwd(),
        "prod-resources",
        "chrome-private-input",
        "turnless-chrome-private-input",
      );
  let locked = false;
  const hide = () => {
    locked = true;
    for (const window of BrowserWindow.getAllWindows())
      if (!window.isDestroyed()) window.webContents.send(DELIVERED_SECRET_HIDE_CHANNEL);
  };
  powerMonitor.on("lock-screen", hide);
  powerMonitor.on("suspend", hide);
  powerMonitor.on("unlock-screen", () => {
    locked = false;
  });
  // The session's unlock event may not be emitted on platforms without lock
  // notifications. A fresh renderer focus is still required by the handler.
  powerMonitor.on("resume", () => {
    locked = false;
  });
  ipcMain.handle(COPY_DELIVERED_SECRET_CHANNEL, (event, value: unknown) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (
      platform !== "darwin" ||
      locked ||
      !window?.isFocused() ||
      event.senderFrame !== event.sender.mainFrame ||
      !/^t3code(?:-dev)?:\/\/app\//.test(event.senderFrame?.url ?? "") ||
      typeof value !== "string"
    )
      return false;
    return writeConcealedClipboard(helper, value);
  });
}
