// @effect-diagnostics nodeBuiltinImport:off - Mocked local file boundary.
import { beforeEach, expect, it, vi } from "vite-plus/test";
const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  write: vi.fn(),
  rename: vi.fn(),
  mkdir: vi.fn(),
  quit: vi.fn(),
  handlers: new Map<string, (...args: any[]) => any>(),
}));
vi.stubGlobal("__TURNLESS_BOARD__", true);
vi.mock("electron", () => ({
  app: { getPath: () => "/private/data", getAppPath: () => "/bundle/app.asar", quit: mocks.quit },
  BrowserWindow: { fromWebContents: (sender: unknown) => (sender ? {} : null) },
  ipcMain: {
    handle: (id: string, handler: (...args: any[]) => any) => mocks.handlers.set(id, handler),
  },
}));
vi.mock("node:fs/promises", () => ({
  readFile: mocks.read,
  writeFile: mocks.write,
  rename: mocks.rename,
  mkdir: mocks.mkdir,
}));
import { bundledNoticePath, installTurnlessLegal } from "./main.ts";
beforeEach(() => {
  vi.clearAllMocks();
  mocks.handlers.clear();
  mocks.write.mockResolvedValue(undefined);
  mocks.rename.mockResolvedValue(undefined);
  mocks.mkdir.mockResolvedValue(undefined);
});
it("serves only the four bundled notices, rejecting arbitrary files", () => {
  expect(bundledNoticePath("/bundle", "T3-LICENSE")).toBe("/bundle/T3-LICENSE");
  expect(bundledNoticePath("/bundle", "THIRD_PARTY_NOTICES.md")).toBe(
    "/bundle/THIRD_PARTY_NOTICES.md",
  );
  expect(bundledNoticePath("/bundle", "npm-inventory.json")).toBe(
    "/bundle/turnless/notices/npm-inventory.json",
  );
  expect(bundledNoticePath("/bundle", "LICENSES.chromium.html")).toBe(
    "/bundle/turnless/notices/LICENSES.chromium.html",
  );
  for (const id of ["../../auth.json", "toString", "__proto__", null])
    expect(() => bundledNoticePath("/bundle", id)).toThrow();
});
it("rejects non-app renderers", async () => {
  installTurnlessLegal();
  const mainFrame = { url: "t3code-dev://app/" };
  const event = { sender: { mainFrame }, senderFrame: mainFrame };
  await expect(
    mocks.handlers.get("turnless:legal-read-notice")!(
      { ...event, senderFrame: { url: "https://example.com" } },
      "T3-LICENSE",
    ),
  ).rejects.toThrow("app window");
});
