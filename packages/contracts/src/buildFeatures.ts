// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Replaced by the bundler from the selected brand profile; never read from a runtime environment.
declare const __TURNLESS_SUBSCRIPTION_POOLING__: boolean;
export const SUBSCRIPTION_POOLING_INCLUDED =
  typeof __TURNLESS_SUBSCRIPTION_POOLING__ === "undefined"
    ? true // Unbundled managed development and tests.
    : __TURNLESS_SUBSCRIPTION_POOLING__;

declare const __TURNLESS_DEV_OPEN_MCP__: boolean;
// Dev-only open MCP (act as a named thread without a token). Compiled out of every build whose
// brand profile does not set devOpenMcp. Unbundled development and tests keep it available,
// still gated at runtime by TURNLESS_DEV_OPEN_MCP.
export const DEV_OPEN_MCP_INCLUDED =
  typeof __TURNLESS_DEV_OPEN_MCP__ === "undefined"
    ? true // Unbundled managed development and tests.
    : __TURNLESS_DEV_OPEN_MCP__;

export interface TurnlessBuildDomains {
  readonly accounts?: string;
  readonly site: string;
  readonly relay: string;
  readonly updates: string;
}
declare const __TURNLESS_DOMAINS__: TurnlessBuildDomains;
// The brand's hostnames. Unbundled development and tests have no hosted service defaults.
export const TURNLESS_DOMAINS: TurnlessBuildDomains =
  typeof __TURNLESS_DOMAINS__ === "undefined"
    ? { site: "", relay: "", updates: "" }
    : __TURNLESS_DOMAINS__;

declare const __TURNLESS_GOOGLE_DESKTOP_CLIENT__: string;
// The Google Desktop OAuth client as JSON {"clientId","clientSecret"}, taken from the vault at build
// time by turnless/build.mjs. Empty when the build has none; sign-in then reports it as unconfigured.
// Google treats a Desktop client secret as public, since it ships in the app.
export const GOOGLE_DESKTOP_CLIENT_JSON: string =
  typeof __TURNLESS_GOOGLE_DESKTOP_CLIENT__ === "undefined" ? "" : __TURNLESS_GOOGLE_DESKTOP_CLIENT__;
