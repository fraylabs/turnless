// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import reuse from "../modules/branding/provider-logins.cjs";

function fixture(t) {
  // macOS's /var temp spelling may be a symlink to /private/var. Discovery
  // intentionally returns canonical paths, so expected fixture paths must too.
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "turnless-login-test-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}
for (const [folder, key, file] of [
  [".codex", "CODEX_HOME", "auth.json"],
  [".claude", "CLAUDE_CONFIG_DIR", ".credentials.json"],
]) {
  test(`${key} uses one file and observes atomic refreshes in both directions`, (t) => {
    const home = fixture(t);
    const sourceDir = path.join(home, folder);
    fs.mkdirSync(sourceDir);
    const source = path.join(sourceDir, file);
    fs.writeFileSync(source, "fake initial login");
    const environment = reuse.existingUserEnvironment(home);
    const runtime = path.join(environment[key], file);
    assert.equal(fs.realpathSync(runtime), fs.realpathSync(source));
    assert.equal(fs.statSync(runtime).ino, fs.statSync(source).ino);
    for (const [writer, reader, value] of [
      [source, runtime, "fake CLI refresh"],
      [runtime, source, "fake app CLI refresh"],
    ]) {
      fs.writeFileSync(writer + ".new", value);
      fs.renameSync(writer + ".new", writer);
      assert.equal(fs.readFileSync(reader, "utf8"), value);
      assert.equal(fs.statSync(reader).ino, fs.statSync(writer).ino);
    }
    assert.deepEqual(fs.readdirSync(home), [folder]);
  });
}
test("discovery never reads credentials and respects explicit config folders", (t) => {
  const home = fixture(t);
  const custom = path.join(home, "custom");
  fs.mkdirSync(custom);
  fs.writeFileSync(path.join(custom, "auth.json"), "fake fixture");
  const originalRead = fs.readFileSync;
  const originalCopy = fs.copyFileSync;
  fs.readFileSync = fs.copyFileSync = () => {
    throw Error("credential contents forbidden");
  };
  try {
    assert.equal(reuse.existingUserEnvironment(home, { CODEX_HOME: custom }).CODEX_HOME, custom);
  } finally {
    fs.readFileSync = originalRead;
    fs.copyFileSync = originalCopy;
  }
});
test("config paths through a filesystem alias still use the original login file", (t) => {
  const home = fixture(t);
  const sourceDir = path.join(home, "original");
  const alias = path.join(home, "alias");
  fs.mkdirSync(sourceDir);
  fs.writeFileSync(path.join(sourceDir, "auth.json"), "fake login");
  fs.symlinkSync(sourceDir, alias);
  const reused = reuse.existingUserEnvironment(home, { CODEX_HOME: alias }).CODEX_HOME;
  assert.equal(reused, fs.realpathSync(alias));
  assert.equal(fs.statSync(path.join(reused, "auth.json")).ino, fs.statSync(path.join(alias, "auth.json")).ino);
});
test("empty, missing, redirected and unreadable discovery falls back without throwing", (t) => {
  const home = fixture(t);
  assert.deepEqual(reuse.existingUserEnvironment(home), {});
  assert.deepEqual(reuse.existingUserEnvironment("/missing-turnless-test-home"), {});
  assert.deepEqual(reuse.existingUserEnvironment(null), {});
  fs.symlinkSync(path.join(home, "missing"), path.join(home, ".codex"));
  assert.deepEqual(reuse.existingUserEnvironment(home), {});
  const originalStat = fs.statSync;
  fs.statSync = () => {
    throw Object.assign(Error("denied"), { code: "EACCES" });
  };
  try {
    assert.deepEqual(reuse.existingUserEnvironment(home), {});
  } finally {
    fs.statSync = originalStat;
  }
});
test("git identity and gh login reuse their original config paths without copying", (t) => {
  const home = fixture(t);
  fs.writeFileSync(path.join(home, ".gitconfig"), "fake identity");
  fs.mkdirSync(path.join(home, ".config/gh"), { recursive: true });
  const environment = reuse.existingUserEnvironment(home);
  assert.equal(environment.GIT_CONFIG_GLOBAL, path.join(home, ".gitconfig"));
  assert.equal(environment.GH_CONFIG_DIR, path.join(home, ".config/gh"));
});

test("implicit Claude reuse preserves the default keychain service and explicit profiles preserve their scope", (t) => {
  const home = fixture(t);
  fs.mkdirSync(path.join(home, ".claude"));
  assert.equal(reuse.existingUserEnvironment(home).CLAUDE_SECURESTORAGE_CONFIG_DIR, "");
  assert.equal(
    reuse.existingUserEnvironment(home, { CLAUDE_CONFIG_DIR: "" }).CLAUDE_SECURESTORAGE_CONFIG_DIR,
    "",
  );
  assert.equal(
    reuse.existingUserEnvironment(home, { CLAUDE_CONFIG_DIR: path.join(home, ".claude") })
      .CLAUDE_SECURESTORAGE_CONFIG_DIR,
    undefined,
  );
  assert.equal(
    reuse.existingUserEnvironment(home, { CLAUDE_SECURESTORAGE_CONFIG_DIR: "/explicit-scope" })
      .CLAUDE_SECURESTORAGE_CONFIG_DIR,
    undefined,
  );
});
