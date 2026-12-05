// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Private candidate entrypoint: an independent home, never the installed T3 state.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const brand = require("./modules/branding/brand.json");
const loginHome = process.env.HOME || os.userInfo().homedir;
// Claude's macOS account lookup needs USER even under an env -i desktop launch.
// Keep the provider HOME private and reuse the original login in place.
process.env.USER ||= os.userInfo().username;
// Squirrel/Finder relaunch does not retain shell environment overrides. Capture
// the OS account's durable profile before bootstrap changes HOME for providers.
const defaultRoot = path.join(
  os.userInfo().homedir,
  "Library/Application Support",
  brand.productName,
);
// A relaunch inherits the root assigned below, including for a normal Candidate.
const suppliedRoot = process.env.TURNLESS_EXPERIMENT_ROOT;
const scratchLaunch = Boolean(suppliedRoot) && path.resolve(suppliedRoot) !== path.resolve(defaultRoot);
const root = suppliedRoot || defaultRoot;
if (!path.isAbsolute(root)) throw Error("Candidate root must be absolute");
let agentsOn = false;
try { agentsOn = fs.lstatSync(path.join(root, "agents-on")).isFile(); } catch { /* Missing or unreadable means off. */ }
if ((brand.devOpenMcp === true || scratchLaunch) && !agentsOn) process.env.TURNLESS_AGENTS_OFF = "1";
else delete process.env.TURNLESS_AGENTS_OFF;
for (const directory of [
  root,
  path.join(root, "home"),
  path.join(root, "t3"),
  path.join(root, "t3/userdata"),
]) {
  if (fs.existsSync(directory) && fs.lstatSync(directory).isSymbolicLink())
    throw Error("Candidate directories cannot be symlinks");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(directory).isSymbolicLink())
    throw Error("Candidate directories cannot be symlinks");
}
const marker = path.join(root, ".turnless-experiment");
if (fs.existsSync(marker) && fs.lstatSync(marker).isSymbolicLink())
  throw Error("Candidate marker cannot be a symlink");
if (!fs.existsSync(marker))
  fs.writeFileSync(marker, "Private Turnless candidate\n", { flag: "wx", mode: 0o600 });
const storage = path.join(root, "t3/userdata/secret-storage.json");
if (fs.existsSync(storage) && fs.lstatSync(storage).isSymbolicLink())
  throw Error("Candidate storage configuration cannot be a symlink");
if (!fs.existsSync(storage))
  fs.writeFileSync(storage, JSON.stringify({ backend: "local-file" }), { flag: "wx", mode: 0o600 });
// Only a deliberate local migration profile may reuse provider account homes.
// The application's mutable userdata remains separate in either mode.
let providerHome = path.join(root, "home");
const migrationPath = path.join(root, "migration-profile.json");
if (fs.existsSync(migrationPath)) {
  if (!fs.lstatSync(migrationPath).isFile() || fs.lstatSync(migrationPath).isSymbolicLink())
    throw Error("Migration profile must be a regular file");
  const profile = JSON.parse(fs.readFileSync(migrationPath, "utf8"));
  if (
    !profile ||
    profile.version !== "turnless.migration-profile.v1" ||
    Object.keys(profile).some((key) => !["version", "providerHome"].includes(key)) ||
    typeof profile.providerHome !== "string" ||
    !path.isAbsolute(profile.providerHome) ||
    !fs.statSync(profile.providerHome).isDirectory()
  )
    throw Error("Invalid migration provider home");
  providerHome = fs.realpathSync(profile.providerHome);
}
// macOS finds the login keychain under $HOME/Library/Keychains. Agents get a private HOME,
// so link that one folder back to the user's real keychains; otherwise Claude's login
// (which lives in the keychain) fails with "keychain not found".
if (process.platform === "darwin" && providerHome !== os.userInfo().homedir) {
  const realKeychains = path.join(os.userInfo().homedir, "Library", "Keychains");
  const homeKeychains = path.join(providerHome, "Library", "Keychains");
  if (!fs.existsSync(homeKeychains) && fs.existsSync(realKeychains)) {
    fs.mkdirSync(path.dirname(homeKeychains), { recursive: true, mode: 0o700 });
    fs.symlinkSync(realKeychains, homeKeychains);
  }
}
// DEV ONLY: a brand with devOpenMcp (Turnless Dev) lets local MCP clients act as a named thread
// without a token. The server compiles this out of every other brand.
if (brand.devOpenMcp === true) process.env.TURNLESS_DEV_OPEN_MCP = "1";
else delete process.env.TURNLESS_DEV_OPEN_MCP;
// The brand names the folder Turnless creates in company repos (.turnless, or .turnless for public).
process.env.TURNLESS_WORKSPACE_DIR = brand.workspaceDirName;
// Let unmodified CLIs use their existing config/login folders in place. This is
// optional discovery: a bad or unreadable profile must not stop app startup.
if (providerHome === path.join(root, "home"))
  try {
    Object.assign(
      process.env,
      require("./modules/branding/provider-logins.cjs").existingUserEnvironment(
        loginHome,
        process.env,
      ),
    );
  } catch {
    /* Missing accounts fall back to the in-app Sign in action. */
  }
process.env.HOME = providerHome;
// Only the server's optional boat CLI uses the person's original profile in
// place. Agents keep their private HOME; no account file is read or copied here.
process.env.TURNLESS_BOAT_HOME ||= loginHome;
// Official CLI installers place binaries here, including on a fresh Mac.
// Finder and a timed-out shell probe may supply only the system PATH. Include
// standard Mac CLI locations so existing installs still work in that case.
process.env.PATH = [
  path.join(providerHome, ".local", "bin"),
  path.join(loginHome, ".local", "bin"),
  ...(process.platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
  process.env.PATH || "/usr/bin:/bin",
].join(path.delimiter);
process.env.T3CODE_HOME = path.join(root, "t3");
process.env.TURNLESS_EXPERIMENT_ROOT = root;
process.env.T3CODE_TELEMETRY_ENABLED = "false";
process.env.T3CODE_DESKTOP_PROTOCOL_REGISTRATION_MANAGED = "1";
require("./modules/branding/theme.cjs").seedTheme(root);
// Managed installs update through an external installer; only opted-in brands use this updater.
if (brand.updateFeed !== true) process.env.T3CODE_DISABLE_AUTO_UPDATE = "true";
// The packaged brand controls defaults even after Finder/Squirrel relaunch.
process.env.TURNLESS_SUBSCRIPTION_POOLING_DEFAULT =
  brand.subscriptionPoolingDefault === true ? "true" : "false";
require("../apps/desktop/dist-electron/main.cjs");
