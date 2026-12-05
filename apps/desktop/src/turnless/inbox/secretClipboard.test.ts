// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - The real stdin fixture uses temporary host files.
import * as NodeEvents from "node:events";
import type { IpcMainInvokeEvent } from "electron";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it, vi } from "vite-plus/test";

const electron = vi.hoisted(() => ({
  app: { isPackaged: false },
  BrowserWindow: { fromWebContents: vi.fn(), getAllWindows: vi.fn() },
  ipcMain: {
    handle:
      vi.fn<
        (channel: string, listener: (event: IpcMainInvokeEvent, value: unknown) => unknown) => void
      >(),
  },
  powerMonitor: { on: vi.fn<(event: string, listener: () => void) => void>() },
}));
vi.mock("electron", () => electron);

import {
  COPY_DELIVERED_SECRET_CHANNEL,
  DELIVERED_SECRET_HIDE_CHANNEL,
} from "../../ipc/channels.ts";
import { installDeliveredSecretClipboard, writeConcealedClipboard } from "./secretClipboard.ts";

it("sends the clipboard value through a framed stdin pipe and reads only the receipt", async () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "clipboard-184-"));
  try {
    const helper = NodePath.join(root, "fixture-helper");
    NodeFS.writeFileSync(
      helper,
      `#!/usr/bin/env node
const fs = require("node:fs");
const data = fs.readFileSync(0);
if (process.argv.length !== 4 || process.argv[2] !== "--copy-delivered-secret" ||
    Number(process.argv[3]) <= Date.now() ||
    data.readUInt32BE() !== data.length - 4 || data.subarray(4).toString() !== "fixture")
  process.exit(2);
process.stdout.write("1");
`,
      { mode: 0o700 },
    );
    await expect(writeConcealedClipboard(helper, "fixture")).resolves.toBe(true);
    await expect(writeConcealedClipboard(helper, "")).resolves.toBe(false);
    await expect(writeConcealedClipboard(NodePath.join(root, "missing"), "fixture")).resolves.toBe(
      false,
    );
  } finally {
    NodeFS.rmSync(root, { recursive: true });
  }
});

it("only accepts Copy from the focused desktop main frame and hides on lock and suspend", async () => {
  const power = new NodeEvents.EventEmitter();
  electron.powerMonitor.on.mockImplementation((event, listener) => {
    power.on(event, listener);
  });
  const desktopFrame = { url: "t3code://app/inbox" };
  const webContents = { mainFrame: desktopFrame, send: vi.fn() };
  const focused = vi.fn(() => true);
  const window = { isFocused: focused, isDestroyed: () => false, webContents };
  electron.BrowserWindow.fromWebContents.mockImplementation((sender) =>
    sender === webContents ? window : undefined,
  );
  electron.BrowserWindow.getAllWindows.mockReturnValue([window]);

  installDeliveredSecretClipboard("darwin");
  const [channel, handler] = electron.ipcMain.handle.mock.calls[0]!;
  expect(channel).toBe(COPY_DELIVERED_SECRET_CHANNEL);
  const copy = (sender: unknown, senderFrame: unknown) =>
    // Empty input avoids spawning a helper. It still returns a promise if IPC accepted the caller.
    handler({ sender, senderFrame } as unknown as IpcMainInvokeEvent, "");
  const copyFromDesktop = () => copy(webContents, desktopFrame);

  await expect(copyFromDesktop()).resolves.toBe(false);
  expect(copy({}, desktopFrame)).toBe(false);
  expect(copy(webContents, { url: desktopFrame.url })).toBe(false);
  desktopFrame.url = "https://browser.example.invalid/inbox";
  expect(copyFromDesktop()).toBe(false);
  desktopFrame.url = "t3code://app/inbox";
  focused.mockReturnValueOnce(false);
  expect(copyFromDesktop()).toBe(false);

  for (const [lock, unlock] of [
    ["lock-screen", "unlock-screen"],
    ["suspend", "resume"],
  ] as const) {
    webContents.send.mockClear();
    power.emit(lock);
    expect(webContents.send).toHaveBeenCalledExactlyOnceWith(DELIVERED_SECRET_HIDE_CHANNEL);
    expect(copyFromDesktop()).toBe(false);
    power.emit(unlock);
    await expect(copyFromDesktop()).resolves.toBe(false);
  }
});
