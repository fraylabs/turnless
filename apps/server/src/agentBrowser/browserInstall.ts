// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off - bounded first-use installation.
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { downloadBrowserArchive, type BrowserArchivePin } from "./browserArchiveDownload.ts";
import { extractBrowserArchive } from "./browserArchiveExtract.ts";

export type InstallPin = BrowserArchivePin & { readonly executable: string; readonly app?: string };
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Installs an archive verified against its pin; callers share a per-version lock. */
export async function ensureBrowserInstalled(cache: string, version: string, pin: InstallPin, _platform: NodeJS.Platform = process.platform): Promise<string> {
  const root = path.resolve(cache), install = path.join(root, version), lock = `${install}.lock`;
  const executable = path.join(install, pin.executable);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const verify = async () => {
    try {
      if ((await fs.readFile(path.join(install, ".verified"), "utf8")) !== pin.sha256) return false;
      if (!(await fs.stat(executable)).isFile()) return false;
      return true;
    } catch {
      return false;
    }
  };
  if (await verify()) return executable;
  let locked = false;
  const until = Date.now() + 300_000;
  while (!locked) {
    try { await fs.mkdir(lock, { mode: 0o700 }); locked = true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new Error("browser_install_lock_failed");
      if (await verify()) return executable;
      if (Date.now() >= until) throw new Error("browser_install_lock_timeout");
      await delay(250);
    }
  }
  let stage: string | undefined;
  try {
    if (await verify()) return executable;
    // Never overwrite an existing unverified installation.
    try { await fs.lstat(install); throw new Error("browser_install_unverified"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    stage = await fs.mkdtemp(path.join(root, ".browser-stage-"));
    const archive = path.join(stage, "download.zip"), unpack = path.join(stage, "unpack");
    await downloadBrowserArchive(pin, archive);
    await fs.mkdir(unpack, { mode: 0o700 });
    await extractBrowserArchive(archive, unpack);
    if (!(await fs.stat(path.join(unpack, pin.executable))).isFile()) throw new Error("browser_executable_missing");
    await fs.writeFile(path.join(unpack, ".verified"), pin.sha256, { flag: "wx", mode: 0o600 });
    await fs.rename(unpack, install);
    return executable;
  } finally {
    if (stage) await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
    await fs.rmdir(lock).catch(() => {});
  }
}
