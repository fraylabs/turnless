// @effect-diagnostics nodeBuiltinImport:off -- derives a bundled helper path.
import { AgentBrowserError, AgentBrowserManager, agentBrowserExecutable, agentBrowserConfigured } from "./AgentBrowserManager.ts";
import { LeftoverBrowsers } from "./leftoverBrowsers.ts";
import { ensureBrowserInstalled } from "./browserInstall.ts";
import { browserPin, BROWSER_VERSION } from "./browserPins.ts";
import * as NodePath from "node:path";
import * as NodeFS from "node:fs";

let manager: { readonly key: string; readonly value: AgentBrowserManager } | undefined;

type AgentBrowserConfig = {
  readonly stateDir: string;
  readonly agentBrowserDir?: string | undefined;
};

let leftoversWithoutManager: LeftoverBrowsers | undefined;

export function startAgentBrowser(config: AgentBrowserConfig, platform: NodeJS.Platform): void {
  if (!agentBrowserFor(config))
    leftoversWithoutManager ??= new LeftoverBrowsers(config.stateDir, platform);
}

export function agentBrowserFor(config: AgentBrowserConfig): AgentBrowserManager | undefined {
  const dir = config.agentBrowserDir;
  if (!dir || !agentBrowserConfigured(dir)) return undefined;
  const pin = browserPin();
  const firstUse = !!pin && NodeFS.existsSync(NodePath.join(dir, "first-use.json"));
  const legacy = agentBrowserExecutable(dir);
  if (!firstUse && !legacy) return undefined;
  const executable = firstUse && pin ? async () => {
    try { return await ensureBrowserInstalled(NodePath.join(config.stateDir, "agent-browser-cache"), BROWSER_VERSION, pin); }
    catch (error) {
      const code = error instanceof Error && /^browser_[a-z_]+$/.test(error.message) ? error.message : "browser_install_failed";
      throw new AgentBrowserError(code, `Agent browser setup failed: ${code}.`);
    }
  } : legacy!;
  const key = `${config.stateDir}\n${dir}\n${firstUse}`;
  if (manager?.key !== key)
    manager = {
      key,
      value: new AgentBrowserManager({
        stateDir: config.stateDir,
        executable,
        bundledExecutable: legacy,
        ownerTakeover: firstUse && pin?.app !== undefined,
        ...(process.platform === "darwin"
          ? {
              visibilityHelper: NodePath.join(
                dir,
                "..",
                "chrome-private-input",
                "turnless-chrome-private-input",
              ),
            }
          : {}),
      }),
    };
  return manager.value;
}

export async function shutdownAgentBrowser(): Promise<void> {
  leftoversWithoutManager?.dispose();
  leftoversWithoutManager = undefined;
  const current = manager;
  manager = undefined;
  await current?.value.shutdown();
}
