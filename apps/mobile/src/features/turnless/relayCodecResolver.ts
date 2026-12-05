// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
} from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";

import { reportFault } from "../../lib/faults";
import { accountsBaseUrl } from "../account/accountClient";
import { currentAccountSession, ensureAccountSessionLoaded } from "../account/useAccountSession";
import { deviceRandomBytes } from "./deviceRandom";
import { loadOrCreatePhoneIdentity } from "./phoneIdentityStore";
import { phoneIdOf } from "./phoneKeys";
import { deriveRelayKey, openRelayBytes, sealRelayBytes } from "./relayCodec";
import { fetchVerifiedRelayKeys } from "./relayKeys";
import {
  relaySlugOfUrl,
  rememberRelayRoute,
  type RelayRoute,
  verifiedRelayRoute,
} from "./relayRoutes";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const reportedRelayFaults = new Set<string>();

/**
 * Tells the fault collector why this phone could not reach a Mac over the relay. These failures are
 * handled, so nothing else reports them. Each distinct cause is sent once per run: a connection that
 * keeps retrying would otherwise use up the run's reports.
 */
export const reportRelayFault = (error: unknown, where: string): void => {
  const cause = `${where}: ${error instanceof Error ? error.message : String(error)}`;
  if (reportedRelayFaults.has(cause)) return;
  reportedRelayFaults.add(cause);
  reportFault(error, where);
};

/** The saved sign-in, read from the device first: a connection can start before any screen has read it. */
const signedInSession = async () => {
  await ensureAccountSessionLoaded();
  const session = currentAccountSession();
  if (session === null) {
    throw new ConnectionBlockedError({
      reason: "authentication",
      detail: "Sign in to Turnless to reach this Mac.",
    });
  }
  return session;
};

const resolveRelayRoute = async (slug: string): Promise<RelayRoute> => {
  const session = await signedInSession();
  const keys = await fetchVerifiedRelayKeys({
    baseUrl: accountsBaseUrl(),
    sessionToken: session.session,
  });
  const verified = keys.find((key) => key.relaySlug === slug);
  if (!verified) {
    throw new ConnectionBlockedError({
      reason: "authentication",
      detail:
        "This Mac isn't on the account this phone is signed in to. Sign in to Turnless on the Mac and on this phone with the same account.",
    });
  }
  const identity = await loadOrCreatePhoneIdentity();
  const route = {
    key: deriveRelayKey(identity.x25519Private, verified.x25519Public),
    phoneId: phoneIdOf(identity),
  };
  rememberRelayRoute(slug, route);
  return route;
};

/** The route to a Mac by slug, from its verified relay key. Cached once it has been verified. */
export const relayRouteForSlug = async (slug: string): Promise<RelayRoute> => {
  const cached = verifiedRelayRoute(slug);
  if (cached) return cached;
  try {
    return await resolveRelayRoute(slug);
  } catch (error) {
    reportRelayFault(error, "relay route");
    throw error;
  }
};

/**
 * The frame codec for a socket, from its address. A Mac reached at its relay address gets the codec
 * for its own key; any other address gets none and goes out as it is. Resolving the route here also
 * means the socket carries the phone ID when it opens.
 */
export const relayCodecForSocketUrl = (socketUrl: string) =>
  Effect.tryPromise({
    try: async () => {
      const slug = relaySlugOfUrl(socketUrl);
      if (slug === undefined) return undefined;
      const { key } = await relayRouteForSlug(slug);
      return {
        seal: (plaintext: string) =>
          decoder.decode(sealRelayBytes(key, encoder.encode(plaintext), deviceRandomBytes)),
        open: (sealed: string) => decoder.decode(openRelayBytes(key, encoder.encode(sealed))),
      };
    },
    catch: (error): ConnectionAttemptError =>
      error instanceof ConnectionBlockedError || error instanceof ConnectionTransientError
        ? error
        : new ConnectionTransientError({
            reason: "relay-unavailable",
            detail:
              error instanceof Error ? error.message : "Couldn't set up the relay connection.",
          }),
  });
