import type { ServerProvider } from "@t3tools/contracts";

/**
 * The full catalog as loaded for one environment, with the lean stream's
 * signature per instance at the moment the load started. The overlay only
 * applies an instance's details while the stream still matches that signature,
 * so a stream update that changes an instance's models or commands shows the
 * stream's data until the catalog is reloaded.
 */
export interface ProviderCatalogSnapshot {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly signatures: Readonly<Record<string, string>>;
}

/**
 * What the lean stream carries for an instance: model slugs and names (or the
 * total model count when the list is trimmed), command names, and per-workspace
 * command names. A model refresh or an added or removed command changes it.
 */
export function providerStreamSignature(provider: ServerProvider): string {
  // A lazy-catalog instance sends only its default and selected models, so
  // the selection changes this list without changing the instance. Its total
  // count stands in for the list then.
  const trimmed = provider.modelCount !== undefined && provider.modelCount > provider.models.length;
  return JSON.stringify([
    trimmed
      ? ["count", provider.modelCount]
      : provider.models.map((model) => [model.slug, model.name]),
    provider.slashCommands.map((command) => command.name),
    (provider.workspaceSnapshots ?? []).map((snapshot) => [
      snapshot.cwd,
      snapshot.slashCommands.map((command) => command.name),
    ]),
  ]);
}

/**
 * Pairs a freshly loaded catalog with the stream providers that were current
 * when the load began.
 */
export function providerCatalogSnapshot(
  streamProviders: ReadonlyArray<ServerProvider>,
  loaded: ReadonlyArray<ServerProvider>,
): ProviderCatalogSnapshot {
  return {
    providers: loaded,
    signatures: Object.fromEntries(
      streamProviders.map((provider) => [provider.instanceId, providerStreamSignature(provider)]),
    ),
  };
}

/**
 * True when the catalog must be (re)loaded: none is loaded yet, an instance was
 * added or removed, or an instance has a different signature from the one the
 * catalog was loaded against.
 */
export function providerCatalogNeedsLoad(
  streamProviders: ReadonlyArray<ServerProvider>,
  snapshot: ProviderCatalogSnapshot | null,
): boolean {
  if (snapshot === null) return true;
  if (Object.keys(snapshot.signatures).length !== streamProviders.length) return true;
  return streamProviders.some(
    (provider) => snapshot.signatures[provider.instanceId] !== providerStreamSignature(provider),
  );
}

/**
 * Lazy-catalog clients get slash-command names and minimal models in the config
 * stream. For each instance whose stream data still matches the catalog's
 * signature, the catalog's slash-command details and model entries replace the
 * lean ones. Live status and everything else stay as the stream last sent them.
 *
 * A null catalog, a provider the catalog has no entry for, or an instance whose
 * stream data has changed since the load is returned as is.
 */
export function overlayProviderCatalog(
  providers: ReadonlyArray<ServerProvider>,
  catalog: ProviderCatalogSnapshot | null,
): ReadonlyArray<ServerProvider> {
  if (catalog === null) return providers;
  return providers.map((provider) => {
    const detailed = catalog.providers.find(
      (candidate) => candidate.instanceId === provider.instanceId,
    );
    if (!detailed) return provider;
    if (catalog.signatures[provider.instanceId] !== providerStreamSignature(provider)) {
      return provider;
    }
    return {
      ...provider,
      slashCommands: detailed.slashCommands,
      models: detailed.models,
      ...(provider.workspaceSnapshots === undefined
        ? {}
        : {
            workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) => {
              const full = detailed.workspaceSnapshots?.find(
                (candidate) => candidate.cwd === snapshot.cwd,
              );
              return full ? { ...snapshot, slashCommands: full.slashCommands } : snapshot;
            }),
          }),
    };
  });
}
