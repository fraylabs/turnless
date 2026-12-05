// @effect-diagnostics nodeBuiltinImport:off - Private settings for an isolated fixture.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import { seedCompanySeatSettings } from "../../../../../../turnless/modules/company-seat-settings.mjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import type { ThreadId } from "@t3tools/contracts";
import { clearMcpProviderSession, setMcpProviderSession } from "../../McpProviderSession.ts";
import { registerComputerUseSecretProvider } from "./computerUse.ts";
import { createComputerUseActAsSecretProvider } from "./computerUseActAsSecretProvider.ts";
import { ProjectBoardService } from "../../ProjectBoardService.ts";
import { ServerConfig } from "../../../config.ts";
import { computerUseSiteConfig } from "./computerUseSiteConfig.ts";

const renderThread = "30000000-0000-4000-8000-000000000001" as ThreadId;
const loginPath = "/fixture/render/login";
let companyRoot: string;
beforeEach(() => {
  companyRoot = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-probe-settings-")));
  seedCompanySeatSettings(companyRoot, {
    lead: "fixture-lead",
    recovery: "fixture-recovery",
    vault: "fixture-vault",
    renderProbe: renderThread,
    renderLoginDigest: NodeCrypto.createHash("sha256").update(loginPath).digest("hex"),
  });
});
afterEach(() => NodeFS.rmSync(companyRoot, { recursive: true }));

describe("host-only Render identifier probe", () => {
  it("uses the configured scoped provider path and returns booleans after zeroing the bytes", async () => {
    const valueBytes = new TextEncoder().encode("synthetic-render-user");
    let consumedBytes: Uint8Array | undefined;
    const requests: Array<{ body: Record<string, unknown>; url: string }> = [];
    setMcpProviderSession({ environmentId: "env" as never, threadId: renderThread,
      providerSessionId: "render-probe-test", providerInstanceId: "provider" as never,
      endpoint: "http://127.0.0.1/mcp", authorizationHeader: "Bearer test",
      actasVault: { url: "http://127.0.0.1/vault", token: "test" } });
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "test",
      purposeConfig: { sites: { render: { accountRef: "render-account", startUrl: "https://dashboard.render.com/register",
        allowedOrigins: ["https://dashboard.render.com"], vaultPaths: { login: loginPath, identifierField: "username" } } } },
      fetch: async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        requests.push({ url, body });
        return new Response(JSON.stringify({ result: { field: "username", value: new TextDecoder().decode(valueBytes) } }), { status: 200 });
      } });
    registerComputerUseSecretProvider(provider);
    const consume = provider.consume.bind(provider);
    vi.spyOn(provider, "consume").mockImplementation(async (handle) => {
      consumedBytes = await consume(handle);
      return consumedBytes;
    });

    try {
      const board = { admins: () => Effect.succeed({ administrators: ["render-probe-admin"] }) } as unknown as ProjectBoardService["Service"];
      const result = await Effect.runPromise(computerUseSiteConfig({ projectId: "project" as never,
        invokingThreadId: "render-probe-admin" as ThreadId,
        threads: [{ id: renderThread, archivedAt: null } as never] },
        { command: "computerUse.site.probeRenderIdentifier" }).pipe(
          Effect.provideService(ProjectBoardService, board),
          Effect.provideService(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: companyRoot }),
          Effect.provideService(ServerConfig, { stateDir: "" } as never)));
      expect(result).toEqual({ providerAvailable: true, configured: true, identifierFieldUsername: true,
        created: true, consumed: true, valueNonEmpty: true, valueWithinBounds: true,
        valueControlFree: true, valueZeroed: true, revoked: true });
      expect(requests).toEqual([{ url: "http://127.0.0.1/vault",
        body: { operation: "read", path: loginPath, action: "reveal", field: "username" } }]);
      expect(consumedBytes?.every((byte) => byte === 0)).toBe(true);
    } finally {
      registerComputerUseSecretProvider(undefined);
      clearMcpProviderSession(renderThread);
    }
  });

  it("fails closed when the Render login scope or identifier mapping differs", async () => {
    const fetch = vi.fn();
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "test",
      purposeConfig: { sites: { render: { accountRef: "render-account", startUrl: "https://dashboard.render.com/register",
        allowedOrigins: ["https://dashboard.render.com"], vaultPaths: { login: "/other/login", identifierField: "email" } } } }, fetch });
    registerComputerUseSecretProvider(provider);
    try {
      const board = { admins: () => Effect.succeed({ administrators: ["render-probe-admin"] }) } as unknown as ProjectBoardService["Service"];
      const result = await Effect.runPromise(computerUseSiteConfig({ projectId: "project" as never,
        invokingThreadId: "render-probe-admin" as ThreadId,
        threads: [{ id: renderThread, archivedAt: null } as never] },
        { command: "computerUse.site.probeRenderIdentifier" }).pipe(
          Effect.provideService(ProjectBoardService, board),
          Effect.provideService(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: companyRoot }),
          Effect.provideService(ServerConfig, { stateDir: "" } as never)));
      expect(result).toMatchObject({ providerAvailable: true, configured: false, identifierFieldUsername: false,
        created: false, consumed: false, valueZeroed: false, revoked: false });
      expect(fetch).not.toHaveBeenCalled();
    } finally { registerComputerUseSecretProvider(undefined); }
  });

  it("rejects non-administrators before the provider is called", async () => {
    const fetch = vi.fn();
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "test",
      purposeConfig: { sites: { render: { accountRef: "render-account", startUrl: "https://dashboard.render.com/register",
        allowedOrigins: ["https://dashboard.render.com"], vaultPaths: { login: loginPath, identifierField: "username" } } } }, fetch });
    registerComputerUseSecretProvider(provider);
    try {
      const board = { admins: () => Effect.succeed({ administrators: ["someone-else"] }) } as unknown as ProjectBoardService["Service"];
      const result = await Effect.runPromiseExit(computerUseSiteConfig({ projectId: "project" as never,
        invokingThreadId: "not-an-admin" as ThreadId,
        threads: [{ id: renderThread, archivedAt: null } as never] },
        { command: "computerUse.site.probeRenderIdentifier" }).pipe(
          Effect.provideService(ProjectBoardService, board),
          Effect.provideService(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: companyRoot }),
          Effect.provideService(ServerConfig, { stateDir: "" } as never)));
      expect(result._tag).toBe("Failure");
      expect(fetch).not.toHaveBeenCalled();
    } finally { registerComputerUseSecretProvider(undefined); }
  });
});
