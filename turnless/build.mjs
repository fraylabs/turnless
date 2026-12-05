// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Repeatable local build for one brand profile: node turnless/build.mjs <outDir> <version> <brand>
// Brands are the files in turnless/brands (dev, public). Explicit version; no signing
// or live state changes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
const { spawn } = NodeChildProcess;
const { delimiter, dirname, join } = NodePath;
const { fileURLToPath } = NodeURL;

const repository = dirname(dirname(fileURLToPath(import.meta.url)));
const brands = NodeFS.readdirSync(join(repository, "turnless/brands"))
  .filter((name) => name.endsWith(".json"))
  .map((name) => name.slice(0, -".json".length))
  .sort();
const brand = process.argv[4];
if (
  !process.argv[2] ||
  !process.argv[3] ||
  !(brands.includes(brand) || process.env.TURNLESS_BRAND_FILE)
)
  throw Error(
    `Turnless build requires an output directory, an unused version and a brand (one of ${brands.join(", ")})`,
  );
const env = {
  PATH: [join(repository, "node_modules/.bin"), dirname(process.execPath), process.env.PATH]
    .filter(Boolean)
    .join(delimiter),
  HOME: process.env.HOME,
  TMPDIR: process.env.TMPDIR,
  LANG: process.env.LANG || "en_US.UTF-8",
  // Keep resource use bounded while building on a workstation.
  CARGO_BUILD_JOBS: "2",
  RAYON_NUM_THREADS: "2",
  GOMAXPROCS: "2",
  npm_config_jobs: "2",
  TURNLESS_BUILD: "1",
  TURNLESS_BRAND: brand,
  TURNLESS_BRAND_FILE: process.env.TURNLESS_BRAND_FILE,
  // Source map mode: "hidden" writes them beside the build output with no sourceMappingURL.
  TURNLESS_SOURCEMAPS: process.env.TURNLESS_SOURCEMAPS || "hidden",
  // Explicit proof identity survives Squirrel relaunch without touching live or shared Dev data.
  ...(process.env.TURNLESS_UPDATE_QA === "1"
    ? {
        TURNLESS_UPDATE_QA: "1",
        TURNLESS_UPDATE_QA_ID: process.env.TURNLESS_UPDATE_QA_ID,
        TURNLESS_UPDATE_QA_PORT: process.env.TURNLESS_UPDATE_QA_PORT,
      }
    : {}),
  CSC_IDENTITY_AUTO_DISCOVERY: "false",
  T3CODE_TELEMETRY_ENABLED: "false",
  // Turnless serves its own model manifest; no remote means the server never fetches one.
  T3CODE_MODEL_MANIFEST_URL: "",
  VITE_DESKTOP_RELEASE_HISTORY_URL: "",
  T3CODE_CLERK_PUBLISHABLE_KEY: "",
  VITE_CLERK_PUBLISHABLE_KEY: "",
  VITE_CLERK_JWT_TEMPLATE: "",
  VITE_CLERK_CLI_OAUTH_CLIENT_ID: "",
  VITE_T3CODE_RELAY_URL: "",
  VITE_RELAY_OTLP_TRACES_URL: "",
  VITE_RELAY_OTLP_TRACES_DATASET: "",
  VITE_RELAY_OTLP_TRACES_TOKEN: "",
  VITE_HOSTED_APP_URL: "",
};
// A brand with an accounts host ships Turnless account sign-in, which needs the Google Desktop
// client. Refuse to build such a brand without it rather than ship a broken sign-in.
const brandFile = process.env.TURNLESS_BRAND_FILE || join(repository, "turnless/brands", `${brand}.json`);
const accountsHost = JSON.parse(NodeFS.readFileSync(brandFile, "utf8")).domains?.accounts ?? "";
if (accountsHost && !process.env.TURNLESS_VAULT_HELPER)
  throw Error(
    `Brand ${brand} ships Turnless accounts (${accountsHost}); set TURNLESS_VAULT_HELPER=scripts/vault.mjs so the Google Desktop client is embedded.`,
  );
// The Google Desktop client is a build input, like the brand domains: read it from the vault here
// and embed it in the app. Set TURNLESS_VAULT_HELPER to the vault client module (scripts/vault.mjs).
if (process.env.TURNLESS_VAULT_HELPER) {
  const vault = await import(NodeURL.pathToFileURL(process.env.TURNLESS_VAULT_HELPER).href);
  const raw = await vault.readSecret("/turnless/google/oauth/desktop");
  const client = JSON.parse(raw);
  if (typeof client.clientId !== "string" || typeof client.clientSecret !== "string")
    throw Error("The Google Desktop client in the vault is missing clientId or clientSecret.");
  env.TURNLESS_GOOGLE_DESKTOP_CLIENT = JSON.stringify({
    clientId: client.clientId,
    clientSecret: client.clientSecret,
  });
}
const child = spawn(
  process.execPath,
  [
    join(repository, "scripts/build-desktop-artifact.ts"),
    "--platform",
    "mac",
    "--target",
    "zip",
    "--arch",
    "arm64",
    "--build-version",
    process.argv[3],
    "--output-dir",
    process.argv[2],
  ],
  { cwd: repository, env, stdio: "inherit" },
);
child.on("error", () => {
  process.exitCode = 1;
});
child.on("exit", (code) => {
  process.exitCode = code ?? 1;
});
