// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off globalFetch:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { afterEach, expect, vi } from "vite-plus/test";

import { ServerConfig } from "../../../config.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { clearAgentRunSeat, setAgentRunHolds } from "../../agentRunSeats.ts";
import { McpInvocationContext } from "../../McpInvocationContext.ts";
import { readSeatActAsVault } from "../../McpProviderSession.ts";
import { ProjectBoardService, type ProjectBoardScope } from "../../ProjectBoardService.ts";
import { actasConnect } from "./actasConnect.ts";
import { agentBrowserCommand } from "./agentBrowser.ts";
import { agentBrowserHandlers } from "./agentBrowserHandlers.ts";
import { computerChromePrivateInputFailure } from "./computerUseErrors.ts";
import { computerUseHandlers } from "./computerUseHandlers.ts";

const companyFile = vi.hoisted(() => ({ inaccessiblePath: undefined as string | undefined }));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: new Proxy(actual.lstatSync, {
      apply(target, thisArg, args) {
        if (
          companyFile.inaccessiblePath !== undefined &&
          args[0] === companyFile.inaccessiblePath
        ) {
          throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
        }
        return Reflect.apply(target, thisArg, args);
      },
    }),
  };
});

const browser = vi.hoisted(() => ({ open: vi.fn(async (_scope: unknown) => ({ opened: true })) }));
vi.mock("../../../agentBrowser/service.ts", () => ({
  agentBrowserFor: () => ({ takeLaunches: () => [] }),
}));
vi.mock("../../../agentBrowser/seatTools.ts", () => ({ openSite: browser.open }));
vi.mock("../../McpProviderSession.ts", async (original) => ({
  ...(await original<typeof import("../../McpProviderSession.ts")>()),
  readSeatActAsVault: vi.fn(),
}));

const run = "agent-run-fixture" as ProjectBoardScope["invokingThreadId"];
const seat = "fixture-seat" as ProjectBoardScope["invokingThreadId"];
const invocation = (agentRunThreadId?: typeof run, threadId = seat) =>
  Effect.provideService(McpInvocationContext, {
    environmentId: "fixture" as never,
    threadId,
    providerSessionId: "fixture-session",
    providerInstanceId: "fixture" as never,
    capabilities: new Set<"preview">(),
    issuedAt: 0,
    ...(agentRunThreadId ? { agentRunThreadId } : {}),
  });

afterEach(() => {
  clearAgentRunSeat(run);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.mocked(readSeatActAsVault).mockReset();
  browser.open.mockClear();
});

const scope = (projectId: string, invokingThreadId = seat) =>
  ({ projectId, invokingThreadId, threads: [] }) as unknown as ProjectBoardScope;

function failure(exit: Exit.Exit<unknown, unknown>) {
  expect(Exit.isFailure(exit), "the operation must refuse").toBe(true);
  return Cause.squash((exit as Exit.Failure<unknown, unknown>).cause);
}

it.effect.each(["a", "b"])(
  "254 directory: refuse unreadable company mapping for seat %s",
  (suffix) =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "company-browser-"));
      try {
        vi.stubEnv("TURNLESS_EXPERIMENT_ROOT", root);
        NodeFS.writeFileSync(NodePath.join(root, "companies.json"), "{");
        const exit = yield* agentBrowserCommand(
          scope("fixture-project-" + suffix, ("fixture-seat-" + suffix) as typeof seat),
          { command: "browser.open", site: "fixture-site" },
        ).pipe(
          Effect.provideService(ServerConfig, { stateDir: root } as ServerConfig["Service"]),
          Effect.exit,
        );
        expect(failure(exit)).toMatchObject({ detail: "Could not read companies.json." });
        expect(browser.open).not.toHaveBeenCalled();
      } finally {
        NodeFS.rmSync(root, { recursive: true });
      }
    }),
);

it.effect("254 directory: refuse a company mapping when the data root cannot be searched", () =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "company-browser-"));
    try {
      vi.stubEnv("TURNLESS_EXPERIMENT_ROOT", root);
      const path = NodePath.join(root, "companies.json");
      NodeFS.writeFileSync(path, '{"version":1,"companies":[]}');
      companyFile.inaccessiblePath = path;
      const exit = yield* agentBrowserCommand(scope("fixture-project"), {
        command: "browser.open",
        site: "fixture-site",
      }).pipe(
        Effect.provideService(ServerConfig, { stateDir: root } as ServerConfig["Service"]),
        Effect.exit,
      );
      expect(failure(exit)).toMatchObject({ detail: "Could not read companies.json." });
      expect(browser.open).not.toHaveBeenCalled();
    } finally {
      companyFile.inaccessiblePath = undefined;
      NodeFS.rmSync(root, { recursive: true });
    }
  }),
);

