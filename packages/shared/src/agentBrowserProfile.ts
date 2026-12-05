// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - Private desktop profile settings at the host boundary.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const agentBrowserProfileFile = (stateDir: string) =>
  NodePath.join(stateDir, "agent-browser-profile.json");
export const profileDirectoryPattern = /^(Default|Profile \d+)$/;
/** The Chrome avatar can show the signed-in account instead of the profile name. */
const profileLabelPattern = /^[^\p{Cc}]{1,80}$/u;

/** The profile settings name the profile and may pin its directory and avatar label. */
export function readSavedAgentProfile(
  stateDir: string,
): { name: string; directory: string | null; avatarLabel?: string } | null {
  try {
    const file = agentBrowserProfileFile(stateDir);
    const info = NodeFS.lstatSync(file);
    if (
      !info.isFile() ||
      (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
    )
      return null;
    const stored: unknown = JSON.parse(NodeFS.readFileSync(file, "utf8"));
    if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return null;
    const { name, directory, avatarLabel } = stored as Record<string, unknown>;
    if (
      typeof name !== "string" ||
      !profileLabelPattern.test(name) ||
      !name.trim() ||
      (directory !== undefined &&
        (typeof directory !== "string" || !profileDirectoryPattern.test(directory)))
    )
      return null;
    return {
      name,
      directory: typeof directory === "string" ? directory : null,
      ...(typeof avatarLabel === "string" && profileLabelPattern.test(avatarLabel)
        ? { avatarLabel }
        : {}),
    };
  } catch {
    return null;
  }
}
