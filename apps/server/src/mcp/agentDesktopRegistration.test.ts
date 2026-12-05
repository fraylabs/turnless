// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - a fake agent-desktop CLI in a temp folder.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/unstable/ai";

import { hostTmpDir, resetDesktopRefs } from "../agentDesktop/agentDesktop.ts";
import { layerTest, ServerConfig } from "../config.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { AgentDesktopToolkit } from "./toolkits/board/agentDesktopTool.ts";

type Overrides = {
  agentDesktopDir?: string;
  stateDir?: string;
  installIdentity?: { bundleId: string; dataRoot: string };
};

const invocation: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("seat-1"),
  providerSessionId: "provider-session-1",
  providerInstanceId: ProviderInstanceId.make("claude"),
  capabilities: new Set(),
  issuedAt: 1,
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "agent-desktop-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

/** A folder holding a fake agent-desktop that answers list-apps and list-windows. */
function desktopDir() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-desktop-cli-"));
  const replies = {
    "list-apps": { ok: true, data: [{ name: "Notes", pid: 10, bundle_id: "com.apple.Notes" }] },
    "list-windows": { ok: true, data: [{ id: "w1", title: "Notes", app_name: "Notes", pid: 10 }] },
  };
  NodeFS.writeFileSync(
    NodePath.join(dir, "agent-desktop"),
    `#!${process.execPath}
const replies = ${JSON.stringify(replies)};
process.stdout.write(JSON.stringify(replies[process.argv[2]] ?? { ok: false, error: { code: "UNKNOWN_COMMAND" } }));
`,
    { mode: 0o755 },
  );
  return dir;
}

/** Runs an effect against the real registration layer for this config and platform. */
const withDesktopServer = <A, E>(
  overrides: Overrides,
  platform: NodeJS.Platform,
  effect: Effect.Effect<A, E, McpServer.McpServer>,
  registration = McpHttpServer.__testing.agentDesktopLive,
) =>
  Effect.gen(function* () {
    const base = yield* ServerConfig.pipe(
      Effect.provide(
        layerTest(
          process.cwd(),
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-desktop-listing-")),
        ).pipe(Layer.provide(NodeServices.layer)),
      ),
      Effect.orDie,
    );
    return yield* effect.pipe(
      Effect.provide(
        registration.pipe(
          Layer.provideMerge(McpServer.McpServer.layer),
          Layer.provideMerge(Layer.succeed(ServerConfig, { ...base, ...overrides })),
          Layer.provide(Layer.succeed(HostProcessPlatform, platform)),
        ),
      ),
    );
  });

/** The desktop_* tool names the real registration layer lists for this config and platform. */
const listed = (overrides: Overrides, platform: NodeJS.Platform) =>
  withDesktopServer(
    overrides,
    platform,
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      return server.tools
        .map(({ tool }) => tool.name)
        .filter((name) => name.startsWith("desktop_"))
        .toSorted();
    }),
  );

/** One desktop tool call through the registered MCP tool, as a seat on a Mac makes it. */
const call = (name: string, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.provideService(HostProcessPlatform, "darwin"),
      );
  });

it.effect(
  "lists desktop tools only on a Mac build that bundles the CLI and knows its own app",
  () =>
    Effect.gen(function* () {
      const agentDesktopDir = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "agent-desktop-cli-"),
      );
      NodeFS.writeFileSync(NodePath.join(agentDesktopDir, "agent-desktop"), "", { mode: 0o755 });
      const installIdentity = { bundleId: "com.example.brand", dataRoot: "/tmp" };
      expect(yield* listed({ agentDesktopDir, installIdentity }, "darwin")).toEqual([
        "desktop_act",
        "desktop_apps",
        "desktop_read",
      ]);
      expect(yield* listed({ agentDesktopDir }, "darwin")).toEqual([]);
      expect(yield* listed({ installIdentity }, "darwin")).toEqual([]);
      expect(yield* listed({ agentDesktopDir, installIdentity }, "linux")).toEqual([]);
    }),
);

it.effect(
  "answers through the registered tools with typed refusals, schema refusals and results",
  () =>
    Effect.gen(function* () {
      resetDesktopRefs();
      const overrides = {
        agentDesktopDir: desktopDir(),
        installIdentity: { bundleId: "com.example.brand", dataRoot: "/tmp" },
      };
      const [own, badInput, apps, excess] = yield* withDesktopServer(
        overrides,
        "darwin",
        Effect.all([
          call("desktop_read", { app: "com.example.brand" }),
          call("desktop_read", { app: 5 }),
          call("desktop_apps", {}),
          call("desktop_apps", { extra: 1 }).pipe(Effect.result),
        ]),
      );
      expect(own.isError).toBe(true);
      expect(own.structuredContent).toEqual({
        error: "agent_desktop_failed",
        code: "app_not_allowed",
        detail: "Desktop tools never use com.example.brand.",
      });
      expect(badInput.isError).toBe(true);
      expect(badInput.structuredContent).toMatchObject({
        error: "agent_desktop_failed",
        code: "invalid_input",
      });
      expect(excess._tag).toBe("Failure");
      if (excess._tag === "Failure") {
        expect(excess.failure).toMatchObject({
          code: -32602,
          message: "Unknown input field: $.extra",
        });
      }
      expect(apps.isError).toBe(false);
      expect(apps.structuredContent).toEqual({
        apps: [
          { bundleId: "com.apple.Notes", name: "Notes", windows: [{ id: "w1", title: "Notes" }] },
        ],
      });
    }),
);

