// @effect-diagnostics nodeBuiltinImport:off - temporary synthetic ZIP fixtures.
import { it, expect, vi } from "vite-plus/test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { ensureBrowserInstalled } from "./browserInstall.ts";

it("downloads and atomically installs only once for concurrent first starts", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "browser-install-test-"));
  try {
    const archive = path.join(dir, "sample.zip");
    execFileSync("python3", ["-c", "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],'w'); z.writestr('chrome-linux64/chrome','synthetic'); z.close()", archive]);
    const bytes = await fs.readFile(archive);
    const pin = { url: "https://fixture.invalid/archive", size: bytes.length,
      sha256: crypto.createHash("sha256").update(bytes).digest("hex"), executable: "chrome-linux64/chrome" };
    const download = vi.fn(async () => new Response(bytes)); vi.stubGlobal("fetch", download);
    const cache = path.join(dir, "cache");
    const files = await Promise.all(Array.from({ length: 5 }, () => ensureBrowserInstalled(cache, "v1", pin, "linux")));
    expect(new Set(files).size).toBe(1);
    expect(await fs.readFile(files[0]!, "utf8")).toBe("synthetic");
    expect(download).toHaveBeenCalledTimes(1);
  } finally { vi.unstubAllGlobals(); await fs.rm(dir, { recursive: true, force: true }); }
});

it("rejects an archive member that escapes the staging directory", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "browser-extract-test-"));
  try {
    const archive = path.join(dir, "unsafe.zip");
    execFileSync("python3", ["-c", "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],'w'); z.writestr('../escape','synthetic'); z.close()", archive]);
    const bytes = await fs.readFile(archive);
    const pin = { url: "https://fixture.invalid/archive", size: bytes.length,
      sha256: crypto.createHash("sha256").update(bytes).digest("hex"), executable: "chrome-linux64/chrome" };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(bytes)));
    await expect(ensureBrowserInstalled(path.join(dir, "cache"), "v1", pin, "linux")).rejects.toThrow("browser_extract_failed");
    await expect(fs.access(path.join(dir, "escape"))).rejects.toThrow();
    await expect(fs.access(path.join(dir, "cache", "v1"))).rejects.toThrow();
  } finally { vi.unstubAllGlobals(); await fs.rm(dir, { recursive: true, force: true }); }
});

it("refuses an archive symlink pointing outside the installation", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "browser-link-test-"));
  try {
    const archive = path.join(dir, "link.zip");
    execFileSync("python3", ["-c", "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],'w'); i=zipfile.ZipInfo('chrome-linux64/link'); i.create_system=3; i.external_attr=(0o120777 << 16); z.writestr(i,'/etc/passwd'); z.close()", archive]);
    const bytes = await fs.readFile(archive);
    const pin = { url: "https://fixture.invalid/archive", size: bytes.length,
      sha256: crypto.createHash("sha256").update(bytes).digest("hex"), executable: "chrome-linux64/chrome" };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(bytes)));
    await expect(ensureBrowserInstalled(path.join(dir, "cache"), "v1", pin, "linux")).rejects.toThrow("browser_extract_failed");
    await expect(fs.access(path.join(dir, "cache", "v1"))).rejects.toThrow();
  } finally { vi.unstubAllGlobals(); await fs.rm(dir, { recursive: true, force: true }); }
});
