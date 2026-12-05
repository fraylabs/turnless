// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off - Host-only: runs a local command and keeps its output off every Board surface.
import * as NodeBuffer from "node:buffer";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * Secret delivery (issue #57). A seat names a local command; the server runs it, holds stdout in
 * memory only, and either stores it encrypted for the person (`secret.deliver`) or reports only its
 * length and character classes (`secret.shape`). The value is never a tool result, log line,
 * trace attribute, thread row or notification. Failures are one fixed code, never output.
 */
export const SECRET_COMMAND_TIMEOUT_MS = 30_000;
export const SECRET_OUTPUT_MAX_BYTES = 64 * 1024;

export type SecretFailureCode =
  | "command_failed"
  | "empty_output"
  | "not_text"
  | "timeout"
  | "output_too_large"
  | "not_started"
  | "label_contains_value"
  | "store_failed"
  | "refused_command"
  | "rate_limited"
  | "store_full";

export const SECRET_SHAPE_CLASSES = ["digits", "lower", "upper", "symbols", "whitespace"] as const;
export type SecretShapeClass = (typeof SECRET_SHAPE_CLASSES)[number];
export interface SecretShape {
  /** Characters, not bytes. A trailing newline from the command is not counted. */
  readonly length: number;
  readonly shape: ReadonlyArray<SecretShapeClass>;
}

export type SecretRunResult =
  | { readonly ok: true; readonly value: Buffer }
  | { readonly ok: false; readonly code: SecretFailureCode };

const SECRET_ENV_NAMES = [
  "PATH",
  "HOME",
  "LANG",
  "TMPDIR",
  "USER",
  "SHELL",
  "LC_ALL",
  "LC_CTYPE",
] as const;

export function secretCommandEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = {};
  for (const name of SECRET_ENV_NAMES) if (env[name] !== undefined) kept[name] = env[name];
  return kept;
}

// A name check catches common direct calls and paths. The caller is already an
// unrestricted seat, so this is a guard against accidental interactive commands.
const blockedName =
  /(?:^|[^a-zA-Z0-9_.-])(?:security|osascript|osacompile|swiftDialog|dialog|cocoadialog)(?:$|[^a-zA-Z0-9_.-])/i;

const isBlank = (bytes: Buffer): boolean => {
  for (const byte of bytes)
    if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) return false;
  return true;
};

/** Runs `command` under /bin/sh. Only exit 0 with non-blank output returns a value; stderr is dropped. */
export function runSecretCommand(
  command: string,
  options: { readonly timeoutMs?: number; readonly maxBytes?: number; readonly cwd?: string } = {},
): Promise<SecretRunResult> {
  if (blockedName.test(command)) return Promise.resolve({ ok: false, code: "refused_command" });
  const timeoutMs = options.timeoutMs ?? SECRET_COMMAND_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? SECRET_OUTPUT_MAX_BYTES;
  return new Promise((resolve) => {
    let child: ReturnType<typeof NodeChildProcess.spawn>;
    try {
      child = NodeChildProcess.spawn("/bin/sh", ["-c", command], {
        stdio: ["ignore", "pipe", "ignore"],
        detached: true,
        env: secretCommandEnvironment(process.env),
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      });
    } catch {
      resolve({ ok: false, code: "not_started" });
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (result: SecretRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const chunk of chunks) chunk.fill(0);
      chunks.length = 0;
      resolve(result);
    };
    const fail = (code: SecretFailureCode) => {
      finish({ ok: false, code });
      // A descendant can escape the group and hold the pipe. Stop waiting on
      // the pipe and clear our buffers without waiting for the close event.
      child.stdout?.destroy();
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // The process already ended or is no longer reachable.
        }
      }
    };
    const timer = setTimeout(() => fail("timeout"), timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) {
        chunk.fill(0);
        return;
      }
      total += chunk.length;
      if (total > maxBytes) {
        chunk.fill(0);
        fail("output_too_large");
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", () => finish({ ok: false, code: "not_started" }));
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0) return finish({ ok: false, code: "command_failed" });

      const raw = Buffer.concat(chunks, total);
      try {
        if (!NodeBuffer.isUtf8(raw)) return finish({ ok: false, code: "not_text" });
        if (isBlank(raw)) return finish({ ok: false, code: "empty_output" });
        let end = raw.length;
        if (raw[end - 1] === 0x0a) {
          end -= 1;
          if (end > 0 && raw[end - 1] === 0x0d) end -= 1;
        }
        finish({ ok: true, value: Buffer.from(raw.subarray(0, end)) });
      } finally {
        raw.fill(0);
      }
    });
  });
}

