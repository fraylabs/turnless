// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
const fs = require("node:fs");
const path = require("node:path");

// Runs before the host opens its settings. Never reassert the default on later boots.
exports.seedTheme = function seedTheme(root) {
  const state = path.join(root, "t3/userdata");
  const directory = path.join(state, "themes");
  const file = path.join(directory, "turnless.json");
  const marker = path.join(state, "turnless-theme-seeded.v1");
  const settingsPath = path.join(state, "settings.json");
  for (const p of [directory, file, marker, settingsPath]) {
    if (fs.existsSync(p) && fs.lstatSync(p).isSymbolicLink())
      throw Error("Turnless theme paths cannot be redirected");
  }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(file))
    fs.writeFileSync(file, fs.readFileSync(path.join(__dirname, "turnless.json")), {
      mode: 0o600,
      flag: "wx",
    });
  if (fs.existsSync(marker)) return;
  const settings = fs.existsSync(settingsPath)
    ? JSON.parse(fs.readFileSync(settingsPath, "utf8"))
    : {};
  // Existing migrated clients retain their choices. Custodians can explicitly apply via `theme set`.
  if (
    !fs.existsSync(path.join(root, "migration-profile.json")) &&
    !Object.hasOwn(settings, "defaultTheme")
  ) {
    const temporary = settingsPath + ".turnless-theme.tmp";
    fs.writeFileSync(
      temporary,
      JSON.stringify({
        ...settings,
        defaultTheme: "turnless",
        defaultThemeSetAt: "turnless-default-v1",
      }) + "\n",
      { mode: 0o600, flag: "wx" },
    );
    fs.renameSync(temporary, settingsPath);
  }
  fs.writeFileSync(marker, "1\n", { mode: 0o600, flag: "wx" });
};
