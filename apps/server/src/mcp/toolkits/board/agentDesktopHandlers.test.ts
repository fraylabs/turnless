// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - a fake agent-desktop CLI in a temp folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import { resetDesktopRefs } from "../../../agentDesktop/agentDesktop.ts";
import { layerTest, ServerConfig } from "../../../config.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { AgentDesktopToolError, agentDesktopHandlers } from "./agentDesktopHandlers.ts";

/** A folder holding a fake agent-desktop that answers list-apps and list-windows. */
function desktopDir(visible?: boolean) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-desktop-handlers-"));
  const replies = {
    "list-apps": {
      ok: true,
      data: [
        { name: "Notes", pid: 10, bundle_id: "com.apple.Notes" },
        { name: "Branded Turnless", pid: 11, bundle_id: "com.example.brand" },
      ],
    },
    "list-windows": { ok: true, data: [{ id: "w1", title: "Notes", app_name: "Notes", pid: 10, ...(visible === undefined ? {} : { visible, process_instance: "notes-1" }) }] },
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

/** A fake agent-desktop whose list-apps answers, and marks that it acted, only after 1.5 s. */
function slowDesktopDir() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-desktop-slow-"));
  NodeFS.writeFileSync(
    NodePath.join(dir, "agent-desktop"),
    `#!${process.execPath}
setTimeout(() => {
  require("node:fs").writeFileSync(${JSON.stringify(NodePath.join(dir, "acted"))}, "");
  process.stdout.write(JSON.stringify({ ok: true, data: [] }));
}, 1500);
`,
    { mode: 0o755 },
  );
  return dir;
}

const invocation: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("seat-1"),
  providerSessionId: "provider-session-1",
  providerInstanceId: ProviderInstanceId.make("claude"),
  capabilities: new Set(),
  issuedAt: 1,
};

const provide = <A>(
  effect: Effect.Effect<
    A,
    AgentDesktopToolError,
    McpInvocationContext.McpInvocationContext | ServerConfig
  >,
  platform: NodeJS.Platform,
  agentDesktopDir: string | undefined,
  installIdentity: { bundleId: string; dataRoot: string } | null = {
    bundleId: "com.example.brand",
    dataRoot: "/tmp",
  },
  stateDir?: string,
) =>
  Effect.gen(function* () {
    // The server's own test config, so a renamed config key fails here too.
    const base = yield* ServerConfig.pipe(
      Effect.provide(
        layerTest(
          process.cwd(),
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-desktop-state-")),
        ).pipe(Layer.provide(NodeServices.layer)),
      ),
      Effect.orDie,
    );
    return yield* effect.pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provideService(ServerConfig, {
        ...base,
        agentDesktopDir,
        ...(installIdentity ? { installIdentity } : {}),
        ...(stateDir ? { stateDir } : {}),
      }),
      Effect.provideService(HostProcessPlatform, platform),
    );
  });

it.effect("lists the seat's apps through the bundled CLI, without the build's own app", () =>
  Effect.gen(function* () {
    const listed = yield* provide(agentDesktopHandlers.desktop_apps(), "darwin", desktopDir());
    expect(listed).toEqual({
      apps: [
        { bundleId: "com.apple.Notes", name: "Notes", windows: [{ id: "w1", title: "Notes" }] },
      ],
    });
  }),
);

it.effect("refuses with the tool's code and Turnless's own sentence", () =>
  Effect.gen(function* () {
    resetDesktopRefs();
    const dir = desktopDir();
    const unknownRef = yield* provide(
      agentDesktopHandlers.desktop_act({ ref: "@abc:e1", action: "click" }),
      "darwin",
      dir,
    ).pipe(Effect.flip);
    expect(unknownRef).toMatchObject({
      _tag: "AgentDesktopToolError",
      code: "ref_unknown",
      message: "That ref isn't from your latest desktop_read; take one first.",
    });
    const own = yield* provide(
      agentDesktopHandlers.desktop_read({ app: "com.example.brand" }),
      "darwin",
      dir,
    ).pipe(Effect.flip);
    expect(own).toMatchObject({
      code: "app_not_allowed",
      message: "Desktop tools never use com.example.brand.",
    });
  }),
);

it.effect("preserves the evidence-based off-screen refusal through the handler", () =>
  Effect.gen(function* () {
    const refused = yield* provide(
      agentDesktopHandlers.desktop_read({ app: "com.apple.Notes", window: "w1" }),
      "darwin",
      desktopDir(false),
    ).pipe(Effect.flip);
    expect(refused).toMatchObject({ code: "window_not_on_screen", message: expect.stringContaining("not on screen") });
  }),
);

it.effect("has no desktop tools off the Mac or without the bundled CLI", () =>
  Effect.gen(function* () {
    const dir = desktopDir();
    for (const [platform, folder] of [
      ["linux", dir],
      ["darwin", undefined],
      ["darwin", NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-desktop-empty-"))],
    ] as const) {
      const refused = yield* provide(agentDesktopHandlers.desktop_apps(), platform, folder).pipe(
        Effect.flip,
      );
      expect(refused).toMatchObject({
        code: "desktop_unavailable",
        message: "This Turnless build has no desktop tools.",
      });
    }
  }),
);

it.effect("has no desktop tools when the server doesn't know its own app", () =>
  Effect.gen(function* () {
    const refused = yield* provide(
      agentDesktopHandlers.desktop_apps(),
      "darwin",
      desktopDir(),
      null,
    ).pipe(Effect.flip);
    expect(refused).toMatchObject({ code: "desktop_unavailable" });
  }),
);

it.effect("names an unexpected error as a Turnless bug by class and frame, never its message", () =>
  Effect.gen(function* () {
    // A state folder that is a file: creating agent-desktop's home under it throws ENOTDIR.
    const blocked = NodePath.join(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-desktop-blocked-")),
      "synthetic-state-file",
    );
    NodeFS.writeFileSync(blocked, "");
    const refused = yield* provide(
      agentDesktopHandlers.desktop_apps(),
      "darwin",
      desktopDir(),
      undefined,
      blocked,
    ).pipe(Effect.flip);
    expect(refused.code).toBe("desktop_failed");
    expect(refused.message).toMatch(/^Turnless bug: Error at (?!at )\S.*\.$/);
    expect(refused.message).not.toContain("synthetic-state-file");
  }),
);

it.live("a cancelled tool call kills its CLI child, so it never acts", () =>
  Effect.gen(function* () {
    const dir = slowDesktopDir();
    const running = yield* provide(agentDesktopHandlers.desktop_apps(), "darwin", dir).pipe(
      Effect.forkChild,
    );
    yield* Effect.sleep("300 millis");
    yield* Fiber.interrupt(running);
    yield* Effect.sleep("2 seconds");
    expect(NodeFS.existsSync(NodePath.join(dir, "acted"))).toBe(false);
  }),
);
