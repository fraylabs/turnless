// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { readTurnlessBrand } from "./turnless-brand.ts";

// Build identity flags. Each is a plain boolean from the selected brand profile
// (TURNLESS_BRAND), and both are forced off for updater QA builds.
export interface TurnlessBuildIdentity {
  readonly subscriptionPoolingIncluded?: boolean;
  readonly devOpenMcp?: boolean;
  readonly internalTools?: boolean;
  readonly domains?: { readonly site: string; readonly relay: string; readonly updates: string };
}

export interface TurnlessBuildFeatures {
  readonly subscriptionPoolingIncluded: boolean;
  readonly devOpenMcp: boolean;
  readonly internalTools: boolean;
}

export function subscriptionPoolingIncluded(
  identity: { readonly subscriptionPoolingIncluded?: boolean },
  qa = false,
): boolean {
  return !qa && identity.subscriptionPoolingIncluded === true;
}

export function devOpenMcpIncluded(
  identity: { readonly devOpenMcp?: boolean },
  qa = false,
): boolean {
  return !qa && identity.devOpenMcp === true;
}

// The company's own machinery (remote machine, delegated accounts, credential filling, Mac
// window control, phone relay, extra providers and packs). On unless a brand profile turns it
// off; the public profile does, so strangers never see tools that need our setup.
export function internalToolsIncluded(identity: { readonly internalTools?: boolean }, qa = false) {
  return !qa && identity.internalTools !== false;
}

export function turnlessBuildFeatures(
  identity: TurnlessBuildIdentity,
  qa = false,
): TurnlessBuildFeatures {
  return {
    subscriptionPoolingIncluded: subscriptionPoolingIncluded(identity, qa),
    devOpenMcp: devOpenMcpIncluded(identity, qa),
    internalTools: internalToolsIncluded(identity, qa),
  };
}

export function turnlessDefinesForBrand(
  identity: TurnlessBuildIdentity,
  qa = false,
  googleDesktopClientJson = "",
) {
  const features = turnlessBuildFeatures(identity, qa);
  return {
    __TURNLESS_SUBSCRIPTION_POOLING__: JSON.stringify(features.subscriptionPoolingIncluded),
    __TURNLESS_DEV_OPEN_MCP__: JSON.stringify(features.devOpenMcp),
    __TURNLESS_INTERNAL_TOOLS__: JSON.stringify(features.internalTools),
    // Set by turnless/build.mjs from the vault; empty means no Google Desktop client in this build.
    __TURNLESS_GOOGLE_DESKTOP_CLIENT__: JSON.stringify(googleDesktopClientJson),
    // Only brand-built bundles carry domains; unbundled tests use the contracts default.
    ...(identity.domains ? { __TURNLESS_DOMAINS__: JSON.stringify(identity.domains) } : {}),
  };
}

export const turnlessBuildDefines = turnlessDefinesForBrand(
  readTurnlessBrand(),
  process.env.TURNLESS_UPDATE_QA === "1",
  process.env.TURNLESS_GOOGLE_DESKTOP_CLIENT ?? "",
);

export function assertTurnlessBuildIdentity(stamp: string, expected: TurnlessBuildFeatures): void {
  // Exact compiler stamp; reject stale bundles and missing/non-boolean flags.
  if (stamp !== JSON.stringify(expected))
    throw new Error(
      "Compiled Turnless build identity does not match this brand; rebuild server and renderer.",
    );
}

export function turnlessBuildStampPlugin(
  identity: TurnlessBuildIdentity = readTurnlessBrand(),
  qa = process.env.TURNLESS_UPDATE_QA === "1",
) {
  const compiledFeatureStamp = JSON.stringify(turnlessBuildFeatures(identity, qa));
  return {
    name: "turnless-compiled-feature-stamp",
    generateBundle(this: {
      emitFile: (file: { type: "asset"; fileName: string; source: string }) => unknown;
    }) {
      this.emitFile({
        type: "asset",
        fileName: "turnless-build-features.json",
        source: compiledFeatureStamp,
      });
    },
  };
}

export const TURNLESS_SOURCEMAP_MODES = ["hidden", "inline", "none"] as const;
export type TurnlessSourcemapMode = (typeof TURNLESS_SOURCEMAP_MODES)[number];

// Turnless builds ship no source maps or sources. "hidden" writes maps next to the
// build output for private stack decoding without a sourceMappingURL comment; the
// packaged-app leak check then keeps them out of the app. "inline" and "none" are
// accepted for private debugging; "inline" will fail the packaged-app leak check.
// Plain (non-Turnless) builds return undefined so each config keeps its existing default.
export function turnlessSourcemapMode(
  env: Readonly<Record<string, string | undefined>> = process.env,
): TurnlessSourcemapMode | undefined {
  const requested = env.TURNLESS_SOURCEMAPS?.trim();
  if (requested) {
    if (!(TURNLESS_SOURCEMAP_MODES as readonly string[]).includes(requested))
      throw new Error(
        `TURNLESS_SOURCEMAPS must be one of ${TURNLESS_SOURCEMAP_MODES.join(", ")}; got "${requested}".`,
      );
    return requested as TurnlessSourcemapMode;
  }
  return env.TURNLESS_BUILD === "1" ? "hidden" : undefined;
}

// Maps a Turnless sourcemap mode onto the vite/rolldown `sourcemap` option.
export function turnlessViteSourcemap(
  mode: TurnlessSourcemapMode | undefined,
): boolean | "hidden" | "inline" | undefined {
  if (mode === undefined) return undefined;
  return mode === "none" ? false : mode;
}
