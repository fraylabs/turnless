import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import { OPENROUTER_API_KEY_ENV } from "../../providerInstances";

export type WizardNavigation =
  | { readonly kind: "navigate"; readonly step: number }
  | { readonly kind: "blocked"; readonly step: number; readonly error: string };

const IDENTITY_STEP = 1;

export const ADD_PROVIDER_WIZARD_STEPS = ["Driver", "Identity", "Config"] as const;

/** The OpenRouter credential is stored by the provider secret system, not in driver config. */
export function openRouterInstanceEnvironment(apiKey: string) {
  return [
    {
      name: OPENROUTER_API_KEY_ENV,
      value: apiKey.trim(),
      sensitive: true,
    },
  ] as const;
}

export function openRouterCodexInstanceId(baseId: string) {
  return `${baseId}_codex`;
}

/**
 * Resolve navigation within the add-provider wizard.
 *
 * Moving forward past Identity requires a valid instance id, whether the user
 * advances one step at a time or skips directly to Config from a step header.
 * A blocked skip lands on Identity so its existing inline validation is
 * visible. Backward navigation is always preserved.
 */
export function resolveWizardNavigation(
  currentStep: number,
  requestedStep: number,
  stepCount: number,
  validation: { readonly instanceIdError: string | null },
): WizardNavigation {
  const lastStep = Math.max(0, stepCount - 1);
  const targetStep = Math.max(0, Math.min(lastStep, requestedStep));
  const movesForwardPastIdentity = currentStep <= IDENTITY_STEP && targetStep > IDENTITY_STEP;

  if (movesForwardPastIdentity && validation.instanceIdError !== null) {
    return {
      kind: "blocked",
      step: Math.min(IDENTITY_STEP, lastStep),
      error: validation.instanceIdError,
    };
  }

  return { kind: "navigate", step: targetStep };
}

/**
 * New Codex and Claude accounts get their own login folder unless the user chose one,
 * so two accounts never share a login and none uses the default ~/.codex or ~/.claude.
 * `~` is the agents' home: inside the app's own data for Turnless.
 */
export function withOwnAccountFolder(
  driver: string,
  instanceId: string,
  config: Record<string, unknown>,
): Record<string, unknown> {
  if (driver !== "codex" && driver !== "claudeAgent") return config;
  const chosen = (key: string) =>
    typeof config[key] === "string" && (config[key] as string).trim().length > 0;
  if (chosen("homePath") || chosen("shadowHomePath")) return config;
  return { ...config, shadowHomePath: `~/.turnless-accounts/${instanceId}` };
}

/**
 * Instance id for a one-click account: the driver name if free, else `<driver>_2`, `_3`, ….
 * Driver names already satisfy the instance-id slug rules.
 */
export function nextAccountInstanceId(driver: string, existingIds: ReadonlySet<string>): string {
  if (!existingIds.has(driver)) return driver;
  let suffix = 2;
  while (existingIds.has(`${driver}_${suffix}`)) suffix += 1;
  return `${driver}_${suffix}`;
}

function accountProductName(driver: string): string {
  return driver === "claudeAgent" ? "Claude" : driver === "codex" ? "Codex" : driver;
}

/** Placeholder name for an account that hasn't signed in yet, e.g. "New Codex account". */
export function newAccountDisplayName(driver: string): string {
  return `New ${accountProductName(driver)} account`;
}

/** Name for a signed-in account, e.g. "me@example.com (Claude)". */
export function accountDisplayName(driver: string, email: string): string {
  return `${email.trim()} (${accountProductName(driver)})`;
}

const normalizedEmail = (value: string | undefined): string => value?.trim().toLowerCase() ?? "";

function configuredExpectedEmail(config: ProviderInstanceConfig): string | undefined {
  if (config.config === null || typeof config.config !== "object" || Array.isArray(config.config))
    return undefined;
  const email = (config.config as Record<string, unknown>).expectedAccountEmail;
  return typeof email === "string" ? email : undefined;
}

/** Existing Claude instances that are signed out but belong to the entered email. */
export function findSignedOutClaudeInstances(
  email: string,
  providerInstances: Readonly<Record<ProviderInstanceId, ProviderInstanceConfig>>,
  providers: readonly ServerProvider[],
): ProviderInstanceId[] {
  const wanted = normalizedEmail(email);
  if (!wanted) return [];
  return providers
    .filter((provider) => {
      if (provider.driver !== "claudeAgent" || provider.auth.status !== "unauthenticated")
        return false;
      const config = providerInstances[provider.instanceId];
      if (!config || config.driver !== "claudeAgent") return false;
      return [provider.auth.email, configuredExpectedEmail(config)].some(
        (candidate) => normalizedEmail(candidate) === wanted,
      );
    })
    .map((provider) => provider.instanceId);
}
