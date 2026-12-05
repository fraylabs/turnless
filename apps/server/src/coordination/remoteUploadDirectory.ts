// @effect-diagnostics nodeBuiltinImport:off -- Synchronous upload admission runs before any remote operation.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { workspaceDirName } from "./workspaceDir.ts";

export type UploadDirectoryAdmission =
  | { readonly allowed: true; readonly folder: string }
  | {
      readonly allowed: false;
      readonly reason:
        | "absolute"
        | "missing"
        | "not-directory"
        | "scope-unavailable"
        | "home"
        | "data"
        | "hidden";
      readonly detail: string;
    };

/** One policy for the native command and runner; failures name the actual failed check. */
export function uploadDirectoryAdmission(
  dir: string,
  dataRoot: string,
  home = NodeOS.homedir(),
): UploadDirectoryAdmission {
  // Invalid deployment configuration still fails loudly before examining caller input.
  const workspaceFolder = workspaceDirName();
  if (!NodePath.isAbsolute(dir))
    return {
      allowed: false,
      reason: "absolute",
      detail: "The upload directory must be an absolute path.",
    };
  let folder: string;
  try {
    folder = NodeFS.realpathSync(dir);
  } catch {
    return {
      allowed: false,
      reason: "missing",
      detail: "The upload directory does not exist or cannot be resolved.",
    };
  }
  try {
    if (!NodeFS.statSync(folder).isDirectory())
      return {
        allowed: false,
        reason: "not-directory",
        detail: "The upload path must be a directory.",
      };
  } catch {
    return {
      allowed: false,
      reason: "missing",
      detail: "The upload directory does not exist or cannot be resolved.",
    };
  }
  let canonicalHome: string;
  let data: string;
  try {
    canonicalHome = NodeFS.realpathSync(home);
    data = NodeFS.realpathSync(dataRoot);
  } catch {
    return {
      allowed: false,
      reason: "scope-unavailable",
      detail: "The home and Turnless data roots could not be verified for this upload.",
    };
  }
  if (folder === canonicalHome)
    return { allowed: false, reason: "home", detail: "The home folder cannot be uploaded." };
  if (
    folder === data ||
    folder.startsWith(data.endsWith(NodePath.sep) ? data : data + NodePath.sep)
  )
    return {
      allowed: false,
      reason: "data",
      detail: "The upload directory is inside Turnless data.",
    };
  const parts = folder.split(NodePath.sep);
  if (
    parts.some(
      (part, i) =>
        part.startsWith(".") &&
        part.length > 1 &&
        !(part === workspaceFolder && ["tmp", "work", "worktrees"].includes(parts[i + 1] ?? "")),
    )
  )
    return {
      allowed: false,
      reason: "hidden",
      detail: "Hidden configuration directories cannot be uploaded.",
    };
  return { allowed: true, folder };
}
