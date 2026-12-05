// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import themeModule from "../modules/branding/theme.cjs";
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../bootstrap.cjs", import.meta.url), "utf8");
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "turnless-bootstrap-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function run(
  root,
  accountHome = os.userInfo().homedir,
  discovery = () => ({}),
  inherited = {},
  brandOverride = {},
) {
  const env = {
    TURNLESS_EXPERIMENT_ROOT: root,
    HOME: "/unrelated-home",
    T3CODE_HOME: "/unrelated-t3",
    ...inherited,
  };
  if (env.TURNLESS_EXPERIMENT_ROOT === undefined) delete env.TURNLESS_EXPERIMENT_ROOT;
  let loaded = false;
  vm.runInNewContext(source, {
    process: { env },
    require(name) {
      if (name === "./modules/branding/brand.json")
        return {
          ...JSON.parse(
            fs.readFileSync(new URL("../modules/branding/brand.json", import.meta.url), "utf8"),
          ),
          ...brandOverride,
        };
      if (name === "./modules/branding/theme.cjs") return themeModule;
      if (name === "./modules/branding/provider-logins.cjs")
        return { existingUserEnvironment: discovery };
      if (name === "node:fs") return fs;
      if (name === "node:path") return path;
      if (name === "node:os")
        return { ...os, userInfo: () => ({ ...os.userInfo(), homedir: accountHome }) };
      assert.equal(name, "../apps/desktop/dist-electron/main.cjs");
      loaded = true;
    },
  });
  return { env, loaded };
}
test("bootstrap disables agents in Dev and scratch unless a plain opt-in file exists", (t) => {
  const root = fixture(t), home = fixture(t);
  assert.equal(run(root).env.TURNLESS_AGENTS_OFF, "1");
  assert.equal(run(root, home, undefined, { TURNLESS_EXPERIMENT_ROOT: undefined }, { devOpenMcp: false }).env.TURNLESS_AGENTS_OFF, undefined);
  const dev = run(root, home, undefined, { TURNLESS_EXPERIMENT_ROOT: undefined }, { devOpenMcp: true });
  assert.equal(dev.env.TURNLESS_AGENTS_OFF, "1");
  fs.writeFileSync(path.join(dev.env.TURNLESS_EXPERIMENT_ROOT, "agents-on"), "");
  assert.equal(run(root, home, undefined, { TURNLESS_EXPERIMENT_ROOT: undefined }, { devOpenMcp: true }).env.TURNLESS_AGENTS_OFF, undefined);
  fs.writeFileSync(path.join(root, "agents-on"), "");
  assert.equal(run(root).env.TURNLESS_AGENTS_OFF, undefined);
  fs.unlinkSync(path.join(root, "agents-on"));
  fs.symlinkSync(path.join(root, "t3"), path.join(root, "agents-on"));
  assert.equal(run(root).env.TURNLESS_AGENTS_OFF, "1");
});
test("candidate relaunch inheriting its default root keeps agents enabled", (t) => {
  const root = fixture(t), home = fixture(t);
  const brand = { devOpenMcp: false };
  const first = run(root, home, undefined, { TURNLESS_EXPERIMENT_ROOT: undefined }, brand);
  assert.equal(first.env.TURNLESS_AGENTS_OFF, undefined);
  const relaunched = run(root, home, undefined, { TURNLESS_EXPERIMENT_ROOT: first.env.TURNLESS_EXPERIMENT_ROOT }, brand);
  assert.equal(relaunched.env.TURNLESS_AGENTS_OFF, undefined);
});
test("candidate bootstrap uses only its own home and preserves chosen secret backend", (t) => {
  const root = fixture(t);
  const first = run(root);
  assert.equal(first.loaded, true);
  assert.equal(first.env.HOME, path.join(root, "home"));
  assert.equal(first.env.T3CODE_HOME, path.join(root, "t3"));
  assert.equal(first.env.T3CODE_DISABLE_AUTO_UPDATE, "true");
  assert.equal(first.env.TURNLESS_SUBSCRIPTION_POOLING_DEFAULT, "false");
  const storage = path.join(root, "t3/userdata/secret-storage.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(storage, "utf8")), { backend: "local-file" });
  fs.writeFileSync(storage, JSON.stringify({ backend: "keychain" }));
  run(root);
  assert.deepEqual(JSON.parse(fs.readFileSync(storage, "utf8")), { backend: "keychain" });
});
test("candidate bootstrap refuses a redirected T3 directory before creating userdata", (t) => {
  const root = fixture(t),
    outside = fixture(t);
  fs.symlinkSync(outside, path.join(root, "t3"));
  assert.throws(() => run(root), /cannot be symlinks/);
  assert.equal(fs.existsSync(path.join(outside, "userdata")), false);
});
test("candidate bootstrap refuses redirected storage configuration", (t) => {
  const root = fixture(t),
    outside = fixture(t);
  fs.mkdirSync(path.join(root, "t3/userdata"), { recursive: true });
  const target = path.join(outside, "settings.json");
  fs.writeFileSync(target, "untouched");
  fs.symlinkSync(target, path.join(root, "t3/userdata/secret-storage.json"));
  assert.throws(() => run(root), /cannot be a symlink/);
  assert.equal(fs.readFileSync(target, "utf8"), "untouched");
});
test("explicit migration preserves provider home but never changes candidate userdata", (t) => {
  const root = fixture(t),
    home = fixture(t);
  fs.writeFileSync(
    path.join(root, "migration-profile.json"),
    JSON.stringify({
      version: "turnless.migration-profile.v1",
      providerHome: home,
    }),
  );
  const result = run(root);
  assert.equal(result.env.HOME, fs.realpathSync(home));
  assert.equal(result.env.T3CODE_HOME, path.join(root, "t3"));
  assert.equal(result.loaded, true);
  fs.writeFileSync(
    path.join(root, "migration-profile.json"),
    JSON.stringify({
      version: "turnless.migration-profile.v1",
      providerHome: home,
      t3Home: home,
    }),
  );
  assert.throws(() => run(root), /Invalid migration provider home/);
});

test("migration profile cannot be redirected by a symlink", (t) => {
  const root = fixture(t),
    outside = fixture(t);
  const file = path.join(outside, "profile.json");
  fs.writeFileSync(
    file,
    JSON.stringify({ version: "turnless.migration-profile.v1", providerHome: outside }),
  );
  fs.symlinkSync(file, path.join(root, "migration-profile.json"));
  assert.throws(() => run(root), /regular file/);
});

test("migration preserves the inherited provider environment without default-login discovery", (t) => {
  const root = fixture(t),
    home = fs.realpathSync(fixture(t));
  fs.writeFileSync(
    path.join(root, "migration-profile.json"),
    JSON.stringify({
      version: "turnless.migration-profile.v1",
      providerHome: home,
    }),
  );
  const inherited = { CLAUDE_CONFIG_DIR: "/account/custom", CODEX_HOME: "/account/codex" };
  let discoveries = 0;
  const { env, loaded } = run(
    root,
    home,
    () => {
      discoveries++;
      return { CLAUDE_CONFIG_DIR: "/wrong-default", CLAUDE_SECURESTORAGE_CONFIG_DIR: "" };
    },
    inherited,
  );
  assert.equal(loaded, true);
  assert.equal(discoveries, 0);
  assert.equal(env.HOME, home);
  assert.equal(env.CLAUDE_CONFIG_DIR, inherited.CLAUDE_CONFIG_DIR);
  assert.equal(env.CODEX_HOME, inherited.CODEX_HOME);
  assert.equal(Object.hasOwn(env, "CLAUDE_SECURESTORAGE_CONFIG_DIR"), false);
});

test("Turnless defaults apply once and preserve later choices", (t) => {
  const root = fixture(t);
  run(root);
  const file = path.join(root, "t3/userdata/settings.json");
  assert.equal(JSON.parse(fs.readFileSync(file)).defaultTheme, "turnless");
  fs.writeFileSync(file, JSON.stringify({ defaultTheme: "ocean", unrelated: true }));
  run(root);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { defaultTheme: "ocean", unrelated: true });
  fs.writeFileSync(file, "{}");
  run(root);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), {});
});

