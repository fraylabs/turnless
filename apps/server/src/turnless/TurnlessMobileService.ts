// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type {
  TurnlessAccountSignInInput,
  TurnlessAccountSignInResult,
  TurnlessAccountState,
  TurnlessMobileRegisterDeviceInput,
  TurnlessMobileUnregisterDeviceInput,
  TurnlessRemoteAccessStatus,
} from "@t3tools/contracts";
// @effect-diagnostics nodeBuiltinImport:off - opening the user's browser is a macOS shell handoff.
import { spawn } from "node:child_process";
import * as RelayClient from "@t3tools/shared/relayClient";
import type * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as HttpServer from "effect/unstable/http/HttpServer";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { getOrCreateEnvironmentKeyPairFromSecretStore } from "../cloud/environmentKeys.ts";
import { CloudManagedEndpointRuntime } from "../cloud/ManagedEndpointRuntime.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ServerActivation } from "../serverActivation.ts";
import { NOTIFIER_EPOCH, TurnlessHumanService } from "./HumanSnapshotService.ts";
import { createPairingKeys, deriveSharedKey, loadPairingKeys, storePairingKeys, type StoredPairingKeys } from "../../../../turnless/relay/src/e2e.ts";
import { fetchLinkablePhones, type PhoneKeyRecord } from "../../../../turnless/relay/src/phoneKeys.ts";
import {
  accountState,
  liveAccount,
  publishMacRelayKey,
  readAccountsOrigin,
  readGoogleDesktopClient,
  signInFailureReason,
  signInWithAppleInBrowser,
  signInWithGoogleInBrowser,
  startEmailSignIn,
  verifyEmailSignIn,
  type StoredAccount,
} from "./accountSignIn.ts";
import { diffNotifications, sameNotifierState, needsYouCount, type NotifierState } from "./pushNotifications.ts";
import {
  DEFAULT_RELAY_ORIGIN,
  RelayRequestError,
  registerMac,
  relayIdentity,
  requestEndpoint,
  requestTunnel,
  sendPush,
  type RelayIdentity,
} from "./relayClient.ts";
import {
  startRelayConnector,
  type ConnectorState,
  type PairingPass,
  type RelayConnector,
} from "./relayConnector.ts";
import { liveRemoteState, planNeededReason } from "./relayPlan.ts";

/**
 * Turnless Mobile on the Mac: phones register for push (no account), a notifier sends
 * "needs you" and "done" through relay.turnless.sh, and "Reach from anywhere" keeps this
 * Mac's socket to its relay Durable Object open (or, with TURNLESS_REMOTE_MODE=tunnel for
 * internal testing, runs a named Cloudflare tunnel). See turnless/relay/README.md.
 */
export class TurnlessMobile extends Context.Service<
  TurnlessMobile,
  {
    readonly registerDevice: (
      input: TurnlessMobileRegisterDeviceInput,
    ) => Effect.Effect<{ ok: true }>;
    readonly unregisterDevice: (
      input: TurnlessMobileUnregisterDeviceInput,
    ) => Effect.Effect<{ ok: true }>;
    readonly remoteAccess: Effect.Effect<TurnlessRemoteAccessStatus>;
    readonly setRemoteAccess: (enabled: boolean) => Effect.Effect<TurnlessRemoteAccessStatus>;
    /** Links a phone from its signed key under the account. No approve step. */
    readonly linkPhone: (input: {
      readonly phoneId: string;
      readonly publicKey: string;
    }) => Effect.Effect<TurnlessLinkPhoneResult>;
    /** Removes a linked phone; it stays removed until the store is cleared. */
    readonly unlinkPhone: (phoneId: string) => Effect.Effect<TurnlessUnlinkPhoneResult>;
    readonly linkedPhones: Effect.Effect<ReadonlyArray<string>>;
    /** Stores the account this Mac signed in to, then links the phones on it. */
    readonly setAccountSession: (input: StoredAccount) => Effect.Effect<void>;
    /**
     * Sign-in with Google or Apple in the Mac's browser, or with an emailed code. The session is kept as soon as accounts gives it; Reach is
     * turned on and this Mac's relay key published after, so a fault there never undoes the sign-in.
     */
    readonly signInToAccount: (
      input?: TurnlessAccountSignInInput,
    ) => Effect.Effect<TurnlessAccountSignInResult>;
    /** Whether this Mac is signed in, and as whom. */
    readonly account: Effect.Effect<TurnlessAccountState>;
    /** Forgets the account on this Mac. Phones already linked stay until they are removed. */
    readonly signOutOfAccount: Effect.Effect<TurnlessAccountState>;
  }
