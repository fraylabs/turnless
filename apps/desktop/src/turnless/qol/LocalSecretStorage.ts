// @effect-diagnostics nodeBuiltinImport:off - synchronous main-process secret storage keeps migration and replacement atomic.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";

const PREFIX = Buffer.from("t3-local-v1:");

export function usesLocalSecretStorage(stateDir: string): boolean {
  try {
    const config = JSON.parse(
      NodeFS.readFileSync(NodePath.join(stateDir, "secret-storage.json"), "utf8"),
    );
    if (config.backend === "local-file") return true;
    if (config.backend === "keychain") return false;
    throw new Error("Unknown desktop secret storage backend.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function hasLocalSecretStorage(stateDir: string): boolean {
  return NodeFS.existsSync(NodePath.join(stateDir, "secrets", "desktop-storage.key"));
}

export function isLocalSecret(value: Uint8Array): boolean {
  return Buffer.from(value).subarray(0, PREFIX.length).equals(PREFIX);
}

export function writePrivateDocument(file: string, value: unknown): void {
  const temporary = `${file}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    NodeFS.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    NodeFS.renameSync(temporary, file);
  } finally {
    NodeFS.rmSync(temporary, { force: true });
  }
}

export function createLocalSecretStorage(stateDir: string) {
  const keyDirectory = NodePath.join(stateDir, "secrets");
  const keyPath = NodePath.join(keyDirectory, "desktop-storage.key");
  function key(create: boolean): Buffer {
    if (create) {
      NodeFS.mkdirSync(keyDirectory, { recursive: true, mode: 0o700 });
      try {
        NodeFS.writeFileSync(keyPath, NodeCrypto.randomBytes(32), { mode: 0o600, flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const directoryStat = NodeFS.lstatSync(keyDirectory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() ||
      directoryStat.uid !== process.getuid?.()) {
      throw new Error("Desktop storage key directory must be owned by this account and cannot be a symlink.");
    }
    NodeFS.chmodSync(keyDirectory, 0o700);
    const fd = NodeFS.openSync(keyPath, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
    try {
      const stat = NodeFS.fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
        throw new Error("Desktop storage key must be a private file owned by the current user.");
      }
      const value = NodeFS.readFileSync(fd);
      if (value.length !== 32) throw new Error("Invalid desktop storage key.");
      return value;
    } finally {
      NodeFS.closeSync(fd);
    }
  }
  return {
    encrypt(value: string): Uint8Array {
      const iv = NodeCrypto.randomBytes(12);
      const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key(true), iv);
      cipher.setAAD(PREFIX);
      const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([PREFIX, iv, cipher.getAuthTag(), ciphertext]);
    },
    decrypt(value: Uint8Array): string {
      const bytes = Buffer.from(value);
      if (!isLocalSecret(bytes) || bytes.length < PREFIX.length + 28) {
        throw new Error("Invalid local desktop secret.");
      }
      const offset = PREFIX.length;
      const decipher = NodeCrypto.createDecipheriv(
        "aes-256-gcm",
        key(false),
        bytes.subarray(offset, offset + 12),
      );
      decipher.setAAD(PREFIX);
      decipher.setAuthTag(bytes.subarray(offset + 12, offset + 28));
      return Buffer.concat([
        decipher.update(bytes.subarray(offset + 28)),
        decipher.final(),
      ]).toString("utf8");
    },
  };
}

export function createDesktopTokenStorage(
  stateDir: string,
  decryptLegacy: (value: Uint8Array) => string,
  encryptLegacy?: (value: string) => Uint8Array,
) {
  const file = NodePath.join(stateDir, "clerk-tokens.json");
  const local = createLocalSecretStorage(stateDir);
  const prefix = encryptLegacy ? "enc:" : "local:";
  const encode = (value: string) =>
    prefix +
    Buffer.from(encryptLegacy ? encryptLegacy(value) : local.encrypt(value)).toString("base64");
  function read(): Record<string, string> {
    try {
      const document: unknown = JSON.parse(NodeFS.readFileSync(file, "utf8"));
      if (
        !document ||
        typeof document !== "object" ||
        Array.isArray(document) ||
        Object.values(document).some((value) => typeof value !== "string")
      ) {
        throw new Error("Invalid desktop token document.");
      }
      return document as Record<string, string>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }
  return {
    getItem(name: string): string | null {
      const document = read();
      const stored = Object.hasOwn(document, name) ? document[name] : undefined;
      if (stored === undefined) return null;
      const value = stored.startsWith("local:")
        ? local.decrypt(Buffer.from(stored.slice(6), "base64"))
        : stored.startsWith("raw:")
          ? stored.slice(4)
          : stored.startsWith("enc:")
            ? decryptLegacy(Buffer.from(stored.slice(4), "base64"))
            : undefined;
      if (value === undefined) throw new Error("Unknown desktop token format.");
      if (!stored.startsWith(prefix)) {
        document[name] = encode(value);
        writePrivateDocument(file, document);
      }
      return value;
    },
    setItem(name: string, value: string): void {
      const document = read();
      Object.defineProperty(document, name, {
        value: encode(value),
        enumerable: true,
        configurable: true,
        writable: true,
      });
      writePrivateDocument(file, document);
    },
    removeItem(name: string): void {
      const document = read();
      delete document[name];
      writePrivateDocument(file, document);
    },
  };
}
