import { describe, expect, it } from "vite-plus/test";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfigMap,
} from "@t3tools/contracts";
import {
  withClaudeApiKeyEnvironment,
  withClaudeApiKeyProviderInstance,
} from "./claudeApiKey.logic";

describe("withClaudeApiKeyEnvironment", () => {
  it("adds Claude's key as a sensitive instance environment value", () => {
    expect(
      withClaudeApiKeyEnvironment(
        [{ name: "ANTHROPIC_BASE_URL", value: "https://api.anthropic.com", sensitive: false }],
        "synthetic-api-key",
      ),
    ).toEqual([
      { name: "ANTHROPIC_BASE_URL", value: "https://api.anthropic.com", sensitive: false },
      { name: "ANTHROPIC_API_KEY", value: "synthetic-api-key", sensitive: true },
    ]);
  });

  it("replaces a prior or redacted key without duplicates", () => {
    expect(
      withClaudeApiKeyEnvironment(
        [
          { name: "ANTHROPIC_API_KEY", value: "", sensitive: true, valueRedacted: true },
          { name: "ANTHROPIC_API_KEY", value: "old-inline-value", sensitive: true },
          { name: "OTHER_TOKEN", value: "keep", sensitive: true },
        ],
        "replacement-key",
      ),
    ).toEqual([
      { name: "OTHER_TOKEN", value: "keep", sensitive: true },
      { name: "ANTHROPIC_API_KEY", value: "replacement-key", sensitive: true },
    ]);
  });
});

describe("withClaudeApiKeyProviderInstance", () => {
  it("creates the built-in Claude instance from legacy settings on a fresh profile", () => {
    const legacyConfig = { model: "claude-sonnet" };
    const result = withClaudeApiKeyProviderInstance(
      {},
      defaultInstanceIdForDriver(ProviderDriverKind.make("claudeAgent")),
      legacyConfig,
      "synthetic-api-key",
    );

    expect(result).toEqual({
      driver: "claudeAgent",
      config: legacyConfig,
      environment: [{ name: "ANTHROPIC_API_KEY", value: "synthetic-api-key", sensitive: true }],
    });
  });

  it("preserves explicit Claude instance settings", () => {
    const existing = {
      driver: ProviderDriverKind.make("claudeAgent"),
      config: { model: "custom-model" },
      displayName: "Work Claude",
      environment: [{ name: "OTHER_TOKEN", value: "keep", sensitive: true }],
    };
    const instanceId = ProviderInstanceId.make("claude_work");
    const result = withClaudeApiKeyProviderInstance(
      { [instanceId]: existing } as ProviderInstanceConfigMap,
      instanceId,
      {},
      "synthetic-api-key",
    );

    expect(result).toEqual({
      ...existing,
      environment: [
        { name: "OTHER_TOKEN", value: "keep", sensitive: true },
        { name: "ANTHROPIC_API_KEY", value: "synthetic-api-key", sensitive: true },
      ],
    });
  });

  it("does not synthesize a non-default or wrongly typed instance", () => {
    expect(
      withClaudeApiKeyProviderInstance({}, ProviderInstanceId.make("claude_work"), {}, "key"),
    ).toBeUndefined();
    const defaultInstanceId = defaultInstanceIdForDriver(ProviderDriverKind.make("claudeAgent"));
    expect(
      withClaudeApiKeyProviderInstance(
        {
          [defaultInstanceId]: { driver: ProviderDriverKind.make("codex") },
        } as ProviderInstanceConfigMap,
        defaultInstanceId,
        {},
        "key",
      ),
    ).toBeUndefined();
  });
});
