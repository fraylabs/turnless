// @effect-diagnostics nodeBuiltinImport:off -- Host-only resource admission uses an OS-released SQLite transaction, never a stale removable lock file.
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";

const nowMillis = () => Effect.runSync(Clock.currentTimeMillis);

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import {
  decideResourceOwnership,
  resourceOwnershipRefusal,
  sameInstall,
  type HostResourceKind,
  type HostResourceOperation,
  type InstallIdentity,
  type ResourceActor,
  type ResourceOwnerState,
} from "./resourceOwnership.ts";

const processGeneration = randomUUID();

export function makeResourceActor(identity: InstallIdentity): ResourceActor {
  if (!identity.bundleId.trim() || !path.isAbsolute(identity.dataRoot)) {
    throw new Error("A bundle ID and absolute install data root are required.");
  }
  return {
    bundleId: identity.bundleId,
    dataRoot: fs.realpathSync(identity.dataRoot),
    generation: processGeneration,
  };
}

/** Bootstrap changes HOME for provider isolation. All brands must still use
 * the same host ledger, anchored to the OS login home rather than HOME. */
export function defaultHostResourceDirectory(): string {
  const home = os.userInfo().homedir;
  return process.platform === "darwin"
    ? path.join(home, "Library", "Application Support", "Turnless Resource Ownership")
    : path.join(home, ".local", "state", "turnless-resource-ownership");
}

export function resourceProcessIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export interface HostResourceClaim {
  readonly version: 1;
  readonly resource: HostResourceKind;
  readonly owner: ResourceActor;
  readonly pid: number;
  readonly fingerprint: string;
}

/** Written by the explicit install/restore authority, not inferred from a
 * copied environment ID or an equal target port. Consumed once in a commit. */
export interface LegacyResourceTransfer {
  readonly version: 1;
  readonly id: string;
  readonly resource: HostResourceKind;
  readonly owner: InstallIdentity;
  readonly previousPids: ReadonlyArray<number>;
  readonly expiresAt: number;
  readonly fingerprint: string;
}

export class HostResourceOwnershipError extends Error {
  readonly resource: HostResourceKind;
  readonly reason: string;
  constructor(resource: HostResourceKind, reason: string) {
    super(resourceOwnershipRefusal(resource, reason));
    this.name = "HostResourceOwnershipError";
    this.resource = resource;
    this.reason = reason;
  }
}

function actorValid(value: unknown): value is ResourceActor {
  if (typeof value !== "object" || value === null) return false;
  const a = value as ResourceActor;
  return (
    typeof a.bundleId === "string" &&
    !!a.bundleId &&
    typeof a.dataRoot === "string" &&
    path.isAbsolute(a.dataRoot) &&
    typeof a.generation === "string" &&
    !!a.generation
  );
}

export interface HostResourceTransaction {
  readonly current: HostResourceClaim | null;
  readonly legacy: LegacyResourceTransfer | null;
  write: (claim: HostResourceClaim) => void;
  remove: () => void;
  audit: (action: string, actor: ResourceActor, details: object) => void;
  consumeLegacy: () => void;
  stageLegacy: (receipt: LegacyResourceTransfer) => void;
}

/** One on-host SQLite writer lock spans the observation and the mutation.
 * SQLite releases it on process exit, including SIGKILL; no unlink-to-steal
 * stale-lock race. Uncooperative external CLI writers remain outside this lock. */
