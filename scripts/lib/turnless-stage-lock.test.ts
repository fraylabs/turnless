import { describe, expect, it } from "@effect/vitest";
import { turnlessStageLock } from "./turnless-stage-lock.ts";

const source = {
  lockfileVersion: "9.0",
  settings: { autoInstallPeers: true },
  importers: {
    "apps/desktop": {
      dependencies: {
        widget: { specifier: "^1.2.0", version: "1.2.3(peer@2.0.0)" },
        electron: { specifier: "41.5.0", version: "41.5.0" },
      },
    },
  },
  packages: {
    "widget@1.2.3": { resolution: { integrity: "locked-widget" } },
    "electron@41.5.0": {},
  },
  snapshots: {
    "widget@1.2.3(peer@2.0.0)": { dependencies: { peer: "2.0.0" } },
    "electron@41.5.0": {},
  },
};
const board = {
  lockfileVersion: "9.0",
  settings: {},
  importers: {},
  packages: {
    "@turnless/board-engine@file:vendor/board.tgz": {
      resolution: { integrity: "locked-board", tarball: "file:vendor/board.tgz" },
      version: "0.3.0-rc.4",
    },
  },
  snapshots: { "@turnless/board-engine@file:vendor/board.tgz": {} },
};
describe("private Turnless staging lock", () => {
  it("pins source versions and peer context rather than resolving ranges again", () => {
    const result = turnlessStageLock(
      source,
      board,
      {
        dependencies: {
          widget: "^1.2.0",
          "@turnless/board-engine": "file:turnless/vendor/board.tgz",
        },
        devDependencies: { electron: "41.5.0" },
      },
      {},
      {},
    );
    expect(result.dependencies.widget).toBe("1.2.3");
    expect(result.lock.importers["."]?.dependencies?.widget?.version).toBe("1.2.3(peer@2.0.0)");
    expect(result.lock.snapshots["widget@1.2.3(peer@2.0.0)"]).toEqual(
      source.snapshots["widget@1.2.3(peer@2.0.0)"],
    );
    expect(
      result.lock.packages["@turnless/board-engine@file:turnless/vendor/board.tgz"]?.resolution,
    ).toEqual({ integrity: "locked-board", tarball: "file:turnless/vendor/board.tgz" });
    expect(source.importers["apps/desktop"].dependencies.widget.specifier).toBe("^1.2.0");
  });
  it("refuses an unpinned dependency or missing patch instead of upgrading silently", () => {
    expect(() =>
      turnlessStageLock(
        source,
        board,
        { dependencies: { unknown: "^2" }, devDependencies: {} },
        {},
        {},
      ),
    ).toThrow("No exact source-lock dependency");
    expect(() =>
      turnlessStageLock(
        source,
        board,
        { dependencies: {}, devDependencies: {} },
        {},
        { unknown: "patch" },
      ),
    ).toThrow("Missing locked patch");
  });
  it("preserves override specifiers and locked patch hashes without re-resolution", () => {
    const result = turnlessStageLock(
      { ...source, patchedDependencies: { widget: "exact-patch-hash" } },
      board,
      {
        dependencies: { widget: "^1.2.0" },
        devDependencies: {},
      },
      { widget: "^1.2.0" },
      { widget: "patches/widget.patch" },
    );
    expect(result.dependencies.widget).toBe("^1.2.0");
    expect(result.lock.importers["."]?.dependencies?.widget).toEqual({
      specifier: "^1.2.0",
      version: "1.2.3(peer@2.0.0)",
    });
    expect(result.lock.patchedDependencies?.widget).toBe("exact-patch-hash");
  });
});
