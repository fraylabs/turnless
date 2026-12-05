// @effect-diagnostics anyUnknownInErrorContext:off - refusals are read from the handlers' opaque failure channel.
// @effect-diagnostics nodeBuiltinImport:off - the site config is a temporary file.
// agent.run holds: a run's site and vault lists are checked before its character's
// grant, only ever narrow it, and a run with no lists behaves as before.
import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import { ServerConfig } from "../config.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import {
  clearAgentRunSeat,
  holdsSite,
  holdsVaultPath,
  setAgentRunHolds,
  setAgentRunSeat,
  withRunHolds,
} from "./agentRunSeats.ts";
import { actasVaultProcessEnvironment, type McpProviderSessionConfig } from "./McpProviderSession.ts";
import { readSeatVault, SeatVaultError } from "../agentBrowser/seatVault.ts";
import { agentBrowserHandlers } from "./toolkits/board/agentBrowserHandlers.ts";
import { computerUseHandlers } from "./toolkits/board/computerUseHandlers.ts";
import { computerUseTarget, refusedComputerUseTarget } from "./toolkits/board/computerUseHolds.ts";

const seat = ThreadId.make("seat-holds");
const run = ThreadId.make("agent-run-holds");

const invocation = (agentRunThreadId?: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-test"),
  threadId: seat,
  providerSessionId: "session",
  providerInstanceId: ProviderInstanceId.make("claude"),
  capabilities: new Set(),
  issuedAt: 1,
  ...(agentRunThreadId ? { agentRunThreadId } : {}),
});

const vaultCode = async (work: Promise<unknown>) => {
  try {
    await work;
    return "ok";
  } catch (cause) {
    return cause instanceof SeatVaultError ? cause.code : String(cause);
  }
};

describe("0491-C: agent.run holds", () => {
  it("narrows only: no list reaches what the character reaches", () => {
    expect(holdsSite(undefined, "x-com")).toBe(true);
    expect(holdsSite({ vaultPaths: [] }, "x-com")).toBe(true);
    expect(holdsSite({ sites: ["x-com"] }, "x-com")).toBe(true);
    expect(holdsSite({ sites: ["x-com"] }, "stripe")).toBe(false);
    expect(holdsVaultPath(undefined, "/acme/x/login")).toBe(true);
    expect(holdsVaultPath({ vaultPaths: ["/acme/x/"] }, "/acme/x/login")).toBe(true);
    expect(holdsVaultPath({ vaultPaths: ["/acme/x/login"] }, "/acme/x/login")).toBe(true);
    expect(holdsVaultPath({ vaultPaths: ["/acme/x/"] }, "/acme/y/login")).toBe(false);
    expect(holdsVaultPath({ vaultPaths: ["/acme/x"] }, "/acme/x2")).toBe(false);
  });

  it("refuses a vault item the run doesn't hold before asking ActAs", async () => {
    const held = { vaultPaths: ["/acme/x/"] };
    // Not held: refused here, before any capability is looked up.
    expect(
      await vaultCode(withRunHolds(held, () => readSeatVault(seat, { path: "/acme/y/login", action: "read" }))),
    ).toBe("vault_not_held");
    // Held, or no list: it goes on to the seat's own vault grant (none in this test).
    expect(
      await vaultCode(withRunHolds(held, () => readSeatVault(seat, { path: "/acme/x/login", action: "read" }))),
    ).toBe("vault_unavailable");
    expect(await vaultCode(readSeatVault(seat, { path: "/acme/y/login", action: "read" }))).toBe(
      "vault_unavailable",
    );
  });

  it("gives a run holding a vault list no vault capability in its provider process", () => {
    const config = {
      threadId: run,
      actasVault: { url: "http://127.0.0.1:1/vault", token: "synthetic" },
    } as unknown as McpProviderSessionConfig;
    expect(Object.keys(actasVaultProcessEnvironment(config)).toSorted()).toEqual([
      "TURNLESS_ACTAS_VAULT_TOKEN",
      "TURNLESS_ACTAS_VAULT_URL",
    ]);
    setAgentRunSeat(run, seat);
    setAgentRunHolds(run, { sites: ["x-com"] });
    try {
      // A site list alone leaves the vault as it was.
      expect(Object.keys(actasVaultProcessEnvironment(config))).toHaveLength(2);
      setAgentRunHolds(run, { vaultPaths: ["/acme/x/"] });
      expect(actasVaultProcessEnvironment(config)).toEqual({});
    } finally {
      clearAgentRunSeat(run);
    }
    expect(Object.keys(actasVaultProcessEnvironment(config))).toHaveLength(2);
  });

  it("#238 refuses an empty site vault path list when the run has a vault hold", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "run-holds-"));
    try {
      fs.writeFileSync(
        path.join(stateDir, "computer-use.json"),
        JSON.stringify({
          sites: {
            example: {
              accountRef: "test",
              signIn: "none",
              startUrl: "https://example.invalid",
              allowedOrigins: ["https://example.invalid"],
            },
          },
        }),
      );
      setAgentRunHolds(run, { sites: ["example"], vaultPaths: [] });
      const refusal = await Effect.runPromise(
        refusedComputerUseTarget(run, computerUseTarget({ siteId: "example" })).pipe(
          Effect.provideService(ServerConfig, { stateDir } as never),
        ),
      );
      expect(refusal).toEqual(expect.stringContaining("doesn't hold every vault item"));
    } finally {
      setAgentRunHolds(run, undefined);
      fs.rmSync(stateDir, { recursive: true });
    }
  });

  it("refuses browser and computer-use steps on a site the run doesn't hold", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "run-holds-"));
    fs.writeFileSync(
      path.join(stateDir, "computer-use.json"),
      JSON.stringify({
        sites: {
          example: {
            accountRef: "test",
            runsOn: "turnless-browser",
            startUrl: "https://example.test",
            allowedOrigins: ["https://example.test"],
            vaultPaths: { login: "/example/login" },
          },
        },
      }),
    );
    setAgentRunSeat(run, seat);
    try {
      const provide = <A, E>(effect: Effect.Effect<A, E, McpInvocationContext.McpInvocationContext | ServerConfig>) =>
        effect.pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(run)),
          Effect.provideService(ServerConfig, { stateDir } as never),
          Effect.flip,
        );
      setAgentRunHolds(run, { sites: ["example"] });
      const browser = (await Effect.runPromise(
        provide(agentBrowserHandlers.browser_open({ site: "other" }) as never),
      )) as { readonly code: string };
      expect(browser.code).toBe("site_not_held");
      const start = (await Effect.runPromise(
        provide(computerUseHandlers.computer_start({ purpose: "site-sign-in", siteId: "other" } as never) as never),
      )) as { readonly message: string };
      expect(start.message).toContain(`doesn't hold "other"`);
      const chrome = (await Effect.runPromise(
        provide(
          computerUseHandlers.computer_chrome_secret_create({ siteId: "other", kind: "password", url: "https://other.test" } as never) as never,
        ),
      )) as { readonly message: string };
      expect(chrome.message).toContain(`doesn't hold "other"`);
      // A held site whose sign-in items aren't all on the run's vault list.
      setAgentRunHolds(run, { sites: ["example"], vaultPaths: ["/elsewhere/"] });
      const vault = (await Effect.runPromise(
        provide(computerUseHandlers.computer_start({ purpose: "site-sign-in", siteId: "example" } as never) as never),
      )) as { readonly message: string };
      expect(vault.message).toContain("doesn't hold every vault item");
    } finally {
      clearAgentRunSeat(run);
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
