// @effect-diagnostics nodeBuiltinImport:off - The standalone custody CLI and real ZIP fixtures use bounded macOS tools without an Effect runtime.
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vite-plus/test";
import {
  assertCleanMacZipMembers,
  assertMacReleaseZip,
  createMacReleaseZip,
} from "./mac-release-zip.ts";
const run = promisify(execFile);

describe("macOS release archive hygiene", () => {
  for (const member of [
    "__MACOSX/App.app/._Info.plist",
    "App.app/Contents/._Info.plist",
    "App.app/__MACOSX/x",
    "App.app\\Contents\\._main",
  ]) {
    it(`rejects ${member}`, () =>
      expect(() => assertCleanMacZipMembers([member])).toThrow(/metadata/));
  }
  it("accepts framework links and ordinary application resources", () => {
    expect(() =>
      assertCleanMacZipMembers([
        "App.app/Contents/Frameworks/Electron Framework.framework/Versions/Current",
        "App.app/Contents/Resources/app.asar",
        "App.app/Contents/Resources/my_MACOSX.txt",
      ]),
    ).not.toThrow();
  });
  it.runIf(process.platform === "darwin")(
    "packages xattrs without AppleDouble and preserves framework links and content",
    async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "turnless-zip-"));
      try {
        const app = path.join(root, "Synthetic.app");
        const versions = path.join(app, "Contents/Frameworks/Synthetic.framework/Versions");
        await fs.mkdir(path.join(versions, "A"), { recursive: true });
        await fs.writeFile(path.join(versions, "A/binary"), "synthetic executable", {
          mode: 0o755,
        });
        await fs.symlink("A", path.join(versions, "Current"));
        await run("/usr/bin/xattr", [
          "-w",
          "com.apple.FinderInfo",
          "00000000000000000000000000000000",
          app,
        ]);
        const archive = path.join(root, "release.zip");
        await createMacReleaseZip(app, archive);
        await assertMacReleaseZip(archive);
        const extracted = path.join(root, "extracted");
        await run("/usr/bin/ditto", ["-x", "-k", archive, extracted]);
        expect(
          await fs.readlink(
            path.join(
              extracted,
              "Synthetic.app/Contents/Frameworks/Synthetic.framework/Versions/Current",
            ),
          ),
        ).toBe("A");
        const binary = path.join(
          extracted,
          "Synthetic.app/Contents/Frameworks/Synthetic.framework/Versions/A/binary",
        );
        expect(await fs.readFile(binary, "utf8")).toBe("synthetic executable");
        expect((await fs.stat(binary)).mode & 0o111).not.toBe(0);
        await expect(createMacReleaseZip(app, archive)).rejects.toThrow();
        expect(await fs.readdir(root)).not.toEqual(
          expect.arrayContaining([expect.stringContaining(".partial-")]),
        );
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );
  it.runIf(process.platform === "darwin")(
    "rejects dirty sources and dirty existing ZIPs",
    async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "turnless-dirty-zip-"));
      try {
        const app = path.join(root, "Synthetic.app");
        await fs.mkdir(app);
        await fs.writeFile(path.join(app, "._Info.plist"), "synthetic metadata");
        const cleanOutput = path.join(root, "release.zip");
        await expect(createMacReleaseZip(app, cleanOutput)).rejects.toThrow(/metadata/);
        await expect(fs.stat(cleanOutput)).rejects.toThrow();
        const dirty = path.join(root, "dirty.zip");
        await run("/usr/bin/zip", ["-q", "-r", dirty, "Synthetic.app"], { cwd: root });
        await expect(assertMacReleaseZip(dirty)).rejects.toThrow(/metadata/);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );
});
