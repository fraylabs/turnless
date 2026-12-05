// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)

/** Browser and account restrictions passed from an agent run to its tool handlers. */
export interface BrowserAccessHolds {
  readonly sites?: ReadonlyArray<string>;
  readonly vaultPaths?: ReadonlyArray<string>;
}

/** A missing site list leaves the seat's existing site grants in effect. */
export const holdsSite = (holds: BrowserAccessHolds | undefined, site: string): boolean =>
  holds?.sites === undefined || holds.sites.includes(site);

/** A trailing slash holds descendants of a vault folder. */
export const holdsVaultPath = (holds: BrowserAccessHolds | undefined, path: string): boolean =>
  holds?.vaultPaths === undefined ||
  holds.vaultPaths.some((held) => (held.endsWith("/") ? path.startsWith(held) : path === held));

export const chromeRunHoldRequired = "chrome_run_hold_required";
export const chromeRunHoldRefusal =
  "This agent run must hold the Chrome site or account before using private Chrome input.";
