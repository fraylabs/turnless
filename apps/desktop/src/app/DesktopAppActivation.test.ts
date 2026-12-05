// @effect-diagnostics nodeBuiltinImport:off -- This adapter test binds a real local socket or Windows named pipe and verifies its cleanup.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ProjectId,
  ThreadId,
  type DesktopAppActivationRequest,
  type DesktopAppActivationResponse,
} from "@t3tools/contracts";
import { resolveDesktopAppControlAddress } from "@t3tools/shared/desktopAppControl";
import { HostProcessPlatform, HostProcessUserId } from "@t3tools/shared/hostProcess";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect } from "vite-plus/test";

import { startDesktopAppControlServer } from "./DesktopAppActivation.ts";
import { withHostResourceTransaction } from "@t3tools/shared/hostResourceOwnership";

const openServers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((server) => server.close()));
});

function makeTarget(stateDir: string, platform: NodeJS.Platform, userId: number | undefined) {
  return resolveDesktopAppControlAddress({
    stateDir,
    platform,
    tempDir: NodeOS.tmpdir(),
    userId,
    joinPath: NodePath.join,
  });
}

function request(requestId: string, platform: NodeJS.Platform): DesktopAppActivationRequest {
  return {
    version: 1,
    requestId,
    type: "open-workspace",
    workspaceRoot: NodePath.join(NodeOS.tmpdir(), "project"),
    platform: platform === "win32" ? "win32" : platform === "darwin" ? "darwin" : "linux",
  };
}

