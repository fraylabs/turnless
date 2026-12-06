// @effect-diagnostics nodeBuiltinImport:off - Isolated desktop profile settings fixture.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  codexChromeInstructions,
  codexSeatInstructions,
  detectCodexChromeRuntime,
  nodeReplCommand,
  withCodexChromeProfile,
} from "./CodexChromeRuntime.ts";

const CONFIG = `[features]
js_repl = false

[mcp_servers.node_repl]
args = []
command = "/Apps/node_repl"

[mcp_servers.node_repl.env]
CODEX_HOME = "/h/.codex"
`;

const PLUGIN = "/h/.codex/plugins/cache/openai-bundled/chrome/latest";

describe("Codex Chrome runtime", () => {
  it("reads the node_repl command from config.toml", () => {
    expect(nodeReplCommand(CONFIG)).toBe("/Apps/node_repl");
    expect(nodeReplCommand("[features]\njs_repl = false\n")).toBeUndefined();
  });

  it("is available only when the server, the plugin client and its instructions all exist", () => {
    const files = new Set([
      "/Apps/node_repl",
      `${PLUGIN}/scripts/browser-client.mjs`,
      `${PLUGIN}/skills/control-chrome/SKILL.md`,
    ]);
    const detect = (present: Set<string>, config = CONFIG) =>
      detectCodexChromeRuntime(
        "~/.codex",
        "/h",
        (path) => present.has(path),
        () => config,
      );
    expect(detect(files)).toEqual({
      available: true,
      clientPath: `${PLUGIN}/scripts/browser-client.mjs`,
      skillPath: `${PLUGIN}/skills/control-chrome/SKILL.md`,
    });
    expect(detect(files, "[features]\n").available).toBe(false);
    for (const missing of files) {
      const rest = new Set([...files].filter((path) => path !== missing));
      // The cached instructions can fall back to the app's copy; here neither exists.
      expect(detect(rest).available).toBe(false);
    }
  });

  it("names the profile from private desktop settings and rereads a changed selection", () => {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "codex-chrome-"));
    try {
      const settings = NodePath.join(stateDir, "agent-browser-profile.json");
      const runtime = {
        available: true,
        clientPath: "/p/browser-client.mjs",
        skillPath: "/p/SKILL.md",
      } as const;
      const instructions = () => codexChromeInstructions(withCodexChromeProfile(runtime, stateDir));
      expect(instructions()).toContain("the configured agent Chrome profile");
      NodeFS.writeFileSync(settings, '{"name":"Example Automation","directory":"Profile 3"}', { mode: 0o600 });
      expect(instructions()).toContain('the agent Chrome profile named "Example Automation"');
      NodeFS.writeFileSync(settings, '{"name":"QA Browser"}');
      expect(instructions()).toContain('the agent Chrome profile named "QA Browser"');
      if (process.getuid) {
        NodeFS.chmodSync(settings, 0o644);
        expect(instructions()).not.toContain("QA Browser");
      }
    } finally {
      NodeFS.rmSync(stateDir, { recursive: true });
    }
  });

  it("provides setup only when Chrome is available and does not block other browser tools", () => {
    const ready = codexChromeInstructions({
      available: true,
      clientPath: "/p/browser-client.mjs",
      skillPath: "/p/SKILL.md",
    });
    expect(ready).toContain("the configured agent Chrome profile");
    // Secrets stay out of the ChatGPT extension; Turnless's own tools take those steps.
    expect(ready).toContain(
      "Steps with a password, sign-in link, API key, TOTP seed, recovery code or one-time code use Turnless's own tools",
    );
    expect(ready).toContain("the Turnless browser (the `browser_*` tools)");
    expect(ready).toContain("the `computer_chrome_secret_*` tools in the window for that profile");
    expect(ready).toContain('await import("/p/browser-client.mjs")');
    expect(ready).toContain("read /p/SKILL.md");
    expect(ready).toContain("await agent.browsers.list()");
    expect(ready).toContain('browser.type === "extension"');
    expect(ready).toContain("restart this seat (`agent.restart`)");
    expect(ready).not.toContain("do not retry");
    expect(ready).not.toContain("stop and report");
    const missing = codexChromeInstructions({ available: false, reason: "plugin missing" });
    expect(missing).toBe("");
    expect(codexChromeInstructions({ available: false, reason: "not checked" })).toBe("");
  });
});

describe("Codex seat instructions", () => {
  it("carries the Board tool and the Chrome section, or nothing", () => {
    const text = codexSeatInstructions({
      boardToolsAvailable: true,
      chrome: { available: true, clientPath: "/p/browser-client.mjs", skillPath: "/p/SKILL.md" },
    });
    expect(text).toContain("## Turnless Board");
    expect(text).toContain("agent Chrome profile");
    expect(
      codexSeatInstructions({
        boardToolsAvailable: false,
        chrome: { available: false, reason: "not checked" },
      }),
    ).toBeUndefined();
  });
});
