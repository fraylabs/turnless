// @effect-diagnostics nodeBuiltinImport:off - real filesystem fixtures verify secret permissions and atomic migration.
import { describe, it, expect } from "vite-plus/test";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  createLocalSecretStorage,
  createDesktopTokenStorage,
  usesLocalSecretStorage,
} from "./LocalSecretStorage.ts";

function fixture(run: (dir: string) => void) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-local-secrets-"));
  try {
    run(dir);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

describe("local desktop secrets", () => {
  it("round trips across restarts with a private key and rejects tampering", () =>
    fixture((dir) => {
      const first = createLocalSecretStorage(dir).encrypt("saved-token");
      const next = createLocalSecretStorage(dir);
      expect(next.decrypt(first)).toBe("saved-token");
      expect(NodeFS.statSync(NodePath.join(dir, "secrets/desktop-storage.key")).mode & 0o777).toBe(
        0o600,
      );
      const changed = Buffer.from(first);
      changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
      expect(() => next.decrypt(changed)).toThrow();
      NodeFS.unlinkSync(NodePath.join(dir, "secrets/desktop-storage.key"));
      expect(() => next.decrypt(first)).toThrow();
      expect(NodeFS.existsSync(NodePath.join(dir, "secrets/desktop-storage.key"))).toBe(false);
    }));
  it("migrates existing Clerk tokens once and preserves unrelated entries", () =>
    fixture((dir) => {
      const file = NodePath.join(dir, "clerk-tokens.json");
      NodeFS.writeFileSync(file, JSON.stringify({ session: "enc:b2xk", other: "raw:other-token" }));
      let calls = 0;
      const store = createDesktopTokenStorage(dir, () => {
        calls++;
        return "existing-token";
      });
      expect(store.getItem("session")).toBe("existing-token");
      expect(store.getItem("session")).toBe("existing-token");
      expect(calls).toBe(1);
      expect(JSON.parse(NodeFS.readFileSync(file, "utf8")).other).toBe("raw:other-token");
      expect(NodeFS.statSync(file).mode & 0o777).toBe(0o600);
      expect(store.getItem("other")).toBe("other-token");
      store.setItem("session", "replacement");
      expect(
        createDesktopTokenStorage(dir, () => {
          throw Error("must not use Keychain");
        }).getItem("session"),
      ).toBe("replacement");
      store.removeItem("session");
      expect(store.getItem("session")).toBeNull();
    }));
  it("can move local tokens back to the OS store without losing the session", () =>
    fixture((dir) => {
      createDesktopTokenStorage(dir, () => {
        throw Error("unused");
      }).setItem("session", "retained");
      const restored = createDesktopTokenStorage(
        dir,
        (bytes) => Buffer.from(bytes).toString("utf8"),
        (value) => Buffer.from(value),
      );
      expect(restored.getItem("session")).toBe("retained");
      expect(
        JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "clerk-tokens.json"), "utf8")).session,
      ).toBe("enc:cmV0YWluZWQ=");
      expect(restored.getItem("session")).toBe("retained");
    }));
  it("preserves encrypted data when legacy unlock is denied", () =>
    fixture((dir) => {
      const file = NodePath.join(dir, "clerk-tokens.json");
      const original = JSON.stringify({ session: "enc:b2xk" });
      NodeFS.writeFileSync(file, original);
      expect(() =>
        createDesktopTokenStorage(dir, () => {
          throw Error("denied");
        }).getItem("session"),
      ).toThrow("denied");
      expect(NodeFS.readFileSync(file, "utf8")).toBe(original);
    }));
  it("requires an explicit supported backend selection", () =>
    fixture((dir) => {
      expect(usesLocalSecretStorage(dir)).toBe(false);
      NodeFS.writeFileSync(NodePath.join(dir, "secret-storage.json"), '{"backend":"local-file"}');
      expect(usesLocalSecretStorage(dir)).toBe(true);
      NodeFS.writeFileSync(NodePath.join(dir, "secret-storage.json"), '{"backend":"wrong"}');
      expect(() => usesLocalSecretStorage(dir)).toThrow();
    }));
});
