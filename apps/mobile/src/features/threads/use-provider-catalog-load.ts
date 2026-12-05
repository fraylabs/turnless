import type { EnvironmentId } from "@t3tools/contracts";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  providerCatalogNeedsLoad,
  providerCatalogSnapshot,
  providerStreamSignature,
} from "@t3tools/client-runtime/providerCatalog";
import { useContext, useEffect, useMemo } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteEnvironmentRuntime } from "../../state/use-remote-environment-registry";

/**
 * Loads the full provider catalog (slash-command details and model lists) for an
 * environment and keeps it across reconnects. It loads again only when the
 * stream's providers change: an instance is added or removed, or its models or
 * commands change. Loads wait for a connected phase. Screens that mount in
 * between reuse the loaded catalog. If the request fails the stream's lean data
 * stays in place.
 */
export function useLoadProviderCatalog(environmentId: EnvironmentId | null): void {
  const registry = useContext(RegistryContext);
  const streamConfig = useAtomValue(serverEnvironment.configStreamValueAtom(environmentId));
  const connectionPhase = useRemoteEnvironmentRuntime(environmentId)?.connectionState ?? null;
  const loadCatalog = useAtomCommand(serverEnvironment.loadProviderCatalog, {
    reportFailure: false,
  });
  const streamKey = useMemo(
    () =>
      JSON.stringify(
        streamConfig?.providers.map((provider) => [
          provider.instanceId,
          providerStreamSignature(provider),
        ]) ?? null,
      ),
    [streamConfig],
  );
  useEffect(() => {
    if (environmentId === null || connectionPhase !== "connected") return;
    const streamProviders = registry.get(
      serverEnvironment.configStreamValueAtom(environmentId),
    )?.providers;
    if (streamProviders === undefined) return;
    const catalogAtom = serverEnvironment.providerCatalogAtom(environmentId);
    if (!providerCatalogNeedsLoad(streamProviders, registry.get(catalogAtom))) return;
    let cancelled = false;
    void loadCatalog({ environmentId, input: { usageLimitsCommand: true } }).then((result) => {
      if (cancelled || result._tag !== "Success") return;
      registry.set(catalogAtom, providerCatalogSnapshot(streamProviders, result.value));
    });
    return () => {
      cancelled = true;
    };
    // streamKey stands in for the stream providers: the effect re-checks them
    // from the registry whenever their signatures change.
  }, [environmentId, connectionPhase, streamKey, loadCatalog, registry]);
}
