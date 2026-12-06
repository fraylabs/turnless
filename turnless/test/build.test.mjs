// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import url from "node:url";
import vm from "node:vm";

async function build(
  environment,
  argv = ["node", "build.mjs", "/isolated-output", "1.0.0-beta.2", "dev"],
) {
  let command;
  const script = fs
    .readFileSync(new URL("../build.mjs", import.meta.url), "utf8")
    .replace(/^import .*;\n/gm, "")
    .replaceAll("import.meta.url", JSON.stringify(new URL("../build.mjs", import.meta.url).href));
  await vm.runInNewContext(
    `(async () => {\n${script}\n})();`,
    {
      NodeFS: fs,
      NodePath: path,
      NodeURL: url,
      NodeChildProcess: {
        spawn: (executable, args, options) => {
          command = { executable, args, options };
          return { on() {} };
        },
      },
      process: {
        env: environment,
        execPath: "/opt/test/node",
        argv,
      },
    },
    { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER },
  );
  return command;
}

test("ordinary builds configure updates without inheriting the live agent environment", async () => {
  const result = await build({
    HOME: "/test/home",
    PATH: "/usr/bin",
    LIVE_AGENT_TOKEN: "fixture-secret",
    T3CODE_DISABLE_AUTO_UPDATE: "true",
    TURNLESS_UPDATE_QA_ID: "unused",
  });
  assert.equal(result.options.env.LIVE_AGENT_TOKEN, undefined);
  assert.equal(result.options.env.T3CODE_DISABLE_AUTO_UPDATE, undefined);
  assert.equal(result.options.env.TURNLESS_UPDATE_QA_ID, undefined);
  assert.ok(result.args.includes("1.0.0-beta.2"));
  assert.equal(result.options.env.TURNLESS_BRAND, "dev");
});

test("public builds sign in to Turnless, so they need the vault's Google Desktop client", async () => {
  await assert.rejects(
    build({ HOME: "/test/home" }, ["node", "build.mjs", "/out", "1.0.0", "public"]),
    /TURNLESS_VAULT_HELPER/,
  );
});

test("Dev builds select their brand without vault inputs", async () => {
  for (const brand of ["dev"]) {
    const result = await build({ HOME: "/test/home" }, [
      "node",
      "build.mjs",
      "/out",
      "1.0.0",
      brand,
    ]);
    assert.equal(result.options.env.TURNLESS_BRAND, brand);
    assert.equal(result.options.env.TURNLESS_BUILD, "1");
    assert.equal(result.options.env.TURNLESS_GOOGLE_DESKTOP_CLIENT, undefined);
  }
});

test("a brand with an accounts host still requires a Google Desktop client", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turnless-build-vault-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const profile = path.join(dir, "brand.json");
  fs.writeFileSync(profile, JSON.stringify({ domains: { accounts: "accounts.example.test" } }));
  const vault = path.join(dir, "vault.mjs");
  const client = { clientId: "id", clientSecret: "fixture" };
  fs.writeFileSync(
    vault,
    `export const readSecret = async () => ${JSON.stringify(JSON.stringify(client))};\n`,
  );
  const environment = { HOME: "/test/home", TURNLESS_BRAND_FILE: profile };
  const argv = ["node", "build.mjs", "/out", "1.0.0", "custom"];
  await assert.rejects(build(environment, argv), /TURNLESS_VAULT_HELPER/);
  const result = await build({ ...environment, TURNLESS_VAULT_HELPER: vault }, argv);
  assert.equal(result.options.env.TURNLESS_GOOGLE_DESKTOP_CLIENT, JSON.stringify(client));
});

test("builds without a known brand profile are refused", async () => {
  for (const argv of [
    ["node", "build.mjs", "/out", "1.0.0"],
    ["node", "build.mjs", "/out", "1.0.0", "live"],
    ["node", "build.mjs", "/out", "1.0.0", "../modules/branding/brand"],
  ])
    await assert.rejects(build({ HOME: "/test/home" }, argv), /brand/);
});

test("an explicitly requested proof build forwards its separate QA identity", async () => {
  const result = await build({
    TURNLESS_UPDATE_QA: "1",
    TURNLESS_UPDATE_QA_ID: "exampleqa",
    TURNLESS_UPDATE_QA_PORT: "43881",
  });
  assert.equal(result.options.env.TURNLESS_UPDATE_QA, "1");
  assert.equal(result.options.env.TURNLESS_UPDATE_QA_ID, "exampleqa");
  assert.equal(result.options.env.TURNLESS_UPDATE_QA_PORT, "43881");
});

test("local builds keep source maps hidden unless an explicit mode is requested", async () => {
  assert.equal((await build({ HOME: "/test/home" })).options.env.TURNLESS_SOURCEMAPS, "hidden");
  assert.equal(
    (await build({ TURNLESS_SOURCEMAPS: "none" })).options.env.TURNLESS_SOURCEMAPS,
    "none",
  );
});
