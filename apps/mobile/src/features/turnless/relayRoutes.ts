// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)

/**
 * Relay routes for one Mac. A route is the AES key shared with that Mac's verified relay key and the
 * phone's ID. Kept apart from the account lookups so the transports can use it without loading them.
 */

/** The relay host a Mac is reached at: <slug>-m.<zone>. */
const RELAY_HOST_PATTERN = /^([a-z2-9]{12})-m\./;

export interface RelayRoute {
  readonly key: Uint8Array;
  readonly phoneId: string;
}

/** The slug in a relay URL's host, or undefined when the URL is not a relay host. */
export const relaySlugOfUrl = (url: string | URL): string | undefined =>
  RELAY_HOST_PATTERN.exec(new URL(url).hostname)?.[1];

const routesBySlug = new Map<string, RelayRoute>();

/** Remembers a route once its Mac's key has verified. */
export const rememberRelayRoute = (slug: string, route: RelayRoute): void => {
  routesBySlug.set(slug, route);
};

/** The route for a slug already verified in this run, for transports that must answer synchronously. */
export const verifiedRelayRoute = (slug: string): RelayRoute | undefined => routesBySlug.get(slug);

/** Drops a route after the Mac stops opening under it, so the next request verifies the key again. */
export const forgetRelayRoute = (slug: string): void => {
  routesBySlug.delete(slug);
};