export async function withHostResourceTransaction<A>(
  input: {
    readonly resource: HostResourceKind;
    readonly key: string;
    readonly directory?: string;
  },
  use: (transaction: HostResourceTransaction) => Promise<A>,
): Promise<A> {
  const directory = input.directory ?? defaultHostResourceDirectory();
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (process.getuid && stat.uid !== process.getuid())
  ) {
    throw new HostResourceOwnershipError(input.resource, "unsafe-ownership-directory");
  }
  fs.chmodSync(directory, 0o700);
  const filename = path.join(directory, "claims.sqlite");
  if (fs.existsSync(filename) && fs.lstatSync(filename).isSymbolicLink()) {
    throw new HostResourceOwnershipError(input.resource, "unsafe-ownership-file");
  }
  const db = new DatabaseSync(filename);
  let locked = false;
  try {
    // No synchronous SQLite busy wait: another transaction may be awaiting a
    // subprocess in this same event loop. Bounded asynchronous retry only.
    db.exec("PRAGMA busy_timeout=0");
    for (let attempt = 0; attempt < 300; attempt++) {
      try {
        db.exec("BEGIN IMMEDIATE");
        locked = true;
        break;
      } catch (error) {
        if (!(error instanceof Error) || !/locked|busy/i.test(error.message)) throw error;
        await delay(50);
      }
    }
    if (!locked) throw new HostResourceOwnershipError(input.resource, "ownership-lock-busy");
    fs.chmodSync(filename, 0o600);
    db.exec(
      "CREATE TABLE IF NOT EXISTS claims (resource_key TEXT PRIMARY KEY, claim TEXT NOT NULL); CREATE TABLE IF NOT EXISTS legacy_transfers (resource_key TEXT PRIMARY KEY, receipt TEXT NOT NULL); CREATE TABLE IF NOT EXISTS audit (sequence INTEGER PRIMARY KEY, resource_key TEXT NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL, details TEXT NOT NULL)",
    );
    const raw = db.prepare("SELECT claim FROM claims WHERE resource_key=?").get(input.key)?.claim;
    const current: HostResourceClaim | null = raw === undefined ? null : JSON.parse(String(raw));
    if (
      current &&
      (current.version !== 1 ||
        current.resource !== input.resource ||
        !actorValid(current.owner) ||
        !Number.isSafeInteger(current.pid) ||
        current.pid <= 0 ||
        typeof current.fingerprint !== "string")
    ) {
      throw new HostResourceOwnershipError(input.resource, "invalid-ownership-record");
    }
    const legacyRaw = db
      .prepare("SELECT receipt FROM legacy_transfers WHERE resource_key=?")
      .get(input.key)?.receipt;
    const legacy: LegacyResourceTransfer | null =
      legacyRaw === undefined ? null : JSON.parse(String(legacyRaw));
    const transaction: HostResourceTransaction = {
      current,
      legacy,
      write: (claim) => {
        db.prepare(
          "INSERT INTO claims VALUES (?,?) ON CONFLICT(resource_key) DO UPDATE SET claim=excluded.claim",
        ).run(input.key, JSON.stringify(claim));
      },
      remove: () => {
        db.prepare("DELETE FROM claims WHERE resource_key=?").run(input.key);
      },
      audit: (action, actor, details) => {
        db.prepare("INSERT INTO audit (resource_key,action,actor,details) VALUES (?,?,?,?)").run(
          input.key,
          action,
          JSON.stringify(actor),
          JSON.stringify(details),
        );
      },
      consumeLegacy: () => {
        db.prepare("DELETE FROM legacy_transfers WHERE resource_key=?").run(input.key);
      },
      stageLegacy: (receipt) => {
        db.prepare("INSERT INTO legacy_transfers VALUES (?,?)").run(
          input.key,
          JSON.stringify(receipt),
        );
      },
    };
    const result = await use(transaction);
    db.exec("COMMIT");
    locked = false;
    return result;
  } finally {
    if (locked) db.exec("ROLLBACK");
    db.close();
  }
}

/** Explicit installer API: stores a one-use transfer receipt without changing
 * the route. The caller is the local install/restore authority. The consumer
 * still checks both install fields, prior process exit and exact fingerprint. */