/** Length in characters and the classes present, computed on the bytes so no string copy is made. */
export function describeSecret(value: Buffer): SecretShape {
  const found = new Set<SecretShapeClass>();
  let length = 0;
  for (const byte of value) {
    if ((byte & 0xc0) !== 0x80) length += 1;
    if (byte >= 0x30 && byte <= 0x39) found.add("digits");
    else if (byte >= 0x61 && byte <= 0x7a) found.add("lower");
    else if (byte >= 0x41 && byte <= 0x5a) found.add("upper");
    else if (byte === 0x20 || (byte >= 0x09 && byte <= 0x0d)) found.add("whitespace");
    else found.add("symbols");
  }
  return { length, shape: SECRET_SHAPE_CLASSES.filter((name) => found.has(name)) };
}

export interface DeliveredSecretMeta {
  readonly id: string;
  readonly label: string;
  readonly from: string;
  readonly deliveredAt: string;
  readonly length: number;
  readonly shape: ReadonlyArray<SecretShapeClass>;
  readonly unreadable?: boolean;
}

interface StoredSecret extends DeliveredSecretMeta {
  readonly version: 2;
  readonly firstShownAt?: number;
  readonly projectId?: string;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
}

const ID = /^sec_[a-f0-9]{24}$/;
const TEMP_FILE = /^(sec_[a-f0-9]{24})\.(?:json|notice|closed)\.[a-f0-9]{12}\.tmp$/;
const aad = (meta: Omit<StoredSecret, "iv" | "tag" | "ciphertext">) =>
  Buffer.from(
    JSON.stringify([
      meta.id,
      meta.label,
      meta.length,
      meta.from,
      meta.deliveredAt,
      meta.shape,
      meta.projectId,
      meta.firstShownAt,
    ]),
  );

function encrypt(
  meta: Omit<StoredSecret, "iv" | "tag" | "ciphertext">,
  key: Buffer,
  value: Buffer,
): StoredSecret {
  const iv = NodeCrypto.randomBytes(12);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(meta));
  const ciphertext = Buffer.concat([cipher.update(value), cipher.final()]);
  return {
    ...meta,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}
interface ClosedSecret extends SecretShape {
  readonly id: string;
  readonly projectId?: string;
  readonly reason: "expired" | "deleted";
}
let excludedDirectory:
  | { readonly path: string; readonly dev: number; readonly ino: number }
  | undefined;
function readRecord(file: string, maxBytes: number): unknown {
  try {
    const descriptor = NodeFS.openSync(
      file,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
    );
    try {
      const stat = NodeFS.fstatSync(descriptor);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) return undefined;
      // Read only the approved bound even if the file is enlarged concurrently.
      const data = Buffer.alloc(stat.size + 1);
      const bytes = NodeFS.readSync(descriptor, data, 0, data.length, 0);
      if (bytes !== stat.size) return undefined;
      return JSON.parse(data.toString("utf8", 0, bytes));
    } finally {
      NodeFS.closeSync(descriptor);
    }
  } catch {
    return undefined;
  }
}

function isSecretShape(entry: Partial<SecretShape>): boolean {
  return (
    typeof entry.length === "number" &&
    Number.isSafeInteger(entry.length) &&
    entry.length >= 0 &&
    entry.length <= SECRET_OUTPUT_MAX_BYTES &&
    Array.isArray(entry.shape) &&
    entry.shape.length <= SECRET_SHAPE_CLASSES.length &&
    entry.shape.every((item) => SECRET_SHAPE_CLASSES.includes(item))
  );
}

const expired = (entry: StoredSecret, now: number) =>
  now >= Date.parse(entry.deliveredAt) + 14 * DAY_MS ||
  (entry.firstShownAt !== undefined && now >= entry.firstShownAt + DAY_MS);

const DAY_MS = 24 * 60 * 60 * 1000;
export const SECRET_STORE_CAPACITY = 50;

