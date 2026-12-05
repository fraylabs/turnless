// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Reuse CLI-managed folders in place. Never read, copy, or replace credentials.
// A directory override also survives the CLI atomically replacing its login file.
const fs = require("node:fs");
const path = require("node:path");

function existingPath(value, directory) {
  try {
    if (typeof value !== "string" || !path.isAbsolute(value)) return undefined;
    const info = fs.statSync(value);
    if (directory ? !info.isDirectory() : !info.isFile()) return undefined;
    return fs.realpathSync(value);
  } catch {
    return undefined;
  }
}

function existingUserEnvironment(loginHome, environment = {}) {
  const result = {};
  // Missing or unreadable folders leave the private Sign in action available.
  try {
    const home = existingPath(loginHome, true);
    const configHome = environment.XDG_CONFIG_HOME || (home && path.join(home, ".config"));
    const candidates = [
      ["CODEX_HOME", environment.CODEX_HOME || (home && path.join(home, ".codex")), true],
      [
        "CLAUDE_CONFIG_DIR",
        environment.CLAUDE_CONFIG_DIR || (home && path.join(home, ".claude")),
        true,
      ],
      [
        "GIT_CONFIG_GLOBAL",
        environment.GIT_CONFIG_GLOBAL || (home && path.join(home, ".gitconfig")),
        false,
      ],
      [
        "GH_CONFIG_DIR",
        environment.GH_CONFIG_DIR || (configHome && path.join(configHome, "gh")),
        true,
      ],
    ];
    for (const [key, candidate, directory] of candidates) {
      const existing = existingPath(candidate, directory);
      if (existing) result[key] = existing;
    }
    // The implicit default profile uses an unsuffixed macOS keychain service.
    // Setting CONFIG_DIR for in-place reuse must not turn it into a custom service.
    if (
      result.CLAUDE_CONFIG_DIR &&
      !environment.CLAUDE_CONFIG_DIR &&
      environment.CLAUDE_SECURESTORAGE_CONFIG_DIR === undefined
    )
      result.CLAUDE_SECURESTORAGE_CONFIG_DIR = "";
  } catch {
    /* Use private defaults and the in-app Sign in action. */
  }
  return result;
}
module.exports = { existingUserEnvironment };
