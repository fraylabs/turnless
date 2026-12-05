// @effect-diagnostics nodeBuiltinImport:off - exercises private temporary files.
import { it, expect, vi } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";
import { downloadBrowserArchive } from "./browserArchiveDownload.ts";

it("checks archive size and digest without replacing an existing file", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "browser-download-test-"));
  const body = "synthetic archive";
  const pin = { url: "https://fixture.invalid/archive", size: body.length, sha256: crypto.createHash("sha256").update(body).digest("hex") };
  const destination = path.join(dir, "archive.zip");
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
  try {
    await expect(downloadBrowserArchive({ ...pin, size: 1 }, destination)).rejects.toThrow("browser_download_size_mismatch");
    expect(fs.existsSync(destination)).toBe(false);
    await expect(downloadBrowserArchive({ ...pin, sha256: "0".repeat(64) }, destination)).rejects.toThrow("browser_download_checksum_mismatch");
    expect(fs.existsSync(destination)).toBe(false);
    await downloadBrowserArchive(pin, destination);
    expect(await fs.promises.readFile(destination, "utf8")).toBe(body);
    await expect(downloadBrowserArchive(pin, destination)).rejects.toThrow("browser_download_failed");
    expect(await fs.promises.readFile(destination, "utf8")).toBe(body);
  } finally {
    vi.unstubAllGlobals();
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});