export function secretDeliveryId(seat: string, key: string): string {
  return (
    "sec_" +
    NodeCrypto.createHash("sha256")
      .update(JSON.stringify([seat, key]))
      .digest("hex")
      .slice(0, 24)
  );
}

const excludeFromTimeMachine = (directory: string) => {
  const result = NodeChildProcess.spawnSync("/usr/bin/tmutil", ["addexclusion", directory], {
    stdio: "ignore",
    timeout: 5_000,
  });
  if (result.status !== 0) throw new Error("Could not exclude delivered secrets from Time Machine");
};

/**
 * Delivered secrets at rest: one AES-256-GCM file per item under the server's secrets directory
 * (0700), with a random 32-byte key file beside it (0600), as the private-handle ledger does. No
 * macOS keychain and no safeStorage, so nothing can prompt. The label and the length are plain
 * metadata; the value exists only as ciphertext here and as bytes for the one reveal call.
 */
export class DeliveredSecretStore {
  private readonly directory: string;
  private readonly keyFile: string;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;

  constructor(secretsDir: string, platform: NodeJS.Platform, now: () => number = Date.now) {
    this.directory = NodePath.join(secretsDir, "delivered");
    this.keyFile = NodePath.join(this.directory, "delivered-secrets.key");
    this.now = now;
    this.platform = platform;
  }

  initialize(): void {
    NodeFS.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const stat = NodeFS.lstatSync(this.directory);
    if (!stat.isDirectory()) throw new Error("Invalid delivered secrets directory");
    NodeFS.chmodSync(this.directory, 0o700);
    if (this.platform === "darwin") excludeFromTimeMachine(this.directory);
    excludedDirectory = { path: this.directory, dev: stat.dev, ino: stat.ino };
    this.sweep();
  }

  prepareWrite(): void {
    const stat = NodeFS.lstatSync(this.directory, { throwIfNoEntry: false });
    if (
      !stat?.isDirectory() ||
      excludedDirectory?.path !== this.directory ||
      excludedDirectory.dev !== stat.dev ||
      excludedDirectory.ino !== stat.ino
    )
      this.initialize();
    if (this.ids(".json").length > 0) this.key().fill(0);
  }

  private key(create = false): Buffer {
    if (create && !NodeFS.existsSync(this.keyFile) && this.ids(".json").length === 0) {
      try {
        const descriptor = NodeFS.openSync(this.keyFile, "wx", 0o600);
        try {
          const key = NodeCrypto.randomBytes(32);
          try {
            NodeFS.writeFileSync(descriptor, key);
            NodeFS.fsyncSync(descriptor);
            return key;
          } catch (error) {
            key.fill(0);
            NodeFS.unlinkSync(this.keyFile);
            throw error;
          }
        } finally {
          NodeFS.closeSync(descriptor);
        }
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
      }
    }
    const descriptor = NodeFS.openSync(
      this.keyFile,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
    );
    try {
      const stat = NodeFS.fstatSync(descriptor);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid delivered secret key");
      NodeFS.fchmodSync(descriptor, 0o600);
      const key = NodeFS.readFileSync(descriptor);
      if (key.length === 32) return key;
      key.fill(0);
      throw new Error("Invalid delivered secret key");
    } finally {
      NodeFS.closeSync(descriptor);
    }
  }

  private file(id: string, suffix = ".json"): string {
    if (!ID.test(id)) throw new Error("secret id is invalid");
    return NodePath.join(this.directory, id + suffix);
  }

  /** Encrypts `value` and writes it. The caller still owns (and should zero) the buffer. */
  add(input: {
    readonly label: string;
    readonly from: string;
    readonly value: Buffer;
    readonly id?: string;
    readonly projectId?: string;
  }): DeliveredSecretMeta {
    this.prepareWrite();
    if (this.isFull()) throw new SecretStoreFull();
    const id = input.id ?? `sec_${NodeCrypto.randomBytes(12).toString("hex")}`;
    const key = this.key(true);
    try {
      const meta: DeliveredSecretMeta = {
        id,
        label: input.label,
        from: input.from,
        deliveredAt: new Date(this.now()).toISOString(),
        ...describeSecret(input.value),
      };
      this.write(
        id,
        encrypt(
          {
            version: 2,
            ...meta,
            ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          },
          key,
          input.value,
        ),
      );
      return meta;
    } finally {
      key.fill(0);
    }
  }