function exchange(address: string, payload: DesktopAppActivationRequest) {
  return new Promise<DesktopAppActivationResponse>((resolve, reject) => {
    const socket = NodeNet.createConnection(address);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.once("error", reject);
    socket.once("connect", () => socket.write(`${JSON.stringify(payload)}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      socket.destroy();
      resolve(JSON.parse(buffer.slice(0, newline)) as DesktopAppActivationResponse);
    });
  });
}

describe("desktop app control server", () => {
  it.effect("refuses a second live owner without unlinking the first socket", () =>
    Effect.promise(async () => {
      if (process.platform === "win32") return;
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "control-owner-"));
      const target = { directory: root, address: NodePath.join(root, "control.sock") };
      const owner = { bundleId: "test.desktop", dataRoot: root, generation: "one" };
      const input = {
        ...target,
        owner,
        ownershipDirectory: NodePath.join(root, "claims"),
        userId: process.getuid?.(),
        handle: async (r: DesktopAppActivationRequest) => ({
          version: 1 as const,
          requestId: r.requestId,
          ok: false as const,
          code: "invalid-request" as const,
          message: "owner-one",
        }),
        cancel: () => {},
      };
      const first = await startDesktopAppControlServer(input);
      openServers.push(first);
      try {
        await expect(
          startDesktopAppControlServer({ ...input, owner: { ...owner, generation: "two" } }),
        ).rejects.toThrow("live runtime");
        expect(
          await exchange(target.address, request("still-owned", process.platform)),
        ).toMatchObject({ message: "owner-one" });
      } finally {
        await first.close();
        openServers.splice(openServers.indexOf(first), 1);
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    }),
  );
  it.effect("late close removes only its private listener and preserves a transferred socket", () =>
    Effect.promise(async () => {
      if (process.platform === "win32") return;
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "control-transfer-"));
      const address = NodePath.join(root, "control.sock"),
        directory = NodePath.join(root, "claims");
      const owner = { bundleId: "test.desktop", dataRoot: root, generation: "one" };
      const first = await startDesktopAppControlServer({
        address,
        directory: root,
        owner,
        ownershipDirectory: directory,
        userId: process.getuid?.(),
        handle: async (r) => ({
          version: 1,
          requestId: r.requestId,
          ok: false,
          code: "invalid-request",
          message: "one",
        }),
        cancel: () => {},
      });
      openServers.push(first);
      const nextPath = NodePath.join(root, "next.sock");
      const next = NodeNet.createServer((socket) => {
        socket.on("data", (chunk) => {
          const r = JSON.parse(chunk.toString());
          socket.end(
            JSON.stringify({
              version: 1,
              requestId: r.requestId,
              ok: false,
              code: "invalid-request",
              message: "two",
            }) + "\n",
          );
        });
      });
      await new Promise<void>((resolve, reject) => {
        next.once("error", reject);
        next.listen(nextPath, resolve);
      });
      try {
        // Simulate an explicit current-owner publication handoff under the same
        // resource lock, leaving the former listener's delayed finalizer pending.
        await withHostResourceTransaction(
          { directory, resource: "control-socket", key: `socket:${address}` },
          async (tx) => {
            await NodeFSP.unlink(address);
            await NodeFSP.symlink(nextPath, address);
            const stat = await NodeFSP.lstat(address);
            tx.write({
              ...tx.current!,
              owner: { ...owner, generation: "two" },
              fingerprint: JSON.stringify([stat.dev, stat.ino, nextPath]),
            });
          },
        );
        await expect(first.close()).rejects.toThrow("stale-generation");
        expect(await exchange(address, request("new-owner", process.platform))).toMatchObject({
          message: "two",
        });
      } finally {
        openServers.splice(openServers.indexOf(first), 1);
        await new Promise<void>((resolve) => next.close(() => resolve()));
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    }),
  );
  it.effect("roundtrips a request and removes its socket on shutdown", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcessPlatform;
      const userId = yield* HostProcessUserId;
      yield* Effect.promise(async () => {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-app-control-test-"));
        const target = makeTarget(NodePath.join(root, "userdata"), platform, userId);
        const received: DesktopAppActivationRequest[] = [];
        const server = await startDesktopAppControlServer({
          ...target,
          owner: { bundleId: "test.desktop", dataRoot: root, generation: "test-generation" },
          ownershipDirectory: NodePath.join(root, "claims"),
          userId,
          handle: async (input) => {
            received.push(input);
            return {
              version: 1,
              requestId: input.requestId,
              ok: true,
              projectId: ProjectId.make("project-1"),
              threadId: ThreadId.make("thread-1"),
            };
          },
          cancel: () => undefined,
        });
        openServers.push(server);

        const response = await exchange(target.address, request("request-1", platform));

        expect(received).toHaveLength(1);
        expect(response).toMatchObject({ ok: true, requestId: "request-1" });
        await server.close();
        openServers.splice(openServers.indexOf(server), 1);
        if (target.directory !== null) {
          await expect(NodeFSP.stat(target.address)).rejects.toMatchObject({ code: "ENOENT" });
        }
        await NodeFSP.rm(root, { recursive: true, force: true });
      });
    }),
  );

  it.effect("cancels a queued request when the client disconnects", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcessPlatform;
      const userId = yield* HostProcessUserId;
      yield* Effect.promise(async () => {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-app-cancel-test-"));
        const target = makeTarget(NodePath.join(root, "userdata"), platform, userId);
        let resolveCanceled: (requestId: string) => void = () => undefined;
        const canceled = new Promise<string>((resolve) => {
          resolveCanceled = resolve;
        });
        const server = await startDesktopAppControlServer({
          ...target,
          owner: { bundleId: "test.desktop", dataRoot: root, generation: "test-generation" },
          ownershipDirectory: NodePath.join(root, "claims"),
          userId,
          handle: () => new Promise(() => undefined),
          cancel: resolveCanceled,
        });
        openServers.push(server);
        const socket = NodeNet.createConnection(target.address);
        await new Promise<void>((resolve, reject) => {
          socket.once("error", reject);
          socket.once("connect", () => {
            socket.write(`${JSON.stringify(request("request-canceled", platform))}\n`, () => {
              socket.destroy();
              resolve();
            });
          });
        });

        await expect(canceled).resolves.toBe("request-canceled");
        await server.close();
        openServers.splice(openServers.indexOf(server), 1);
        await NodeFSP.rm(root, { recursive: true, force: true });
      });
    }),
  );
});
