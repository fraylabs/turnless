// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - Build-time brand selection, read by Node scripts and Vite configs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// Brand profiles (turnless/brands/<id>.json) are chosen at build time with TURNLESS_BRAND.
// Source runs and tests use turnless/modules/branding/brand.json, with no hosted service defaults.

const repoRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../..",
);
export const TURNLESS_BRANDS_DIR = NodePath.join(repoRoot, "turnless/brands");
export const TURNLESS_DEFAULT_BRAND_PATH = NodePath.join(
  repoRoot,
  "turnless/modules/branding/brand.json",
);

export interface TurnlessBrand {
  readonly id: string;
  readonly name: string;
  readonly productName: string;
  readonly packageName: string;
  readonly description: string;
  readonly author: string;
  readonly copyright: string;
  readonly appId: string;
  readonly artifactName: string;
  readonly macIcon: string;
  readonly webIcons: Readonly<Record<string, string>>;
  readonly subscriptionPoolingIncluded: boolean;
  readonly subscriptionPoolingDefault: boolean;
  readonly updateFeed: boolean;
  readonly devOpenMcp: boolean;
  /** False hides the company's own machinery from this build; absent means included. */
  readonly internalTools?: boolean;
  /** The per-workspace folder Turnless creates in a company's repos, such as ".turnless". */
  readonly workspaceDirName: string;
  /** Hostnames this build talks to: the product site, the relay and the update feed. */
  readonly domains: TurnlessBrandDomains;
}

export interface TurnlessBrandDomains {
  readonly accounts: string;
  readonly site: string;
  readonly relay: string;
  readonly updates: string;
}

export function turnlessBrandIds(brandsDir = TURNLESS_BRANDS_DIR): string[] {
  return NodeFS.readdirSync(brandsDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length))
    .sort();
}

export function resolveTurnlessBrandPath(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const external = environment.TURNLESS_BRAND_FILE?.trim();
  if (external) {
    if (!NodePath.isAbsolute(external) || !NodeFS.statSync(external).isFile())
      throw new Error("TURNLESS_BRAND_FILE must be an absolute path to a JSON brand file.");
    return external;
  }
  if (environment.TURNLESS_BUILD !== "1") return TURNLESS_DEFAULT_BRAND_PATH;
  const brand = environment.TURNLESS_BRAND?.trim() ?? "";
  const ids = turnlessBrandIds();
  if (brand.length === 0)
    throw new Error(
      `Building without a brand is an error: set TURNLESS_BRAND to one of ${ids.join(", ")}.`,
    );
  if (!ids.includes(brand))
    throw new Error(`Unknown TURNLESS_BRAND "${brand}"; expected one of ${ids.join(", ")}.`);
  return NodePath.join(TURNLESS_BRANDS_DIR, `${brand}.json`);
}

export function readTurnlessBrand(path: string = resolveTurnlessBrandPath()): TurnlessBrand {
  return JSON.parse(NodeFS.readFileSync(path, "utf8")) as TurnlessBrand;
}

// Matches the brand import as written in source (relative from any depth, or absolute), so
// the alias replaces the whole specifier with the selected profile.
const DEFAULT_BRAND_IMPORT = /^(?:(?:\.{1,2}\/)+|\/.*\/)turnless\/modules\/branding\/brand\.json$/;

export function turnlessBrandAlias(
  environment: Readonly<Record<string, string | undefined>> = process.env,
) {
  return { find: DEFAULT_BRAND_IMPORT, replacement: resolveTurnlessBrandPath(environment) };
}

// `vp pack` builds ignore top-level `resolve.alias`, so pack entries get the same mapping
// as a resolve plugin.
export function turnlessBrandPlugin(
  environment: Readonly<Record<string, string | undefined>> = process.env,
) {
  const brandPath = resolveTurnlessBrandPath(environment);
  return {
    name: "turnless-brand-profile",
    enforce: "pre" as const,
    resolveId: {
      order: "pre" as const,
      handler(source: string) {
        return DEFAULT_BRAND_IMPORT.test(source) ? brandPath : null;
      },
    },
  };
}