  private write(id: string, entry: StoredSecret | ClosedSecret, suffix = ".json"): void {
    const target = this.file(id, suffix);
    const temporary = `${target}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      const descriptor = NodeFS.openSync(temporary, "wx", 0o600);
      try {
        NodeFS.writeFileSync(descriptor, JSON.stringify(entry));
        NodeFS.fsyncSync(descriptor);
      } finally {
        NodeFS.closeSync(descriptor);
      }
      NodeFS.renameSync(temporary, target);
    } finally {
      if (NodeFS.existsSync(temporary)) NodeFS.unlinkSync(temporary);
    }
  }

  private fileNames(): string[] {
    try {
      return NodeFS.readdirSync(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  private ids(suffix: ".json" | ".notice"): string[] {
    return this.fileNames()
      .filter((name) => name.endsWith(suffix))
      .map((name) => name.slice(0, -suffix.length))
      .filter((id) => ID.test(id));
  }

  private temporaryFiles(id?: string): string[] {
    return this.fileNames().filter((name) => {
      const match = TEMP_FILE.exec(name);
      return match !== null && (id === undefined || match[1] === id);
    });
  }

  private wasClosed(id: string): boolean {
    return [".notice", ".closed"].some(
      (suffix) => NodeFS.lstatSync(this.file(id, suffix), { throwIfNoEntry: false }) !== undefined,
    );
  }

  sweep(): void {
    // Store writes are synchronous, so a temporary file found here is stale.
    for (const name of this.temporaryFiles()) {
      this.eraseFile(NodePath.join(this.directory, name));
    }
    const now = this.now();
    for (const id of this.ids(".json")) {
      if (this.wasClosed(id)) {
        this.remove(id);
        continue;
      }
      const entry = this.read(id);
      if (entry && expired(entry, now)) this.remove(id, "expired");
    }
  }

  isFull(): boolean {
    this.sweep();
    return this.ids(".json").length >= SECRET_STORE_CAPACITY;
  }

  closed(id: string): ClosedSecret | undefined {
    for (const suffix of [".notice", ".closed"]) {
      const parsed = readRecord(this.file(id, suffix), 4_096);
      if (typeof parsed !== "object" || parsed === null) continue;
      const entry = parsed as Partial<ClosedSecret>;
      if (
        entry.id === id &&
        (entry.reason === "expired" || entry.reason === "deleted") &&
        (entry.projectId === undefined ||
          (typeof entry.projectId === "string" && entry.projectId.length <= 1000)) &&
        isSecretShape(entry)
      )
        return entry as ClosedSecret;
    }
    if (this.wasClosed(id)) throw new Error("Invalid delivered secret receipt");
    return undefined;
  }

  closedNotices(): ClosedSecret[] {
    return this.ids(".notice").flatMap((id) => {
      try {
        const item = this.closed(id);
        return item?.projectId ? [item] : [];
      } catch {
        // A corrupt receipt has no authority to modify the Board.
        return [];
      }
    });
  }

  finishNotice(entry: ClosedSecret): void {
    try {
      NodeFS.renameSync(this.file(entry.id, ".notice"), this.file(entry.id, ".closed"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private active(id: string): StoredSecret | undefined {
    if (this.wasClosed(id)) return undefined;
    const entry = this.read(id);
    return entry && !expired(entry, this.now()) ? entry : undefined;
  }

  find(id: string): DeliveredSecretMeta | undefined {
    this.sweep();
    const entry = this.active(id);
    return entry ? this.metadata(entry, !NodeFS.existsSync(this.keyFile)) : undefined;
  }

  private metadata(entry: StoredSecret, unreadable: boolean): DeliveredSecretMeta {
    return {
      id: entry.id,
      label: entry.label,
      from: entry.from,
      deliveredAt: entry.deliveredAt,
      length: entry.length,
      shape: entry.shape,
      ...(unreadable ? { unreadable: true } : {}),
    };
  }

  private read(id: string): StoredSecret | undefined {
    try {
      const parsed = readRecord(this.file(id), SECRET_OUTPUT_MAX_BYTES * 2);
      if (typeof parsed !== "object" || parsed === null) return undefined;
      const entry = parsed as Partial<StoredSecret>;
      if (
        entry.version !== 2 ||
        entry.id !== id ||
        typeof entry.label !== "string" ||
        typeof entry.from !== "string" ||
        typeof entry.deliveredAt !== "string" ||
        !Number.isFinite(Date.parse(entry.deliveredAt)) ||
        (entry.firstShownAt !== undefined && !Number.isFinite(entry.firstShownAt)) ||
        (entry.projectId !== undefined && typeof entry.projectId !== "string") ||
        !isSecretShape(entry) ||
        typeof entry.iv !== "string" ||
        typeof entry.tag !== "string" ||
        typeof entry.ciphertext !== "string"
      )
        return undefined;
      return entry as StoredSecret;
    } catch {
      return undefined;
    }
  }

  /** Newest first; metadata only. */
  list(): ReadonlyArray<DeliveredSecretMeta> {
    this.sweep();
    const unreadable = !NodeFS.existsSync(this.keyFile);
    return this.ids(".json")
      .flatMap((id) => {
        const entry = this.active(id);
        return entry ? [this.metadata(entry, unreadable)] : [];
      })
      .toSorted((a, b) => b.deliveredAt.localeCompare(a.deliveredAt));
  }

  /** The value as text, for the human reveal only. Undefined when it is gone or unreadable. */
  reveal(id: string): string | undefined {
    if (!ID.test(id)) return undefined;
    this.sweep();
    const entry = this.active(id);
    if (!entry) return undefined;
    let key: Buffer | undefined;
    try {
      key = this.key();
      const decipher = NodeCrypto.createDecipheriv(
        "aes-256-gcm",
        key,
        Buffer.from(entry.iv, "base64"),
      );
      decipher.setAAD(aad(entry));
      decipher.setAuthTag(Buffer.from(entry.tag, "base64"));
      const plain = decipher.update(Buffer.from(entry.ciphertext, "base64"));
      try {
        const last = decipher.final();
        // GCM has no final plaintext bytes after update.
        last.fill(0);
        if (entry.firstShownAt === undefined)
          this.write(id, encrypt({ ...entry, firstShownAt: this.now() }, key, plain));
        return plain.toString("utf8");
      } finally {
        plain.fill(0);
      }
    } catch {
      return undefined;
    } finally {
      key?.fill(0);
    }
  }

  /** Overwrites the file with zeros, then removes it. False when there was nothing to delete. */
  remove(id: string, reason: ClosedSecret["reason"] = "deleted"): boolean {
    if (!ID.test(id)) return false;
    const target = this.file(id);
    try {
      for (const name of this.temporaryFiles(id)) {
        this.eraseFile(NodePath.join(this.directory, name));
      }
      const entry = this.read(id);
      if (entry && !this.wasClosed(id)) {
        const { length, shape, projectId } = entry;
        this.write(
          id,
          {
            id,
            length,
            shape,
            reason,
            ...(projectId === undefined ? {} : { projectId }),
          },
          projectId === undefined ? ".closed" : ".notice",
        );
      }
      return this.eraseFile(target) && this.temporaryFiles(id).length === 0;
    } catch {
      return false;
    }
  }

  private eraseFile(target: string): boolean {
    try {
      const original = NodeFS.lstatSync(target);
      if (!original.isFile() || original.nlink !== 1) return false;
      const descriptor = NodeFS.openSync(
        target,
        NodeFS.constants.O_RDWR | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
      );
      try {
        const stat = NodeFS.fstatSync(descriptor);
        if (
          !stat.isFile() ||
          stat.nlink !== 1 ||
          stat.dev !== original.dev ||
          stat.ino !== original.ino
        )
          return false;
        const zeros = Buffer.alloc(Math.min(stat.size, 64 * 1024));
        for (let offset = 0; offset < stat.size;) {
          const written = NodeFS.writeSync(
            descriptor,
            zeros,
            0,
            Math.min(zeros.length, stat.size - offset),
            offset,
          );
          if (written === 0) return false;
          offset += written;
        }
        NodeFS.fsyncSync(descriptor);
      } finally {
        NodeFS.closeSync(descriptor);
      }
      NodeFS.unlinkSync(target);
      return true;
    } catch {
      return false;
    }
  }
}

export class SecretStoreFull extends Error {}
