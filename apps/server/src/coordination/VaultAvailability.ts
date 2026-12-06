// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics globalFetch:off preferSchemaOverJson:off globalDate:off - Shared native broker request cache outside the Effect runtime.
import { INTERNAL_TOOLS_INCLUDED, type TurnlessServiceAvailability } from "@t3tools/contracts";
import {
  advertisedBoatAccount,
  boatAccountPresent,
  cachedBoatAvailability,
  refreshBoatAvailability,
} from "./BoatAvailability.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ServerConfig } from "../config.ts";

type Custody = NonNullable<ServerConfig["Service"]["actasCustody"]>;

/** The broker can be running before an account has been connected. */
export async function probeVaultAccount(
  custody: Custody,
  timeoutMs = 2_000,
): Promise<boolean | undefined> {
  try {
    const response = await fetch(custody.url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Bearer ${custody.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "vault-availability" }),
    });
    if (!response.ok) return undefined;
    const reply = (await response.json()) as { result?: { connected?: unknown } } | null;
    const connected = reply?.result?.connected;
    return typeof connected === "boolean" ? connected : undefined;
  } catch {
    return undefined;
  }
}

interface VaultAccountCheck {
  expires: number;
  connected: boolean;
  pending?: Promise<boolean>;
}

const accountChecks = new WeakMap<Custody, VaultAccountCheck>();

function advertisedVaultAccount(
  custody: Custody | undefined,
  recheckMissing = false,
): Promise<boolean> {
  if (!custody || !INTERNAL_TOOLS_INCLUDED) return Promise.resolve(false);
  const check = accountChecks.get(custody) ?? { expires: 0, connected: true };
  const start = () => {
    if (check.pending) return check.pending;
    check.pending = probeVaultAccount(custody).then((connected) => {
      check.connected = connected ?? check.connected;
      check.expires = Date.now() + 5_000;
      delete check.pending;
      return check.connected;
    });
    accountChecks.set(custody, check);
    return check.pending;
  };
  if (check.pending) {
    // A lookup already in flight may have started before Connect finished.
    return recheckMissing
      ? check.pending.then((connected) => connected || start())
      : check.pending;
  }
  if (Date.now() < check.expires && (check.connected || !recheckMissing)) {
    return Promise.resolve(check.connected);
  }
  return start();
}

export const readVaultAvailability = Effect.serviceOption(ServerConfig).pipe(
  Effect.flatMap((config) =>
    Effect.promise(() => advertisedVaultAccount(Option.getOrUndefined(config)?.actasCustody)),
  ),
);

interface AvailabilityReadOptions {
  readonly waitForRemote?: boolean;
  readonly recheckMissingVault?: boolean;
}

export async function readServiceAvailabilityFor(
  custody: Custody | undefined,
  options: AvailabilityReadOptions = {},
): Promise<TurnlessServiceAvailability> {
  const [vaultAvailable, remoteAvailable] = await Promise.all([
    advertisedVaultAccount(custody, options.recheckMissingVault),
    options.waitForRemote
      ? refreshBoatAvailability().then(boatAccountPresent)
      : advertisedBoatAccount(),
  ]);
  return { vaultAvailable, remoteAvailable: INTERNAL_TOOLS_INCLUDED && remoteAvailable };
}

export const readServiceAvailability = (options?: AvailabilityReadOptions) =>
  Effect.serviceOption(ServerConfig).pipe(
    Effect.flatMap((config) =>
      Effect.promise(() =>
        readServiceAvailabilityFor(Option.getOrUndefined(config)?.actasCustody, options),
      ),
    ),
  );

/** An open MCP stream can observe finished checks without starting any work. */
export const cachedServiceAvailability = Effect.map(
  Effect.serviceOption(ServerConfig),
  (config): TurnlessServiceAvailability => {
    const custody = Option.getOrUndefined(config)?.actasCustody;
    const boat = cachedBoatAvailability();
    return {
      vaultAvailable:
        INTERNAL_TOOLS_INCLUDED &&
        custody !== undefined &&
        (accountChecks.get(custody)?.connected ?? true),
      remoteAvailable: INTERNAL_TOOLS_INCLUDED && (boat === undefined || boatAccountPresent(boat)),
    };
  },
);
