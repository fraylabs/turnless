import turnlessBrand from "../../../turnless/modules/branding/brand.json" with { type: "json" };
import type { DesktopAppBranding } from "@t3tools/contracts";
import { formatAppDisplayName } from "./branding.logic";

function readInjectedDesktopAppBranding(): DesktopAppBranding | null {
  if (typeof window === "undefined") {
    return null;
  }

  return window.desktopBridge?.getAppBranding?.() ?? null;
}

/** Build-time product boundary: upstream T3 retains its coding controls. */
export const IS_TURNLESS_BUILD = import.meta.env.VITE_TURNLESS_BUILD === "1";

export function turnlessAccountsConfigured(): boolean {
  return Boolean(turnlessBrand.domains.accounts);
}

const injectedDesktopAppBranding = readInjectedDesktopAppBranding();
const hostedAppChannel = import.meta.env.VITE_HOSTED_APP_CHANNEL?.trim().toLowerCase();

export const HOSTED_APP_CHANNEL =
  hostedAppChannel === "latest" || hostedAppChannel === "nightly" ? hostedAppChannel : null;
export const HOSTED_APP_CHANNEL_LABEL =
  HOSTED_APP_CHANNEL === "nightly" ? "Nightly" : HOSTED_APP_CHANNEL === "latest" ? "Latest" : null;
export const APP_BASE_NAME =
  injectedDesktopAppBranding?.baseName ??
  (import.meta.env.VITE_TURNLESS_BUILD === "1" ? turnlessBrand.name : "T3 Code");
export const APP_STAGE_LABEL =
  APP_BASE_NAME === turnlessBrand.name
    ? "Latest"
    : (injectedDesktopAppBranding?.stageLabel ??
      HOSTED_APP_CHANNEL_LABEL ??
      (import.meta.env.DEV ? "Dev" : "Alpha"));
export const APP_DISPLAY_NAME =
  APP_BASE_NAME === turnlessBrand.name
    ? turnlessBrand.name
    : (injectedDesktopAppBranding?.displayName ??
      formatAppDisplayName({ baseName: APP_BASE_NAME, stageLabel: APP_STAGE_LABEL }));
export const APP_VERSION = import.meta.env.APP_VERSION || "0.0.0";