export async function recordLegacyResourceTransfer(input: {
  readonly resource: HostResourceKind;
  readonly key: string;
  readonly receipt: LegacyResourceTransfer;
  readonly directory?: string;
}): Promise<void> {
  await withHostResourceTransaction(input, async (transaction) => {
    if (transaction.current || (transaction.legacy && transaction.legacy.expiresAt > nowMillis()))
      throw new HostResourceOwnershipError(input.resource, "transfer-already-recorded");
    const receipt = input.receipt;
    if (
      receipt.version !== 1 ||
      receipt.resource !== input.resource ||
      !receipt.id ||
      !receipt.owner.bundleId ||
      !path.isAbsolute(receipt.owner.dataRoot) ||
      !Array.isArray(receipt.previousPids) ||
      !receipt.previousPids.length ||
      receipt.previousPids.some((pid) => !Number.isSafeInteger(pid) || pid <= 0) ||
      !Number.isSafeInteger(receipt.expiresAt) ||
      receipt.expiresAt <= nowMillis() ||
      receipt.expiresAt > nowMillis() + 15 * 60_000 ||
      typeof receipt.fingerprint !== "string" ||
      fs.realpathSync(receipt.owner.dataRoot) !== receipt.owner.dataRoot
    )
      throw new HostResourceOwnershipError(input.resource, "invalid-legacy-transfer");
    // Write through a separate statement on the same transaction connection.
    // Exposed below through a dedicated method to avoid exporting the DB handle.
    transaction.consumeLegacy();
    transaction.stageLegacy(receipt);
  });
}

export function admitHostResource(input: {
  readonly resource: HostResourceKind;
  readonly operation: HostResourceOperation;
  readonly actor: ResourceActor;
  readonly transaction: HostResourceTransaction;
  /** null means physically absent; a present object without provenance is unknown. */
  readonly observedFingerprint: string | null;
  readonly ownerRunning?: boolean;
  readonly recipient?: ResourceActor;
  readonly processIsAlive?: (pid: number) => boolean;
}): { readonly action: string; readonly legacyTransferId?: string } {
  const { transaction, actor } = input;
  const isAlive = input.processIsAlive ?? resourceProcessIsAlive;
  if (!actorValid(actor)) throw new HostResourceOwnershipError(input.resource, "invalid-actor");
  if (input.recipient && !actorValid(input.recipient))
    throw new HostResourceOwnershipError(input.resource, "invalid-recipient");
  const current = transaction.current;
  const legacy = transaction.legacy;
  const legacyValid =
    legacy?.version === 1 &&
    legacy.resource === input.resource &&
    typeof legacy.id === "string" &&
    typeof legacy.owner?.bundleId === "string" &&
    typeof legacy.owner?.dataRoot === "string" &&
    Array.isArray(legacy.previousPids) &&
    legacy.previousPids.length > 0 &&
    legacy.previousPids.every((pid) => Number.isSafeInteger(pid) && pid > 0) &&
    Number.isSafeInteger(legacy.expiresAt) &&
    legacy.expiresAt > nowMillis() &&
    typeof legacy.fingerprint === "string";
  const state: ResourceOwnerState = current
    ? { kind: "owned", owner: current.owner }
    : input.observedFingerprint === null
      ? { kind: "free" }
      : { kind: "unknown" };
  const decision = decideResourceOwnership({
    resource: input.resource,
    operation: input.operation,
    actor,
    current: state,
    resourceMatches: current
      ? input.observedFingerprint === null || current.fingerprint === input.observedFingerprint
      : false,
    ownerRunning: input.ownerRunning ?? (current ? isAlive(current.pid) : false),
    ...(legacyValid
      ? {
          legacyTransfer: {
            expectedInstall: legacy.owner,
            previousOwnerRunning: legacy.previousPids.some(isAlive),
            resourceMatches: legacy.fingerprint === input.observedFingerprint,
          },
        }
      : {}),
    ...(input.recipient && current
      ? { handoff: { expectedOwner: current.owner, recipient: input.recipient } }
      : {}),
  });
  if (!decision.allowed) throw new HostResourceOwnershipError(input.resource, decision.reason);
  if (input.operation === "acquire" && legacyValid && sameInstall(actor, legacy.owner)) {
    transaction.consumeLegacy();
    transaction.audit(
      decision.action === "adopt" ? "legacy-transfer" : "legacy-transfer-obsolete",
      actor,
      { receiptId: legacy.id, previousPids: legacy.previousPids },
    );
  }
  return decision;
}
