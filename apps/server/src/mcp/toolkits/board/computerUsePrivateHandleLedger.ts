// @effect-diagnostics nodeBuiltinImport:off - Host-only encrypted lease journal.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export type PrivateHandleLedgerEntry = {
  readonly issuanceId: string;
  providerHandle?: string;
  readonly threadId: string;
  readonly jobId: string;
  readonly machineId: string;
  readonly flow: "apple-sign-in" | "stripe-dashboard" | "app-api-key" | "site-sign-in";
  readonly kind: "identifier" | "password" | "code" | "totp" | "api-key" | "verification-link" | "current-password" | "new-password";
  readonly issuedAt: string;
  copyId?: string;
  state: "pending" | "issued" | "revoked" | "no_lease";
};

type LedgerDocument = { version: 1; entries: PrivateHandleLedgerEntry[] };
const validId = (value: string) => /^[A-Za-z0-9_-]{20,100}$/.test(value);
const validHandle = (value: string) => value.length > 0 && value.length <= 512;

function regularFile(file: string): boolean {
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && !stat.isSymbolicLink() && fs.realpathSync(file) === path.resolve(file);
  } catch { return false; }
}

function readKey(file: string): Buffer {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    const descriptor = fs.openSync(file, "wx", 0o600);
    try {
      const key = crypto.randomBytes(32);
      fs.writeFileSync(descriptor, key);
      fs.fsyncSync(descriptor);
      return key;
    } finally { fs.closeSync(descriptor); }
  } catch (cause) {
    if (!(cause instanceof Error) || !("code" in cause) || cause.code !== "EEXIST") throw cause;
  }
  if (!regularFile(file)) throw new Error("Private-handle ledger key is not a regular file.");
  fs.chmodSync(file, 0o600);
  const key = fs.readFileSync(file);
  if (key.length !== 32) { key.fill(0); throw new Error("Private-handle ledger key is invalid."); }
  return key;
}

function encode(document: LedgerDocument, key: Buffer): Buffer {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("turnless-private-handle-ledger-v1"));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(document), "utf8"), cipher.final()]);
  return Buffer.from(JSON.stringify({ version: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") }));
}

function decode(bytes: Buffer, key: Buffer): LedgerDocument {
  const envelope: unknown = JSON.parse(bytes.toString("utf8"));
  if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) throw new Error("Ledger envelope is invalid.");
  const value = envelope as Record<string, unknown>;
  if (value.version !== 1 || typeof value.iv !== "string" || typeof value.tag !== "string" || typeof value.ciphertext !== "string")
    throw new Error("Ledger envelope is invalid.");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(value.iv, "base64"));
  decipher.setAAD(Buffer.from("turnless-private-handle-ledger-v1"));
  decipher.setAuthTag(Buffer.from(value.tag, "base64"));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(value.ciphertext, "base64")), decipher.final()]);
  try {
    const document: unknown = JSON.parse(plaintext.toString("utf8"));
    if (typeof document !== "object" || document === null || Array.isArray(document) ||
        (document as Record<string, unknown>).version !== 1 || !Array.isArray((document as Record<string, unknown>).entries))
      throw new Error("Ledger document is invalid.");
    return document as LedgerDocument;
  } finally { plaintext.fill(0); }
}

/** Encrypted, host-only accounting. Never serialize this object to receipts or tool output. */
export class ComputerUsePrivateHandleLedger {
  private readonly key: Buffer;
  private readonly file: string;
  constructor(file: string) {
    this.file = file;
    const directory = path.dirname(file);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const directoryStat = fs.lstatSync(directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || fs.realpathSync(directory) !== path.resolve(directory))
      throw new Error("Private-handle ledger directory is not a regular path.");
    fs.chmodSync(directory, 0o700);
    this.key = readKey(`${file}.key`);
  }

  private read(): LedgerDocument {
    if (!fs.existsSync(this.file)) return { version: 1, entries: [] };
    if (!regularFile(this.file)) throw new Error("Private-handle ledger is not a regular file.");
    fs.chmodSync(this.file, 0o600);
    return decode(fs.readFileSync(this.file), this.key);
  }

