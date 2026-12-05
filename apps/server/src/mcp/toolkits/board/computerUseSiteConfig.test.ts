// @effect-diagnostics nodeBuiltinImport:off - Exercise the host-only config command with a temp userData directory.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ProjectBoardService } from "../../ProjectBoardService.ts";
import { ServerConfig } from "../../../config.ts";
import { clearMcpProviderSession, setMcpProviderSession } from "../../McpProviderSession.ts";
import { computerUse, registerComputerUseSecretProvider } from "./computerUse.ts";
import { createComputerUseActAsSecretProvider } from "./computerUseActAsSecretProvider.ts";
import { computerUseSiteConfig } from "./computerUseSiteConfig.ts";
import type { ThreadId } from "@t3tools/contracts";

const host = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("../../../coordination/BoatAvailability.ts", () => ({ boatAvailability: async () => ({ available: true }) }));
vi.mock("../../../coordination/RemoteRun.ts", () => ({
  startEphemeralComputerMachine: (...args: unknown[]) => host.start(...args),
  stopEphemeralComputerMachineById: vi.fn(),
}));

const threadId = "site-config-admin-test" as ThreadId;
const site = {
  accountRef: "synthetic-account",
  startUrl: "https://portal.example.invalid/sign-in",
  allowedOrigins: ["https://portal.example.invalid"],
  vaultPaths: { identifier: "/synthetic/portal/identifier", password: "/synthetic/portal/password" },
};
const tempDirs: string[] = [];
afterEach(async () => {
  try { await Effect.runPromise(computerUse.stop({ threadId } as never)); } catch { /* no session was started */ }
  clearMcpProviderSession(threadId);
  registerComputerUseSecretProvider(undefined);
  host.start.mockReset();
  delete process.env.TURNLESS_EXPERIMENT_ROOT;
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("computerUse.site.*", () => {
  it("lets an admin put a site and start it immediately in the same process", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "turnless-site-live-config-"));
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "turnless-site-live-session-"));
    tempDirs.push(stateDir, dataRoot);
    fs.writeFileSync(path.join(stateDir, "computer-use.json"), JSON.stringify({ sites: {} }), { mode: 0o600 });
    process.env.TURNLESS_EXPERIMENT_ROOT = dataRoot;
    setMcpProviderSession({ environmentId: "env" as never, threadId, providerSessionId: "session", providerInstanceId: "provider" as never,
      endpoint: "http://127.0.0.1/mcp", authorizationHeader: "Bearer test", actasVault: { url: "http://127.0.0.1/vault", token: "test" } });
    const machine = { id: "bx-synthetic-test", execute: async () => "geometry:1920 1080", verifyPrivateInputTransport: async () => true,
      stop: async () => undefined };
    host.start.mockImplementation(async () => machine);
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "test", purposeConfig: { sites: {} }, fetch: async () => new Response("{}") });
    registerComputerUseSecretProvider(provider);
    const board = { admins: () => Effect.succeed({ administrators: [threadId] }) } as unknown as ProjectBoardService["Service"];
    const scope = { projectId: "project" as never, invokingThreadId: threadId, threads: [] };
    const command = computerUseSiteConfig(scope, { command: "computerUse.site.put", siteId: "synthetic-portal", entry: site }).pipe(
      Effect.provideService(ProjectBoardService, board),
      Effect.provideService(ServerConfig, { stateDir } as never),
    );
    await Effect.runPromise(command);
    expect(provider.siteConfigFor("synthetic-portal")).toMatchObject(site);
    const started = await Effect.runPromise(computerUse.start({ threadId } as never, { purpose: "site-sign-in", siteId: "synthetic-portal" }));
    expect(started).toMatchObject({ purpose: "site-sign-in", machineId: "bx-synthetic-test" });
    expect(host.start).toHaveBeenCalledTimes(1);
  });

  it("fails malformed updates before writing or activating a site", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "turnless-site-invalid-config-"));
    tempDirs.push(stateDir);
    const file = path.join(stateDir, "computer-use.json");
    fs.writeFileSync(file, JSON.stringify({ sites: {} }), { mode: 0o600 });
    const before = fs.readFileSync(file, "utf8");
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "test", purposeConfig: { sites: {} } });
    registerComputerUseSecretProvider(provider);
    const board = { admins: () => Effect.succeed({ administrators: [threadId] }) } as unknown as ProjectBoardService["Service"];
    const result = await Effect.runPromiseExit(computerUseSiteConfig({ projectId: "project" as never, invokingThreadId: threadId, threads: [] },
      { command: "computerUse.site.put", siteId: "synthetic-portal", entry: { ...site, startUrl: "http://portal.example.invalid" } }).pipe(
        Effect.provideService(ProjectBoardService, board), Effect.provideService(ServerConfig, { stateDir } as never)));
    expect(result._tag).toBe("Failure");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(provider.siteConfigFor("synthetic-portal")).toBeUndefined();
    expect(host.start).not.toHaveBeenCalled();
  });

  it("denies a non-admin before reading or changing runtime config", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "turnless-site-nonadmin-"));
    tempDirs.push(stateDir);
    const file = path.join(stateDir, "computer-use.json");
    fs.writeFileSync(file, JSON.stringify({ sites: {} }), { mode: 0o600 });
    const before = fs.readFileSync(file, "utf8");
    const board = { admins: () => Effect.succeed({ administrators: ["another-admin"] }) } as unknown as ProjectBoardService["Service"];
    const result = await Effect.runPromiseExit(computerUseSiteConfig({ projectId: "project" as never, invokingThreadId: threadId, threads: [] },
      { command: "computerUse.site.remove", siteId: "synthetic-portal" }).pipe(
        Effect.provideService(ProjectBoardService, board), Effect.provideService(ServerConfig, { stateDir } as never)));
    expect(result._tag).toBe("Failure");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });
});
