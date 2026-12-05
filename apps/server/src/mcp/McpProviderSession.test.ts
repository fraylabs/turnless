import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import {
  actasVaultProcessEnvironment,
  clearMcpProviderSession,
  readActAsVaultFill,
  readMcpProviderSession,
  setActAsVaultFill,
  setMcpProviderSession,
} from "./McpProviderSession.ts";

const session = (threadId: ReturnType<typeof ThreadId.make>, providerSessionId: string) => ({
  environmentId: "environment-vault-test" as never,
  threadId,
  providerSessionId,
  providerInstanceId: "codex" as never,
  endpoint: "http://127.0.0.1/mcp",
  authorizationHeader: "Bearer mcp-test",
});

it("injects the ActAs vault capability only into the matching seat session", () => {
  const vaultThread = ThreadId.make("thread-vault-test");
  const otherThread = ThreadId.make("thread-no-vault-test");
  setMcpProviderSession({
    ...session(vaultThread, "provider-session-vault-test"),
    actasVault: { url: "http://127.0.0.1/vault", token: "dummy-seat-token" },
  });
  setMcpProviderSession(session(otherThread, "provider-session-no-vault-test"));

  try {
    expect(actasVaultProcessEnvironment(readMcpProviderSession(vaultThread))).toEqual({
      TURNLESS_ACTAS_VAULT_URL: "http://127.0.0.1/vault",
      TURNLESS_ACTAS_VAULT_TOKEN: "dummy-seat-token",
    });
    expect(actasVaultProcessEnvironment(readMcpProviderSession(otherThread))).toEqual({});
    expect(actasVaultProcessEnvironment(undefined)).toEqual({});
  } finally {
    clearMcpProviderSession(vaultThread);
    clearMcpProviderSession(otherThread);
  }
});

it("keeps the card fill capability in memory only, never in the seat's environment", () => {
  const thread = ThreadId.make("thread-fill-test");
  setMcpProviderSession({
    ...session(thread, "provider-session-fill-test"),
    actasVault: { url: "http://127.0.0.1/vault", token: "dummy-seat-token" },
  });
  setActAsVaultFill(thread, { url: "http://127.0.0.1/vault", token: "dummy-fill-token" });
  try {
    expect(readActAsVaultFill(thread)?.token).toBe("dummy-fill-token");
    expect(
      JSON.stringify(actasVaultProcessEnvironment(readMcpProviderSession(thread))),
    ).not.toContain("dummy-fill-token");
    expect(JSON.stringify(readMcpProviderSession(thread))).not.toContain("dummy-fill-token");
  } finally {
    clearMcpProviderSession(thread);
  }
  expect(readActAsVaultFill(thread)).toBeUndefined();
});
