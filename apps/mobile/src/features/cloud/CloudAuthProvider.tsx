import { setManagedRelaySession } from "@t3tools/client-runtime/relay";
import { type ReactNode, useEffect } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { setAgentAwarenessRelayTokenProvider } from "../agent-awareness/remoteRegistration";

export function deactivateCloudRelayAccount(): void {
  setAgentAwarenessRelayTokenProvider(null);
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateCloudRelayAccount(
  accountId: string,
  tokenProvider: () => Promise<string | null>,
): void {
  setAgentAwarenessRelayTokenProvider(tokenProvider, accountId);
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken: tokenProvider,
  });
}

// The T3 managed relay signed in through Clerk, which Turnless Mobile no longer ships. Nothing
// here signs anyone in, so the relay session stays detached and children render unchanged.
export function CloudAuthProvider(props: { readonly children: ReactNode }) {
  useEffect(() => {
    deactivateCloudRelayAccount();
  }, []);

  return props.children;
}
