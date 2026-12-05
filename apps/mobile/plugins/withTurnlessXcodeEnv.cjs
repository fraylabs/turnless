const fs = require("node:fs");
const path = require("node:path");
const { withDangerousMod } = require("expo/config-plugins");

const BEGIN = "# >>> Turnless build environment";
const END = "# <<< Turnless build environment";
const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

/**
 * Release builds bundle JavaScript inside Xcode, which evaluates app.config.ts again.
 * Write the Turnless selection into ios/.xcode.env so that evaluation sees the same
 * identity as prebuild, instead of falling back to the upstream T3 configuration.
 */
module.exports = function withTurnlessXcodeEnv(config, props) {
  return withDangerousMod(config, [
    "ios",
    async (config) => {
      const file = path.join(config.modRequest.platformProjectRoot, ".xcode.env");
      const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      const kept = existing.replace(new RegExp(`\\n?${BEGIN}[\\s\\S]*?${END}\\n?`), "\n");
      const exports = Object.entries(props.exports)
        .filter(([, value]) => value !== undefined && value !== "")
        .map(([name, value]) => `export ${name}=${quote(value)}`);
      fs.writeFileSync(file, `${kept.trimEnd()}\n\n${BEGIN}\n${exports.join("\n")}\n${END}\n`);
      return config;
    },
  ]);
};
