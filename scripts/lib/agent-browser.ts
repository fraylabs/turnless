// Stage the signed application's first-use browser marker. The browser archive
// is fetched and checked against the manifest on the user's machine.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import manifest from "../../apps/desktop/agent-browser.json" with { type: "json" };

export type AgentBrowserPlatformKey = keyof typeof manifest.platforms;
export const AGENT_BROWSER_MANIFEST = manifest;
export const AGENT_BROWSER_RESOURCE_DIR = "agent-browser";
export const AGENT_BROWSER_EXTRA_RESOURCES = [
  { from: "apps/desktop/prod-resources/agent-browser", to: AGENT_BROWSER_RESOURCE_DIR },
] as const;

/** Only Apple silicon Macs and x64 Linux get a browser; other builds hide the browser commands. */
export function agentBrowserPlatformKey(
  platform: "mac" | "linux" | "win",
  arch: "arm64" | "x64" | "universal" | undefined,
): AgentBrowserPlatformKey | undefined {
  if (platform === "mac" && arch === "arm64") return "mac-arm64";
  if (platform === "linux" && arch === "x64") return "linux-x64";
  return undefined;
}

/**
 * Stages `<stageResourcesDir>/agent-browser/` for this target, or does nothing
 * for targets without a pinned build. Returns whether it staged one.
 */
export async function stageAgentBrowser(input: {
  readonly repoRoot: string;
  readonly stageResourcesDir: string;
  readonly platform: "mac" | "linux" | "win";
  readonly arch: "arm64" | "x64" | "universal" | undefined;
  readonly log?: (line: string) => void;
}): Promise<boolean> {
  const key = agentBrowserPlatformKey(input.platform, input.arch);
  if (!key) return false;
  const target = NodePath.join(input.stageResourcesDir, AGENT_BROWSER_RESOURCE_DIR);
  NodeFS.rmSync(target, { recursive: true, force: true });
  NodeFS.mkdirSync(target, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(target, "first-use.json"), JSON.stringify({ version: manifest.firstUseCandidate.version, platform: key, ...manifest.firstUseCandidate.platforms[key] }));
  input.log?.(`[desktop-artifact] Configured first-use Chrome for Testing ${manifest.firstUseCandidate.version} (${key}).`);
  return true;
}
