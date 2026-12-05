// @effect-diagnostics nodeBuiltinImport:off - Resolving Claude CLI storage namespaces for process environments.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ClaudeSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { expandHomePath } from "../../pathExpansion.ts";

const quotePath = Schema.encodeSync(Schema.fromJsonString(Schema.String));
type HomeSettings = Pick<ClaudeSettings, "homePath"> &
  Partial<Pick<ClaudeSettings, "shadowHomePath" | "historyProjectPath">>;

export type ClaudeSecureStorageInstance = {
  readonly instanceId: string;
  readonly config: HomeSettings;
  readonly environment?: NodeJS.ProcessEnv;
};

export const makeClaudeSecureStorageInstance = (
  instanceId: string,
  config: unknown,
  environment?: NodeJS.ProcessEnv,
): ClaudeSecureStorageInstance => {
  const value = config && typeof config === "object" ? (config as Record<string, unknown>) : {};
  return {
    instanceId,
    config: {
      homePath: typeof value.homePath === "string" ? value.homePath : "",
      ...(typeof value.shadowHomePath === "string" ? { shadowHomePath: value.shadowHomePath } : {}),
    },
    ...(environment ? { environment } : {}),
  };
};

/** The config folder (CLAUDE_CONFIG_DIR) an instance's Claude sessions run with. */
export const claudeConfigDirFor = (config: HomeSettings, baseEnv: NodeJS.ProcessEnv): string =>
  resolveClaudeSecureStorageRoot(config, baseEnv);

const resolveClaudeSecureStorageRoot = (
  config: HomeSettings,
  baseEnv: NodeJS.ProcessEnv,
): string => {
  const configured = config.shadowHomePath?.trim() || config.homePath.trim();
  const inherited =
    baseEnv.CLAUDE_CONFIG_DIR?.trim() || baseEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR?.trim();
  const configDir = configured || inherited;
  return (
    configDir
      ? NodePath.resolve(expandHomePath(configDir))
      : NodePath.join(NodeOS.homedir(), ".claude")
  ).normalize("NFC");
};

export const claudeSecureStorageNeedsInstanceScope = (
  instanceId: string,
  config: HomeSettings,
  baseEnv: NodeJS.ProcessEnv,
  instances: ReadonlyArray<ClaudeSecureStorageInstance>,
): boolean => {
  const root = resolveClaudeSecureStorageRoot(config, baseEnv);
  const currentIndex = instances.findIndex((instance) => instance.instanceId === instanceId);
  if (currentIndex < 0) {
    // A caller outside the settings snapshot must remain isolated if the
    // snapshot already assigns this config root to another instance.
    return instances.some(
      (instance) =>
        resolveClaudeSecureStorageRoot(instance.config, instance.environment ?? baseEnv) === root,
    );
  }

  // `instances` comes from the persisted settings map, whose order is stable.
  // The first instance for a root keeps its pre-existing namespace; every
  // later peer gets a child namespace. This is independent of which provider
  // is enabled, created or loaded first at runtime.
  return instances.slice(0, currentIndex).some(
    (instance) =>
      resolveClaudeSecureStorageRoot(instance.config, instance.environment ?? baseEnv) === root,
  );
};

/**
 * Claude Code derives its macOS Keychain service name from
 * CLAUDE_SECURESTORAGE_CONFIG_DIR when that variable is present. Keep that
 * namespace stable between login and turns. When provider instances share a
 * directory, the first one in settings order keeps the original namespace and
 * later instances receive stable child namespaces.
 */
export const resolveClaudeSecureStorageConfigDir = (
  config: HomeSettings,
  instanceId: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  scopeToInstance = false,
): string => {
  const configDir = resolveClaudeSecureStorageRoot(config, baseEnv);
  if (!scopeToInstance) return configDir;
  const instanceNamespace = NodeCrypto.createHash("sha256").update(instanceId).digest("hex");
  return NodePath.join(configDir, ".turnless-secure-storage", instanceNamespace).normalize("NFC");
};

export const resolveClaudeHomePath = Effect.fn("resolveClaudeHomePath")(function* (
  config: HomeSettings,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const homePath = config.homePath.trim();
  return path.resolve(homePath.length > 0 ? expandHomePath(homePath) : NodeOS.homedir());
});

