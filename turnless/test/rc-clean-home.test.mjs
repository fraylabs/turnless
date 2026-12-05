// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawnSync } from "node:child_process";
import { cleanup, checkpoint } from "../rc-clean-home.mjs";
function setup(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "rc-test-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const root = path.join(fs.realpathSync(parent), ".turnless/tmp");
  fs.mkdirSync(root, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(root, "r."));
  const run = fs.mkdtempSync(path.join(scratch, "clean-install."));
  const tmp = fs.mkdtempSync(path.join(root, "t."));
  for (const name of ["home", "data/home/.codex", "data/home/.claude", "tmp"])
    fs.mkdirSync(path.join(run, name), { recursive: true });
  const receipt = {
    schema: "turnless.rc-clean-home.v1",
    run,
    scratchParent: root,
    temporaryDirectory: tmp,
    startedAt: new Date().toISOString(),
    checkpoints: [],
  };
  fs.writeFileSync(path.join(run, "rc-receipt.json"), JSON.stringify(receipt));
  return { run, tmp, root, receipt };
}
test("stub CLIs begin signed out, write only scoped fake logins, and cleanup preserves receipt", (t) => {
  const { run, tmp } = setup(t);
  const bin = path.join(run, "data/home/.local/bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(
    path.join(bin, "scenario.json"),
    JSON.stringify({ codex: "success", claude: "success" }),
  );
  for (const provider of ["codex", "claude"]) {
    const file = path.join(bin, provider);
    fs.copyFileSync(new URL("../fixtures/provider-setup-cli.mjs", import.meta.url), file);
    const home = path.join(run, "data/home");
    const environment = {
      HOME: home,
      CODEX_HOME: path.join(home, ".codex"),
      CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    };
    assert.deepEqual(
      fs.readdirSync(environment[provider === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"]),
      [],
    );
    const result = spawnSync(
      process.execPath,
      [file, ...(provider === "codex" ? ["login"] : ["auth", "login"])],
      { env: environment, encoding: "utf8", timeout: 10000 },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Fixture sign-in complete/);
    const login = path.join(
      environment[provider === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"],
      provider === "codex" ? "auth.json" : ".credentials.json",
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(login)), { fixture: true });
  }
  checkpoint(run, "ready");
  assert.throws(() => cleanup(run), /Quit this app/);
  const external = path.join(path.dirname(run), "original-login");
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, "untouched"), "do not remove");
  fs.symlinkSync(external, path.join(run, "data/home/keychain-link"));
  fs.writeFileSync(path.join(run, "exit-code.txt"), "0");
  fs.writeFileSync(path.join(run, "launch.log"), "temporary authorization URL");
  fs.mkdirSync(path.join(run, "data/chromium"));
  const licence = { version: "candidate-test", acceptedAt: "2026-10-08T00:00:00.000Z" };
  fs.writeFileSync(path.join(run, "data/chromium/turnless-licence.json"), JSON.stringify(licence));
  const receipt = cleanup(run);
  assert.equal(receipt.providerHomesRemoved, true);
  assert.equal(receipt.checkpoints[0].label, "ready");
  assert.deepEqual(receipt.licenceAcceptance, licence);
  assert.equal(fs.existsSync(path.join(run, "data")), false);
  assert.equal(fs.existsSync(tmp), false);
  assert.equal(fs.existsSync(path.join(run, "launch.log")), false);
  assert.equal(fs.readFileSync(path.join(external, "untouched"), "utf8"), "do not remove");
  assert.deepEqual(cleanup(run), receipt);
});
test("cleanup refuses redirected homes and never follows them", (t) => {
  const { run, root } = setup(t);
  fs.writeFileSync(path.join(run, "exit-code.txt"), "0");
  fs.rmSync(path.join(run, "home"), { recursive: true });
  fs.symlinkSync(root, path.join(run, "home"));
  assert.throws(() => cleanup(run), /redirected/);
  assert.equal(fs.existsSync(path.join(run, "data")), true);
});
test("checkpoints accept only bounded labels; a scoped Claude session requires logout", (t) => {
  const { run, receipt } = setup(t);
  assert.throws(() => checkpoint(run, "auth-token-value"), /Unknown checkpoint/);
  fs.writeFileSync(path.join(run, "exit-code.txt"), "0");
  receipt.claudeSignedIn = true;
  fs.writeFileSync(path.join(run, "rc-receipt.json"), JSON.stringify(receipt));
  assert.throws(() => cleanup(run), /scoped Claude CLI auth logout/);
});
