import type { ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  overlayProviderCatalog,
  providerCatalogNeedsLoad,
  providerCatalogSnapshot,
} from "./providerCatalog.ts";

function provider(overrides: Partial<ServerProvider> & { instanceId: string }): ServerProvider {
  return {
    driver: "claudeAgent",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-04-11T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  } as unknown as ServerProvider;
}

describe("overlayProviderCatalog", () => {
  const lean = provider({
    instanceId: "claude",
    slashCommands: [{ name: "review" }],
    models: [{ slug: "opus", name: "Opus", isCustom: false, capabilities: null }],
    workspaceSnapshots: [{ cwd: "/repo", skills: [], slashCommands: [{ name: "review" }] }],
    status: "ready",
  } as unknown as Partial<ServerProvider> & { instanceId: string });

  const full = provider({
    instanceId: "claude",
    slashCommands: [{ name: "review", description: "Review the change." }],
    models: [
      {
        slug: "opus",
        name: "Opus",
        isCustom: false,
        capabilities: { reasoningEffortLevels: [] },
      },
    ],
    workspaceSnapshots: [
      { cwd: "/repo", skills: [], slashCommands: [{ name: "review", description: "Full." }] },
    ],
  } as unknown as Partial<ServerProvider> & { instanceId: string });

  it("returns the providers unchanged when no catalog is loaded", () => {
    expect(overlayProviderCatalog([lean], null)).toEqual([lean]);
  });

  it("takes slash commands, models and snapshot commands from the catalog", () => {
    const [merged] = overlayProviderCatalog([lean], providerCatalogSnapshot([lean], [full]));
    expect(merged?.slashCommands).toEqual(full.slashCommands);
    expect(merged?.models).toEqual(full.models);
    expect(merged?.workspaceSnapshots?.[0]?.slashCommands).toEqual([
      { name: "review", description: "Full." },
    ]);
    expect(merged?.status).toBe("ready");
  });

  it("keeps the stream's providers that the catalog does not cover", () => {
    const other = provider({ instanceId: "codex", slashCommands: [{ name: "x" }] } as never);
    expect(overlayProviderCatalog([other], providerCatalogSnapshot([other], []))).toEqual([other]);
  });

  it("keeps the stream's lean data for an instance whose models changed after the load", () => {
    const snapshot = providerCatalogSnapshot([lean], [full]);
    const refreshed = {
      ...lean,
      models: [{ slug: "sonnet", name: "Sonnet", isCustom: false, capabilities: null }],
    } as unknown as ServerProvider;
    expect(overlayProviderCatalog([refreshed], snapshot)).toEqual([refreshed]);
  });
});

describe("providerCatalogNeedsLoad", () => {
  const lean = provider({
    instanceId: "claude",
    models: [{ slug: "opus", name: "Opus", isCustom: false, capabilities: null }],
  } as unknown as Partial<ServerProvider> & { instanceId: string });

  it("needs a load when nothing is loaded yet", () => {
    expect(providerCatalogNeedsLoad([lean], null)).toBe(true);
  });

  it("does not reload while the stream's providers match the loaded catalog", () => {
    const snapshot = providerCatalogSnapshot([lean], [lean]);
    expect(providerCatalogNeedsLoad([lean], snapshot)).toBe(false);
  });

  it("reloads when an instance is added", () => {
    const snapshot = providerCatalogSnapshot([lean], [lean]);
    const added = provider({ instanceId: "codex" } as never);
    expect(providerCatalogNeedsLoad([lean, added], snapshot)).toBe(true);
  });

  it("reloads when an instance is removed", () => {
    const other = provider({ instanceId: "codex" } as never);
    const snapshot = providerCatalogSnapshot([lean, other], [lean, other]);
    expect(providerCatalogNeedsLoad([lean], snapshot)).toBe(true);
  });

  it("holds the catalog when the selected model changes on a capped instance", () => {
    const capped = (selected: string) =>
      ({
        ...lean,
        modelCount: 470,
        models: [
          { slug: selected, name: selected, isCustom: false, capabilities: null },
          {
            slug: "default",
            name: "Default",
            isCustom: false,
            isDefault: true,
            capabilities: null,
          },
        ],
      }) as unknown as ServerProvider;
    const snapshot = providerCatalogSnapshot([capped("a")], [lean]);
    expect(providerCatalogNeedsLoad([capped("b")], snapshot)).toBe(false);
    expect(providerCatalogNeedsLoad([capped("a")], snapshot)).toBe(false);
  });

  it("reloads when the total model count of a capped instance changes", () => {
    const capped = (count: number) =>
      ({
        ...lean,
        modelCount: count,
        models: [{ slug: "default", name: "Default", isCustom: false, capabilities: null }],
      }) as unknown as ServerProvider;
    const snapshot = providerCatalogSnapshot([capped(470)], [lean]);
    expect(providerCatalogNeedsLoad([capped(471)], snapshot)).toBe(true);
  });

  it("reloads when an instance's models are refreshed", () => {
    const snapshot = providerCatalogSnapshot([lean], [lean]);
    const refreshed = {
      ...lean,
      models: [{ slug: "opus-5", name: "Opus 5", isCustom: false, capabilities: null }],
    } as unknown as ServerProvider;
    expect(providerCatalogNeedsLoad([refreshed], snapshot)).toBe(true);
  });
});
