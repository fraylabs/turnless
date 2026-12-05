// @effect-diagnostics nodeBuiltinImport:off - The standalone custody CLI and real ZIP fixtures use bounded macOS tools without an Effect runtime.
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export function assertCleanMacZipMembers(members: readonly string[]): void {
  if (!members.length) throw new Error("macOS release ZIP has no members");
  for (const member of members) {
    const parts = member.replaceAll("\\", "/").split("/");
    if (parts.some((part) => part === "__MACOSX" || part.startsWith("._")))
      throw new Error(`macOS release ZIP contains metadata entry: ${member}`);
  }
}

export async function assertMacReleaseZip(archive: string): Promise<void> {
  const { stdout } = await run("/usr/bin/unzip", ["-Z1", archive], {
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
    encoding: "utf8",
  });
  assertCleanMacZipMembers(stdout.split("\n").filter(Boolean));
}

async function assertCleanSource(directory: string): Promise<void> {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    assertCleanMacZipMembers([entry.name]);
    if (/[\r\n]/u.test(entry.name)) throw new Error("Ambiguous release ZIP member name");
    // Do not follow Electron framework links: ditto retains their topology.
    if (entry.isDirectory()) await assertCleanSource(path.join(directory, entry.name));
  }
}

/** Package an already signed/stapled app without Finder resource metadata.
 * Never modify the app, overwrite a prior artifact, or expose an unverified ZIP. */
export async function createMacReleaseZip(app: string, archive: string): Promise<void> {
  if (process.platform !== "darwin") throw new Error("macOS release packaging requires macOS");
  if (
    !path.isAbsolute(app) ||
    !path.isAbsolute(archive) ||
    !app.endsWith(".app") ||
    !archive.endsWith(".zip")
  )
    throw new Error("Absolute .app source and .zip output paths required");
  const stat = await fs.lstat(app);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error("Release app must be a regular directory");
  assertCleanMacZipMembers([path.basename(app)]);
  await assertCleanSource(app);
  const temporary = `${archive}.partial-${process.pid}-${randomUUID()}`;
  try {
    await run("/usr/bin/ditto", ["-c", "-k", "--norsrc", "--keepParent", app, temporary], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
      timeout: 20 * 60_000,
      maxBuffer: 1024 * 1024,
    });
    await fs.chmod(temporary, 0o600);
    await assertMacReleaseZip(temporary);
    // A hard link atomically creates the final name without replacing receipts
    // or a retained artifact if another operation already used that name.
    await fs.link(temporary, archive);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}
