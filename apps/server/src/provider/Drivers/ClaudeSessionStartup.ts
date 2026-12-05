// @effect-diagnostics nodeBuiltinImport:off
import * as fs from "node:fs/promises";
import type { ServerSettings } from "@t3tools/contracts";
import { deriveProviderInstanceConfigMap } from "../Layers/ProviderInstanceRegistryHydration.ts";
import { mergeProviderInstanceEnvironment } from "../ProviderInstanceEnvironment.ts";
import { claudeConfigDirFor, makeClaudeSecureStorageInstance } from "./ClaudeHome.ts";
import { repairClaudeSessionsAtStartup, type ClaudeRepairSkip } from "./ClaudeSessionArtifacts.ts";
import { inspectClaudeWriterInventory, readClaudeProcessInventory, waitForClaudeWritersAbsent, type ClaudeWriterAssessment, type ClaudeWriterBlocker } from "./ClaudeSessionIdle.ts";

export async function runGuardedClaudeSessionRepair(input: {
  readonly configDirs: readonly string[];
  readonly workspaces: readonly string[];
  readonly inspect: (roots: readonly string[]) => Promise<{ readonly reason: ClaudeWriterAssessment; readonly blocker?: ClaudeWriterBlocker; readonly possibleOldOrphan?: boolean }>;
  readonly wait?: () => Promise<unknown>;
  readonly now?: () => number;
}): Promise<{ readonly repaired: number; readonly skipped: number; readonly idle: boolean; readonly reason: ClaudeWriterAssessment | "workspace-unresolvable"; readonly attempts: number; readonly blocker?: ClaudeWriterBlocker; readonly skipCounts?: readonly ClaudeRepairSkip[] }> {
  const workspaces: string[] = [];
  const roots: string[] = [];
  for (const cwd of new Set(input.workspaces)) {
    try {
      roots.push(await fs.realpath(cwd));
      workspaces.push(cwd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return { repaired: 0, skipped: 0, idle: false, reason: "workspace-unresolvable", attempts: 0 };
      }
    }
  }
  let assessment: { reason: ClaudeWriterAssessment; attempts: number; blocker?: ClaudeWriterBlocker } = { reason: "inventory-unstable", attempts: 0 };
  const result = await repairClaudeSessionsAtStartup({
    configDirs: input.configDirs,
    workspaces,
    acquireIdle: async () => {
      assessment = await waitForClaudeWritersAbsent({ inspect: () => input.inspect(roots), ...(input.wait ? { wait: input.wait } : {}), ...(input.now ? { now: input.now } : {}) });
      return assessment.reason === "ready" ? async () => {} : undefined;
    },
  });
  return { ...result, ...assessment };
}

/** Every Claude config directory the configured instances (and the default home) use. */
export function claudeConfigDirsFromSettings(settings: ServerSettings): string[] {
  const configDirs = Object.entries(deriveProviderInstanceConfigMap(settings))
    .filter(([, instance]) => instance.driver === "claudeAgent")
    .map(([id, instance]) => {
      const environment = mergeProviderInstanceEnvironment(instance.environment);
      const entry = makeClaudeSecureStorageInstance(id, instance.config, environment);
      return claudeConfigDirFor(entry.config, environment);
    });
  configDirs.push(claudeConfigDirFor({ homePath: "" }, {}));
  return configDirs;
}

/**
 * Caller must run this before allowing any provider session to start. Process
 * discovery only reads executable names, parent IDs and orphan cwd metadata.
 */
export async function prepareClaudeSessionDirectoriesAtStartup(input: {
  readonly settings: ServerSettings;
  readonly workspaces: readonly string[];
}): Promise<{ readonly repaired: number; readonly skipped: number; readonly idle: boolean; readonly reason: ClaudeWriterAssessment | "workspace-unresolvable"; readonly attempts: number; readonly blocker?: ClaudeWriterBlocker; readonly skipCounts?: readonly ClaudeRepairSkip[] }> {
  const instances = Object.entries(deriveProviderInstanceConfigMap(input.settings))
    .filter(([, instance]) => instance.driver === "claudeAgent");
  const configDirs = claudeConfigDirsFromSettings(input.settings);
  const configuredExecutables = instances.map(([, instance]) => {
    const config = instance.config && typeof instance.config === "object"
      ? instance.config as Record<string, unknown>
      : {};
    return typeof config.binaryPath === "string" && config.binaryPath.trim() ? config.binaryPath : "claude";
  });
  return runGuardedClaudeSessionRepair({
    configDirs,
    workspaces: input.workspaces,
    inspect: async (roots) => {
      let blocker: ClaudeWriterBlocker | undefined;
      const inventory = await readClaudeProcessInventory((value) => { blocker = value; });
      const result = inspectClaudeWriterInventory({ inventory, serverPid: process.pid, configuredExecutables, projectRoots: roots });
      return result.blocker ? result : { ...result, ...(blocker ? { blocker } : {}) };
    },
  });
}
