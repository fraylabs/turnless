// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// CLI protocol fixture for the isolated Electron welcome-flow capture. No models
// or websites are contacted. Install a copy as codex/claude beside scenario.json.
import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";

const binary = path.resolve(process.argv[1]);
const provider = path.basename(binary);
if (!["codex", "claude"].includes(provider)) throw Error("Name the fixture codex or claude");
const directory = path.dirname(binary);
const home = path.resolve(directory, "../..");
const scenario = JSON.parse(fs.readFileSync(path.join(directory, "scenario.json"), "utf8"));
const authDir = path.resolve(
  (provider === "codex" ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR) ||
    path.join(home, provider === "codex" ? ".codex" : ".claude"),
);
if (!authDir.startsWith(home + path.sep)) throw Error("Fixture refuses an external login folder");
const authFile = path.join(authDir, provider === "codex" ? "auth.json" : ".credentials.json");
const ready = () => fs.existsSync(authFile);
const args = process.argv.slice(2);
const write = (value) => process.stdout.write(JSON.stringify(value) + "\n");
if (args.includes("--version")) {
  console.log(provider === "codex" ? "codex-cli 0.130.0" : "2.1.100 (Claude Code)");
  process.exit(0);
}
if (args[0] === "login" || (args[0] === "auth" && args[1] === "login")) {
  const outcome = scenario[provider] || "success";
  if (outcome === "hang") {
    setInterval(() => {}, 1000);
  } else {
    setTimeout(() => {
      if (outcome === "success") {
        fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(authFile, JSON.stringify({ fixture: true }), { mode: 0o600 });
        console.log("Fixture sign-in complete");
        process.exit(0);
      }
      console.error(
        outcome === "cancel"
          ? "Sign-in cancelled by user"
          : "Permission denied writing account folder",
      );
      process.exit(outcome === "cancel" ? 130 : 1);
    }, 1500);
  }
} else if (args[0] === "auth" && args[1] === "status") {
  write({
    loggedIn: ready(),
    authMethod: ready() ? "claude.ai" : "none",
    email: ready() ? "fixture@example.invalid" : null,
    subscriptionType: ready() ? "pro" : null,
  });
} else {
  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    const request = JSON.parse(line);
    if (provider === "codex") {
      if (request.id === undefined) return;
      let result;
      switch (request.method) {
        case "initialize":
          result = {
            codexHome: authDir,
            userAgent: "codex-cli/0.130.0",
            platformFamily: "unix",
            platformOs: "macos",
          };
          break;
        case "account/read":
          result = {
            account: ready()
              ? { type: "chatgpt", email: "fixture@example.invalid", planType: "plus" }
              : null,
            requiresOpenaiAuth: true,
          };
          break;
        case "skills/list":
          result = { data: [] };
          break;
        case "model/list":
          result = {
            data: [
              {
                id: "fixture-model",
                model: "fixture-model",
                displayName: "Fixture model",
                description: "Protocol fixture",
                hidden: false,
                isDefault: true,
                defaultReasoningEffort: "medium",
                supportedReasoningEfforts: [],
                additionalSpeedTiers: [],
                supportedCollaborationModes: [],
                inputModalities: ["text"],
                supportsPersonality: false,
              },
            ],
            nextCursor: null,
          };
          break;
        case "account/rateLimits/read":
          result = {
            rateLimits: {
              limitId: "codex",
              limitName: "Codex",
              primary: null,
              secondary: null,
              credits: null,
              planType: "plus",
            },
            rateLimitsByLimitId: null,
          };
          break;
        default:
          result = {};
      }
      write({ id: request.id, result });
    } else if (request.type === "control_request") {
      const response =
        request.request?.subtype === "initialize"
          ? {
              commands: [],
              agents: [],
              output_style: "default",
              available_output_styles: ["default"],
              models: [],
              account: ready()
                ? {
                    email: "fixture@example.invalid",
                    subscriptionType: "pro",
                    tokenSource: "oauth",
                  }
                : { tokenSource: "none", apiProvider: "firstParty" },
            }
          : {
              session: {},
              subscription_type: ready() ? "pro" : null,
              rate_limits_available: false,
              rate_limits: null,
              behaviors: null,
            };
      write({
        type: "control_response",
        response: { subtype: "success", request_id: request.request_id, response },
      });
    }
  });
}
