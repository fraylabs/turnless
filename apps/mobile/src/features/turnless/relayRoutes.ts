// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)

/**
 * Relay routes for one Mac. A route is the session key agreed with that Mac (relayCodec.ts), the
 * session's name and the phone's ID. Kept apart from the account lookups so the transports can use
 * it without loading them.
 */

/** Must match PHONE_ID_HEADER in apps/server/src/turnless/relayConnector.ts. */
export const PHONE_ID_HEADER = "x-turnless-phone-id";
/** Must match RELAY_SESSION_HEADER in apps/server/src/turnless/relaySession.ts. */
export const RELAY_SESSION_HEADER = "x-turnless-e2e-session";
/** Must match RELAY_SESSION_PATH in apps/server/src/turnless/relaySession.ts. */
export const RELAY_SESSION_PATH = "/turnless-e2e/v2/session";

/** The relay host a Mac is reached at: <slug>-m.<zone>. */
const RELAY_HOST_PATTERN = /^([a-z2-9]{12})-m\./;

export interface RelayRoute {
  readonly key: Uint8Array;
  readonly session: string;
  readonly phoneId: string;
}

/** The headers every request and WebSocket under a route carries: whose it is, and which session. */
export const relayRouteHeaders = (route: RelayRoute): Record<string, string> => ({
  [PHONE_ID_HEADER]: route.phoneId,
  [RELAY_SESSION_HEADER]: route.session,
});

/** A WebSocket that carries these headers. React Native's takes them as a third option. */
export const relayWebSocket = (
  url: string,
  protocols: string | Array<string> | undefined,
  headers: Record<string, string>,
): globalThis.WebSocket => {
  const WithHeaders = globalThis.WebSocket as unknown as new (
    url: string,
    protocols: string | Array<string> | undefined,
    options: { readonly headers: Record<string, string> },
  ) => globalThis.WebSocket;
  return new WithHeaders(url, protocols, { headers });
};

/** https://<slug>-m.<zone> for any relay address, the WebSocket one included. */
export const relayOriginOfUrl = (url: string | URL): string => `https://${new URL(url).host}`;

/** The slug in a relay URL's host, or undefined when the URL is not a relay host. */
export const relaySlugOfUrl = (url: string | URL): string | undefined =>
  RELAY_HOST_PATTERN.exec(new URL(url).hostname)?.[1];

/**
 * How long requests share one session before the next starts a new one. Well inside the Mac's own
 * limit (RELAY_SESSION_MAX_AGE_MS in relaySession.ts), so a request never meets an expired session.
 */
export const RELAY_ROUTE_MAX_AGE_MS = 60 * 60 * 1000;

const routesBySlug = new Map<string, { readonly route: RelayRoute; readonly at: number }>();

/** The pairing key with a Mac whose relay key verified, and this phone's ID. Sessions start from it. */
export interface RelayPairing {
  readonly phoneId: string;
  readonly key: Uint8Array;
}

const pairingsBySlug = new Map<string, RelayPairing>();

export const rememberRelayPairing = (slug: string, pairing: RelayPairing): void => {
  pairingsBySlug.set(slug, pairing);
};

export const knownRelayPairing = (slug: string): RelayPairing | undefined =>
  pairingsBySlug.get(slug);

/** Remembers a route once its Mac's key has verified. */
export const rememberRelayRoute = (slug: string, route: RelayRoute): void => {
  routesBySlug.set(slug, { route, at: Date.now() });
};

/** The route for a slug already verified in this run, while its session is still young. */
export const verifiedRelayRoute = (slug: string): RelayRoute | undefined => {
  const entry = routesBySlug.get(slug);
  if (!entry) return undefined;
  const age = Date.now() - entry.at;
  if (age < 0 || age >= RELAY_ROUTE_MAX_AGE_MS) {
    routesBySlug.delete(slug);
    return undefined;
  }
  return entry.route;
};

/** Drops a route after the Mac stops opening under it, so the next request verifies the key again. */
export const forgetRelayRoute = (slug: string): void => {
  routesBySlug.delete(slug);
  pairingsBySlug.delete(slug);
};