>()("t3/turnless/TurnlessMobileService/TurnlessMobile") {}

export interface TurnlessLinkPhoneResult {
  readonly linked: boolean;
  readonly reason: string | null;
}

export interface TurnlessUnlinkPhoneResult {
  readonly ok: true;
}

/** Opens a URL in the Mac's default browser. */
const openInBrowser = (url: string) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn("/usr/bin/open", [url], { stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", resolve);
  });

interface StoredLinkedPhones {
  readonly phones: ReadonlyArray<{
    readonly phoneId: string;
    readonly publicKey: string;
    /** The phone has started a relay session, so its pairing key alone no longer opens anything. */
    readonly sessions?: boolean;
  }>;
  readonly removed: ReadonlyArray<string>;
}

interface Device {
  readonly deviceId: string;
  readonly pushToken: string;
  readonly apsEnvironment: "production" | "sandbox";
  readonly label: string | null;
  readonly registeredAt: string;
}

const DEVICES = "turnless-mobile-devices";
const NOTIFIER = "turnless-push-notifier-state";
const REMOTE = "turnless-remote-access";

/** The relay slug is the first label of the Mac's relay host: <slug>-m.<zone>. */
const relaySlugOf = (url: string | null): string | null => {
  if (url === null) return null;
  try {
    return /^([a-z2-9]{12})-m\./.exec(new URL(url).hostname)?.[1] ?? null;
  } catch {
    return null;
  }
};
class RelayKeyPublishFailed extends Data.TaggedError("RelayKeyPublishFailed")<{ readonly cause: unknown }> {}
class AccountSignInAttemptFailed extends Data.TaggedError("AccountSignInAttemptFailed")<{
  readonly cause: unknown;
}> {}

const PAIRING = "turnless-pairing-keys";
const LINKED = "turnless-linked-phones";
const ACCOUNT = "turnless-account-session";
/** Phones on the account are checked this often; a new phone links within this window. */
const ACCOUNT_LINK_INTERVAL = "30 seconds";
/** How a pass given to a phone on the account shows in the Mac's list of pairing links. */
const ACCOUNT_PHONE_LABEL = "Phone on your account";
const NOT_ON_ACCOUNT: PairingPass = { refused: "not-on-account" };
/** A household's phones and iPads, not a fleet. */
const MAX_DEVICES = 10;
/** Same cadence as the human events stream; reads only while a phone is registered. */
const NOTIFY_INTERVAL = "4 seconds";

const failureReason = (error: unknown, signedIn: boolean): string => {
  if (error instanceof RelayRequestError) {
    if (error.status === 402) return planNeededReason(signedIn);
    if (error.code === "tunnels-full")
      return "Reach from anywhere is full for the beta right now. Try again later.";
    if (error.status === 503) return "Reaching your Mac from anywhere isn't available yet.";
    return `The Turnless relay refused the request (${error.code}).`;
  }
  return "Couldn't reach the configured relay. Check this Mac's internet connection.";
};