export const makeClaudeEnvironment = Effect.fn("makeClaudeEnvironment")(function* (
  config: HomeSettings,
  baseEnv?: NodeJS.ProcessEnv,
  instanceId = "claudeAgent",
  scopeToInstance = false,
): Effect.fn.Return<NodeJS.ProcessEnv, never, Path.Path> {
  const resolvedBaseEnv = baseEnv ?? process.env;
  // Keep the default instance on its original implicit Keychain namespace.
  if (!scopeToInstance && !config.homePath.trim() && !config.shadowHomePath?.trim())
    return resolvedBaseEnv;

  const secureStorageConfigDir = resolveClaudeSecureStorageConfigDir(
    config,
    instanceId,
    resolvedBaseEnv,
    scopeToInstance,
  );
  if (config.shadowHomePath?.trim()) {
    const path = yield* Path.Path;
    const shadow = path.resolve(expandHomePath(config.shadowHomePath));
    return {
      ...resolvedBaseEnv,
      CLAUDE_CONFIG_DIR: shadow,
      CLAUDE_SECURESTORAGE_CONFIG_DIR: secureStorageConfigDir,
    };
  }
  const resolvedHomePath = yield* resolveClaudeHomePath(config);
  const inheritedConfigDir =
    resolvedBaseEnv.CLAUDE_CONFIG_DIR?.trim() ||
    NodePath.join(resolvedBaseEnv.HOME?.trim() || NodeOS.homedir(), ".claude");
  const preserveUnscopedNamespace =
    !scopeToInstance &&
    resolveClaudeSecureStorageRoot(config, resolvedBaseEnv) ===
      NodePath.resolve(expandHomePath(inheritedConfigDir)).normalize("NFC");
  const environment: NodeJS.ProcessEnv = {
    ...resolvedBaseEnv,
    // Isolate this instance's config via CLAUDE_CONFIG_DIR rather than HOME.
    // Overriding HOME also relocates the macOS login keychain lookup
    // ($HOME/Library/Keychains), so the spawned CLI can't find its stored
    // OAuth credentials and reports "Not logged in". CLAUDE_CONFIG_DIR points
    // Claude Code at its config dir directly while leaving HOME (and the
    // keychain) intact.
    CLAUDE_CONFIG_DIR: resolvedHomePath,
  };
  if (scopeToInstance) {
    environment.CLAUDE_SECURESTORAGE_CONFIG_DIR = secureStorageConfigDir;
  } else if (!preserveUnscopedNamespace) {
    delete environment.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  }
  return environment;
});

/** The Claude runtime and its probes use the standard context window. */
export const makeClaudeProcessEnvironment = (
  config: HomeSettings,
  baseEnv?: NodeJS.ProcessEnv,
  instanceId?: string,
  scopeToInstance?: boolean,
) =>
  makeClaudeEnvironment(
    config,
    { ...(baseEnv ?? process.env), CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" },
    instanceId,
    scopeToInstance,
  );

/**
 * Accounts that keep history in their own config folder share one continuation group:
 * before resuming, a session links the transcript in from whichever account on this
 * server holds it (see ClaudePooledTranscripts), so the project's account pool decides
 * who may continue a thread. A shadow sharing one project's history with a base folder
 * keeps its own group.
 */
export const CLAUDE_POOLED_CONTINUATION_KEY = "claude:pooled-transcripts";

export const makeClaudeContinuationGroupKey = Effect.fn("makeClaudeContinuationGroupKey")(
  function* (config: HomeSettings): Effect.fn.Return<string, never, Path.Path> {
    if (
      config.shadowHomePath?.trim() &&
      (config.homePath.trim() || config.historyProjectPath?.trim())
    ) {
      const path = yield* Path.Path;
      const resolvedHomePath = yield* resolveClaudeHomePath(config);
      return `claude:history:${resolvedHomePath}:${path.resolve(expandHomePath(config.historyProjectPath ?? ""))}`;
    }
    return CLAUDE_POOLED_CONTINUATION_KEY;
  },
);

export const makeClaudeCapabilitiesCacheKey = Effect.fn("makeClaudeCapabilitiesCacheKey")(
  function* (
    config: HomeSettings & Pick<ClaudeSettings, "binaryPath">,
    cwd?: string,
  ): Effect.fn.Return<string, never, Path.Path> {
    const resolvedHomePath = yield* resolveClaudeHomePath(config);
    return `${config.binaryPath}\0${config.shadowHomePath?.trim() || resolvedHomePath}\0${cwd ?? ""}`;
  },
);

/**
 * Describe the spawned CLI's environment separately from the login command so
 * paths remain literal on every shell, including relative inherited values.
 */
export const claudeSignedOutMessage = (input: {
  readonly configDir: string | undefined;
  readonly cwd: string;
}): string => {
  if (process.env.TURNLESS_EXPERIMENT_ROOT)
    return "Claude Code could not sign in. Choose Fix account to sign in again, then return to this owner and retry your task.";
  const configuration =
    input.configDir !== undefined
      ? ` from ${quotePath(input.cwd)}, with CLAUDE_CONFIG_DIR set to ${quotePath(input.configDir)}`
      : "";
  return `Claude could not authenticate. For subscription login, run \`claude auth login\` on this environment's machine${configuration}, then start a new thread. For API-key authentication, check this instance's configured credentials.`;
};