it.effect("254 directory: preserve the profile for an install without a directory", () =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "company-browser-"));
    try {
      vi.stubEnv("TURNLESS_EXPERIMENT_ROOT", root);
      yield* agentBrowserCommand(scope("fixture-project"), {
        command: "browser.open",
        site: "fixture-site",
      }).pipe(Effect.provideService(ServerConfig, { stateDir: root } as ServerConfig["Service"]));
      expect(browser.open).toHaveBeenCalledOnce();
      expect(browser.open.mock.calls[0]?.[0]).toMatchObject({ companyId: "default" });
    } finally {
      NodeFS.rmSync(root, { recursive: true });
    }
  }),
);

it.effect.each(["a", "b"])(
  "254 MCP browser: refuse unreadable company mapping for seat %s",
  (suffix) =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "company-browser-"));
      const threads = ["a", "b"].map((id) => ({
        id: ("fixture-seat-" + id) as typeof seat,
        projectId: "fixture-project-" + id,
        title: "Fixture seat " + id,
      }));
      try {
        vi.stubEnv("TURNLESS_EXPERIMENT_ROOT", root);
        NodeFS.writeFileSync(NodePath.join(root, "companies.json"), "{");
        const exit = yield* agentBrowserHandlers.browser_open({ site: "fixture-site" }).pipe(
          invocation(undefined, ("fixture-seat-" + suffix) as typeof seat),
          Effect.provideService(ProjectionSnapshotQuery, {
            getShellSnapshot: () => Effect.succeed({ threads, projects: [] }),
          } as unknown as ProjectionSnapshotQuery["Service"]),
          Effect.provideService(ServerConfig, { stateDir: root } as ServerConfig["Service"]),
          Effect.exit,
        );
        expect(browser.open).not.toHaveBeenCalled();
        expect(failure(exit)).toMatchObject({
          code: "seat_unavailable",
          message: "Could not read companies.json.",
        });
      } finally {
        NodeFS.rmSync(root, { recursive: true });
      }
    }),
);

it.effect("254 directory: refuse a directory reached through a symlinked parent", () =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "company-browser-"));
    try {
      const dataRoot = NodePath.join(root, "data");
      const redirect = NodePath.join(root, "redirect");
      NodeFS.mkdirSync(dataRoot);
      NodeFS.writeFileSync(
        NodePath.join(dataRoot, "companies.json"),
        '{"version":1,"companies":[]}',
      );
      NodeFS.symlinkSync(dataRoot, redirect, "dir");
      vi.stubEnv("TURNLESS_EXPERIMENT_ROOT", redirect);
      const exit = yield* agentBrowserCommand(scope("fixture-project"), {
        command: "browser.open",
        site: "fixture-site",
      }).pipe(
        Effect.provideService(ServerConfig, { stateDir: root } as ServerConfig["Service"]),
        Effect.exit,
      );
      expect(browser.open).not.toHaveBeenCalled();
      expect(failure(exit)).toMatchObject({ detail: "Could not read companies.json." });
    } finally {
      NodeFS.rmSync(root, { recursive: true });
    }
  }),
);