  private write(document: LedgerDocument): void {
    const temporary = `${this.file}.${crypto.randomBytes(12).toString("hex")}.tmp`;
    const bytes = encode(document, this.key);
    let descriptor: number | undefined;
    try {
      descriptor = fs.openSync(temporary, "wx", 0o600);
      fs.writeFileSync(descriptor, bytes);
      fs.fsyncSync(descriptor);
      fs.closeSync(descriptor); descriptor = undefined;
      fs.renameSync(temporary, this.file);
      const directory = fs.openSync(path.dirname(this.file), "r");
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    } finally {
      bytes.fill(0);
      if (descriptor !== undefined) fs.closeSync(descriptor);
      try { fs.unlinkSync(temporary); } catch { /* already renamed */ }
    }
  }

  /** Replaying an issuance ID returns the existing record and never increments accounting. */
  get(issuanceId: string): PrivateHandleLedgerEntry | undefined {
    return this.read().entries.find((entry) => entry.issuanceId === issuanceId);
  }

  reserve(entry: Omit<PrivateHandleLedgerEntry, "providerHandle" | "state">): { entry: PrivateHandleLedgerEntry; created: boolean } {
    if (!validId(entry.issuanceId) || !validId(entry.jobId) || !entry.threadId || !entry.machineId)
      throw new Error("Private-handle ledger entry is invalid.");
    const document = this.read();
    const existing = document.entries.find((candidate) => candidate.issuanceId === entry.issuanceId);
    if (existing) {
      if (existing.jobId !== entry.jobId || existing.threadId !== entry.threadId || existing.machineId !== entry.machineId || existing.kind !== entry.kind)
        throw new Error("Private-handle issuance ID conflicts with an existing record.");
      return { entry: existing, created: false };
    }
    const reserved: PrivateHandleLedgerEntry = { ...entry, state: "pending" };
    document.entries.push(reserved);
    this.write(document);
    return { entry: reserved, created: true };
  }

  complete(issuanceId: string, providerHandle: string, copyId?: string): void {
    if (!validHandle(providerHandle)) throw new Error("Private-handle ledger handle is invalid.");
    const document = this.read();
    const entry = document.entries.find((candidate) => candidate.issuanceId === issuanceId);
    if (!entry) throw new Error("Private-handle issuance was not reserved.");
    if (entry.state === "issued" || entry.state === "revoked") {
      if (entry.providerHandle !== providerHandle) throw new Error("Private-handle issuance conflicts with a completed record.");
      return;
    }
    entry.providerHandle = providerHandle;
    if (copyId) entry.copyId = copyId;
    entry.state = "issued";
    this.write(document);
  }

  markNoLease(issuanceId: string): void {
    const document = this.read();
    const entry = document.entries.find((candidate) => candidate.issuanceId === issuanceId);
    if (!entry || entry.providerHandle) throw new Error("Only an unissued reservation can be closed without a lease.");
    entry.state = "no_lease";
    this.write(document);
  }

  markRevoked(providerHandle: string): void {
    const document = this.read();
    let changed = false;
    for (const entry of document.entries) if (entry.providerHandle === providerHandle && entry.state !== "revoked") { entry.state = "revoked"; changed = true; }
    if (changed) this.write(document);
  }

  markJobRevoked(threadId: string, jobId: string): number {
    const document = this.read();
    let count = 0;
    for (const entry of document.entries) if (entry.threadId === threadId && entry.jobId === jobId && entry.state !== "revoked" && entry.state !== "no_lease") {
      entry.state = entry.providerHandle ? "revoked" : "no_lease"; count += 1;
    }
    if (count) this.write(document);
    return count;
  }

  /** Exact bearer handles are available only to host reconciliation code, never summaries or receipts. */
  handlesForJob(threadId: string, jobId: string): string[] {
    return this.read().entries.flatMap((entry) => entry.threadId === threadId && entry.jobId === jobId && entry.providerHandle
      ? [entry.providerHandle] : []);
  }

  summary(threadId: string, jobId: string) {
    const entries = this.read().entries.filter((entry) => entry.threadId === threadId && entry.jobId === jobId);
    return { issuedCount: entries.filter((entry) => entry.providerHandle !== undefined).length,
      revokedCount: entries.filter((entry) => entry.state === "revoked").length,
      pendingCount: entries.filter((entry) => entry.state === "pending").length,
      copyCleanupRequired: entries.some((entry) => entry.state !== "no_lease" &&
        (entry.kind === "code" || entry.kind === "verification-link" || entry.state === "pending")),
      copyIds: entries.flatMap((entry) => entry.copyId ? [entry.copyId] : []) };
  }
}
