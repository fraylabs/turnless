import * as NodeOS from "node:os";

import {
  ClaudeSettings,
  CodexSettings,
  type ServerSettings,
  type UsageProviderKind,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { expandHomePath } from "../pathExpansion.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";

export interface UsageTranscriptDir {
  readonly provider: UsageProviderKind;
  readonly dir: string;
  readonly instanceIds: readonly string[];
  readonly fileName?: string;
}

/** Only roots selected by settings. Never discover sibling account homes. */
export const resolveUsageTranscriptDirs = Effect.fn("UsageService.resolveTranscriptDirs")(
  function* (settings: ServerSettings, hostEnvironment: NodeJS.ProcessEnv) {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const explicit = Object.entries(settings.providerInstances);
    // Before instance migration, the legacy map is the configured set. Once
    // instances exist it is authoritative, including disabled accounts' history.
    const instances =
      explicit.length > 0
        ? explicit
        : Object.entries(settings.providers).map(
            ([id, config]) => [id, { driver: id, config, environment: undefined }] as const,
          );
    const roots = new Map<string, UsageTranscriptDir>();
    for (const [instanceId, instance] of instances) {
      const environment: NodeJS.ProcessEnv = {};
      for (const name of ["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME"])
        environment[name] = hostEnvironment[name];
      // Path overrides only: no secret environment values are needed or read.
      for (const entry of instance.environment ?? []) {
        if (
          ["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME"].includes(entry.name) &&
          !entry.sensitive &&
          !entry.valueRedacted
        )
          environment[entry.name] = entry.value;
      }
      let provider: UsageProviderKind;
      let dir: string;
      let fileName: string | undefined;
      if (instance.driver === "claudeAgent") {
        const decoded = Schema.decodeUnknownOption(ClaudeSettings)(instance.config ?? {});
        if (Option.isNone(decoded)) continue; // Invalid config must not scan a default account.
        const config = decoded.value;
        const selected =
          config.shadowHomePath?.trim() ||
          config.homePath.trim() ||
          environment.CLAUDE_CONFIG_DIR?.trim();
        const home = selected
          ? path.resolve(expandHomePath(selected))
          : path.join(environment.HOME?.trim() || NodeOS.homedir(), ".claude");
        const nested = path.join(home, ".claude", "projects");
        const nestedExists =
          !config.shadowHomePath?.trim() &&
          (yield* fs.exists(nested).pipe(Effect.orElseSucceed(() => false)));
        dir = nestedExists ? nested : path.join(home, "projects");
        provider = "claude";
      } else if (instance.driver === "codex") {
        const decoded = Schema.decodeUnknownOption(CodexSettings)(instance.config ?? {});
        if (Option.isNone(decoded)) continue;
        // Auth overlays share the base home's sessions; scanning the overlay
        // again would duplicate the same history under a different path.
        const layout = yield* resolveCodexHomeLayout(decoded.value, environment);
        dir = path.join(layout.sharedHomePath, "sessions");
        provider = "codex";
      } else if (instance.driver === "grok") {
        const home = environment.GROK_HOME?.trim();
        dir = path.join(
          home
            ? path.resolve(expandHomePath(home))
            : path.join(environment.HOME?.trim() || NodeOS.homedir(), ".grok"),
          "sessions",
        );
        provider = "grok";
        fileName = "updates.jsonl";
      } else continue; // Other drivers do not have supported usage transcript formats.

      const canonical = yield* fs.realPath(dir).pipe(Effect.orElseSucceed(() => path.resolve(dir)));
      const key = `${provider}\0${canonical}`;
      const previous = roots.get(key);
      roots.set(key, {
        provider,
        dir: canonical,
        instanceIds: [...(previous?.instanceIds ?? []), instanceId],
        ...(fileName === undefined ? {} : { fileName }),
      });
    }
    return [...roots.values()];
  },
);