const receipt = { path: "fixture-receipt", expiresAt: "2030-01-01T00:00:00.000Z" };
it.effect.each([
  [
    "declared without name",
    run,
    { sites: ["unrelated"] },
    { detail: "This agent run doesn't hold that ActAs connection (agent.run holds.sites)." },
    0,
  ],
  [
    "empty site list",
    run,
    { sites: [] },
    { detail: "This agent run doesn't hold that ActAs connection (agent.run holds.sites)." },
    0,
  ],
  ["files only", run, { files: [] }, receipt, 1],
  ["vault only", run, { vaultPaths: [] }, receipt, 1],
  ["declared with name", run, { sites: ["fixture-account"] }, receipt, 1],
  ["omitted", run, undefined, receipt, 1],
  ["outside run", undefined, undefined, receipt, 1],
] as const)("254 connect: %s", ([_rule, thread, holds, expected, brokerCalls]) =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "connect-hold-"));
    try {
      vi.stubEnv("TURNLESS_EXPERIMENT_ROOT", undefined);
      setAgentRunHolds(run, holds);
      const broker = vi.fn(async () => Response.json({ result: receipt }));
      vi.stubGlobal("fetch", broker);
      const result = yield* actasConnect(scope("fixture-project"), {
        command: "actas.connect",
        connection: "fixture-account",
      }).pipe(
        invocation(thread),
        Effect.provideService(ProjectBoardService, {
          roster: () => Effect.succeed({ activeThreadIds: [seat] }),
        } as unknown as ProjectBoardService["Service"]),
        Effect.provideService(ProjectionSnapshotQuery, {
          getShellSnapshot: () =>
            Effect.succeed({
              threads: [{ id: seat, archivedAt: null }],
              projects: [{ id: "fixture-project", workspaceRoot: root }],
            }),
        } as unknown as ProjectionSnapshotQuery["Service"]),
        Effect.provideService(ServerConfig, {
          actasCustody: { url: "https://fixture.invalid", token: "" },
        } as ServerConfig["Service"]),
        Effect.match({ onFailure: ({ detail }) => ({ detail }), onSuccess: (value) => value }),
      );
      expect(result).toEqual(expected);
      expect(broker).toHaveBeenCalledTimes(brokerCalls);
    } finally {
      NodeFS.rmSync(root, { recursive: true });
    }
  }),
);

const chromeActions = [
  [
    "private typing",
    computerUseHandlers.computer_chrome_secret_type({ handle: "x".repeat(43) }).pipe(Effect.asVoid),
  ],
  [
    "key capture",
    computerUseHandlers
      .computer_chrome_key_capture({ observedOrigin: "https://fixture.invalid" })
      .pipe(Effect.asVoid),
  ],
] as const;

it.effect.each(chromeActions)(
  "254 chrome: omitted holds refuse %s before host access",
  ([_tool, action]) =>
    Effect.gen(function* () {
      const exit = yield* action.pipe(invocation(run), Effect.exit);
      expect(computerChromePrivateInputFailure(failure(exit))).toMatchObject({
        detail:
          "This agent run must hold the Chrome site or account before using private Chrome input.",
      });
    }),
);

it.effect.each(chromeActions)(
  "254 chrome: outside run %s keeps the existing capability check",
  ([_tool, action]) =>
    Effect.gen(function* () {
      const exit = yield* action.pipe(invocation(), Effect.exit);
      expect(failure(exit)).toMatchObject({
        message: "Private Chrome input is unavailable for this seat.",
      });
    }),
);

it.effect.each([
  ["sites", { sites: ["fixture"], files: ["fixture-file"] }, { sites: ["fixture"] }],
  ["files only", { files: [] }, {}],
  ["vaultPaths only", { vaultPaths: ["/fixture/test"] }, { vaultPaths: ["/fixture/test"] }],
] as const)(
  "254 chrome: %s holds forward only browser restrictions to the host",
  ([_rule, holds, expected]) =>
    Effect.gen(function* () {
      setAgentRunHolds(run, holds);
      vi.mocked(readSeatActAsVault).mockReturnValue({ url: "https://fixture.invalid", token: "" });
      const received: unknown[] = [];
      vi.stubGlobal("fetch", async (_input: unknown, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        received.push(body.holds);
        return Response.json({ result: { typed: true, stored: true, path: "" } });
      });
      yield* computerUseHandlers
        .computer_chrome_secret_type({ handle: "x".repeat(43) })
        .pipe(invocation(run));
      yield* computerUseHandlers
        .computer_chrome_key_capture({ observedOrigin: "https://fixture.invalid" })
        .pipe(invocation(run));
      expect(received).toEqual([expected, expected]);
    }),
);

it.effect("254 chrome: a host hold refusal reaches the seat as the plain hold line", () =>
  Effect.gen(function* () {
    setAgentRunHolds(run, { sites: ["fixture"] });
    vi.mocked(readSeatActAsVault).mockReturnValue({ url: "https://fixture.invalid", token: "" });
    const host = vi.fn(async () =>
      Response.json(
        { reasonCategory: "host_grant", reasonCode: "chrome_run_hold_required" },
        { status: 403 },
      ),
    );
    vi.stubGlobal("fetch", host);
    const exit = yield* computerUseHandlers
      .computer_chrome_secret_type({ handle: "x".repeat(43) })
      .pipe(invocation(run), Effect.exit);
    expect(host).toHaveBeenCalledOnce();
    expect(computerChromePrivateInputFailure(failure(exit))).toMatchObject({
      detail:
        "This agent run must hold the Chrome site or account before using private Chrome input.",
    });
  }),
);
