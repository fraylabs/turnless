import { describe, expect, it } from "vite-plus/test";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ServerProvider,
} from "@t3tools/contracts";

import {
  accountDisplayName,
  findSignedOutClaudeInstances,
  openRouterInstanceEnvironment,
  openRouterCodexInstanceId,
  newAccountDisplayName,
  nextAccountInstanceId,
  withOwnAccountFolder,
} from "./AddProviderInstanceDialog.logic";

describe("withOwnAccountFolder", () => {
  it("gives a new Codex account its own login folder", () => {
    expect(withOwnAccountFolder("codex", "codex_work", {})).toEqual({
      shadowHomePath: "~/.turnless-accounts/codex_work",
    });
  });
  it("gives a new Claude account its own login folder", () => {
    expect(withOwnAccountFolder("claudeAgent", "claude_main", { binaryPath: "claude" })).toEqual({
      binaryPath: "claude",
      shadowHomePath: "~/.turnless-accounts/claude_main",
    });
  });
  it("keeps a folder the user chose", () => {
    expect(withOwnAccountFolder("codex", "x", { homePath: "/opt/codex-home" })).toEqual({
      homePath: "/opt/codex-home",
    });
  });
  it("leaves other providers alone", () => {
    expect(withOwnAccountFolder("cursor", "x", {})).toEqual({});
  });
});

describe("openRouterInstanceEnvironment", () => {
  it("stores the API key only as a sensitive provider environment value", () => {
    expect(openRouterInstanceEnvironment("  sk-or-test-key  ")).toEqual([
      { name: "OPENROUTER_API_KEY", value: "sk-or-test-key", sensitive: true },
    ]);
  });
});

it("creates one OpenRouter instance on the Codex engine", () => {
  expect(openRouterCodexInstanceId("openrouter_team")).toBe("openrouter_team_codex");
});

describe("findSignedOutClaudeInstances", () => {
  it("offers only an existing Claude instance with the same signed-out email", () => {
    const oldId = ProviderInstanceId.make("claudeAgent_old");
    const codexId = ProviderInstanceId.make("codex_old");
    const instances = {
      [oldId]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        config: { expectedAccountEmail: "Person@example.test" },
      },
      [codexId]: { driver: ProviderDriverKind.make("codex") },
    } as Record<ProviderInstanceId, ProviderInstanceConfig>;
    const providers = [
      {
        instanceId: oldId,
        driver: ProviderDriverKind.make("claudeAgent"),
        auth: { status: "unauthenticated", email: "person@example.test" },
      },
      {
        instanceId: codexId,
        driver: ProviderDriverKind.make("codex"),
        auth: { status: "unauthenticated", email: "person@example.test" },
      },
    ] as ServerProvider[];

    expect(findSignedOutClaudeInstances(" PERSON@example.test ", instances, providers)).toEqual([
      oldId,
    ]);
    expect(findSignedOutClaudeInstances("other@example.test", instances, providers)).toEqual([]);
  });
});

describe("nextAccountInstanceId", () => {
  it("uses the driver name when it is free", () => {
    expect(nextAccountInstanceId("codex", new Set(["claudeAgent"]))).toBe("codex");
  });
  it("numbers further accounts from 2, skipping taken ids", () => {
    expect(nextAccountInstanceId("codex", new Set(["codex"]))).toBe("codex_2");
    expect(nextAccountInstanceId("claudeAgent", new Set(["claudeAgent", "claudeAgent_2"]))).toBe(
      "claudeAgent_3",
    );
  });
});

describe("account display names", () => {
  it("names a new account by product", () => {
    expect(newAccountDisplayName("codex")).toBe("New Codex account");
    expect(newAccountDisplayName("claudeAgent")).toBe("New Claude account");
  });
  it("names a signed-in account after its email", () => {
    expect(accountDisplayName("codex", "me@example.com")).toBe("me@example.com (Codex)");
    expect(accountDisplayName("claudeAgent", " me@example.com ")).toBe("me@example.com (Claude)");
  });
});
