import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ProviderInstanceConfig,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import { useMemo, useState } from "react";

import type { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { resolveOnboardingProviderLoginCommand } from "../../onboarding/providerReadiness.logic";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AgentInstallTerminal,
  type AgentTerminalSession,
} from "../onboarding/AgentInstallTerminal";
import { toastManager } from "../ui/toast";
import { accountDisplayName } from "./AddProviderInstanceDialog.logic";

/**
 * Signs in a just-created Codex or Claude account in the built-in terminal, then
 * names the account after the signed-in email once the user closes the terminal.
 */
export function AddAccountSignIn({
  environmentId,
  driver,
  instanceId,
  providerInstances,
  updateSettings,
  existingAccount = false,
  onDone,
}: {
  readonly environmentId: EnvironmentId;
  readonly driver: "codex" | "claudeAgent";
  readonly instanceId: ProviderInstanceId;
  readonly providerInstances: Readonly<Record<ProviderInstanceId, ProviderInstanceConfig>>;
  readonly updateSettings: ReturnType<typeof useUpdateEnvironmentSettings>;
  readonly existingAccount?: boolean;
  readonly onDone: () => void;
}) {
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [checking, setChecking] = useState(false);
  const instance = providerInstances[instanceId];

  // Wait until the server has the new account: the terminal opens with its environment.
  const session = useMemo<AgentTerminalSession | null>(() => {
    if (serverConfig === null || instance === undefined) return null;
    const settings = {
      ...serverConfig.settings,
      providerInstances: { ...serverConfig.settings.providerInstances, [instanceId]: instance },
    };
    return {
      environmentId,
      driver,
      providerInstanceId: instanceId,
      cwd: serverConfig.cwd,
      command: resolveOnboardingProviderLoginCommand(
        { driver, instanceId } as unknown as ServerProvider,
        settings,
        serverConfig.environment.platform.os,
      ),
      keybindings: serverConfig.keybindings,
    };
  }, [driver, environmentId, instance, instanceId, serverConfig]);

  const finish = async () => {
    setChecking(true);
    const refreshed = await refreshProviders({ environmentId, input: {} });
    const latest = refreshed._tag === "Success" ? refreshed.value.providers : (providers ?? []);
    const email = latest.find((provider) => provider.instanceId === instanceId)?.auth?.email;
    if (email && instance !== undefined) {
      const nextInstance: ProviderInstanceConfig = {
        ...instance,
        ...(!existingAccount ? { displayName: accountDisplayName(driver, email) } : {}),
        // A Claude account with its own login folder must name the subscription it
        // expects, so an agent never silently runs on a different account.
        ...(driver === "claudeAgent"
          ? { config: { ...(instance.config ?? {}), expectedAccountEmail: email } }
          : {}),
      };
      if (!existingAccount || driver === "claudeAgent") {
        updateSettings({
          providerInstances: {
            ...providerInstances,
            [instanceId]: nextInstance,
          },
        });
      }
      toastManager.add({
        type: "success",
        title: existingAccount ? "Signed in again" : "Account added",
        description: existingAccount ? `Account refreshed: ${email}.` : `Signed in as ${email}.`,
      });
    } else {
      toastManager.add({
        type: "warning",
        title: "Sign-in didn't finish",
        description: existingAccount
          ? "The account was not signed in. Try Sign in again to finish."
          : "The account was added. Use Sign in on the account to finish.",
      });
    }
    onDone();
  };

  if (checking || session === null) {
    return (
      <p className="px-6 py-5 text-sm text-muted-foreground">
        {checking ? "Checking sign-in..." : "Creating account..."}
      </p>
    );
  }
  return (
    <div className="px-6 pb-2">
      <AgentInstallTerminal session={session} onClose={() => void finish()} autoSubmit />
    </div>
  );
}
