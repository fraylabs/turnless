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
import {
  deriveRelayKey,
  finishRelaySession,
  openRelayBytes,
  type RelaySessionPurpose,
  sealRelayBytes,
  startRelaySession,
} from "./relayCodec";
import { fetchVerifiedRelayKeys } from "./relayKeys";
import {
  forgetRelayRoute,
  knownRelayPairing,
  PHONE_ID_HEADER,
  RELAY_SESSION_PATH,
  type RelayPairing,
  rememberRelayPairing,
  relayOriginOfUrl,
  relaySlugOfUrl,
  rememberRelayRoute,
  type RelayRoute,
  relayRouteHeaders,
  relayWebSocket,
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

/** What the Mac answers itself for a path it does not carry: an older Turnless says this for the session path. */
const MAC_OWN_404 = "not-available-remotely";

const isMacOwn404 = async (response: Response): Promise<boolean> => {
  try {
    const body = (await response.json()) as { readonly error?: unknown } | null;
    return body?.error === MAC_OWN_404;
  } catch {
    return false;
  }
};

/** Why the Mac or the relay did not start a session, for callers that tell the user more. */
export interface RelaySessionRefusal {
  /** The HTTP status, or 0 when nothing came back. */
  readonly status: number;
  /** The 404 came from the Mac itself: its Turnless is older than sessions. */
  readonly macOwn404: boolean;
  /** An answer came back and did not check out. */
  readonly badAnswer: boolean;
  readonly cause?: unknown;
}

const refusals = new WeakMap<object, RelaySessionRefusal>();

/** The refusal behind an error from relayRouteForSlug, when the session itself was refused. */
export const relaySessionRefusal = (error: unknown): RelaySessionRefusal | undefined =>
  typeof error === "object" && error !== null ? refusals.get(error) : undefined;

const refused = <E extends object>(error: E, refusal: RelaySessionRefusal): E => {
  refusals.set(error, refusal);
  return error;
};

/** The relay's own 404: it does not carry this Mac now. Not a fault. */
const isRelayNotCarrying = (error: unknown): boolean => {
  const refusal = relaySessionRefusal(error);
  return refusal?.status === 404 && !refusal.macOwn404;
};

/**
 * Agrees a fresh session key with the Mac (relayCodec.ts). The pairing key, from the Mac's verified
 * relay key, is mixed in, so only that Mac can answer; the fresh keys are dropped once it has.
 */
const openRelaySession = async (
  origin: string,
  phoneId: string,
  pairingKey: Uint8Array,
  send: typeof fetch,
  purpose: RelaySessionPurpose,
): Promise<RelayRoute> => {
  const start = startRelaySession(deviceRandomBytes, purpose);
  // Sealed under the pairing key: only this phone can make the Mac start a session for it.
  const body = decoder.decode(
    sealRelayBytes(pairingKey, encoder.encode(JSON.stringify(start.offer)), deviceRandomBytes),
  );
  let response: Response;
  try {
    response = await send(`${origin}${RELAY_SESSION_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", [PHONE_ID_HEADER]: phoneId },
      body,
    });
  } catch (cause) {
    throw refused(
      new ConnectionTransientError({
        reason: "relay-unavailable",
        detail: "Couldn't reach this Mac through the relay.",
      }),
      { status: 0, macOwn404: false, badAnswer: false, cause },
    );
  }
  const status = response.status;
  if (status === 404 && (await isMacOwn404(response))) {
    throw refused(
      new ConnectionBlockedError({
        reason: "unsupported",
        detail: "Update Turnless on this Mac to reach it from this phone.",
      }),
      { status, macOwn404: true, badAnswer: false },
    );
  }
  if (status === 401) {
    throw refused(
      new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "This Mac hasn't linked this phone yet.",
      }),
      { status, macOwn404: false, badAnswer: false },
    );
  }
  if (!response.ok) {
    throw refused(
      new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: `This Mac didn't start a session (status ${status}).`,
      }),
      { status, macOwn404: false, badAnswer: false },
    );
  }
  try {
    const { session, key } = finishRelaySession({
      start,
      pairingKey,
      phoneId,
      answer: await response.json(),
    });
    return { key, session, phoneId };
  } catch (cause) {
    throw refused(
      new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "This Mac's answer did not check out.",
      }),
      { status, macOwn404: false, badAnswer: true, cause },
    );
  }
};

const verifiedPairing = async (slug: string): Promise<RelayPairing> => {
  const known = knownRelayPairing(slug);
  if (known) return known;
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
  const pairing = {
    phoneId: phoneIdOf(identity),
    key: deriveRelayKey(identity.x25519Private, verified.x25519Public),
  };
  rememberRelayPairing(slug, pairing);
  return pairing;
};

const startRoute = async (
  slug: string,
  origin: string,
  send: typeof fetch,
  purpose: RelaySessionPurpose,
): Promise<RelayRoute> => {
  const pairing = await verifiedPairing(slug);
  try {
    return await openRelaySession(origin, pairing.phoneId, pairing.key, send, purpose);
  } catch (error) {
    forgetRelayRoute(slug);
    throw error;
  }
};

/** The requests' handshake in progress, by slug, so requests made together share one. */
const startingBySlug = new Map<string, Promise<RelayRoute>>();

const requestRoute = (slug: string, origin: string, send: typeof fetch): Promise<RelayRoute> => {
  const cached = verifiedRelayRoute(slug);
  if (cached) return Promise.resolve(cached);
  const starting = startingBySlug.get(slug);
  if (starting) return starting;
  const started = startRoute(slug, origin, send, "http")
    .then((route) => {
      rememberRelayRoute(slug, route);
      return route;
    })
    .finally(() => {
      startingBySlug.delete(slug);
    });
  startingBySlug.set(slug, started);
  return started;
};

/**
 * The route to a Mac by slug, reached at origin (https://<slug>-m.<zone>). Requests share one
 * session, for a while or until it stops working. `socket` starts a session of the caller's own for
 * one WebSocket, which the Mac takes for nothing else, and leaves the requests' session alone.
 * `send` defaults to fetch.
 */
export const relayRouteForSlug = async (
  slug: string,
  origin: string,
  options: { readonly socket?: boolean; readonly send?: typeof fetch } = {},
): Promise<RelayRoute> => {
  const send = options.send ?? ((input, init) => fetch(input, init));
  try {
    return await (options.socket
      ? startRoute(slug, origin, send, "ws")
      : requestRoute(slug, origin, send));
  } catch (error) {
    if (!isRelayNotCarrying(error)) reportRelayFault(error, "relay route");
    throw error;
  }
};

/**
 * The frame codec for a socket, from its address. A Mac reached at its relay address gets a fresh
 * session and the codec for its key; any other address gets none and goes out as it is. The codec
 * opens its own socket, so the socket carries the phone ID and that same session when it opens.
 */
export const relayCodecForSocketUrl = (socketUrl: string) =>
  Effect.tryPromise({
    try: async () => {
      const slug = relaySlugOfUrl(socketUrl);
      if (slug === undefined) return undefined;
      const route = await relayRouteForSlug(slug, relayOriginOfUrl(socketUrl), { socket: true });
      const { key } = route;
      const headers = relayRouteHeaders(route);
      return {
        seal: (plaintext: string) =>
          decoder.decode(sealRelayBytes(key, encoder.encode(plaintext), deviceRandomBytes)),
        open: (sealed: string) => decoder.decode(openRelayBytes(key, encoder.encode(sealed))),
        // The socket carries this route's own session, never whatever another socket set up since.
        webSocketConstructor: (url: string, protocols?: string | Array<string>) =>
          relayWebSocket(url, protocols, headers),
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
