// @effect-diagnostics nodeBuiltinImport:off - synthetic Mac archive fixture.
import { it, expect, vi } from "vite-plus/test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";
import { execFileSync } from "node:child_process";
const signing = vi.hoisted(() => ({ calls: 0 }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: () => { signing.calls++; throw new Error("unexpected codesign"); } };
});
import { ensureBrowserInstalled } from "./browserInstall.ts";

it("verifies the pinned Mac archive without requiring a code signature", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "browser-mac-archive-test-"));
  try {
    const archive = path.join(dir, "mac.zip");
    execFileSync("python3", ["-c", "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],'w'); z.writestr('Fake.app/Contents/MacOS/browser','synthetic'); z.close()", archive]);
    const bytes = await fs.readFile(archive);
    const pin = { url: "https://fixture.invalid/archive", size: bytes.length,
      sha256: crypto.createHash("sha256").update(bytes).digest("hex"), app: "Fake.app", executable: "Fake.app/Contents/MacOS/browser" };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(bytes)));
    const cache = path.join(dir, "cache"); signing.calls = 0;
    await expect(ensureBrowserInstalled(cache, "v1", { ...pin, sha256: "0".repeat(64) }, "darwin")).rejects.toThrow("browser_download_checksum_mismatch");
    await expect(fs.access(path.join(cache, "v1"))).rejects.toThrow();
    const executable = await ensureBrowserInstalled(cache, "v1", pin, "darwin");
    expect(await fs.readFile(executable, "utf8")).toBe("synthetic");
    expect(signing.calls).toBe(0);
  } finally { vi.unstubAllGlobals(); await fs.rm(dir, { recursive: true, force: true }); }
});
