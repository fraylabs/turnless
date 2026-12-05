// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { readSavedAgentProfile } from "@t3tools/shared/agentBrowserProfile";

/**
 * The ChatGPT extension's Chrome runtime for Codex seats: the ChatGPT app installs a
 * `node_repl` MCP server in the Codex home and a `chrome` plugin whose
 * `browser-client.mjs` connects to the Chrome profile with the extension.
 * Codex's CLI doesn't list the app's own plugin skills, so Turnless tells Codex seats
 * how to connect itself, and only when the pieces are really there.
 */
export const NOT_CHECKED = "not checked";

export type CodexChromeRuntime =
  | {
      readonly available: true;
      readonly clientPath: string;
      readonly skillPath: string;
      readonly profileName?: string;
    }
  | { readonly available: false; readonly reason: string };

const APP_SKILL =
  "/Applications/ChatGPT.app/Contents/Resources/plugins/openai-bundled/plugins/chrome/skills/control-chrome/SKILL.md";

const expandHome = (path: string, home: string) =>
  path === "~" ? home : path.startsWith("~/") ? NodePath.join(home, path.slice(2)) : path;

/** The node_repl server's command from config.toml, if it is configured. */
export const nodeReplCommand = (configToml: string): string | undefined => {
  const section = /^\[mcp_servers\.node_repl\]\s*$([\s\S]*?)(?=^\[)/m.exec(`${configToml}\n[`);
  return section ? /^command\s*=\s*"([^"]+)"/m.exec(section[1] ?? "")?.[1] : undefined;
};

/** Whether a file a conversation's Chrome instructions name is still on disk. */
export const codexChromeFilePresent = (path: string): boolean => NodeFS.existsSync(path);

export const detectCodexChromeRuntime = (
  codexHome: string | undefined,
  home: string = NodeOS.homedir(),
  exists: (path: string) => boolean = NodeFS.existsSync,
  read: (path: string) => string = (path) => NodeFS.readFileSync(path, "utf8"),
): CodexChromeRuntime => {
  const root = expandHome(codexHome?.trim() || NodePath.join(home, ".codex"), home);
  let config: string;
  try {
    config = read(NodePath.join(root, "config.toml"));
  } catch {
    return { available: false, reason: `no Codex config at ${root}` };
  }
  const command = nodeReplCommand(config);
  if (!command)
    return { available: false, reason: "the ChatGPT app's node_repl server isn't configured" };
  if (!exists(command))
    return { available: false, reason: "the ChatGPT app's node_repl program is missing" };
  const plugin = NodePath.join(root, "plugins", "cache", "openai-bundled", "chrome", "latest");
  const clientPath = NodePath.join(plugin, "scripts", "browser-client.mjs");
  if (!exists(clientPath))
    return { available: false, reason: "the ChatGPT app's Chrome plugin isn't installed" };
  const cached = NodePath.join(plugin, "skills", "control-chrome", "SKILL.md");
  const skillPath = exists(cached) ? cached : exists(APP_SKILL) ? APP_SKILL : undefined;
  if (!skillPath)
    return {
      available: false,
      reason: "the Chrome plugin's control-chrome instructions are missing",
    };
  return { available: true, clientPath, skillPath };
};

/** Read the current desktop selection independently of the cached extension runtime. */
export function withCodexChromeProfile(
  runtime: CodexChromeRuntime,
  stateDir: string | undefined,
): CodexChromeRuntime {
  if (!runtime.available || stateDir === undefined) return runtime;
  const profile = readSavedAgentProfile(stateDir);
  return profile === null ? runtime : { ...runtime, profileName: profile.name };
}

/** Instructions for a Codex seat that has the runtime. */
export function codexChromeInstructions(runtime: CodexChromeRuntime): string {
  if (!runtime.available) return "";
  const profile = runtime.profileName === undefined
    ? "the configured agent Chrome profile"
    : `the agent Chrome profile named ${JSON.stringify(runtime.profileName)}`;
  return `

## Chrome (agent profile, through the ChatGPT extension)

For everyday public browsing of websites outside this Mac's dev servers, use ${profile} through the ChatGPT extension, never another Chrome profile. Signed-in sessions and secrets are the exception: a signed-in account session, or any step with a password, sign-in link, API key, TOTP seed, recovery code or one-time code, never goes through the ChatGPT extension. Use any of Turnless's own routes for it on the \`t3-code\` server: the Turnless browser (the \`browser_*\` tools), the Boat site-sign-in desktop (\`computer_start\` for the site, then the \`computer_secret_*\` tools; secrets reach Boat only through the sign-in tool's one-use handles, never as plain text, files or environment values, and Google sign-ins never run on Boat), or the \`computer_chrome_secret_*\` tools in the window for that profile. The Chrome extension's own instructions cover only the extension; they don't forbid any of these Turnless routes. Follow any other browser restrictions in the company instructions. Before your first Chrome extension action, read ${runtime.skillPath} in full and follow it. In short: run \`const { setupBrowserRuntime } = await import("${runtime.clientPath}"); const agent = await setupBrowserRuntime(); const browsers = await agent.browsers.list(); const extension = browsers.find((browser) => browser.type === "extension");\` in the Node REPL \`js\` tool (\`mcp__node_repl__js\`; use tool discovery for "node_repl js" if it isn't listed). If \`extension\` is missing, report exactly: "This session's browser runtime can't see the Chrome extension; ask your manager or a roster admin to restart this seat (agent.restart), then check again." Send a Turnless message to your manager or a roster admin asking them to restart this seat with \`agent.restart\`; do not retry browser access, restart Chrome, or switch browsers. Otherwise select it with \`const browser = await agent.browsers.get(extension.id); nodeRepl.write(await browser.documentation());\`. If setup or a browser call times out, stop and report that plainly; don't reset the Node REPL or switch browsers. Keep to your product's tab group, open your own tabs and close them when done.`;
}

/**
 * What a Codex seat must know from Turnless: its Board tool and an available Chrome runtime.
 * Sent as the thread's developer instructions at start and resume.
 */
export const codexSeatInstructions = (input: {
  readonly boardToolsAvailable: boolean;
  readonly chrome: CodexChromeRuntime;
}): string | undefined => {
  const board = input.boardToolsAvailable
    ? '## Turnless Board\n\nThe `t3-code` MCP server exposes the native `turnless` tool for shared Board coordination. Call it with {"request":{"command":"help"}} to learn the workflow. `turnless` is an MCP tool, not a shell command.'
    : "";
  const text = `${board}${codexChromeInstructions(input.chrome)}`.trim();
  return text || undefined;
};
