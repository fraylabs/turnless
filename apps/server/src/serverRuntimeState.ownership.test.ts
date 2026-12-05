// @effect-diagnostics nodeBuiltinImport:off -- Temporary file assertions verify the real host resource adapter on Boat.
import { describe, it, expect } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import { withHostResourceTransaction } from "@t3tools/shared/hostResourceOwnership";
import {
  persistServerRuntimeState,
  clearPersistedServerRuntimeState,
  verifyPersistedServerRuntimeOwner,
  type PersistedServerRuntimeState,
} from "./serverRuntimeState.ts";

describe("runtime-state generation ownership", () => {
  it("a late or foreign clear cannot erase the successor runtime file", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-owner-"));
    const statePath = path.join(root, "runtime.json"),
      directory = path.join(root, "ledger");
    const owner = { bundleId: "sh.turnless.desktop", dataRoot: root, generation: "old" };
    const before: PersistedServerRuntimeState = {
      version: 1,
      pid: process.pid,
      port: 3773,
      origin: "http://127.0.0.1:3773",
      startedAt: "2026-10-23T00:00:00.000Z",
      owner,
    };
    const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
      Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));
    try {
      await run(
        persistServerRuntimeState({
          path: statePath,
          state: before,
          ownershipDirectory: directory,
        }),
      );
      const next = { ...before, owner: { ...owner, generation: "next" } };
      await withHostResourceTransaction(
        { directory, resource: "runtime-state", key: `runtime:${statePath}` },
        async (tx) => {
          tx.write({ ...tx.current!, pid: 4_194_305 });
        },
      );
      await run(
        persistServerRuntimeState({ path: statePath, state: next, ownershipDirectory: directory }),
      );
      const saved = fs.readFileSync(statePath, "utf8");
      await run(clearPersistedServerRuntimeState(statePath, owner, directory));
      expect(fs.readFileSync(statePath, "utf8")).toBe(saved);
      await run(
        clearPersistedServerRuntimeState(
          statePath,
          { ...next.owner, bundleId: "sh.turnless.desktop.dev" },
          directory,
        ),
      );
      expect(fs.readFileSync(statePath, "utf8")).toBe(saved);
      await run(clearPersistedServerRuntimeState(statePath, next.owner, directory));
      expect(fs.existsSync(statePath)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it("delegates pairing only from the original claimed runtime file, never a copied profile", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-delegation-"));
    const copied = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-copied-"));
    const statePath = path.join(root, "runtime.json"),
      directory = path.join(root, "ledger");
    const owner = { bundleId: "sh.turnless.desktop", dataRoot: root, generation: "live" };
    const state: PersistedServerRuntimeState = {
      version: 1,
      pid: process.pid,
      port: 3773,
      origin: "http://127.0.0.1:3773",
      startedAt: "now",
      owner,
    };
    const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
      Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));
    try {
      await run(
        persistServerRuntimeState({ path: statePath, state, ownershipDirectory: directory }),
      );
      expect(
        await run(
          verifyPersistedServerRuntimeOwner({
            path: statePath,
            state,
            ownershipDirectory: directory,
          }),
        ),
      ).toEqual({ actor: owner, pid: process.pid });
      const copyPath = path.join(copied, "runtime.json");
      fs.copyFileSync(statePath, copyPath);
      await expect(
        run(
          verifyPersistedServerRuntimeOwner({
            path: copyPath,
            state,
            ownershipDirectory: directory,
          }),
        ),
      ).rejects.toThrow("copied-runtime-owner");
      await expect(
        run(
          verifyPersistedServerRuntimeOwner({
            path: statePath,
            state: { ...state, owner: { ...owner, generation: "fabricated" } },
            ownershipDirectory: directory,
          }),
        ),
      ).rejects.toThrow("unverified-runtime-owner");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(copied, { recursive: true, force: true });
    }
  });
  it("a connection failure gives an offline caller no erase authority", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-unmarked-"));
    const statePath = path.join(root, "runtime.json"),
      directory = path.join(root, "ledger");
    const contents =
      '{"version":1,"pid":4194305,"port":3773,"origin":"http://127.0.0.1:3773","startedAt":"old"}\n';
    fs.writeFileSync(statePath, contents);
    try {
      await Effect.runPromise(
        clearPersistedServerRuntimeState(
          statePath,
          { bundleId: "test.foreign", dataRoot: root, generation: "new" },
          directory,
        ).pipe(Effect.provide(NodeServices.layer)),
      );
      expect(fs.readFileSync(statePath, "utf8")).toBe(contents);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