test("default branded account root remains stable after HOME mutation and Finder relaunch", (t) => {
  const home = fixture(t);
  const brand = JSON.parse(
    fs.readFileSync(new URL("../modules/branding/brand.json", import.meta.url)),
  );
  const expected = path.join(home, "Library/Application Support", brand.productName);
  const first = run(undefined, home);
  assert.equal(first.env.TURNLESS_EXPERIMENT_ROOT, expected);
  assert.equal(first.env.HOME, path.join(expected, "home"));
  assert.equal(run(expected, home).env.TURNLESS_EXPERIMENT_ROOT, expected);
  assert.equal(run(undefined, home).env.TURNLESS_EXPERIMENT_ROOT, expected);
});

test("optional provider discovery cannot block startup", (t) => {
  const root = fixture(t);
  const result = run(root, fixture(t), () => {
    throw Error("provider profile cannot be redirected");
  });
  assert.equal(result.loaded, true);
  assert.equal(result.env.HOME, path.join(root, "home"));
});
test("provider environment is preserved while application data stays private", (t) => {
  const root = fixture(t);
  const result = run(root, fixture(t), () => ({
    CODEX_HOME: "/existing/codex",
    CLAUDE_CONFIG_DIR: "/existing/claude",
  }));
  assert.equal(result.loaded, true);
  assert.equal(result.env.CODEX_HOME, "/existing/codex");
  assert.equal(result.env.CLAUDE_CONFIG_DIR, "/existing/claude");
  assert.equal(result.env.T3CODE_HOME, path.join(root, "t3"));
});

