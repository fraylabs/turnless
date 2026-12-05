// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off -- runs the bundled no-prompt window-server helper.
import * as NodeChildProcess from "node:child_process";

export async function readVisibility(
  helper: string, pid: number,
): Promise<{ all: number; onScreen: number; excludingPlaceholder: unknown } | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fff_ffff) return undefined;
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      helper,
      ["--agent-browser-window-visibility", String(pid)],
      { timeout: 3_000, maxBuffer: 4096 },
      (error, stdout) => {
        if (error) return resolve(undefined);
        try {
          const value: unknown = JSON.parse(stdout);
          if (typeof value !== "object" || value === null || Array.isArray(value)) return resolve(undefined);
          const record = value as Record<string, unknown>;
          const { all, onScreen } = record;
          if (typeof all !== "number" || typeof onScreen !== "number" ||
              !Number.isSafeInteger(all) || !Number.isSafeInteger(onScreen) ||
              onScreen < 0 || onScreen > all) return resolve(undefined);
          resolve({ all, onScreen, excludingPlaceholder: record.excludingPlaceholder });
        } catch {
          resolve(undefined);
        }
      },
    );
  });
}

/** A conservative process-wide observation; unknown never becomes an off-screen claim. */
export async function browserWindowsOffScreen(helper: string, pid: number): Promise<boolean | undefined> {
  const counts = await readVisibility(helper, pid);
  return counts && counts.all > 0 && counts.onScreen === 0;
}
