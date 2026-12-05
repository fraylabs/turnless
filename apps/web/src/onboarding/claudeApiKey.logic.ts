import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type ProviderInstanceEnvironmentVariable,
  type ProviderInstanceId,
} from "@t3tools/contracts";

/** Store Claude's first-run key through the existing sensitive instance-env path. */
export function withClaudeApiKeyEnvironment(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined,
  value: string,
): ReadonlyArray<ProviderInstanceEnvironmentVariable> {
  return [
    ...(environment ?? []).filter((variable) => variable.name !== "ANTHROPIC_API_KEY"),
    { name: "ANTHROPIC_API_KEY", value, sensitive: true },
  ];
}

/**
 * Add Claude's API key to the selected instance, synthesizing the built-in
 * default from legacy settings when the fresh profile has not persisted an
 * explicit providerInstances entry yet.
 */
export function withClaudeApiKeyProviderInstance(
  providerInstances: Readonly<ProviderInstanceConfigMap>,
  instanceId: ProviderInstanceId,
  legacyClaudeConfig: unknown,
  apiKey: string,
): ProviderInstanceConfig | undefined {
  const configured = providerInstances[instanceId];
  let instance: ProviderInstanceConfig;

  if (configured) {
    if (configured.driver !== "claudeAgent") return undefined;
    instance = configured;
  } else {
    if (instanceId !== defaultInstanceIdForDriver(ProviderDriverKind.make("claudeAgent")))
      return undefined;
    instance = {
      driver: ProviderDriverKind.make("claudeAgent"),
      config: legacyClaudeConfig,
    };
  }

  return {
    ...instance,
    environment: withClaudeApiKeyEnvironment(instance.environment, apiKey),
  };
}