test("empty launch environment restores the CLI account name and preserves an explicit name", (t) => {
  assert.equal(run(fixture(t)).env.USER, os.userInfo().username);
  assert.equal(
    run(fixture(t), os.userInfo().homedir, () => ({}), { USER: "existing-user" }).env.USER,
    "existing-user",
  );
});

test("bootstrap respects an explicitly managed updater disable without forcing it on public installs", (t) => {
  const root = fixture(t);
  const managed = run(root, os.userInfo().homedir, () => ({}), {
    T3CODE_DISABLE_AUTO_UPDATE: "true",
  });
  assert.equal(managed.env.T3CODE_DISABLE_AUTO_UPDATE, "true");
});

test("public/QA brands opt in to updates and default subscription pooling off", (t) => {
  const result = run(
    fixture(t),
    os.userInfo().homedir,
    () => ({}),
    {},
    { updateFeed: true, subscriptionPoolingDefault: false },
  );
  assert.equal(result.env.T3CODE_DISABLE_AUTO_UPDATE, undefined);
  assert.equal(result.env.TURNLESS_SUBSCRIPTION_POOLING_DEFAULT, "false");
});
test("A renamed candidate app uses explicit brand policy, not its display name", (t) => {
  const result = run(
    fixture(t),
    os.userInfo().homedir,
    () => ({}),
    {},
    {
      productName: "Turnless Candidate",
      appId: "org.example.turnless.candidate",
    },
  );
  assert.equal(result.env.TURNLESS_SUBSCRIPTION_POOLING_DEFAULT, "false");
  assert.equal(result.env.T3CODE_DISABLE_AUTO_UPDATE, "true");
});

test("dev-open MCP follows the brand flag, not the app identifier", (t) => {
  const home = os.userInfo().homedir;
  const enabled = run(fixture(t), home, () => ({}), {}, { devOpenMcp: true });
  assert.equal(enabled.env.TURNLESS_DEV_OPEN_MCP, "1");
  const disabled = run(
    fixture(t),
    home,
    () => ({}),
    { TURNLESS_DEV_OPEN_MCP: "1" },
    {
      devOpenMcp: false,
    },
  );
  assert.equal(disabled.env.TURNLESS_DEV_OPEN_MCP, undefined);
  const renamed = run(
    fixture(t),
    home,
    () => ({}),
    { TURNLESS_DEV_OPEN_MCP: "1" },
    {
      appId: "org.example.turnless.dev",
      devOpenMcp: false,
    },
  );
  assert.equal(renamed.env.TURNLESS_DEV_OPEN_MCP, undefined);
});

test("the packaged brand names the workspace folder, overriding anything inherited", (t) => {
  const home = os.userInfo().homedir;
  assert.equal(run(fixture(t), home).env.TURNLESS_WORKSPACE_DIR, ".turnless");
  const inherited = { TURNLESS_WORKSPACE_DIR: ".turnless" };
  const publicBrand = run(fixture(t), home, () => ({}), inherited, {
    workspaceDirName: ".turnless",
  });
  assert.equal(publicBrand.env.TURNLESS_WORKSPACE_DIR, ".turnless");
});