it.effect(
  "names a handler defect as a Turnless bug and an interrupt as one, through the registered tools",
  () =>
    Effect.gen(function* () {
      const failing = McpHttpServer.__testing.agentDesktopRegistration.pipe(
        Layer.provide(
          AgentDesktopToolkit.toLayer({
            desktop_apps: () => Effect.die(new TypeError("synthetic-app-text")),
            desktop_read: () => Effect.interrupt,
            desktop_act: () => Effect.die("synthetic-thrown-text"),
          }),
        ),
      );
      const [defect, interrupted, thrown] = yield* withDesktopServer(
        {
          agentDesktopDir: desktopDir(),
          installIdentity: { bundleId: "com.example.brand", dataRoot: "/tmp" },
        },
        "darwin",
        Effect.all([
          call("desktop_apps", {}),
          call("desktop_read", { app: "com.apple.Notes" }),
          call("desktop_act", { ref: "@abc:e1", action: "click" }),
        ]),
        failing,
      );
      expect(defect.isError).toBe(true);
      expect(defect.structuredContent).toMatchObject({
        error: "agent_desktop_failed",
        code: "desktop_failed",
        detail: expect.stringMatching(/^Turnless bug: TypeError at (?!at )\S.*\.$/),
      });
      expect(defect.content).not.toContainEqual(
        expect.objectContaining({ text: expect.stringContaining("synthetic-app-text") }),
      );
      expect(defect.structuredContent).not.toMatchObject({
        detail: expect.stringContaining("synthetic-app-text"),
      });
      expect(interrupted.structuredContent).toEqual({
        error: "agent_desktop_failed",
        code: "desktop_interrupted",
        detail: "The desktop call was interrupted before it finished.",
      });
      expect(thrown.structuredContent).toEqual({
        error: "agent_desktop_failed",
        code: "desktop_failed",
        detail: "Turnless bug: string with no frame.",
      });
      expect(thrown.content).not.toContainEqual(
        expect.objectContaining({ text: expect.stringContaining("synthetic-thrown-text") }),
      );
    }),
);

/**
 * A stand-in command host: its own process group, holding an owner.lock in a seat's host
 * TMPDIR, and writing "ready" once the lock is open.
 */
function fakeHost(stateDir: string) {
  const dir = NodePath.join(
    hostTmpDir(stateDir, "seatA"),
    `agent-desktop-host-${process.getuid?.()}`,
  );
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ready = NodePath.join(dir, "ready");
  const host = NodeChildProcess.spawn(
    process.execPath,
    [
      "-e",
      `const fs = require("node:fs"); fs.openSync(${JSON.stringify(NodePath.join(dir, "fake.owner.lock"))}, "w"); fs.writeFileSync(${JSON.stringify(ready)}, ""); setInterval(() => {}, 1000);`,
    ],
    { detached: true, stdio: "ignore" },
  );
  host.unref();
  return { pid: host.pid!, ready };
}

/** Running, not gone or a zombie waiting to be reaped. */
const alive = (pid: number) => {
  try {
    const state = NodeChildProcess.execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
    });
    return !state.trim().startsWith("Z");
  } catch {
    return false;
  }
};

it.effect("stops this install's command host when the server stops", () =>
  Effect.gen(function* () {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-desktop-state-"));
    const lockHeld = (host: { pid: number; ready: string }) =>
      Effect.promise(async () => {
        // The stand-in must hold its lock before the server is torn down.
        for (let tries = 0; !NodeFS.existsSync(host.ready) && tries < 200; tries++)
          await new Promise((resolve) => setTimeout(resolve, 25));
        return NodeFS.existsSync(host.ready) && alive(host.pid);
      });
    const pid = yield* withDesktopServer(
      {
        stateDir,
        agentDesktopDir: desktopDir(),
        installIdentity: { bundleId: "com.example.brand", dataRoot: "/tmp" },
      },
      "darwin",
      // Started once the server is up, so only its stop can end it.
      Effect.gen(function* () {
        const host = fakeHost(stateDir);
        expect(yield* lockHeld(host)).toBe(true);
        return host.pid;
      }),
    );
    try {
      expect(alive(pid)).toBe(false);
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL");
      NodeFS.rmSync(hostTmpDir(stateDir), { recursive: true, force: true });
    }
  }),
);
