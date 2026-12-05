// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";

export interface RotatingFileSinkOptions {
  readonly filePath: string;
  readonly maxBytes: number;
  readonly maxFiles: number;
  readonly throwOnError?: boolean;
}

export class RotatingFileSinkConfigurationError extends Schema.TaggedErrorClass<RotatingFileSinkConfigurationError>()(
  "RotatingFileSinkConfigurationError",
  {
    option: Schema.Literals(["maxBytes", "maxFiles"]),
    received: Schema.Number,
    minimum: Schema.Number,
  },
) {
  override get message(): string {
    return `${this.option} must be >= ${this.minimum} (received ${this.received})`;
  }
}

export class RotatingFileSinkError extends Schema.TaggedErrorClass<RotatingFileSinkError>()(
  "RotatingFileSinkError",
  {
    operation: Schema.Literals(["initialize", "read", "write", "rotate", "prune"]),
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} rotating log file ${this.filePath}`;
  }
}

const isRotatingFileSinkError = Schema.is(RotatingFileSinkError);

// Log files hold provider events and tool results, so only the owner may read them.
const LOG_DIRECTORY_MODE = 0o700;
const LOG_FILE_MODE = 0o600;
const REDACTED = "[REDACTED]";
const SECRET_ENV_NAME = /(?:API_KEY|_TOKEN|_SECRET|PASSWORD)$/;
const MIN_REGISTERED_SECRET_LENGTH = 16;
const registeredSecrets = new Set<string>();
let environmentSecretsRegistered = false;

/** Values replaced with a placeholder before any rotating log write. */
export function registerLogSecret(value: string | undefined): void {
  if (value && value.length >= MIN_REGISTERED_SECRET_LENGTH) registeredSecrets.add(value);
}

const registerEnvironmentSecrets = () => {
  if (environmentSecretsRegistered) return;
  environmentSecretsRegistered = true;
  for (const [name, value] of Object.entries(process.env)) {
    if (SECRET_ENV_NAME.test(name)) registerLogSecret(value);
  }
};

// Token and PEM bodies exclude quotes and backslashes (except escaped newlines), so a
// match never spans JSON strings and the placeholder keeps each ndjson line parseable.
const BEARER_TOKEN = /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]+-----(?:[A-Za-z0-9+/=\s:,-]|\\[nr])*?-----END [A-Z0-9 ]+-----/g;

export function redactLogText(text: string): string {
  registerEnvironmentSecrets();
  let result = text;
  if (result.includes("Bearer") || result.includes("bearer") || result.includes("BEARER")) result = result.replace(BEARER_TOKEN, `$1${REDACTED}`);
  if (result.includes("-----BEGIN ")) result = result.replace(PEM_BLOCK, REDACTED);
  for (const secret of registeredSecrets) {
    if (result.includes(secret)) result = result.split(secret).join(REDACTED);
  }
  return result;
}

const warnLogPermission = (filePath: string, cause: unknown) => {
  const code = cause instanceof Error && "code" in cause ? String(cause.code) : "unknown";
  process.emitWarning(`Could not restrict log file permissions to owner-only (${code}): ${filePath}`);
};

const isFileNotFoundError = (cause: unknown): cause is NodeJS.ErrnoException =>
  cause instanceof Error && "code" in cause && cause.code === "ENOENT";

export class RotatingFileSink {
  private readonly filePath: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly throwOnError: boolean;
  private currentSize = 0;

  constructor(options: RotatingFileSinkOptions) {
    if (options.maxBytes < 1) {
      throw new RotatingFileSinkConfigurationError({
        option: "maxBytes",
        received: options.maxBytes,
        minimum: 1,
      });
    }
    if (options.maxFiles < 1) {
      throw new RotatingFileSinkConfigurationError({
        option: "maxFiles",
        received: options.maxFiles,
        minimum: 1,
      });
    }

    this.filePath = options.filePath;
    this.maxBytes = options.maxBytes;
    this.maxFiles = options.maxFiles;
    this.throwOnError = options.throwOnError ?? false;

    try {
      NodeFS.mkdirSync(NodePath.dirname(this.filePath), { recursive: true, mode: LOG_DIRECTORY_MODE });
    } catch (cause) {
      throw new RotatingFileSinkError({
        operation: "initialize",
        filePath: this.filePath,
        cause,
      });
    }
    this.pruneOverflowBackups();
    this.restrictExistingFiles();
    this.currentSize = this.readCurrentSize();
  }

  write(chunk: string | Buffer): void {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const redacted = redactLogText(text);
    const buffer = redacted !== text ? Buffer.from(redacted) : typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    if (buffer.length === 0) return;

    try {
      if (this.currentSize > 0 && this.currentSize + buffer.length > this.maxBytes) {
        this.rotate();
      }

      NodeFS.appendFileSync(this.filePath, buffer, { mode: LOG_FILE_MODE });
      this.currentSize += buffer.length;
    } catch (cause) {
      if (isRotatingFileSinkError(cause)) {
        throw cause;
      }
      if (this.throwOnError) {
        throw new RotatingFileSinkError({
          operation: "write",
          filePath: this.filePath,
          cause,
        });
      }
      this.currentSize = this.readCurrentSize();
    }
  }

  private rotate(): void {
    try {
      const oldest = this.withSuffix(this.maxFiles);
      if (NodeFS.existsSync(oldest)) {
        NodeFS.rmSync(oldest, { force: true });
      }

      for (let index = this.maxFiles - 1; index >= 1; index -= 1) {
        const source = this.withSuffix(index);
        const target = this.withSuffix(index + 1);
        if (NodeFS.existsSync(source)) {
          NodeFS.renameSync(source, target);
        }
      }

      if (NodeFS.existsSync(this.filePath)) {
        NodeFS.renameSync(this.filePath, this.withSuffix(1));
      }

      this.currentSize = 0;
    } catch (cause) {
      if (this.throwOnError) {
        throw new RotatingFileSinkError({
          operation: "rotate",
          filePath: this.filePath,
          cause,
        });
      }
      this.currentSize = this.readCurrentSize();
    }
  }

  // Files created before logs were owner-only keep their old mode until tightened here.
  private restrictExistingFiles(): void {
    for (let index = 0; index <= this.maxFiles; index += 1) {
      const filePath = index === 0 ? this.filePath : this.withSuffix(index);
      try {
        if ((NodeFS.statSync(filePath).mode & 0o077) !== 0) NodeFS.chmodSync(filePath, LOG_FILE_MODE);
      } catch (cause) {
        if (!isFileNotFoundError(cause)) warnLogPermission(filePath, cause);
      }
    }
  }

  private pruneOverflowBackups(): void {
    try {
      const dir = NodePath.dirname(this.filePath);
      const baseName = NodePath.basename(this.filePath);
      for (const entry of NodeFS.readdirSync(dir)) {
        if (!entry.startsWith(`${baseName}.`)) continue;
        const suffix = Number(entry.slice(baseName.length + 1));
        if (!Number.isInteger(suffix) || suffix <= this.maxFiles) continue;
        NodeFS.rmSync(NodePath.join(dir, entry), { force: true });
      }
    } catch (cause) {
      if (this.throwOnError) {
        throw new RotatingFileSinkError({
          operation: "prune",
          filePath: this.filePath,
          cause,
        });
      }
    }
  }

  private readCurrentSize(): number {
    try {
      return NodeFS.statSync(this.filePath).size;
    } catch (cause) {
      if (isFileNotFoundError(cause)) {
        return 0;
      }
      throw new RotatingFileSinkError({
        operation: "read",
        filePath: this.filePath,
        cause,
      });
    }
  }

  private withSuffix(index: number): string {
    return `${this.filePath}.${index}`;
  }
}