export const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const environment = yield* ServerEnvironment;
  const human = yield* TurnlessHumanService;
  const endpoint = yield* CloudManagedEndpointRuntime;
  const cloudflared = yield* RelayClient.RelayClient;
  const relayOrigin = yield* Config.string("TURNLESS_RELAY_ORIGIN").pipe(
    Config.withDefault(DEFAULT_RELAY_ORIGIN),
  );
  const remoteMode = yield* Config.string("TURNLESS_REMOTE_MODE").pipe(
    Config.withDefault("relay"),
    Config.map((mode) => (mode === "tunnel" ? ("tunnel" as const) : ("relay" as const))),
  );

  const readJson = <T>(name: string, fallback: T) =>
    secrets.get(name).pipe(
      Effect.map(
        Option.match({
          onNone: () => fallback,
          onSome: (bytes) => {
            try {
              return JSON.parse(new TextDecoder().decode(bytes)) as T;
            } catch {
              return fallback;
            }
          },
        }),
      ),
      Effect.orElseSucceed(() => fallback),
    );
  const writeJson = (name: string, value: unknown) =>
    secrets
      .set(name, new TextEncoder().encode(JSON.stringify(value)))
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("turnless.mobile.persist-failed", { name, cause }),
        ),
      );

  // The relay knows this Mac only by the hash of its public key, never its environment ID.
  const identity = Effect.gen(function* () {
    const keys = yield* getOrCreateEnvironmentKeyPairFromSecretStore(secrets);
    return yield* Effect.promise(() =>
      relayIdentity({
        origin: relayOrigin,
        privateKeyPem: keys.privateKey,
        publicKeyPem: keys.publicKey,
      }),
    );
  });
  const registered = yield* Ref.make(false);
  const ensureRegistered = (id: RelayIdentity) =>
    Ref.get(registered).pipe(
      Effect.flatMap((done) =>
        done
          ? Effect.void
          : Effect.tryPromise(() => registerMac(id)).pipe(
              Effect.andThen(Ref.set(registered, true)),
            ),
      ),
    );

  // Address: a paired Mac gets its relay slug from the app itself, without Reach being on.
  // Allocating only records the address; the connector still starts only when Reach is on.
  const allocateAddress = Effect.gen(function* () {
    if (remoteMode !== "relay" || !relayOrigin.trim()) return;
    const devices = yield* readJson<Device[]>(DEVICES, []);
    if (devices.length === 0) return;
    const current = yield* readJson<{ enabled: boolean; url: string | null }>(REMOTE, {
      enabled: false,
      url: null,
    });
    if (current.url !== null) return;
    const id = yield* identity;
    yield* ensureRegistered(id);
    const endpointInfo = yield* Effect.tryPromise(() => requestEndpoint(id));
    yield* writeJson(REMOTE, { ...current, url: endpointInfo.url });
  }).pipe(Effect.ignore);

  // Devices --------------------------------------------------------------------------

  const registerDevice = (input: TurnlessMobileRegisterDeviceInput) =>
    Effect.gen(function* () {
      const devices = yield* readJson<Device[]>(DEVICES, []);
      const registeredAt = DateTime.formatIso(yield* DateTime.now);
      const next: Device[] = [
        ...devices.filter(
          (device) => device.deviceId !== input.deviceId && device.pushToken !== input.pushToken,
        ),
        {
          deviceId: input.deviceId,
          pushToken: input.pushToken,
          apsEnvironment: input.apsEnvironment,
          label: input.label ?? null,
          registeredAt,
        },
      ].slice(-MAX_DEVICES);
      yield* writeJson(DEVICES, next);
      yield* allocateAddress;
      return { ok: true as const };
    });
  const forget = (predicate: (device: Device) => boolean) =>
    readJson<Device[]>(DEVICES, []).pipe(
      Effect.flatMap((devices) =>
        writeJson(
          DEVICES,
          devices.filter((device) => !predicate(device)),
        ),
      ),
    );
  const unregisterDevice = (input: TurnlessMobileUnregisterDeviceInput) =>
    forget((device) => device.deviceId === input.deviceId).pipe(Effect.as({ ok: true as const }));

  // Notifier -------------------------------------------------------------------------

  let notifierMemory: NotifierState | null | undefined;
  const persistNotifier = (state: NotifierState) => Effect.gen(function* () {
    if (sameNotifierState(notifierMemory, state)) return;
    notifierMemory = state;
    yield* writeJson(NOTIFIER, state).pipe(
      Effect.catchCause((cause) => Effect.logWarning("turnless.mobile.notifier-state-write-failed", { cause })),
    );
  });
  const notifyOnce = Effect.gen(function* () {
    const devices = yield* readJson<Device[]>(DEVICES, []);
    if (devices.length === 0 || !relayOrigin.trim()) return;
    const snapshot = yield* human.snapshot(NOTIFIER_EPOCH).pipe(
      Effect.withSpan("turnless.human.snapshot", {
        attributes: { "caller.type": "heartbeat_internal" },
      }),
    );
    if (snapshot.status !== "ready") return;
    const id = yield* identity;
    const previous = notifierMemory === undefined ? yield* readJson<NotifierState | null>(NOTIFIER, null) : notifierMemory;
    notifierMemory = previous;
    const environmentId = yield* environment.getEnvironmentId;
    const result = diffNotifications(previous, snapshot, environmentId);
    if (result === null) return;
    yield* persistNotifier(result.state);
    const notifications = result.notifications;
    if (notifications.length === 0) return;
    yield* ensureRegistered(id);
    for (const notification of notifications) {
      for (const device of devices) {
        const sent = yield* Effect.tryPromise(() =>
          sendPush(id, {
            deviceToken: device.pushToken,
            environment: device.apsEnvironment,
            title: notification.title,
            data: notification.data,
            collapseId: notification.collapseId,
            badge: needsYouCount(snapshot),
          }),
        ).pipe(Effect.orElseSucceed(() => ({ ok: false, unregistered: false })));
        if (sent.unregistered) yield* forget((known) => known.pushToken === device.pushToken);
      }
    }
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("turnless.mobile.notify-failed", { cause })),
  );

  // Reach from anywhere --------------------------------------------------------------

  // The linked phones are read on each status, so the Ref holds the rest.
  type RemoteState = Omit<TurnlessRemoteAccessStatus, "linkedPhoneIds">;
  const status = yield* Ref.make<RemoteState>({
    enabled: false,
    state: "off",
    url: null,
    reason: null,
  });
  const port = yield* Ref.make<number | null>(null);

  // The relay connector runs outside Effect; its live state colours the reported status.
  let connector: RelayConnector | null = null;
  let connectorState: ConnectorState | null = null;
  // The relay's last word on whether this Mac's account lacks the plan that lets it connect.
  let planNeeded = false;
  const stopConnector = Effect.sync(() => {
    connector?.stop();
    connector = null;
    connectorState = null;
  });
  yield* Effect.addFinalizer(() => stopConnector);
  // This Mac's X25519 key for phone traffic. The private half stays in the secret store and never
  // leaves this Mac; the public half is published under the account as a signed relay key.
  const pairingKeys = Effect.gen(function* () {
    const stored = yield* readJson<StoredPairingKeys | null>(PAIRING, null);
    if (stored) return loadPairingKeys(stored);
    const keys = createPairingKeys();
    yield* writeJson(PAIRING, storePairingKeys(keys));
    return keys;
  });
  const liveStatus = Effect.gen(function* () {
    const next = liveRemoteState({
      current: yield* Ref.get(status),
      connector: connectorState,
      planNeeded,
      signedIn: (yield* readAccount) !== null,
    });
    return {
      ...next,
      linkedPhoneIds: yield* linkedPhones,
    } satisfies TurnlessRemoteAccessStatus;
  });

  // The shared key with each linked phone, by phone ID. The connector seals each phone's traffic
  // with that phone's key only. Rebuilt from the store at startup.
  const linkedKeys = new Map<string, Buffer>();
  // Phones that have started a relay session (relaySession.ts). Kept in the store across restarts.
  const sessionPhones = new Set<string>();
  const sharedWith = (publicKey: string) =>
    pairingKeys.pipe(
      Effect.flatMap((keys) => Effect.try(() => deriveSharedKey(keys.privateKey, publicKey))),
      Effect.catch(() => Effect.succeed(null)),
    );
  const readLinked = readJson<StoredLinkedPhones>(LINKED, { phones: [], removed: [] });
  // The same, but a store that can't be read or parsed fails rather than reading as empty, so a
  // change never writes over phones, marks or removals it could not see.
  const readLinkedStrict = secrets.get(LINKED).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed<StoredLinkedPhones>({ phones: [], removed: [] }),
        onSome: (bytes) =>
          Effect.try(() => {
            const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<StoredLinkedPhones>;
            const phones = parsed.phones ?? [];
            const removed = parsed.removed ?? [];
            if (!Array.isArray(phones) || !Array.isArray(removed))
              throw new Error("The linked phones store is not in its expected shape.");
            return { ...parsed, phones, removed } as StoredLinkedPhones;
          }),
      }),
    ),
  );
  const writeLinked = (value: StoredLinkedPhones) =>
    secrets.set(LINKED, new TextEncoder().encode(JSON.stringify(value)));
  // One change to the linked phones at a time, so no change writes over another.
  const linkedLock = yield* Semaphore.make(1);

  // Links a phone whose signed key the account lists. No approve step: the account session is the
  // trust anchor. A phone the user removed stays unlinked until it is removed from the store.
  const linkPhone = (input: { readonly phoneId: string; readonly publicKey: string }) =>
    Effect.gen(function* () {
      const stored = yield* readLinkedStrict;
      if (stored.removed.includes(input.phoneId))
        return { linked: false, reason: "This phone was removed from this Mac." } satisfies TurnlessLinkPhoneResult;
      const key = yield* sharedWith(input.publicKey);
      if (key === null)
        return { linked: false, reason: "That phone's key is not valid." } satisfies TurnlessLinkPhoneResult;
      const before = stored.phones.find((phone) => phone.phoneId === input.phoneId);
      const phones = [
        ...stored.phones.filter((phone) => phone.phoneId !== input.phoneId),
        {
          phoneId: input.phoneId,
          publicKey: input.publicKey,
          ...(before?.sessions ? { sessions: true } : {}),
        },
      ];
      yield* writeLinked({ ...stored, phones });
      linkedKeys.set(input.phoneId, key);
      if (before?.sessions) sessionPhones.add(input.phoneId);
      yield* Effect.logInfo("turnless.mobile.phone-linked");
      return { linked: true, reason: null } satisfies TurnlessLinkPhoneResult;
    }).pipe(
      linkedLock.withPermits(1),
      // Linked only once saved: a phone held in memory alone would lose its mark on a restart.
      Effect.catch((cause) =>
        Effect.logWarning("turnless.mobile.persist-failed", { name: LINKED, cause }).pipe(
          Effect.as({
            linked: false,
            reason: "This Mac could not save its linked phones.",
          } satisfies TurnlessLinkPhoneResult),
        ),
      ),
    );

  // Removes a phone from this Mac. Its ID is kept so the account's listing doesn't link it again.
  const unlinkPhone = (phoneId: string) =>
    Effect.gen(function* () {
      // Unlinked here at once, whatever the store says; it is saved when the store can be read.
      linkedKeys.delete(phoneId);
      sessionPhones.delete(phoneId);
      const stored = yield* readLinkedStrict.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("turnless.mobile.persist-failed", { name: LINKED, cause }).pipe(
            Effect.as(null),
          ),
        ),
      );
      if (stored !== null) {
        const removed = stored.removed.includes(phoneId) ? stored.removed : [...stored.removed, phoneId];
        yield* writeJson(LINKED, {
          phones: stored.phones.filter((phone) => phone.phoneId !== phoneId),
          removed,
        });
      }
      yield* Effect.logInfo("turnless.mobile.phone-unlinked");
      return { ok: true } satisfies TurnlessUnlinkPhoneResult;
    }).pipe(linkedLock.withPermits(1));

  // Remembers that a phone uses relay sessions, so its pairing key alone stays refused after a
  // restart. True once it is saved; the connector refuses the session otherwise.
  const rememberSessionPhone = (phoneId: string) =>
    Effect.gen(function* () {
      // True only when the store holds the mark: a phone missing from it (its save failed, or the
      // store can't be read) would come back after a restart without it.
      const stored = yield* readLinkedStrict;
      const phone = stored.phones.find((entry) => entry.phoneId === phoneId);
      if (phone === undefined) return false;
      if (!phone.sessions)
        yield* writeLinked({
          ...stored,
          phones: stored.phones.map((entry) =>
            entry.phoneId === phoneId ? { ...entry, sessions: true } : entry,
          ),
        });
      sessionPhones.add(phoneId);
      return true;
    }).pipe(
      linkedLock.withPermits(1),
      Effect.catch((cause) =>
        Effect.logWarning("turnless.mobile.session-phone-store-failed", { cause }).pipe(
          Effect.as(false),
        ),
      ),
    );

  const linkedPhones = readLinked.pipe(Effect.map((stored) => stored.phones.map((phone) => phone.phoneId)));

  // The account this Mac is signed in to, while its session is still good.
  const readAccount = Effect.gen(function* () {
    const stored = yield* readJson<StoredAccount | null>(ACCOUNT, null);
    return liveAccount(stored, DateTime.toEpochMillis(yield* DateTime.now));
  });

  // Links the phones on the account this Mac signed in to. Each phone's key comes from the account
  // listing and is verified there; a phone the user removed stays unlinked.
  const linkPhonesFromAccount = Effect.gen(function* () {
    const account = yield* readAccount;
    if (account === null) return;
    const stored = yield* readLinked;
    const records = yield* Effect.tryPromise(() =>
      fetchLinkablePhones({
        baseUrl: account.accountsOrigin,
        sessionToken: account.session,
        removedPhoneIds: stored.removed,
      }),
    ).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("turnless.mobile.account-link-failed", { cause }).pipe(
          Effect.as([] as ReadonlyArray<PhoneKeyRecord>),
        ),
      ),
    );
    for (const record of records) {
      const known = stored.phones.some(
        (phone) => phone.phoneId === record.phone_id && phone.publicKey === record.x25519_public,
      );
      if (!known) yield* linkPhone({ phoneId: record.phone_id, publicKey: record.x25519_public });
    }
  });

  // Publishes this Mac's relay key under the stored account session, so a relay slug change (or a key
  // published before the slug existed) reaches accounts without signing in again. Idempotent PUT.
  const republishRelayKey = Effect.gen(function* () {
    const account = yield* readAccount;
    const remote = yield* readJson<{ enabled: boolean; url: string | null }>(REMOTE, {
      enabled: false,
      url: null,
    });
    const relaySlug = relaySlugOf(remote.url);
    if (account === null || relaySlug === null) return;
    const mac = yield* getOrCreateEnvironmentKeyPairFromSecretStore(secrets);
    const pairing = yield* pairingKeys;
    yield* Effect.tryPromise({
      try: () =>
        publishMacRelayKey({
          accountsOrigin: account.accountsOrigin,
          session: account.session,
          publicKeyPem: mac.publicKey,
          privateKeyPem: mac.privateKey,
          relaySlug,
          x25519Public: pairing.publicKey,
        }),
      catch: (cause) => new RelayKeyPublishFailed({ cause }),
    });
  }).pipe(
    Effect.catch((cause) => Effect.logWarning("turnless.mobile.relay-key-publish-failed", { cause })),
  );

  const setAccountSession = (input: StoredAccount) =>
    writeJson(ACCOUNT, input).pipe(Effect.andThen(linkPhonesFromAccount));

  // A phone on this Mac's account gets its one-time pairing pass through the relay, so signing in on
  // both is enough and no code on the Mac's screen is needed. The account is read again here: a pass
  // goes only to a phone that is on the account this Mac is signed in to right now, with the key this
  // Mac holds for it. A phone linked under an earlier account gets none.
  const pairingPassForPhone = (phoneId: string) =>
    Effect.gen(function* () {
      const account = yield* readAccount;
      const stored = yield* readLinked;
      const linked = stored.phones.find((phone) => phone.phoneId === phoneId);
      if (account === null || linked === undefined) return NOT_ON_ACCOUNT;
      const records = yield* Effect.tryPromise(() =>
        fetchLinkablePhones({
          baseUrl: account.accountsOrigin,
          sessionToken: account.session,
          removedPhoneIds: stored.removed,
        }),
      );
      const onAccount = records.some(
        (record) => record.phone_id === phoneId && record.x25519_public === linked.publicKey,
      );
      if (!onAccount) return NOT_ON_ACCOUNT;
      const issued = yield* auth.issuePairingCredential({ label: ACCOUNT_PHONE_LABEL });
      return { credential: issued.credential } satisfies PairingPass;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("turnless.mobile.pairing-pass-failed", { cause }).pipe(
          Effect.as({ refused: "unavailable" } satisfies PairingPass as PairingPass),
        ),
      ),
    );

  const startRelay = (localPort: number) =>
    Effect.gen(function* () {
      const services = yield* Effect.context<never>();
      const run = Effect.runPromiseWith(services);
      const id = yield* identity;
      yield* ensureRegistered(id);
      const endpointInfo = yield* Effect.tryPromise(() => requestEndpoint(id));
      yield* stopConnector;
      planNeeded = endpointInfo.allowed === false;
      connector = startRelayConnector({
        identity: id,
        connectUrl: endpointInfo.connectUrl,
        localOrigin: `http://127.0.0.1:${localPort}`,
        phoneKey: (phoneId) => linkedKeys.get(phoneId) ?? null,
        usesSessions: (phoneId) => sessionPhones.has(phoneId),
        onSessionStarted: (phoneId) => run(rememberSessionPhone(phoneId)),
        // A phone that signed in a moment ago is linked at once, not at the next account read.
        refreshPhones: () => run(linkPhonesFromAccount),
        pairingPass: (phoneId) => run(pairingPassForPhone(phoneId)),
        onState: (state) => {
          connectorState = state;
          if (state.state === "connected") planNeeded = false;
          // Each failed try asks the relay whether a missing plan is why, so the Mac can say so
          // and stops saying so once the plan is there. No answer leaves the last word standing.
          else if (state.state === "retrying")
            void requestEndpoint(id).then(
              (info) => {
                planNeeded = info.allowed === false;
              },
              () => undefined,
            );
        },
      });
      return endpointInfo.url;
    });

  const failed = (cause: Cause.Cause<unknown>, url: string | null) =>
    Effect.gen(function* () {
      const error = cause.reasons.find((reason) => reason._tag === "Fail");
      const raw = error && "error" in error ? (error.error as { error?: unknown }) : undefined;
      const signedIn = (yield* readAccount) !== null;
      return yield* Ref.setAndGet(status, {
        enabled: true,
        state: "failed",
        url,
        reason: failureReason(raw?.error ?? raw, signedIn),
      } satisfies RemoteState);
    });

  // `stopIfOff`: only a user turning it off stops the connector; at startup "off" means
  // remote access was never on here, so the shared tunnel runtime is left alone.
  const reconcile = (stopIfOff: boolean) =>
    Effect.gen(function* () {
      const desired = yield* readJson<{ enabled: boolean; url: string | null }>(REMOTE, {
        enabled: false,
        url: null,
      });
      if (!desired.enabled) {
        yield* stopConnector;
        if (stopIfOff && remoteMode === "tunnel") yield* endpoint.applyConfig(null);
        return yield* Ref.setAndGet(status, {
          enabled: false,
          state: "off",
          url: null,
          reason: null,
        });
      }
      if (!relayOrigin.trim()) {
        yield* stopConnector;
        return yield* Ref.setAndGet(status, {
          enabled: false,
          state: "off",
          url: null,
          reason:
            "Remote access can't start: this build has no Turnless relay configured. Use a build whose brand sets domains.relay, or set TURNLESS_RELAY_ORIGIN.",
        });
      }
      const localPort = yield* Ref.get(port);
      if (localPort === null)
        return yield* Ref.setAndGet(status, {
          enabled: true,
          state: "starting",
          url: desired.url,
          reason: null,
        });
      yield* Ref.set(status, { enabled: true, state: "starting", url: desired.url, reason: null });
      if (remoteMode === "relay")
        return yield* startRelay(localPort).pipe(
          Effect.tap((url) => writeJson(REMOTE, { enabled: true, url })),
          Effect.flatMap((url) =>
            Ref.setAndGet(status, { enabled: true, state: "running", url, reason: null }),
          ),
          Effect.catchCause((cause) => failed(cause, desired.url)),
        );
      return yield* Effect.gen(function* () {
        const available = yield* cloudflared.resolve;
        if (available.status !== "available") yield* cloudflared.install;
        const id = yield* identity;
        yield* ensureRegistered(id);
        const tunnel = yield* Effect.tryPromise(() => requestTunnel(id, localPort));
        const running = yield* endpoint.applyConfig({
          providerKind: "cloudflare_tunnel",
          connectorToken: tunnel.connectorToken,
        });
        yield* writeJson(REMOTE, { enabled: true, url: tunnel.url });
        return yield* Ref.setAndGet(
          status,
          running.status === "running"
            ? { enabled: true, state: "running", url: tunnel.url, reason: null }
            : {
                enabled: true,
                state: "failed",
                url: tunnel.url,
                reason: "The tunnel connector didn't start on this Mac.",
              },
        );
      }).pipe(Effect.catchCause((cause) => failed(cause, desired.url)));
    });

  const setRemoteAccess = (enabled: boolean) =>
    readJson<{ enabled: boolean; url: string | null }>(REMOTE, { enabled: false, url: null }).pipe(
      Effect.flatMap((current) => writeJson(REMOTE, { ...current, enabled })),
      Effect.andThen(reconcile(true)),
      Effect.andThen(liveStatus),
    );

  // Account ----------------------------------------------------------------------------

  // Signs this Mac in with Google and keeps the session at once. Reach and the relay key follow: a
  // fault in either is shown by Reach's own status and retried by the startup loop, and never turns a
  // finished sign-in back into "not signed in".
  const signInToAccount = (input: TurnlessAccountSignInInput = {}) =>
    Effect.gen(function* () {
      const method = input.method ?? "google";
      if (method === "email" && !input.code) {
        // The address alone: accounts mails a code, and the Mac waits for the person to type it.
        const sent = yield* Effect.tryPromise({
          try: () =>
            startEmailSignIn({ accountsOrigin: readAccountsOrigin(), email: input.email ?? "" }),
          catch: (cause) => new AccountSignInAttemptFailed({ cause }),
        }).pipe(Effect.result);
        if (sent._tag === "Failure") {
          yield* Effect.logWarning("turnless.mobile.account-email-code-failed", {
            cause: sent.failure,
          });
          return { signedIn: false, reason: signInFailureReason(sent.failure) };
        }
        return { signedIn: false, reason: null, codeSent: true };
      }
      const signedIn = yield* Effect.tryPromise({
        try: async () => {
          const accountsOrigin = readAccountsOrigin();
          const account =
            method === "apple"
              ? await signInWithAppleInBrowser({ accountsOrigin, openUrl: openInBrowser })
              : method === "email"
                ? await verifyEmailSignIn({
                    accountsOrigin,
                    email: input.email ?? "",
                    code: input.code ?? "",
                    deviceName: "Mac",
                  })
                : await signInWithGoogleInBrowser({
                    client: readGoogleDesktopClient(),
                    accountsOrigin,
                    deviceName: "Mac",
                    openUrl: openInBrowser,
                  });
          return {
            accountsOrigin,
            session: account.session,
            email: account.email,
            expiresAt: account.expiresAt,
          } satisfies StoredAccount;
        },
        catch: (cause) => new AccountSignInAttemptFailed({ cause }),
      }).pipe(Effect.result);
      if (signedIn._tag === "Failure") {
        yield* Effect.logWarning("turnless.mobile.account-sign-in-failed", {
          cause: signedIn.failure,
        });
        return { signedIn: false, reason: signInFailureReason(signedIn.failure) };
      }
      yield* writeJson(ACCOUNT, signedIn.success);
      // Signing in is how a phone finds this Mac, so Reach comes on with it.
      const remote = yield* readJson<{ enabled: boolean; url: string | null }>(REMOTE, {
        enabled: false,
        url: null,
      });
      if (!remote.enabled) yield* setRemoteAccess(true);
      yield* republishRelayKey;
      yield* linkPhonesFromAccount;
      return { signedIn: true, reason: null };
    });

  const account = Effect.gen(function* () {
    const stored = yield* readJson<StoredAccount | null>(ACCOUNT, null);
    return accountState(stored, DateTime.toEpochMillis(yield* DateTime.now));
  });

  const signOutOfAccount = writeJson(ACCOUNT, null).pipe(Effect.andThen(account));

  // Startup: once the server is live, learn its port, restore the tunnel, start notifying.
  const activation = yield* ServerActivation;
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      if (activation !== undefined) yield* activation;
      const server = yield* HttpServer.HttpServer;
      const address = server.address;
      // The marks load before the port is set, so no connector starts before it knows them.
      const stored = yield* readLinked;
      for (const phone of stored.phones) {
        const key = yield* sharedWith(phone.publicKey);
        if (key !== null) linkedKeys.set(phone.phoneId, key);
        if (phone.sessions) sessionPhones.add(phone.phoneId);
      }
      if (typeof address !== "string" && "port" in address) yield* Ref.set(port, address.port);
      yield* allocateAddress;
      yield* reconcile(false);
      yield* Effect.forkScoped(
        republishRelayKey.pipe(
          Effect.andThen(linkPhonesFromAccount),
          Effect.repeat(Schedule.spaced(ACCOUNT_LINK_INTERVAL)),
        ),
      );
      yield* notifyOnce.pipe(Effect.repeat(Schedule.spaced(NOTIFY_INTERVAL)));
    }),
  );

  return TurnlessMobile.of({
    registerDevice,
    unregisterDevice,
    remoteAccess: liveStatus,
    setRemoteAccess,
    linkPhone,
    unlinkPhone,
    linkedPhones,
    setAccountSession,
    signInToAccount,
    account,
    signOutOfAccount,
  });
});

export const layer = Layer.effect(TurnlessMobile, make);
